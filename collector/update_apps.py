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


PARTS_DIR = ROOT / "data" / "apps"
PART_SIZE = 8 * 1024 * 1024
# پاسخ fetch در Telegram Serverless سقف ۳۰ مگابایت دارد؛ فایل بزرگ‌تر تکه‌تکه
# در مخزن گذاشته می‌شود تا ربات تکه‌ها را بگیرد و کنار هم بچیند.
SPLIT_ABOVE = 28 * 1024 * 1024


def ensure_parts(entry, old_entry):
    if entry["delivery"] != "file" or entry["size"] <= SPLIT_ABOVE:
        return entry
    old_parts = (old_entry or {}).get("parts") or []
    if (old_entry and old_entry.get("version") == entry["version"] and old_parts
            and all((PARTS_DIR / p["name"]).exists()
                    and (PARTS_DIR / p["name"]).stat().st_size == p["size"] for p in old_parts)):
        entry["parts"] = old_parts
        return entry
    print(f"{entry['name']}: downloading APK to split into parts")
    req = urllib.request.Request(entry["url"], headers={"User-Agent": "x-proxy-apps"})
    with urllib.request.urlopen(req, timeout=300) as res:
        data = res.read()
    if len(data) != entry["size"]:
        raise ValueError(f"downloaded {len(data)} != {entry['size']}")
    PARTS_DIR.mkdir(parents=True, exist_ok=True)
    for stale in PARTS_DIR.glob(f"{entry['id']}.part*"):
        stale.unlink()
    parts = []
    for i in range(0, len(data), PART_SIZE):
        chunk = data[i:i + PART_SIZE]
        name = f"{entry['id']}.part{i // PART_SIZE:02d}"
        (PARTS_DIR / name).write_bytes(chunk)
        parts.append({"name": name, "size": len(chunk)})
    entry["parts"] = parts
    print(f"{entry['name']}: split into {len(parts)} parts")
    return entry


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
            entry = {
                "id": app_id,
                "name": name,
                "version": rel.get("tag_name", ""),
                "file_name": asset["name"],
                "size": asset["size"],
                "url": asset["browser_download_url"],
                "delivery": delivery,
                "published_at": rel.get("published_at"),
            }
            apps.append(ensure_parts(entry, old.get(app_id)))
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
