'use strict';
// free-quota.js —— 限时免费模型按账号额度（只读）。
// 数据源全部来自官方只读接口，集中于 adapter.js：
//   1) GET  /v2/enterprises/personal/models → modelPromotions（限时免费活动）+ ModelRateLimitCap（免费/付费 ID 对照）+ models（名称）
//   2) POST /v2/chat/rate-limit/progress   → 按账号 model / percent（已用百分比）/ reset_at / status / shared_models
// 绝不调用 /authorize（带授权/切换副作用），绝不回传令牌，不造绝对次数/Token 数。
const fs = require('node:fs');
const path = require('node:path');
const core = require('./core.js');
const adapter = require('./adapter.js');

const STATE_FILE = path.join(core.DATA_DIR, 'free-quota-state.json');
const CATALOG_FILE = path.join(core.DATA_DIR, 'free-quota-catalog.json');
const DEFAULT_TTL = 5 * 60 * 1000;     // 额度快照 5 分钟
const CATALOG_TTL = 60 * 60 * 1000;    // 活动目录 1 小时
const RESET_GRACE_MS = 10 * 60 * 1000; // 重置点已过的宽限窗：窗内快照按短 TTL 自愈重查
const RESET_TTL = 60 * 1000;           // 宽限窗内的快照 TTL
const BATCH_SIZE = 20;

// C 兜底：官方产品配置端点改版/暂不可用时仍能查询已知限时免费模型
const FALLBACK_IDS = ['hy4.1-flash', 'hy4flash-free', 'hy4flash', 'deepseek-v4.1-flash'];
const FALLBACK_NAMES = {
  'hy4.1-flash': 'Hy4.1 flash',
  'hy4flash-free': 'Hy4 flash',
  'hy4flash': 'Hy4 flash',
  'deepseek-v4.1-flash': 'DeepSeek V4.1 Flash',
};

let mem = null;
let memCatalog = null;
let inFlight = null;
let catalogFlight = null;

function clampNum(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

// reset_at 可能是 Unix 秒或毫秒（也防御性兼容 ISO 字符串），统一归一化为毫秒；0 表示无重置周期
function normalizeReset(raw) {
  if (typeof raw === 'string' && raw.trim()) { const p = Date.parse(raw.trim()); if (Number.isFinite(p)) return p; }
  const n = clampNum(raw, 0);
  if (n <= 0) return 0;
  return n < 1e11 ? n * 1000 : n;
}

// 从官方产品配置解析「限时免费」活动与候选模型 ID
function parseCatalog(data) {
  const d = data && data.data !== undefined ? data.data : data;
  if (!d || typeof d !== 'object') return null;
  const nameById = {};
  for (const m of (Array.isArray(d.models) ? d.models : [])) {
    if (m && m.id) nameById[m.id] = m.name || m.id;
  }
  const promotions = [];
  const ids = new Set();
  for (const p of (Array.isArray(d.modelPromotions) ? d.modelPromotions : [])) {
    if (!p || p.enabled === false) continue;
    const badge = p.badge || {};
    const label = String(badge.label || '');
    const isFree = /限时免费|免费|free/i.test(label) || p.kind === 'discount' || /free/i.test(String(p.id || ''));
    if (!isFree) continue;
    const sched = p.schedule || {};
    const hover = p.hover || {};
    const promo = {
      id: String(p.id || ''),
      label: label || '限时免费',
      text: String(hover.textZh || hover.text || '').slice(0, 200),
      validFrom: String(sched.validFrom || ''),
      validUntil: String(sched.validUntil || ''),
      end: ((p.matchers || []).find((x) => x && x.date_range) || {}).date_range?.end || '',
      start: ((p.matchers || []).find((x) => x && x.date_range) || {}).date_range?.start || '',
      modelIds: (Array.isArray(p.modelIds) ? p.modelIds : []).filter((x) => typeof x === 'string' && x),
    };
    promotions.push(promo);
    promo.modelIds.forEach((id) => ids.add(id));
  }
  const caps = [];
  const lines = (((d.productFeaturesConfig || {}).ModelRateLimitCap || {}).lines || []);
  for (const l of lines) {
    if (!l || typeof l !== 'object') continue;
    const cap = {
      displayName: String(l.displayName || ''),
      freeId: String(l.freeId || ''),
      paidId: String(l.paidId || ''),
      allowPaidSwitch: l.allowPaidSwitch !== false,
    };
    caps.push(cap);
    if (cap.freeId) ids.add(cap.freeId);
    if (cap.paidId) nameById[cap.paidId] = cap.displayName || nameById[cap.paidId] || cap.paidId;
    if (cap.freeId) nameById[cap.freeId] = cap.displayName || nameById[cap.freeId] || cap.freeId;
  }
  const modelIds = [...ids].slice(0, 40);
  if (!modelIds.length) return null;
  return { at: Date.now(), modelIds, promotions, caps, nameById, source: 'official' };
}

function fallbackCatalog() {
  const nameById = {};
  for (const id of FALLBACK_IDS) nameById[id] = FALLBACK_NAMES[id] || id;
  return { at: Date.now(), modelIds: [...FALLBACK_IDS], promotions: [], caps: [], nameById, source: 'fallback' };
}

async function catalog({ refresh = false } = {}) {
  if (!refresh && memCatalog && Date.now() - memCatalog.at < CATALOG_TTL) return memCatalog;
  if (!refresh) {
    const disk = core.readJson(CATALOG_FILE, null);
    if (disk && disk.at && Date.now() - disk.at < CATALOG_TTL && Array.isArray(disk.modelIds) && disk.modelIds.length) {
      memCatalog = disk;
      return disk;
    }
  }
  if (catalogFlight) return catalogFlight;
  catalogFlight = (async () => {
    const pool = require('./pool.js');
    const accounts = pool.listAccounts().filter((a) => !a.missing);
    let result = null;
    for (const a of accounts) {
      const r = await adapter.officialJson({ uid: a.uid, endpoint: 'personalModels', headers: adapter.CLIENT_UA, timeoutMs: 10000 });
      if (!r.ok) continue;
      result = parseCatalog(r);
      if (result) break;
    }
    if (!result) result = fallbackCatalog();
    memCatalog = result;
    try { core.atomicWrite(CATALOG_FILE, JSON.stringify(result, null, 2)); } catch (_) {}
    core.log('free-quota', `活动模型目录：${result.source} · ${result.modelIds.length} 个候选 · ${result.promotions.length} 个活动`);
    return result;
  })().finally(() => { catalogFlight = null; });
  return catalogFlight;
}

// 查询单个账号的只读进度；批次 ≤20
async function queryUid(uid, modelIds, cat) {
  const out = { uid, ok: false, models: [], authFailed: false, error: '' };
  const ids = (modelIds || []).slice(0, 60);
  if (!ids.length) { out.error = '无待查询模型'; return out; }
  for (let i = 0; i < ids.length; i += BATCH_SIZE) {
    const r = await adapter.officialJson({
      uid,
      method: 'POST',
      endpoint: 'freeQuotaProgress',
      headers: adapter.CLIENT_UA,
      body: { models: ids.slice(i, i + BATCH_SIZE) },
      timeoutMs: 10000,
    });
    if (!r.ok) {
      out.authFailed = !!r.authFailed;
      out.error = r.error || '查询失败';
      // 已成功批次保留结果（partial），不再因后续批次失败丢弃整账号数据
      if (out.models.length) { out.ok = true; out.partial = true; out.error = `${out.error}（后续批次失败，仅返回已获取 ${out.models.length} 行）`; }
      return out;
    }
    const rows = (r.data && Array.isArray(r.data.models)) ? r.data.models : [];
    for (const row of rows) {
      if (!row || !row.model) continue;
      const percent = Math.max(0, Math.min(100, clampNum(row.percent)));
      const promo = (cat.promotions || []).find((p) => (p.modelIds || []).includes(row.model)) || null;
      out.models.push({
        model: String(row.model),
        name: (cat.nameById || {})[row.model] || FALLBACK_NAMES[row.model] || String(row.model),
        percent,                                  // 已用百分比
        remaining: Math.round((100 - percent) * 10) / 10, // 剩余百分比
        resetAt: normalizeReset(row.reset_at),
        status: String(row.status || 'normal'),
        sharedModels: Array.isArray(row.shared_models) ? row.shared_models.slice(0, 8) : [],
        promotion: promo ? { id: promo.id, label: promo.label, validUntil: promo.validUntil || promo.end, text: promo.text } : null,
      });
    }
    out.ok = true;
  }
  return out;
}

function summarize(accounts) {
  const s = { total: 0, active: 0, exhausted: 0, authFailed: 0 };
  for (const a of accounts) {
    if (a.authFailed) { s.authFailed++; continue; }
    if (!a.ok) continue;
    s.total += a.models.length;
    for (const m of a.models) {
      if (m.status === 'exhausted' || m.remaining <= 0) s.exhausted++;
      else s.active++;
    }
  }
  return s;
}

// 缓存里存在「剩余为 0 且重置点刚过」的模型 → 快照大概率过期（官方侧已恢复但未重查），
// 用短 TTL 触发一次自愈重查；宽限窗外回到正常节拍，避免服务端长期滞后时打高频查询
function hasFreshlyPassedReset(snap) {
  if (!snap || !Array.isArray(snap.accounts)) return false;
  const t = Date.now();
  return snap.accounts.some((a) => a && a.ok && (a.models || []).some((m) => m && m.remaining <= 0 && m.resetAt && m.resetAt <= t && t - m.resetAt < RESET_GRACE_MS));
}

async function snapshot({ refresh = false, ttlMs = DEFAULT_TTL, uid = null } = {}) {
  const effTtl = (!refresh && hasFreshlyPassedReset(mem)) ? Math.min(ttlMs, RESET_TTL) : ttlMs;
  const fresh = mem && Date.now() - mem.at < effTtl;
  if (uid) {
    if (fresh && !refresh) {
      const hit = (mem.accounts || []).find((a) => a.uid === uid);
      if (hit) return { ok: true, cached: true, uid, account: hit };
    }
    const cat = await catalog({ refresh });
    const pool = require('./pool.js');
    const a = pool.listAccounts().find((x) => x.uid === uid && !x.missing && x.enabled !== false);
    if (!a) return { ok: false, error: '账号不存在或已停用', uid, account: null };
    const r = await queryUid(uid, cat.modelIds, cat);
    return { ok: true, cached: false, uid, account: Object.assign({ uid, nickname: a.nickname, isCurrent: a.isCurrent }, r) };
  }
  if (!refresh && fresh) return Object.assign({}, mem, { cached: true });
  if (inFlight) return inFlight;
  inFlight = (async () => {
    const cat = await catalog({ refresh });
    const pool = require('./pool.js');
    const all = pool.listAccounts().filter((a) => !a.missing && a.enabled !== false);
    const list = uid ? all.filter((a) => a.uid === uid) : all;
    const accounts = [];
    // 并发上限 3，降低限流风险
    const queue = list.slice();
    const workers = Array.from({ length: Math.min(3, queue.length) }, async () => {
      while (queue.length) {
        const a = queue.shift();
        const r = await queryUid(a.uid, cat.modelIds, cat);
        accounts.push({ uid: a.uid, nickname: a.nickname, isCurrent: a.isCurrent, ok: r.ok, authFailed: r.authFailed, error: r.error, models: r.models });
      }
    });
    await Promise.all(workers);
    const order = new Map(list.map((a, i) => [a.uid, i]));
    accounts.sort((a, b) => (order.get(a.uid) ?? 99) - (order.get(b.uid) ?? 99));

    const out = {
      ok: true,
      at: Date.now(),
      cached: false,
      source: cat.source,
      catalog: {
        promotions: cat.promotions,
        caps: cat.caps,
        modelIds: cat.modelIds,
      },
      accounts,
      summary: summarize(accounts),
    };
    mem = out;
    try { core.atomicWrite(STATE_FILE, JSON.stringify(out, null, 2)); } catch (_) {}
    return out;
  })().finally(() => { inFlight = null; });
  return inFlight;
}

module.exports = { snapshot, catalog, parseCatalog, queryUid, summarize, normalizeReset, STATE_FILE, DEFAULT_TTL };
