#!/usr/bin/env node
/**
 * 打包机 win 入口：模式/tag 校验 → 凭据预检 → 磁盘/RSSHub 引擎前置 → 调 release-win.mjs → 交付复核
 *
 * 用法（仓库根或 apps/desktop 目录）：
 *   node apps/desktop/scripts/package-win.mjs --mode local
 *   node apps/desktop/scripts/package-win.mjs --mode publish --ref desktop/v1.17.0
 *   WIN_ALLOW_UNSIGNED=1 node apps/desktop/scripts/package-win.mjs --mode local
 *
 * 由 deploy/deploy.sh 的 win 分支经 SSH 调用；本地手动跑效果一致。
 */
import { execFileSync, spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import { fileURLToPath } from "node:url"

import { dirname, join, resolve } from "pathe"

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const APP_DIR = resolve(SCRIPT_DIR, "..")
const REPO_ROOT = resolve(APP_DIR, "../..")

function log(msg) {
  console.log(`▸ ${msg}`)
}
function die(msg, code = 1) {
  console.error(`✗ ${msg}`)
  process.exit(code)
}

function parseArgs(argv) {
  const opts = {
    mode: "local",
    ref: "",
    arch: "x64",
    skipBuild: false,
    skipSign: process.env.SKIP_SIGNING === "1",
    allowUnsigned: process.env.WIN_ALLOW_UNSIGNED === "1",
    skipGithub: process.env.SKIP_GITHUB === "1",
    skipQiniu: process.env.SKIP_QINIU === "1",
    syncOta: process.env.SYNC_OTA === "1",
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === "--mode") opts.mode = argv[++i] || ""
    else if (a === "--ref") opts.ref = argv[++i] || ""
    else if (a === "--arch") opts.arch = argv[++i] || ""
    else if (a === "--skip-build") opts.skipBuild = true
    else if (a === "--skip-sign") opts.skipSign = true
    else if (a === "--allow-unsigned") opts.allowUnsigned = true
    else if (a === "--no-upload") opts.skipGithub = true
    else if (a === "--skip-qiniu") opts.skipQiniu = true
    else if (a === "--sync-ota") opts.syncOta = true
    else {
      die(
        `未知参数：${a}（支持 --mode local|publish / --ref / --arch / --skip-build / --skip-sign / --allow-unsigned / --no-upload / --skip-qiniu / --sync-ota）`,
        2,
      )
    }
  }
  if (opts.mode !== "local" && opts.mode !== "publish") {
    die(`MODE 仅支持 local|publish，当前 MODE=${opts.mode}`, 2)
  }
  return opts
}

function checkQiniuCredentials() {
  if (
    (process.env.QINIU_AK && process.env.QINIU_SK) ||
    (process.env.QINIU_ACCESS_KEY && process.env.QINIU_SECRET_KEY)
  ) {
    return true
  }
  const credFile = join(os.homedir(), ".config", "qiniu", "credentials")
  if (fs.existsSync(credFile)) {
    const text = fs.readFileSync(credFile, "utf8")
    if (/ak\s*=/.test(text) && /sk\s*=/.test(text)) return true
  }
  for (const cfgPath of [
    join(APP_DIR, ".release.config.json"),
    join(REPO_ROOT, ".release.config.json"),
  ]) {
    if (!fs.existsSync(cfgPath)) continue
    try {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"))
      if (cfg?.qiniu?.accessKey && cfg?.qiniu?.secretKey) return true
    } catch {
      // ignore invalid json here; upload script reports details
    }
  }
  return false
}

function checkPublishPreflight(opts) {
  if (opts.mode !== "publish") return
  if (!opts.skipGithub) {
    const gh = spawnSync("gh", ["auth", "status"], { encoding: "utf8" })
    if (gh.error || gh.status !== 0) {
      die(
        "MODE=publish 需要已登录的 gh CLI（用于上传 GitHub Release 与合并 ota-release.json）\n" +
          "  处置：在打包机执行 gh auth login，或传 --no-upload 跳过 GitHub",
      )
    }
  }
  if (!opts.skipQiniu && !checkQiniuCredentials()) {
    die(
      "MODE=publish 缺少七牛凭据（构建前拦截，避免跑完构建才失败）\n" +
        "  处置：配置 QINIU_AK/QINIU_SK（或 QINIU_ACCESS_KEY/QINIU_SECRET_KEY）、~/.config/qiniu/credentials 或 .release.config.json",
    )
  }
}

function checkDiskSpace() {
  if (typeof fs.statfsSync !== "function") return
  try {
    const stat = fs.statfsSync(REPO_ROOT)
    const freeGb = Math.floor((Number(stat.bavail) * Number(stat.bsize)) / 1024 ** 3)
    if (freeGb < 8) {
      die(`项目卷可用空间 ${freeGb}GB < 8GB：打包 + Squirrel 安装包至少需要 8GB`)
    }
    log(`磁盘：项目卷可用 ${freeGb}GB`)
  } catch {
    // non-fatal on exotic filesystems
  }
}

function ensureRsshubRuntime(mode) {
  const distLib = join(APP_DIR, "rsshub-runtime", "dist-lib")
  const obscuraExe = join(APP_DIR, "rsshub-runtime", "bin", "obscura.exe")
  if (fs.existsSync(distLib)) {
    if (mode === "publish" && !fs.existsSync(obscuraExe)) {
      die(
        "MODE=publish 要求打包 apps/desktop/rsshub-runtime/bin/obscura.exe（当前缺失，可能上次构建启用了 SKIP_OBSCURA=1）\n" +
          "  处置：补齐 obscura.exe（OBSCURA_BIN 或 ~/.local/bin/obscura.exe）并重跑 prepare-rsshub-runtime.mjs",
        3,
      )
    }
    log("rsshub-runtime 就绪")
    return
  }
  const sourceDir = process.env.RSSHUB_SOURCE_DIR
  if (sourceDir && fs.existsSync(join(sourceDir, "dist-lib"))) {
    log(`准备 rsshub-runtime（源：${sourceDir}）`)
    const r = spawnSync(process.execPath, [join(SCRIPT_DIR, "prepare-rsshub-runtime.mjs")], {
      stdio: "inherit",
      cwd: APP_DIR,
    })
    if (r.status !== 0) die("prepare-rsshub-runtime 失败")
    if (mode === "publish" && !fs.existsSync(obscuraExe)) {
      die("MODE=publish 要求 apps/desktop/rsshub-runtime/bin/obscura.exe 存在", 3)
    }
    log("rsshub-runtime 就绪")
    return
  }
  die(
    "缺少 apps/desktop/rsshub-runtime/dist-lib（该目录被 gitignore，干净检出不会有）\n" +
      "  后果：客户端会静默回退到本机 127.0.0.1:1200，内置引擎失效\n" +
      "  处置：1) 在打包机准备 RSSHub 源码并先执行 npm run build:lib\n" +
      "        2) 设置 RSSHUB_SOURCE_DIR=<rsshub-app 路径> 后重跑\n" +
      "        3) 同时需要 obscura.exe（OBSCURA_BIN 或 ~/.local/bin/obscura.exe）\n" +
      "        4) 仅 local 调试缺少 obscura.exe 时，可设 SKIP_OBSCURA=1 先出包",
  )
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  const pkg = JSON.parse(fs.readFileSync(join(APP_DIR, "package.json"), "utf8"))
  const version = pkg.version
  const tag = process.env.TAG || `desktop/v${version}`

  if (opts.ref && opts.ref !== "main" && opts.ref !== tag) {
    die(
      `REF=${opts.ref} 与发布 tag ${tag} 不一致（package.json version=${version}）\n` +
        `  处置：在打包机上检出 ${tag}，或修正 package.json 版本后重试`,
    )
  }

  if (opts.mode === "publish") {
    if (!opts.ref) {
      let currentTag = ""
      try {
        currentTag = execFileSync("git", ["describe", "--tags", "--exact-match"], {
          cwd: APP_DIR,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        }).trim()
      } catch {
        currentTag = ""
      }
      if (!currentTag) {
        die(
          `MODE=publish 要求工作区位于 release tag 上（当前不是 tag 状态）\n  处置：git fetch --tags && git checkout --detach ${tag}`,
        )
      }
      if (currentTag !== tag) {
        die(`当前 tag ${currentTag} 与发布 tag ${tag} 不一致`)
      }
    } else if (opts.ref === "main") {
      die(`MODE=publish 必须从 release tag 触发（--ref ${tag}），不能从 main 直接发布`)
    }
  }

  if (opts.mode === "publish" && opts.allowUnsigned) {
    die("MODE=publish 下不允许 WIN_ALLOW_UNSIGNED=1 / --allow-unsigned（发布产物必须签名）", 3)
  }
  if (opts.mode === "publish" && process.env.SKIP_OBSCURA === "1") {
    die("MODE=publish 下不允许 SKIP_OBSCURA=1（正式发布包必须内置 bin/obscura.exe）", 3)
  }

  log(`版本 ${version} / tag ${tag} / 模式 ${opts.mode} / 架构 ${opts.arch}`)

  checkPublishPreflight(opts)
  checkDiskSpace()
  ensureRsshubRuntime(opts.mode)

  const releaseArgs = ["--tag", tag, "--arch", opts.arch]
  if (opts.mode === "local") {
    releaseArgs.push("--no-upload", "--skip-qiniu")
  } else {
    if (opts.skipGithub) releaseArgs.push("--no-upload")
    if (opts.skipQiniu) releaseArgs.push("--skip-qiniu")
  }
  if (opts.skipBuild) releaseArgs.push("--skip-build")
  if (opts.skipSign) releaseArgs.push("--skip-sign")
  if (opts.allowUnsigned) releaseArgs.push("--allow-unsigned")
  if (opts.syncOta) releaseArgs.push("--sync-ota")

  log(`调用 release-win.mjs ${releaseArgs.join(" ")}`)
  const r = spawnSync(process.execPath, [join(SCRIPT_DIR, "release-win.mjs"), ...releaseArgs], {
    stdio: "inherit",
    cwd: APP_DIR,
  })
  if (r.error) die(`release-win.mjs 启动失败：${r.error.message}`)
  if (r.status !== 0) die(`release-win.mjs 失败（退出码 ${r.status}）`, r.status || 1)

  const makeDir = join(APP_DIR, "out", "make", "squirrel.windows", opts.arch)
  const exe = join(makeDir, `diting-${version}-windows-${opts.arch}.exe`)
  const yml = join(makeDir, "latest.yml")
  for (const artifact of [exe, yml]) {
    if (!fs.existsSync(artifact)) die(`缺少交付文件：${artifact}`)
  }

  const exeMb = (fs.statSync(exe).size / 1024 / 1024).toFixed(1)
  log(`完成：${exe} (${exeMb} MB) + latest.yml`)
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main()
}
