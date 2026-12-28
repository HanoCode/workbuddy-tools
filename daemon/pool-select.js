'use strict';
// pool-select.js —— 账号池选号与调度策略（快过期加权 / 积分保底 / 闲置补偿 / 冷却熔断 / 抖动 / 分组）。
// 默认语义与旧版一致：sticky 优先、按积分与闲置加权；不启用任何新策略时行为不回归。
const path = require('node:path');
const { DATA_DIR, atomicWrite, readJson } = require('./core.js');
const health = require('./health.js');

const STATE_FILE = path.join(DATA_DIR, 'pool-select-state.json');
const STRATEGIES = new Set(['balanced', 'round_robin', 'sequential_exhaust']);

function stateRead() { return readJson(STATE_FILE, {}) || {}; }
function stateSave(s) { atomicWrite(STATE_FILE, JSON.stringify(s, null, 2), 0o600); }

function settings() {
  const cfg = require('./scheduler.js').loadConfig();
  return {
    strategy: STRATEGIES.has(cfg.selectStrategy) ? cfg.selectStrategy : 'balanced',
    creditFloor: Number.isFinite(Number(cfg.creditFloor)) ? Number(cfg.creditFloor) : 50,
    expiringSoonHours: Number.isFinite(Number(cfg.expiringSoonHours)) ? Number(cfg.expiringSoonHours) : 168,
    idleWeightPerHour: Number.isFinite(Number(cfg.idleWeightPerHour)) ? Number(cfg.idleWeightPerHour) : 1,
    idleWeightMax: Number.isFinite(Number(cfg.idleWeightMax)) ? Number(cfg.idleWeightMax) : 10,
    cooldownSec: Number.isFinite(Number(cfg.cooldownSec)) ? Number(cfg.cooldownSec) : 600,
    scheduleJitterMin: Math.max(0, Math.min(60, Number(cfg.scheduleJitterMin) || 0)),
    scheduleTimes: Array.isArray(cfg.scheduleTimes) ? cfg.scheduleTimes : [],
    excludeUids: Array.isArray(cfg.excludeUids) ? cfg.excludeUids : [],
    activeGroup: require('./groups.js').read().activeGroup || (typeof cfg.activeGroup === 'string' ? cfg.activeGroup : ''),
  };
}

// 任务可见账号（分组 + 排除名单；不按冷却过滤，保号任务仍作用于冷却账号）
function taskAccounts(accounts, opts = {}) {
  const s = settings();
  const group = opts.group !== undefined ? opts.group : s.activeGroup;
  const excluded = new Set(s.excludeUids.map(String));
  return accounts.filter((a) => a.enabled && !a.missing && !excluded.has(String(a.uid)) && (!group || a.group === group));
}

function cooldownRemaining(uid, now = Date.now()) {
  const rec = (stateRead().uids || {})[uid];
  if (!rec || !rec.cooldownUntil) return 0;
  return Math.max(0, rec.cooldownUntil - now);
}

function creditInfo(uid) {
  const h = health.peekHealth(uid);
  if (!h) return { credits: null, unlimited: false, segments: [] };
  return { credits: typeof h.credits === 'number' ? h.credits : null, unlimited: h.creditUnlimited === true, segments: h.segments || [] };
}

// 候选打分（纯计算部分，可单测）：返回带 score / reasons / excluded 的列表
function rank(accounts, opts = {}) {
  const now = opts.now || Date.now();
  const s = { ...settings(), ...opts.settings };
  const excluded = new Set(s.excludeUids.map(String));
  const st = stateRead();
  const uids = st.uids || {};
  const pool = taskAccounts(accounts, { group: opts.group }).filter((a) => !excluded.has(String(a.uid)));
  const infos = pool.map((a) => ({ a, c: creditInfo(a.uid), rec: uids[a.uid] || {} }));
  const maxCredits = Math.max(1, ...infos.map((x) => (x.c.unlimited ? 1e9 : (x.c.credits || 0))));
  const expiringMs = s.expiringSoonHours * 3600 * 1000;
  const out = [];
  for (const { a, c, rec } of infos) {
    const reasons = [];
    const cd = rec.cooldownUntil ? Math.max(0, rec.cooldownUntil - now) : 0;
    if (cd > 0) reasons.push(`冷却 ${Math.ceil(cd / 1000)}s`);
    if (rec.paused) reasons.push('暂停选号');
    if (!c.unlimited && typeof c.credits === 'number' && c.credits < s.creditFloor) reasons.push(`积分低于保底 ${s.creditFloor}`);
    if (reasons.length) { out.push({ uid: a.uid, nickname: a.nickname, score: -1, excluded: true, reasons }); continue; }

    const base = c.unlimited ? 10 : ((c.credits || 0) / maxCredits) * 10;
    const idleHours = rec.lastUsedAt ? Math.max(0, (now - rec.lastUsedAt) / 3600000) : 24;
    const idle = Math.min(idleHours * s.idleWeightPerHour, s.idleWeightMax);
    const soon = (c.segments || []).some((seg) => seg.remaining > 0 && seg.expiresAt && seg.expiresAt > now && seg.expiresAt - now <= expiringMs);
    const expiringBonus = soon ? 8 : 0;
    const stickyBonus = a.sticky === true ? 20 : 0;
    const score = base + idle + expiringBonus + stickyBonus;
    const r = [];
    if (soon) r.push('快过期积分加权');
    if (idle > 0) r.push(`闲置补偿 +${idle.toFixed(1)}`);
    if (stickyBonus) r.push('sticky 常驻');
    out.push({ uid: a.uid, nickname: a.nickname, score: Math.round(score * 100) / 100, excluded: false, reasons: r, credits: c.credits, unlimited: c.unlimited, soonExpiring: soon });
  }
  out.sort((x, y) => (x.excluded - y.excluded) || (y.score - x.score)); // 可用账号排前（原写法把排除账号排在了最前）
  return out;
}

function recordSelection(uid, now = Date.now()) {
  const s = stateRead();
  s.uids = s.uids || {};
  const cur = s.uids[uid] || {};
  s.uids[uid] = { ...cur, lastSelectedAt: now, lastUsedAt: now, fails: 0, cooldownUntil: 0, paused: false };
  stateSave(s);
}

function pick(accounts, opts = {}) {
  const now = opts.now || Date.now();
  const s = { ...settings(), ...opts.settings };
  const st = stateRead();
  const uids = st.uids || {};
  const ranked = rank(accounts, { now, settings: s, group: opts.group }).filter((x) => !x.excluded);
  if (!ranked.length) return { ok: false, error: '无可用账号', strategy: s.strategy, candidates: 0 };
  // 防惊群：跳过 100ms 内刚选中的账号（全被跳过则保留原候选）
  const calm = ranked.filter((x) => !uids[x.uid] || !uids[x.uid].lastSelectedAt || now - uids[x.uid].lastSelectedAt > 100);
  const pool = calm.length ? calm : ranked;
  let chosen;
  if (s.strategy === 'round_robin') {
    const scope = opts.group || s.activeGroup || 'all';
    st.rr = st.rr || {};
    const idx = (Number(st.rr[scope]) || 0) % pool.length;
    chosen = pool[idx];
    // dry-run 预览不推进轮转指针：否则面板每次「预览选号」都会悄悄 skew 后续真实选择
    if (!opts.dryRun) { st.rr[scope] = idx + 1; stateSave(st); }
  } else if (s.strategy === 'sequential_exhaust') {
    const current = opts.currentUid && pool.find((x) => x.uid === opts.currentUid);
    chosen = current || pool[0];
  } else {
    const top = pool.slice(0, 5);
    const total = top.reduce((n, x) => n + Math.max(0.1, x.score), 0);
    const rng = typeof opts.rng === 'function' ? opts.rng : Math.random;
    let r = rng() * total;
    chosen = top[top.length - 1];
    for (const x of top) { r -= Math.max(0.1, x.score); if (r <= 0) { chosen = x; break; } }
  }
  if (!opts.dryRun) recordSelection(chosen.uid, now);
  return { ok: true, uid: chosen.uid, nickname: chosen.nickname, score: chosen.score, reasons: chosen.reasons, strategy: s.strategy, candidates: pool.length };
}

function markCooldown(uid, sec, reason = '') {
  const s = stateRead();
  s.uids = s.uids || {};
  const cur = s.uids[uid] || {};
  const seconds = Math.max(1, Math.min(24 * 3600, Number(sec) || settings().cooldownSec));
  s.uids[uid] = { ...cur, cooldownUntil: Date.now() + seconds * 1000, fails: (cur.fails || 0) + 1, lastCooldownReason: String(reason).slice(0, 120) };
  stateSave(s);
  return { ok: true, uid, cooldownUntil: s.uids[uid].cooldownUntil };
}
function clearCooldown(uid) {
  const s = stateRead();
  s.uids = s.uids || {};
  if (s.uids[uid]) { s.uids[uid].cooldownUntil = 0; s.uids[uid].fails = 0; stateSave(s); }
  return { ok: true, uid };
}
function setPaused(uid, paused) {
  const s = stateRead();
  s.uids = s.uids || {};
  s.uids[uid] = { ...(s.uids[uid] || {}), paused: !!paused };
  stateSave(s);
  return { ok: true, uid, paused: !!paused };
}
function status() {
  const s = settings();
  const st = stateRead();
  return { ok: true, settings: s, uids: st.uids || {}, rr: st.rr || {} };
}
function pruneState() {
  const st = stateRead();
  const now = Date.now();
  let n = 0;
  for (const [uid, rec] of Object.entries(st.uids || {})) {
    if (rec.cooldownUntil && rec.cooldownUntil < now && (!rec.lastUsedAt || now - rec.lastUsedAt > 7 * 86400000)) { delete st.uids[uid]; n++; }
  }
  if (n) stateSave(st);
  return n;
}

// 分钟级多时点 + 随机抖动：返回下一拍等待毫秒数（无 scheduleTimes 时回退 tickMinutes）
function nextTickDelayMs(cfg = require('./scheduler.js').loadConfig(), now = Date.now(), rng = Math.random) {
  const s = { ...settings(), ...cfg };
  const base = Math.max(3, Math.min(120, Number(s.tickMinutes) || 15)) * 60 * 1000;
  const times = Array.isArray(s.scheduleTimes) ? s.scheduleTimes.filter((t) => /^\d{1,2}:\d{2}$/.test(String(t))) : [];
  let delay = base;
  if (times.length) {
    const candidates = [];
    for (const t of times) {
      const [hh, mm] = String(t).split(':').map(Number);
      for (const dayOffset of [0, 1]) {
        const at = new Date(now);
        at.setHours(hh || 0, mm || 0, 0, 0);
        at.setDate(at.getDate() + dayOffset);
        if (at.getTime() > now) candidates.push(at.getTime());
      }
    }
    if (candidates.length) delay = Math.min(...candidates) - now;
  }
  if (s.scheduleJitterMin > 0) {
    const jitter = Math.round((rng() * 2 - 1) * s.scheduleJitterMin * 60 * 1000);
    delay = Math.max(60 * 1000, delay + jitter);
  }
  return delay;
}

module.exports = { STATE_FILE, STRATEGIES, settings, taskAccounts, rank, pick, recordSelection, markCooldown, clearCooldown, setPaused, cooldownRemaining, status, pruneState, nextTickDelayMs };
