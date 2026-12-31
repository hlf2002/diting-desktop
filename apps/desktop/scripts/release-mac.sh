#!/usr/bin/env bash
# 谛听 macOS 发布脚本：构建 → 签名校验 → 公证 → 收尾断言 → zip/dmg → 发布
#
# 用法：
#   bash scripts/release-mac.sh                    # 全量构建 + 签名 + 公证 + 打包 + 上传
#   bash scripts/release-mac.sh --skip-build       # 复用 out/ 下已有 .app，只公证+打包上传
#   bash scripts/release-mac.sh --no-upload        # 只产出产物，不发 release
#   bash scripts/release-mac.sh --skip-notarize    # 不公证（仅签名，Gatekeeper 会拦首次打开）
#   bash scripts/release-mac.sh --skip-sign        # 不签名也不公证，仅本地验证
#   bash scripts/release-mac.sh --tag desktop/v1.17.0   # 覆盖发布 tag（默认 desktop/v<version>）
#   bash scripts/release-mac.sh --sync-ota         # 上传后立即触发 OTA Worker 同步
#
# 产物（ASCII 名，供 URL / CDN / updater 使用）：
#   out/make/diting-<version>-macos-arm64.dmg
#   out/make/diting-<version>-macos-arm64.zip
#   out/make/latest-mac.yml          （由 finalize-mac.mjs 按实际字节重写）
#
# 发布 tag 必须是 desktop/vX.Y.Z：OTA Worker 只认这个前缀，用 vX.Y.Z 发出去的版本
# 对客户端完全不可见（apps/ota/src/lib/latest-release.ts 的正则）。
#
# 前置条件（缺一不可）：
#   1. 钥匙串里有 "Developer ID Application: Shooter Technology (Zhuhai) Co., Ltd (FY4X5PTS6Q)"
#      且钥匙串已解锁（锁屏或未解锁时 codesign 取私钥会报 errSecInternalComponent）
#   2. gh CLI 已登录，且对该 REPO 有 release 权限
#   3. 公证凭据：APPLE_ID / APPLE_PASSWORD(App 专用密码) / APPLE_TEAM_ID
#      默认从 ~/.config/diting/notarize.env 读（chmod 600，不进仓库）
#   4. 七牛凭据：QINIU_AK / QINIU_SK，或 ~/.config/qiniu/credentials
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO_ROOT="$(cd "$APP_DIR/../.." && pwd)"
cd "$APP_DIR"

VERSION="$(node -p "require('./package.json').version")"
IDENTITY="${OSX_SIGN_IDENTITY:-Developer ID Application: Shooter Technology (Zhuhai) Co., Ltd (FY4X5PTS6Q)}"
REPO="${REPO:-hlf2002/diting-desktop}"
TAG="${TAG:-desktop/v$VERSION}"
ARCH="${ARCH:-$([ "$(uname -m)" = "arm64" ] && echo arm64 || echo x64)}"
APP_NAME="谛听"        # dmg 卷名 / Finder 显示名
APP_BUNDLE="diting"    # .app 文件名与可执行名（ASCII，避免编码坑）
APP_PATH="out/${APP_BUNDLE}-darwin-${ARCH}/${APP_BUNDLE}.app"
SUBMIT_ZIP=""
DMG_ROOT=""
cleanup() {
  [ -n "${SUBMIT_ZIP:-}" ] && rm -f "$SUBMIT_ZIP"
  [ -n "${DMG_ROOT:-}" ] && rm -rf "$DMG_ROOT"
}
trap cleanup EXIT
SKIP_BUILD=0
UPLOAD=1
NOTARIZE=1
SIGN=1
QINIU=1
SYNC_OTA=0

# 公证凭据：已 export 的环境变量优先，其次按顺序读
#   apps/desktop/.env → <repo>/.env → ~/.config/diting/notarize.env
# 只提取 APPLE_* 键。仓库根 .env 里可能还有 VITE_* 等变量，整份 source 会把本地
# 开发地址（如 localhost API）带进打包环境。
load_notary_credentials() {
  if [ -n "${APPLE_ID:-}" ] && [ -n "${APPLE_TEAM_ID:-}" ] &&
     { [ -n "${APPLE_PASSWORD:-}" ] || [ -n "${APPLE_APP_SPECIFIC_PASSWORD:-}" ]; }; then
    APPLE_PASSWORD="${APPLE_PASSWORD:-${APPLE_APP_SPECIFIC_PASSWORD:-}}"
    export APPLE_PASSWORD
    return 0
  fi

  local file line key value
  for file in "$APP_DIR/.env" "$REPO_ROOT/.env" "$HOME/.config/diting/notarize.env"; do
    [ -f "$file" ] || continue
    while IFS= read -r line || [ -n "$line" ]; do
      case "$line" in
        ''|'#'*) continue ;;
      esac
      key="${line%%=*}"
      # `export APPLE_ID=...` is the usual shell style for a credential file; the leading
      # keyword is not part of the name and used to silently skip every line.
      key="${key#export }"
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
      echo "== 公证凭据来源：${file}"
      return 0
    fi
  done
  return 1
}
while [ $# -gt 0 ]; do
  case "$1" in
    --skip-build) SKIP_BUILD=1 ;;
    --no-upload) UPLOAD=0 ;;
    --skip-notarize) NOTARIZE=0 ;;
    --skip-sign) SIGN=0; NOTARIZE=0 ;;
    --skip-qiniu) QINIU=0 ;;
    --sync-ota) SYNC_OTA=1 ;;
    --tag)
      TAG="${2:-}"
      [ -n "$TAG" ] || { echo "FATAL: --tag 缺少取值"; exit 2; }
      shift ;;
    *) echo "未知参数: $1"; exit 2 ;;
  esac
  shift
done

if [[ ! "$TAG" =~ ^desktop/v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "FATAL: TAG=${TAG} 不符合发布规范，必须为 desktop/vX.Y.Z"
  exit 2
fi
if [ "$TAG" != "desktop/v${VERSION}" ]; then
  echo "FATAL: TAG=${TAG} 与 package.json version=${VERSION} 不一致"
  exit 2
fi
if [ "$SIGN" != 1 ] || [ "$NOTARIZE" != 1 ]; then
  if [ "$UPLOAD" = 1 ] || [ "$QINIU" = 1 ]; then
    echo "FATAL: 未签名或未公证（--skip-sign / --skip-notarize）的 macOS 包不可上传发布，请同时加 --no-upload --skip-qiniu"
    exit 3
  fi
fi

echo "== 版本 $VERSION / tag $TAG / repo $REPO"

# 1) 证书存在性
if [ "$SIGN" = 1 ]; then
  if [ -n "${OSX_SIGN_KEYCHAIN_PATH:-}" ]; then
    FOUND_ID="$(security find-identity -v -p codesigning "$OSX_SIGN_KEYCHAIN_PATH" 2>/dev/null || true)"
  else
    FOUND_ID="$(security find-identity -v -p codesigning 2>/dev/null || true)"
  fi
  if ! printf '%s' "$FOUND_ID" | grep -qF "$IDENTITY"; then
    echo "FATAL: 钥匙串中找不到签名证书：$IDENTITY"
    exit 1
  fi
fi

# 2) 构建（electron-vite build + electron-forge make；dmg 交给本脚本，forge 只出 zip）
if [ "$SKIP_BUILD" = 0 ]; then
  echo "== 构建中（forge 阶段用 ad-hoc，随后改 Info.plist 并用 Developer ID 重签）"
  # 随后 PlistBuddy 会改 Info.plist 使签名失效，并由 sign-app.mjs 全量重签，
  # 因此构建阶段统一用 ad-hoc (`-`)，且屏蔽 APPLE_* 避免重复公证。
  env -u APPLE_ID -u APPLE_PASSWORD -u APPLE_TEAM_ID \
    OSX_SIGN_IDENTITY="-" pnpm run build:electron
fi

if [ ! -d "$APP_PATH" ]; then
  echo "FATAL: 找不到 $APP_PATH"
  exit 1
fi

# 2.4) Finder / Dock 显示名：electron-packager 会用 name（diting）覆盖 CFBundleDisplayName，
#      必须在签名前改回中文名，否则用户看到的是 diting
/usr/libexec/PlistBuddy -c "Set :CFBundleDisplayName ${APP_NAME}" "$APP_PATH/Contents/Info.plist"
echo "== CFBundleDisplayName → ${APP_NAME}"

# 2.5) 显式重签：forge 内部的签名受环境影响可能降级成 ad-hoc，这里统一用 Developer ID 重签一次
if [ "$SIGN" = 1 ]; then
  echo "== 重签 $APP_PATH"
  OSX_SIGN_IDENTITY="$IDENTITY" node scripts/sign-app.mjs "$APP_PATH"

  # 3) 签名校验：必须是 Developer ID，不能是 ad-hoc
  echo "== 校验签名"
  codesign --verify --deep --strict --verbose=2 "$APP_PATH"
  SIGN_INFO="$(codesign -dv --verbose=4 "$APP_PATH" 2>&1 || true)"
  echo "$SIGN_INFO" | grep -E "Authority=|TeamIdentifier=|flags=" | head -5
  if ! echo "$SIGN_INFO" | grep -qF "Developer ID Application: Shooter Technology"; then
    echo "FATAL: .app 仍是 ad-hoc 签名（未打上 Developer ID 证书），拒绝发布"
    exit 2
  fi
else
  echo "== 已跳过签名（--skip-sign）：补回 ad-hoc 签名以保证本地可启动（产物不可投放）"
  codesign --force --deep --sign - "$APP_PATH"
fi

# 3.5) 公证（notarytool）：签名完成后必须做，否则 Gatekeeper 报 source=Unnotarized Developer ID
if [ "$NOTARIZE" = 1 ]; then
  if ! load_notary_credentials; then
    echo "FATAL: 缺少 APPLE_ID / APPLE_PASSWORD / APPLE_TEAM_ID，无法公证（急用可加 --skip-notarize）"
    echo "  已查找：${APP_DIR}/.env、${REPO_ROOT}/.env、~/.config/diting/notarize.env"
    exit 3
  fi

  SUBMIT_ZIP="out/make/.diting-notarize-submit.zip"
  NOTARY_LOG="out/make/.diting-notarize.log"
  rm -f "$SUBMIT_ZIP"
  echo "== 公证：打包待提交 zip（$(du -h "$APP_PATH" | cut -f1) 的 .app）"
  ditto -c -k --sequesterRsrc --keepParent "$APP_PATH" "$SUBMIT_ZIP"
  # 上传 200MB+ 常见 1-5 分钟；--wait 等 Apple 出结果，日志留在 out/make 便于失败取证
  if ! xcrun notarytool submit "$SUBMIT_ZIP" \
    --apple-id "$APPLE_ID" --password "$APPLE_PASSWORD" --team-id "$APPLE_TEAM_ID" \
    --wait 2>&1 | tee "$NOTARY_LOG"; then
    echo "FATAL: notarytool 提交失败，日志见 $NOTARY_LOG"
    exit 4
  fi
  rm -f "$SUBMIT_ZIP"
  if ! grep -q "status: Accepted" "$NOTARY_LOG"; then
    SUBMISSION_ID="$(awk '/id:/ {print $2; exit}' "$NOTARY_LOG" || true)"
    if [ -n "$SUBMISSION_ID" ]; then
      echo "== 拉取 Apple 公证诊断日志 ($SUBMISSION_ID)"
      xcrun notarytool log "$SUBMISSION_ID" \
        --apple-id "$APPLE_ID" --password "$APPLE_PASSWORD" --team-id "$APPLE_TEAM_ID" || true
    fi
    echo "FATAL: 公证被拒（status 非 Accepted），日志见 $NOTARY_LOG"
    exit 4
  fi

  # 票贴在 .app 包内，重打包时 ticket 随包分发，离线首启也不再被拦
  echo "== 公证：贴票到 $APP_PATH"
  xcrun stapler staple "$APP_PATH"
  xcrun stapler validate "$APP_PATH"

  echo "== Gatekeeper 实测（必须 accepted / source=Notarized Developer ID）"
  SPCTL_OUT="$(spctl -a -vvv -t exec "$APP_PATH" 2>&1 || true)"
  echo "$SPCTL_OUT"
  if ! echo "$SPCTL_OUT" | grep -q "source=Notarized Developer ID"; then
    echo "FATAL: spctl 未显示 Notarized Developer ID，公证未生效，拒绝发布"
    exit 5
  fi
else
  echo "== 已跳过公证（--skip-notarize / --skip-sign）：首次打开会被 Gatekeeper 拦"
fi

# 4) zip（ditto 保留符号链接与扩展属性）
mkdir -p out/make
ZIP="out/make/${APP_BUNDLE}-${VERSION}-macos-${ARCH}.zip"
echo "== 打包 zip → $ZIP"
rm -f "$ZIP"
ditto -c -k --sequesterRsrc --keepParent "$APP_PATH" "$ZIP"

# 5) dmg（hdiutil；forge 的 MakerDMG 依赖的 macos-alias 在 Node 26 编译不过）
DMG_ROOT="$(mktemp -d)"
DMG="out/make/${APP_BUNDLE}-${VERSION}-macos-${ARCH}.dmg"
echo "== 打包 dmg → $DMG"
ditto "$APP_PATH" "$DMG_ROOT/${APP_BUNDLE}.app"
ln -s /Applications "$DMG_ROOT/Applications"
rm -f "$DMG"
hdiutil create -volname "$APP_NAME" -srcfolder "$DMG_ROOT" -ov -format UDZO "$DMG" >/dev/null

# 5.5) dmg 签名 + 公证 + 装订：hdiutil 产出的是新字节流，Apple 侧没有它的票，
#      必须在 finalize-mac.mjs 算 sha512 之前完成装订，避免字节变化导致清单失配
if [ "$SIGN" = 1 ]; then
  echo "== 签名 dmg → $DMG"
  DMG_SIGN_ARGS=(--sign "$IDENTITY" --timestamp --force)
  if [ -n "${OSX_SIGN_KEYCHAIN_PATH:-}" ]; then
    DMG_SIGN_ARGS+=(--keychain "$OSX_SIGN_KEYCHAIN_PATH")
  fi
  codesign "${DMG_SIGN_ARGS[@]}" "$DMG"
  codesign --verify --strict "$DMG"
fi
if [ "$NOTARIZE" = 1 ]; then
  DMG_NOTARY_LOG="out/make/.diting-dmg-notarize.log"
  echo "== 公证 dmg → $DMG"
  if ! xcrun notarytool submit "$DMG" \
    --apple-id "$APPLE_ID" --password "$APPLE_PASSWORD" --team-id "$APPLE_TEAM_ID" \
    --wait 2>&1 | tee "$DMG_NOTARY_LOG"; then
    echo "FATAL: dmg notarytool 提交失败，日志见 $DMG_NOTARY_LOG"
    exit 4
  fi
  if ! grep -q "status: Accepted" "$DMG_NOTARY_LOG"; then
    DMG_SUBMISSION_ID="$(awk '/id:/ {print $2; exit}' "$DMG_NOTARY_LOG" || true)"
    if [ -n "$DMG_SUBMISSION_ID" ]; then
      echo "== 拉取 DMG 公证诊断日志 ($DMG_SUBMISSION_ID)"
      xcrun notarytool log "$DMG_SUBMISSION_ID" \
        --apple-id "$APPLE_ID" --password "$APPLE_PASSWORD" --team-id "$APPLE_TEAM_ID" || true
    fi
    echo "FATAL: dmg 公证被拒（status 非 Accepted），日志见 $DMG_NOTARY_LOG"
    exit 4
  fi
  xcrun stapler staple "$DMG"
  xcrun stapler validate "$DMG"
fi

ls -hl "$ZIP" "$DMG"

# 6) 收尾断言：清单必须指向磁盘上真实存在的字节（forge 的 postMake 在重签前生成，
#    名字和哈希都可能是旧的）
FINALIZE_ARGS=(--version "$VERSION" --arch "$ARCH" --tag "$TAG")
if [ "$SIGN" != 1 ] || [ "$NOTARIZE" != 1 ]; then
  FINALIZE_ARGS+=(--skip-verify)
fi
echo "== 收尾断言：签名 / 公证 / 清单 / sha512"
node scripts/finalize-mac.mjs "${FINALIZE_ARGS[@]}"

# 7) OTA 元数据：Worker 只收录带 ota-release.json 的 Release；发布模式自动合并已有平台
echo "== 生成 OTA 元数据"
OTA_ARGS=(--platform macos --version "$VERSION" --arch "$ARCH" --tag "$TAG" --repo "$REPO" --out dist/ota-release.json)
if [ "$UPLOAD" = 1 ]; then
  OTA_ARGS+=(--merge-release)
fi
node scripts/publish-ota.mjs "${OTA_ARGS[@]}"

# 8) 上传 GitHub Release
if [ "$UPLOAD" = 1 ]; then
  echo "== 上传 Release $TAG"
  NOTES_FILE="changelog/${VERSION}.md"
  if ! gh release view "$TAG" -R "$REPO" >/dev/null 2>&1; then
    if [ -f "$NOTES_FILE" ]; then
      gh release create "$TAG" -R "$REPO" \
        --title "谛听 $VERSION" \
        --notes-file "$NOTES_FILE"
    else
      ARCH_LABEL="Apple Silicon"
      [ "$ARCH" = "x64" ] && ARCH_LABEL="Intel x64"
      gh release create "$TAG" -R "$REPO" \
        --title "谛听 $VERSION" \
        --notes "谛听 $VERSION for macOS（${ARCH_LABEL}，需 macOS 13+）。
已使用 Developer ID 签名并通过 Apple 公证（notarized），首次打开无需右键放行。"
    fi
  fi
  gh release upload "$TAG" "$ZIP" "$DMG" out/make/latest-mac.yml dist/ota-release.json \
    -R "$REPO" --clobber
  gh release view "$TAG" -R "$REPO" --json url,assets -q '.url, (.assets[].name)'
else
  echo "== 已跳过上传（--no-upload）"
fi

# 9) 上传七牛云（固定 key，不带版本号；每次发版覆盖同名对象）
if [ "$QINIU" = 1 ]; then
  QINIU_BUCKET="${QINIU_BUCKET:-res-7373}"
  QINIU_PREFIX="${QINIU_PREFIX:-diting}"
  # 优先用装了 qiniu SDK 的解释器（走分片续传，几百 MB 更稳）；没有则系统 python3（流式表单）
  QINIU_PY="${QINIU_PY:-$HOME/.venvs/qiniu/bin/python}"
  [ -x "$QINIU_PY" ] || QINIU_PY="$(command -v python3 || true)"
  if [ -z "$QINIU_PY" ]; then
    echo "FATAL: 未找到 Python 解释器（用于执行 scripts/upload-qiniu.py），请安装 python3 或设 QINIU_PY"
    exit 1
  fi
  echo "== 上传七牛 $QINIU_BUCKET:${QINIU_PREFIX}/diting-mac-${ARCH}.{dmg,zip}（${QINIU_PY}）"
  for pair in "$DMG:diting-mac-${ARCH}.dmg" "$ZIP:diting-mac-${ARCH}.zip"; do
    src="${pair%%:*}"
    key="${QINIU_PREFIX}/${pair##*:}"
    "$QINIU_PY" scripts/upload-qiniu.py "$src" "$key" --bucket "$QINIU_BUCKET"
  done

  # 10) 自动升级 feed（electron-updater generic provider）：先传带版本号的 zip，
  # 再传 latest-mac.yml —— 顺序反了客户端会读到新清单却下载不到包。
  # 客户端 resources/app-update.yml 的 url 指向 ${QINIU_PREFIX}/updates/。
  echo "== 上传自动升级 feed $QINIU_BUCKET:${QINIU_PREFIX}/updates/"
  "$QINIU_PY" scripts/upload-qiniu.py "$ZIP" "${QINIU_PREFIX}/updates/$(basename "$ZIP")" --bucket "$QINIU_BUCKET"
  "$QINIU_PY" scripts/upload-qiniu.py out/make/latest-mac.yml "${QINIU_PREFIX}/updates/latest-mac.yml" --bucket "$QINIU_BUCKET"
  echo "== 自动升级 feed：https://res.7373.com.cn/${QINIU_PREFIX}/updates/latest-mac.yml"

  # 11) 刷新七牛 CDN 缓存：固定 key 覆盖上传后，边缘节点可能仍返回旧安装包
  # （Cache-Control 一年），不刷新会让官网下载拿到旧版本。失败只告警，不阻断发版。
  echo "== 刷新七牛 CDN 缓存"
  "$QINIU_PY" scripts/qiniu-refresh-cdn.py \
    "https://res.7373.com.cn/${QINIU_PREFIX}/diting-mac-${ARCH}.dmg" \
    "https://res.7373.com.cn/${QINIU_PREFIX}/diting-mac-${ARCH}.zip" \
    "https://res.7373.com.cn/${QINIU_PREFIX}/updates/$(basename "$ZIP")" \
    "https://res.7373.com.cn/${QINIU_PREFIX}/updates/latest-mac.yml" \
    || echo "! CDN 刷新失败（不影响已上传的产物，可手动重跑 scripts/qiniu-refresh-cdn.py）"
  echo "== 七牛地址：https://res.7373.com.cn/${QINIU_PREFIX}/diting-mac-${ARCH}.dmg"
else
  echo "== 已跳过七牛上传（--skip-qiniu）"
fi

# 10) 可选：立即触发 OTA 同步（否则等 Worker 的 5 分钟定时任务）
if [ "$SYNC_OTA" = 1 ]; then
  if [ "$UPLOAD" = 0 ]; then
    echo "! --sync-ota 需配合上传使用（已跳过上传时 Worker 拉不到新版本）"
  else
    echo "== 触发 OTA 同步"
    node scripts/publish-ota.mjs --sync-only --version "$VERSION" --tag "$TAG"
  fi
fi

echo "== 完成"
