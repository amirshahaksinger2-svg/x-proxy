import { api, db, tasks, cache, kv, fetch } from 'sdk';
import { eq, and, asc, desc, inArray, sql } from 'sdk/db';
import { telegramProxies, vpnConfigs, settings, users } from '../schema.js';
import { mainMenu, subsystemMenu, itemMenu, backMenu, PROTOCOL_LABELS, connectUrl } from '../lib/menu.js';
import { registerUser, isRateLimited, quotaLeft, useQuota, DAILY_QUOTA, referralCount, resetAllQuotas } from '../lib/users.js';
import { isMember, joinPrompt } from '../lib/membership.js';
import { CONFIG } from '../lib/config.js';
import { syncAll } from '../lib/sync.js';
import { loadApps, appsText, appsMenu, sendApp } from '../lib/apps.js';
import { startReportTest, hasGhToken } from '../lib/reports.js';
import { publishPending, cancelPending } from '../lib/republish.js';
import {
  isAdmin, adminMenu, adminStatsText, subsystemReportText, historyText,
  setAdminState, logOperation, usersPage, setBlocked,
} from '../lib/admin.js';

const TABLES = { telegram: telegramProxies, vpn: vpnConfigs };
const PROTOCOLS = {
  telegram: ['mtproto', 'socks5', 'http', 'https'],
  vpn: ['vless', 'vmess', 'trojan', 'shadowsocks'],
};

function fmtDate(value) {
  if (!value) return '—';
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? '—' : d.toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
}

function itemText(item, left) {
  return [
    `🔹 پروتکل: ${PROTOCOL_LABELS[item.protocol] || item.protocol}`,
    `✅ وضعیت: سالم`,
    `⚡ تأخیر: ${item.latencyMs != null ? item.latencyMs + ' میلی‌ثانیه' : '—'}`,
    `🕒 آخرین تست: ${fmtDate(item.lastTestedAt)}`,
    left === Infinity ? '🎟 سهمیه امروز: نامحدود' : `🎟 سهمیه باقی‌مانده امروز: ${left}`,
    '',
    'برای کپی روی لینک بزن:',
    `\`${item.link}\``,
  ].join('\n');
}

async function pickItem(subsystem, protocol, mode, userId) {
  const table = TABLES[subsystem];
  const conditions = [eq(table.status, 'healthy')];
  // پروکسی‌های ایران + قوی‌ترین/سریع‌ترین بقیه کشورها؛ تست حداکثر ۱۲ ساعت قدیمی.
  if (subsystem === 'telegram') {
    conditions.push(sql`${table.lastTestedAt} > ${Math.floor(Date.now() / 1000) - 12 * 3600}`);
  }
  // فیلتر قوی کانفیگ: فقط سریع‌ترین‌ها (تأخیر حداکثر ۳۰۰ میلی‌ثانیه) و تازه.
  if (subsystem === 'vpn') {
    conditions.push(sql`${table.latencyMs} <= 300`);
    conditions.push(sql`${table.lastTestedAt} > ${Math.floor(Date.now() / 1000) - 12 * 3600}`);
  }
  if (protocol !== 'all') conditions.push(eq(table.protocol, protocol));
  else if (subsystem === 'telegram') conditions.push(inArray(table.protocol, ['mtproto', 'socks5']));
  else conditions.push(inArray(table.protocol, ['vless', 'vmess', 'trojan', 'shadowsocks']));
  const where = conditions.length > 1 ? and(...conditions) : conditions[0];
  const total = await db.$count(table, where);
  if (!total) return null;
  // مواردی که همین کاربر اخیراً گرفته دوباره داده نمی‌شوند.
  let recent = [];
  try { recent = (await kv.get(`recent:${subsystem}:${userId}`)) || []; } catch { recent = []; }
  let item = null;
  if (mode === 'fastest' || mode === 'latest') {
    let rows = await db.select().from(table).where(where).limit(1000).all();
    const tierOf = (r) => (r.source === 'iran-verified' ? 0
      : r.source === 'zakky8 tested-from-Iran' || r.source === 'peweza-forward' ? 1
      : r.source === 'zakky8 censorship-resistant' ? 2 : 3);
    rows.sort((a, b) => tierOf(a) - tierOf(b) || (mode === 'fastest'
      ? (a.latencyMs ?? 1e9) - (b.latencyMs ?? 1e9)
      : new Date(b.lastHealthyAt || 0) - new Date(a.lastHealthyAt || 0)));
    rows = rows.slice(0, 30);
    item = rows.find((r) => !recent.includes(r.id)) || rows[0] || null;
  } else {
    let rows = await db.select().from(table).where(where)
      .orderBy(asc(table.latencyMs)).limit(1000).all();
    if (subsystem === 'vpn') {
      const iran = rows.filter((r) => r.source === 'iran-verified');
      if (iran.length >= 20) rows = iran;
    }
    if (subsystem === 'telegram') {
      // اول پروکسی‌های تأییدشده از داخل ایران؛ اگر کم بودند ضدسانسور هم اضافه می‌شود.
      const iran = rows.filter((r) => r.source === 'iran-verified');
      const anti = rows.filter((r) => r.source === 'zakky8 censorship-resistant'
        || r.source === 'zakky8 tested-from-Iran' || r.source === 'peweza-forward');
      rows = iran.length >= 20 ? iran : [...iran, ...anti];
      if (!rows.length) rows = await db.select().from(table).where(where)
        .orderBy(asc(table.latencyMs)).limit(200).all();
    }
    const fresh = rows.filter((r) => !recent.includes(r.id));
    let pool = fresh.length ? fresh : rows;
    item = pool[Math.floor(Math.random() * pool.length)] || null;
  }
  if (item) {
    try {
      await kv.set(`recent:${subsystem}:${userId}`,
        [item.id, ...recent.filter((id) => id !== item.id)].slice(0, 30),
        { ttl: 7 * 24 * 3600 });
    } catch { /* ثبت اخیرها نباید تحویل را متوقف کند */ }
  }
  return item;
}

async function deliver(send, userId, subsystem, protocol, mode, free = false, prefix = '', newMessage = false) {
  const out = newMessage ? (text, kb) => send(text, kb, true) : send;
  const userRow = await db.select().from(users).where(eq(users.telegramId, userId)).get();
  if (userRow?.blocked) {
    await out('⛔ دسترسی شما مسدود شده است.', backMenu());
    return;
  }
  if (!(await isMember(userId))) {
    const prompt = joinPrompt();
    await out(prompt.text, prompt.reply_markup);
    return;
  }
  const left = await quotaLeft(subsystem, userId);
  if (!free && left <= 0) {
    await out(`🎟 سهمیه امروزت تمام شد (${DAILY_QUOTA[subsystem]} مورد). فردا دوباره می‌توانی بگیری.`, backMenu());
    return;
  }
  const item = await pickItem(subsystem, protocol, mode, userId);
  if (!item) {
    await out('فعلاً مورد سالمی در این بخش نیست. چند دقیقه دیگر دوباره تلاش کن.', backMenu());
    return;
  }
  if (!free) { try { await useQuota(subsystem, userId); } catch { /* خرابی موقت ذخیره‌سازی نباید تحویل را متوقف کند */ } }
  // ذخیره خودکار در «پروکسی‌های من»
  try {
    const key = `favorites:${userId}`;
    const list = (await kv.get(key)) || [];
    if (!list.some((f) => f.link === item.link)) {
      list.unshift({ subsystem, protocol: item.protocol, link: item.link });
      await kv.set(key, list.slice(0, 20));
    }
  } catch { /* ذخیره خودکار نباید تحویل را متوقف کند */ }
  await out(prefix + itemText(item, free ? left : left - 1),
             itemMenu(subsystem, protocol, mode, item));
}

async function statusText() {
  const lines = ['📊 وضعیت مخزن X-Proxy', ''];
  for (const subsystem of ['telegram', 'vpn']) {
    const table = TABLES[subsystem];
    lines.push(subsystem === 'telegram' ? '📡 پروکسی تلگرام:' : '🌐 کانفیگ VPN:');
    let total = 0;
    for (const protocol of PROTOCOLS[subsystem]) {
      const n = await db.$count(table, and(eq(table.status, 'healthy'), eq(table.protocol, protocol)));
      total += n;
      lines.push(`• ${PROTOCOL_LABELS[protocol]}: ${n}`);
    }
    lines.push(`جمع سالم: ${total}`);
    const row = await db.select().from(settings)
      .where(eq(settings.key, `last_sync_${subsystem}`)).get();
    lines.push(`🕒 آخرین به‌روزرسانی: ${row?.value ? fmtDate(row.value) : '—'}`, '');
  }
  try {
    const iranP = await db.$count(telegramProxies,
      and(eq(telegramProxies.status, 'healthy'), eq(telegramProxies.source, 'iran-verified')));
    const iranC = await db.$count(vpnConfigs,
      and(eq(vpnConfigs.status, 'healthy'), eq(vpnConfigs.source, 'iran-verified')));
    lines.push(`🇮🇷 پروکسی ایران‌تأییدشده: ${iranP}`);
    lines.push(`🇮🇷 کانفیگ ایران‌تأییدشده: ${iranC}`);
  } catch { /* وضعیت زنده نباید کل گزارش را خراب کند */ }
  lines.push('به‌روزرسانی مداوم از منبع‌ها');
  return lines.join('\n');
}

export default async function (callbackQuery) {
  const chatId = callbackQuery.message?.chat?.id;
  const data = callbackQuery.data || '';
  await api.answerCallbackQuery({ callback_query_id: callbackQuery.id });
  if (!chatId) return;
  await registerUser(callbackQuery.from);
  if (await isRateLimited(callbackQuery.from?.id)) return;

  // ویرایش همان پیام به‌جای ارسال پیام جدید
  const messageId = callbackQuery.message?.message_id;
  const send = async (text, reply_markup, forceNew = false) => {
    if (messageId && !forceNew) {
      try {
        return await api.editMessageText({
          chat_id: chatId, message_id: messageId, text, reply_markup, parse_mode: 'Markdown',
        });
      } catch { /* اگر ویرایش ممکن نبود، پیام جدید ارسال می‌شود */ }
    }
    return api.sendMessage({ chat_id: chatId, text, reply_markup, parse_mode: 'Markdown' });
  };

  if (data === 'menu:main') {
    await send('از منوی زیر انتخاب کن 👇', mainMenu(await isAdmin(callbackQuery.from?.id)));
  } else if (data === 'menu:telegram') {
    await send('📡 پروکسی تلگرام — پروتکل را انتخاب کن:', subsystemMenu('telegram'));
  } else if (data === 'menu:vpn') {
    await send('🌐 کانفیگ VPN — پروتکل را انتخاب کن:', subsystemMenu('vpn'));
  } else if (data === 'menu:latest') {
    await send('🕒 آخرین موارد — کدام را می‌خواهی؟', {
      inline_keyboard: [
        [{ text: '📡 آخرین پروکسی', callback_data: 'get:telegram:all:latest', style: 'primary' }],
        [{ text: '🌐 آخرین کانفیگ', callback_data: 'get:vpn:all:latest', style: 'success' }],
        [{ text: '🏠 منوی اصلی', callback_data: 'menu:main' }],
      ],
    });
  } else if (data === 'menu:refresh') {
    // بروزرسانی دستی منابع: تازه‌ترین داده تست‌شده مخزن وارد ربات می‌شود.
    // برای جلوگیری از فشار، حداکثر هر ۶۰ ثانیه یک بار اجرا می‌شود.
    const recent = await cache.get('refresh:lock');
    if (recent) {
      await send('🔄 منابع همین الان بروز هستند. یک دقیقه دیگر دوباره تلاش کن.\n\n' + await statusText(),
        mainMenu(await isAdmin(callbackQuery.from?.id)));
    } else {
      await cache.set('refresh:lock', '1', { ttl: 60 });
      await send('⏳ در حال بروزرسانی منابع…', mainMenu(await isAdmin(callbackQuery.from?.id)));
      try { await syncAll(); } catch { /* داده قبلی حفظ می‌شود */ }
      await send('✅ منابع بروز شد. حالا تازه‌ترین‌ها را بگیر 👇\n\n' + await statusText(),
        mainMenu(await isAdmin(callbackQuery.from?.id)));
    }
  } else if (data === 'menu:referral') {
    const uid = callbackQuery.from?.id;
    const n = await referralCount(uid);
    const link = `https://t.me/xconnectpro_bot?start=ref_${uid}`;
    const shareText = 'پروکسی تلگرام و کانفیگ VPN رایگان و تست‌شده از X-Proxy بگیر 👇';
    // لینک دعوت در پیام جدید می‌آید تا منوی قبلی سر جایش بماند.
    await send(
      '🎁 دعوت دوستان\n\n' +
      'لینک دعوت اختصاصی تو:\n`' + link + '`\n\n' +
      `👥 دعوت‌های موفق: ${n}\n` +
      `📡 پروکسی اضافه گرفته‌شده: ${n * 3}\n` +
      `🌐 کانفیگ اضافه گرفته‌شده: ${Math.floor(n / 2)}\n\n` +
      'با هر دعوت ۳ پروکسی اضافه می‌گیری و با هر ۲ دعوت، ۱ کانفیگ اضافه!',
      {
        inline_keyboard: [
          [
            { text: '📋 کپی کردن لینک', copy_text: { text: link }, style: 'primary' },
            {
              text: '📤 ارسال برای دوستان', style: 'success',
              url: 'https://t.me/share/url?url=' + encodeURIComponent(link) +
                '&text=' + encodeURIComponent(shareText),
            },
          ],
          [{ text: '🏠 منوی اصلی', callback_data: 'menu:main' }],
        ],
      }, true);
  } else if (data === 'menu:apps') {
    try {
      const apps = await loadApps();
      await send(appsText(apps), appsMenu(apps));
    } catch {
      await send('⚠️ فعلاً فهرست برنامه‌ها در دسترس نیست. چند دقیقه دیگر دوباره تلاش کن.', backMenu());
    }
  } else if (data.startsWith('app:')) {
    try {
      const apps = await loadApps();
      const app = apps.find((a) => a.id === data.slice('app:'.length));
      if (!app) {
        await send('⚠️ این برنامه پیدا نشد. از فهرست برنامه‌ها دوباره انتخاب کن.', backMenu());
      } else {
        await sendApp(chatId, app);
      }
    } catch (e) {
      const detail = (await isAdmin(callbackQuery.from?.id))
        ? '\n\nجزئیات خطا: ' + String(e && e.message || e).replace(/[_*`[\]]/g, ' ').slice(0, 200)
        : '';
      await send('⚠️ ارسال فایل انجام نشد. چند دقیقه دیگر دوباره تلاش کن.' + detail, backMenu());
    }
  } else if (data.startsWith('fav:')) {
    const [, subsystem, idStr] = data.split(':');
    const table = TABLES[subsystem];
    const item = table ? await db.select().from(table)
      .where(eq(table.id, Number(idStr))).get() : null;
    if (item) {
      try {
        const key = `favorites:${callbackQuery.from.id}`;
        const list = (await kv.get(key)) || [];
        if (!list.some((f) => f.link === item.link)) {
          list.unshift({ subsystem, protocol: item.protocol, link: item.link });
          await kv.set(key, list.slice(0, 20));
        }
      } catch { /* ذخیره‌سازی نباید خطا بدهد */ }
      await send('⭐ در «پروکسی‌های من» ذخیره شد ✅', mainMenu(await isAdmin(callbackQuery.from?.id)));
    }
  } else if (data === 'menu:favorites') {
    let list = [];
    try { list = (await kv.get(`favorites:${callbackQuery.from.id}`)) || []; } catch { list = []; }
    // مواردی که قبلاً گرفته (از سابقه تحویل) هم اضافه می‌شوند.
    for (const subsystem of ['telegram', 'vpn']) {
      try {
        const recent = (await kv.get(`recent:${subsystem}:${callbackQuery.from.id}`)) || [];
        for (const id of recent.slice(0, 10)) {
          const item = await db.select().from(TABLES[subsystem])
            .where(eq(TABLES[subsystem].id, id)).get();
          if (item && !list.some((f) => f.link === item.link)) {
            list.push({ subsystem, protocol: item.protocol, link: item.link });
          }
        }
      } catch { /* سابقه نباید بخش را خراب کند */ }
    }
    list = list.slice(0, 20);
    if (!list.length) {
      await send('⭐ هنوز پروکسی یا کانفیگی نگرفته‌ای؛ هر چه بگیری خودکار اینجا ذخیره می‌شود.', backMenu());
    } else {
      const rows = list.map((f, i) => {
        const url = connectUrl(f);
        return url
          ? [{ text: `🔌 اتصال ${i + 1} (${PROTOCOL_LABELS[f.protocol] || f.protocol})`, url, style: 'success' }]
          : [{ text: `📋 کانفیگ ${i + 1}`, callback_data: `favshow:${i}`, style: 'primary' }];
      });
      rows.push([{ text: '🏠 منوی اصلی', callback_data: 'menu:main' }]);
      await send('⭐ پروکسی‌ها و کانفیگ‌های ذخیره‌شده تو:', { inline_keyboard: rows });
    }
  } else if (data.startsWith('favshow:')) {
    let list = [];
    try { list = (await kv.get(`favorites:${callbackQuery.from.id}`)) || []; } catch { list = []; }
    const f = list[Number(data.split(':')[1])];
    await send(f ? 'برای کپی روی لینک بزن:\n`' + f.link + '`' : 'پیدا نشد.', backMenu());
  } else if (data === 'menu:support') {
    try { await kv.set(`support:${callbackQuery.from.id}`, 1, { ttl: 3600 }); } catch { /* ادامه */ }
    await send('🆘 پیامت را همین‌جا بنویس و بفرست؛ به مالک ربات می‌رسد و جوابش همین‌جا برایت می‌آید.', backMenu());
  } else if (data.startsWith('support:reply:')) {
    if (callbackQuery.from?.id === CONFIG.mainAdminId) {
      const target = data.split(':')[2];
      await setAdminState(callbackQuery.from.id, `reply:${target}`);
      await send(`✍️ پاسخ به کاربر ${target} را بنویس و بفرست:`, backMenu());
    }
  } else if (data === 'menu:status') {
    await send(await statusText(), backMenu());
  } else if (data === 'menu:help') {
    await send([
      '📖 راهنمای X-Proxy',
      '',
      '📡 پروکسی تلگرام: لینک را کپی کن و در تلگرام باز کن تا پروکسی فعال شود.',
      '🌐 کانفیگ VPN: لینک را در برنامه‌ای مثل v2rayNG، Streisand، Hiddify یا NekoBox وارد کن.',
      '',
      'همه پروکسی‌ها و کانفیگ‌ها هر ۱۵ دقیقه با تست واقعی بررسی می‌شوند و فقط موارد سالم نمایش داده می‌شوند.',
      'اگر موردی کار نکرد، «🔄 یکی دیگر» را بزن.',
    ].join('\n'), backMenu());
  } else if (data === 'check:join') {
    if (await isMember(callbackQuery.from?.id)) {
      await send('✅ عضویتت تأیید شد. از منوی زیر انتخاب کن 👇',
        mainMenu(await isAdmin(callbackQuery.from?.id)));
    } else {
      const prompt = joinPrompt();
      await send('هنوز عضو کانال نیستی. اول عضو شو، بعد دوباره بررسی کن.\n\n' + prompt.text,
        prompt.reply_markup);
    }
  } else if (data.startsWith('admin:')) {
    if (!(await isAdmin(callbackQuery.from?.id))) return;
    const action = data.slice('admin:'.length);
    if (action === 'panel') await send('🛠 پنل مدیریت X-Proxy', adminMenu());
    else if (action === 'stats') await send(await adminStatsText(), adminMenu());
    else if (action.startsWith('report:')) {
      await send(await subsystemReportText(action.split(':')[1]), adminMenu());
    } else if (action === 'history') await send(await historyText(), adminMenu());
    else if (action.startsWith('users:')) {
      const page = Math.max(0, Number(action.split(':')[1]) || 0);
      try {
        const view = await usersPage(page);
        await send(view.text, view.keyboard);
      } catch (e) {
        await send('⚠️ خطا در خواندن کاربران: ' +
          String(e && e.message || e).replace(/[_*`\[\]]/g, ' ').slice(0, 200), adminMenu());
      }
    } else if (action.startsWith('toggle:')) {
      const [, idText, pageText] = action.split(':');
      const targetId = Number(idText);
      const row = await db.select().from(users).where(eq(users.telegramId, targetId)).get();
      if (row && targetId !== callbackQuery.from.id) {
        await setBlocked(targetId, !row.blocked);
        await logOperation(callbackQuery.from.id,
          row.blocked ? 'رفع مسدودی کاربر' : 'مسدود کردن کاربر', String(targetId));
      }
      const view = await usersPage(Math.max(0, Number(pageText) || 0));
      await send(view.text, view.keyboard);
    }
    else if (action === 'ghtoken') {
      await setAdminState(callbackQuery.from.id, 'ghtoken');
      await send('🔑 توکن گیت‌هاب را در پیام بعدی بفرست؛ بعد از ذخیره، پیامت خودکار حذف می‌شود.', adminMenu());
    }
    else if (action === 'sync') {
      await tasks.enqueue('syncData', {});
      await logOperation(callbackQuery.from.id, 'همگام‌سازی فوری');
      await send('🔄 همگام‌سازی شروع شد.', adminMenu());
    } else if (action === 'republish:yes') {
      const ok = await publishPending(callbackQuery.from.id);
      await send(ok ? '📢 در کانال منتشر شد ✅' : '⚠️ چیزی برای انتشار نیست.', adminMenu());
    } else if (action === 'republish:no') {
      await cancelPending(callbackQuery.from.id);
      await send('❌ انتشار لغو شد.', adminMenu());
    } else if (action === 'countries') {
      try {
        const res = await fetch('https://raw.githubusercontent.com/amirshahaksinger2-svg/x-proxy/main/data/telegram/tested.json');
        const data = JSON.parse(await res.text());
        const items = data.items || [];
        const counts = {};
        for (const it of items) {
          const c = it.country || 'نامشخص';
          counts[c] = (counts[c] || 0) + 1;
        }
        const lines = Object.entries(counts).sort((a, b) => b[1] - a[1])
          .map(([c, n]) => `${c}: ${n}`);
        await send(`🌍 پروکسی‌ها به تفکیک کشور (مجموع ${items.length}):\n\n` +
          lines.join('\n'), adminMenu());
      } catch (e) {
        await send('⚠️ خطا در خواندن لیست کشورها: ' + String(e && e.message || e).replace(/[_*`\[\]]/g, ' ').slice(0, 200), adminMenu());
      }
    } else if (action === 'resetquota') {
      await send('🎟 سهمیه امروز همه کاربران تازه شود؟', {
        inline_keyboard: [[
          { text: '✅ بله، ریست کن', callback_data: 'admin:resetquota:yes', style: 'success' },
          { text: '❌ لغو', callback_data: 'admin:panel', style: 'danger' },
        ]],
      });
    } else if (action === 'resetquota:yes') {
      await resetAllQuotas();
      await logOperation(callbackQuery.from.id, 'ریست سهمیه همه کاربران');
      await send('🎟 سهمیه همه کاربران تازه شد ✅', adminMenu());
    } else if (action === 'broadcast') {
      await setAdminState(callbackQuery.from.id, 'broadcast');
      await send('📢 متن پیام همگانی را بفرست، یا یک عکس با توضیح (کپشن) ارسال کن:', adminMenu());
    } else if (action === 'ban' || action === 'unban') {
      await setAdminState(callbackQuery.from.id, action);
      await send(action === 'ban'
        ? '🚫 آیدی عددی کاربر برای مسدود کردن را بفرست:'
        : '✅ آیدی عددی کاربر برای رفع مسدودی را بفرست:', adminMenu());
    }
  } else if (data.startsWith('get:') || data.startsWith('again:')) {
    const [, subsystem, protocol, mode] = data.split(':');
    if (!TABLES[subsystem]) return;
    // «یکی دیگر» در پیام جدید می‌آید؛ بقیه دکمه‌ها همان پیام را ویرایش می‌کنند.
    try {
      await deliver(send, callbackQuery.from?.id, subsystem, protocol, mode || 'random',
        false, '', data.startsWith('again:'));
    } catch (err) {
      await send(`⚠️ خطا در تحویل مورد: ${String(err && err.message || err).slice(0, 300)}`, backMenu());
    }
  } else if (data.startsWith('report:')) {
    const [, subsystem, idText] = data.split(':');
    const table = TABLES[subsystem];
    if (!table) return;
    const item = await db.select().from(table).where(eq(table.id, Number(idText))).get();
    if (item) {
      // تست واقعی فوری در گیت‌هاب شروع می‌شود؛ جایگزین رایگان فقط وقتی
      // داده می‌شود که خرابی واقعاً تأیید شود (نتیجه با پیام جدا می‌آید).
      const outcome = await hasGhToken()
        ? await startReportTest(callbackQuery.from?.id, chatId, subsystem, item)
        : 'failed';
      if (outcome === 'started') {
        await send('🚨 گزارشت ثبت شد و مورد همین حالا دوباره تست واقعی می‌شود. نتیجه تا چند دقیقه دیگر همین‌جا می‌آید؛ اگر واقعاً خراب بود، جایگزین رایگان می‌فرستم.', backMenu());
      } else if (outcome === 'pending' || outcome === 'duplicate') {
        await send('⏳ یک گزارش از تو همین حالا در حال بررسی است؛ صبر کن نتیجه‌اش بیاید، بعد اگر لازم بود دوباره گزارش بده.', backMenu());
      } else if (outcome === 'daily') {
        await send('🚨 سقف گزارش خرابی امروزت تمام شد (۱۰ گزارش در روز). فردا دوباره می‌توانی گزارش بدهی.', backMenu());
      } else if (outcome === 'busy') {
        await send('⏳ صف بررسی گزارش‌ها شلوغ است؛ چند دقیقه دیگر دوباره تلاش کن.', backMenu());
      } else {
        // تا وقتی توکن تست ذخیره نشده، رفتار قبلی حفظ می‌شود.
        await db.update(table)
          .set({ status: 'reported', failureCount: (item.failureCount || 0) + 1, updatedAt: new Date() })
          .where(eq(table.id, item.id)).run();
        await deliver(send, callbackQuery.from?.id, subsystem, item.protocol, 'random', true,
          '🚨 گزارشت ثبت شد و مورد خراب از لیست خارج شد. جایگزین سالم 👇\n\n');
      }
    } else {
      await send('این مورد دیگر در لیست نیست.', backMenu());
    }
  }
}
