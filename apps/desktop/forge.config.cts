import { execFileSync } from "node:child_process"
import crypto from "node:crypto"
import fs, { readdirSync } from "node:fs"
import { cp, readdir } from "node:fs/promises"

import { FuseV1Options, FuseVersion } from "@electron/fuses"
import { MakerDeb } from "@electron-forge/maker-deb"
import { MakerDMG } from "@electron-forge/maker-dmg"
import { MakerPKG } from "@electron-forge/maker-pkg"
import { MakerSquirrel } from "@electron-forge/maker-squirrel"
import { MakerZIP } from "@electron-forge/maker-zip"
import { FusesPlugin } from "@electron-forge/plugin-fuses"
import type { ForgeConfig } from "@electron-forge/shared-types"
import MakerAppImage from "@pengx17/electron-forge-maker-appimage"
import setLanguages from "electron-packager-languages"
import yaml from "js-yaml"
import path, { resolve } from "pathe"
import { rimraf, rimrafSync } from "rimraf"

const ResolvedMakerAppImage: typeof MakerAppImage = (MakerAppImage as any).default || MakerAppImage
const platform = process.argv.find((arg) => arg.startsWith("--platform"))?.split("=")[1]
const mode = process.argv.find((arg) => arg.startsWith("--mode"))?.split("=")[1]
const isMicrosoftStore =
  process.argv.find((arg) => arg.startsWith("--ms"))?.split("=")[1] === "true"

const isStaging = mode === "staging"

const artifactRegex = /.*\.(?:exe|dmg|AppImage|zip|deb)$/
const platformNamesMap = {
  darwin: "macos",
  linux: "linux",
  win32: "windows",
}
const ymlMapsMap = {
  darwin: "latest-mac.yml",
  linux: "latest-linux.yml",
  win32: "latest.yml",
}

// Keep external runtime modules and their production dependency trees in app.asar.
// Scoped packages are copied as a whole because cleanSources operates on top-level entries.
const keepModules = new Set([
  "@asamuzakjp",
  "@bramus",
  "@csstools",
  "@exodus",
  "bidi-js",
  "css-tree",
  "data-urls",
  "decimal.js",
  "entities",
  "font-list",
  "html-encoding-sniffer",
  "is-potential-custom-element-name",
  "jsdom",
  "lru-cache",
  "mdn-data",
  "parse5",
  "punycode",
  "require-from-string",
  "saxes",
  "source-map-js",
  "tldts",
  "tldts-core",
  "tough-cookie",
  "tr46",
  "undici",
  "vscode-languagedetection",
  "w3c-xmlserializer",
  "webidl-conversions",
  "whatwg-mimetype",
  "whatwg-url",
  "xml-name-validator",
  "xmlchars",
])
const keepLanguages = new Set(["en", "en_GB", "en-US", "en_US"])

// remove folders & files not to be included in the app
// packager 20+ passes a single options object to lifecycle hooks (previously positional args).
async function cleanSources({ buildPath, platform }: { buildPath: string; platform: string }) {
  // folders & files to be included in the app
  const appItems = new Set(["dist", "node_modules", "package.json", "resources"])

  if (platform === "darwin" || platform === "mas") {
    const frameworkResourcePath = resolve(
      buildPath,
      "../../Frameworks/Electron Framework.framework/Versions/A/Resources",
    )

    for (const file of readdirSync(frameworkResourcePath)) {
      if (file.endsWith(".lproj") && !keepLanguages.has(file.split(".")[0]!)) {
        rimrafSync(resolve(frameworkResourcePath, file))
      }
    }
  }

  // Keep only node_modules to be included in the app

  await Promise.all([
    ...(await readdir(buildPath).then((items) =>
      items.filter((item) => !appItems.has(item)).map((item) => rimraf(path.join(buildPath, item))),
    )),
    ...(await readdir(path.join(buildPath, "node_modules")).then((items) =>
      items
        .filter((item) => !keepModules.has(item))
        .map((item) => rimraf(path.join(buildPath, "node_modules", item))),
    )),
  ])

  // copy needed node_modules to be included in the app
  await Promise.all(
    Array.from(keepModules.values()).map((item) => {
      // Check is exist
      if (fs.existsSync(path.join(buildPath, "node_modules", item))) {
        // eslint-disable-next-line array-callback-return
        return
      }
      return cp(
        path.join(process.cwd(), "../../node_modules", item),
        path.join(buildPath, "node_modules", item),
        {
          recursive: true,
        },
      )
    }),
  )
}

const noopAfterCopy = async () => {}

const keepModulePattern = [...keepModules]
  .map((item) => item.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
  .join("|")
const ignorePattern = new RegExp(`^/node_modules/(?!(?:${keepModulePattern})(?:/|$))`)

const appSlug = isStaging ? "diting-staging" : "diting"

function resolveWindowsSquirrelSigning(): {
  signWithParams?: string
  certificateFile?: string
  certificatePassword?: string
} {
  const rawParams = (process.env.WIN_SIGN_PARAMS || "").trim()
  if (rawParams) {
    return { signWithParams: rawParams }
  }
  const timestampServer = (process.env.WIN_TIMESTAMP_URL || "http://timestamp.digicert.com").trim()
  const sha1 = (process.env.WIN_SIGN_SHA1 || "").trim()
  if (sha1) {
    return {
      signWithParams: `/sha1 ${sha1} /fd SHA256 /tr ${timestampServer} /td SHA256`,
    }
  }
  const subject = (process.env.WIN_SIGN_SUBJECT || "").trim()
  if (subject) {
    return {
      signWithParams: `/n "${subject}" /fd SHA256 /tr ${timestampServer} /td SHA256`,
    }
  }
  const certFile = (process.env.WINDOWS_CERTIFICATE_FILE || "").trim()
  const certPass = process.env.WINDOWS_CERTIFICATE_PASSWORD || ""
  if (certFile && certPass) {
    return {
      certificateFile: certFile,
      certificatePassword: certPass,
    }
  }
  return {}
}

function findWindowsSigntool(): string {
  const explicit = (process.env.WIN_SIGNTOOL_PATH || process.env.WINDOWS_SIGNTOOL_PATH || "").trim()
  if (explicit) return explicit

  const kitRoot = "C:/Program Files (x86)/Windows Kits/10/bin"
  try {
    const versions = fs
      .readdirSync(kitRoot)
      .filter((d) => /^\d+\.\d+\.\d+(?:\.\d+)?$/.test(d))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
    for (const v of versions) {
      for (const arch of ["x64", "x86"]) {
        const p = path.join(kitRoot, v, arch, "signtool.exe")
        if (fs.existsSync(p)) return p
      }
    }
    const legacy = path.join(kitRoot, "x64", "signtool.exe")
    if (fs.existsSync(legacy)) return legacy
  } catch {
    // directory absent
  }
  return "signtool.exe"
}

function splitCliArgs(raw: string): string[] {
  const matches = raw.match(/(?:[^\s"]|"[^"]*")+/g) || []
  return matches.map((token) =>
    token.startsWith('"') && token.endsWith('"') ? token.slice(1, -1) : token,
  )
}

// Builds argv for Windows SDK signtool.exe (`sign ... <target>`), used by hooks.postPackage
// to sign only diting.exe and resources/rsshub-runtime/bin/obscura.exe without scanning
// Electron's bundled DLLs or rsshub-runtime scripts.
function resolveWindowsSigntoolArgs(): string[] | null {
  const rawParams = (process.env.WIN_SIGN_PARAMS || "").trim()
  if (rawParams) {
    return splitCliArgs(rawParams)
  }
  const timestampServer = (process.env.WIN_TIMESTAMP_URL || "http://timestamp.digicert.com").trim()
  const sha1 = (process.env.WIN_SIGN_SHA1 || "").trim()
  if (sha1) {
    return ["/sha1", sha1, "/fd", "SHA256", "/tr", timestampServer, "/td", "SHA256"]
  }
  const subject = (process.env.WIN_SIGN_SUBJECT || "").trim()
  if (subject) {
    return ["/n", subject, "/fd", "SHA256", "/tr", timestampServer, "/td", "SHA256"]
  }
  const certFile = (process.env.WINDOWS_CERTIFICATE_FILE || "").trim()
  const certPass = process.env.WINDOWS_CERTIFICATE_PASSWORD || ""
  if (certFile && certPass) {
    return [
      "/f",
      certFile,
      "/p",
      certPass,
      "/fd",
      "SHA256",
      "/tr",
      timestampServer,
      "/td",
      "SHA256",
    ]
  }
  return null
}

// Vendored RSSHub engine (dist-lib + flattened deps + obscura). Produced by
// `node scripts/prepare-rsshub-runtime.mjs`; git-ignored because it is ~330MB.
const rsshubRuntimeDir = resolve(__dirname, "rsshub-runtime")
const hasRsshubRuntime = fs.existsSync(rsshubRuntimeDir)
if (!hasRsshubRuntime) {
  console.warn(
    "[forge] rsshub-runtime is missing — run `node scripts/prepare-rsshub-runtime.mjs` before packaging. " +
      "Without it the client falls back to a user-installed RSSHub on 127.0.0.1:1200.",
  )
}

const config: ForgeConfig = {
  packagerConfig: {
    // .app 名与可执行名用 ASCII（diting），Finder 显示名靠 CFBundleDisplayName = 谛听；
    // 中文 .app 名会让命令行、脚本、CI 处理路径时频繁踩编码坑。
    name: appSlug,
    appCategoryType: "public.app-category.news",
    buildVersion: process.env.BUILD_VERSION || undefined,
    appBundleId: "cn.com.diting",
    icon: isStaging ? "resources/icon-staging" : "resources/icon",
    extraResource: [
      "./resources/app-update.yml",
      ...(hasRsshubRuntime ? ["./rsshub-runtime"] : []),
    ],
    protocols: [
      {
        name: "谛听",
        schemes: ["diting", "cn.com.diting"],
      },
    ],

    afterCopy: [
      cleanSources,
      process.platform !== "win32" ? noopAfterCopy : setLanguages([...keepLanguages.values()]),
      // packager 20 calls hooks with a single options object; forge 8's own type still declares
      // the legacy positional signature, so the cast is required until that type catches up.
    ] as unknown as import("@electron/packager").HookFunction[],
    asar: true,
    ignore: [ignorePattern],

    prune: false,
    extendInfo: {
      ITSAppUsesNonExemptEncryption: false,
      CFBundleDisplayName: isStaging ? "谛听 Staging" : "谛听",
    },
    osxSign: {
      // Only sign binaries/executables inside the vendored RSSHub runtime: codesign runs once per
      // file, and signing thousands of .js chunks there dominates packaging time. Nested Mach-O
      // binaries under bin/ (obscura, esbuild) must be signed, or notarization fails validation.
      ignore: (filePath: string) =>
        filePath.includes("rsshub-runtime") && !/(?:\.node|\.dylib)$|\/bin\/[^/]+$/.test(filePath),
      // Apple's timestamp server is unreachable from this network and codesign blocks on it per
      // file, which is what made local packaging hang for minutes. Local builds therefore sign
      // ad-hoc (`identity: "-"`), which skips the timestamp service; release builds pass a real
      // identity via OSX_SIGN_IDENTITY.
      optionsForFile:
        platform === "mas"
          ? (filePath: string) => {
              const entitlements = filePath.includes(".app/")
                ? "build/entitlements.mas.child.plist"
                : "build/entitlements.mas.plist"
              return {
                hardenedRuntime: false,
                entitlements,
              }
            }
          : () => ({
              entitlements: "build/entitlements.mac.plist",
            }),
      keychain: process.env.OSX_SIGN_KEYCHAIN_PATH,
      identity: process.env.OSX_SIGN_IDENTITY ?? "-",
      identityValidation: (process.env.OSX_SIGN_IDENTITY ?? "-") !== "-",
      provisioningProfile: process.env.OSX_SIGN_PROVISIONING_PROFILE_PATH,
    },
    ...(process.env.APPLE_ID &&
      process.env.APPLE_PASSWORD &&
      process.env.APPLE_TEAM_ID && {
        osxNotarize: {
          appleId: process.env.APPLE_ID!,
          appleIdPassword: process.env.APPLE_PASSWORD!,
          teamId: process.env.APPLE_TEAM_ID!,
        },
      }),
  },
  rebuildConfig: {},
  makers: [
    new MakerZIP({}, ["darwin"]),
    // appdmg 依赖的 macos-alias 原生模块在 Node 26 下编译失败（3 个 C++ 错误），
    // 因此默认不走 MakerDMG，dmg 由 scripts/release-mac.sh 用 hdiutil 生成；
    // 需要 forge 出 dmg 时设 DITING_FORGE_DMG=1。
    ...(process.env.DITING_FORGE_DMG === "1"
      ? [
          new MakerDMG(
            {
              overwrite: true,
              background: "static/dmg-background.png",
              icon: "static/dmg-icon.icns",
              iconSize: 160,
              additionalDMGOptions: {
                window: {
                  size: {
                    width: 660,
                    height: 400,
                  },
                },
              },
              contents: (opts) => [
                {
                  x: 180,
                  y: 170,
                  type: "file",
                  path: (opts as any).appPath,
                },
                {
                  x: 480,
                  y: 170,
                  type: "link",
                  path: "/Applications",
                },
              ],
            },
            ["darwin", "mas"],
          ),
        ]
      : []),
    new ResolvedMakerAppImage({
      config: {
        icons: [
          {
            file: isStaging ? "resources/icon-staging.png" : "resources/icon.png",
            size: 256,
          },
        ],
      },
    }),
    new MakerDeb(
      {
        options: {
          name: isStaging ? "diting-staging" : "diting",
          productName: isStaging ? "谛听 Staging" : "谛听",
          // must match the executable emitted by electron-packager (packagerConfig.name)
          bin: isStaging ? "diting-staging" : "diting",
          genericName: "RSS Reader",
          description: "Follow everything in one place",
          maintainer: "Folo Team",
          homepage: "https://github.com/RSSNext/Folo",
          categories: ["Network", "News"],
          section: "web",
          icon: isStaging ? "resources/icon-staging.png" : "resources/icon.png",
          mimeType: ["x-scheme-handler/diting", "x-scheme-handler/cn.com.diting"],
        },
      },
      ["linux"],
    ),
    new MakerPKG(
      {
        name: appSlug,
        keychain: process.env.OSX_SIGN_KEYCHAIN_PATH || process.env.KEYCHAIN_PATH,
      },
      ["mas"],
    ),
    // Only include AppX maker for Microsoft Store builds
    ...(isMicrosoftStore
      ? [
          {
            name: "@electron-forge/maker-appx",
            platforms: ["win32"],
            config: {
              publisher: "CN=7CBBEB6A-9B0E-4387-BAE3-576D0ACA279E",
              packageDisplayName: "Folo - Follow everything in one place",
              devCert: "build/dev.pfx",
              assets: "static/appx",
              manifest: "build/appxmanifest.xml",
              publisherDisplayName: "Natural Selection Labs",
              identityName: "NaturalSelectionLabs.Follow-Yourfavoritesinoneinbo",
              packageBackgroundColor: "#FF5C00",
              protocol: "diting",
            },
          },
        ]
      : [
          new MakerSquirrel({
            name: appSlug,
            setupIcon: isStaging ? "resources/icon-staging.ico" : "resources/icon.ico",
            iconUrl: "https://diting.7373.com.cn/favicon.ico",
            ...resolveWindowsSquirrelSigning(),
          }),
        ]),
  ],
  plugins: [
    // Fuses are used to enable/disable various Electron functionality
    // at package time, before code signing the application
    new FusesPlugin({
      version: FuseVersion.V1,
      [FuseV1Options.RunAsNode]: false,
      [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
      [FuseV1Options.EnableNodeCliInspectArguments]: false,
      [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
      [FuseV1Options.OnlyLoadAppFromAsar]: true,
    }),
  ],
  publishers: [
    {
      name: "@electron-forge/publisher-github",
      config: {
        repository: {
          owner: "hlf2002",
          name: "diting-desktop",
        },
        draft: true,
      },
    },
  ],
  hooks: {
    postPackage: async (_config, packageResult) => {
      if (packageResult.platform !== "win32") return
      const signArgs = resolveWindowsSigntoolArgs()
      if (!signArgs) return

      const signtool = findWindowsSigntool()
      for (const outputPath of packageResult.outputPaths) {
        const targets = [
          path.join(outputPath, `${appSlug}.exe`),
          path.join(outputPath, "resources", "rsshub-runtime", "bin", "obscura.exe"),
        ].filter((filePath) => fs.existsSync(filePath))

        for (const target of targets) {
          console.log(`[forge] signtool signing ${target}`)
          execFileSync(signtool, ["sign", ...signArgs, target], { stdio: "inherit" })
        }
      }
    },
    postMake: async (_config, makeResults) => {
      const yml: {
        version?: string
        files: {
          url: string
          sha512: string
          size: number
        }[]
        releaseDate?: string
      } = {
        version: makeResults[0]?.packageJSON?.version,
        files: [],
      }
      let basePath = ""
      makeResults = makeResults.map((result) => {
        result.artifacts = result.artifacts
          .map((artifact) => {
            if (artifactRegex.test(artifact)) {
              if (!basePath) {
                basePath = path.dirname(artifact)
              }
              const newArtifact = `${path.dirname(artifact)}/${appSlug}-${
                result.packageJSON.version
              }-${platformNamesMap[result.platform]}-${result.arch}${path.extname(artifact)}`
              fs.renameSync(artifact, newArtifact)

              try {
                // .deb is a distro package, not an electron-updater feed entry
                if (path.extname(newArtifact) !== ".deb") {
                  const fileData = fs.readFileSync(newArtifact)
                  const hash = crypto.createHash("sha512").update(fileData).digest("base64")
                  const { size } = fs.statSync(newArtifact)

                  yml.files.push({
                    url: path.basename(newArtifact),
                    sha512: hash,
                    size,
                  })
                }
              } catch {
                console.error(`Failed to hash ${newArtifact}`)
              }
              return newArtifact
            } else if (!artifact.endsWith(".tmp")) {
              return artifact
            } else {
              return null
            }
          })
          .filter((artifact) => artifact !== null)
        return result
      })
      yml.releaseDate = new Date().toISOString()

      if (makeResults[0]?.platform && ymlMapsMap[makeResults[0].platform] && basePath) {
        const ymlPath = path.join(basePath, ymlMapsMap[makeResults[0].platform])

        const ymlStr = yaml.dump(yml, {
          lineWidth: -1,
        })
        fs.writeFileSync(ymlPath, ymlStr)

        makeResults.push({
          artifacts: [ymlPath],
          platform: makeResults[0]!.platform,
          arch: makeResults[0]!.arch,
          packageJSON: makeResults[0]!.packageJSON,
        })
      }

      return makeResults
    },
  },
}

export default config
