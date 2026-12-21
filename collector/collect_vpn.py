#!/usr/bin/env python3
"""X-Proxy — Stage 6: collect VPN config candidates from public sources.

Protocols: VLESS, VMess, Trojan, Shadowsocks, Hysteria2.
Validates link format, extracts server/port, removes duplicates.
Real tunnel testing is Stage 7; nothing here is marked healthy.
Outputs data/vpn/candidates.json + data/vpn/collection_report.json.
If every source fails, existing data is left untouched and exit code is 1.
"""
import base64
import hashlib
import json
import re
import sys
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import unquote, urlparse

ROOT = Path(__file__).resolve().parent.parent
SOURCES_FILE = ROOT / "collector" / "sources.json"
OUT_DIR = ROOT / "data" / "vpn"
TIMEOUT = 30
MAX_BYTES = 20 * 1024 * 1024
LINK_RE = re.compile(r"(vless|vmess|trojan|ss|hysteria2|hy2)://[^\s\"'<>]+", re.I)
SCHEME_MAP = {"ss": "shadowsocks", "hy2": "hysteria2"}
# کانفیگ‌های TLS ناامن در v2rayNG جدید وصل نمی‌شوند؛ از ابتدا کنار گذاشته می‌شوند.
INSECURE_RE = re.compile(r"[?&](insecure|allowInsecure|allow_insecure)=(1|true)", re.I)


def is_unusable(link):
    """کانفیگ‌هایی که v2rayNG جدید رد می‌کند: TLS ناامن یا VLESS بدون رمزنگاری."""
    if INSECURE_RE.search(link):
        return True
    if link.lower().startswith("vless://") and not re.search(
            r"[?&]security=(tls|reality)", link, re.I):
        return True
    return False


def now_iso():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def b64decode_padded(text):
    text = text.strip().replace("-", "+").replace("_", "/")
    text += "=" * (-len(text) % 4)
    return base64.b64decode(text)


def parse_link(link, source_name):
    m = LINK_RE.match(link)
    if not m:
        return None
    scheme = m.group(1).lower()
    protocol = SCHEME_MAP.get(scheme, scheme)
    clean = link.split("#", 1)[0].strip()
    server = None
    port = None
    try:
        if scheme == "vmess":
            payload = clean[len("vmess://"):]
            conf = json.loads(b64decode_padded(payload).decode("utf-8", "ignore"))
            server = str(conf.get("add") or "")
            port = int(conf.get("port") or 0)
            if not conf.get("id"):
                return None
        else:
            parsed = urlparse(clean)
            server = parsed.hostname or ""
            port = parsed.port or 0
            if scheme in ("vless", "trojan", "hysteria2", "hy2") and not parsed.username:
                return None
            if scheme == "ss" and not parsed.username:
                return None
    except Exception:
        return None
    if not server or not (1 <= port <= 65535) or len(server) > 253:
        return None
    if not re.match(r"^[A-Za-z0-9.\-]+$", server):
        return None
    digest = hashlib.sha256(clean.encode()).hexdigest()
    return {
        "protocol": protocol,
        "link": link.strip(),
        "server": server,
        "port": port,
        "source": source_name,
        "status": "unknown",
        "hash": digest,
    }


def maybe_decode_subscription(text):
    """Some sources are base64 subscriptions; decode if no links are visible."""
    if LINK_RE.search(text):
        return text
    compact = re.sub(r"\s+", "", text)
    try:
        decoded = b64decode_padded(compact).decode("utf-8", "ignore")
        if LINK_RE.search(decoded):
            return decoded
    except Exception:
        pass
    return text


def fetch(url):
    req = urllib.request.Request(url, headers={"User-Agent": "X-Proxy collector"})
    with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
        data = resp.read(MAX_BYTES + 1)
    if len(data) > MAX_BYTES:
        raise ValueError("source file too large")
    return data.decode("utf-8", errors="ignore")


def main():
    started = now_iso()
    sources = json.loads(SOURCES_FILE.read_text())["vpn"]
    candidates = {}
    report_sources = []
    total_collected = total_duplicates = total_invalid = ok_sources = 0

    for src in sources:
        entry = {"name": src["name"], "protocol": src["protocol"], "url": src["url"],
                 "status": "ok", "collected": 0, "duplicates": 0, "invalid": 0}
        try:
            text = maybe_decode_subscription(fetch(src["url"]))
        except Exception as exc:
            entry["status"] = "error"
            entry["error"] = f"{type(exc).__name__}: {exc}"[:300]
            report_sources.append(entry)
            continue
        ok_sources += 1
        for line in text.splitlines():
            line = line.strip()
            if not line or line.startswith("#"):
                continue
            for match in LINK_RE.finditer(line):
                if is_unusable(match.group(0)):
                    entry["invalid"] += 1
                    total_invalid += 1
                    continue
                item = parse_link(unquote(match.group(0)) if False else match.group(0),
                                  src["name"])
                if item is None:
                    entry["invalid"] += 1
                    total_invalid += 1
                    continue
                entry["collected"] += 1
                total_collected += 1
                if item["hash"] in candidates:
                    entry["duplicates"] += 1
                    total_duplicates += 1
                    continue
                item["collected_at"] = started
                candidates[item["hash"]] = item
        report_sources.append(entry)

    if ok_sources == 0:
        print("All sources failed; keeping previous data untouched.", file=sys.stderr)
        return 1

    items = sorted(candidates.values(), key=lambda x: (x["protocol"], x["server"], x["port"]))
    by_protocol = {}
    for item in items:
        by_protocol[item["protocol"]] = by_protocol.get(item["protocol"], 0) + 1

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    (OUT_DIR / "candidates.json").write_text(json.dumps(
        {"generated_at": started, "count": len(items), "items": items},
        ensure_ascii=False, indent=1) + "\n")
    report = {
        "subsystem": "vpn",
        "started_at": started,
        "finished_at": now_iso(),
        "sources_checked": len(sources),
        "sources_ok": ok_sources,
        "collected": total_collected,
        "duplicates": total_duplicates,
        "invalid": total_invalid,
        "unique_candidates": len(items),
        "by_protocol": by_protocol,
        "sources": report_sources,
    }
    (OUT_DIR / "collection_report.json").write_text(
        json.dumps(report, ensure_ascii=False, indent=1) + "\n")
    print(json.dumps({k: report[k] for k in
                      ("sources_ok", "collected", "duplicates", "invalid",
                       "unique_candidates", "by_protocol")}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
