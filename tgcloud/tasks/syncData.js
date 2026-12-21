// تسک پس‌زمینه: هر ۱۵ دقیقه با Schedule اجرا می‌شود (tgcloud.jsonc).
import { syncAll } from '../lib/sync.js';

export default async function () {
  await syncAll();
}
