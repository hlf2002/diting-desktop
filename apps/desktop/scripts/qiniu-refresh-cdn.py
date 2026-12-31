#!/usr/bin/env python3
"""刷新七牛 CDN 缓存。

固定 key 覆盖上传（diting/diting-mac-arm64.dmg 等）后，七牛 CDN 边缘节点
可能仍缓存着旧对象（Cache-Control 一年），用户下载会拿到旧版本安装包。
每次发版上传完成后调用本脚本，让边缘立即回源。

用法：
  python3 scripts/qiniu-refresh-cdn.py <url> [<url> ...]

凭据读取顺序与 upload-qiniu.py 一致：
  1. 环境变量 QINIU_AK / QINIU_SK（或 QINIU_ACCESS_KEY / QINIU_SECRET_KEY）
  2. ~/.config/qiniu/credentials（两行 ak=xxx / sk=xxx）
  3. .release.config.json 的 qiniu 段（accessKey / secretKey）

只用标准库，不依赖 qiniu SDK。
"""

import argparse
import base64
import hashlib
import hmac
import json
import os
import sys
import urllib.error
import urllib.request

for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")
    except (AttributeError, ValueError):
        pass

CRED_PATH = os.path.expanduser("~/.config/qiniu/credentials")
REFRESH_HOST = "https://fusion.qiniuapi.com"
REFRESH_PATH = "/v2/tune/refresh"


def load_release_qiniu_config():
    script_dir = os.path.dirname(os.path.abspath(__file__))
    candidates = [
        os.path.join(script_dir, "..", ".release.config.json"),
        os.path.join(script_dir, "..", "..", "..", ".release.config.json"),
    ]
    for cfg_path in candidates:
        try:
            with open(cfg_path, encoding="utf-8") as f:
                q = (json.load(f) or {}).get("qiniu") or {}
            if isinstance(q, dict) and q:
                return q
        except (OSError, json.JSONDecodeError, ValueError):
            continue
    return {}


def load_credentials():
    ak = (os.environ.get("QINIU_AK") or os.environ.get("QINIU_ACCESS_KEY") or "").strip()
    sk = (os.environ.get("QINIU_SK") or os.environ.get("QINIU_SECRET_KEY") or "").strip()
    if ak and sk:
        return ak, sk
    try:
        with open(CRED_PATH, encoding="utf-8") as f:
            creds = {}
            for line in f:
                line = line.strip()
                if "=" in line:
                    k, v = line.split("=", 1)
                    creds[k.strip()] = v.strip()
        if creds.get("ak") and creds.get("sk"):
            return creds["ak"], creds["sk"]
    except OSError:
        pass
    q = load_release_qiniu_config()
    return (
        str(q.get("accessKey") or "").strip(),
        str(q.get("secretKey") or "").strip(),
    )


def qbox_authorization(ak, sk, path, body=b""):
    """管理凭证：签名串固定为 path\\n（七牛只在 form-urlencoded 时才把 body 计入签名）。"""
    signing = path + "\n"
    digest = hmac.new(sk.encode(), signing.encode("utf-8"), hashlib.sha1).digest()
    return "QBox " + f"{ak}:{base64.urlsafe_b64encode(digest).decode()}"


def refresh(urls):
    ak, sk = load_credentials()
    if not ak or not sk:
        sys.exit(
            "FATAL: 缺七牛 AK/SK（环境变量 QINIU_AK/QINIU_SK、"
            "~/.config/qiniu/credentials 或 .release.config.json）"
        )
    body = json.dumps({"urls": urls, "dirs": []}, separators=(",", ":")).encode("utf-8")
    req = urllib.request.Request(
        REFRESH_HOST + REFRESH_PATH, data=body, method="POST"
    )
    req.add_header("Content-Type", "application/json")
    req.add_header("Authorization", qbox_authorization(ak, sk, REFRESH_PATH, body))
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            payload = json.loads(resp.read().decode("utf-8", "replace"))
    except urllib.error.HTTPError as exc:
        sys.exit(f"FATAL: CDN 刷新失败 HTTP {exc.code}: {exc.read().decode('utf-8', 'replace')}")
    except Exception as exc:  # 网络异常
        sys.exit(f"FATAL: CDN 刷新失败 {exc!r}")

    if payload.get("code") != 200:
        sys.exit(f"FATAL: CDN 刷新被拒绝: {payload}")
    _print_summary(urls, payload)


def _print_summary(urls, payload):
    invalid = payload.get("invalidUrls") or []
    print(
        f"[qiniu] CDN refresh ok: {len(urls) - len(invalid)}/{len(urls)} urls "
        f"(surplus today: urls={payload.get('urlSurplusDay')} dirs={payload.get('dirSurplusDay')})"
    )
    for url in invalid:
        print(f"[qiniu] WARN invalid url (未在 CDN 域名下): {url}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("urls", nargs="+", help="要刷新的完整 URL（https://res.7373.com.cn/...）")
    args = ap.parse_args()
    refresh([u.strip() for u in args.urls if u.strip()])


if __name__ == "__main__":
    main()
