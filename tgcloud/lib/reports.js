// گزارش خرابی با تست واقعی فوری در GitHub Actions:
// کاربر گزارش می‌دهد، ربات تست اختصاصی شروع می‌کند و فقط اگر مورد واقعاً
// خراب بود جایگزین رایگان می‌فرستد. توکن گیت‌هاب را مدیر اصلی یک بار در
// پنل مدیریت ذخیره می‌کند و در kv می‌ماند.
import { api, db, fetch, kv } from 'sdk';
import { eq, and, inArray } from 'sdk/db';
import { telegramProxies, vpnConfigs } from '../schema.js';
import { itemMenu, PROTOCOL_LABELS } from './menu.js';

const REPO = 'amirshahaksinger2-svg/x-proxy';
const TABLES = { telegram: telegramProxies, vpn: vpnConfigs };
const TIMEOUT_MS = 10 * 60 * 1000;

function b64(text) {
  const bytes = new TextEncoder().encode(text);
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i], b = bytes[i + 1] || 0, c = bytes[i + 2] || 0;
    out += chars[a >> 2] + chars[((a & 3) << 4) | (b >> 4)] +
      (i + 1 < bytes.length ? chars[((b & 15) << 2) | (c >> 6)] : '=') +
      (i + 2 < bytes.length ? chars[c & 63] : '=');
  }
  return out;
}

async function gh(path, options = {}) {
  const token = await kv.get('gh:token');
  if (!token) return null;
  return fetch(`https://api.github.com/repos/${REPO}${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'x-proxy-bot',
      ...(options.headers || {}),
    },
  });
}

export async function hasGhToken() {
  try { return !!(await kv.get('gh:token')); } catch { return false; }
}

export async function setGhToken(token) {
  await kv.set('gh:token', token.trim());
}

// شروع تست با محدودیت ضداسپم؛ نتیجه یکی از این‌هاست:
// started / pending / duplicate / daily / busy / failed
export async function startReportTest(userId, chatId, subsystem, item) {
  let pending = [];
  try { pending = (await kv.get('reports:pending')) || []; } catch { pending = []; }
  if (pending.some((r) => r.userId === userId && r.itemId === item.id && r.subsystem === subsystem)) {
    return 'duplicate';
  }
  if (pending.some((r) => r.userId === userId)) return 'pending';
  if (pending.length >= 20) return 'busy';
  const day = new Date().toISOString().slice(0, 10);
  const countKey = `reportcount:${userId}:${day}`;
  let count = 0;
  try { count = (await kv.get(countKey)) || 0; } catch { count = 0; }
  if (count >= 10) return 'daily';
  const requestId = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
  const res = await gh('/actions/workflows/test-reported.yml/dispatches', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ref: 'main',
      inputs: {
        request_id: requestId,
        subsystem,
        protocol: item.protocol,
        link_b64: b64(item.link),
      },
    }),
  });
  if (!res || !res.ok) return 'failed';
  pending.push({
    id: requestId, userId, chatId, subsystem,
    protocol: item.protocol, itemId: item.id, createdAt: Date.now(),
  });
  await kv.set('reports:pending', pending.slice(-100), { ttl: 3600 });
  try { await kv.set(countKey, count + 1, { ttl: 2 * 24 * 3600 }); } catch { /* شمارنده اختیاری است */ }
  return 'started';
}

async function sendReplacement(report) {
  const table = TABLES[report.subsystem];
  const conditions = [eq(table.status, 'healthy'), eq(table.protocol, report.protocol)];
  if (report.subsystem === 'telegram' && report.protocol === 'all') {
    conditions[1] = inArray(table.protocol, ['mtproto', 'socks5']);
  }
  const rows = await db.select().from(table).where(and(...conditions)).limit(500).all();
  const pool = rows.filter((r) => r.id !== report.itemId);
  const item = pool[Math.floor(Math.random() * pool.length)];
  if (!item) {
    await api.sendMessage({
      chat_id: report.chatId,
      text: '🚨 گزارشت بررسی شد و مورد واقعاً خراب بود و از لیست خارج شد. فعلاً جایگزین سالمی از همان نوع نیست؛ کمی بعد دوباره بگیر.',
    });
    return;
  }
  await api.sendMessage({
    chat_id: report.chatId,
    text: '🚨 گزارشت بررسی شد و مورد واقعاً خراب بود و از لیست خارج شد. جایگزین سالم و رایگان 👇\n\n' +
      `🔹 پروتکل: ${PROTOCOL_LABELS[item.protocol] || item.protocol}\n✅ وضعیت: سالم\n\nبرای کپی روی لینک بزن:\n\`${item.link}\``,
    parse_mode: 'Markdown',
    reply_markup: itemMenu(report.subsystem, item.protocol, 'random', item),
  });
}

// هر دقیقه با Schedule اجرا می‌شود و نتیجه تست‌های در حال انجام را چک می‌کند.
export async function checkPendingReports() {
  let pending = [];
  try { pending = (await kv.get('reports:pending')) || []; } catch { return; }
  if (!pending.length) return;
  const res = await gh('/actions/workflows/test-reported.yml/runs?per_page=30');
  if (!res || !res.ok) return;
  const data = await res.json();
  const runs = data.workflow_runs || [];
  const remaining = [];
  for (const report of pending) {
    const run = runs.find((r) => r.name === `test-report-${report.id}`);
    if (!run || run.status !== 'completed') {
      if (Date.now() - report.createdAt > TIMEOUT_MS) {
        await api.sendMessage({
          chat_id: report.chatId,
          text: '⏳ بررسی گزارشت طول کشید و نتیجه قطعی نشد. اگر مورد کار نمی‌کند، چند دقیقه دیگر دوباره گزارش بده.',
        }).catch(() => {});
      } else {
        remaining.push(report);
      }
      continue;
    }
    const jobsRes = await gh(`/actions/runs/${run.id}/jobs`);
    const jobs = jobsRes && jobsRes.ok ? (await jobsRes.json()).jobs || [] : [];
    const broken = jobs.some((j) => j.name === 'result-broken' && j.conclusion === 'success');
    const healthy = jobs.some((j) => j.name === 'result-healthy' && j.conclusion === 'success');
    const table = TABLES[report.subsystem];
    if (broken) {
      await db.update(table).set({ status: 'reported', updatedAt: new Date() })
        .where(eq(table.id, report.itemId)).run();
      await sendReplacement(report);
    } else if (healthy) {
      await api.sendMessage({
        chat_id: report.chatId,
        text: '✅ گزارشت بررسی و مورد دوباره تست شد؛ سالم است و کار می‌کند. اگر روی دستگاهت وصل نشد، یک بار برنامه را ببند و دوباره باز کن یا از «🔄 یکی دیگر» مورد تازه بگیر.',
      });
    } else {
      await api.sendMessage({
        chat_id: report.chatId,
        text: '⏳ بررسی گزارشت نتیجه قطعی نداد. اگر مورد کار نمی‌کند، چند دقیقه دیگر دوباره گزارش بده.',
      });
    }
  }
  await kv.set('reports:pending', remaining, { ttl: 3600 });
}
