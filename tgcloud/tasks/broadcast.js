// پیام همگانی: دسته‌ای ارسال می‌شود و ادامه کار به اجرای بعدی سپرده می‌شود.
import { api, db, tasks } from 'sdk';
import { eq, gt, and, asc } from 'sdk/db';
import { users } from '../schema.js';

export default async function ({ text, cursor = 0 }, ctx) {
  const rows = await db.select().from(users)
    .where(and(eq(users.blocked, false), gt(users.telegramId, cursor)))
    .orderBy(asc(users.telegramId)).limit(25).all();
  for (const user of rows) {
    try {
      await api.sendMessage({ chat_id: user.telegramId, text });
    } catch (e) {
      if (e.parameters?.retry_after) {
        return tasks.enqueue(ctx.task.name, { text, cursor },
          { delay: e.parameters.retry_after });
      }
    }
    cursor = user.telegramId;
  }
  if (rows.length === 25) {
    await tasks.enqueue(ctx.task.name, { text, cursor });
  }
}
