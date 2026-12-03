#!/usr/bin/env node
/**
 * macOS artifact finalizer: verify the signed/notarized app, assert every artifact the
 * update manifest points at actually exists with matching bytes, then rewrite the
 * manifest from the real files on disk.
 *
 * Why this exists: `electron-forge`'s postMake hook writes latest-mac.yml before
 * release-mac.sh re-signs the .app and rebuilds the zip/dmg, so that manifest points at
 * a stale artifact name and a stale hash. Rewriting from disk is the only way to keep
 * the manifest and the uploaded bytes in sync.
 *
 * Usage:
 *   node scripts/finalize-mac.mjs [--version 1.17.0] [--arch arm64]
 *                                 [--dir out/make] [--app out/diting-darwin-arm64/diting.app]
 *                                 [--tag desktop/v1.17.0] [--skip-verify]
 *
 * Exit codes: 0 pass; 1 assertion failed; 2 usage error.
 */
import { execFileSync, spawnSync } from "node:child_process"
import crypto from "node:crypto"
import fs from "node:fs"
import { mkdir, readdir, readFile, unlink, writeFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"

import * as yaml from "js-yaml"
import { basename, dirname, join, relative, resolve } from "pathe"

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const APP_DIR = resolve(SCRIPT_DIR, "..")
const YML_NAME = "latest-mac.yml"
const MANIFEST_NAME = "release-manifest.json"

const argv = process.argv.slice(2)
const hasFlag = (flag) => argv.includes(flag)
const valueOf = (flag, fallback) => {
  const index = argv.indexOf(flag)
  if (index === -1) return fallback
  const value = argv[index + 1]
  if (!value || value.startsWith("--")) {
    console.error(`✗ ${flag} 缺少取值`)
    process.exit(2)
  }
  return value
}

function log(message) {
  console.log(`▸ ${message}`)
}
function warn(message) {
  console.warn(`! ${message}`)
}
function fail(message) {
  console.error(`✗ ${message}`)
  process.exit(1)
}

/** Hash a large file in chunks so a 500MB zip does not land in the heap. */
function digest(filePath) {
  const hash = crypto.createHash("sha512")
  const fd = fs.openSync(filePath, "r")
  const buffer = Buffer.allocUnsafe(1 << 20)
  try {
    for (;;) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, null)
      if (read === 0) break
      hash.update(buffer.subarray(0, read))
    }
  } finally {
    fs.closeSync(fd)
  }
  return hash.digest("base64")
}

/**
 * codesign -dv, stapler and spctl all write their verdict to stderr, so capturing only
 * stdout yields an empty string and turns a valid signature into a false failure.
 */
function runCombined(command, args) {
  const result = spawnSync(command, args, { encoding: "utf8" })
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim()
  return { status: result.status ?? -1, output, error: result.error }
}

/** Walk out/make recursively and return every file named `name`. */
async function findFiles(root, name) {
  const found = []
  const entries = await readdir(root, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    const full = join(root, entry.name)
    if (entry.isDirectory()) {
      found.push(...(await findFiles(full, name)))
    } else if (entry.name === name) {
      found.push(full)
    }
  }
  return found
}

async function main() {
  const pkg = JSON.parse(await readFile(join(APP_DIR, "package.json"), "utf8"))
  const version = valueOf("--version", pkg.version)
  const arch = valueOf("--arch", process.arch === "arm64" ? "arm64" : "x64")
  const makeDir = resolve(APP_DIR, valueOf("--dir", "out/make"))
  const appPath = resolve(APP_DIR, valueOf("--app", `out/diting-darwin-${arch}/diting.app`))
  const tag = valueOf("--tag", `desktop/v${version}`)
  const skipVerify = hasFlag("--skip-verify") || process.env.SKIP_VERIFY === "1"

  if (version !== pkg.version) {
    fail(`版本不一致：--version ${version} 与 package.json ${pkg.version} 不符`)
  }

  const base = `diting-${version}-macos-${arch}`
  const artifacts = [join(makeDir, `${base}.zip`), join(makeDir, `${base}.dmg`)]
  for (const artifact of artifacts) {
    if (!fs.existsSync(artifact)) {
      fail(`缺少产物：${artifact}`)
    }
  }

  // 1. Signature and notarization state. Publishing an unnotarized build is worse than
  //    failing here, because every user sees a Gatekeeper block on first launch.
  if (!skipVerify) {
    if (!fs.existsSync(appPath)) {
      fail(`缺少 .app：${appPath}`)
    }
    log(`校验签名与公证：${appPath}`)
    const verify = runCombined("codesign", [
      "--verify",
      "--deep",
      "--strict",
      "--verbose=2",
      appPath,
    ])
    if (verify.status !== 0) {
      fail(`codesign 校验失败：\n${verify.output}`)
    }

    const signatureInfo = runCombined("codesign", ["-dv", "--verbose=4", appPath]).output
    if (!signatureInfo.includes("Developer ID Application")) {
      fail(`.app 未使用 Developer ID 签名：\n${signatureInfo}`)
    }

    const staple = runCombined("xcrun", ["stapler", "validate", appPath])
    if (staple.status !== 0) {
      fail(`公证票据校验失败（未公证或未贴票）：\n${staple.output}`)
    }

    const spctl = runCombined("spctl", ["-a", "-vvv", "-t", "exec", appPath])
    if (!spctl.output.includes("Notarized Developer ID")) {
      fail(`Gatekeeper 未认可公证状态：\n${spctl.output || "(无输出)"}`)
    }
    const dmgPath = artifacts[1]
    const dmgStaple = runCombined("xcrun", ["stapler", "validate", dmgPath])
    if (dmgStaple.status !== 0) {
      fail(`DMG 公证票据校验失败（未公证或未装订）：\n${dmgStaple.output}`)
    }
    log("签名 / 公证 / Gatekeeper 实测通过（.app 与 .dmg 均已装订）")
  } else {
    warn("已跳过签名与公证复核（--skip-verify）：产物不可直接投放")
  }

  // 2. Rewrite the manifest from real bytes. zip first: electron-updater takes files[0]
  //    as the primary download on macOS. The dmg stays in the list because the OTA
  //    /download endpoint resolves it from the same array.
  const files = []
  for (const artifact of artifacts) {
    const stat = fs.statSync(artifact)
    files.push({
      url: basename(artifact),
      sha512: digest(artifact),
      size: stat.size,
    })
  }

  const manifest = {
    version,
    files,
    releaseDate: new Date().toISOString(),
    path: files[0].url,
  }

  await mkdir(makeDir, { recursive: true })
  const targetYml = join(makeDir, YML_NAME)
  await writeFile(targetYml, yaml.dump(manifest, { lineWidth: -1 }), "utf8")

  // 3. Drop the stale manifests and intermediate zip electron-forge wrote before re-signing/notarizing.
  const stale = (await findFiles(makeDir, YML_NAME)).filter((file) => file !== targetYml)
  for (const file of stale) {
    await unlink(file)
    log(`移除陈旧清单：${relative(makeDir, file)}`)
  }
  const forgeZipDir = join(makeDir, "zip")
  if (fs.existsSync(forgeZipDir)) {
    await fs.promises.rm(forgeZipDir, { recursive: true, force: true })
    log("移除 Forge 中间 zip 目录：out/make/zip")
  }

  // 4. Build evidence for the release record.
  const commit = (() => {
    try {
      return execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim()
    } catch {
      return null
    }
  })()
  const evidence = {
    product: "desktop",
    platform: "macos",
    arch,
    version,
    tag,
    commit,
    generatedAt: new Date().toISOString(),
    signature: {
      identity: "Developer ID Application",
      notarized: !skipVerify,
      gatekeeper: !skipVerify ? "accepted" : "unverified",
    },
    files: files.map((file) => ({
      name: file.url,
      sha512: file.sha512,
      size: file.size,
    })),
  }
  await writeFile(join(makeDir, MANIFEST_NAME), `${JSON.stringify(evidence, null, 2)}\n`, "utf8")

  console.log("")
  console.log("产物校验通过")
  for (const file of files) {
    const mb = (file.size / 1024 / 1024).toFixed(1)
    console.log(`  ${file.url}  ${mb} MB  sha512=${file.sha512.slice(0, 16)}…`)
  }
  console.log(`  ${YML_NAME} 已按实际字节重写`)
  console.log(`  ${MANIFEST_NAME} 已生成`)
}

await main()
