// دانلود برنامه‌های اتصال کانفیگ: آخرین نسخه از data/apps.json مخزن خوانده می‌شود
// (گردش‌کار update-apps آن را از GitHub تازه می‌کند).
// v2rayNG و NekoBox به‌صورت فایل APK ارسال می‌شوند؛ Hiddify بالای سقف ۵۰ مگابایتی
// ربات است و Streisand فقط آیفون است، پس آن دو لینک دانلود می‌گیرند.
import { api, fetch, kv, InputFile } from 'sdk';
import { CONFIG } from './config.js';

const STREISAND_URL = 'https://apps.apple.com/app/streisand/id6450534064';
const CHUNK = 8 * 1024 * 1024; // پاسخ fetch در Serverless سقف ۳۰ مگابایت دارد

function mb(size) {
  return size ? `${(size / 1048576).toFixed(1)} مگابایت` : '';
}

export async function loadApps() {
  try {
    const cached = await kv.get('apps:list:v2');
    if (cached?.apps?.length) return cached.apps;
  } catch { /* کش نبود، از مخزن می‌خوانیم */ }
  const res = await fetch(`${CONFIG.repoDataBaseUrl}/apps.json`);
  if (!res.ok) throw new Error(`apps.json HTTP ${res.status}`);
  const data = await res.json();
  const apps = (data.apps || []).filter((a) => a.id && a.url);
  try { await kv.set('apps:list:v2', { apps }, { ttl: 600 }); } catch { /* کش اختیاری است */ }
  return apps;
}

export function appsText(apps) {
  const lines = ['📥 دانلود برنامه‌های اتصال کانفیگ', '', 'نسخه اندروید (arm64) — همیشه آخرین نسخه رسمی از GitHub:', ''];
  for (const a of apps) {
    lines.push(a.delivery === 'file'
      ? `📦 ${a.name} — نسخه ${a.version} (${mb(a.size)}) — ${a.size > 28 * 1024 * 1024 ? 'با لینک مستقیم رسمی دانلود می‌شود' : 'فایل نصب داخل ربات ارسال می‌شود'}`
      : `🔗 ${a.name} — نسخه ${a.version} (${mb(a.size)}) — حجمش بالای سقف ارسال ربات است، با لینک مستقیم دانلود می‌شود`);
  }
  lines.push('🍎 Streisand — فقط آیفون، از اپ‌استور نصب می‌شود');
  lines.push('', 'برنامه‌ای را که می‌خواهی انتخاب کن 👇');
  return lines.join('\n');
}

export function appsMenu(apps) {
  const rows = apps.map((a, i) => [{
    text: `${a.delivery === 'file' ? '📦' : '🔗'} ${a.name} ${a.version}`,
    callback_data: `app:${a.id}`,
    style: i % 2 === 0 ? 'primary' : 'success',
  }]);
  rows.push([{ text: '🍎 Streisand (آیفون)', url: STREISAND_URL, style: 'primary' }]);
  rows.push([{ text: '🏠 منوی اصلی', callback_data: 'menu:main' }]);
  return { inline_keyboard: rows };
}

async function readBytes(res) {
  if (typeof res.arrayBuffer === 'function') return new Uint8Array(await res.arrayBuffer());
  if (typeof res.bytes === 'function') return new Uint8Array(await res.bytes());
  // پاسخ fetch در Serverless متن/استریم است؛ بدنه را تکه‌تکه می‌خوانیم.
  if (res.body) {
    const parts = [];
    let length = 0;
    for await (const chunk of res.body) {
      const part = chunk instanceof Uint8Array
        ? chunk
        : Uint8Array.from(String(chunk), (c) => c.charCodeAt(0) & 0xff);
      parts.push(part);
      length += part.length;
    }
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const part of parts) { bytes.set(part, offset); offset += part.length; }
    return bytes;
  }
  throw new Error('binary response unavailable');
}

function assertApk(bytes, app) {
  // APK یک فایل ZIP است و باید با PK شروع شود؛ اگر خواندن باینری خراب شده باشد ارسال نمی‌شود.
  if (bytes.length !== app.size || bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
    throw new Error(`invalid apk bytes ${bytes.length}/${app.size}`);
  }
}

async function downloadApk(app) {
  const total = app.size;
  // فایل‌های بالای سقف fetch به‌صورت تکه‌های ۸ مگابایتی در مخزن هستند.
  if (app.parts?.length) {
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const part of app.parts) {
      const res = await fetch(`${CONFIG.repoDataBaseUrl}/apps/${part.name}`);
      if (!res.ok) throw new Error(`part HTTP ${res.status}`);
      const chunk = await readBytes(res);
      if (chunk.length !== part.size) throw new Error(`part size ${chunk.length}/${part.size}`);
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    return bytes;
  }
  // فایل زیر سقف پاسخ fetch یکجا گرفته می‌شود.
  if (total <= 28 * 1024 * 1024) {
    const res = await fetch(app.url);
    if (!res.ok) throw new Error(`download HTTP ${res.status}`);
    const bytes = await readBytes(res);
    if (bytes.length !== total) throw new Error(`size mismatch ${bytes.length}/${total}`);
    return bytes;
  }
  const bytes = new Uint8Array(total);
  for (let start = 0; start < total; start += CHUNK) {
    const end = Math.min(total - 1, start + CHUNK - 1);
    const res = await fetch(app.url, { headers: { Range: `bytes=${start}-${end}` } });
    if (!res.ok && res.status !== 206) throw new Error(`download HTTP ${res.status}`);
    const part = await readBytes(res);
    if (part.length === total) return part; // سرور Range را نادیده گرفته و کل فایل را داده
    if (part.length < end - start + 1) throw new Error(`short chunk ${part.length}`);
    bytes.set(part.subarray(0, end - start + 1), start);
  }
  return bytes;
}

// فایل را به کاربر می‌فرستد؛ file_id هر نسخه کش می‌شود تا نفرات بعدی فوری بگیرند.
export async function sendApp(chatId, app) {
  const caption = `📦 ${app.name} — نسخه ${app.version}\nفایل نصب اندروید (arm64) — آخرین نسخه رسمی از GitHub\nبعد از نصب، کانفیگ را داخل برنامه وارد کن.`;
  if (app.delivery !== 'file') {
    await api.sendMessage({
      chat_id: chatId,
      text: `🔗 ${app.name} — نسخه ${app.version} (${mb(app.size)})\nحجم فایلش بالای سقف ارسال ربات (۵۰ مگابایت) است؛ از لینک مستقیم رسمی دانلودش کن 👇`,
      reply_markup: {
        inline_keyboard: [
          [{ text: `⬇️ دانلود ${app.name} ${app.version}`, url: app.url, style: 'success' }],
          [{ text: '📥 برنامه‌ها', callback_data: 'menu:apps' }, { text: '🏠 منوی اصلی', callback_data: 'menu:main' }],
        ],
      },
    });
    return;
  }
  // فایل‌های بالای ۲۸ مگابایت در Serverless هنگام آماده‌سازی تایم‌اوت می‌خورند
  // و بی‌صدا گم می‌شوند؛ آن‌ها با لینک مستقیم رسمی ارسال می‌شوند.
  if (app.size > 28 * 1024 * 1024) {
    await api.sendMessage({
      chat_id: chatId,
      text: `📦 ${app.name} — نسخه ${app.version} (${mb(app.size)})\nفایل نصب اندروید (arm64) — آخرین نسخه رسمی از GitHub\nاز دکمه زیر دانلودش کن و بعد از نصب، کانفیگ را داخل برنامه وارد کن 👇`,
      reply_markup: {
        inline_keyboard: [
          [{ text: `⬇️ دانلود ${app.name} ${app.version}`, url: app.url, style: 'success' }],
          [{ text: '📥 برنامه‌ها', callback_data: 'menu:apps' }, { text: '🏠 منوی اصلی', callback_data: 'menu:main' }],
        ],
      },
    });
    return;
  }
  const cacheKey = `appfile:${app.id}:${app.version}`;
  let fileId = null;
  try { fileId = await kv.get(cacheKey); } catch { fileId = null; }
  if (fileId) {
    try {
      await api.sendDocument({ chat_id: chatId, document: fileId, caption });
      return;
    } catch {
      // file_id کش‌شده ممکن است باطل شده باشد؛ کش را پاک و فایل را دوباره آپلود می‌کنیم.
      try { await kv.delete(cacheKey); } catch { /* کش اختیاری است */ }
    }
  }
  await api.sendMessage({ chat_id: chatId, text: `⏳ در حال آماده‌سازی فایل ${app.name} نسخه ${app.version}… چند لحظه صبر کن.` });
  const bytes = await downloadApk(app);
  assertApk(bytes, app);
  const sent = await api.sendDocument({
    chat_id: chatId,
    document: new InputFile(bytes, app.file_name, { type: 'application/vnd.android.package-archive' }),
    caption,
  });
  const newId = sent?.document?.file_id;
  if (newId) {
    try { await kv.set(cacheKey, newId, { ttl: 90 * 24 * 3600 }); } catch { /* کش اختیاری است */ }
  }
}
