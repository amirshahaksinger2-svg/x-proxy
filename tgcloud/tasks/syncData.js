// تسک پس‌زمینه: هر ۱۵ دقیقه با Schedule اجرا می‌شود (tgcloud.jsonc).
import { syncAll } from '../lib/sync.js';
import { checkDelivered } from '../lib/delivered.js';

export default async function () {
  await syncAll();
  // اگر مورد تحویل‌شده‌ای از کار افتاده باشد، به کاربر اطلاع و جایگزین داده می‌شود.
  await checkDelivered();
}
