'use strict';
// expiry.js —— 积分到期分桶聚合（纯读健康缓存，零网络、零凭据）。
// 按到期自然日聚合所有账号的临期积分包，区分「月包清零」与「活动/赠送到期」。
const { readJson } = require('./core.js');

const DAY_MS = 86400 * 1000;
const MONTHLY_RE = /month|monthly|包月|月度|月卡|30d|30天/i;
// CreditGroups 形状的 Kind 语义：plan_* / month* / subscription* 属月包清零，
// 其余（benefit / model_exclusive / campaign …）属活动/赠送。与 health.MONTHLY_KIND 同口径。
const KIND_MONTHLY = /^(plan[_-]|month|monthly|subscription)/i;

function classifySegment(s) {
  const text = `${s && (s.packageCode || s.source || '')}`;
  return (MONTHLY_RE.test(text) || KIND_MONTHLY.test(text)) ? 'monthly' : 'campaign';
}

function dayKey(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// accounts: pool.listAccounts() 输出；healthCache 由 health.js 填充
function buckets(accounts = [], { days = 7, now = Date.now(), health } = {}) {
  const h = health || require('./health.js');
  const horizon = now + Math.max(1, Math.min(90, Number(days) || 7)) * DAY_MS;
  const map = new Map();
  for (const a of accounts) {
    if (a.missing) continue;
    const rec = h.peekHealth(a.uid);
    if (!rec || !Array.isArray(rec.segments)) continue;
    for (const s of rec.segments) {
      if (!s || !(s.remaining > 0) || !s.expiresAt) continue;
      const exp = Number(s.expiresAt);
      if (!(exp > now && exp <= horizon)) continue;
      const key = dayKey(exp);
      const monthly = classifySegment(s);
      if (!map.has(key)) map.set(key, { date: key, expiresAt: exp, remaining: 0, monthly: 0, campaign: 0, accounts: [] });
      const b = map.get(key);
      b.remaining += s.remaining;
      if (monthly === 'monthly') b.monthly += s.remaining;
      else b.campaign += s.remaining;
      b.accounts.push({ uid: a.uid, nickname: a.nickname, remaining: s.remaining, monthly: monthly === 'monthly' });
      if (exp < b.expiresAt) b.expiresAt = exp;
    }
  }
  const list = [...map.values()].sort((x, y) => x.expiresAt - y.expiresAt);
  const uids = new Set();
  for (const b of list) for (const x of b.accounts) uids.add(x.uid);
  return {
    ok: true, at: now, days: Math.max(1, Math.min(90, Number(days) || 7)),
    buckets: list,
    total: list.reduce((n, b) => n + b.remaining, 0),
    accountCount: uids.size,
  };
}

// 面板/待办概览可读的纯离线版本（读 health 缓存，不发任何请求）
function fromCache(accounts = [], opts = {}) {
  return buckets(accounts, opts);
}

module.exports = { classifySegment, buckets, fromCache, dayKey };
