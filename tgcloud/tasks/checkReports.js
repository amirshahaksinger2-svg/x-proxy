// تسک پس‌زمینه: هر دقیقه نتیجه تست گزارش‌های خرابی را از گیت‌هاب می‌گیرد.
import { checkPendingReports } from '../lib/reports.js';

export default async function () {
  await checkPendingReports();
}
