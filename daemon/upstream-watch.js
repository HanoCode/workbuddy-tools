'use strict';
// upstream-watch.js —— 官方只读端点指纹哨兵（纯只读、无推送、不存响应正文与令牌）。
// 目的：官方改版/端点漂移时主动发现「结构变化」与「端点失效」，而非等签到/巡收静默失败。
// 指纹只由响应字段名与类型构成（深度 ≤2），绝不落盘业务数据或凭据。
const path = require('node:path');
const { DATA_DIR, atomicWrite, readJson, log, sha8 } = require('./core.js');

const STATE_FILE = path.join(DATA_DIR, 'upstream-watch-state.json');
const INTERVAL_MS = 6 * 3600 * 1000;
const ENDPOINTS = ['checkinStatus', 'credits', 'streak', 'tasks', 'activityTasks', 'heatmap'];

function read() { return readJson(STATE_FILE, {}) || {}; }
function write(s) { atomicWrite(STATE_FILE, JSON.stringify(s, null, 2), 0o600); }

// 只取字段名与类型，不取值；对象键排序保证稳定
function shapeOf(v, depth = 0) {
  if (depth > 2 || v === null || v === undefined) return typeof v;
  if (Array.isArray(v)) return ['array', v.length ? shapeOf(v[0], depth + 1) : 'empty'];
  if (typeof v === 'object') {
    const keys = Object.keys(v).sort();
    return { keys, fields: keys.slice(0, 40).map((k) => [k, shapeOf(v[k], depth + 1)]) };
  }
  return typeof v;
}
function fingerprint(data) { return sha8(JSON.stringify(shapeOf(data))); }

// 一轮探测：force=true 忽略间隔；返回 {ok, at, checked, changed, failing, items}
async function probe({ force = false, intervalMs = INTERVAL_MS } = {}) {
  const st = read();
  const now = Date.now();
  if (!force && st.at && now - st.at < intervalMs) return { ...status(), skipped: true, reason: '距上次探测不足间隔' };
  const pool = require('./pool.js');
  const adapter = require('./adapter.js');
  const account = pool.listAccounts().find((a) => !a.missing && a.enabled !== false);
  if (!account) return { ok: false, at: now, error: '无可用账号，跳过探测' };
  const items = Array.isArray(st.items) ? st.items : [];
  const prev = new Map(items.map((x) => [x.name, x]));
  const next = [];
  let changed = 0;
  let failing = 0;
  let rateLimited = false;
  for (const name of ENDPOINTS) {
    let r;
    try { r = await adapter.officialJson({ uid: account.uid, endpoint: name, timeoutMs: 8000 }); }
    catch (e) { r = { ok: false, error: e.message }; }
    const fp = r.ok ? fingerprint(r.data) : null;
    const old = prev.get(name) || {};
    const isChanged = !!(fp && old.fingerprint && old.fingerprint !== fp);
    const isFailing = !r.ok && !r.authFailed;
    if (isChanged) changed++;
    if (isFailing) failing++;
    if (r.rateLimited) rateLimited = true;
    next.push({
      name,
      ok: !!r.ok,
      code: r.code ?? null,
      http: r.http ?? null,
      fingerprint: fp || old.fingerprint || null,
      changed: isChanged,
      failing: isFailing,
      authFailed: !!r.authFailed,
      firstFailedAt: isFailing ? (old.firstFailedAt || now) : null,
      firstChangedAt: isChanged ? (old.firstChangedAt || now) : null,
      lastOkAt: r.ok ? now : (old.lastOkAt || null),
      error: isFailing ? String(r.error || '请求失败').slice(0, 120) : null,
    });
    if (r.rateLimited) break; // 触发限流立即收手，不扩大请求特征
  }
  const out = { ok: true, at: now, account: String(account.uid).slice(0, 8), checked: next.length, changed, failing, rateLimited, items: next };
  write(out);
  if (changed || failing) log('watch', `端点哨兵：变化 ${changed} · 失败 ${failing}${rateLimited ? ' · 触发限流已中止' : ''}`);
  return out;
}

function status() {
  const st = read();
  const items = Array.isArray(st.items) ? st.items : [];
  return {
    ok: true, at: st.at || null, account: st.account || null,
    checked: st.checked || 0, changed: st.changed || 0, failing: st.failing || 0,
    rateLimited: !!st.rateLimited,
    due: !st.at || Date.now() - st.at >= INTERVAL_MS,
    items,
  };
}

module.exports = { STATE_FILE, ENDPOINTS, INTERVAL_MS, fingerprint, probe, status };
