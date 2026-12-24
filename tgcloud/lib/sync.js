// همگام‌سازی ربات با مخزن گیت‌هاب: داده تست‌شده را می‌گیرد و در دیتابیس ذخیره می‌کند.
// اگر گرفتن داده خطا بدهد، داده سالم قبلی دست‌نخورده می‌ماند.
import { db, fetch } from 'sdk';
import { eq, ne, and, sql } from 'sdk/db';
import { telegramProxies, vpnConfigs, settings, collectionLogs } from '../schema.js';
import { CONFIG } from './config.js';

const SUBSYSTEMS = [
  { name: 'telegram', table: telegramProxies, file: 'telegram/telegram_stats.json' },
  { name: 'vpn', table: vpnConfigs, file: 'vpn/vpn_stats.json' },
];

async function syncSubsystem({ name, table, file }) {
  const res = await fetch(`${CONFIG.repoDataBaseUrl}/${file}`);
  if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
  const data = await res.json();
  const items = (data.items || []).filter((i) => i.hash && i.link && i.protocol);
  if (!items.length) throw new Error(`${name}: empty healthy list`);

  const now = new Date();
  // مواردی که دیگر در لیست سالم نیستند، از حالت سالم خارج می‌شوند (حذف نمی‌شوند).
  await db.update(table).set({ status: 'unknown', updatedAt: now })
    .where(and(eq(table.status, 'healthy'), ne(table.source, 'peweza-forward'))).run();

  for (let i = 0; i < items.length; i += 50) {
    const chunk = items.slice(i, i + 50).map((item) => ({
      protocol: item.protocol,
      link: item.link,
      hash: item.hash,
      server: item.server || null,
      port: item.port || null,
      source: item.source || null,
      status: 'healthy',
      latencyMs: item.latency_ms ?? null,
      lastTestedAt: item.tested_at ? new Date(item.tested_at) : now,
      lastHealthyAt: now,
      failureCount: 0,
      updatedAt: now,
    }));
    await db.insert(table).values(chunk).onConflictDoUpdate({
      target: table.hash,
      set: {
        protocol: sql`excluded.protocol`,
        link: sql`excluded.link`,
        server: sql`excluded.server`,
        port: sql`excluded.port`,
        source: sql`excluded.source`,
        status: 'healthy',
        latencyMs: sql`excluded.latency_ms`,
        lastTestedAt: sql`excluded.last_tested_at`,
        lastHealthyAt: sql`excluded.last_healthy_at`,
        failureCount: 0,
        updatedAt: sql`excluded.updated_at`,
      },
    }).run();
  }

  await db.insert(settings)
    .values({ key: `last_sync_${name}`, value: data.updated_at || now.toISOString(), updatedAt: now })
    .onConflictDoUpdate({ target: settings.key, set: { value: data.updated_at || now.toISOString(), updatedAt: now } })
    .run();
  await db.insert(collectionLogs).values({
    subsystem: name,
    startedAt: now,
    finishedAt: new Date(),
    status: 'success',
    published: items.length,
    avgLatencyMs: data.avg_latency_ms ?? null,
  }).run();
  return items.length;
}

export async function syncAll() {
  const results = {};
  for (const subsystem of SUBSYSTEMS) {
    try {
      results[subsystem.name] = await syncSubsystem(subsystem);
    } catch (e) {
      console.error('sync failed', subsystem.name, String(e?.message || e));
      results[subsystem.name] = 0;
      try {
        await db.insert(collectionLogs).values({
          subsystem: subsystem.name, status: 'error',
          error: String(e?.message || e).slice(0, 300),
        }).run();
      } catch (_) { /* لاگ خطا نباید همگام‌سازی را متوقف کند */ }
    }
  }
  console.log('sync done', results);
  return results;
}
