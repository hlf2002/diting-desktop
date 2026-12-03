#!/usr/bin/env bash
# 谛听桌面端多机打包调度：跳板机（Jenkins）只负责触发，通过 SSH 驱动各打包机完成
# 「检出 → 打包(签名/公证/装订) → 校验 → 可选发布(GitHub Release / 七牛 / OTA)」全流程。
# 跳板机不回收产物、不校验、不上传，全程零 Node、零产物落盘。
#
#   PLATFORM=mac MODE=local   REF=main bash deploy/deploy.sh              # 只构建 mac
#   PLATFORM=all MODE=publish REF=desktop/v1.17.0 bash deploy/deploy.sh   # 双机构建 + 发布
#   PLATFORM=win MODE=local   REF=main bash deploy/deploy.sh              # 只构建 win
#
# 参数（环境变量，支持小写）：
#   PLATFORM / platform   mac | win | all（默认 mac）；TARGET 兼容别名
#   MODE / mode           local（默认）只构建；publish 构建后由打包机发布（GitHub + 七牛 + OTA）
#   REF / tag / branch    tag 或 main（TAG/BRANCH/GIT_BRANCH 同样有效）；缺省由本仓库 HEAD 推断
#
# 可选：
#   DRY_RUN               1 = 只打印远程命令，不连机
#   UPLOAD / UPLOAD_QINIU 0|1，覆盖由 MODE 推导的发布开关
#   SYNC_OTA              0|1（默认 0），MODE=publish 时传 1 可立即触发 OTA Worker 同步
#   SKIP_SIGNING          0|1（默认 0），跳过签名（仅 local 调试）
#   WIN_ALLOW_UNSIGNED    0|1（默认 0），win 无可用证书时允许出未签名包（SmartScreen 会拦截）
#   WIN_SIMPLYSIGN_LOGIN  off|auto|force（默认 auto，仅 win）：打包机上 SimplySign 自动登录
#   WIN_SIMPLYSIGN_LOGIN_TIMEOUT  登录等待上限秒数（默认 180）
#   WIN_SIMPLYSIGN_LOGIN_TOOL     打包机上 login_signing_tool.py 的绝对路径（默认 D:\work\sign\login_signing_tool.py）
#   WIN_SIMPLYSIGN_PYTHON         打包机上的 Python 解释器（默认 python）
#
# 位置参数（可选，等价于同名环境变量）：platform / mode / ref / dry，或裸 mac|win|all|local|publish
#
# 机器配置（可用同名环境变量覆盖）：
#   MAC_HOST / MAC_PORT / MAC_USER / MAC_PROJECT_DIR
#   WIN_HOST / WIN_PORT / WIN_USER / WIN_PROJECT_DIR（WINDOWS_* 同样兼容）
#   CLONE_URL             首跑目录缺失时的 clone 地址
#
# 认证：走本机 ssh-agent 密钥或交互密码（不强制 BatchMode）；跳板机须持两台打包机授权。
#
# 打包机侧入口：
#   mac -> bash apps/desktop/scripts/package-mac.sh --mode <local|publish> --ref <REF>
#   win -> node apps\desktop\scripts\package-win.mjs --mode <local|publish> --ref <REF>
#
# 退出码：0 全部成功；1 至少一台失败（检出/打包/校验/发布任一环节）；2 参数错误；3 前置条件不满足
#
# Jenkins 的 Execute shell 可能以 sh 调用本脚本；数组与 [[ ]] 需要 bash，先自举切换
if [ -z "${BASH_VERSION:-}" ]; then exec bash "$0" "$@"; fi

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

PLATFORM_GIVEN=0
if [ -n "${PLATFORM:-}${platform:-}${TARGET:-}${target:-}" ]; then
  PLATFORM_GIVEN=1
fi
PLATFORM="${PLATFORM:-${platform:-${TARGET:-${target:-mac}}}}"
MODE="${MODE:-${mode:-local}}"
DRY_RUN="${DRY_RUN:-0}"
UPLOAD_OVERRIDE="${UPLOAD:-${UPLOAD_QINIU:-}}"
SYNC_OTA="${SYNC_OTA:-0}"
SKIP_SIGNING="${SKIP_SIGNING:-0}"
WIN_ALLOW_UNSIGNED="${WIN_ALLOW_UNSIGNED:-0}"
WIN_SIMPLYSIGN_LOGIN="${WIN_SIMPLYSIGN_LOGIN:-auto}"
WIN_SIMPLYSIGN_LOGIN_TIMEOUT="${WIN_SIMPLYSIGN_LOGIN_TIMEOUT:-180}"
WIN_SIMPLYSIGN_LOGIN_TOOL="${WIN_SIMPLYSIGN_LOGIN_TOOL:-}"
WIN_SIMPLYSIGN_PYTHON="${WIN_SIMPLYSIGN_PYTHON:-}"

# ---- 位置参数（每个键吃掉一个值；裸 mac|win|all 视为 PLATFORM，裸 local|publish 视为 MODE）----
REF_ARG=""
while [ $# -gt 0 ]; do
  case "$1" in
    platform|PLATFORM|target|TARGET)
      [ $# -ge 2 ] || { printf 'platform 缺少取值（mac|win|all）\n' >&2; exit 2; }
      PLATFORM="$2"; PLATFORM_GIVEN=1; shift 2 ;;
    mode|MODE)
      [ $# -ge 2 ] || { printf 'mode 缺少取值（local|publish）\n' >&2; exit 2; }
      MODE="$2"; shift 2 ;;
    ref|REF|tag|TAG|branch|BRANCH)
      [ $# -ge 2 ] || { printf 'ref 缺少取值（main 或 tag）\n' >&2; exit 2; }
      REF_ARG="$2"; shift 2 ;;
    dry|dry_run|DRY_RUN)
      DRY_RUN=1; shift ;;
    mac|win|all)
      PLATFORM="$1"; PLATFORM_GIVEN=1; shift ;;
    local|publish|publish-feishu)
      MODE="$1"; shift ;;
    *)
      printf '未知参数：%s\n  支持 platform/mode/ref/dry，或裸 mac|win|all|local|publish\n' "$1" >&2
      exit 2 ;;
  esac
done

# ---- 机器配置区（环境变量可覆盖；同时兼容 WINDOWS_* 与 WIN_* 前缀）----
CLONE_URL="${CLONE_URL:-https://github.com/hlf2002/diting-desktop.git}"
MAC_HOST="${MAC_HOST:-106.52.168.174}"
MAC_PORT="${MAC_PORT:-23490}"
MAC_USER="${MAC_USER:-hulifeng}"
MAC_PROJECT_DIR="${MAC_PROJECT_DIR:-~/dev/diting-desktop}"

WIN_HOST="${WIN_HOST:-${WINDOWS_HOST:-106.52.168.174}}"
WIN_PORT="${WIN_PORT:-${WINDOWS_PORT:-23491}}"
WIN_USER="${WIN_USER:-${WINDOWS_USER:-keke}}"
WIN_PROJECT_DIR="${WIN_PROJECT_DIR:-${WINDOWS_PROJECT_DIR:-D:\\work\\test\\diting-desktop}}"
# ------------------------------------

case "$PLATFORM" in
  mac|win|all) ;;
  *) printf 'PLATFORM 仅支持 mac|win|all，当前 PLATFORM=%s\n' "$PLATFORM" >&2; exit 2 ;;
esac

case "$MODE" in
  local) MODE_UPLOAD=0 ;;
  publish) MODE_UPLOAD=1 ;;
  publish-feishu)
    printf 'MODE=publish-feishu 需要飞书/IPA 通知，本项目未接入；请用 MODE=publish（GitHub + 七牛 + OTA）\n' >&2
    exit 2
    ;;
  *) printf 'MODE 仅支持 local|publish，当前 MODE=%s\n' "$MODE" >&2; exit 2 ;;
esac

UPLOAD="${UPLOAD_OVERRIDE:-$MODE_UPLOAD}"
for flag in "$DRY_RUN" "$UPLOAD" "$SYNC_OTA" "$SKIP_SIGNING" "$WIN_ALLOW_UNSIGNED"; do
  case "$flag" in
    0|1) ;;
    *) printf '开关类参数只接受 0/1，当前收到：%s\n' "$flag" >&2; exit 2 ;;
  esac
done

EFFECTIVE_MODE="local"
if [ "$UPLOAD" = "1" ]; then
  EFFECTIVE_MODE="publish"
fi

if [ "$EFFECTIVE_MODE" = "publish" ] && [ "$SKIP_SIGNING" = "1" ]; then
  printf 'MODE=publish 不允许 SKIP_SIGNING=1（未签名包不可投放）\n' >&2
  exit 3
fi

if [ "$EFFECTIVE_MODE" = "publish" ] && [ "$WIN_ALLOW_UNSIGNED" = "1" ]; then
  printf 'MODE=publish 不允许 WIN_ALLOW_UNSIGNED=1（未签名的 Windows 安装包不可投放）\n' >&2
  exit 3
fi

# SimplySign 策略值会进入远程 cmd 的 set "K=V"，只允许固定枚举，杜绝引号注入
case "$WIN_SIMPLYSIGN_LOGIN" in
  off|auto|force) ;;
  *)
    printf 'WIN_SIMPLYSIGN_LOGIN 仅支持 off/auto/force，当前=%s\n' "$WIN_SIMPLYSIGN_LOGIN" >&2
    exit 2
    ;;
esac
case "$WIN_SIMPLYSIGN_LOGIN_TIMEOUT" in
  ''|*[!0-9]*)
    printf 'WIN_SIMPLYSIGN_LOGIN_TIMEOUT 必须是整数秒，当前=%s\n' "$WIN_SIMPLYSIGN_LOGIN_TIMEOUT" >&2
    exit 2
    ;;
esac

# 远程路径可能含空格（set "K=V" 能安全承载），但 cmd 元字符会破坏该赋值——提前拒绝
check_remote_path() {
  case "$2" in
    *'"'*|*'&'*|*'|'*|*'<'*|*'>'*|*'^'*|*'%'*)
      printf '%s 含 cmd 元字符（" & | < > ^ %%）：%s\n' "$1" "$2" >&2
      exit 2
      ;;
  esac
}
check_remote_path WIN_SIMPLYSIGN_PYTHON "$WIN_SIMPLYSIGN_PYTHON"
check_remote_path WIN_SIMPLYSIGN_LOGIN_TOOL "$WIN_SIMPLYSIGN_LOGIN_TOOL"

# REF：位置参数 > REF 环境变量 > TAG/BRANCH 别名；都没传时由本仓库实际 HEAD 推断
# 不用 git -C：Jenkins 主控（CentOS 7）的 git 1.8.3.1 不认该选项
REF="${REF_ARG:-${REF:-${TAG:-${tag:-${BRANCH:-${branch:-${GIT_BRANCH:-}}}}}}}"
if [ -z "$REF" ]; then
  REF="$(cd "$REPO_ROOT" && git symbolic-ref --quiet --short HEAD 2>/dev/null || true)"
  if [ -z "$REF" ]; then
    REF="$(cd "$REPO_ROOT" && git describe --tags --exact-match 2>/dev/null || true)"
  fi
fi
case "$REF" in
  main|origin/main|refs/heads/main|refs/remotes/origin/main) REF="main" ;;
  refs/tags/*) REF="${REF#refs/tags/}" ;;
esac
# REF 进入远程 shell，限制字符并验证 Git ref，防止参数被当作命令注入
if [[ ! "$REF" =~ ^[A-Za-z0-9][A-Za-z0-9._/-]*$ ]] ||
   ! git check-ref-format "refs/tags/$REF"; then
  printf '请选择 main 或有效的 tag，当前 REF=%s\n' "$REF" >&2
  exit 2
fi
if [ "$REF" != "main" ] &&
   ! (cd "$REPO_ROOT" && git rev-parse -q --verify "refs/tags/$REF") >/dev/null; then
  printf 'REF=%s 不是本仓库已知 tag（先 git fetch --tags 再试），仅支持 main 或已存在的 tag\n' "$REF" >&2
  exit 2
fi

# tag 发布必须形如 desktop/v<version>：OTA Worker 只认这个前缀，
# 用 v<version> 发出去的版本对客户端完全不可见
if [ "$REF" != "main" ] && [[ ! "$REF" =~ ^desktop/v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  printf 'REF=%s 不符合发布 tag 规范：必须为 desktop/vX.Y.Z\n' "$REF" >&2
  exit 3
fi

# 发布必须锚定到 release tag：从 main 直接发布会把任意提交挂到同一个版本号上
if [ "$EFFECTIVE_MODE" = "publish" ] && [ "$REF" = "main" ]; then
  printf 'MODE=publish 必须指定 release tag（REF=desktop/vX.Y.Z），不能从 main 直接发布\n' >&2
  exit 3
fi

echo "========== 构建参数 =========="
printf 'PLATFORM=%s MODE=%s(%s) REF=%s UPLOAD=%s SYNC_OTA=%s DRY_RUN=%s\n' \
  "$PLATFORM" "$MODE" "$EFFECTIVE_MODE" "$REF" "$UPLOAD" "$SYNC_OTA" "$DRY_RUN"
if [ "$PLATFORM" = "win" ] || [ "$PLATFORM" = "all" ]; then
  printf 'WIN_SIMPLYSIGN_LOGIN=%s TIMEOUT=%ss ALLOW_UNSIGNED=%s\n' \
    "$WIN_SIMPLYSIGN_LOGIN" "$WIN_SIMPLYSIGN_LOGIN_TIMEOUT" "$WIN_ALLOW_UNSIGNED"
fi
if [ "$PLATFORM_GIVEN" = "0" ]; then
  printf '提示：未指定 PLATFORM，按默认只构建 %s；要双平台请传 PLATFORM=all\n' "$PLATFORM"
fi

# 认证：不强制 BatchMode，密钥（agent）或交互密码均可。
# StrictHostKeyChecking=accept-new 需 OpenSSH >= 7.6；老主控不支持时降级为
# 「keyscan 预注入 + yes」：首次自动接受（TOFU），密钥变化仍拒绝。
SSH_STRICT="accept-new"
ssh -G -o StrictHostKeyChecking=accept-new nonexistent.invalid >/dev/null 2>&1 \
  || SSH_STRICT="yes"
SSH_OPTS=(-o StrictHostKeyChecking="$SSH_STRICT" -o ConnectTimeout=15)

ensure_known_host() {  # host port
  local kh="${HOME}/.ssh/known_hosts" entry
  mkdir -p "${HOME}/.ssh" && touch "$kh"
  ssh-keyscan -p "$2" "$1" 2>/dev/null | while IFS= read -r entry; do
    grep -qxF "$entry" "$kh" || printf '%s\n' "$entry" >> "$kh"
  done
}

# 远程检出：目录缺失先 clone（首跑自举）；脏树直接失败不覆盖打包机上的修改；
# fetch 后确保工作区处于目标 ref 最新，pnpm install --frozen-lockfile 保证依赖一致
remote_checkout_mac() {
  local proj="$1" git_fetch tgt_ref
  if [ "$REF" = "main" ]; then
    git_fetch="git fetch origin +refs/heads/main:refs/remotes/origin/main"
    tgt_ref="refs/remotes/origin/main"
  else
    git_fetch="git fetch --force origin refs/tags/$REF:refs/tags/$REF"
    tgt_ref="refs/tags/$REF"
  fi
  printf '([ -d %s/.git ] || git clone %s %s) && cd %s && git diff --exit-code && git diff --cached --exit-code && echo "[deps] git fetch" && %s && tgt=$(git rev-parse %s) && cur=$(git rev-parse HEAD) && { [ "$cur" = "$tgt" ] && echo "仓库已是最新：$tgt" || { git checkout --detach "$tgt" && echo "已更新至最新：$cur -> $tgt"; }; } && echo "[deps] HEAD $cur -> $tgt" && git rev-parse HEAD && echo "[deps] pnpm install start" && pnpm install --frozen-lockfile && echo "[deps] pnpm install done"' \
    "$proj" "$CLONE_URL" "$proj" "$proj" "$git_fetch" "$tgt_ref"
}

remote_checkout_win() {
  local proj="$1" py_bin="${WIN_SIMPLYSIGN_PYTHON:-python}"
  # 复杂检出逻辑在打包机的 scripts/checkout-win.py 里执行：argv 数组不做 shell 拼接、
  # 每步校验真实退出码、最后显式断言 HEAD == 目标 ref。
  printf 'cd /d "%s" && "%s" scripts\\checkout-win.py --ref %s --clone-url %s' \
    "$proj" "$py_bin" "$REF" "$CLONE_URL"
}

run_task() {
  local platform="$1" host="$2" port="$3" user="$4" proj="$5"
  local checkout_cmd package_cmd status="FAIL" rc=0 status_key
  status_key="$(printf '%s' "$platform" | tr '[:lower:]' '[:upper:]')"

  echo ""
  echo "========== ${platform} 1/2：${user}@${host}:${port} 检出 ${REF} =========="

  if [ "$platform" = "mac" ]; then
    checkout_cmd="$(remote_checkout_mac "$proj")"
    package_cmd="cd ${proj}"
    [ "$SKIP_SIGNING" = "1" ] && package_cmd="${package_cmd} && export SKIP_SIGNING=1"
    if [ "$SYNC_OTA" = "1" ] && [ "$PLATFORM" != "all" ]; then
      package_cmd="${package_cmd} && export SYNC_OTA=1"
    fi
    package_cmd="${package_cmd} && bash apps/desktop/scripts/package-mac.sh --mode ${EFFECTIVE_MODE} --ref ${REF}"
  else
    checkout_cmd="$(remote_checkout_win "$proj")"
    package_cmd="cd /d \"${proj}\" && set \"WIN_SIMPLYSIGN_LOGIN=${WIN_SIMPLYSIGN_LOGIN}\" && set \"WIN_SIMPLYSIGN_LOGIN_TIMEOUT=${WIN_SIMPLYSIGN_LOGIN_TIMEOUT}\""
    if [ -n "$WIN_SIMPLYSIGN_LOGIN_TOOL" ]; then
      package_cmd="${package_cmd} && set \"WIN_SIMPLYSIGN_LOGIN_TOOL=${WIN_SIMPLYSIGN_LOGIN_TOOL}\""
    fi
    if [ -n "$WIN_SIMPLYSIGN_PYTHON" ]; then
      package_cmd="${package_cmd} && set \"WIN_SIMPLYSIGN_PYTHON=${WIN_SIMPLYSIGN_PYTHON}\""
    fi
    if [ "$WIN_ALLOW_UNSIGNED" = "1" ]; then
      package_cmd="${package_cmd} && set \"WIN_ALLOW_UNSIGNED=1\""
    fi
    if [ "$SKIP_SIGNING" = "1" ]; then
      package_cmd="${package_cmd} && set \"SKIP_SIGNING=1\""
    fi
    if [ "$SYNC_OTA" = "1" ]; then
      package_cmd="${package_cmd} && set \"SYNC_OTA=1\""
    fi
    package_cmd="${package_cmd} && node apps\\desktop\\scripts\\package-win.mjs --mode ${EFFECTIVE_MODE} --ref ${REF}"
  fi

  if [ "$DRY_RUN" = "1" ]; then
    echo "[dry-run] ssh -p ${port} ${user}@${host} \"${checkout_cmd}\""
    echo "[dry-run] ssh -p ${port} ${user}@${host} \"${package_cmd}\""
    eval "STATUS_${status_key}=DRY"
    return 0
  fi

  [ "$SSH_STRICT" = "accept-new" ] || ensure_known_host "$host" "$port"

  echo "--- 远程检出（日志实时回传）---"
  if ssh "${SSH_OPTS[@]}" -p "$port" "$user@$host" "$checkout_cmd"; then
    echo "--- 检出完成：仓库已处于 ${REF} 最新 ---"
  else
    rc=$?
    echo "✗ ${platform} 仓库检出/最新性校验失败（SSH 退出码 ${rc}）" >&2
    if [ "$rc" = "255" ]; then
      echo "  原因：SSH 连接或认证失败（与仓库状态无关）。处置：" >&2
      echo "    1) 装公钥：ssh-copy-id -p ${port} ${user}@${host}" >&2
      echo "    2) Windows 管理员组账号：公钥须写入 C:\\ProgramData\\ssh\\administrators_authorized_keys 并收紧 ACL" >&2
      echo "    3) 交互密码模式：密码错 3 次即 Permission denied" >&2
    else
      echo "  原因：远程命令返回非 0（多为打包机工作区有未提交改动或依赖安装失败）" >&2
      if [ "$platform" = "win" ]; then
        echo "    · win 检出走 scripts/checkout-win.py；若报「找不到该脚本」，先在打包机手动 checkout 一次让它随仓库到位" >&2
      else
        echo "    · 若最后一条 [deps] 标记是 pnpm install start，则为依赖安装失败（网络/锁文件/磁盘），不是仓库脏" >&2
      fi
      echo "--- 打包机工作区快照（只读取证）---" >&2
      if [ "$platform" = "win" ]; then
        ssh "${SSH_OPTS[@]}" -p "$port" "$user@$host" "cd /d ${proj} && git status --short && git rev-parse --short HEAD" >&2 || true
      else
        ssh "${SSH_OPTS[@]}" -p "$port" "$user@$host" "cd ${proj} && git status --short && git rev-parse --short HEAD" >&2 || true
      fi
      echo "  处置：在打包机人工处置改动（脚本不覆盖机上的修改）；" >&2
      echo "       确认无热修时可用 git checkout -f --detach <ref> 丢弃已跟踪改动" >&2
    fi
    eval "STATUS_${status_key}=FAIL"
    return 1
  fi

  echo ""
  echo "========== ${platform} 2/2：打包 + 校验 + [发布]（打包机执行）=========="
  echo "--- 远程打包（日志实时回传）---"
  if ssh "${SSH_OPTS[@]}" -p "$port" "$user@$host" "$package_cmd"; then
    echo "--- 远程打包成功 ---"
    if [ "$EFFECTIVE_MODE" = "publish" ]; then
      status="PASS（打包 + 校验 + 发布完成）"
    else
      status="PASS（打包 + 校验完成）"
    fi
  else
    rc=$?
    echo "✗ ${platform} 远程打包失败（SSH 退出码 ${rc}）" >&2
    if [ "$platform" = "win" ]; then
      echo "  提示：win 失败先看是否 SimplySign 未登录/PIN 未预热或 finalize-win.mjs 断言失败。" >&2
      echo "        证书不可用时可 WIN_ALLOW_UNSIGNED=1 出未签名包（SmartScreen 会拦截）。" >&2
    else
      echo "  提示：codesign 相关失败已由 package-mac.sh 分类（试签探针先跑），看它上一行结论：" >&2
      echo "        - errSecInternalComponent = 钥匙串锁着或私钥 ACL 未放行" >&2
      echo "        - no identity found        = 该钥匙串里没有可用身份（只有证书、缺私钥）" >&2
      echo "        - timestamp 相关            = timestamp.apple.com:80 被代理/TUN 拦截" >&2
      echo "        修好后可直接重跑；只想先出未签名包用 SKIP_SIGNING=1" >&2
    fi
    eval "STATUS_${status_key}=FAIL"
    return 1
  fi

  eval "STATUS_${status_key}=\"\$status\""
}

STATUS_MAC="SKIP"; STATUS_WIN="SKIP"
STEP=0

if [ "$PLATFORM" = "mac" ] || [ "$PLATFORM" = "all" ]; then
  STEP=$((STEP + 1))
  echo "========== 任务 ${STEP}: macOS =========="
  run_task mac "$MAC_HOST" "$MAC_PORT" "$MAC_USER" "$MAC_PROJECT_DIR" || true
fi
if [ "$PLATFORM" = "win" ] || [ "$PLATFORM" = "all" ]; then
  STEP=$((STEP + 1))
  echo "========== 任务 ${STEP}: Windows =========="
  run_task win "$WIN_HOST" "$WIN_PORT" "$WIN_USER" "$WIN_PROJECT_DIR" || true
fi

if [ "$EFFECTIVE_MODE" = "local" ]; then
  echo ""
  echo "（未启用发布：MODE=publish REF=desktop/vX.Y.Z 重跑，由打包机完成 GitHub / 七牛 / OTA）"
fi

echo ""
echo "========== 汇总 =========="
printf '%-8s %-30s %s\n' "平台" "机器" "结果"
if [ "$PLATFORM" = "mac" ] || [ "$PLATFORM" = "all" ]; then
  printf '%-8s %-30s %s\n' "mac" "${MAC_USER}@${MAC_HOST}:${MAC_PORT}" "${STATUS_MAC}"
fi
if [ "$PLATFORM" = "win" ] || [ "$PLATFORM" = "all" ]; then
  printf '%-8s %-30s %s\n' "win" "${WIN_USER}@${WIN_HOST}:${WIN_PORT}" "${STATUS_WIN}"
fi

case "$PLATFORM" in
  mac) [ "${STATUS_MAC#FAIL}" != "${STATUS_MAC}" ] && exit 1 || exit 0 ;;
  win) [ "${STATUS_WIN#FAIL}" != "${STATUS_WIN}" ] && exit 1 || exit 0 ;;
  *) { [ "${STATUS_MAC#FAIL}" != "${STATUS_MAC}" ] || [ "${STATUS_WIN#FAIL}" != "${STATUS_WIN}" ]; } && exit 1 || exit 0 ;;
esac
