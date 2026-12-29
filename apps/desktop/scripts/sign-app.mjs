import { execFileSync } from "node:child_process"
import { readdirSync, utimesSync } from "node:fs"
import { join, resolve } from "node:path"

import { sign } from "@electron/osx-sign"

const identity =
  process.env.OSX_SIGN_IDENTITY ??
  "Developer ID Application: Shooter Technology (Zhuhai) Co., Ltd (FY4X5PTS6Q)"
const appPath = process.argv[2] ?? "out/diting-darwin-arm64/diting.app"

// A dedicated keychain is not in the login search list, so codesign has to be pointed at
// it explicitly; without this, @electron/osx-sign reports "no identity found" even though
// `security find-identity -k` shows the certificate.
const keychain = process.env.OSX_SIGN_KEYCHAIN_PATH

/**
 * Nested Mach-O files shipped inside npm packages already carry an upstream signature with
 * an embedded Apple timestamp. When their extracted mtime differs from that timestamp by
 * more than a few minutes, `codesign --force --timestamp` refuses with
 * "timestamps differ by N seconds - check your system clock" and the release aborts.
 * Removing the old signature and resetting mtime makes the re-sign deterministic.
 */
const prepareNestedBinaries = (root) => {
  const isMachO = (filePath) =>
    /(?:\.node|\.dylib)$/.test(filePath) || /\/bin\/[^/]+$/.test(filePath)
  let prepared = 0

  const walk = (dir) => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const filePath = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(filePath)
        continue
      }
      if (!entry.isFile() || !isMachO(filePath)) continue
      try {
        execFileSync("codesign", ["--remove-signature", filePath], { stdio: "ignore" })
      } catch {
        // Not signed yet, nothing to strip.
      }
      try {
        const now = new Date()
        utimesSync(filePath, now, now)
        prepared++
      } catch {}
    }
  }

  walk(root)
  return prepared
}

console.log("[sign] identity:", identity)
console.log("[sign] app:", appPath)
if (keychain) console.log("[sign] keychain:", keychain)

const prepared = prepareNestedBinaries(resolve(appPath, "Contents/Resources/rsshub-runtime"))
console.log(`[sign] 预处理嵌套二进制 ${prepared} 个（去旧签名 + 归正 mtime）`)

await sign({
  app: appPath,
  identity,
  identityValidation: true,
  optionsForFile: () => ({
    hardenedRuntime: true,
    entitlements: "build/entitlements.mac.plist",
  }),
  ...(keychain ? { keychain } : {}),
  // 只签 rsshub-runtime 里的原生二进制（Mach-O），避免逐文件签名把打包时间拉满。
  // 必须包含 bin/ 下的可执行文件（obscura、esbuild）：漏签任何一个都会被公证判 Invalid。
  ignore: (filePath) =>
    filePath.includes("rsshub-runtime") && !/(?:\.node|\.dylib)$|\/bin\/[^/]+$/.test(filePath),
})

console.log("[sign] done")
