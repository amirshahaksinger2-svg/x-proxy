// ثبت موارد تحویل‌شده به کاربران؛ اگر موردی بعداً از لیست سالم خارج شد،
// به کاربر اطلاع داده می‌شود و جایگزین رایگان می‌گیرد.
import { api, db, kv } from 'sdk';
import { eq, and, asc } from 'sdk/db';
import { telegramProxies, vpnConfigs } from '../schema.js';
import { PROTOCOL_LABELS, itemMenu } from './menu.js';

const TABLES = { telegram: telegramProxies, vpn: vpnConfigs };
const KEY = 'delivered:list';
const MAX_AGE_MS = 48 * 3600 * 1000;

async function load() {
  try { return (await kv.get(KEY)) || []; } catch { return []; }
}

export async function recordDelivery(subsystem, item, userId, chatId) {
  try {
    const list = await load();
    const filtered = list.filter(
      (r) => !(r.subsystem === subsystem && r.itemId === item.id && r.userId === userId));
    filtered.push({
      subsystem, itemId: item.id, protocol: item.protocol,
      userId, chatId, at: Date.now(),
    });
    await kv.set(KEY, filtered.slice(-500), { ttl: 7 * 24 * 3600 });
  } catch { /* ثبت تحویل نباید تحویل را متوقف کند */ }
}

// بعد از هر همگام‌سازی اجرا می‌شود.
export async function checkDelivered() {
  const list = await load();
  if (!list.length) return;
  const remaining = [];
  for (const rec of list) {
    if (Date.now() - rec.at > MAX_AGE_MS) continue;
    const table = TABLES[rec.subsystem];
    if (!table) continue;
    let item = null;
    try {
      item = await db.select().from(table).where(eq(table.id, rec.itemId)).get();
    } catch { item = null; }
    if (item && item.status === 'healthy') {
      remaining.push(rec);
      continue;
    }
    // مورد از کار افتاده: جایگزین سالم از همان پروتکل (بدون سهمیه)
    let replacement = null;
    try {
      const rows = await db.select().from(table)
        .where(and(eq(table.status, 'healthy'), eq(table.protocol, rec.protocol)))
        .orderBy(asc(table.latencyMs)).limit(20).all();
      replacement = rows[Math.floor(Math.random() * rows.length)] || null;
    } catch { replacement = null; }
    const label = PROTOCOL_LABELS[rec.protocol] || rec.protocol;
    try {
      if (replacement) {
        await api.sendMessage({
          chat_id: rec.chatId,
          text: `⚠️ موردی که از ربات گرفته بودی (${label}) از کار افتاد و از لیست خارج شد. جایگزین سالم و رایگان 👇\n\nبرای کپی روی لینک بزن:\n\`${replacement.link}\``,
          parse_mode: 'Markdown',
          reply_markup: itemMenu(rec.subsystem, rec.protocol, 'random', replacement),
        });
        remaining.push({ ...rec, itemId: replacement.id, at: Date.now() });
      } else {
        await api.sendMessage({
          chat_id: rec.chatId,
          text: `⚠️ موردی که از ربات گرفته بودی (${label}) از کار افتاد و از لیست خارج شد. فعلاً جایگزین سالمی از همان نوع نیست؛ کمی بعد از ربات دوباره بگیر.`,
        });
      }
    } catch { /* کاربر ممکن است ربات را بلاک کرده باشد */ }
  }
  try { await kv.set(KEY, remaining.slice(-500), { ttl: 7 * 24 * 3600 }); } catch { /* اختیاری */ }
}
