# X-Proxy

Free Telegram proxies and VPN configs, collected from public sources,
really tested per protocol, and distributed via Telegram bot
[@xconnectpro_bot](https://t.me/xconnectpro_bot).
Forced-join channel: [@xentrapro](https://t.me/xentrapro).

## Architecture (no VPS, all free)

- **GitHub Actions** (every 15 minutes): collect candidates, run real
  protocol tests, publish only healthy items.
  - Telegram proxies: MTProto real handshake (incl. FakeTLS), SOCKS5
    tunnel + MTProto exchange, HTTP CONNECT (+TLS = HTTPS).
  - VPN configs: VLESS / VMess / Trojan / Shadowsocks / Hysteria2 via
    sing-box with real HTTPS traffic through the tunnel.
  - Capped rotating quotas per run; previously healthy items are
    preserved if a run fails; publishing is atomic.
- **Telegram Serverless** (tgcloud): the bot pulls the published JSON
  every 15 minutes into its built-in SQLite database and serves users.
  Persian UI, forced channel join (fail-closed), daily quotas
  (10 proxies / 3 configs), connect button for MTProto/SOCKS5,
  report-broken with instant replacement, admin panel.

## Published data

- `data/telegram/{mtproto,socks5,http,https,telegram_all}.txt`,
  `data/telegram/telegram_stats.json`
- `data/vpn/{vless,vmess,trojan,shadowsocks,hysteria2,vpn_all}.txt`,
  `data/vpn/vpn_stats.json`
- `data/last_update.json`, `data/validation_report.json`

TXT files contain only healthy, usable links, fastest first.

## Layout

- `collector/` — collection, testing and publishing scripts (Python)
- `tgcloud/` — bot handlers, lib, tasks and DB schema (JavaScript)
- `.github/workflows/` — collect/test/publish and Serverless deploy

Secrets (Telegram Serverless CLI token) live only in GitHub Secrets.
