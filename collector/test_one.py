#!/usr/bin/env python3
"""تست واقعی یک مورد گزارش‌شده (پروکسی یا کانفیگ) برای گردش‌کار test-reported.

نتیجه در خروجی گردش‌کار نوشته می‌شود: result=healthy یا result=broken.
موردی که دو بار پشت سر هم پاسخ ندهد خراب حساب می‌شود.
"""
import base64
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))


def emit(result):
    print(f"RESULT={result}")
    out = os.environ.get("GITHUB_OUTPUT")
    if out:
        with open(out, "a", encoding="utf-8") as f:
            f.write(f"result={result}\n")


def test_telegram(protocol, link):
    from collect_telegram import parse_mtproto, parse_socks_link, parse_hostport
    from test_telegram import run_one

    if protocol == "mtproto":
        item = parse_mtproto(link, "report")
    elif protocol == "socks5":
        item = parse_socks_link(link, "report") or parse_hostport(link, "socks5", "report")
    else:
        item = parse_hostport(link, protocol, "report")
    if not item:
        return "broken"
    item["link"] = link
    for _ in range(2):
        _, status, _, _, _ = run_one(item)
        if status == "healthy":
            return "healthy"
    return "broken"


def test_vpn(protocol, link):
    from collect_vpn import parse_link
    from test_vpn import test_batch

    item = parse_link(link, "report")
    if not item:
        return "broken"
    for attempt in range(2):
        results = test_batch([item], 19090 + attempt * 10)
        latency = results.get(item["hash"])
        if isinstance(latency, int):
            return "healthy"
    return "broken"


def main():
    subsystem, protocol, link_b64 = sys.argv[1], sys.argv[2], sys.argv[3]
    link = base64.b64decode(link_b64).decode("utf-8", "ignore").strip()
    try:
        result = (test_telegram(protocol, link) if subsystem == "telegram"
                  else test_vpn(protocol, link))
    except Exception as exc:
        print(f"test error: {type(exc).__name__}: {exc}")
        result = "broken"
    emit(result)


if __name__ == "__main__":
    main()
