// تنظیمات مرکزی X-Proxy — نام کانال و ربات مستقل از هم قابل تغییرند.
export const CONFIG = {
  projectName: 'X-Proxy',
  botUsername: '@xconnectpro_bot',
  // کانال عضویت اجباری (بدون @ هم کار می‌کند؛ برای دکمه عضویت لازم است)
  requiredChannel: '@xentrapro',
  requiredChannelUrl: 'https://t.me/xentrapro',
  // مدیر اصلی
  mainAdminId: 738529336,
  // مخزن عمومی گیت‌هاب که خروجی تست‌شده را منتشر می‌کند.
  // بعد از ساخت مخزن در مرحله ۲ این مقدار پر می‌شود، مثال:
  // 'https://raw.githubusercontent.com/USERNAME/x-proxy/main/data'
  repoDataBaseUrl:
    'https://raw.githubusercontent.com/amirshahaksinger2-svg/x-proxy/main/data',
  refreshEveryMinutes: 15,
};
