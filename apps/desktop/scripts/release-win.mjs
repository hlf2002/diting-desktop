#!/usr/bin/env node
/**
 * 谛听 Windows 发布脚本：构建(+签名) → 收尾断言 → OTA 元数据(合并) → GitHub Release → 七牛 → 可选 OTA 同步
 *
 * 用法：
 *   node scripts/release-win.mjs                    # 全量构建 + 签名 + 校验 + 上传
 *   node scripts/release-win.mjs --skip-build       # 复用 out/make 下已有安装包
 *   node scripts/release-win.mjs --no-upload        # 只产出产物与 OTA 元数据，不发 GitHub Release
 *   node scripts/release-win.mjs --skip-qiniu       # 不上传七牛
 *   node scripts/release-win.mjs --allow-unsigned   # 允许无证书出未签名包
 *   node scripts/release-win.mjs --skip-sign        # 跳过签名
 *   node scripts/release-win.mjs --tag desktop/v1.17.0
 *   node scripts/release-win.mjs --sync-ota         # 上传后立即触发 OTA Worker 同步
 *
 * 产物：
 *   out/make/squirrel.windows/x64/diting-<version>-windows-x64.exe
 *   out/make/squirrel.windows/x64/latest.yml
 *   dist/ota-release.json
 */
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import { fileURLToPath } from "node:url"

import { dirname, join, resolve } from "pathe"

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const APP_DIR = resolve(SCRIPT_DIR, "..")
const TAG_RE = /^desktop\/v\d+\.\d+\.\d+$/

function log(msg) {
  console.log(`▸ ${msg}`)
}
function warn(msg) {
  console.warn(`! ${msg}`)
}
function die(msg, code = 1) {
  console.error(`✗ ${msg}`)
  process.exit(code)
}

function runNode(scriptPath, args, { cwd = APP_DIR } = {}) {
  const r = spawnSync(process.execPath, [scriptPath, ...args], {
    stdio: "inherit",
    cwd,
  })
  if (r.error) die(`${scriptPath} 启动失败：${r.error.message}`)
  if (r.status !== 0) process.exit(r.status || 1)
}

function runCmd(command, args, { cwd = APP_DIR, capture = false } = {}) {
  const r = spawnSync(command, args, {
    stdio: capture ? "pipe" : "inherit",
    encoding: "utf8",
    cwd,
  })
  return r
}

function resolvePython() {
  const candidates = [
    process.env.QINIU_PY,
    process.env.WIN_SIMPLYSIGN_PYTHON,
    process.env.PYTHON,
    "python",
    "python3",
  ].filter(Boolean)
  for (const cmd of candidates) {
    const r = spawnSync(cmd, ["--version"], { stdio: "ignore" })
    if (r.status === 0) return cmd
  }
  return null
}

function parseArgs(argv) {
  const opts = {
    skipBuild: false,
    upload: true,
    qiniu: true,
    skipSign: false,
    allowUnsigned: process.env.WIN_ALLOW_UNSIGNED === "1",
    syncOta: process.env.SYNC_OTA === "1",
    tag: process.env.TAG || "",
    arch: "x64",
    repo: process.env.REPO || "hlf2002/diting-desktop",
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === "--skip-build") opts.skipBuild = true
    else if (a === "--no-upload") opts.upload = false
    else if (a === "--skip-qiniu") opts.qiniu = false
    else if (a === "--skip-sign") opts.skipSign = true
    else if (a === "--allow-unsigned") opts.allowUnsigned = true
    else if (a === "--sync-ota") opts.syncOta = true
    else if (a === "--tag") {
      opts.tag = argv[++i] || ""
      if (!opts.tag) die("--tag 缺少取值", 2)
    } else if (a === "--arch") {
      opts.arch = argv[++i] || ""
      if (!opts.arch) die("--arch 缺少取值", 2)
    } else if (a === "--repo") {
      opts.repo = argv[++i] || ""
      if (!opts.repo) die("--repo 缺少取值", 2)
    } else {
      die(`未知参数: ${a}`, 2)
    }
  }
  return opts
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  const pkg = JSON.parse(fs.readFileSync(join(APP_DIR, "package.json"), "utf8"))
  const version = pkg.version
  const tag = opts.tag || `desktop/v${version}`

  if (!TAG_RE.test(tag)) {
    die(`TAG=${tag} 不符合发布规范，必须为 desktop/vX.Y.Z`, 2)
  }
  if (tag !== `desktop/v${version}`) {
    die(`TAG=${tag} 与 package.json version=${version} 不一致`, 2)
  }

  log(`版本 ${version} / tag ${tag} / arch ${opts.arch} / repo ${opts.repo}`)

  // 1) 构建 + 签名（win-sign.mjs 负责 SimplySign 登录、PIN 预热与 pnpm build:electron）
  if (!opts.skipBuild) {
    const signArgs = []
    if (opts.skipSign) signArgs.push("--no-sign")
    if (opts.allowUnsigned) signArgs.push("--allow-unsigned")
    runNode(join(SCRIPT_DIR, "win-sign.mjs"), signArgs)
  } else {
    log("--skip-build：复用 out/make 下已有安装包")
  }

  // 2) 收尾断言（ASCII 改名 + latest.yml 三断言 + 架构 + Authenticode）
  const makeDir = join("out", "make", "squirrel.windows", opts.arch)
  const finalizeArgs = ["--version", version, "--arch", opts.arch, "--dir", makeDir]
  if (opts.skipSign) {
    finalizeArgs.push("--skip-sign")
  } else if (opts.allowUnsigned) {
    finalizeArgs.push("--allow-unsigned")
  } else {
    finalizeArgs.push("--require-signature")
  }
  runNode(join(SCRIPT_DIR, "finalize-win.mjs"), finalizeArgs)

  const exePath = join(APP_DIR, makeDir, `diting-${version}-windows-${opts.arch}.exe`)
  const ymlPath = join(APP_DIR, makeDir, "latest.yml")
  if (!fs.existsSync(exePath) || !fs.existsSync(ymlPath)) {
    die(`缺少交付文件：${exePath} 或 ${ymlPath}`)
  }

  // 3) 生成 OTA 元数据（发布模式下自动合并同 tag 上已有平台的 ota-release.json）
  const otaArgs = [
    "--platform",
    "windows",
    "--version",
    version,
    "--arch",
    opts.arch,
    "--tag",
    tag,
    "--repo",
    opts.repo,
    "--win-dir",
    makeDir,
    "--out",
    "dist/ota-release.json",
  ]
  if (opts.upload) {
    otaArgs.push("--merge-release")
  }
  runNode(join(SCRIPT_DIR, "publish-ota.mjs"), otaArgs)

  // 4) 上传 GitHub Release
  if (opts.upload) {
    log(`上传 Release ${tag}`)
    const view = runCmd("gh", ["release", "view", tag, "-R", opts.repo], { capture: true })
    if (view.status !== 0) {
      const notesFile = join(APP_DIR, "changelog", `${version}.md`)
      const createArgs = ["release", "create", tag, "-R", opts.repo, "--title", `谛听 ${version}`]
      if (fs.existsSync(notesFile)) {
        createArgs.push("--notes-file", notesFile)
      } else {
        createArgs.push("--notes", `谛听 ${version} 桌面端发布包。`)
      }
      const created = runCmd("gh", createArgs)
      if (created.status !== 0) die(`gh release create ${tag} 失败`)
    }
    const uploaded = runCmd("gh", [
      "release",
      "upload",
      tag,
      exePath,
      ymlPath,
      join(APP_DIR, "dist", "ota-release.json"),
      "-R",
      opts.repo,
      "--clobber",
    ])
    if (uploaded.status !== 0) die(`gh release upload ${tag} 失败`)
    runCmd("gh", [
      "release",
      "view",
      tag,
      "-R",
      opts.repo,
      "--json",
      "url,assets",
      "-q",
      ".url, (.assets[].name)",
    ])
  } else {
    log("已跳过 GitHub Release 上传（--no-upload）")
  }

  // 5) 上传七牛云（固定 key，不带版本号；每次发版覆盖同名对象）
  if (opts.qiniu) {
    const bucket = process.env.QINIU_BUCKET || "res-7373"
    const prefix = process.env.QINIU_PREFIX || "diting"
    const py = resolvePython()
    if (!py) {
      die("未找到 Python 解释器（用于执行 scripts/upload-qiniu.py）")
    }
    const key = `${prefix}/diting-win-${opts.arch}.exe`
    log(`上传七牛 ${bucket}:${key}（${py}）`)
    const q = runCmd(py, [join(SCRIPT_DIR, "upload-qiniu.py"), exePath, key, "--bucket", bucket])
    if (q.status !== 0) die(`七牛上传失败：${key}`)
    log(`七牛地址：https://res.7373.com.cn/${key}`)
  } else {
    log("已跳过七牛上传（--skip-qiniu）")
  }

  // 6) 可选：立即触发 OTA 同步
  if (opts.syncOta) {
    if (!opts.upload) {
      warn("--sync-ota 需配合上传使用（已跳过上传时 Worker 拉不到新版本）")
    } else {
      log("触发 OTA 同步")
      runNode(join(SCRIPT_DIR, "publish-ota.mjs"), [
        "--sync-only",
        "--version",
        version,
        "--tag",
        tag,
      ])
    }
  } else {
    warn("未触发立即同步（设 SYNC_OTA=1 或等 Worker 5 分钟定时同步）")
  }

  log("完成")
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main()
}
