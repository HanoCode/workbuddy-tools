'use strict';
// token-keepalive.js —— 令牌主动保活（原版 token-refresh.js 语义的调度层）。
// 策略：每轮巡检所有启用账号，剩余有效期 < 阈值（默认 12h）或已过期 → 立即刷新并落盘（原信封重加密）。
// 优点：把"令牌失效 → 重新登录"前置为"到期前静默续期"；刷新失败（refresh 失效）在状态里暴露，供面板提示重登。
// 安全边界：只输出有效期/成功与否，不输出令牌内容。
const path = require('node:path');
const { DATA_DIR, atomicWrite, readJson, log, withUidLock } = require('./core.js');
const pool = require('./pool.js');
const keyring = require('./keyring.js');

const STATE_FILE = path.join(DATA_DIR, 'token-keepalive-state.json');
const DEFAULT_THRESHOLD_HOURS = 12;
const MIN_INTERVAL_MIN = 30;      // 同一账号两次刷新最小间隔（分钟）——防刷新风暴
const STATE_KEEP = 100;

function stateRead() { return readJson(STATE_FILE, {}) || {}; }
function stateSave(s) { atomicWrite(STATE_FILE, JSON.stringify(s, null, 2), 0o600); }

// 单账号检查/刷新；返回 {uid, action:'refreshed'|'fresh'|'no-token'|'auth-failed'|'failed', expiresAt, error}
async function ensureUidInner(uid, { thresholdMs, force = false, minIntervalMs = 0 } = {}) {
  const th = Number.isFinite(thresholdMs) ? thresholdMs : DEFAULT_THRESHOLD_HOURS * 3600 * 1000;
  const st = stateRead();
  const rec = (st.accounts || {})[uid] || {};
  const now = Date.now();
  if (!force && rec.lastAttemptAt && now - rec.lastAttemptAt < minIntervalMs) return { uid, action: 'throttled', expiresAt: rec.expiresAt || null };
  const status = keyring.tokenStatus(uid);
  if (!status) {
    st.accounts = st.accounts || {};
    st.accounts[uid] = { ...rec, uid, lastCheckAt: now, ok: false, error: '无备份凭据' };
    stateSave(st);
    return { uid, action: 'no-token' };
  }
  // 令牌失效粘连：401/吊销后凭据文件未变（用户未重新登录）期间不再反复提交已失效的 refresh token，
  // 避免无退避的重试风暴与服务端 rotation-reuse 风控；用户重新登录后文件签名变化自动解除。
  const sig = keyring.authFileSig ? keyring.authFileSig(uid) : null;
  if (!force && rec.authFailed === true && sig && rec.authFailedSig === sig) {
    return { uid, action: 'auth-failed', expiresAt: rec.expiresAt || null, error: '令牌已失效（需重新登录）' };
  }
  const exp = status.expiresAt;
  // 服务端限流等待截止：该账号仍有未到期的 6000/6004 台账时，截止前不提交刷新（跨进程共享）
  if (!force) {
    try {
      const rl = require('./ratelimit.js').list({ uid, activeOnly: true });
      const resetAt = Math.max(0, ...(rl.items || []).filter((r) => r.resetAt && r.resetAt > now).map((r) => r.resetAt));
      if (resetAt > now) return { uid, action: 'rate-limited', resetAt, expiresAt: rec.expiresAt || exp || null };
    } catch (_) {}
  }
  // 自适应续期窗口：窗口起点 = exp - min(阈值, (exp - 上次成功刷新)/5)，避免刚刷新后又被固定阈值提前拉起
  const span = exp && rec.lastRefreshAt && exp > rec.lastRefreshAt ? Math.floor((exp - rec.lastRefreshAt) / 5) : Infinity;
  const effectiveMs = Math.min(th, Math.max(30 * 60 * 1000, span));
  const need = force || !exp || exp - now < effectiveMs || exp <= now;
  if (!need) {
    st.accounts = st.accounts || {};
    st.accounts[uid] = { ...rec, uid, expiresAt: exp, lastCheckAt: now, lastOkAt: rec.lastOkAt || now, ok: true, authFailed: false, error: null };
    stateSave(st);
    return { uid, action: 'fresh', expiresAt: exp };
  }
  if (!status.hasRefresh) {
    st.accounts[uid] = { ...rec, uid, expiresAt: exp, lastCheckAt: now, ok: false, error: '无 refresh token（需重新登录）' };
    stateSave(st);
    return { uid, action: 'failed', error: '无 refresh token（需重新登录）' };
  }
  const r = await keyring.refreshUid(uid, { reason: 'keepalive' });
  st.accounts = st.accounts || {};
  if (r.ok) {
    st.accounts[uid] = { uid, expiresAt: r.expiresAt, lastCheckAt: now, lastAttemptAt: now, lastOkAt: now, lastRefreshAt: now, ok: true, authFailed: false, authFailedSig: null, refreshed: true, persisted: !!r.persisted, error: null };
    stateSave(st);
    return { uid, action: 'refreshed', expiresAt: r.expiresAt, persisted: !!r.persisted };
  }
  st.accounts[uid] = { ...rec, uid, expiresAt: exp || null, lastCheckAt: now, lastAttemptAt: now, ok: false, lastOkAt: rec.lastOkAt || null, authFailed: r.authFailed === true, authFailedSig: r.authFailed === true ? (sig || null) : (rec.authFailedSig || null), error: r.error || '刷新失败' };
  stateSave(st);
  return { uid, action: r.authFailed ? 'auth-failed' : 'failed', error: r.error || '刷新失败' };
}

// per-uid 互斥：同一账号的保活刷新与其它账号操作串行
function ensureUid(uid, opts) { return withUidLock(uid, () => ensureUidInner(uid, opts || {})); }

// 一轮保活：所有启用且未缺失的账号（sticky 优先）
async function runOnce({ thresholdHours = DEFAULT_THRESHOLD_HOURS, force = false } = {}) {
  const accounts = pool.listAccounts().filter((a) => a.enabled !== false && !a.missing);
  accounts.sort((a, b) => (b.sticky === true) - (a.sticky === true));
  const th = Math.max(1, Math.min(48, Number(thresholdHours) || DEFAULT_THRESHOLD_HOURS)) * 3600 * 1000;
  const results = [];
  for (const a of accounts) {
    try { results.push(await ensureUid(a.uid, { thresholdMs: th, force, minIntervalMs: force ? 0 : MIN_INTERVAL_MIN * 60 * 1000 })); }
    catch (e) { results.push({ uid: a.uid, action: 'failed', error: e.message }); }
    await new Promise((x) => setTimeout(x, 150));
  }
  const st = stateRead();
  st.lastRun = Date.now();
  st.lastSummary = {
    total: results.length,
    refreshed: results.filter((r) => r.action === 'refreshed').length,
    fresh: results.filter((r) => r.action === 'fresh').length,
    authFailed: results.filter((r) => r.action === 'auth-failed').length,
    rateLimited: results.filter((r) => r.action === 'rate-limited').length,
    failed: results.filter((r) => r.action === 'failed' || r.action === 'no-token').length,
  };
  stateSave(st);
  if (st.lastSummary.refreshed || st.lastSummary.failed) log('tokkeep', `令牌保活：刷新 ${st.lastSummary.refreshed} · 有效 ${st.lastSummary.fresh} · 失败 ${st.lastSummary.failed}/${st.lastSummary.total}`);
  return { ok: true, at: st.lastRun, summary: st.lastSummary, results };
}

// 状态（不含令牌）：每账号剩余有效期与最近刷新结果
function status() {
  const st = stateRead();
  const byUid = {};
  for (const a of pool.listAccounts()) {
    const rec = (st.accounts || {})[a.uid] || {};
    const live = keyring.tokenStatus(a.uid);
    const expiresAt = rec.expiresAt || (live && live.expiresAt) || null;
    byUid[a.uid] = {
      nickname: a.nickname,
      expiresAt,
      remainingHours: expiresAt ? Math.round((expiresAt - Date.now()) / 36000) / 100 : null,
      ok: !!live && rec.ok !== false, // 无备份凭据或未通过刷新检查的账号不显示 ok
      error: rec.error || null,
      lastRefreshAt: rec.lastRefreshAt || null,
      lastCheckAt: rec.lastCheckAt || null,
    };
  }
  return { lastRun: st.lastRun || null, summary: st.lastSummary || null, accounts: byUid };
}

// 定时清理：已不在账号池或超过 days 天未检查的记录
function pruneState({ days = 30 } = {}) {
  const st = stateRead(); const alive = new Set(pool.listAccounts().map((a) => a.uid)); const cut = Date.now() - days * 86400000;
  let removed = 0;
  for (const [uid, rec] of Object.entries(st.accounts || {})) {
    if (!alive.has(uid) || (rec && rec.lastCheckAt && rec.lastCheckAt < cut)) { delete st.accounts[uid]; removed++; }
  }
  if (removed) stateSave(st);
  return removed;
}

// 该账号令牌是否处于「刷新失败且凭据未变」的失效粘连态（authFailed 标记）。
// 供巡收/补缺前置跳过用——纯读状态文件，零网络。
function authFailedCached(uid) {
  const st = stateRead();
  const rec = st.accounts && st.accounts[String(uid || '')];
  // 凭据文件变化（重新登录）后失效粘连自动解除
  return !!(rec && rec.authFailed === true && (!rec.authFailedSig || rec.authFailedSig === keyring.authFileSig(uid)));
}
module.exports = { runOnce, ensureUid, status, pruneState, authFailedCached, DEFAULT_THRESHOLD_HOURS };
