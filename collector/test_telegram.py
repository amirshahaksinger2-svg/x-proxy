#!/usr/bin/env python3
"""X-Proxy — Stage 5: real per-protocol testing of Telegram proxies.

- MTProto: real obfuscated/FakeTLS handshake + req_pq/resPQ with a Telegram
  DC through the proxy (mtproxy_checker). Port-open alone never counts.
- SOCKS5: handshake (+auth), CONNECT tunnel to a Telegram DC, then a real
  MTProto req_pq/resPQ exchange through the tunnel.
- HTTP: CONNECT tunnel to api.telegram.org:443; if TLS + an HTTP response
  also succeed it is classified HTTPS, otherwise HTTP.

Capped rotating quotas keep each run inside the 15-minute cycle.
Previously healthy items that were not retested this run are preserved.
Outputs:
  data/telegram/tested.json            (healthy items only)
  data/telegram/validation_report.json (success/failed/unknown per protocol)
  data/telegram/test_state.json        (rotation offsets)
"""
import json
import os
import socket
import ssl
import struct
import sys
import urllib.parse
import urllib.request
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data" / "telegram"
TIMEOUT = 6
CONCURRENCY = 80
QUOTAS = {"mtproto": 100000, "socks5": 800, "http": 800}
DC_IP = "149.154.167.50"  # Telegram DC2
DC_PORT = 443


def now_iso():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def req_pq_packet():
    nonce = os.urandom(16)
    body = struct.pack("<I", 0x60469778) + nonce  # req_pq
    msg_id = int(time.time() * 2**32) & ~3
    msg = struct.pack("<q", 0) + struct.pack("<q", msg_id) + struct.pack("<i", len(body)) + body
    # abridged transport: 0xef once, then length/4 (1 byte if < 127)
    return nonce, b"\xef" + bytes([len(msg) // 4]) + msg


def read_res_pq(sock, nonce):
    data = b""
    sock.settimeout(TIMEOUT)
    while len(data) < 200:
        chunk = sock.recv(4096)
        if not chunk:
            break
        data += chunk
        if nonce in data and struct.pack("<I", 0x05162463) in data:  # resPQ
            return True
    return nonce in data and struct.pack("<I", 0x05162463) in data


def test_mtproto(item):
    from mtproxy_checker import CheckOptions, check_proxy

    result = check_proxy(item["link"], CheckOptions(connect_timeout=TIMEOUT,
                                                     response_timeout=TIMEOUT))
    if result.ok:
        return "healthy", int(result.rtt_ms) if result.rtt_ms else None, None
    code = str(result.error_code) if result.error_code else ""
    if "TIMEOUT" in code:
        return "unknown", None, code
    return "failed", None, code or "check failed"


def test_socks5(item):
    start = time.time()
    with socket.create_connection((item["server"], item["port"]), timeout=TIMEOUT) as s:
        s.settimeout(TIMEOUT)
        user = item.get("username", "")
        methods = b"\x00\x02" if user else b"\x00"
        s.sendall(b"\x05" + bytes([len(methods)]) + methods)
        resp = s.recv(2)
        if len(resp) != 2 or resp[0] != 5:
            return "failed", None, "bad socks5 greeting"
        if resp[1] == 2:
            u = user.encode()
            p = item.get("password", "").encode()
            s.sendall(b"\x01" + bytes([len(u)]) + u + bytes([len(p)]) + p)
            auth = s.recv(2)
            if len(auth) != 2 or auth[1] != 0:
                return "failed", None, "socks5 auth rejected"
        elif resp[1] != 0:
            return "failed", None, "socks5 method rejected"
        ip = socket.inet_aton(DC_IP)
        s.sendall(b"\x05\x01\x00\x01" + ip + struct.pack(">H", DC_PORT))
        head = s.recv(4)
        if len(head) != 4 or head[1] != 0:
            return "failed", None, "socks5 connect rejected"
        atyp = head[3]
        if atyp == 1:
            s.recv(4 + 2)
        elif atyp == 3:
            ln = s.recv(1)[0]
            s.recv(ln + 2)
        elif atyp == 4:
            s.recv(16 + 2)
        nonce, packet = req_pq_packet()
        s.sendall(packet)
        if read_res_pq(s, nonce):
            return "healthy", int((time.time() - start) * 1000), None
        return "failed", None, "no resPQ through tunnel"


def test_http(item):
    start = time.time()
    with socket.create_connection((item["server"], item["port"]), timeout=TIMEOUT) as s:
        s.settimeout(TIMEOUT)
        req = ("CONNECT api.telegram.org:443 HTTP/1.1\r\n"
               "Host: api.telegram.org:443\r\nProxy-Connection: close\r\n\r\n")
        if item.get("username"):
            import base64
            cred = base64.b64encode(
                f"{item['username']}:{item.get('password','')}".encode()).decode()
            req = req.replace("\r\n\r\n", f"\r\nProxy-Authorization: Basic {cred}\r\n\r\n")
        s.sendall(req.encode())
        resp = b""
        while b"\r\n\r\n" not in resp and len(resp) < 8192:
            chunk = s.recv(4096)
            if not chunk:
                break
            resp += chunk
        status_line = resp.split(b"\r\n", 1)[0].decode(errors="ignore")
        if " 200" not in status_line:
            return "failed", None, f"CONNECT rejected: {status_line[:80]}", "http"
        latency = int((time.time() - start) * 1000)
        try:
            ctx = ssl.create_default_context()
            with ctx.wrap_socket(s, server_hostname="api.telegram.org") as tls:
                tls.settimeout(TIMEOUT)
                tls.sendall(b"GET / HTTP/1.1\r\nHost: api.telegram.org\r\n"
                            b"Connection: close\r\n\r\n")
                data = tls.recv(4096)
                if data.startswith(b"HTTP/"):
                    return "healthy", latency, None, "https"
        except Exception:
            pass
        return "healthy", latency, None, "http"


def run_one(item):
    proto = item["protocol"]
    try:
        if proto == "mtproto":
            status, latency, error = test_mtproto(item)
            return item, status, latency, error, proto
        if proto == "socks5":
            status, latency, error = test_socks5(item)
            return item, status, latency, error, proto
        status, latency, error, classified = test_http(item)
        return item, status, latency, error, classified
    except (socket.timeout, TimeoutError):
        return item, "unknown", None, "timeout", proto
    except Exception as exc:
        return item, "failed", None, f"{type(exc).__name__}: {exc}"[:200], proto


def load_json(path, default):
    try:
        return json.loads(path.read_text())
    except Exception:
        return default


IR_NODES = [f"ir{i}.node.check-host.net" for i in (1, 2, 3, 5, 6, 7, 8)]


def iran_probe(entry):
    """TCP probe from inside Iran via check-host.net IR nodes."""
    host = urllib.parse.quote(f"{entry['server']}:{entry['port']}")
    nodes = "&".join(f"node={n}" for n in IR_NODES)
    url = f"https://check-host.net/check-tcp?host={host}&{nodes}"
    req = urllib.request.Request(url, headers={"Accept": "application/json",
                                                "User-Agent": "X-Proxy collector"})
    with urllib.request.urlopen(req, timeout=10) as resp:
        data = json.loads(resp.read().decode())
    request_id = data.get("request_id")
    if not request_id:
        return False
    for _ in range(5):
        time.sleep(1.5)
        req = urllib.request.Request(
            f"https://check-host.net/check-result/{request_id}",
            headers={"Accept": "application/json", "User-Agent": "X-Proxy collector"})
        with urllib.request.urlopen(req, timeout=10) as resp:
            result = json.loads(resp.read().decode())
        done = [v for v in result.values() if v]
        if done:
            return any(isinstance(v, list) and v and isinstance(v[0], dict)
                       and "time" in v[0] for v in done)
    return False


def main():
    started = now_iso()
    candidates = load_json(DATA / "candidates.json", {"items": []})["items"]
    if not candidates:
        print("No candidates; keeping previous results.", file=sys.stderr)
        return 1
    state = load_json(DATA / "test_state.json", {"offsets": {}})
    offsets = state.get("offsets", {})

    selected = []
    for proto, quota in QUOTAS.items():
        pool = [c for c in candidates if c["protocol"] == proto]
        if len(pool) <= quota:
            selected.extend(pool)
            offsets[proto] = 0
        else:
            start = offsets.get(proto, 0) % len(pool)
            rotated = pool[start:] + pool[:start]
            selected.extend(rotated[:quota])
            offsets[proto] = (start + quota) % len(pool)

    results = []
    with ThreadPoolExecutor(max_workers=CONCURRENCY) as pool:
        for outcome in pool.map(run_one, selected):
            results.append(outcome)

    tested_at = now_iso()
    healthy = {}
    report = {}
    for item, status, latency, error, classified in results:
        bucket = report.setdefault(item["protocol"],
                                   {"tested": 0, "success": 0, "failed": 0,
                                    "unknown": 0, "latencies": []})
        bucket["tested"] += 1
        bucket[status if status != "healthy" else "success"] += 1
        if status == "healthy":
            if latency is not None:
                bucket["latencies"].append(latency)
            entry = dict(item)
            entry["protocol"] = classified
            entry["status"] = "healthy"
            entry["latency_ms"] = latency
            entry["tested_at"] = tested_at
            entry.pop("password", None)
            healthy[item["hash"]] = entry

    # Preserve previously healthy items not retested this run.
    previous = load_json(DATA / "tested.json", {"items": []})["items"]
    tested_hashes = {item["hash"] for item, *_ in results}
    preserved = 0
    cutoff = datetime.now(timezone.utc) - timedelta(hours=6)
    for entry in previous:
        # پروکسی قدیمی حفظ نمی‌شود؛ عمر پروکسی کوتاه است و تست کهنه یعنی مرده.
        try:
            tested = datetime.strptime(entry.get("tested_at", ""), "%Y-%m-%dT%H:%M:%SZ")
            tested = tested.replace(tzinfo=timezone.utc)
        except Exception:
            continue
        if tested < cutoff:
            continue
        if entry["hash"] not in tested_hashes and entry["hash"] not in healthy:
            healthy[entry["hash"]] = entry
            preserved += 1

    # تست واقعی از داخل ایران: پروب TCP از نودهای ایران check-host.net
    candidates = [e for e in healthy.values()
                  if e.get("protocol") in ("mtproto", "socks5")]
    candidates.sort(key=lambda x: x.get("latency_ms") or 10**9)
    # سقف پروب: پروب هزارتایی check-host را محدود می‌کند و نتیجه صفر می‌شود؛
    # سریع‌ترین‌ها کافی‌اند و محافظ، بقیه برچسب‌های قبلی را نگه می‌دارد.
    candidates = candidates[:400]
    iran_ok = 0
    def probe_one(entry):
        try:
            return entry if iran_probe(entry) else None
        except Exception:
            return None
    with ThreadPoolExecutor(max_workers=8) as pool:
        for entry in pool.map(probe_one, candidates):
            if entry:
                entry["source"] = "iran-verified"
                entry["iran_verified_at"] = tested_at
                iran_ok += 1
    # محافظ قوی: اگر پروب ایران در این نوبت صفر یا خیلی کمتر از نوبت قبل
    # جواب داد (مثلاً محدودیت check-host)، برچسب ایران‌تأییدشده قبلیِ
    # مواردی که هنوز سالم‌اند و تأییدشان کمتر از ۲۴ ساعت قدیمی است برگردد؛
    # وگرنه مخزن ایران‌تأییدشده یک‌باره خالی می‌شود.
    prev_iran = [e for e in previous
                 if e.get("source") == "iran-verified" and e["hash"] in healthy]
    if len(prev_iran) >= 20 and iran_ok < len(prev_iran) // 2:
        restored = 0
        cutoff = datetime.now(timezone.utc) - timedelta(hours=24)
        for entry in prev_iran:
            cur = healthy[entry["hash"]]
            if cur.get("source") == "iran-verified":
                continue
            try:
                verified = datetime.strptime(entry.get("iran_verified_at", ""),
                                             "%Y-%m-%dT%H:%M:%SZ")
                verified = verified.replace(tzinfo=timezone.utc)
            except Exception:
                continue
            if verified < cutoff:
                continue
            cur["source"] = "iran-verified"
            cur["iran_verified_at"] = entry["iran_verified_at"]
            restored += 1
        print(f"iran probe weak ({iran_ok} vs previous {len(prev_iran)}); "
              f"restored previous iran-verified tags: {restored}", file=sys.stderr)
        iran_ok += restored
    print(f"iran-verified: {iran_ok}/{len(candidates)}", file=sys.stderr)

    # کشور هر پروکسی (برای لیست کشورها در پنل مدیریت)
    try:
        hosts = sorted({e.get("server", "") for e in healthy.values()
                        if e.get("server") and not e.get("country")})
        geo = {}
        for i in range(0, len(hosts), 100):
            batch = hosts[i:i + 100]
            req = urllib.request.Request(
                "http://ip-api.com/batch?fields=query,country,countryCode",
                data=json.dumps(batch).encode(),
                headers={"Content-Type": "application/json",
                         "User-Agent": "X-Proxy collector"})
            with urllib.request.urlopen(req, timeout=15) as resp:
                for row in json.loads(resp.read().decode()):
                    if row.get("country"):
                        geo[row["query"]] = f"{row['country']} ({row.get('countryCode','')})"
            time.sleep(1)
        for e in healthy.values():
            if not e.get("country") and e.get("server") in geo:
                e["country"] = geo[e["server"]]
    except Exception as exc:
        print(f"geo failed: {exc}", file=sys.stderr)

    items = sorted(healthy.values(),
                   key=lambda x: (x["protocol"], x.get("latency_ms") or 10**9))
    by_protocol = {}
    for entry in items:
        by_protocol[entry["protocol"]] = by_protocol.get(entry["protocol"], 0) + 1

    for bucket in report.values():
        lat = bucket.pop("latencies")
        bucket["avg_latency_ms"] = int(sum(lat) / len(lat)) if lat else None

    (DATA / "tested.json").write_text(json.dumps(
        {"generated_at": tested_at, "count": len(items), "items": items},
        ensure_ascii=False, indent=1) + "\n")
    validation = {
        "subsystem": "telegram",
        "started_at": started,
        "finished_at": tested_at,
        "tested": len(results),
        "healthy_total": len(items),
        "preserved_previous_healthy": preserved,
        "by_protocol_healthy": by_protocol,
        "results": report,
    }
    (DATA / "validation_report.json").write_text(
        json.dumps(validation, ensure_ascii=False, indent=1) + "\n")
    (DATA / "test_state.json").write_text(
        json.dumps({"offsets": offsets}, indent=1) + "\n")
    print(json.dumps(validation, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
