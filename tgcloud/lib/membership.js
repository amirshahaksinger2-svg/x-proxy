// عضویت اجباری کانال: قبل از دادن پروکسی/کانفیگ بررسی می‌شود.
// اگر بررسی خطا بدهد، دسترسی باز نمی‌شود (fail-closed). مدیر اصلی معاف است.
import { api, db, cache } from 'sdk';
import { eq } from 'sdk/db';
import { users } from '../schema.js';
import { CONFIG } from './config.js';

export async function isMember(userId) {
  if (userId === CONFIG.mainAdminId) return true;
  try {
    const cached = await cache.get(`member:${userId}`);
    if (cached !== null) return cached === 1;
  } catch (_) { /* کش اختیاری است */ }
  let member = false;
  try {
    const result = await api.getChatMember({
      chat_id: CONFIG.requiredChannel,
      user_id: userId,
    });
    member = ['creator', 'administrator', 'member'].includes(result.status) ||
      (result.status === 'restricted' && result.is_member === true);
  } catch (e) {
    console.error('getChatMember failed', String(e?.description || e?.message || e));
    member = false;
  }
  try {
    await cache.set(`member:${userId}`, member ? 1 : 0, { ttl: member ? 300 : 30 });
  } catch (_) { /* کش اختیاری است */ }
  try {
    await db.update(users)
      .set({ membershipStatus: member ? 'member' : 'not_member' })
      .where(eq(users.telegramId, userId)).run();
  } catch (_) { /* ثبت وضعیت اختیاری است */ }
  return member;
}

export function joinPrompt() {
  return {
    text:
      '🔒 برای دریافت پروکسی و کانفیگ، اول عضو کانال ما شو:\n' +
      `${CONFIG.requiredChannel}\n\n` +
      'بعد از عضویت، دکمه «✅ عضو شدم» را بزن.',
    reply_markup: {
      inline_keyboard: [
        [{ text: '📢 عضویت در کانال', url: CONFIG.requiredChannelUrl, style: 'success' }],
        [{ text: '✅ عضو شدم، بررسی کن', callback_data: 'check:join', style: 'primary' }],
      ],
    },
  };
}
