#!/usr/bin/env python3
"""X-Proxy — Stage 4: collect Telegram proxy candidates from public sources.

Collects MTProto / SOCKS5 / HTTP candidates, validates their format,
removes duplicates and writes:
  data/telegram/candidates.json       (unique candidates, status=unknown)
  data/telegram/collection_report.json (per-source / per-protocol counts)

Real protocol testing is Stage 5; nothing here is marked healthy.
If every source fails, existing data is left untouched and exit code is 1.
"""
import hashlib
import json
import re
import sys
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import parse_qs, quote, urlparse

ROOT = Path(__file__).resolve().parent.parent
SOURCES_FILE = ROOT / "collector" / "sources.json"
OUT_DIR = ROOT / "data" / "telegram"
TIMEOUT = 30
MAX_BYTES = 10 * 1024 * 1024

MTPROTO_RE = re.compile(r"(?:tg://proxy|https?://t\.me/proxy)\?[^\s\"'<>]+", re.I)
HOSTPORT_RE = re.compile(
    r"^(?:(?P<scheme>socks5|https?)://)?"
    r"(?:(?P<user>[^:@/\s]+):(?P<password>[^@/\s]+)@)?"
    r"(?P<server>[A-Za-z0-9.\-]+):(?P<port>\d{1,5})$",
    re.I,
)
SECRET_RE = re.compile(r"^[A-Za-z0-9+/=_\-]{16,512}$")
HOST_RE = re.compile(r"^[A-Za-z0-9]([A-Za-z0-9.\-]*[A-Za-z0-9])?$")


def now_iso():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def valid_server(server):
    return bool(server) and len(server) <= 253 and HOST_RE.match(server) and ".." not in server


def valid_port(port):
    return 1 <= port <= 65535


def make_hash(protocol, server, port, extra):
    raw = f"{protocol}|{server.lower()}|{port}|{extra}".encode()
    return hashlib.sha256(raw).hexdigest()


def parse_mtproto(line, source_name):
    m = MTPROTO_RE.search(line)
    if not m:
        return None
    qs = parse_qs(urlparse(m.group(0)).query)
    server = (qs.get("server") or [""])[0].strip()
    secret = (qs.get("secret") or [""])[0].strip()
    try:
        port = int((qs.get("port") or [""])[0])
    except ValueError:
        return None
    if not valid_server(server) or not valid_port(port) or not SECRET_RE.match(secret):
        return None
    link = (
        f"https://t.me/proxy?server={quote(server)}&port={port}"
        f"&secret={quote(secret)}"
    )
    return {
        "protocol": "mtproto",
        "link": link,
        "server": server,
        "port": port,
        "secret": secret,
        "source": source_name,
        "status": "unknown",
        "hash": make_hash("mtproto", server, port, secret),
    }


def parse_hostport(line, protocol, source_name):
    m = HOSTPORT_RE.match(line.strip())
    if not m:
        return None
    server = m.group("server")
    port = int(m.group("port"))
    if not valid_server(server) or not valid_port(port):
        return None
    user = m.group("user") or ""
    password = m.group("password") or ""
    auth = f"{quote(user)}:{quote(password)}@" if user else ""
    link = f"{protocol}://{auth}{server}:{port}"
    item = {
        "protocol": protocol,
        "link": link,
        "server": server,
        "port": port,
        "source": source_name,
        "status": "unknown",
        "hash": make_hash(protocol, server, port, f"{user}:{password}"),
    }
    if user:
        item["username"] = user
        item["password"] = password
    return item


SOCKS_LINK_RE = re.compile(r"(?:tg://socks|https?://t\.me/socks)\?[^\s\"'<>]+", re.I)


def parse_socks_link(line, source_name):
    m = SOCKS_LINK_RE.search(line)
    if not m:
        return None
    qs = parse_qs(urlparse(m.group(0)).query)
    server = (qs.get("server") or [""])[0].strip()
    user = (qs.get("user") or [""])[0].strip()
    password = (qs.get("pass") or [""])[0].strip()
    try:
        port = int((qs.get("port") or [""])[0])
    except ValueError:
        return None
    if not valid_server(server) or not valid_port(port):
        return None
    auth = f"{quote(user)}:{quote(password)}@" if user else ""
    item = {
        "protocol": "socks5",
        "link": f"socks5://{auth}{server}:{port}",
        "server": server,
        "port": port,
        "source": source_name,
        "status": "unknown",
        "hash": make_hash("socks5", server, port, f"{user}:{password}"),
    }
    if user:
        item["username"] = user
        item["password"] = password
    return item


def fetch(url):
    req = urllib.request.Request(url, headers={"User-Agent": "X-Proxy collector"})
    with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
        data = resp.read(MAX_BYTES + 1)
    if len(data) > MAX_BYTES:
        raise ValueError("source file too large")
    return data.decode("utf-8", errors="ignore")


def main():
    started = now_iso()
    sources = json.loads(SOURCES_FILE.read_text())["telegram"]
    candidates = {}
    report_sources = []
    total_collected = 0
    total_duplicates = 0
    total_invalid = 0
    ok_sources = 0

    for src in sources:
        entry = {"name": src["name"], "protocol": src["protocol"], "url": src["url"],
                 "status": "ok", "collected": 0, "duplicates": 0, "invalid": 0}
        try:
            text = fetch(src["url"])
        except Exception as exc:  # source failure must not kill the run
            entry["status"] = "error"
            entry["error"] = f"{type(exc).__name__}: {exc}"[:300]
            report_sources.append(entry)
            continue
        ok_sources += 1
        if src["protocol"] == "mtproto-ir":
            # فقط پروکسی‌هایی که از داخل ایران پاسخ داده‌اند (reachable_from: IR)
            try:
                rows = json.loads(text)
                rows = rows if isinstance(rows, list) else rows.get("proxies", [])
            except Exception:
                rows = []
            lines = [r.get("link", "") for r in rows
                     if "IR" in (r.get("reachable_from") or [])]
        elif src["protocol"] == "mtproto-channel":
            import html as _html
            found = re.findall(r"https://t\.me/proxy\?server=[^\"\s<]+",
                               _html.unescape(text))
            lines = [f.replace("&amp;", "&") for f in found]
        else:
            lines = text.splitlines()
        for line in lines:
            line = line.strip()
            if not line or line.startswith("#"):
                continue
            if src["protocol"] in ("mtproto", "mtproto-ir", "mtproto-channel"):
                item = parse_mtproto(line, src["name"])
            elif src["protocol"] == "mixed":
                item = parse_mtproto(line, src["name"]) or parse_socks_link(line, src["name"])
            elif src["protocol"] == "socks5":
                item = parse_socks_link(line, src["name"]) or parse_hostport(line, "socks5", src["name"])
            else:
                item = parse_hostport(line, src["protocol"], src["name"])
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
    (OUT_DIR / "candidates.json").write_text(
        json.dumps({"generated_at": started, "count": len(items), "items": items},
                   ensure_ascii=False, indent=1) + "\n")
    report = {
        "subsystem": "telegram",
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
