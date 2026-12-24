// پنل مدیریت X-Proxy — فقط مدیر اصلی (و ادمین‌های ثبت‌شده).
import { db, kv } from 'sdk';
import { eq, and, desc, gte } from 'sdk/db';
import {
  users, admins, telegramProxies, vpnConfigs, collectionLogs, operationLogs, settings,
} from '../schema.js';
import { CONFIG } from './config.js';
import { PROTOCOL_LABELS } from './menu.js';

export async function isAdmin(userId) {
  if (userId === CONFIG.mainAdminId) return true;
  const row = await db.select().from(admins).where(eq(admins.telegramId, userId)).get();
  return !!row;
}

export function adminMenu() {
  return {
    inline_keyboard: [
      [{ text: '📊 آمار کلی', callback_data: 'admin:stats', style: 'primary' }],
      [
        { text: '📡 گزارش پروکسی', callback_data: 'admin:report:telegram', style: 'primary' },
        { text: '🌐 گزارش VPN', callback_data: 'admin:report:vpn', style: 'success' },
      ],
      [{ text: '👥 مدیریت کاربران', callback_data: 'admin:users:0', style: 'primary' }],
      [{ text: '📢 پیام همگانی', callback_data: 'admin:broadcast', style: 'primary' }],
      [
        { text: '🚫 مسدود کردن کاربر', callback_data: 'admin:ban', style: 'danger' },
        { text: '✅ رفع مسدودی', callback_data: 'admin:unban', style: 'success' },
      ],
      [
        { text: '🔄 همگام‌سازی فوری', callback_data: 'admin:sync', style: 'success' },
        { text: '🗂 تاریخچه عملیات', callback_data: 'admin:history' },
      ],
      [{ text: '🔑 توکن تست گزارش خرابی', callback_data: 'admin:ghtoken', style: 'primary' }],
      [{ text: '🎟 ریست سهمیه همه کاربران', callback_data: 'admin:resetquota', style: 'success' }],
      [{ text: '🌍 لیست کشور پروکسی‌ها', callback_data: 'admin:countries', style: 'primary' }],
      [{ text: '🏠 منوی اصلی', callback_data: 'menu:main' }],
    ],
  };
}

export async function logOperation(adminId, action, details) {
  try {
    await db.insert(operationLogs).values({
      adminTelegramId: adminId, action, details: details || null,
    }).run();
  } catch (_) { /* لاگ نباید عملیات را متوقف کند */ }
}

function clean(text) {
  // متن خطا نباید قالب‌بندی Markdown پیام را خراب کند
  return String(text || '').replace(/[_*`\[\]]/g, ' ').slice(0, 160);
}

async function safeCount(table, where) {
  try { return await db.$count(table, where); } catch { return 0; }
}

export async function adminStatsText() {
  const weekAgo = new Date(Date.now() - 7 * 24 * 3600 * 1000);
  const totalUsers = await safeCount(users);
  const activeUsers = await safeCount(users, gte(users.lastActivity, weekAgo));
  const blockedUsers = await safeCount(users, eq(users.blocked, true));
  const lines = [
    '📊 آمار کلی X-Proxy', '',
    `👥 کاربران: ${totalUsers} (فعال هفته اخیر: ${activeUsers}، مسدود: ${blockedUsers})`, '',
  ];
  for (const [name, table, protocols] of [
    ['📡 پروکسی تلگرام', telegramProxies, ['mtproto', 'socks5', 'http', 'https']],
    ['🌐 کانفیگ VPN', vpnConfigs, ['vless', 'vmess', 'trojan', 'shadowsocks', 'hysteria2']],
  ]) {
    lines.push(`${name}:`);
    for (const protocol of protocols) {
      const n = await safeCount(table,
        and(eq(table.status, 'healthy'), eq(table.protocol, protocol)));
      lines.push(`• ${PROTOCOL_LABELS[protocol]}: ${n} سالم`);
    }
    lines.push('');
  }
  let lastLogs = [];
  try {
    lastLogs = await db.select().from(collectionLogs)
      .orderBy(desc(collectionLogs.id)).limit(4).all();
  } catch { lastLogs = []; }
  lines.push('🕒 آخرین همگام‌سازی‌ها:');
  for (const log of lastLogs) {
    lines.push(`• ${log.subsystem}: ${log.status} — ${log.published || 0} مورد` +
      (log.error ? ` — خطا: ${clean(log.error)}` : ''));
  }
  lines.push('', '⏱ دوره به‌روزرسانی: هر ۱۵ دقیقه');
  return lines.join('\n');
}

export async function subsystemReportText(subsystem) {
  const table = subsystem === 'telegram' ? telegramProxies : vpnConfigs;
  const protocols = subsystem === 'telegram'
    ? ['mtproto', 'socks5', 'http', 'https']
    : ['vless', 'vmess', 'trojan', 'shadowsocks', 'hysteria2'];
  const lines = [subsystem === 'telegram' ? '📡 گزارش پروکسی تلگرام' : '🌐 گزارش کانفیگ VPN', ''];
  for (const protocol of protocols) {
    const healthy = await db.$count(table,
      and(eq(table.status, 'healthy'), eq(table.protocol, protocol)));
    const reported = await db.$count(table,
      and(eq(table.status, 'reported'), eq(table.protocol, protocol)));
    lines.push(`• ${PROTOCOL_LABELS[protocol]}: ${healthy} سالم، ${reported} گزارش خرابی`);
  }
  const row = await db.select().from(settings)
    .where(eq(settings.key, `last_sync_${subsystem}`)).get();
  lines.push('', `🕒 آخرین به‌روزرسانی مخزن: ${row?.value || '—'}`);
  return lines.join('\n');
}

export async function historyText() {
  const rows = await db.select().from(operationLogs)
    .orderBy(desc(operationLogs.id)).limit(10).all();
  if (!rows.length) return '🗂 هنوز عملیاتی ثبت نشده است.';
  return ['🗂 تاریخچه عملیات:', '',
    ...rows.map((r) => `• ${clean(r.action)}${r.details ? ` — ${clean(r.details)}` : ''}`)].join('\n');
}

export async function setAdminState(adminId, state) {
  await kv.set(`adminstate:${adminId}`, state, { ttl: 3600 });
}
export async function getAdminState(adminId) {
  return kv.get(`adminstate:${adminId}`);
}
export async function clearAdminState(adminId) {
  await kv.delete(`adminstate:${adminId}`);
}

export async function setBlocked(telegramId, blocked) {
  await db.update(users).set({ blocked })
    .where(eq(users.telegramId, telegramId)).run();
}

// مدیریت کاربران: فهرست صفحه‌ای با دکمه مسدود/رفع مسدودی برای هر کاربر.
export async function usersPage(page) {
  const perPage = 8;
  const total = await safeCount(users);
  const blocked = await safeCount(users, eq(users.blocked, true));
  let rows = [];
  try {
    const all = await db.select().from(users).limit((page + 1) * perPage).all();
    rows = all.slice(page * perPage);
  } catch { rows = []; }
  const lines = [
    '👥 مدیریت کاربران', '',
    `کل کاربران: ${total} | مسدود: ${blocked}`, '',
  ];
  if (!rows.length) lines.push('کاربری ثبت نشده است.');
  for (const u of rows) {
    const name = clean(u.firstName || 'بدون نام');
    const uname = u.username ? ` @${clean(u.username)}` : '';
    const member = u.membershipStatus === 'member' ? '✅ عضو کانال' : '❔ عضویت نامشخص';
    lines.push(`${u.blocked ? '🚫' : '👤'} ${name}${uname}`);
    lines.push(`   آیدی: ${u.telegramId} | ${member}${u.blocked ? ' | مسدود' : ''}`);
  }
  const keyboard = rows
    .filter((u) => u.telegramId !== CONFIG.mainAdminId)
    .map((u) => [{
      text: u.blocked ? `✅ رفع مسدودی ${u.telegramId}` : `🚫 مسدود کردن ${u.telegramId}`,
      callback_data: `admin:toggle:${u.telegramId}:${page}`,
      style: u.blocked ? 'success' : 'danger',
    }]);
  const nav = [];
  if (page > 0) nav.push({ text: '⬅️ قبلی', callback_data: `admin:users:${page - 1}`, style: 'primary' });
  if ((page + 1) * perPage < total) nav.push({ text: 'بعدی ➡️', callback_data: `admin:users:${page + 1}`, style: 'primary' });
  if (nav.length) keyboard.push(nav);
  keyboard.push([{ text: '🛠 پنل مدیریت', callback_data: 'admin:panel' }]);
  return { text: lines.join('\n'), keyboard: { inline_keyboard: keyboard } };
}
