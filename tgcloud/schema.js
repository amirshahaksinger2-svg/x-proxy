// دیتابیس X-Proxy — جدول‌ها طبق مشخصات پروژه.
// نکته: پلتفرم Serverless کلید خارجی ندارد؛ ارتباط‌ها با ستون معمولی و در کد مدیریت می‌شوند.
import { table, integer, text, boolean, index, sql } from 'sdk/db';

// کاربران ربات — هرگز در به‌روزرسانی‌ها حذف نمی‌شوند.
export const users = table('users', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  telegramId: integer('telegram_id').unique().notNull(),
  username: text('username'),
  firstName: text('first_name'),
  joinDate: integer('join_date', { mode: 'timestamp' }).default(sql`(unixepoch())`),
  lastActivity: integer('last_activity', { mode: 'timestamp' }).default(sql`(unixepoch())`),
  membershipStatus: text('membership_status').default('unknown'),
  blocked: boolean('blocked').default(false),
}, (t) => ({
  lastActivityIdx: index('idx_users_last_activity').on(t.lastActivity),
}));

// ادمین‌ها — ادمین اصلی در تنظیمات مرکزی (lib/config.js) مشخص است.
export const admins = table('admins', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  telegramId: integer('telegram_id').unique().notNull(),
  role: text('role').default('admin'),
  addedBy: integer('added_by'),
  createdAt: integer('created_at', { mode: 'timestamp' }).default(sql`(unixepoch())`),
});

// پروکسی‌های تلگرام: MTProto / SOCKS5 / HTTP / HTTPS
export const telegramProxies = table('telegram_proxies', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  protocol: text('protocol').notNull(),
  link: text('link').notNull(),
  hash: text('hash').unique().notNull(),
  server: text('server'),
  port: integer('port'),
  source: text('source'),
  status: text('status').default('unknown'),
  latencyMs: integer('latency_ms'),
  firstSeenAt: integer('first_seen_at', { mode: 'timestamp' }).default(sql`(unixepoch())`),
  lastTestedAt: integer('last_tested_at', { mode: 'timestamp' }),
  lastHealthyAt: integer('last_healthy_at', { mode: 'timestamp' }),
  failureCount: integer('failure_count').default(0),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).default(sql`(unixepoch())`),
}, (t) => ({
  protocolStatusIdx: index('idx_tg_proxies_protocol_status').on(t.protocol, t.status),
  statusLatencyIdx: index('idx_tg_proxies_status_latency').on(t.status, t.latencyMs),
}));

// کانفیگ‌های VPN: VLESS / VMess / Trojan / Shadowsocks / Hysteria2
export const vpnConfigs = table('vpn_configs', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  protocol: text('protocol').notNull(),
  link: text('link').notNull(),
  hash: text('hash').unique().notNull(),
  server: text('server'),
  port: integer('port'),
  source: text('source'),
  status: text('status').default('unknown'),
  latencyMs: integer('latency_ms'),
  firstSeenAt: integer('first_seen_at', { mode: 'timestamp' }).default(sql`(unixepoch())`),
  lastTestedAt: integer('last_tested_at', { mode: 'timestamp' }),
  lastHealthyAt: integer('last_healthy_at', { mode: 'timestamp' }),
  failureCount: integer('failure_count').default(0),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).default(sql`(unixepoch())`),
}, (t) => ({
  protocolStatusIdx: index('idx_vpn_configs_protocol_status').on(t.protocol, t.status),
  statusLatencyIdx: index('idx_vpn_configs_status_latency').on(t.status, t.latencyMs),
}));

// منابع جمع‌آوری — از پنل ادمین قابل مدیریت‌اند.
export const sources = table('sources', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  subsystem: text('subsystem').notNull(),
  protocol: text('protocol'),
  url: text('url').unique().notNull(),
  enabled: boolean('enabled').default(true),
  lastCheckedAt: integer('last_checked_at', { mode: 'timestamp' }),
  lastError: text('last_error'),
  createdAt: integer('created_at', { mode: 'timestamp' }).default(sql`(unixepoch())`),
}, (t) => ({
  subsystemIdx: index('idx_sources_subsystem').on(t.subsystem, t.enabled),
}));

// گزارش هر اجرای جمع‌آوری و تست — برای هر زیرسیستم جداگانه.
export const collectionLogs = table('collection_logs', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  subsystem: text('subsystem').notNull(),
  startedAt: integer('started_at', { mode: 'timestamp' }),
  finishedAt: integer('finished_at', { mode: 'timestamp' }),
  status: text('status').default('running'),
  sourcesChecked: integer('sources_checked').default(0),
  collected: integer('collected').default(0),
  duplicates: integer('duplicates').default(0),
  success: integer('success').default(0),
  failed: integer('failed').default(0),
  unknown: integer('unknown').default(0),
  published: integer('published').default(0),
  avgLatencyMs: integer('avg_latency_ms'),
  error: text('error'),
}, (t) => ({
  subsystemStartedIdx: index('idx_collection_logs_subsystem_started').on(t.subsystem, t.startedAt),
}));

// تنظیمات قابل تغییر از پنل ادمین (مثل دوره به‌روزرسانی).
export const settings = table('settings', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  key: text('key').unique().notNull(),
  value: text('value'),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).default(sql`(unixepoch())`),
});

// تاریخچه عملیات ادمین.
export const operationLogs = table('operation_logs', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  adminTelegramId: integer('admin_telegram_id'),
  action: text('action').notNull(),
  details: text('details'),
  createdAt: integer('created_at', { mode: 'timestamp' }).default(sql`(unixepoch())`),
}, (t) => ({
  createdIdx: index('idx_operation_logs_created').on(t.createdAt),
}));
