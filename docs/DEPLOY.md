# 谛听桌面端打包与发布手册

本文覆盖本地打包、单平台发布、双机 SSH 调度（`deploy/deploy.sh`）以及 Windows SimplySign / macOS 公证 / 七牛 / OTA 多平台合并的完整约定。

---

## 0. 先选链路

| 目标                    | 命令                                                                  | 副作用                                                           | 产物落点                                      |
| ----------------------- | --------------------------------------------------------------------- | ---------------------------------------------------------------- | --------------------------------------------- |
| 只打 macOS 本地包       | `pnpm --dir apps/desktop run package:mac`                             | 构建 + 签名 + 公证 + `finalize-mac.mjs`，不上传                  | `apps/desktop/out/make/`                      |
| 只打 Windows 本地包     | `pnpm --dir apps/desktop run package:win`                             | 构建 + SimplySign 签名 + `finalize-win.mjs`，不上传              | `apps/desktop/out/make/squirrel.windows/x64/` |
| SSH 单平台本地构建      | `PLATFORM=mac MODE=local REF=main bash deploy/deploy.sh`              | 打包机检出 + `pnpm install` + 打包校验                           | 打包机工作区                                  |
| SSH 双机构建 + 全量发布 | `PLATFORM=all MODE=publish REF=desktop/v1.17.0 bash deploy/deploy.sh` | 串行驱动 mac + win 打包机完成 GitHub Release + 七牛 + OTA 元数据 | GitHub Releases + `res-7373:diting/`          |

---

## 1. 架构：跳板机 vs 打包机

`deploy/deploy.sh` 把「调度」与「构建/签名/校验/发布」完全分离：

| 节点                     | 职责                                                                                                  | 依赖                                                                                 | 明确不承担                             |
| ------------------------ | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | -------------------------------------- |
| 跳板机（Jenkins / 本机） | 参数解析、REF 校验、SSH 下发命令、汇总退出码                                                          | `bash` / `git` / `ssh`                                                               | 构建、签名、公证、校验、上传、产物落盘 |
| macOS 打包机             | 检出、`pnpm install --frozen-lockfile`、`package-mac.sh`（钥匙串解锁 + 试签探针 + `release-mac.sh`）  | Node 22+、pnpm、Xcode CLT、Developer ID 证书、公证三件套、`gh`、`python3`            | 无                                     |
| Windows 打包机           | `scripts/checkout-win.py` 检出、`package-win.mjs`（RSSHub 检查 + `win-sign.mjs` + `release-win.mjs`） | Node 22+、pnpm、Python 3.9+、SimplySign + `login_signing_tool.py`、Windows SDK、`gh` | 无                                     |

---

## 2. 前置条件与凭据

### 2.1 macOS 打包机

1. **签名钥匙串**：配置 `~/.config/diting-packager/packager.env`（模板见 [packager.env.example](../deploy/packager.env.example)）：
   ```bash
   DITING_KEYCHAIN=diting-build.keychain-db
   DITING_KEYCHAIN_PASSWORD=...
   ```
2. **Apple 公证凭据**：配置 `~/.config/diting/notarize.env`（模板见 [notarize.env.example](../deploy/notarize.env.example)）：
   - `APPLE_ID`、`APPLE_PASSWORD`（App 专用密码）、`APPLE_TEAM_ID`。
   - 脚本仅从 `.env` 中提取 `APPLE_*` 键，防止开发用 `VITE_*` 污染生产包。
3. **内置 RSSHub 引擎**：
   - 打包机需要 `apps/desktop/rsshub-runtime/dist-lib`；缺失时若设置 `RSSHUB_SOURCE_DIR`（需先在源码目录执行 `npm run build:lib`），脚本会自动运行 `prepare-rsshub-runtime.mjs`。
   - `obscura` 缺失但只需临时验证非 Puppeteer 路由时，可设 `SKIP_OBSCURA=1`。
4. **发布凭据（仅 `MODE=publish`）**：
   - `gh auth login`（具有 `hlf2002/diting-desktop` 写权限）。
   - 七牛凭据：环境变量 `QINIU_AK`/`QINIU_SK`（或 `QINIU_ACCESS_KEY`/`QINIU_SECRET_KEY`）、`~/.config/qiniu/credentials`，或 `.release.config.json`（模板见 [.release.config.example.json](../.release.config.example.json)）。

### 2.2 Windows 打包机

1. **首次自举**：`deploy/deploy.sh` 的 Windows 检出阶段单行触发 `python scripts\checkout-win.py`。首次启用前需在打包机目录 `D:\work\test\diting-desktop` 手动执行一次 `git pull` / `checkout`，让 `scripts\checkout-win.py` 到位。
2. **SimplySign 自动登录**：
   - 打包机本地放置 `D:\work\sign\login_signing_tool.py`（不入库，可用 `WIN_SIMPLYSIGN_LOGIN_TOOL` 覆盖路径）。
   - 保持打包机有一个已登录的交互桌面会话 + USB 在线手机（`adb devices` 为 `device`）+ Python 依赖 `pywinauto`、`pillow`。
   - `apps/desktop/scripts/simplysign-login.py` 会将登录脚本通过计划任务 `DitingSigningLogin` 投递到交互桌面会话执行，并实时回传 `sign.log`。
3. **PIN 预热**：`apps/desktop/scripts/win-sign.mjs` 在自动签名模式下会先用 `makecab.exe` + `signtool.exe` 签名临时 `.cab`（最多 120s），提前触发并缓存 PIN/OTP，再执行 `pnpm build:electron`。
4. **Squirrel 签名注入**：`apps/desktop/forge.config.cts` 中的 `MakerSquirrel` 自动读取 `WIN_SIGN_SHA1` / `WIN_TIMESTAMP_URL`（或 `WIN_SIGN_PARAMS` / `WINDOWS_CERTIFICATE_FILE`）。
5. **发布凭据（仅 `MODE=publish`）**：`gh auth login` + 七牛凭据（支持 `QINIU_AK`/`QINIU_SK`、`QINIU_ACCESS_KEY`/`QINIU_SECRET_KEY`、`~/.config/qiniu/credentials` 或 `.release.config.json`）。

---

## 3. `deploy/deploy.sh` 用法

### 3.1 常用命令

```bash
# 只打印远程命令，不连机
PLATFORM=all MODE=publish REF=desktop/v1.17.0 DRY_RUN=1 bash deploy/deploy.sh

# 仅在两台打包机构建与校验（不上传）
PLATFORM=all MODE=local REF=main bash deploy/deploy.sh

# 发布指定 release tag（先确认本地已 fetch 到该 tag）
git fetch --tags
PLATFORM=all MODE=publish REF=desktop/v1.17.0 bash deploy/deploy.sh

# 位置参数写法同样支持
bash deploy/deploy.sh platform win mode local ref main
```

### 3.2 环境变量全表

| 变量                                            | 默认                                                    | 说明                                                                   |
| ----------------------------------------------- | ------------------------------------------------------- | ---------------------------------------------------------------------- |
| `PLATFORM` / `TARGET`                           | `mac`                                                   | `mac` / `win` / `all`（双机串行）                                      |
| `MODE`                                          | `local`                                                 | `local` 只构建校验；`publish` 追加 GitHub Release + 七牛 + OTA 元数据  |
| `REF` / `TAG` / `BRANCH` / `GIT_BRANCH`         | 调度机 HEAD                                             | `main` 或本地已知的 `desktop/vX.Y.Z` tag；`MODE=publish` 禁止用 `main` |
| `UPLOAD` / `UPLOAD_QINIU`                       | 由 `MODE` 推导                                          | `0` 强制只本地构建，`1` 强制发布                                       |
| `DRY_RUN`                                       | `0`                                                     | `1` 只打印远程 SSH 命令                                                |
| `SYNC_OTA`                                      | `0`                                                     | `1` 时发布后调 `publish-ota.mjs --sync`（需打包机配 `OTA_SYNC_TOKEN`） |
| `SKIP_SIGNING`                                  | `0`                                                     | `1` 跳过签名（仅 `MODE=local` 允许）                                   |
| `WIN_ALLOW_UNSIGNED`                            | `0`                                                     | `1` 允许 Windows 无证书出未签名包（SmartScreen 会拦截）                |
| `WIN_SIMPLYSIGN_LOGIN`                          | `auto`                                                  | `off` / `auto` / `force`                                               |
| `WIN_SIMPLYSIGN_LOGIN_TIMEOUT`                  | `180`                                                   | SimplySign 交互登录超时（秒）                                          |
| `WIN_SIMPLYSIGN_LOGIN_TOOL`                     | `D:\work\sign\login_signing_tool.py`                    | 打包机登录脚本路径                                                     |
| `WIN_SIMPLYSIGN_PYTHON`                         | `python`                                                | Windows 打包机 Python 解释器路径                                       |
| `MAC_HOST` / `_PORT` / `_USER` / `_PROJECT_DIR` | `106.52.168.174:23490 hulifeng ~/dev/diting-desktop`    | macOS 打包机连接配置                                                   |
| `WIN_HOST` / `_PORT` / `_USER` / `_PROJECT_DIR` | `106.52.168.174:23491 keke D:\work\test\diting-desktop` | Windows 打包机连接配置                                                 |

---

## 4. 产物、清单校验与多平台 OTA 合并

### 4.1 产物与命名

- macOS（`apps/desktop/out/make/`）：
  - `diting-<version>-macos-arm64.zip`
  - `diting-<version>-macos-arm64.dmg`（`.app` 与 `.dmg` 均已完成签名、公证、装订）
  - `latest-mac.yml`（由 `finalize-mac.mjs` 在签名+装订完成后按磁盘实际字节重写）
  - 七牛固定 key：`res-7373:diting/diting-mac-arm64.dmg`、`res-7373:diting/diting-mac-arm64.zip`
- Windows（`apps/desktop/out/make/squirrel.windows/x64/`）：
  - `diting-<version>-windows-x64.exe`（由 `finalize-win.mjs` 从中文名重命名为 ASCII）
  - `latest.yml`（校验版本号、文件存在性、sha512 与字节数，并验证未打包载荷 PE 架构与 Authenticode 签名）
  - 七牛固定 key：`res-7373:diting/diting-win-x64.exe`

### 4.2 多平台 `ota-release.json` 合并

macOS 与 Windows 分别在不同打包机上发布到同一个 GitHub Release（`desktop/vX.Y.Z`）。`release-mac.sh` 与 `release-win.mjs` 在上传前均向 `publish-ota.mjs` 传入 `--merge-release`：

- 若该 Release 上已存在 `ota-release.json`，会自动下载并校验 `releaseVersion` 与 `git.tag` 一致后合并 `desktop.app.platforms`；
- 无论先发 macOS 还是先发 Windows，最终 `ota-release.json` 都会同时保留 `platforms.macos` 与 `platforms.windows`，不会互相覆盖。

---

## 5. 常见排障

| 现象                                           | 原因                                                         | 处置                                                                                                                                                   |
| ---------------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Windows 检出报找不到 `scripts/checkout-win.py` | 打包机工作区停在引入该脚本之前的提交                         | 在 Windows 打包机手动 `git pull` / `checkout` 一次后重跑                                                                                               |
| `SimplySign 登录超时` / 无可用证书             | 桌面会话未登录、手机 adb 掉线或 `login_signing_tool.py` 缺失 | 检查 `query user`、`adb devices`、`D:\work\sign\sign.log`；调试可用 `node apps/desktop/scripts/win-sign.mjs --login-only`                              |
| `errSecInternalComponent (-2070)`              | macOS 专用钥匙串锁着或私钥 ACL 未放行                        | 检查 `~/.config/diting-packager/packager.env` 的密码，或执行 `security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k <密码> <keychain>` |
| `缺少 apps/desktop/rsshub-runtime/dist-lib`    | 干净检出不含 gitignore 的内置引擎                            | 在打包机构建 `rsshub-app` 并设置 `RSSHUB_SOURCE_DIR`（缺少 `obscura` 时可临时设 `SKIP_OBSCURA=1`）                                                     |
| `MODE=publish` 构建前报缺 `gh` 或七牛凭据      | 打包机未登录 `gh` 或未配置七牛密钥                           | 打包机执行 `gh auth login`，并配置 `QINIU_AK`/`QINIU_SK`、`~/.config/qiniu/credentials` 或 `.release.config.json`                                      |
