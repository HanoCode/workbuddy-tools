'use strict';
// health.js —— 健康巡检 + 积分查询（D0 数据面，daemon 直调官方 API）。
// 端点：积分 POST /v2/billing/meter/get-user-resource-summary（回退 get-user-resource / 无 v2 前缀），
// host 由账号令牌 JWT iss 决定（与 checkin.js 同语义）。
// 缓存：每 uid 5 分钟（README 0.1.0 里程碑决定）；巡检结果含令牌有效性（keyring 静默刷新链路）。
// 安全边界：只返回积分数值与状态，绝不返回令牌内容。
const path = require('node:path');
const { DATA_DIR, log } = require('./core.js');
const keyring = require('./keyring.js');

const CREDIT_TTL_MS = 5 * 60 * 1000;
const CREDIT_ENDPOINTS = [
  '/v2/billing/meter/get-user-resource-summary',
  '/v2/billing/meter/get-user-resource',
  '/billing/meter/get-user-resource',
];

// ---- 内存缓存：uid → { credits, checkedAt }（重启即失效，无害） ----
const creditCache = new Map(); // uid → { credits:{credits,creditUnlimited,segments}, at, error }
const healthCache = new Map(); // uid → { status, reason, checkedAt }

function peekCredits(uid) {
  const c = creditCache.get(uid);
  return c && Date.now() - c.at < CREDIT_TTL_MS ? c : null;
}
function peekHealth(uid) {
  return healthCache.get(uid) || null;
}

// 防御性解析。真实结构（2026-12-26 实测 /v2/billing/meter/get-user-resource）：
//   data.Response.Data.{TotalCount, TotalDosage, Accounts:[{CapacityRemain, CapacitySize,
//   CapacityUnit:'credits', PackageName, PackageCode, DeductionEndTime, Status}]}
// credits = Σ CapacityRemain；segments 按 DeductionEndTime 升序（先到期先用）。
// 同时保留旧字段名兜底（TotalCredits/creditSegments，官方漂移过命名）。
function parseCredits(data) {
  if (!data || typeof data !== 'object') return null;
  const num = (v) => { const n = typeof v === 'number' ? v : parseFloat(v); return Number.isFinite(n) ? n : null; };
  const d = data.Response && data.Response.Data ? data.Response.Data : data;
  const accounts = Array.isArray(d.Accounts) ? d.Accounts : null;
  if (accounts) {
    const segments = accounts
      .filter((a) => String(a.CapacityUnit || 'credits') === 'credits')
      .map((a) => ({
        remaining: num(a.CapacityRemain) ?? 0,
        total: num(a.CapacitySize) ?? 0,
        expiresAt: num(a.DeductionEndTime) ?? null,
        source: String(a.PackageName || a.PackageCode || ''),
        packageCode: String(a.PackageCode || ''),
      }))
      .filter((s) => s.remaining > 0)
      .sort((a, b) => (a.expiresAt || 0) - (b.expiresAt || 0));
    return {
      credits: segments.reduce((n, s) => n + s.remaining, 0),
      creditUnlimited: false,
      segments: segments.slice(0, 6),
      segmentTotal: segments.length,
    };
  }
  const credits = num(d.TotalCredits) ?? num(d.totalCredits) ?? num(d.credits) ?? num(d.credit);
  const unlimited = d.creditUnlimited === true || d.CreditUnlimited === true;
  const rawSegments = d.creditSegments || d.CreditSegments || d.CreditGroups || d.creditGroups || [];
  const segments = (Array.isArray(rawSegments) ? rawSegments : [])
    .map((s) => ({
      remaining: num(s.remaining) ?? 0,
      total: num(s.total) ?? 0,
      expiresAt: num(s.expiresAt) ?? null,
      source: String(s.source || s.name || ''),
    }))
    .filter((s) => s.total > 0)
    .sort((a, b) => (a.expiresAt || 0) - (b.expiresAt || 0));
  return { credits: credits ?? segments.reduce((n, s) => n + s.remaining, 0), creditUnlimited: unlimited, segments: segments.slice(0, 6) };
}

// 积分查询（带缓存）。失败抛错由调用方决定如何呈现。
async function fetchCredits(uid) {
  const cached = peekCredits(uid);
  if (cached) return { ...cached, cached: true }; // cached = { credits, creditUnlimited, segments, at }
  const token = await keyring.validTokenForUid(uid);
  if (!token) { const e = new Error('无可用令牌'); e.code = 'no_token'; throw e; }
  const host = keyring.jwtHost(token) || 'https://www.codebuddy.cn';
  let last = '';
  for (const endpoint of CREDIT_ENDPOINTS) {
    try {
      const r = await fetch(host + endpoint, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: '{}',
        signal: AbortSignal.timeout(12000),
      });
      if (r.status === 404 || r.status === 405) { last = `${r.status} ${endpoint}`; continue; }
      let j = null; try { j = await r.json(); } catch (_) {}
      const code = j && j.code;
      if (r.ok && code === 0) {
        const parsed = parseCredits(j.data);
        if (!parsed) { last = '响应缺积分字段'; continue; }
        const entry = { ...parsed, at: Date.now() };
        creditCache.set(uid, entry);
        return { ...parsed, cached: false };
      }
      if (r.status === 401 || code === 401 || /令牌|token|登录/i.test(String((j && (j.msg || j.message)) || ''))) {
        const e = new Error('令牌失效'); e.code = 'auth_failed'; throw e;
      }
      last = `${r.status} ${code ?? ''} ${String((j && (j.msg || j.message)) || '').slice(0, 60)}`;
    } catch (e) {
      if (e.code === 'auth_failed' || e.code === 'no_token') throw e;
      last = e.message;
    }
  }
  const err = new Error(last || '积分查询失败'); err.code = 'query_failed'; throw err;
}

// 单账号巡检：令牌（静默刷新链路）+ 积分。绝不抛出。
// 返回扁平超集（多消费方约定）：{ok, status, credits(number|null), creditUnlimited,
// segments, earliestExpiry, expired, reason, checkedAt}；credits 为 null 表示无限。
async function checkUid(uid) {
  const prev = healthCache.get(uid);
  try {
    const c = await fetchCredits(uid);
    const earliest = (c.segments && c.segments[0] && c.segments[0].expiresAt) || null;
    const entry = {
      ok: true, status: 'ok',
      credits: c.creditUnlimited ? null : c.credits,
      creditUnlimited: c.creditUnlimited === true,
      segments: c.segments || [],
      earliestExpiry: earliest,
      expired: false,
      checkedAt: Date.now(),
    };
    healthCache.set(uid, entry);
    return { uid, ...entry };
  } catch (e) {
    const status = e.code === 'auth_failed' || e.code === 'no_token' ? 'auth_failed' : 'error';
    const entry = {
      ok: false, status, reason: e.message, expired: status === 'auth_failed',
      credits: prev && typeof prev.credits === 'number' ? prev.credits : null,
      creditUnlimited: prev ? prev.creditUnlimited === true : false,
      segments: prev ? prev.segments : null,
      earliestExpiry: prev ? prev.earliestExpiry : null,
      checkedAt: Date.now(),
    };
    // 令牌失效才覆盖缓存状态；瞬时查询错误保留上次健康状态
    if (status === 'auth_failed' || !prev) healthCache.set(uid, entry);
    return { uid, ...entry };
  }
}

async function checkAll(uids) {
  const out = [];
  for (const uid of uids) {
    out.push(await checkUid(uid));
    await new Promise((r) => setTimeout(r, 300)); // 轻微间隔，降低请求特征
  }
  return out;
}

// 令牌域变化（OAuth 重新授权/切换）后使缓存失效，下次巡检按新令牌重探
function invalidate(uid) {
  if (uid) { creditCache.delete(uid); healthCache.delete(uid); }
  else { creditCache.clear(); healthCache.clear(); }
}
module.exports = { checkUid, checkAll, fetchCredits, peekCredits, peekHealth, parseCredits, invalidate };
