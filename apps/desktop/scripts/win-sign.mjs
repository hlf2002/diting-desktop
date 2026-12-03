#!/usr/bin/env node
/**
 * Windows signing orchestrator for Electron Forge (MakerSquirrel):
 *   1. Ensure SimplySign Desktop is logged in (via `scripts/simplysign-login.py` when needed)
 *   2. Resolve signing credentials (CLI > env > .release.config.json > Cert:\CurrentUser\My)
 *   3. Prewarm SimplySign PIN/OTP using makecab + signtool before running the build
 *   4. Invoke `pnpm build:electron` with signing env vars (`WIN_SIGN_SHA1` / `WIN_TIMESTAMP_URL`)
 *
 * Usage:
 *   node scripts/win-sign.mjs [--sign-sha1 <thumbprint>] [--sign-subject <subject>]
 *                             [--allow-unsigned] [--no-sign] [--warmup]
 *                             [--login-only] [--skip-build] [--dry-run]
 *
 * Exit codes:
 *   0 success
 *   1 build failed
 *   2 signing source unresolved (missing cert / ambiguous / non-Windows host)
 *   3 prewarm failed/timeout
 *   4 SimplySign login failed or cert still absent after login
 */
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import { fileURLToPath } from "node:url"

import { dirname, join, resolve } from "pathe"

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const APP_DIR = resolve(SCRIPT_DIR, "..")
const REPO_ROOT = resolve(APP_DIR, "../..")

export const DEFAULT_TIMESTAMP = "http://timestamp.digicert.com"
export const MACHINE_NAMES = { 0x8664: "x64", 0xaa64: "arm64", 0x014c: "x86" }

function usage() {
  console.error(
    "用法: node scripts/win-sign.mjs [--sign-sha1 <指纹>] [--sign-subject <Subject>]\n" +
      "                  [--allow-unsigned] [--no-sign] [--warmup] [--login-only]\n" +
      "                  [--skip-build] [--dry-run]",
  )
  process.exit(2)
}

export function parseArgs(argv) {
  const o = {
    signSha1: "",
    signSubject: "",
    allowUnsigned: false,
    noSign: false,
    warmupOnly: false,
    loginOnly: false,
    skipBuild: false,
    dryRun: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === "--sign-sha1") o.signSha1 = (argv[++i] || "").trim()
    else if (a === "--sign-subject") o.signSubject = (argv[++i] || "").trim()
    else if (a === "--allow-unsigned") o.allowUnsigned = true
    else if (a === "--no-sign") o.noSign = true
    else if (a === "--warmup") o.warmupOnly = true
    else if (a === "--login-only") o.loginOnly = true
    else if (a === "--skip-build") o.skipBuild = true
    else if (a === "--dry-run") o.dryRun = true
    else usage()
  }
  return o
}

function readJsonSafe(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"))
  } catch {
    return null
  }
}

function loadConfig() {
  return (
    readJsonSafe(join(APP_DIR, ".release.config.json")) ||
    readJsonSafe(join(REPO_ROOT, ".release.config.json")) ||
    {}
  )
}

export function findUnsafeArgs(args) {
  return args.filter((a) => /[\s"]/.test(a))
}

/**
 * Pure function: resolve Windows signing credentials across 4 levels.
 * `certs === null` indicates a non-Windows host where Cert:\CurrentUser\My cannot be enumerated.
 */
export function resolveSigning({ cli, env, config, platform, certs }) {
  const cfgWin = (config && config.signing && config.signing.windows) || {}
  const timestampServer = cfgWin.timestampServer || env.WIN_TIMESTAMP_URL || DEFAULT_TIMESTAMP
  const base = {
    timestampServer,
    envPatch: {},
    canBuild: true,
    sha1: "",
    subject: "",
    reason: "",
  }

  if (cli.noSign || cfgWin.method === "none") {
    return {
      ...base,
      mode: "off",
      reason: cli.noSign
        ? "命令行 --no-sign（明确不签名）"
        : ".release.config.json 声明 method=none（明确不签名）",
    }
  }

  if (env.WIN_SIGN_PARAMS) {
    return {
      ...base,
      mode: "explicit",
      envPatch: { WIN_SIGN_PARAMS: env.WIN_SIGN_PARAMS, WIN_TIMESTAMP_URL: timestampServer },
      reason: "显式来源（WIN_SIGN_PARAMS）",
    }
  }

  const explicitSha1 = cli.signSha1 || env.WIN_SIGN_SHA1 || env.SIGN_SHA1 || ""
  const explicitSubject = cli.signSubject || env.WIN_SIGN_SUBJECT || ""
  if (explicitSha1 || explicitSubject) {
    const envPatch = { WIN_TIMESTAMP_URL: timestampServer }
    if (explicitSha1) envPatch.WIN_SIGN_SHA1 = explicitSha1
    if (explicitSubject) envPatch.WIN_SIGN_SUBJECT = explicitSubject
    return {
      ...base,
      mode: "explicit",
      envPatch,
      sha1: explicitSha1,
      subject: explicitSubject,
      reason: "显式来源（命令行/环境变量）",
    }
  }

  if (env.WINDOWS_CERTIFICATE_FILE && env.WINDOWS_CERTIFICATE_PASSWORD) {
    return {
      ...base,
      mode: "explicit",
      envPatch: {
        WINDOWS_CERTIFICATE_FILE: env.WINDOWS_CERTIFICATE_FILE,
        WINDOWS_CERTIFICATE_PASSWORD: env.WINDOWS_CERTIFICATE_PASSWORD,
        WIN_TIMESTAMP_URL: timestampServer,
      },
      reason: "显式来源（WINDOWS_CERTIFICATE_FILE）",
    }
  }

  if (cfgWin.certificateSha1 || cfgWin.certificateSubjectName || cfgWin.certificateFile) {
    const envPatch = { WIN_TIMESTAMP_URL: timestampServer }
    if (cfgWin.certificateSha1) envPatch.WIN_SIGN_SHA1 = cfgWin.certificateSha1
    if (cfgWin.certificateSubjectName) envPatch.WIN_SIGN_SUBJECT = cfgWin.certificateSubjectName
    if (cfgWin.certificateFile) envPatch.WINDOWS_CERTIFICATE_FILE = cfgWin.certificateFile
    if (cfgWin.certificatePassword)
      envPatch.WINDOWS_CERTIFICATE_PASSWORD = cfgWin.certificatePassword
    return {
      ...base,
      mode: "config",
      envPatch,
      sha1: cfgWin.certificateSha1 || "",
      subject: cfgWin.certificateSubjectName || "",
      reason: ".release.config.json signing.windows",
    }
  }

  if (certs === null || (platform && platform !== "win32")) {
    return {
      ...base,
      mode: "unavailable",
      canBuild: false,
      reason: "非 Windows 宿主，无法枚举证书存储（自动签名不生效）",
    }
  }

  if (certs.length === 1) {
    const cert = certs[0]
    return {
      ...base,
      mode: "auto",
      sha1: cert.thumbprint,
      cert,
      envPatch: {
        WIN_SIGN_SHA1: cert.thumbprint,
        WIN_TIMESTAMP_URL: timestampServer,
      },
      reason: "证书存储唯一可用证书（SimplySign 自动签名）",
    }
  }

  if (certs.length === 0) {
    return {
      ...base,
      mode: "missing",
      canBuild: false,
      reason: "证书存储中没有可用代码签名证书（SimplySign 未登录？）",
    }
  }

  return {
    ...base,
    mode: "ambiguous",
    canBuild: false,
    reason: `证书存储命中 ${certs.length} 张可用证书，不替你猜：请用 --sign-sha1 显式指定`,
    candidates: certs,
  }
}

/**
 * Pure function: decide whether SimplySign login should be attempted before cert enumeration.
 */
export function decideLogin({ cli, cfgWin, env, certs, platform }) {
  const raw = String(env.WIN_SIMPLYSIGN_LOGIN || "auto")
    .trim()
    .toLowerCase()
  const base = { mode: raw, attempt: false, reason: "" }

  if (cli.noSign || (cfgWin && cfgWin.method === "none")) {
    return { ...base, reason: "签名已显式关闭，不触碰 SimplySign" }
  }
  if (cli.dryRun) {
    return { ...base, reason: "dry-run 只打印决策，不执行登录" }
  }
  if (platform && platform !== "win32") {
    return { ...base, reason: "非 Windows 宿主，跳过登录（由签名来源解析给出不可用原因）" }
  }
  if (
    (env.WINDOWS_CERTIFICATE_FILE && env.WINDOWS_CERTIFICATE_PASSWORD) ||
    (cfgWin && cfgWin.certificateFile)
  ) {
    return { ...base, reason: "已指定 .pfx 文件证书，无需 SimplySign 登录" }
  }
  if (raw !== "off" && raw !== "auto" && raw !== "force") {
    return {
      ...base,
      mode: "off",
      reason: `WIN_SIMPLYSIGN_LOGIN=${raw} 非法（仅 off|auto|force），按 off 处理`,
    }
  }
  if (raw === "off") {
    return { ...base, reason: "WIN_SIMPLYSIGN_LOGIN=off" }
  }

  const count = Array.isArray(certs) ? certs.length : 0
  const hint = count > 0 ? `；存储中有 ${count} 张证书，可能是断开后的残留，不能当作已连接` : ""
  return {
    ...base,
    attempt: true,
    reason:
      (raw === "force"
        ? "force：强制重新登录"
        : "auto：先确保连接状态（脚本幂等，已连接直接返回）") + hint,
  }
}

export function enumerateCerts() {
  if (process.platform !== "win32") return null
  const out = join(os.tmpdir(), `win-sign-certs-${process.pid}.json`)
  const ps = [
    '$ErrorActionPreference="Stop";',
    "$c = @(Get-ChildItem Cert:\\CurrentUser\\My -CodeSigningCert | " +
      "Where-Object { $_.NotAfter -gt (Get-Date) -and $_.HasPrivateKey } | " +
      'Select-Object @{n="thumbprint";e={$_.Thumbprint}},@{n="subject";e={$_.Subject}},' +
      '@{n="notAfter";e={$_.NotAfter.ToString("s")}});',
    `@{certs=$c} | ConvertTo-Json -Compress | Set-Content -LiteralPath "${out}" -Encoding UTF8`,
  ].join(" ")
  const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], {
    encoding: "utf8",
    timeout: 60000,
  })
  try {
    if (r.status !== 0 || !fs.existsSync(out)) {
      throw new Error((r.stderr || r.stdout || "PowerShell 执行失败").trim().split("\n")[0])
    }
    const text = fs.readFileSync(out, "utf8").replace(/^\uFEFF/, "")
    const parsed = JSON.parse(text)
    return Array.isArray(parsed.certs) ? parsed.certs : []
  } finally {
    try {
      fs.unlinkSync(out)
    } catch {
      // ignore cleanup failure
    }
  }
}

function ensureSimplySignLogin() {
  if (process.platform !== "win32") {
    console.error(`✗ SimplySign 登录只能在 Windows 打包机执行（当前 ${process.platform}）`)
    return false
  }
  const script = join(SCRIPT_DIR, "simplysign-login.py")
  if (!fs.existsSync(script)) {
    console.error("✗ 未找到登录入口：apps/desktop/scripts/simplysign-login.py")
    return false
  }

  const timeoutSec = Number(process.env.WIN_SIMPLYSIGN_LOGIN_TIMEOUT || 180)
  if (!Number.isFinite(timeoutSec) || timeoutSec < 30) {
    console.error(
      `✗ WIN_SIMPLYSIGN_LOGIN_TIMEOUT 非法：${process.env.WIN_SIMPLYSIGN_LOGIN_TIMEOUT}`,
    )
    return false
  }
  const python = process.env.WIN_SIMPLYSIGN_PYTHON || "python"
  const loginTool = (process.env.WIN_SIMPLYSIGN_LOGIN_TOOL || "").trim()
  const args = [script]
  if (loginTool) args.push("--tool", loginTool)
  args.push("--timeout", String(timeoutSec))

  const toolDesc = loginTool
    ? `tool=${loginTool}`
    : "tool 取默认 D:\\work\\sign\\login_signing_tool.py"
  console.log(
    `▸ SimplySign 登录：${python} scripts/simplysign-login.py --timeout ${timeoutSec}（${toolDesc}）`,
  )
  const r = spawnSync(python, args, {
    stdio: "inherit",
    cwd: APP_DIR,
    timeout: (timeoutSec + 60) * 1000,
  })

  if (r.error) {
    if (r.error.code === "ENOENT") {
      console.error(`✗ 找不到 Python 解释器：${python}`)
      console.error("  用 WIN_SIMPLYSIGN_PYTHON 指定绝对路径，并确认已安装 pywinauto pillow")
    } else if (r.error.code === "ETIMEDOUT") {
      console.error(`✗ 登录入口总耗时超过 ${timeoutSec + 60}s 被终止`)
    } else {
      console.error(`✗ 启动登录入口失败：${r.error.message}`)
    }
    return false
  }
  if (r.status !== 0) {
    console.error(`✗ SimplySign 登录失败（退出码 ${r.status}）。详细输出见上方 sign.log 片段。`)
    return false
  }
  return true
}

function findSigntool() {
  const explicit = (process.env.WIN_SIGNTOOL_PATH || process.env.WINDOWS_SIGNTOOL_PATH || "").trim()
  if (explicit && fs.existsSync(explicit)) return explicit

  const kitRoot = "C:/Program Files (x86)/Windows Kits/10/bin"
  try {
    const versions = fs
      .readdirSync(kitRoot)
      .filter((d) => /^\d+\.\d+\.\d+(?:\.\d+)?$/.test(d))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
    for (const v of versions) {
      for (const arch of ["x64", "x86"]) {
        const p = join(kitRoot, v, arch, "signtool.exe")
        if (fs.existsSync(p)) return p
      }
    }
    const legacy = join(kitRoot, "x64", "signtool.exe")
    if (fs.existsSync(legacy)) return legacy
  } catch {
    // directory absent
  }
  const onPath = spawnSync("where.exe", ["signtool.exe"], { encoding: "utf8" })
  if (onPath.status === 0 && onPath.stdout.trim()) {
    return onPath.stdout.trim().split(/\r?\n/)[0]
  }
  return null
}

function prewarm(resolution, timestampServer) {
  if (process.platform !== "win32") return true
  if (!resolution.sha1 && !resolution.subject) return true
  const signtool = findSigntool()
  const scratchDir = fs.mkdtempSync(join(os.tmpdir(), "win-sign-prewarm-"))
  const dummy = join(scratchDir, "dummy.txt")
  const scratch = join(scratchDir, "prewarm.cab")
  try {
    if (!signtool) {
      console.log("▸ 未找到 Windows SDK signtool.exe，跳过预热（真实签名由 Squirrel 完成）")
      return true
    }
    fs.writeFileSync(dummy, "SimplySign PIN prewarm payload\n")
    const makecab = join(process.env.SystemRoot || "C:\\Windows", "System32", "makecab.exe")
    const mk = spawnSync(makecab, [dummy, scratch], { encoding: "utf8", timeout: 30000 })
    if (mk.status !== 0 || !fs.existsSync(scratch)) {
      console.log("▸ makecab 生成预热文件失败，跳过预热")
      return true
    }
    console.log(`▸ SimplySign PIN 预热（最多 120s）：${signtool}`)
    const selectorArgs = resolution.sha1 ? ["/sha1", resolution.sha1] : ["/n", resolution.subject]
    const r = spawnSync(
      signtool,
      ["sign", ...selectorArgs, "/fd", "SHA256", "/tr", timestampServer, "/td", "SHA256", scratch],
      { timeout: 120000, encoding: "utf8" },
    )
    if (r.status !== 0) {
      const detail = (r.stderr || r.stdout || "").trim().split("\n")[0]
      console.error(`✗ 预热签名失败（${detail}）`)
      console.error(
        "  排查：① SimplySign 客户端登录态 ② 手机 OTP/PIN 是否弹出待确认 ③ 指纹是否正确",
      )
      return false
    }
    console.log("✓ 预热成功：PIN/OTP 已缓存（约 3h），真实签名不会再卡在 Submitting digest")
    return true
  } finally {
    try {
      fs.rmSync(scratchDir, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
}

function runForgeBuild(envPatch) {
  const mergedEnv = { ...process.env, ...envPatch }
  // Clear stale signing vars when unsigned
  if (Object.keys(envPatch).length === 0) {
    delete mergedEnv.WIN_SIGN_SHA1
    delete mergedEnv.SIGN_SHA1
    delete mergedEnv.WIN_SIGN_SUBJECT
    delete mergedEnv.WIN_SIGN_PARAMS
    delete mergedEnv.WINDOWS_CERTIFICATE_FILE
    delete mergedEnv.WINDOWS_CERTIFICATE_PASSWORD
  }

  console.log("▸ 构建：pnpm build:electron")
  let r
  if (process.platform === "win32") {
    const comspec = process.env.ComSpec || "cmd.exe"
    r = spawnSync(comspec, ["/d", "/c", "pnpm", "build:electron"], {
      stdio: "inherit",
      cwd: APP_DIR,
      env: mergedEnv,
    })
  } else {
    r = spawnSync("pnpm", ["build:electron"], {
      stdio: "inherit",
      cwd: APP_DIR,
      env: mergedEnv,
    })
  }

  if (r.error) {
    console.error(`✗ pnpm build:electron 启动失败：${r.error.message}`)
    return false
  }
  if (r.status !== 0) {
    console.error(`✗ pnpm build:electron 退出码 ${r.status}`)
    return false
  }
  return true
}

function main() {
  const cli = parseArgs(process.argv.slice(2))
  const pkg = readJsonSafe(join(APP_DIR, "package.json")) || {}
  const config = loadConfig()
  const cfgWin = (config.signing && config.signing.windows) || {}
  const env = process.env
  const unsignedAccepted =
    cli.allowUnsigned || env.WIN_ALLOW_UNSIGNED === "1" || cli.noSign || cfgWin.method === "none"

  console.log(
    `[win-sign] ${pkg.productName || pkg.name || "diting"} v${pkg.version || "?"}` +
      " · 签名来源解析（显式 > env > .release.config.json > 证书存储自动发现）",
  )

  const certsBefore = enumerateCerts()
  const login = decideLogin({ cli, cfgWin, env, certs: certsBefore, platform: process.platform })
  console.log(`▸ SimplySign 登录：${login.reason}`)

  let loginOk = false
  if (login.attempt) {
    loginOk = ensureSimplySignLogin()
    if (!loginOk) {
      if (!unsignedAccepted) {
        console.error(
          "  登录失败且未接受未签名产物：本次构建中止（确要出未签名包请加 --allow-unsigned 或设 WIN_ALLOW_UNSIGNED=1）。",
        )
        process.exit(4)
      }
      console.error(
        "▸ 登录失败，但已显式接受未签名产物（--allow-unsigned）：继续构建，SmartScreen 会拦截。",
      )
    }
  }

  let certs = certsBefore
  if (loginOk) {
    const waitStart = Date.now()
    certs = enumerateCerts()
    // SimplySign 登录成功后 Windows CertPropSvc 挂载证书可能有 1~3 秒延迟，短暂轮询等待
    while (Array.isArray(certs) && certs.length === 0 && Date.now() - waitStart < 10000) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500)
      certs = enumerateCerts()
    }
    console.log(`▸ 登录后可用代码签名证书：${Array.isArray(certs) ? certs.length : 0} 张`)
  }

  if (cli.loginOnly) {
    const available = Array.isArray(certs) ? certs.length : 0
    if (available === 0) {
      console.error("✗ 登录后 Cert:\\CurrentUser\\My 仍无可用证书，判据不成立")
      process.exit(4)
    }
    console.log(`✓ 登录完成，证书可用：${available} 张`)
    process.exit(0)
  }

  const resolution = resolveSigning({
    cli,
    env,
    config,
    platform: process.platform,
    certs,
  })

  if (cli.warmupOnly) {
    if (!resolution.sha1 && !resolution.subject) {
      console.error(`✗ 无可预热证书：${resolution.reason}`)
      process.exit(resolution.mode === "missing" ? 2 : 1)
    }
    const ok = prewarm(resolution, resolution.timestampServer)
    process.exit(ok ? 0 : 3)
  }

  console.log(`▸ 签名模式：${resolution.mode} —— ${resolution.reason}`)
  if (resolution.sha1) console.log(`▸ 证书指纹：${resolution.sha1}`)
  if (resolution.candidates) {
    for (const c of resolution.candidates) {
      console.error(`  候选 ${c.thumbprint}  ${c.subject}  有效期至 ${c.notAfter}`)
    }
  }

  const bypassable =
    (resolution.mode === "missing" || resolution.mode === "unavailable") && unsignedAccepted
  if (!resolution.canBuild && !bypassable) {
    if (resolution.mode === "unavailable") {
      console.error(`✗ ${resolution.reason}`)
      console.error("  Windows 安装包必须在 Windows 宿主构建并签名（交叉构建不可用）。")
    } else if (resolution.mode === "ambiguous") {
      console.error(`✗ ${resolution.reason}`)
      console.error("  请用 --sign-sha1 <指纹> 显式指定其一，或在 .release.config.json 固化。")
    } else {
      console.error(`✗ ${resolution.reason}`)
      console.error("  排查清单：")
      console.error("  ① SimplySign 客户端是否已登录（登录后证书挂载进 Cert:\\CurrentUser\\My）")
      console.error("  ② certmgr.msc → 个人 → 证书，确认存在有效的代码签名证书且含私钥")
      console.error("  ③ 已登录但首次签名：node scripts/win-sign.mjs --warmup 预热 PIN/OTP")
      console.error(
        "  ④ 确属无证书环境：--allow-unsigned 或 WIN_ALLOW_UNSIGNED=1（SmartScreen 会拦截）",
      )
    }
    process.exit(2)
  }

  if (bypassable) {
    console.log("▸ 已显式接受不签名（--allow-unsigned）：产物将被 SmartScreen 拦截")
  }
  if (resolution.mode === "off") {
    console.log(`▸ 签名已显式关闭（${resolution.reason}）`)
  }

  if (cli.dryRun) {
    console.log("▸ dry-run 结束：签名决策如上，未预热、未构建")
    console.log(`▸ 将注入签名环境变量：${JSON.stringify(resolution.envPatch)}`)
    process.exit(0)
  }

  if (resolution.sha1 || resolution.subject) {
    if (!prewarm(resolution, resolution.timestampServer)) {
      process.exit(3)
    }
  }

  if (!cli.skipBuild) {
    if (!runForgeBuild(resolution.envPatch)) {
      process.exit(1)
    }
  } else {
    console.log("▸ --skip-build：跳过 pnpm build:electron")
  }

  console.log("[win-sign] 完成")
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main()
}
