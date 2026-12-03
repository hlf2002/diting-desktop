# -*- coding: utf-8 -*-
r"""Windows 打包机：确保 SimplySign Desktop 已登录（win-sign.mjs 的签名前置步骤）。

为什么需要这一层：login_signing_tool.py 用 pywinauto 驱动 SimplySign Desktop 的
GUI，并通过 adb 从手机读取 6 位动态验证码。GUI 只存在于交互桌面会话，而 SSH / CI
子进程落在 session 0 —— 在那种会话里 Desktop(backend="uia") 看不到托盘图标，脚本
必然失败。所以：

    SSH / 非交互会话 -> schtasks 登记一次性任务，把脚本投递到已登录用户的
                        交互桌面会话执行，轮询结果文件取退出码
    交互会话         -> 直接在当前进程运行

用法：
    python apps/desktop/scripts/simplysign-login.py [--timeout 180] [--in-process] [--tool <path>]

login_signing_tool.py 不随本仓库分发（本仓库是公开的，该脚本含打包机专有的 GUI
驱动与设备配置），默认从 D:\work\sign\ 读取，可用 --tool 或环境变量改路径。

退出码：0 已登录（或本来就已登录）；1 登录失败或超时；2 参数错误。

环境变量：
    WIN_SIMPLYSIGN_LOGIN_TOOL / SIMPLYSIGN_LOGIN_TOOL   login_signing_tool.py 的路径（默认 D:\work\sign\）
    WIN_SIMPLYSIGN_PYTHON / SIMPLYSIGN_PYTHON           投递任务时使用的解释器（默认沿用当前 sys.executable）
"""

from __future__ import annotations

import argparse
import os
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

TOOL_ENV_PRIMARY = "WIN_SIMPLYSIGN_LOGIN_TOOL"
TOOL_ENV_FALLBACK = "SIMPLYSIGN_LOGIN_TOOL"
DEFAULT_LOGIN_TOOL = Path(r"D:\work\sign\login_signing_tool.py")
SIGN_LOG = DEFAULT_LOGIN_TOOL.parent / "sign.log"
TASK_NAME = "DitingSigningLogin"
TEMP_SUBDIR = "diting_signing"
DEFAULT_TIMEOUT = 180
RESULT_FILE_NAME = "sign_task_result.txt"
WRAPPER_FILE_NAME = "run_signing_login.cmd"

# Windows 控制台默认 GBK，脚本里的 ✓/✗ 会抛 UnicodeEncodeError；统一 UTF-8 后
# SSH 侧按 UTF-8 捕获日志时中文不乱码。
for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")
    except (AttributeError, ValueError):
        pass


def resolve_login_tool(cli_value: str = "") -> Path:
    """定位 login_signing_tool.py：--tool > WIN_SIMPLYSIGN_LOGIN_TOOL > SIMPLYSIGN_LOGIN_TOOL > D:\\work\\sign\\。"""
    raw = (
        cli_value
        or os.environ.get(TOOL_ENV_PRIMARY, "")
        or os.environ.get(TOOL_ENV_FALLBACK, "")
    ).strip()
    if raw:
        tool = Path(raw).expanduser()
        if not tool.is_absolute():
            tool = (Path.cwd() / tool).resolve()
    else:
        tool = DEFAULT_LOGIN_TOOL

    global SIGN_LOG
    SIGN_LOG = tool.parent / "sign.log"
    return tool


def is_non_interactive_session() -> bool:
    """当前进程没有交互桌面会话（例如通过 SSH 执行）时返回 True。"""
    if any(key in os.environ for key in ("SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY")):
        return True
    try:
        import ctypes

        kernel32 = ctypes.windll.kernel32
        session_id = ctypes.c_ulong()
        if kernel32.ProcessIdToSessionId(kernel32.GetCurrentProcessId(), ctypes.byref(session_id)):
            return session_id.value == 0
    except (OSError, AttributeError):
        pass
    return False


def sign_log_size() -> int:
    try:
        return SIGN_LOG.stat().st_size
    except OSError:
        return 0


def read_sign_log_since(offset: int) -> str:
    try:
        with SIGN_LOG.open("rb") as handle:
            handle.seek(offset)
            return handle.read().decode("utf-8", errors="replace")
    except OSError:
        return ""


def read_sign_log_tail(limit: int = 20) -> str:
    try:
        lines = SIGN_LOG.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return "    (sign.log 不存在)"
    tail = lines[-limit:] if len(lines) > limit else lines
    if not tail:
        return "    (sign.log 为空)"
    return "\n".join(f"    {line}" for line in tail)


def run_in_process(tool: Path) -> int:
    print(f"    in-process: python {tool}", flush=True)
    try:
        completed = subprocess.run([sys.executable, str(tool)], cwd=str(tool.parent))
    except OSError as error:
        print(f"✗ 启动 login_signing_tool.py 失败：{error}", file=sys.stderr)
        print("  依赖未装时执行：pip install pywinauto pillow", file=sys.stderr)
        return 1

    if completed.returncode != 0:
        print(f"✗ login_signing_tool.py 退出码 {completed.returncode}；最近日志：", file=sys.stderr)
        print(read_sign_log_tail(), file=sys.stderr)
        return 1
    return 0


def run_via_scheduled_task(tool: Path, timeout: int) -> int:
    schtasks = shutil.which("schtasks.exe") or shutil.which("schtasks")
    if not schtasks:
        print("✗ 未找到 schtasks.exe，无法把登录脚本投递到交互会话", file=sys.stderr)
        return 1

    temp_dir = Path(tempfile.gettempdir()) / TEMP_SUBDIR
    temp_dir.mkdir(parents=True, exist_ok=True)
    wrapper_file = temp_dir / WRAPPER_FILE_NAME
    result_file = temp_dir / RESULT_FILE_NAME

    python_exe = (
        os.environ.get("WIN_SIMPLYSIGN_PYTHON")
        or os.environ.get("SIMPLYSIGN_PYTHON")
        or sys.executable
    )

    wrapper_file.write_text(
        "\r\n".join(
            [
                "@echo off",
                "chcp 65001 >nul",
                f'cd /d "{tool.parent}"',
                f'"{python_exe}" "{tool}"',
                f'> "{result_file}" echo %errorlevel%',
            ]
        )
        + "\r\n",
        encoding="utf-8",
    )
    try:
        result_file.unlink()
    except OSError:
        pass

    def run_schtasks(*args: str) -> None:
        completed = subprocess.run([schtasks, *args], capture_output=True, text=True)
        if completed.returncode != 0:
            detail = f"{completed.stdout} {completed.stderr}".strip()
            raise RuntimeError(f"schtasks {' '.join(args)} 失败（{completed.returncode}）：{detail}")

    try:
        run_schtasks(
            "/create", "/tn", TASK_NAME,
            "/tr", f'"{wrapper_file}"',
            "/sc", "once", "/st", "00:00", "/f",
        )
    except RuntimeError as error:
        print(f"✗ {error}", file=sys.stderr)
        return 1

    log_offset = sign_log_size()
    print(f"    已登记计划任务 {TASK_NAME}，投递到交互桌面会话（超时 {timeout}s）", flush=True)

    try:
        run_schtasks("/run", "/tn", TASK_NAME)
    except RuntimeError as error:
        print(f"✗ {error}", file=sys.stderr)
        subprocess.run([schtasks, "/delete", "/tn", TASK_NAME, "/f"], capture_output=True)
        return 1

    header_printed = False

    def print_new_log() -> None:
        nonlocal log_offset, header_printed
        current_size = sign_log_size()
        if current_size < log_offset:
            log_offset = 0
        chunk = read_sign_log_since(log_offset)
        log_offset = sign_log_size()
        if not chunk:
            return
        if not header_printed:
            print("    sign.log（login_signing_tool.py 输出）:")
            header_printed = True
        for line in chunk.rstrip().splitlines():
            print(f"      {line}")

    deadline = time.time() + timeout
    while not result_file.exists() and time.time() < deadline:
        print_new_log()
        time.sleep(1)

    subprocess.run([schtasks, "/delete", "/tn", TASK_NAME, "/f"], capture_output=True)
    print_new_log()

    if not result_file.exists():
        print(
            f"✗ SimplySign 登录超时（{timeout}s）：任务未在交互会话完成。排查清单：\n"
            "  ① 桌面会话是否已登录（query user）：登录脚本只能在交互桌面里操作 GUI\n"
            "  ② adb devices 是否能看到目标手机且状态为 device\n"
            "  ③ SimplySign Desktop 是否在运行、托盘图标是否存在\n"
            f"  ④ {SIGN_LOG} 尾部：\n{read_sign_log_tail()}",
            file=sys.stderr,
        )
        return 1

    try:
        task_result = int(result_file.read_text(encoding="utf-8", errors="replace").strip() or "-1")
    except ValueError:
        task_result = -1
    try:
        result_file.unlink()
    except OSError:
        pass

    if task_result != 0:
        print(f"✗ SimplySign 登录失败：login_signing_tool.py 退出码 {task_result}；最近日志：", file=sys.stderr)
        print(read_sign_log_tail(), file=sys.stderr)
        return 1
    return 0


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="确保 Windows 打包机的 SimplySign Desktop 已登录")
    parser.add_argument(
        "--timeout", type=int, default=DEFAULT_TIMEOUT,
        help=f"投递到交互会话后的等待上限，秒（默认 {DEFAULT_TIMEOUT}）",
    )
    parser.add_argument(
        "--in-process", action="store_true",
        help="强制在当前会话直接运行（仅调试用；SSH 会话下会因看不到 GUI 而失败）",
    )
    parser.add_argument(
        "--tool", default="",
        help=f"login_signing_tool.py 的路径（默认 {DEFAULT_LOGIN_TOOL}；也可用 {TOOL_ENV_PRIMARY} 指定）",
    )
    args = parser.parse_args(argv)

    tool = resolve_login_tool(args.tool)
    if not tool.is_file():
        print(f"✗ 未找到登录脚本：{tool}", file=sys.stderr)
        print("  该脚本不随本仓库分发（含 GUI 驱动与打包机专有配置），需在打包机上单独放置：", file=sys.stderr)
        print(r"    mkdir D:\work\sign", file=sys.stderr)
        print(r"    copy <来源>\login_signing_tool.py D:\work\sign", file=sys.stderr)
        print(f"  或用 {TOOL_ENV_PRIMARY} / --tool 指定绝对路径。", file=sys.stderr)
        return 1
    if args.timeout < 30:
        print("✗ --timeout 至少 30 秒（手机唤醒 + 验证码读取需要时间）", file=sys.stderr)
        return 2

    if args.in_process or not is_non_interactive_session():
        print("    session: interactive → in-process", flush=True)
        return run_in_process(tool)

    print("    session: non-interactive (SSH/CI) → scheduled task", flush=True)
    return run_via_scheduled_task(tool, args.timeout)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        print("Aborted.", file=sys.stderr)
        sys.exit(130)
