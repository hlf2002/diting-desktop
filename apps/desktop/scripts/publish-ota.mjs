#!/usr/bin/env node
/**
 * Build `ota-release.json` for the desktop direct-download channel (macOS & Windows).
 *
 * Why this exists: the OTA worker only ingests GitHub Releases that carry an
 * `ota-release.json` asset with `schemaVersion: 2`. When macOS and Windows are built
 * on separate machines and published to the same `desktop/vX.Y.Z` GitHub Release,
 * `--merge-release` downloads the existing `ota-release.json` (if present) and merges
 * `desktop.app.platforms` so neither platform overwrites the other.
 *
 * Usage:
 *   node scripts/publish-ota.mjs [--platform macos|windows|all] [--version 1.17.0]
 *                                [--arch arm64|x64] [--channel stable]
 *                                [--tag desktop/v1.17.0] [--repo hlf2002/diting-desktop]
 *                                [--mac-dir out/make] [--win-dir out/make/squirrel.windows/x64]
 *                                [--out dist/ota-release.json]
 *                                [--merge-release] [--merge-file path] [--sync] [--sync-only]
 *
 * Exit codes: 0 written (and synced when asked); 1 invalid inputs; 2 usage error;
 *             3 unsupported release mode; 4 sync failed.
 */
import { execFileSync, spawnSync } from "node:child_process"
import fs from "node:fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"

import * as yaml from "js-yaml"
import { basename, dirname, join, relative, resolve } from "pathe"

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const APP_DIR = resolve(SCRIPT_DIR, "..")
const SEMVER = /^\d+\.\d+\.\d+$/
const SHA512 = /^[A-Z0-9+/=]+$/i

const log = (message) => console.log(`▸ ${message}`)
const warn = (message) => console.warn(`! ${message}`)
const die = (message, code = 1) => {
  console.error(`✗ ${message}`)
  process.exit(code)
}

function parseCliArgs(argv) {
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
  return { hasFlag, valueOf }
}

function gitCommit() {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim()
  } catch {
    return null
  }
}

async function readJson(filePath) {
  return JSON.parse(await readFile(filePath, "utf8"))
}

/**
 * Parse a `latest*.yml` manifest and validate every referenced file on disk.
 * Pure helper exported for tests.
 */
export function buildPlatformEntry({ platformKey, ymlText, dir, version, arch, repo, tag }) {
  const ymlName = platformKey === "macos" ? "latest-mac.yml" : "latest.yml"
  const yml = yaml.load(ymlText) ?? {}
  if (String(yml.version) !== version) {
    throw new Error(`${ymlName} 版本 ${yml.version} 与 ${version} 不符`)
  }
  const entries = Array.isArray(yml.files) ? yml.files : []
  if (entries.length === 0) {
    throw new Error(`${ymlName} 没有 files 条目`)
  }

  const assetBase = `https://github.com/${repo}/releases/download/${tag}`
  const files = entries.map((entry, index) => {
    const filename = basename(String(entry?.url ?? ""))
    const sha512 = String(entry?.sha512 ?? "")
    const size = Number(entry?.size ?? -1)
    if (!filename) throw new Error(`${ymlName} files[${index}] 缺少 url`)
    if (!SHA512.test(sha512)) throw new Error(`${ymlName} files[${index}] sha512 非法`)
    if (!Number.isInteger(size) || size < 0) throw new Error(`${ymlName} files[${index}] size 非法`)
    if (!fs.existsSync(join(dir, filename))) {
      throw new Error(`${ymlName} files[${index}] ${filename} 不在 ${dir} 中`)
    }
    return {
      filename,
      sha512,
      size,
      downloadUrl: `${assetBase}/${encodeURIComponent(filename)}`,
    }
  })

  if (platformKey === "macos" && !files[0].filename.endsWith(".zip")) {
    throw new Error(
      `macOS files[0] 必须是 zip（当前 ${files[0].filename}），否则 electron-updater 会拿到 dmg`,
    )
  }
  if (platformKey === "windows" && !files[0].filename.endsWith(".exe")) {
    throw new Error(`Windows files[0] 必须是 exe（当前 ${files[0].filename}）`)
  }

  return {
    platform: `${platformKey}-${arch}`,
    releaseDate: yml.releaseDate ?? new Date().toISOString(),
    manifest: {
      name: ymlName,
      path: ymlName,
      downloadUrl: `${assetBase}/${ymlName}`,
    },
    files,
  }
}

/**
 * Merge newly generated platform entries into an existing ota-release.json payload.
 * Refuses to merge across mismatched releaseVersion or git.tag.
 */
export function mergeOtaPlatforms(existingMetadata, nextPlatforms, { version, tag }) {
  if (!existingMetadata || typeof existingMetadata !== "object") {
    return { ...nextPlatforms }
  }
  if (existingMetadata.releaseVersion && existingMetadata.releaseVersion !== version) {
    throw new Error(
      `已有 ota-release.json 版本 ${existingMetadata.releaseVersion} 与当前 ${version} 不符，拒绝合并`,
    )
  }
  if (existingMetadata.git?.tag && existingMetadata.git.tag !== tag) {
    throw new Error(
      `已有 ota-release.json tag ${existingMetadata.git.tag} 与当前 ${tag} 不符，拒绝合并`,
    )
  }
  const existingPlatforms = existingMetadata.desktop?.app?.platforms ?? {}
  return {
    ...existingPlatforms,
    ...nextPlatforms,
  }
}

async function fetchExistingReleaseOta(repo, tag) {
  const tempDir = await mkdtemp(join(tmpdir(), "diting-ota-merge-"))
  try {
    const view = spawnSync("gh", ["release", "view", tag, "-R", repo, "--json", "assets"], {
      encoding: "utf8",
    })
    if (view.status !== 0) {
      const detail = view.error?.message || `${view.stderr || ""} ${view.stdout || ""}`.trim()
      if (!view.error && /release not found|not found/i.test(detail)) {
        return null
      }
      throw new Error(
        `查询 Release ${tag} 失败，拒绝在不确认已有资产时覆写 ota-release.json：${detail || view.status}`,
      )
    }
    const data = JSON.parse(view.stdout || "{}")
    const hasOta =
      Array.isArray(data.assets) && data.assets.some((a) => a.name === "ota-release.json")
    if (!hasOta) return null

    const dl = spawnSync(
      "gh",
      ["release", "download", tag, "-R", repo, "-p", "ota-release.json", "-D", tempDir],
      { encoding: "utf8" },
    )
    if (dl.status !== 0) {
      throw new Error(
        `Release ${tag} 已存在 ota-release.json，但下载失败（${dl.stderr?.trim() || dl.status}），中止以避免覆盖已有平台`,
      )
    }
    return await readJson(join(tempDir, "ota-release.json"))
  } finally {
    await rm(tempDir, { recursive: true, force: true })
  }
}

async function main() {
  const { hasFlag, valueOf } = parseCliArgs(process.argv.slice(2))
  const pkg = await readJson(join(APP_DIR, "package.json"))
  const version = valueOf("--version", pkg.version)
  const defaultPlatform = process.platform === "win32" ? "windows" : "macos"
  const platformArg = valueOf("--platform", defaultPlatform)
  const arch = valueOf(
    "--arch",
    platformArg === "windows" ? "x64" : process.arch === "arm64" ? "arm64" : "x64",
  )
  const channel = valueOf("--channel", "stable")
  const tag = valueOf("--tag", `desktop/v${version}`)
  const repo = valueOf("--repo", "hlf2002/diting-desktop")
  const macDir = resolve(APP_DIR, valueOf("--mac-dir", valueOf("--dir", "out/make")))
  const winDir = resolve(
    APP_DIR,
    valueOf("--win-dir", valueOf("--dir", `out/make/squirrel.windows/${arch}`)),
  )
  const outPath = resolve(APP_DIR, valueOf("--out", "dist/ota-release.json"))
  const otaBase = valueOf(
    "--base-url",
    process.env.OTA_BASE_URL ?? "https://ota.diting.7373.com.cn",
  )
  const mergeFile = valueOf("--merge-file", "")
  const mergeRelease = hasFlag("--merge-release")
  const shouldSync = hasFlag("--sync") || hasFlag("--sync-only")
  const syncOnly = hasFlag("--sync-only")

  if (syncOnly) {
    await triggerOtaSync({ otaBase, tag, version })
    return
  }

  if (!["macos", "windows", "all"].includes(platformArg)) {
    die(`--platform 仅支持 macos|windows|all，当前=${platformArg}`, 2)
  }
  if (!SEMVER.test(version)) {
    die(`版本必须是纯 x.y.z：${version}`)
  }

  let releaseConfig = {}
  try {
    releaseConfig = await readJson(join(APP_DIR, "release.json"))
  } catch {
    warn("未找到 release.json，按 binary 处理")
  }
  if (releaseConfig.mode === "ota") {
    die(
      "release.json 为 ota 模式：该模式需要 renderer 产物（manifest.yml + dist.tar.zst），" +
        "本地打包流程无法生成，请走 GitHub Actions 的 build-ota-release 流程",
      3,
    )
  }

  const commit = gitCommit()
  if (!commit || commit.length < 7) {
    die("无法取得 git commit，无法生成 OTA 元数据（需在 git 仓库内执行）")
  }

  const targetPlatforms = platformArg === "all" ? ["macos", "windows"] : [platformArg]
  const nextPlatforms = {}

  for (const platformKey of targetPlatforms) {
    const dir = platformKey === "macos" ? macDir : winDir
    const ymlName = platformKey === "macos" ? "latest-mac.yml" : "latest.yml"
    const ymlPath = join(dir, ymlName)
    if (!fs.existsSync(ymlPath)) {
      die(`缺少 ${ymlPath}，先执行 finalize-${platformKey === "macos" ? "mac" : "win"}.mjs`)
    }
    try {
      nextPlatforms[platformKey] = buildPlatformEntry({
        platformKey,
        ymlText: await readFile(ymlPath, "utf8"),
        dir,
        version,
        arch: platformKey === "windows" ? valueOf("--arch", "x64") : arch,
        repo,
        tag,
      })
    } catch (error) {
      die(error instanceof Error ? error.message : String(error))
    }
  }

  let existingMetadata = null
  if (mergeFile && fs.existsSync(resolve(APP_DIR, mergeFile))) {
    existingMetadata = await readJson(resolve(APP_DIR, mergeFile))
  } else if (mergeRelease) {
    try {
      existingMetadata = await fetchExistingReleaseOta(repo, tag)
    } catch (error) {
      die(error instanceof Error ? error.message : String(error))
    }
    if (existingMetadata) {
      const existingKeys = Object.keys(existingMetadata.desktop?.app?.platforms ?? {})
      log(
        `已读取 Release ${tag} 现有 ota-release.json（含平台：${existingKeys.join(", ") || "无"}）`,
      )
    }
  }

  let mergedPlatforms
  try {
    mergedPlatforms = mergeOtaPlatforms(existingMetadata, nextPlatforms, { version, tag })
  } catch (error) {
    die(error instanceof Error ? error.message : String(error))
  }

  const runtimeVersion = pkg.runtimeVersion ?? null
  const metadata = {
    schemaVersion: 2,
    product: "desktop",
    channel,
    releaseVersion: version,
    releaseKind: "binary",
    runtimeVersion: null,
    publishedAt: new Date().toISOString(),
    git: { tag, commit },
    policy: {
      required: false,
      minSupportedBinaryVersion: version,
      message: null,
      distributions: {},
    },
    desktop: {
      renderer: null,
      app: {
        platforms: mergedPlatforms,
      },
    },
  }

  if (runtimeVersion && runtimeVersion !== version) {
    warn(
      `package.json runtimeVersion=${runtimeVersion} 与版本 ${version} 不一致：` +
        "binary 发布应使二者相同（release-plan.json 的 build 模式会保证这点）",
    )
  }

  await mkdir(dirname(outPath), { recursive: true })
  await writeFile(outPath, `${JSON.stringify(metadata, null, 2)}\n`, "utf8")
  log(`已写入 ${relative(APP_DIR, outPath)}`)
  console.log(
    `  releaseVersion ${version} / tag ${tag} / channel ${channel} / platforms=${Object.keys(mergedPlatforms).join("+")}`,
  )
  for (const [key, payload] of Object.entries(mergedPlatforms)) {
    for (const file of payload.files) {
      console.log(`  [${key}] ${file.filename}  ${(file.size / 1024 / 1024).toFixed(1)} MB`)
    }
  }

  if (!shouldSync) {
    log("未触发 OTA 同步（加 --sync 可在上传完成后立即让 Worker 拉取）")
    return
  }

  await triggerOtaSync({ otaBase, tag, version })
}

async function triggerOtaSync({ otaBase, tag, version }) {
  const token = process.env.OTA_SYNC_TOKEN
  if (!token) {
    die("--sync 需要 OTA_SYNC_TOKEN 环境变量", 2)
  }
  const headerName = process.env.OTA_SYNC_TOKEN_HEADER ?? "x-ota-sync-token"
  log(`触发同步：POST ${otaBase}/internal/sync`)
  const response = await fetch(`${otaBase}/internal/sync`, {
    method: "POST",
    headers: { [headerName]: token },
  })
  if (!response.ok) {
    die(`同步失败：HTTP ${response.status} ${await response.text()}`, 4)
  }

  const expectedTag = tag
  const deadline = Date.now() + 10 * 60 * 1000
  while (Date.now() < deadline) {
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 15_000))
    try {
      const versions = await (await fetch(`${otaBase}/versions`, { cache: "no-store" })).json()
      const desktop = versions?.github?.desktop
      if (desktop && (desktop.tag === expectedTag || desktop.version === version)) {
        log(`Worker 已收录：${desktop.version} (${desktop.tag})`)
        return
      }
      log(`等待 Worker 收录，当前 ${desktop?.version ?? "无"}`)
    } catch (error) {
      warn(`查询 /versions 失败：${error.message}`)
    }
  }
  die("同步后 10 分钟内 /versions 仍未出现该版本", 4)
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  await main()
}
