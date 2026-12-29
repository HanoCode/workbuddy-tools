'use strict';
// credit-ledger.js —— 积分收支总账（本地余额快照比对，零网络额外调用、零归因）。
// 复用 health.js 的 5 分钟积分缓存：余额变化才记一条，并保留上次余额作为下次基线。
// 边界：余额变动也可能来自其他设备或官方活动，因此只记「总账 + 时间点」，绝不归因到某次签到/领奖。
const path = require('node:path');
const { DATA_DIR, atomicWrite, readJson, log } = require('./core.js');

const FILE = path.join(DATA_DIR, 'credit-ledger.json');
const KEEP_DAYS = 90;
const MAX_ENTRIES = 2000;

function read() { return readJson(FILE, {}) || {}; }
function write(s) { atomicWrite(FILE, JSON.stringify(s, null, 2), 0o600); }

function prune(s, now = Date.now()) {
  const cut = now - KEEP_DAYS * 86400 * 1000;
  s.entries = (Array.isArray(s.entries) ? s.entries : []).filter((e) => e && e.ts >= cut).slice(-MAX_ENTRIES);
  return s;
}

// uids: string[]；reason: 触发场景标签（仅作上下文，不作为变动归因）
async function record(uids = [], { reason = 'tick', health } = {}) {
  const h = health || require('./health.js');
  const s = prune(read());
  const entries = Array.isArray(s.entries) ? s.entries : [];
  const lastByUid = new Map();
  for (const e of entries) if (e && e.uid) lastByUid.set(e.uid, e.after);
  const now = Date.now();
  let added = 0;
  for (const uid of uids) {
    let credits;
    try {
      const c = await h.fetchCredits(uid);
      if (!c || c.creditUnlimited || typeof c.credits !== 'number' || !Number.isFinite(c.credits)) continue;
      credits = Math.round(c.credits * 100) / 100;
    } catch (_) { continue; }
    const before = lastByUid.has(uid) ? lastByUid.get(uid) : null;
    const delta = before === null ? 0 : Math.round((credits - before) * 100) / 100;
    if (before !== null && delta === 0) continue;
    entries.push({ ts: now, uid, before, after: credits, delta, reason: String(reason || 'tick').slice(0, 40) });
    lastByUid.set(uid, credits);
    added++;
  }
  if (added) {
    s.entries = entries.slice(-MAX_ENTRIES);
    s.at = now;
    write(s);
    log('ledger', `积分总账：新增 ${added} 条变动（仅记录余额差，不归因）`);
  }
  return { ok: true, at: now, added, total: s.entries.length };
}

function report({ uid, days = 30, limit = 200 } = {}) {
  const s = read();
  const span = Math.max(1, Math.min(KEEP_DAYS, Number(days) || 30)) * 86400 * 1000;
  const cut = Date.now() - span;
  const all = (Array.isArray(s.entries) ? s.entries : []).filter((e) => e && e.ts >= cut && (!uid || e.uid === uid));
  const byUid = {};
  for (const e of all) {
    const k = e.uid;
    if (!byUid[k]) byUid[k] = { uid: k, changes: 0, delta: 0, last: e.after };
    byUid[k].changes++;
    byUid[k].delta = Math.round((byUid[k].delta + (e.delta || 0)) * 100) / 100;
    byUid[k].last = e.after;
  }
  return {
    ok: true, at: Date.now(), days: span / 86400000,
    summary: { count: all.length, totalDelta: Math.round(all.reduce((n, e) => n + (e.delta || 0), 0) * 100) / 100, byUid: Object.values(byUid) },
    entries: all.slice(-Math.max(1, Math.min(1000, Number(limit) || 200))).reverse(),
  };
}

module.exports = { FILE, KEEP_DAYS, record, report, prune };
