#!/usr/bin/env python3
"""X-Proxy — Stage 7: real VPN tunnel testing with sing-box.

Each candidate is converted to a sing-box outbound; batches run in one
sing-box instance and every outbound must carry a real HTTPS request
(Clash API delay check to generate_204) to count as healthy.
Capped rotating quotas keep each run inside the 15-minute cycle.
Previously healthy items not retested this run are preserved.
Outputs data/vpn/tested.json, validation_report.json, test_state.json.
"""
import base64
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data" / "vpn"
SINGBOX = os.environ.get("SINGBOX_BIN", "sing-box")
QUOTAS = {"vless": 250, "vmess": 150, "trojan": 120, "shadowsocks": 150,
          "hysteria2": 200}
BATCH = 150
DELAY_TIMEOUT_MS = 6000
TEST_URL = "https://www.gstatic.com/generate_204"


def now_iso():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def b64(text):
    text = text.strip().replace("-", "+").replace("_", "/")
    return base64.b64decode(text + "=" * (-len(text) % 4))


def truthy(v):
    return str(v).lower() in ("1", "true", "yes")


def tls_block(params, default_sni=""):
    security = (params.get("security") or "").lower()
    if security not in ("tls", "reality"):
        return None
    tls = {
        "enabled": True,
        "server_name": params.get("sni") or params.get("peer") or default_sni,
        "insecure": truthy(params.get("allowInsecure") or params.get("insecure")),
    }
    if params.get("alpn"):
        tls["alpn"] = [a for a in params["alpn"].split(",") if a]
    fp = params.get("fp") or params.get("fingerprint")
    if fp:
        tls["utls"] = {"enabled": True, "fingerprint": fp}
    if security == "reality":
        tls["reality"] = {
            "enabled": True,
            "public_key": params.get("pbk") or "",
            "short_id": params.get("sid") or "",
        }
        tls["insecure"] = False
    return tls


def transport_block(params):
    net = (params.get("type") or params.get("net") or "tcp").lower()
    host = params.get("host") or ""
    path = params.get("path") or "/"
    if net == "ws":
        t = {"type": "ws", "path": path}
        if host:
            t["headers"] = {"Host": host}
        return t
    if net == "grpc":
        return {"type": "grpc",
                "service_name": params.get("serviceName") or path.strip("/")}
    if net in ("httpupgrade", "http-upgrade"):
        t = {"type": "httpupgrade", "path": path}
        if host:
            t["host"] = host
        return t
    if net in ("h2", "http"):
        t = {"type": "http", "path": path}
        if host:
            t["host"] = [host]
        return t
    return None


def to_outbound(item, tag):
    link = item["link"]
    proto = item["protocol"]
    if proto == "vmess":
        conf = json.loads(b64(link[len("vmess://"):].split("#")[0]).decode("utf-8", "ignore"))
        params = {
            "security": "tls" if str(conf.get("tls") or "").lower() == "tls" else "",
            "sni": conf.get("sni") or conf.get("host") or "",
            "type": conf.get("net") or "tcp",
            "host": conf.get("host") or "",
            "path": conf.get("path") or "/",
            "fp": conf.get("fp") or "",
            "alpn": conf.get("alpn") or "",
            "serviceName": conf.get("path") or "",
        }
        out = {
            "type": "vmess", "tag": tag,
            "server": str(conf["add"]), "server_port": int(conf["port"]),
            "uuid": conf["id"], "security": conf.get("scy") or "auto",
            "alter_id": int(conf.get("aid") or 0),
        }
    else:
        parsed = urllib.parse.urlparse(link)
        params = {k: v[0] for k, v in urllib.parse.parse_qs(parsed.query).items()}
        user = urllib.parse.unquote(parsed.username or "")
        password = urllib.parse.unquote(parsed.password or "")
        server, port = parsed.hostname, parsed.port
        if proto == "vless":
            out = {"type": "vless", "tag": tag, "server": server,
                   "server_port": port, "uuid": user}
            if params.get("flow"):
                out["flow"] = params["flow"]
        elif proto == "trojan":
            out = {"type": "trojan", "tag": tag, "server": server,
                   "server_port": port, "password": user}
            params.setdefault("security", "tls")
        elif proto == "hysteria2":
            out = {"type": "hysteria2", "tag": tag, "server": server,
                   "server_port": port, "password": user}
            params.setdefault("security", "tls")
            if params.get("obfs"):
                out["obfs"] = {"type": params["obfs"],
                               "password": params.get("obfs-password") or ""}
            if params.get("mport") or params.get("ports"):
                out["server_ports"] = [params.get("mport") or params.get("ports")]
        elif proto == "shadowsocks":
            method, passwd = user, password
            if not password:
                decoded = b64(user).decode("utf-8", "ignore")
                if ":" not in decoded:
                    raise ValueError("bad ss userinfo")
                method, passwd = decoded.split(":", 1)
            out = {"type": "shadowsocks", "tag": tag, "server": server,
                   "server_port": port, "method": method, "password": passwd}
            if params.get("plugin"):
                raise ValueError("ss plugin unsupported")
            return out
        else:
            raise ValueError(f"unsupported {proto}")
    tls = tls_block(params, default_sni=item["server"])
    if tls:
        out["tls"] = tls
    transport = transport_block(params)
    if transport and proto != "hysteria2":
        out["transport"] = transport
    return out


def singbox_config(outbounds, api_port):
    return {
        "log": {"level": "error"},
        "dns": {"servers": [{"type": "udp", "tag": "dns", "server": "8.8.8.8"}]},
        "inbounds": [{"type": "mixed", "tag": "in", "listen": "127.0.0.1",
                      "listen_port": api_port + 1}],
        "outbounds": outbounds + [{"type": "direct", "tag": "direct"}],
        "route": {"final": "direct"},
        "experimental": {"clash_api": {"external_controller": f"127.0.0.1:{api_port}"}},
    }


def check_config(cfg):
    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f:
        json.dump(cfg, f)
        path = f.name
    try:
        r = subprocess.run([SINGBOX, "check", "-c", path],
                           capture_output=True, text=True, timeout=30)
        return r.returncode == 0, (r.stderr or r.stdout)[-300:]
    finally:
        os.unlink(path)


def delay(api_port, tag):
    url = (f"http://127.0.0.1:{api_port}/proxies/{tag}/delay"
           f"?timeout={DELAY_TIMEOUT_MS}&url={urllib.parse.quote(TEST_URL)}")
    try:
        with urllib.request.urlopen(url, timeout=DELAY_TIMEOUT_MS / 1000 + 5) as resp:
            data = json.load(resp)
        return int(data["delay"])
    except Exception:
        return None


def test_batch(items, api_port):
    """Return {hash: latency_ms or None}; invalid configs get 'invalid'."""
    results = {}
    outbounds = []
    valid = []
    for i, item in enumerate(items):
        try:
            outbounds.append(to_outbound(item, f"out-{i}"))
            valid.append((i, item))
        except Exception:
            results[item["hash"]] = "invalid"
    if not valid:
        return results
    cfg = singbox_config(outbounds, api_port)
    ok, _err = check_config(cfg)
    if not ok:
        if len(valid) == 1:
            results[valid[0][1]["hash"]] = "invalid"
            return results
        mid = len(valid) // 2
        results.update(test_batch([it for _, it in valid[:mid]], api_port))
        results.update(test_batch([it for _, it in valid[mid:]], api_port + 10))
        return results
    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f:
        json.dump(cfg, f)
        path = f.name
    proc = subprocess.Popen([SINGBOX, "run", "-c", path],
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        deadline = time.time() + 15
        while time.time() < deadline:
            try:
                urllib.request.urlopen(f"http://127.0.0.1:{api_port}/version", timeout=2)
                break
            except Exception:
                if proc.poll() is not None:
                    break
                time.sleep(0.3)
        with ThreadPoolExecutor(max_workers=50) as pool:
            latencies = list(pool.map(lambda pair: delay(api_port, f"out-{pair[0]}"), valid))
        for (_, item), latency in zip(valid, latencies):
            results[item["hash"]] = latency
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except Exception:
            proc.kill()
        os.unlink(path)
    return results


def load_json(path, default):
    try:
        return json.loads(path.read_text())
    except Exception:
        return default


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
            selected.extend((pool[start:] + pool[:start])[:quota])
            offsets[proto] = (start + quota) % len(pool)

    outcomes = {}
    for i in range(0, len(selected), BATCH):
        outcomes.update(test_batch(selected[i:i + BATCH], 19090 + (i // BATCH) * 20))

    tested_at = now_iso()
    healthy = {}
    report = {}
    for item in selected:
        bucket = report.setdefault(item["protocol"],
                                   {"tested": 0, "success": 0, "failed": 0,
                                    "unknown": 0, "latencies": []})
        bucket["tested"] += 1
        latency = outcomes.get(item["hash"])
        if isinstance(latency, int):
            bucket["success"] += 1
            bucket["latencies"].append(latency)
            entry = dict(item)
            entry["status"] = "healthy"
            entry["latency_ms"] = latency
            entry["tested_at"] = tested_at
            healthy[item["hash"]] = entry
        elif latency == "invalid":
            bucket["failed"] += 1
        else:
            bucket["unknown"] += 1

    previous = load_json(DATA / "tested.json", {"items": []})["items"]
    tested_hashes = {item["hash"] for item in selected}
    preserved = 0
    for entry in previous:
        # کانفیگ‌های insecure و VLESS بدون رمزنگاری قدیمی هم حفظ نمی‌شوند.
        link = entry.get("link", "")
        if re.search(r"[?&](insecure|allowInsecure|allow_insecure)=(1|true)",
                     link, re.I):
            continue
        if link.lower().startswith("vless://") and not re.search(
                r"[?&]security=(tls|reality)", link, re.I):
            continue
        if entry["hash"] not in tested_hashes and entry["hash"] not in healthy:
            healthy[entry["hash"]] = entry
            preserved += 1

    # پروب از داخل ایران برای سریع‌ترین کانفیگ‌ها
    IR_NODES = ["ir1.node.check-host.net", "ir2.node.check-host.net",
                "ir3.node.check-host.net", "ir5.node.check-host.net",
                "ir6.node.check-host.net", "ir7.node.check-host.net",
                "ir8.node.check-host.net"]
    def iran_probe(entry):
        host = urllib.parse.quote(f"{entry['server']}:{entry['port']}")
        nodes = "&".join(f"node={n}" for n in IR_NODES)
        req = urllib.request.Request(
            f"https://check-host.net/check-tcp?host={host}&{nodes}",
            headers={"Accept": "application/json",
                     "User-Agent": "X-Proxy collector"})
        with urllib.request.urlopen(req, timeout=10) as resp:
            request_id = json.loads(resp.read().decode()).get("request_id")
        if not request_id:
            return False
        for _ in range(5):
            time.sleep(1.5)
            req = urllib.request.Request(
                f"https://check-host.net/check-result/{request_id}",
                headers={"Accept": "application/json",
                         "User-Agent": "X-Proxy collector"})
            with urllib.request.urlopen(req, timeout=10) as resp:
                result = json.loads(resp.read().decode())
            done = [v for v in result.values() if v]
            if done:
                return any(isinstance(v, list) and v
                           and isinstance(v[0], dict) and "time" in v[0]
                           for v in done)
        return False
    probe_pool = sorted(
        [e for e in healthy.values()
         if e.get("server") and e.get("port")
         and (e.get("latency_ms") or 10**9) <= 500
         and e.get("protocol") != "hysteria2"],
        key=lambda x: x.get("latency_ms") or 10**9)[:400]  # سقف پروب، مثل پروکسی‌ها
    def probe_one(entry):
        try:
            return entry if iran_probe(entry) else None
        except Exception:
            return None
    iran_ok = 0
    with ThreadPoolExecutor(max_workers=8) as pool:
        for entry in pool.map(probe_one, probe_pool):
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
        print(f"vpn iran probe weak ({iran_ok} vs previous {len(prev_iran)}); "
              f"restored previous iran-verified tags: {restored}", file=sys.stderr)
        iran_ok += restored
    print(f"vpn iran-verified: {iran_ok}/{len(probe_pool)}", file=sys.stderr)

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
        "subsystem": "vpn", "started_at": started, "finished_at": tested_at,
        "tested": len(selected), "healthy_total": len(items),
        "preserved_previous_healthy": preserved,
        "by_protocol_healthy": by_protocol, "results": report,
    }
    (DATA / "validation_report.json").write_text(
        json.dumps(validation, ensure_ascii=False, indent=1) + "\n")
    (DATA / "test_state.json").write_text(json.dumps({"offsets": offsets}, indent=1) + "\n")
    print(json.dumps(validation, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
