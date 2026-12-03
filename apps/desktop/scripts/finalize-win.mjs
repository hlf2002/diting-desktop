#!/usr/bin/env node
/**
 * Windows artifact finalizer: rename the installer to an ASCII name, then assert the
 * three things electron-updater depends on:
 *   1. latest.yml exists
 *   2. manifest version == the version being released
 *   3. every files[].url resolves on disk with a matching sha512 and byte size
 *
 * Also checks:
 *   - Unpacked payload PE machine architecture (`out/diting-win32-<arch>/diting.exe`)
 *   - Authenticode signature status via PowerShell (`Valid` / `NotSigned` / error) for:
 *     1. Squirrel installer (`diting-<version>-windows-<arch>.exe`)
 *     2. Unpacked app binary (`out/diting-win32-<arch>/diting.exe`)
 *     3. Bundled RSSHub browser binary (`resources/rsshub-runtime/bin/obscura.exe`)
 *
 * Usage:
 *   node scripts/finalize-win.mjs [--version 1.17.0] [--arch x64]
 *                                 [--dir out/make/squirrel.windows/x64]
 *                                 [--require-signature] [--allow-unsigned]
 *                                 [--skip-sign] [--strict]
 *
 * Exit codes: 0 pass; 1 FAIL; 2 usage error; 3 --strict with SKIP present.
 */
import { execFileSync, spawnSync } from "node:child_process"
import crypto from "node:crypto"
import fs from "node:fs"
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"

import * as yaml from "js-yaml"
import { basename, dirname, join, relative, resolve } from "pathe"

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const APP_DIR = resolve(SCRIPT_DIR, "..")
const YML_NAME = "latest.yml"
const MANIFEST_NAME = "release-manifest-win.json"
const ASCII_PREFIX = "diting"

export const MACHINE_NAMES = { 0x8664: "x64", 0xaa64: "arm64", 0x014c: "x86" }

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

const log = (message) => console.log(`▸ ${message}`)
const warn = (message) => console.warn(`! ${message}`)

/** Hash a large file in chunks so the installer does not land in the heap. */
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

/** `谛听-1.2.3-windows-x64.exe` -> `diting-1.2.3-windows-x64.exe` */
export function asciiName(rawName, version, arch) {
  if (rawName.startsWith(`${ASCII_PREFIX}-`)) return rawName
  const dot = rawName.lastIndexOf(".")
  const extension = dot > 0 ? rawName.slice(dot) : ""
  return `${ASCII_PREFIX}-${version}-windows-${arch}${extension}`
}

/** Read PE COFF header machine field from an .exe file. */
export function peMachine(exePath) {
  const fd = fs.openSync(exePath, "r")
  try {
    const head = Buffer.alloc(64 * 1024)
    const read = fs.readSync(fd, head, 0, head.length, 0)
    if (read < 64 || head.readUInt16LE(0) !== 0x5a4d) {
      throw new Error("不是 PE 文件（缺 MZ）")
    }
    const eLfanew = head.readUInt32LE(0x3c)
    if (eLfanew + 6 > read || head.readUInt32LE(eLfanew) !== 0x00004550) {
      throw new Error("缺 PE 签名")
    }
    return head.readUInt16LE(eLfanew + 4)
  } finally {
    fs.closeSync(fd)
  }
}

/**
 * Normalize Get-AuthenticodeSignature Status.
 * PowerShell serializes enum values as integers when not cast with [string] (Valid = 0, NotSigned = 2).
 */
export function signatureVerdict(raw) {
  const text = String(raw == null ? "" : raw)
    .trim()
    .toLowerCase()
  if (text === "valid" || text === "0") return "valid"
  if (text === "notsigned" || text === "2") return "notsigned"
  return "unknown"
}

export function resolveUnpackedBinaries(appDir, arch) {
  const appCandidates = [
    join(appDir, "out", `diting-win32-${arch}`, "diting.exe"),
    join(appDir, "out", `diting-staging-win32-${arch}`, "diting-staging.exe"),
  ]
  const appExe = appCandidates.find((p) => fs.existsSync(p)) ?? null

  const obscuraCandidates = [
    ...(appExe ? [join(dirname(appExe), "resources", "rsshub-runtime", "bin", "obscura.exe")] : []),
    join(
      appDir,
      "out",
      `diting-win32-${arch}`,
      "resources",
      "rsshub-runtime",
      "bin",
      "obscura.exe",
    ),
    join(
      appDir,
      "out",
      `diting-staging-win32-${arch}`,
      "resources",
      "rsshub-runtime",
      "bin",
      "obscura.exe",
    ),
    join(appDir, "rsshub-runtime", "bin", "obscura.exe"),
  ]
  const obscuraExe = obscuraCandidates.find((p) => fs.existsSync(p)) ?? null

  return {
    appExe,
    expectedAppExe: appCandidates[0],
    obscuraExe,
    expectedObscuraExe: obscuraCandidates[0],
  }
}

function checkPayloadArch(appDir, arch, record) {
  const { appExe: payload, expectedAppExe } = resolveUnpackedBinaries(appDir, arch)
  if (!payload) {
    record("载荷架构", "SKIP", `未找到 ${relative(appDir, expectedAppExe)}，载荷架构未确认`)
    return
  }
  const machine = peMachine(payload)
  const actual = MACHINE_NAMES[machine] || `0x${machine.toString(16)}`
  if (actual === arch) {
    record("载荷架构", "PASS", `载荷 ${actual}（期望 ${arch}）`)
  } else {
    record("载荷架构", "FAIL", `载荷架构 ${actual} ≠ 期望 ${arch}（${relative(appDir, payload)}）`)
  }
}

export function checkInternalSignatures(
  appDir,
  arch,
  signOptions,
  record,
  checkFn = authentiCodeStatus,
) {
  const { appExe, expectedAppExe, obscuraExe, expectedObscuraExe } = resolveUnpackedBinaries(
    appDir,
    arch,
  )

  if (!appExe) {
    record(
      "Authenticode (主程序)",
      "SKIP",
      `未找到 ${relative(appDir, expectedAppExe)}，主程序签名未校验`,
    )
  } else {
    const sig = checkFn(appExe, signOptions)
    record("Authenticode (主程序)", sig.status, `${relative(appDir, appExe)} · ${sig.detail}`)
  }

  if (!obscuraExe) {
    record(
      "Authenticode (obscura)",
      "SKIP",
      `未找到 ${relative(appDir, expectedObscuraExe)}（可能启用了 SKIP_OBSCURA=1），跳过签名校验`,
    )
  } else {
    const sig = checkFn(obscuraExe, signOptions)
    record("Authenticode (obscura)", sig.status, `${relative(appDir, obscuraExe)} · ${sig.detail}`)
  }
}

function authentiCodeStatus(filePath, { requireSignature, allowUnsigned, skipSign }) {
  if (skipSign) {
    return { status: "SKIP", detail: "签名检查已按要求跳过（--skip-sign）" }
  }
  if (process.platform !== "win32") {
    return {
      status: "SKIP",
      detail: `非 Windows 宿主，未校验 Authenticode（当前 ${process.platform}）`,
    }
  }
  const escaped = filePath.replaceAll("'", "''")
  const cmd =
    "[Console]::OutputEncoding=[Text.Encoding]::UTF8; " +
    `(Get-AuthenticodeSignature -LiteralPath '${escaped}' | ` +
    'Select-Object @{n="Status";e={[string]$_.Status}},StatusMessage,' +
    '@{n="Signer";e={$_.SignerCertificate.Subject}},' +
    '@{n="Timestamp";e={$_.TimeStamperCertificate.Subject}} | ConvertTo-Json -Compress)'
  const res = spawnSync("powershell.exe", ["-NoProfile", "-Command", cmd], {
    encoding: "utf8",
    timeout: 60000,
  })
  if (res.status !== 0 || !res.stdout.trim()) {
    const err = (res.stderr || res.stdout || "PowerShell 执行失败").trim().split("\n")[0]
    return {
      status: requireSignature ? "FAIL" : "SKIP",
      detail: `签名校验未能执行（${err}）`,
    }
  }
  let info
  try {
    info = JSON.parse(res.stdout.trim())
  } catch {
    return { status: requireSignature ? "FAIL" : "SKIP", detail: "签名输出解析失败" }
  }
  const verdict = signatureVerdict(info.Status)
  if (verdict === "valid") {
    return {
      status: "PASS",
      detail: `Authenticode 有效 · 签发者 ${info.Signer || "(未知)"} · 时间戳 ${info.Timestamp ? "有" : "无（证书过期即失效）"}`,
    }
  }
  if (verdict === "notsigned") {
    if (allowUnsigned || !requireSignature) {
      return {
        status: "SKIP",
        detail: '未签名：分发前 SmartScreen 会拦截，需手动"仍要运行"',
      }
    }
    return {
      status: "FAIL",
      detail: "产物未签名（--require-signature）：确属无证书环境请加 --allow-unsigned",
    }
  }
  return {
    status: "FAIL",
    detail: `签名状态异常：${info.Status} ${info.StatusMessage || ""}`.trim(),
  }
}

async function main() {
  const pkg = JSON.parse(await readFile(join(APP_DIR, "package.json"), "utf8"))
  const version = valueOf("--version", pkg.version)
  const arch = valueOf("--arch", "x64")
  const dir = resolve(APP_DIR, valueOf("--dir", `out/make/squirrel.windows/${arch}`))
  const allowUnsigned = hasFlag("--allow-unsigned") || process.env.WIN_ALLOW_UNSIGNED === "1"
  const skipSign = hasFlag("--skip-sign")
  const requireSignature = hasFlag("--require-signature") && !allowUnsigned && !skipSign
  const strict = hasFlag("--strict")

  if (version !== pkg.version) {
    console.error(`✗ 版本不一致：--version ${version} 与 package.json ${pkg.version} 不符`)
    process.exit(1)
  }

  const results = []
  function record(name, status, detail) {
    results.push({ name, status, detail })
    const mark = status === "PASS" ? "✓" : status === "FAIL" ? "✗" : "!"
    console.log(`  ${mark} ${name}${detail ? ` — ${detail}` : ""}`)
  }

  console.log(`[finalize-win] ${pkg.productName || pkg.name} v${version}（win 收尾 + 校验）`)

  const ymlPath = join(dir, YML_NAME)
  if (!fs.existsSync(ymlPath)) {
    console.error(`✗ 缺少 ${ymlPath}：更新链路无从谈起（先跑 pnpm build:electron）`)
    process.exit(1)
  }
  record("latest.yml 存在", "PASS", relative(APP_DIR, ymlPath))

  const manifest = yaml.load(await readFile(ymlPath, "utf8")) ?? {}
  const manifestVersion = String(manifest.version ?? "")
  if (manifestVersion !== version) {
    record("清单版本", "FAIL", `清单 ${manifestVersion || "(空)"} ≠ 构建 ${version}`)
  } else {
    record("清单版本", "PASS", manifestVersion)
  }

  const entries = Array.isArray(manifest.files) ? manifest.files : []
  if (entries.length === 0) {
    record("files[]", "FAIL", "清单没有 files 条目")
  }

  const installed = new Set(await readdir(dir).catch(() => []))
  const rewritten = []
  for (const [index, entry] of entries.entries()) {
    const rawUrl = String(entry?.url ?? "")
    const diskName = decodeURIComponent(rawUrl.split("/").pop() ?? "")
    if (!diskName) {
      record(`files[${index}]`, "FAIL", "缺少 url")
      continue
    }

    let diskPath = join(dir, diskName)
    if (!fs.existsSync(diskPath)) {
      const candidate = [...installed].find(
        (name) =>
          name.toLowerCase().endsWith(".exe") &&
          name.includes(version) &&
          !name.includes("-windows-"),
      )
      if (!candidate) {
        record(`files[${index}]`, "FAIL", `${diskName} 不在磁盘上`)
        continue
      }
      warn(`清单 url ${diskName} 不存在，改用磁盘上的 ${candidate}`)
      diskPath = join(dir, candidate)
    }

    const finalName = asciiName(basename(diskPath), version, arch)
    const finalPath = join(dir, finalName)
    if (finalPath !== diskPath) {
      await rename(diskPath, finalPath)
      log(`重命名为 ASCII：${finalName}`)
    }

    const actualHash = digest(finalPath)
    const actualSize = fs.statSync(finalPath).size
    const expectedHash = String(entry?.sha512 ?? "")
    const expectedSize = Number(entry?.size ?? -1)
    const hashOk = expectedHash === actualHash
    const sizeOk = expectedSize === actualSize

    record(
      `files[${index}] ${finalName}`,
      hashOk && sizeOk ? "PASS" : "FAIL",
      hashOk && sizeOk
        ? `${(actualSize / 1024 / 1024).toFixed(1)} MB`
        : `sha512 ${hashOk ? "ok" : "mismatch"} / size ${sizeOk ? "ok" : `${expectedSize}≠${actualSize}`}`,
    )

    rewritten.push({ url: finalName, sha512: actualHash, size: actualSize })
  }

  checkPayloadArch(APP_DIR, arch, record)

  const signOptions = { requireSignature, allowUnsigned, skipSign }
  const installer = rewritten[0]?.url
  if (installer) {
    const signature = authentiCodeStatus(join(dir, installer), signOptions)
    record("Authenticode (安装包)", signature.status, signature.detail)
  }
  checkInternalSignatures(APP_DIR, arch, signOptions, record)

  const commit = (() => {
    try {
      return execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim()
    } catch {
      return null
    }
  })()
  await mkdir(dir, { recursive: true })
  await writeFile(
    join(dir, MANIFEST_NAME),
    `${JSON.stringify(
      {
        product: "desktop",
        platform: "windows",
        arch,
        version,
        commit,
        generatedAt: new Date().toISOString(),
        checks: results,
        files: rewritten,
      },
      null,
      2,
    )}\n`,
    "utf8",
  )

  const failed = results.filter((item) => item.status === "FAIL")
  const skipped = results.filter((item) => item.status === "SKIP")

  if (failed.length === 0 && rewritten.length > 0) {
    manifest.files = rewritten
    manifest.path = rewritten[0].url
    manifest.releaseDate = new Date().toISOString()
    await writeFile(ymlPath, yaml.dump(manifest, { lineWidth: -1 }), "utf8")
    log(`${YML_NAME} 已按实际字节重写`)
  } else if (failed.length > 0) {
    warn(`${YML_NAME} 未改写：断言失败时不得用磁盘字节覆盖清单`)
  }

  console.log("")
  console.log(
    `[finalize-win 结果] PASS ${results.filter((r) => r.status === "PASS").length} · SKIP ${skipped.length} · FAIL ${failed.length}`,
  )
  if (failed.length > 0) {
    console.error(`✗ ${failed.length} 项断言失败`)
    process.exit(1)
  }
  if (strict && skipped.length > 0) {
    console.error(`✗ --strict：存在 ${skipped.length} 项 SKIP`)
    process.exit(3)
  }
  log(`Windows 产物校验通过：${relative(APP_DIR, dir)}/`)
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  await main()
}
