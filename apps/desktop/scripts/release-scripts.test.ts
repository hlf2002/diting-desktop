import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"

import { join } from "pathe"
import { afterEach, describe, expect, it } from "vitest"

import {
  asciiName,
  checkInternalSignatures,
  MACHINE_NAMES,
  peMachine,
  resolveUnpackedBinaries,
  signatureVerdict,
} from "./finalize-win.mjs"
import { buildPlatformEntry, mergeOtaPlatforms } from "./publish-ota.mjs"
import { decideLogin, findUnsafeArgs, resolveSigning } from "./win-sign.mjs"

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

function makeSyntheticPe(machine: number): Buffer {
  const buf = Buffer.alloc(256)
  buf.writeUInt16LE(0x5a4d, 0) // MZ
  buf.writeUInt32LE(0x80, 0x3c) // e_lfanew
  buf.writeUInt32LE(0x00004550, 0x80) // PE\0\0
  buf.writeUInt16LE(machine, 0x84)
  return buf
}

describe("win-sign resolveSigning & decideLogin", () => {
  const emptyCli = { signSha1: "", signSubject: "", noSign: false, dryRun: false }

  it("prefers explicit CLI/env sha1 over config and cert store", () => {
    const res = resolveSigning({
      cli: { ...emptyCli, signSha1: "ABC123" },
      env: {},
      config: { signing: { windows: { certificateSha1: "DEF456" } } },
      platform: "win32",
      certs: [{ thumbprint: "AUTO999", subject: "CN=Test", notAfter: "2030-01-01" }],
    })
    expect(res.mode).toBe("explicit")
    expect(res.sha1).toBe("ABC123")
    expect(res.envPatch.WIN_SIGN_SHA1).toBe("ABC123")
    expect(res.canBuild).toBe(true)
  })

  it("auto-selects single valid cert on win32", () => {
    const res = resolveSigning({
      cli: emptyCli,
      env: {},
      config: {},
      platform: "win32",
      certs: [{ thumbprint: "THUMB01", subject: "CN=Shooter", notAfter: "2030-01-01" }],
    })
    expect(res.mode).toBe("auto")
    expect(res.sha1).toBe("THUMB01")
    expect(res.canBuild).toBe(true)
  })

  it("blocks when multiple certs exist without explicit selection", () => {
    const res = resolveSigning({
      cli: emptyCli,
      env: {},
      config: {},
      platform: "win32",
      certs: [
        { thumbprint: "A", subject: "CN=A", notAfter: "2030-01-01" },
        { thumbprint: "B", subject: "CN=B", notAfter: "2030-01-01" },
      ],
    })
    expect(res.mode).toBe("ambiguous")
    expect(res.canBuild).toBe(false)
  })

  it("reports unavailable on non-Windows hosts", () => {
    const res = resolveSigning({
      cli: emptyCli,
      env: {},
      config: {},
      platform: "darwin",
      certs: null,
    })
    expect(res.mode).toBe("unavailable")
    expect(res.canBuild).toBe(false)
  })

  it("respects method=none and --no-sign", () => {
    const res = resolveSigning({
      cli: { ...emptyCli, noSign: true },
      env: {},
      config: {},
      platform: "win32",
      certs: [],
    })
    expect(res.mode).toBe("off")
    expect(res.canBuild).toBe(true)
  })

  it("decides SimplySign login correctly in auto/off/force/dryRun modes", () => {
    // auto mode without explicit signing source → attempt login
    expect(
      decideLogin({ cli: emptyCli, cfgWin: {}, env: {}, certs: [], platform: "win32" }).attempt,
    ).toBe(true)
    // explicit off → skip
    expect(
      decideLogin({
        cli: emptyCli,
        cfgWin: {},
        env: { WIN_SIMPLYSIGN_LOGIN: "off" },
        certs: [],
        platform: "win32",
      }).attempt,
    ).toBe(false)
    // dryRun → skip
    expect(
      decideLogin({
        cli: { ...emptyCli, dryRun: true },
        cfgWin: {},
        env: {},
        certs: [],
        platform: "win32",
      }).attempt,
    ).toBe(false)
    // non-Windows → skip
    expect(
      decideLogin({ cli: emptyCli, cfgWin: {}, env: {}, certs: null, platform: "darwin" }).attempt,
    ).toBe(false)
    // WIN_SIGN_PARAMS may still target a SimplySign cert → still attempt login
    expect(
      decideLogin({
        cli: emptyCli,
        cfgWin: {},
        env: { WIN_SIGN_PARAMS: "/sha1 ABC" },
        certs: [],
        platform: "win32",
      }).attempt,
    ).toBe(true)
    // explicit PFX certificate file + password → skip login
    expect(
      decideLogin({
        cli: emptyCli,
        cfgWin: {},
        env: { WINDOWS_CERTIFICATE_FILE: "C:\\cert.pfx", WINDOWS_CERTIFICATE_PASSWORD: "secret" },
        certs: [],
        platform: "win32",
      }).attempt,
    ).toBe(false)
    // PFX in .release.config.json → skip login
    expect(
      decideLogin({
        cli: emptyCli,
        cfgWin: { certificateFile: "C:\\cert.pfx" },
        env: {},
        certs: [],
        platform: "win32",
      }).attempt,
    ).toBe(false)
    // explicit signSha1 on CLI still requires SimplySign login so cert is mounted in Cert:\CurrentUser\My
    expect(
      decideLogin({
        cli: { ...emptyCli, signSha1: "ABC123" },
        cfgWin: {},
        env: {},
        certs: [],
        platform: "win32",
      }).attempt,
    ).toBe(true)
  })

  it("resolves WIN_SIGN_PARAMS and PFX credentials with WIN_TIMESTAMP_URL", () => {
    const paramsRes = resolveSigning({
      cli: emptyCli,
      env: { WIN_SIGN_PARAMS: "/sha1 CUSTOM /fd SHA256" },
      config: {},
      platform: "win32",
      certs: [],
    })
    expect(paramsRes.mode).toBe("explicit")
    expect(paramsRes.envPatch.WIN_SIGN_PARAMS).toBe("/sha1 CUSTOM /fd SHA256")
    expect(paramsRes.envPatch.WIN_TIMESTAMP_URL).toBeTruthy()

    const pfxRes = resolveSigning({
      cli: emptyCli,
      env: {
        WINDOWS_CERTIFICATE_FILE: "C:\\cert.pfx",
        WINDOWS_CERTIFICATE_PASSWORD: "secret",
        WIN_TIMESTAMP_URL: "http://timestamp.example.com",
      },
      config: {},
      platform: "win32",
      certs: [],
    })
    expect(pfxRes.mode).toBe("explicit")
    expect(pfxRes.envPatch.WINDOWS_CERTIFICATE_FILE).toBe("C:\\cert.pfx")
    expect(pfxRes.envPatch.WIN_TIMESTAMP_URL).toBe("http://timestamp.example.com")
  })

  it("detects unsafe whitespace/quote arguments", () => {
    expect(findUnsafeArgs(["--sha1", "CN=Shooter, O=Test"])).toEqual(["CN=Shooter, O=Test"])
    expect(findUnsafeArgs(["--sha1", "ABC123"])).toEqual([])
  })
})

describe("finalize-win helpers", () => {
  it("normalizes Chinese installer names to ASCII", () => {
    expect(asciiName("谛听-1.16.0-windows-x64.exe", "1.16.0", "x64")).toBe(
      "diting-1.16.0-windows-x64.exe",
    )
    expect(asciiName("diting-1.16.0-windows-x64.exe", "1.16.0", "x64")).toBe(
      "diting-1.16.0-windows-x64.exe",
    )
  })

  it("normalizes PowerShell Authenticode enum strings and numeric values", () => {
    expect(signatureVerdict("Valid")).toBe("valid")
    expect(signatureVerdict("0")).toBe("valid")
    expect(signatureVerdict("NotSigned")).toBe("notsigned")
    expect(signatureVerdict("2")).toBe("notsigned")
    expect(signatureVerdict("HashMismatch")).toBe("unknown")
  })

  it("reads PE machine architectures accurately", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pe-machine-"))
    tempDirs.push(dir)

    const x64Path = join(dir, "x64.exe")
    const armPath = join(dir, "arm64.exe")
    const badPath = join(dir, "bad.exe")
    await writeFile(x64Path, makeSyntheticPe(0x8664))
    await writeFile(armPath, makeSyntheticPe(0xaa64))
    await writeFile(badPath, Buffer.from("not a pe"))

    expect(MACHINE_NAMES[peMachine(x64Path)]).toBe("x64")
    expect(MACHINE_NAMES[peMachine(armPath)]).toBe("arm64")
    expect(() => peMachine(badPath)).toThrow(/PE/)
  })

  it("resolves and checks unpacked diting.exe and obscura.exe signatures", async () => {
    const appDir = await mkdtemp(join(tmpdir(), "finalize-win-bins-"))
    tempDirs.push(appDir)

    const unpackedDir = join(appDir, "out", "diting-win32-x64")
    const obscuraDir = join(unpackedDir, "resources", "rsshub-runtime", "bin")
    await mkdir(obscuraDir, { recursive: true })
    const appExe = join(unpackedDir, "diting.exe")
    const obscuraExe = join(obscuraDir, "obscura.exe")
    await writeFile(appExe, makeSyntheticPe(0x8664))
    await writeFile(obscuraExe, makeSyntheticPe(0x8664))

    const resolved = resolveUnpackedBinaries(appDir, "x64")
    expect(resolved.appExe).toBe(appExe)
    expect(resolved.obscuraExe).toBe(obscuraExe)

    const records: Array<{ name: string; status: string; detail: string }> = []
    checkInternalSignatures(
      appDir,
      "x64",
      { requireSignature: true, allowUnsigned: false, skipSign: false },
      (name: string, status: string, detail: string) => records.push({ name, status, detail }),
      (filePath: string) =>
        filePath.endsWith("obscura.exe")
          ? { status: "FAIL", detail: "产物未签名" }
          : { status: "PASS", detail: "Authenticode 有效" },
    )

    expect(records).toHaveLength(2)
    expect(records[0]).toMatchObject({ name: "Authenticode (主程序)", status: "PASS" })
    expect(records[1]).toMatchObject({ name: "Authenticode (obscura)", status: "FAIL" })
  })

  it("records SKIP when unpacked binaries are absent", async () => {
    const appDir = await mkdtemp(join(tmpdir(), "finalize-win-missing-"))
    tempDirs.push(appDir)

    const records: Array<{ name: string; status: string; detail: string }> = []
    checkInternalSignatures(
      appDir,
      "x64",
      { requireSignature: true, allowUnsigned: false, skipSign: false },
      (name: string, status: string, detail: string) => records.push({ name, status, detail }),
    )

    expect(records.map((r) => [r.name, r.status])).toEqual([
      ["Authenticode (主程序)", "SKIP"],
      ["Authenticode (obscura)", "SKIP"],
    ])
  })
})

describe("publish-ota multi-platform entry & merge", () => {
  it("builds valid macos and windows platform entries and merges without clobbering", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ota-merge-"))
    tempDirs.push(dir)

    await writeFile(join(dir, "diting-1.17.0-macos-arm64.zip"), "zipbytes")
    await writeFile(join(dir, "diting-1.17.0-macos-arm64.dmg"), "dmgbytes")
    await writeFile(join(dir, "diting-1.17.0-windows-x64.exe"), "exebytes")

    const macEntry = buildPlatformEntry({
      platformKey: "macos",
      ymlText: [
        "version: 1.17.0",
        "files:",
        "  - url: diting-1.17.0-macos-arm64.zip",
        "    sha512: ABCD1234==",
        "    size: 8",
        "  - url: diting-1.17.0-macos-arm64.dmg",
        "    sha512: EFGH5678==",
        "    size: 8",
      ].join("\n"),
      dir,
      version: "1.17.0",
      arch: "arm64",
      repo: "hlf2002/diting-desktop",
      tag: "desktop/v1.17.0",
    })

    const winEntry = buildPlatformEntry({
      platformKey: "windows",
      ymlText: [
        "version: 1.17.0",
        "files:",
        "  - url: diting-1.17.0-windows-x64.exe",
        "    sha512: WXYZ9999==",
        "    size: 8",
      ].join("\n"),
      dir,
      version: "1.17.0",
      arch: "x64",
      repo: "hlf2002/diting-desktop",
      tag: "desktop/v1.17.0",
    })

    expect(macEntry.manifest.name).toBe("latest-mac.yml")
    expect(winEntry.manifest.name).toBe("latest.yml")

    const merged = mergeOtaPlatforms(
      {
        releaseVersion: "1.17.0",
        git: { tag: "desktop/v1.17.0" },
        desktop: { app: { platforms: { macos: macEntry } } },
      },
      { windows: winEntry },
      { version: "1.17.0", tag: "desktop/v1.17.0" },
    )

    expect(Object.keys(merged)).toEqual(["macos", "windows"])
    expect(merged.macos.platform).toBe("macos-arm64")
    expect(merged.windows.platform).toBe("windows-x64")
  })

  it("rejects merging ota-release.json from a different version or tag", () => {
    expect(() =>
      mergeOtaPlatforms(
        {
          releaseVersion: "1.16.0",
          git: { tag: "desktop/v1.16.0" },
          desktop: { app: { platforms: {} } },
        },
        {},
        { version: "1.17.0", tag: "desktop/v1.17.0" },
      ),
    ).toThrow(/版本/)
  })
})
