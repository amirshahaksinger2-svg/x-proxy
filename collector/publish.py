#!/usr/bin/env python3
"""X-Proxy — Stage 8: publish independent txt/json repositories.

From the healthy lists (data/<subsystem>/tested.json) writes:
  data/telegram/{mtproto,socks5,http,https,telegram_all}.txt
  data/telegram/telegram_stats.json
  data/vpn/{vless,vmess,trojan,shadowsocks,hysteria2,vpn_all}.txt
  data/vpn/vpn_stats.json
  data/last_update.json
  data/validation_report.json   (combined)

Atomic: every file is written to a temp file and renamed over the old one.
If a healthy list is missing/empty, previous published files are kept.
TXT files contain only healthy, usable links, fastest first.
"""
import json
import os
import sys
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
SUBSYSTEMS = {
    "telegram": ["mtproto", "socks5", "http", "https"],
    "vpn": ["vless", "vmess", "trojan", "shadowsocks", "hysteria2"],
}


def now_iso():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def load_json(path, default):
    try:
        return json.loads(path.read_text())
    except Exception:
        return default


def atomic_write(path, text):
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(text)
    os.replace(tmp, path)


def publish_subsystem(name, protocols, updated_at):
    folder = DATA / name
    tested = load_json(folder / "tested.json", {"items": []})
    items = [i for i in tested.get("items", []) if i.get("status") == "healthy"]
    if not items:
        print(f"{name}: no healthy items; keeping previous published files.",
              file=sys.stderr)
        return None
    items.sort(key=lambda x: x.get("latency_ms") or 10**9)

    previous_links = set()
    all_file = folder / f"{name}_all.txt"
    if all_file.exists():
        previous_links = {ln.strip() for ln in all_file.read_text().splitlines() if ln.strip()}
    current_links = {i["link"] for i in items}

    by_protocol = {}
    for proto in protocols:
        proto_items = [i for i in items if i["protocol"] == proto]
        by_protocol[proto] = len(proto_items)
        atomic_write(folder / f"{proto}.txt",
                     "".join(i["link"] + "\n" for i in proto_items))
    atomic_write(all_file, "".join(i["link"] + "\n" for i in items))

    latencies = [i["latency_ms"] for i in items if i.get("latency_ms")]
    collection = load_json(folder / "collection_report.json", {})
    validation = load_json(folder / "validation_report.json", {})
    stats = {
        "subsystem": name,
        "updated_at": updated_at,
        "healthy_total": len(items),
        "by_protocol": by_protocol,
        "avg_latency_ms": int(sum(latencies) / len(latencies)) if latencies else None,
        "new_since_last_publish": len(current_links - previous_links),
        "removed_since_last_publish": len(previous_links - current_links),
        "last_collection": {
            "finished_at": collection.get("finished_at"),
            "unique_candidates": collection.get("unique_candidates"),
            "sources_ok": collection.get("sources_ok"),
        },
        "last_validation": {
            "finished_at": validation.get("finished_at"),
            "tested": validation.get("tested"),
            "results": validation.get("results"),
        },
        "items": [
            {
                "protocol": i["protocol"],
                "link": i["link"],
                "server": i.get("server"),
                "port": i.get("port"),
                "latency_ms": i.get("latency_ms"),
                "source": i.get("source"),
                "status": "healthy",
                "tested_at": i.get("tested_at"),
                "hash": i.get("hash"),
            }
            for i in items
        ],
    }
    atomic_write(folder / f"{name}_stats.json",
                 json.dumps(stats, ensure_ascii=False, indent=1) + "\n")
    return {k: stats[k] for k in
            ("healthy_total", "by_protocol", "avg_latency_ms",
             "new_since_last_publish", "removed_since_last_publish")}


def main():
    updated_at = now_iso()
    summary = {}
    for name, protocols in SUBSYSTEMS.items():
        result = publish_subsystem(name, protocols, updated_at)
        if result:
            summary[name] = result
    if not summary:
        print("Nothing published; previous files kept.", file=sys.stderr)
        return 1
    atomic_write(DATA / "last_update.json", json.dumps(
        {"updated_at": updated_at, "subsystems": summary},
        ensure_ascii=False, indent=1) + "\n")
    combined = {
        "updated_at": updated_at,
        "telegram": load_json(DATA / "telegram" / "validation_report.json", {}),
        "vpn": load_json(DATA / "vpn" / "validation_report.json", {}),
    }
    atomic_write(DATA / "validation_report.json",
                 json.dumps(combined, ensure_ascii=False, indent=1) + "\n")
    print(json.dumps(summary, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
