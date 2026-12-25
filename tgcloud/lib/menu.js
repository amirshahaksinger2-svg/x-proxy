// منوهای فارسی ربات X-Proxy
export const PROTOCOL_LABELS = {
  mtproto: 'MTProto', socks5: 'SOCKS5', http: 'HTTP', https: 'HTTPS',
  vless: 'VLESS', vmess: 'VMess', trojan: 'Trojan',
  shadowsocks: 'Shadowsocks', hysteria2: 'Hysteria2',
};

export function mainMenu(isAdminUser = false) {
  const rows = [
      [
        { text: '🇮🇷 پروکسی ایران', callback_data: 'get:telegram:all:random', style: 'success' },
        { text: '🇮🇷 کانفیگ ایران', callback_data: 'get:vpn:all:random', style: 'success' },
      ],
      [
        { text: '📡 پروکسی تلگرام', callback_data: 'menu:telegram', style: 'primary' },
        { text: '🌐 کانفیگ VPN', callback_data: 'menu:vpn', style: 'primary' },
      ],
      [
        { text: '⭐ پروکسی‌های من', callback_data: 'menu:favorites', style: 'primary' },
        { text: '📥 دانلود برنامه‌ها', callback_data: 'menu:apps', style: 'success' },
      ],
      [
        { text: '🔄 بروزرسانی منابع', callback_data: 'menu:refresh', style: 'success' },
        { text: '🎁 دعوت دوستان', callback_data: 'menu:referral', style: 'success' },
      ],
      [
        { text: '📊 وضعیت زنده', callback_data: 'menu:status' },
        { text: '📖 راهنما', callback_data: 'menu:help' },
      ],
    ];
  if (isAdminUser) rows.push([{ text: '🛠 پنل مدیریت', callback_data: 'admin:panel', style: 'danger' }]);
  return { inline_keyboard: rows };
}

export function subsystemMenu(subsystem) {
  const protocols = subsystem === 'telegram'
    ? ['mtproto', 'socks5', 'http', 'https']
    : ['vless', 'vmess', 'trojan', 'shadowsocks'];
  const rows = [];
  for (let i = 0; i < protocols.length; i += 2) {
    rows.push(protocols.slice(i, i + 2).map((p, j) => ({
      text: PROTOCOL_LABELS[p],
      callback_data: `get:${subsystem}:${p}:random`,
      style: (i + j) % 2 === 0 ? 'primary' : 'success',
    })));
  }
  rows.push([
    { text: '🎲 تصادفی', callback_data: `get:${subsystem}:all:random`, style: 'primary' },
    { text: '⚡ سریع‌ترین', callback_data: `get:${subsystem}:all:fastest`, style: 'success' },
  ]);
  rows.push([{ text: '🔙 بازگشت', callback_data: 'menu:main' }]);
  return { inline_keyboard: rows };
}

export function connectUrl(item) {
  if (!item?.link) return null;
  if (item.protocol === 'mtproto') {
    // بدون URL constructor (در سندباکس Serverless ممکن است نباشد)
    const server = /[?&]server=([^&]+)/.exec(item.link)?.[1];
    const port = /[?&]port=([^&]+)/.exec(item.link)?.[1];
    const secret = /[?&]secret=([^&]+)/.exec(item.link)?.[1];
    if (server && port && secret) {
      return `https://t.me/proxy?server=${server}&port=${port}&secret=${secret}`;
    }
    return null;
  }
  if (item.protocol === 'socks5') {
    const m = /^socks5:\/\/(?:([^:@]+)(?::([^@]+))?@)?([^:\/]+):(\d+)/.exec(item.link);
    if (!m) return null;
    let url = `https://t.me/socks?server=${m[3]}&port=${m[4]}`;
    if (m[1]) url += `&user=${m[1]}`;
    if (m[2]) url += `&pass=${m[2]}`;
    return url;
  }
  return null; // HTTP/HTTPS و کانفیگ VPN دکمه اتصال مستقیم تلگرام ندارند
}

export function itemMenu(subsystem, protocol, mode, item) {
  const rows = [];
  const url = connectUrl(item);
  if (url) rows.push([{ text: '🔌 اتصال', url, style: 'success' }]);
  rows.push([
    { text: '⭐ ذخیره در پروکسی‌های من', callback_data: `fav:${subsystem}:${item?.id ?? 0}`, style: 'success' },
  ]);
  rows.push([
    { text: '🔄 یکی دیگر', callback_data: `again:${subsystem}:${protocol}:${mode}`, style: 'primary' },
    { text: '🚨 گزارش خرابی', callback_data: `report:${subsystem}:${item?.id ?? 0}`, style: 'danger' },
  ]);
  rows.push([
    { text: '🔙 بازگشت', callback_data: `menu:${subsystem}` },
    { text: '🏠 منوی اصلی', callback_data: 'menu:main' },
  ]);
  return { inline_keyboard: rows };
}

export function backMenu() {
  return { inline_keyboard: [[{ text: '🏠 منوی اصلی', callback_data: 'menu:main' }]] };
}
