#!/usr/bin/env bash
# 打包机 mac 入口：载凭据 → 解锁钥匙串 → 试签探针 → 磁盘/引擎前置 → 调 release-mac.sh
#
# 用法（仓库根或任意目录）：
#   bash apps/desktop/scripts/package-mac.sh --mode local       # 只构建，不上传
#   bash apps/desktop/scripts/package-mac.sh --mode publish      # 构建 + GitHub/七牛/OTA
#   SKIP_SIGNING=1 bash apps/desktop/scripts/package-mac.sh      # 出未签名包，仅本地验证
#   SKIP_NOTARIZE=1 bash apps/desktop/scripts/package-mac.sh     # 只签名不公证
#
# 由 deploy/deploy.sh 的 mac 分支经 SSH 调用；本地手动跑效果一致。
#
# 凭据来源（都不入库）：
#   apps/desktop/.env / <repo>/.env / ~/.config/diting/notarize.env   APPLE_ID / APPLE_PASSWORD / APPLE_TEAM_ID
#   ~/.config/diting-packager/packager.env                             DITING_KEYCHAIN / DITING_KEYCHAIN_PASSWORD
#                                                                      DITING_SIGN_IDENTITY（可选）
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
REPO_ROOT="$(cd "$APP_DIR/../.." && pwd)"
cd "$APP_DIR"

log()  { printf '\033[36m▸\033[0m %s\n' "$*"; }
warn() { printf '\033[33m!\033[0m %s\n' "$*"; }
die()  { printf '\033[31m✗ %s\033[0m\n' "$*" >&2; exit 1; }

MODE="local"
REF=""
SKIP_BUILD=0
SKIP_NOTARIZE=0
SKIP_SIGNING="${SKIP_SIGNING:-0}"
SKIP_GITHUB="${SKIP_GITHUB:-0}"
SKIP_QINIU="${SKIP_QINIU:-0}"
SYNC_OTA="${SYNC_OTA:-0}"

while [ $# -gt 0 ]; do
  case "$1" in
    --mode) MODE="${2:-}"; shift 2 ;;
    --ref) REF="${2:-}"; shift 2 ;;
    --skip-build) SKIP_BUILD=1; shift ;;
    --skip-notarize) SKIP_NOTARIZE=1; shift ;;
    --skip-sign) SKIP_SIGNING=1; shift ;;
    --no-upload) SKIP_GITHUB=1; shift ;;
    --skip-qiniu) SKIP_QINIU=1; shift ;;
    --sync-ota) SYNC_OTA=1; shift ;;
    *) die "未知参数：$1（支持 --mode local|publish / --ref / --skip-build / --skip-notarize / --skip-sign / --no-upload / --skip-qiniu / --sync-ota）" ;;
  esac
done

case "$MODE" in
  local|publish) ;;
  *) die "MODE 仅支持 local|publish，当前 MODE=${MODE}" ;;
esac

if [ "$MODE" = "publish" ]; then
  if [ "$SKIP_SIGNING" = "1" ]; then
    die "MODE=publish 不允许 --skip-sign / SKIP_SIGNING=1（未签名包不可投放）"
  fi
  if [ "$SKIP_NOTARIZE" = "1" ]; then
    die "MODE=publish 不允许 --skip-notarize（未公证装订的 macOS 包会被 Gatekeeper 拦截，不可投放）"
  fi
fi

VERSION="$(node -p "require('./package.json').version")"
TAG="${TAG:-desktop/v${VERSION}}"

# REF 若为 tag，必须与将要发布的 tag 一致，否则会把 A 版本的产物发到 B 版本的 tag 上
if [ -n "$REF" ] && [ "$REF" != "main" ] && [ "$REF" != "$TAG" ]; then
  die "REF=${REF} 与发布 tag ${TAG} 不一致（package.json version=${VERSION}）
  处置：在打包机上检出 ${TAG}，或修正 package.json 版本后重试"
fi

# 发布必须锚定到 release tag：从 main 直接发布会把任意提交挂到固定版本号上
if [ "$MODE" = "publish" ]; then
  if [ -z "$REF" ]; then
    CURRENT_TAG="$(git describe --tags --exact-match 2>/dev/null || true)"
    if [ -z "$CURRENT_TAG" ]; then
      die "MODE=publish 要求工作区位于 release tag 上（当前不是 tag 状态）
  处置：git fetch --tags && git checkout --detach ${TAG}"
    fi
    if [ "$CURRENT_TAG" != "$TAG" ]; then
      die "当前 tag ${CURRENT_TAG} 与发布 tag ${TAG} 不一致"
    fi
  elif [ "$REF" = "main" ]; then
    die "MODE=publish 必须从 release tag 触发（--ref ${TAG}），不能从 main 直接发布"
  fi
fi

log "版本 ${VERSION} / tag ${TAG} / 模式 ${MODE}"

# ---------------------------------------------------------------- 0. 发布凭据预检
if [ "$MODE" = "publish" ]; then
  if [ "$SKIP_GITHUB" != "1" ]; then
    command -v gh >/dev/null 2>&1 || die "MODE=publish 需要安装 gh CLI：brew install gh"
    gh auth status >/dev/null 2>&1 || die "MODE=publish 需要已登录 gh CLI：gh auth login"
  fi
  if [ "$SKIP_QINIU" != "1" ]; then
    QINIU_OK=0
    if [ -n "${QINIU_AK:-}" ] && [ -n "${QINIU_SK:-}" ]; then
      QINIU_OK=1
    elif [ -n "${QINIU_ACCESS_KEY:-}" ] && [ -n "${QINIU_SECRET_KEY:-}" ]; then
      QINIU_OK=1
    elif [ -f "$HOME/.config/qiniu/credentials" ] && grep -q '^ak=' "$HOME/.config/qiniu/credentials" && grep -q '^sk=' "$HOME/.config/qiniu/credentials"; then
      QINIU_OK=1
    else
      for cfg in "$APP_DIR/.release.config.json" "$REPO_ROOT/.release.config.json"; do
        if [ -f "$cfg" ] && node -e 'const c=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.exit(c?.qiniu?.accessKey&&c?.qiniu?.secretKey?0:1)' "$cfg" 2>/dev/null; then
          QINIU_OK=1
          break
        fi
      done
    fi
    [ "$QINIU_OK" = "1" ] || die "MODE=publish 缺少七牛凭据（构建前拦截，避免跑完构建才失败）
  处置：配置 QINIU_AK/QINIU_SK（或 QINIU_ACCESS_KEY/QINIU_SECRET_KEY）、~/.config/qiniu/credentials 或 .release.config.json"
  fi
fi

# ---------------------------------------------------------------- 1. 公证凭据（仅提取 APPLE_*，防 VITE_* 污染打包）
load_notary_env_only() {
  local file line key value
  for file in "$APP_DIR/.env" "$REPO_ROOT/.env" "$HOME/.config/diting/notarize.env"; do
    [ -f "$file" ] || continue
    while IFS= read -r line || [ -n "$line" ]; do
      case "$line" in
        ''|'#'*) continue ;;
      esac
      key="${line%%=*}"
      value="${line#*=}"
      value="${value%$'\r'}"
      value="${value%\"}"
      value="${value#\"}"
      case "$key" in
        APPLE_ID|APPLE_PASSWORD|APPLE_APP_SPECIFIC_PASSWORD|APPLE_TEAM_ID)
          export "$key=$value" ;;
      esac
    done < "$file"
    APPLE_PASSWORD="${APPLE_PASSWORD:-${APPLE_APP_SPECIFIC_PASSWORD:-}}"
    export APPLE_PASSWORD
    if [ -n "${APPLE_ID:-}" ] && [ -n "${APPLE_PASSWORD:-}" ] && [ -n "${APPLE_TEAM_ID:-}" ]; then
      log "已载入公证凭据 ${file}（APPLE_ID=已设置 / TEAM_ID=${APPLE_TEAM_ID}）"
      return 0
    fi
  done
  return 1
}

if [ "$SKIP_SIGNING" != "1" ] && [ "$SKIP_NOTARIZE" != "1" ]; then
  if [ -n "${APPLE_ID:-}" ] && [ -n "${APPLE_TEAM_ID:-}" ] && { [ -n "${APPLE_PASSWORD:-}" ] || [ -n "${APPLE_APP_SPECIFIC_PASSWORD:-}" ]; }; then
    APPLE_PASSWORD="${APPLE_PASSWORD:-${APPLE_APP_SPECIFIC_PASSWORD:-}}"
    export APPLE_PASSWORD
    log "已使用环境变量公证凭据（APPLE_ID=已设置 / TEAM_ID=${APPLE_TEAM_ID}）"
  else
    load_notary_env_only || die "缺少完整 Apple 公证凭据（APPLE_ID / APPLE_PASSWORD / APPLE_TEAM_ID），无法公证
  已查找：${APP_DIR}/.env、${REPO_ROOT}/.env、~/.config/diting/notarize.env
  本地调试可传 --skip-notarize（仅限 MODE=local）"
  fi
fi

# ---------------------------------------------------------------- 2. 签名钥匙串
KC_PATH=""
if [ "$SKIP_SIGNING" != "1" ]; then
  PACKAGER_ENV="${PACKAGER_ENV:-$HOME/.config/diting-packager/packager.env}"
  if [ -f "$PACKAGER_ENV" ]; then
    set -a
    # shellcheck disable=SC1090
    . "$PACKAGER_ENV"
    set +a
    log "已载入打包机凭据 ${PACKAGER_ENV}"
  else
    warn "未找到 ${PACKAGER_ENV} —— 回退到系统搜索列表，SSH 会话下易命中锁定的 login keychain"
  fi

  DITING_KEYCHAIN="${DITING_KEYCHAIN:-${CSC_KEYCHAIN:-}}"
  if [ -n "${DITING_KEYCHAIN:-}" ]; then
    case "$DITING_KEYCHAIN" in
      /*) KC_PATH="$DITING_KEYCHAIN" ;;
      *)  KC_PATH="$HOME/Library/Keychains/$DITING_KEYCHAIN" ;;
    esac
    [ -f "$KC_PATH" ] || die "钥匙串不存在：${KC_PATH}
  处置：核对 ${PACKAGER_ENV} 里的 DITING_KEYCHAIN，或显式传 CSC_KEYCHAIN=<路径>"
    if [ -n "${DITING_KEYCHAIN_PASSWORD:-}" ]; then
      security unlock-keychain -p "$DITING_KEYCHAIN_PASSWORD" "$KC_PATH" \
        || die "解锁失败：${KC_PATH}（密码不对或钥匙串被重建）"
      # codesign 需要免交互访问私钥，否则 SSH 下仍报 errSecInternalComponent
      security set-key-partition-list -S apple-tool:,apple:,codesign: -s \
        -k "$DITING_KEYCHAIN_PASSWORD" "$KC_PATH" >/dev/null 2>&1 \
        || warn "set-key-partition-list 失败：首次签名可能弹窗或报 -2070"
    else
      warn "未提供钥匙串密码，假定 ${KC_PATH} 已解锁（长时间构建可能中途回锁）"
    fi
    export OSX_SIGN_KEYCHAIN_PATH="$KC_PATH"
    log "签名钥匙串：${KC_PATH}"
  fi

  # ---------------------------------------------------------------- 3. 真签自测
  IDENTITY="${DITING_SIGN_IDENTITY:-${OSX_SIGN_IDENTITY:-Developer ID Application: Shooter Technology (Zhuhai) Co., Ltd (FY4X5PTS6Q)}}"
  export OSX_SIGN_IDENTITY="$IDENTITY"
  if [ -n "$KC_PATH" ]; then
    ID_LINE="$(security find-identity -v -p codesigning "$KC_PATH" 2>/dev/null | grep -F "$IDENTITY" | head -n 1)"
  else
    ID_LINE="$(security find-identity -v -p codesigning 2>/dev/null | grep -F "$IDENTITY" | head -n 1)"
  fi
  if [ -z "$ID_LINE" ]; then
    die "找不到签名身份：${IDENTITY}
  处置：1) 查看可用身份：security find-identity -v -p codesigning ${KC_PATH:+\"$KC_PATH\"}
        2) 缺私钥时重新导入 .p12 到该钥匙串
        3) 只想先出包：SKIP_SIGNING=1 bash apps/desktop/scripts/package-mac.sh"
  fi
  log "签名身份：${IDENTITY}"

  PROBE_FILE="$(mktemp -t diting-sign-probe)"
  PROBE_ERR="$(mktemp -t diting-sign-probe-err)"
  trap 'rm -f "$PROBE_FILE" "$PROBE_ERR"' EXIT
  printf 'probe' > "$PROBE_FILE"
  PROBE_OK=1
  if [ -n "$KC_PATH" ]; then
    codesign -s "$IDENTITY" --force --timestamp --keychain "$KC_PATH" "$PROBE_FILE" 2>"$PROBE_ERR" || PROBE_OK=0
  else
    codesign -s "$IDENTITY" --force --timestamp "$PROBE_FILE" 2>"$PROBE_ERR" || PROBE_OK=0
  fi
  if [ "$PROBE_OK" = "0" ]; then
    ERR_TEXT="$(cat "$PROBE_ERR")"
    case "$ERR_TEXT" in
      *errSecInternalComponent*)
        die "试签失败：errSecInternalComponent(-2070) —— 私钥取不到（钥匙串锁着或 ACL 未放行）
  处置：1) 显式指定钥匙串试签：codesign --keychain <keychain> -s \"${IDENTITY}\" --force /tmp/x
        2) 授权免交互：security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k <密码> <keychain>
        3) 身份在别的钥匙串时，用 DITING_KEYCHAIN 指过去" ;;
      *"no identity found"*)
        die "试签失败：指定钥匙串里没有该身份的可用私钥
  处置：换正确的钥匙串，或重新导入 .p12" ;;
      *[Tt]imestamp*)
        die "试签失败：时间戳服务不可达（参考日志：${ERR_TEXT}）
  codesign --timestamp 需访问 timestamp.apple.com:80；检查代理/TUN 规则" ;;
      *)
        die "试签失败：${ERR_TEXT}" ;;
    esac
  fi
  log "签名自测通过（含时间戳）"
else
  warn "SKIP_SIGNING=1：跳过签名与公证，产物不可投放"
  SKIP_NOTARIZE=1
  unset APPLE_ID APPLE_PASSWORD APPLE_APP_SPECIFIC_PASSWORD APPLE_TEAM_ID
fi

# ---------------------------------------------------------------- 4. 磁盘与临时目录
free_gb() {
  df -g "$1" 2>/dev/null | awk 'NR==2 {print $4}'
}
WORK_FREE="$(free_gb "$REPO_ROOT")"
[ -n "$WORK_FREE" ] || WORK_FREE=0
if [ "$WORK_FREE" -lt 8 ]; then
  die "项目卷可用空间 ${WORK_FREE}GB < 8GB：打包 + dmg + 公证提交包至少需要 8GB"
fi

TMP_FREE="$(free_gb "${TMPDIR:-/tmp}")"
[ -n "$TMP_FREE" ] || TMP_FREE=0
if [ "$TMP_FREE" -lt 6 ]; then
  mkdir -p "$REPO_ROOT/.tmp"
  export TMPDIR="$REPO_ROOT/.tmp"
  warn "系统临时目录仅 ${TMP_FREE}GB，已把 TMPDIR 重定向到 ${TMPDIR}"
fi
log "磁盘：项目卷 ${WORK_FREE}GB / 临时目录 ${TMP_FREE}GB"

# ---------------------------------------------------------------- 5. 内置 RSSHub 引擎
if [ ! -d "$APP_DIR/rsshub-runtime/dist-lib" ]; then
  if [ -n "${RSSHUB_SOURCE_DIR:-}" ] && [ -d "${RSSHUB_SOURCE_DIR}/dist-lib" ]; then
    log "准备 rsshub-runtime（源：${RSSHUB_SOURCE_DIR}）"
    node scripts/prepare-rsshub-runtime.mjs || die "prepare-rsshub-runtime 失败"
  else
    die "缺少 apps/desktop/rsshub-runtime/dist-lib（该目录被 gitignore，干净检出不会有）
  后果：客户端会静默回退到本机 127.0.0.1:1200，内置引擎失效
  处置：1) 在打包机准备 RSSHub 源码并先执行 npm run build:lib
        2) export RSSHUB_SOURCE_DIR=<rsshub-app 路径> 后重跑
        3) 同时需要 obscura 二进制（OBSCURA_BIN 或 ~/.local/bin/obscura）
        4) 暂时没有 obscura 时，用 SKIP_OBSCURA=1 先出包（Puppeteer 路由回退内置 Chromium）"
  fi
fi
log "rsshub-runtime 就绪"

# ---------------------------------------------------------------- 6. 打包
RELEASE_ARGS=(--tag "$TAG")
if [ "$MODE" = "local" ]; then
  RELEASE_ARGS+=(--no-upload --skip-qiniu)
else
  [ "$SKIP_GITHUB" = "1" ] && RELEASE_ARGS+=(--no-upload)
  [ "$SKIP_QINIU" = "1" ] && RELEASE_ARGS+=(--skip-qiniu)
fi
[ "$SKIP_BUILD" = "1" ] && RELEASE_ARGS+=(--skip-build)
[ "$SKIP_NOTARIZE" = "1" ] && RELEASE_ARGS+=(--skip-notarize)
[ "$SKIP_SIGNING" = "1" ] && RELEASE_ARGS+=(--skip-sign)
[ "$SYNC_OTA" = "1" ] && RELEASE_ARGS+=(--sync-ota)

log "调用 release-mac.sh ${RELEASE_ARGS[*]}"
bash scripts/release-mac.sh "${RELEASE_ARGS[@]}" || die "release-mac.sh 失败（退出码 $?）"

# ---------------------------------------------------------------- 7. 交付前复核
ARCH="${ARCH:-$([ "$(uname -m)" = "arm64" ] && echo arm64 || echo x64)}"
ZIP="out/make/diting-${VERSION}-macos-${ARCH}.zip"
DMG="out/make/diting-${VERSION}-macos-${ARCH}.dmg"
YML="out/make/latest-mac.yml"
for artifact in "$ZIP" "$DMG" "$YML"; do
  [ -f "$artifact" ] || die "缺少交付文件：${artifact}"
done

if [ "$SKIP_SIGNING" != "1" ] && [ "$SKIP_NOTARIZE" != "1" ]; then
  xcrun stapler validate "out/diting-darwin-${ARCH}/diting.app" >/dev/null 2>&1 \
    || die "交付前复核失败：.app 缺公证票据"
  xcrun stapler validate "$DMG" >/dev/null 2>&1 \
    || die "交付前复核失败：.dmg 缺公证票据"
  log "票据复核通过（.app 与 .dmg 均已签名、公证、装订）"
fi

log "完成：$(ls -1 out/make/diting-${VERSION}-macos-${ARCH}.* | wc -l | tr -d ' ') 个交付文件"
ls -hl "$ZIP" "$DMG" | awk '{print "  " $9 "  " $5}'
