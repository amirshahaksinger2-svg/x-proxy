#!/usr/bin/env python3
"""آخرین نسخه برنامه‌های اتصال کانفیگ را از GitHub می‌گیرد و data/apps.json را می‌نویسد.

اگر گرفتن یک برنامه خطا بدهد، اطلاعات قبلی همان برنامه حفظ می‌شود تا ربات
بدون داده نماند. فایل فقط وقتی تغییر می‌کند که نسخه یا لینک عوض شده باشد.
"""
import json
import os
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "data" / "apps.json"

# id, نام نمایشی, مخزن, الگوی نام فایل اندروید (arm64), نوع تحویل در ربات
APPS = [
    ("v2rayng", "v2rayNG", "2dust/v2rayNG", "_arm64-v8a.apk", "file"),
    ("nekobox", "NekoBox", "MatsuriDayo/NekoBoxForAndroid", "-arm64-v8a.apk", "file"),
    ("hiddify", "Hiddify", "hiddify/hiddify-app", "Hiddify-Android-arm64.apk", "link"),
]


def fetch_latest(repo):
    req = urllib.request.Request(
        f"https://api.github.com/repos/{repo}/releases/latest",
        headers={"Accept": "application/vnd.github+json", "User-Agent": "x-proxy-apps"},
    )
    token = os.environ.get("GITHUB_TOKEN")
    if token:
        req.add_header("Authorization", f"Bearer {token}")
    with urllib.request.urlopen(req, timeout=30) as res:
        return json.load(res)


def main():
    old = {}
    if OUT.exists():
        try:
            old = {a["id"]: a for a in json.loads(OUT.read_text(encoding="utf-8")).get("apps", [])}
        except Exception:
            old = {}

    apps = []
    for app_id, name, repo, suffix, delivery in APPS:
        try:
            rel = fetch_latest(repo)
            assets = [a for a in rel.get("assets", [])
                      if a["name"].endswith(suffix) and "fdroid" not in a["name"]]
            if not assets:
                raise ValueError(f"no asset ending {suffix}")
            asset = assets[0]
            apps.append({
                "id": app_id,
                "name": name,
                "version": rel.get("tag_name", ""),
                "file_name": asset["name"],
                "size": asset["size"],
                "url": asset["browser_download_url"],
                "delivery": delivery,
                "published_at": rel.get("published_at"),
            })
            print(f"{name}: {rel.get('tag_name')} {asset['name']} {asset['size']} bytes")
        except Exception as exc:  # داده قبلی حفظ می‌شود
            print(f"{name}: FAILED ({exc}); keeping previous data")
            if app_id in old:
                apps.append(old[app_id])

    if not apps:
        raise SystemExit("no app data at all; not writing apps.json")

    new = {"apps": apps}
    if OUT.exists():
        try:
            prev = json.loads(OUT.read_text(encoding="utf-8"))
            if prev.get("apps") == apps:
                print("apps.json unchanged")
                return
        except Exception:
            pass
    new["updated_at"] = datetime.now(timezone.utc).isoformat()
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(new, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"wrote {OUT}")


if __name__ == "__main__":
    main()
