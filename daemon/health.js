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
const CREDIT_ENDPOINTS = require('./adapter.js').endpointsFor('credits');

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

// 防御性解析 + 官方响应契约诊断（纯函数，供 health 解析与 test/contract.test.js 共用）。
// 已观测两种形状（脱敏合成契约，不来自真实账号）：
//   A) accounts: Response.Data.Accounts[] → CapacityRemain / CapacitySize / DeductionEndTime /
//      PackageName / PackageCode / SubProductCode（2026-12-26 实测）
//   B) groups: CreditGroups[] / Packages[] → Kind / PackageCode / CycleRemainCapacity /
//      CycleTotalCapacity（官方漂移后的形状，2026-12-31 契约回归覆盖）
// 旧字段名（TotalCredits / creditSegments）仍走 B 分支兜底。
// 口径拆分（2026-12-28 实测）：客户端「积分余额」不含个人体验版包
// （SubProductCode=sp_tcaca_codebuddy_ide）；裂变/补偿 bonus 包计入余额。
//   credits      = billing Σ 全口径（调度/切号门槛沿用）
//   clientCredits= 客户端「积分余额」口径 = credits − trialCredits
//   trialCredits = 体验版包剩余；segments[].trial 标记体验版分段
const SEG_REMAIN = ['CapacityRemain', 'CycleRemainCapacity', 'cycleRemainCapacity', 'CycleRemain', 'remaining'];
const SEG_TOTAL = ['CapacitySize', 'CycleTotalCapacity', 'cycleTotalCapacity', 'CycleTotal', 'total'];
const SEG_EXPIRY = ['DeductionEndTime', 'expiresAt', 'expireAt', 'endTime', 'validUntil', 'ExpireTime'];
const SEG_CODE = ['PackageCode', 'packageCode', 'SubProductCode', 'Kind', 'kind'];
const SEG_NAME = ['PackageName', 'Source', 'source', 'name'];
// Kind 语义：plan_* / month* / subscription* 属月包清零；其余已知为活动/赠送/专属
const MONTHLY_KIND = /^(plan[_-]|month|monthly|subscription)/i;
const KNOWN_KIND = /^(plan[_-]|month|monthly|subscription|benefit|model_exclusive|campaign|gift|bonus|reward|promo|trial|free|base|pro)/i;

function contractNum(v) { const n = typeof v === 'number' ? v : parseFloat(v); return Number.isFinite(n) ? n : null; }
function contractField(o, names) {
  for (const n of names) if (o && o[n] !== undefined && o[n] !== null && o[n] !== '') return o[n];
  return undefined;
}
// 到期时间：Unix 秒/毫秒 / ISO 字符串统一为毫秒；无法解析返回 NaN（诊断项，不静默吞成 null）
function contractExpiry(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw === 'number') return raw < 1e11 ? raw * 1000 : raw;
  const s = String(raw).trim();
  // 纯数字字符串才是 Unix 时间戳；ISO 日期字符串必须先走 Date.parse
  if (/^\d+(\.\d+)?$/.test(s)) { const n = Number(s); return n < 1e11 ? n * 1000 : n; }
  const p = Date.parse(s);
  return Number.isFinite(p) ? p : NaN;
}

// 返回 { parsed, shape, unknownKinds, duplicated, malformed, negative, groups }
// diagnostics 只描述「形状是否可信」，不改变 parsed 的既有口径。
function parseCreditsContract(data) {
  const diagnostics = { shape: 'unknown', unknownKinds: [], duplicated: [], malformed: [], negative: [], groups: 0 };
  if (!data || typeof data !== 'object') return { parsed: null, ...diagnostics };
  const d = data.Response && data.Response.Data ? data.Response.Data : data;
  const accounts = Array.isArray(d.Accounts) ? d.Accounts : null;
  const rawSegments = accounts || (Array.isArray(d.CreditGroups) ? d.CreditGroups : null)
    || (Array.isArray(d.Packages) ? d.Packages : null)
    || (Array.isArray(d.creditSegments) ? d.creditSegments : null)
    || (Array.isArray(d.CreditSegments) ? d.CreditSegments : null)
    || (Array.isArray(d.creditGroups) ? d.creditGroups : null);
  diagnostics.shape = accounts ? 'accounts' : rawSegments ? 'groups' : 'scalar';
  const seen = new Set();
  const segments = [];
  for (const a of (rawSegments || [])) {
    if (!a || typeof a !== 'object') continue;
    if (accounts && String(a.CapacityUnit || 'credits') !== 'credits') continue;
    const code = String(contractField(a, SEG_CODE) || '');
    const source = String(contractField(a, SEG_NAME) || code || '');
    if (code && !KNOWN_KIND.test(code)) diagnostics.unknownKinds.push(code);
    if (code && seen.has(code)) diagnostics.duplicated.push(code);
    if (code) seen.add(code);
    const remaining = contractNum(contractField(a, SEG_REMAIN)) ?? 0;
    const total = contractNum(contractField(a, SEG_TOTAL)) ?? 0;
    const exp = contractExpiry(contractField(a, SEG_EXPIRY));
    if (Number.isNaN(exp)) diagnostics.malformed.push({ code, field: 'expiresAt' });
    if (remaining < 0 || total < 0) diagnostics.negative.push(code || source);
    segments.push({
      remaining, total,
      expiresAt: Number.isFinite(exp) ? exp : null,
      source, packageCode: code,
      trial: String(a.SubProductCode || '') === 'sp_tcaca_codebuddy_ide' || /体验版/.test(source),
    });
  }
  diagnostics.groups = segments.length;
  const usable = segments
    .filter((s) => accounts ? s.remaining > 0 : s.total > 0)
    .sort((a, b) => (a.expiresAt || 0) - (b.expiresAt || 0));
  const sum = usable.reduce((n, s) => n + s.remaining, 0);
  const trialCredits = usable.reduce((n, s) => n + (s.trial ? s.remaining : 0), 0);
  const scalar = contractNum(d.TotalCredits) ?? contractNum(d.totalCredits) ?? contractNum(d.credits) ?? contractNum(d.credit);
  const unlimited = d.creditUnlimited === true || d.CreditUnlimited === true;
  const total = accounts ? sum : (scalar ?? sum);
  const parsed = {
    credits: total,
    clientCredits: accounts ? total - trialCredits : total,
    trialCredits: accounts ? trialCredits : 0,
    creditUnlimited: unlimited,
    segments: usable.slice(0, 6),
    ...(accounts ? { segmentTotal: usable.length } : {}),
  };
  return { parsed, ...diagnostics };
}

function parseCredits(data) { return parseCreditsContract(data).parsed; }

// 积分查询（带缓存；force=true 跳过缓存强制回源，供面板刷新/打开面板使用）。
// 失败抛错由调用方决定如何呈现。
async function fetchCredits(uid, force = false) {
  const cached = force ? null : peekCredits(uid);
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
      // 失效判定收紧：裸含「token/登录」的普通错误消息（如 500 的 token service 报错）不再误判为 auth_failed
      // （误判会被缓存进健康态并驱动自动切号）
      if (r.status === 401 || code === 401 || /令牌(已)?(失效|过期|无效)|token.*(失效|过期|无效|invalid|expired|revoked)|未登录|not\s*logged\s*in/i.test(String((j && (j.msg || j.message)) || ''))) {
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
async function checkUid(uid, opts = {}) {
  const prev = healthCache.get(uid);
  try {
    const c = await fetchCredits(uid, opts.force === true);
    const earliest = (c.segments && c.segments[0] && c.segments[0].expiresAt) || null;
    const entry = {
      ok: true, status: 'ok',
      credits: c.creditUnlimited ? null : c.credits,
      clientCredits: c.creditUnlimited ? null : (typeof c.clientCredits === 'number' ? c.clientCredits : c.credits),
      trialCredits: c.trialCredits || 0,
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
      clientCredits: prev && typeof prev.clientCredits === 'number' ? prev.clientCredits : (prev && typeof prev.credits === 'number' ? prev.credits : null),
      trialCredits: prev ? (prev.trialCredits || 0) : 0,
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

async function checkAll(uids, opts = {}) {
  const out = [];
  for (const uid of uids) {
    out.push(await checkUid(uid, opts));
    await new Promise((r) => setTimeout(r, 300)); // 轻微间隔，降低请求特征
  }
  return out;
}

// 令牌域变化（OAuth 重新授权/切换）后使缓存失效，下次巡检按新令牌重探
function invalidate(uid) {
  if (uid) { creditCache.delete(uid); healthCache.delete(uid); }
  else { creditCache.clear(); healthCache.clear(); }
}
module.exports = { checkUid, checkAll, fetchCredits, peekCredits, peekHealth, parseCredits, parseCreditsContract, invalidate };
