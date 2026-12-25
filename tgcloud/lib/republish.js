import { api, kv, db } from 'sdk';
import { sql } from 'sdk/db';
import { telegramProxies } from '../schema.js';
import { CONFIG } from './config.js';

export function transformText(text) {
  let t = String(text || '');
  t = t.replace(/https?:\/\/t\.me\/(?!proxy\?|socks\?)[A-Za-z0-9_+\/]+/g,
    'https://t.me/xentrapro');
  t = t.replace(/@[A-Za-z0-9_]{4,}/g, '@xentrapro');
  t = t.replace(/(@xentrapro\s*){2,}/g, '@xentrapro ');
  if (!t.includes('@xconnectpro_bot')) {
    t = t.trim() + '\n\n🤖 @xconnectpro_bot\n🔗 @xentrapro';
  }
  return t;
}

export function transformButtons(markup) {
  const rows = markup?.inline_keyboard;
  if (!Array.isArray(rows)) return null;
  const out = rows.map((row) => row.map((b) => {
    const url = b.url || '';
    if (/t\.me\/(proxy|socks)\?/.test(url) || url.startsWith('tg://')) {
      return { text: b.text, url, ...(b.style ? { style: b.style } : {}) };
    }
    return { text: b.text, url: 'https://t.me/xconnectpro_bot',
             ...(b.style ? { style: b.style } : {}) };
  }).filter((b) => b.text));
  return out.length ? { inline_keyboard: out } : null;
}

export async function handleForward(message) {
  const photo = Array.isArray(message.photo) && message.photo.length
    ? message.photo[message.photo.length - 1].file_id : null;
  let rawText = message.caption || message.text || '';
  let richButtons = null;
  if (!rawText && message.rich_message?.blocks) {
    const lines = [];
    const rows = [];
    const flat = (t) => Array.isArray(t)
      ? t.map((x) => typeof x === 'string' ? x : (x.alternative_text || x.text || '')).join('')
      : String(t || '');
    for (const block of message.rich_message.blocks) {
      if (block.type === 'buttons' && Array.isArray(block.buttons)) {
        rows.push(block.buttons.map((b) => ({
          text: b.text, url: b.url, ...(b.style ? { style: b.style } : {}),
        })));
      } else if (block.text) {
        lines.push(flat(block.text));
      }
    }
    rawText = lines.join('\n\n').replace(/Peweza/gi, 'X-Proxy');
    if (rows.length) richButtons = { inline_keyboard: rows };
  }
  const text = transformText(rawText);
  let buttons = richButtons || transformButtons(message.reply_markup);
  // لینک‌های متنی پروکسی (مثل «پروکسی | پروکسی») دکمه اتصال می‌شوند.
  const ents = message.entities || message.caption_entities || [];
  const proxyUrls = ents.filter((e) => e.type === 'text_link' && e.url
    && /t\.me\/(proxy|socks)\?/.test(e.url)).map((e) => e.url);
  if (proxyUrls.length && !buttons) {
    const rows = [];
    for (let i = 0; i < proxyUrls.length; i += 2) {
      rows.push(proxyUrls.slice(i, i + 2).map((url) => ({
        text: '🔌 اتصال پروکسی', url, style: 'success',
      })));
    }
    buttons = { inline_keyboard: rows };
  }
  // پروکسی‌های همین پیام فورواردی وارد مخزن ربات می‌شوند.
  let added = 0;
  try {
    const urls = [];
    for (const row of (buttons?.inline_keyboard || [])) {
      for (const b of row) if (/t\.me\/(proxy|socks)\?/.test(b.url || '')) urls.push(b.url);
    }
    const now = new Date();
    for (const url of urls) {
      const m = /server=([^&]+)&port=(\d+)/.exec(url);
      let h = 0;
      for (let i = 0; i < url.length; i++) h = ((h << 5) - h + url.charCodeAt(i)) | 0;
      await db.insert(telegramProxies).values({
        protocol: url.includes('/socks?') ? 'socks5' : 'mtproto',
        link: url, hash: 'fwd' + (h >>> 0).toString(16),
        server: m ? decodeURIComponent(m[1]) : null,
        port: m ? Number(m[2]) : null,
        source: 'peweza-forward', status: 'healthy',
        lastTestedAt: now, lastHealthyAt: now, updatedAt: now,
      }).onConflictDoUpdate({ target: telegramProxies.hash, set: {
        status: 'healthy', source: 'peweza-forward',
        lastTestedAt: now, lastHealthyAt: now, updatedAt: now } }).run();
      added++;
    }
  } catch (e) { console.error('forward pool failed', String(e?.message || e)); }
  const pending = { photo, text, buttons };
  await kv.set(`republish:${message.from.id}`, pending, { ttl: 3600 });
  const kb = { inline_keyboard: [
    ...(buttons ? buttons.inline_keyboard : []),
    [
      { text: '📢 انتشار در کانال', callback_data: 'admin:republish:yes', style: 'success' },
      { text: '❌ لغو', callback_data: 'admin:republish:no', style: 'danger' },
    ],
  ] };
  if (added) {
    await api.sendMessage({ chat_id: message.chat.id,
      text: `✅ ${added} پروکسی این پیام به مخزن ربات اضافه شد.` });
  }
  if (photo) {
    await api.sendPhoto({ chat_id: message.chat.id, photo, caption: text, reply_markup: kb });
  } else {
    await api.sendMessage({ chat_id: message.chat.id, text, reply_markup: kb });
  }
}

export async function publishPending(adminId) {
  const pending = await kv.get(`republish:${adminId}`);
  if (!pending) return false;
  await kv.delete(`republish:${adminId}`);
  const kb = pending.buttons || undefined;
  if (pending.photo) {
    await api.sendPhoto({ chat_id: CONFIG.requiredChannel, photo: pending.photo,
      caption: pending.text, reply_markup: kb });
  } else {
    await api.sendMessage({ chat_id: CONFIG.requiredChannel, text: pending.text,
      reply_markup: kb });
  }
  return true;
}

export async function cancelPending(adminId) {
  await kv.delete(`republish:${adminId}`);
}
