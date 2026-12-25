import { api, db, tasks, kv } from 'sdk';
import { eq } from 'sdk/db';
import { mainMenu } from '../lib/menu.js';
import { registerUser, isRateLimited, registerReferral } from '../lib/users.js';
import { telegramProxies } from '../schema.js';
import {
  isAdmin, adminMenu, getAdminState, clearAdminState, setBlocked, logOperation,
} from '../lib/admin.js';
import { CONFIG } from '../lib/config.js';
import { setGhToken } from '../lib/reports.js';
import { handleForward } from '../lib/republish.js';

export default async function (message) {
  if (!message?.chat?.id) return;
  const text = (message.text || '').trim();
  await registerUser(message.from);
  const refMatch = /^\/start ref_(\d+)$/.exec(text);
  if (refMatch && message.from?.id) {
    const inviterId = Number(refMatch[1]);
    if (await registerReferral(message.from.id, inviterId)) {
      try {
        await api.sendMessage({
          chat_id: inviterId,
          text: '🎉 یک دوست با لینک دعوت تو وارد شد!\n۳ پروکسی اضافه گرفتی و به کانفیگ اضافه نزدیک‌تر شدی.',
        });
      } catch (_) { /* اطلاع‌رسانی نباید ورود کاربر را متوقف کند */ }
    }
  }
  if (await isRateLimited(message.from?.id)) return;

  if (await isAdmin(message.from?.id)) {
    // فوروارد از کانال دیگر: آیدی‌ها عوض و پیش‌نمایش انتشار نشان داده می‌شود.
    if (message.forward_origin || message.forward_from_chat || message.forward_date) {
      await handleForward(message);
      return;
    }
    const state = await getAdminState(message.from.id);
    if (state === 'broadcast' && Array.isArray(message.photo) && message.photo.length) {
      await clearAdminState(message.from.id);
      const photo = message.photo[message.photo.length - 1].file_id;
      const caption = (message.caption || '').trim();
      await tasks.enqueue('broadcast', { photo, caption });
      await logOperation(message.from.id, 'پیام همگانی تصویری', caption.slice(0, 100));
      await api.sendMessage({ chat_id: message.chat.id, text: '📢 پیام همگانی تصویری در صف ارسال قرار گرفت.', reply_markup: adminMenu() });
      return;
    }
    if (state === 'broadcast' && text && !text.startsWith('/')) {
      await clearAdminState(message.from.id);
      await tasks.enqueue('broadcast', { text });
      await logOperation(message.from.id, 'پیام همگانی', text.slice(0, 100));
      await api.sendMessage({ chat_id: message.chat.id, text: '📢 پیام همگانی در صف ارسال قرار گرفت.', reply_markup: adminMenu() });
      return;
    }
    if (state === 'ghtoken' && text && !text.startsWith('/')) {
      await clearAdminState(message.from.id);
      await setGhToken(text);
      try {
        await api.deleteMessage({ chat_id: message.chat.id, message_id: message.message_id });
      } catch { /* حذف پیام توکن اختیاری است */ }
      await api.sendMessage({ chat_id: message.chat.id, text: '🔑 توکن تست گزارش خرابی ذخیره شد ✅', reply_markup: adminMenu() });
      return;
    }
    if ((state === 'ban' || state === 'unban') && /^\d+$/.test(text)) {
      await clearAdminState(message.from.id);
      await setBlocked(Number(text), state === 'ban');
      await logOperation(message.from.id, state === 'ban' ? 'مسدود کردن کاربر' : 'رفع مسدودی', text);
      await api.sendMessage({ chat_id: message.chat.id, text: state === 'ban' ? '🚫 کاربر مسدود شد.' : '✅ مسدودی کاربر رفع شد.', reply_markup: adminMenu() });
      return;
    }
    if (state && state.startsWith('reply:') && text && !text.startsWith('/')) {
      await clearAdminState(message.from.id);
      const target = Number(state.split(':')[1]);
      try {
        await api.sendMessage({ chat_id: target, text: `🆘 پاسخ پشتیبانی X-Proxy:\n\n${text}` });
        await api.sendMessage({ chat_id: message.chat.id, text: '✅ پاسخ ارسال شد.', reply_markup: adminMenu() });
      } catch {
        await api.sendMessage({ chat_id: message.chat.id, text: '❌ ارسال پاسخ ممکن نشد؛ شاید کاربر ربات را مسدود کرده باشد.', reply_markup: adminMenu() });
      }
      return;
    }
    if (text === '/admin') {
      await api.sendMessage({ chat_id: message.chat.id, text: '🛠 پنل مدیریت X-Proxy', reply_markup: adminMenu() });
      return;
    }
  }

  // پیام پشتیبانی کاربر به مالک
  try {
    if (text && !text.startsWith('/') && message.from?.id !== CONFIG.mainAdminId
        && (await kv.get(`support:${message.from.id}`))) {
      await kv.delete(`support:${message.from.id}`);
      const u = message.from;
      const name = [u.first_name, u.last_name].filter(Boolean).join(' ') || '—';
      await api.sendMessage({
        chat_id: CONFIG.mainAdminId,
        text: `🆘 پیام پشتیبانی جدید\n\n👤 نام: ${name}\n🔖 نام کاربری: ${u.username ? '@' + u.username : 'ندارد'}\n🆔 آیدی عددی: ${u.id}\n\n💬 پیام:\n${text}`,
        reply_markup: { inline_keyboard: [[
          { text: '✍️ پاسخ دادن', callback_data: `support:reply:${u.id}`, style: 'success' },
        ]] },
      });
      await api.sendMessage({ chat_id: message.chat.id, text: '✅ پیامت به پشتیبانی رسید؛ جوابش همین‌جا برایت ارسال می‌شود.', reply_markup: mainMenu(false) });
      return;
    }
  } catch { /* پشتیبانی نباید ربات را متوقف کند */ }

  if (text === '/sync' && message.from?.id === CONFIG.mainAdminId) {
    await tasks.enqueue('syncData', {});
    await api.sendMessage({ chat_id: message.chat.id, text: 'همگام‌سازی شروع شد ✅' });
    return;
  }

  // اگر دیتابیس هنوز خالی است، اولین همگام‌سازی را همین حالا شروع کن.
  try {
    const count = await db.$count(telegramProxies, eq(telegramProxies.status, 'healthy'));
    if (count === 0) await tasks.enqueue('syncData', {});
  } catch (e) {
    console.error('empty-check failed', String(e?.message || e));
  }

  await api.sendMessage({
    chat_id: message.chat.id,
    text:
      'سلام 👋 به X-Proxy خوش آمدی.\n' +
      'پروکسی تلگرام و کانفیگ VPN رایگان و تست‌شده از اینجا می‌گیری.\n' +
      'همه موارد هر ۱۵ دقیقه دوباره تست می‌شوند و فقط سالم‌ها نمایش داده می‌شوند.',
    reply_markup: mainMenu(await isAdmin(message.from?.id)),
  });
}
