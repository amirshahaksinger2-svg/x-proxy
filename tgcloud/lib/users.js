// ثبت و به‌روزرسانی کاربر + محدودیت نرخ برای جلوگیری از اسپم.
import { db, cache } from 'sdk';
import { users, settings } from '../schema.js';
import { eq } from 'sdk/db';

export async function registerUser(from) {
  if (!from?.id) return;
  const now = new Date();
  await db.insert(users).values({
    telegramId: from.id,
    username: from.username || null,
    firstName: from.first_name || null,
    lastActivity: now,
  }).onConflictDoUpdate({
    target: users.telegramId,
    set: {
      username: from.username || null,
      firstName: from.first_name || null,
      lastActivity: now,
    },
  }).run();
}

export async function isRateLimited(userId) {
  try {
    const n = await cache.incr(`flood:${userId}`, 1, { ttl: 60 });
    return n > 30;
  } catch (_) {
    return false;
  }
}

// سهمیه روزانه: پروکسی تلگرام ۱۰، کانفیگ VPN ‏۳ — مالک نامحدود است.
import { kv } from 'sdk';
import { CONFIG } from './config.js';

export const DAILY_QUOTA = { telegram: 10, vpn: 3 };

// دوره سهمیه در دیتابیس نگه داشته می‌شود تا مالک هر وقت خواست با یک دکمه
// سهمیه همه کاربران را تازه کند (کلیدهای دوره قبلی دیگر خوانده نمی‌شوند).
async function quotaEpoch() {
  try {
    const row = await db.select().from(settings)
      .where(eq(settings.key, 'quota_epoch')).get();
    return row?.value || '0';
  } catch { return '0'; }
}

export async function resetAllQuotas() {
  const now = new Date();
  await db.insert(settings)
    .values({ key: 'quota_epoch', value: String(now.getTime()), updatedAt: now })
    .onConflictDoUpdate({ target: settings.key, set: { value: String(now.getTime()), updatedAt: now } })
    .run();
}

async function todayKey(subsystem, userId) {
  const day = new Date().toISOString().slice(0, 10);
  return `quota:${subsystem}:${userId}:${day}:${await quotaEpoch()}`;
}

export async function referralCount(userId) {
  return (await kv.get(`ref:count:${userId}`)) || 0;
}

// پاداش دعوت: هر دعوت ۳ پروکسی اضافه؛ هر ۲ دعوت ۱ کانفیگ اضافه.
export async function bonusTotal(subsystem, userId) {
  const n = await referralCount(userId);
  return subsystem === 'telegram' ? n * 3 : Math.floor(n / 2);
}

export async function quotaLeft(subsystem, userId) {
  if (userId === CONFIG.mainAdminId) return Infinity;
  const used = (await kv.get(await todayKey(subsystem, userId))) || 0;
  const dailyLeft = Math.max(0, DAILY_QUOTA[subsystem] - used);
  const bonusUsed = (await kv.get(`bonusused:${subsystem}:${userId}:${await quotaEpoch()}`)) || 0;
  const bonusLeft = Math.max(0, (await bonusTotal(subsystem, userId)) - bonusUsed);
  return dailyLeft + bonusLeft;
}

export async function useQuota(subsystem, userId) {
  if (userId === CONFIG.mainAdminId) return;
  const key = await todayKey(subsystem, userId);
  const used = (await kv.get(key)) || 0;
  if (used < DAILY_QUOTA[subsystem]) {
    await kv.set(key, used + 1, { ttl: 2 * 24 * 3600 });
  } else {
    const bkey = `bonusused:${subsystem}:${userId}:${await quotaEpoch()}`;
    await kv.set(bkey, ((await kv.get(bkey)) || 0) + 1);
  }
}

// ثبت دعوت: فقط اولین ورود کاربر جدید با لینک دعوت شمرده می‌شود.
export async function registerReferral(newUserId, inviterId) {
  if (!newUserId || !inviterId || newUserId === inviterId) return false;
  const existing = await kv.get(`ref:by:${newUserId}`);
  if (existing) return false;
  await kv.set(`ref:by:${newUserId}`, inviterId);
  const n = ((await kv.get(`ref:count:${inviterId}`)) || 0) + 1;
  await kv.set(`ref:count:${inviterId}`, n);
  return true;
}
