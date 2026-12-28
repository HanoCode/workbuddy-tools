'use strict';
// growth-keepalive.js —— 活跃保活（D0 数据面，纯 HTTP）：官方「云端会话激活」刷当日活跃 + 活跃状态回读。
// 原理（原版 growth-active.js）：创建云端顾问会话 → 建立 ACP SSE 连接 → initialize → session/prompt 发一句短 prompt
// → 结束即计入当日活跃。不点击客户端、不改页面；消耗一次模型调用（故名默认关闭，可在「自动化」开启）。
// 端点：POST /console/as/conversations/（创建）· GET .../{id}/session（ACP 凭证）· ACP endpoint JSON-RPC。
const path = require('node:path');
const { DATA_DIR, atomicWrite, readJson, log, withUidLock } = require('./core.js');
const adapter = require('./adapter.js');
const keyring = require('./keyring.js');

const STATE_FILE = path.join(DATA_DIR, 'keepalive-state.json');
const DEFAULT_PROMPT = '你好';
const DEFAULT_MODEL = 'deepseek-r1';
const TIMEOUT_MS = 30000;

function todayStr(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// ---- SSE 解析（data: {...}\n\n） ----
function sseParser(onMessage) {
  let buf = '';
  const feed = (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, idx); buf = buf.slice(idx + 2);
      const dataLines = block.split('\n').filter((l) => /^data:\s?/.test(l)).map((l) => l.replace(/^data:\s?/, ''));
      if (!dataLines.length) continue;
      try { onMessage(JSON.parse(dataLines.join('\n'))); } catch (_) {}
    }
  };
  const end = () => { if (buf.trim()) feed('\n\n'); };
  return { feed, end };
}

function resolveAcpEndpoint(link, host) {
  const s = String(link || '').trim();
  if (!s) return '';
  try { return new URL(s, host).toString(); } catch (_) { return ''; }
}

// 读取今日活跃状态（成长中心活跃地图 heatmap）
// 返回语义：active === true/false 为可信结论；active === null 表示响应结构不可解析（不能当成「未活跃」，
// 否则每个调度拍都会发起真实激活调用）。列表结构可解析但今天无记录 = 确实未活跃（false）。
async function fetchTodayActive(uid) {
  const r = await adapter.officialJson({ uid, endpoint: 'heatmap' });
  if (!r.ok) return { ok: false, error: r.error, active: null };
  const data = r.data;
  const today = todayStr();
  let active = null;
  let known = false;
  if (data && typeof data === 'object') {
    if (typeof data.is_active === 'boolean' && (!data.date || String(data.date).slice(0, 10) === today)) { active = data.is_active; known = true; }
    if (!known) {
      const list = Array.isArray(data) ? data : (data.days || data.heatmap || data.records || data.list || data.items || null);
      if (Array.isArray(list)) {
        known = true;
        const hit = list.find((x) => x && String(x.date || x.day || '').slice(0, 10) === today);
        if (hit) active = hit.is_active === true || hit.active === true || Number(hit.score || hit.count || 0) > 0;
        else if (typeof data.today === 'object' && data.today) active = data.today.is_active === true || data.today.active === true || Number(data.today.score || 0) > 0;
        else active = false;
      }
    }
  }
  return { ok: true, active: known ? active === true : null };
}

// 发起一次云端会话激活（消耗 1 次模型调用）
async function activate(uid, { model, prompt, timeoutMs } = {}) {
  const token = await keyring.validTokenForUid(uid);
  if (!token) return { ok: false, error: '无可用令牌' };
  const host = String(adapter.hostForToken(token, adapter.DEFAULT_HOST)).replace(/\/+$/, '');
  const modelName = String(model || DEFAULT_MODEL).trim().slice(0, 80);
  const text = String(prompt || DEFAULT_PROMPT).trim().slice(0, 100) || DEFAULT_PROMPT;
  const ms = Number(timeoutMs) || TIMEOUT_MS;
  const ctrl = new AbortController();
  const timer = setTimeout(() => { try { ctrl.abort(); } catch (_) {} }, ms);
  let sseReader = null;
  let connectionId = '';
  let acpEndpoint = '';
  let runtimeToken = '';
  let conversationId = '';
  let sessionId = '';
  const pending = new Map();
  let rpcId = 1;
  const deliver = (payload) => {
    if (!payload || payload.id === undefined) return;
    const e = pending.get(payload.id); if (!e) return;
    pending.delete(payload.id); clearTimeout(e.timer);
    if (payload.error) e.reject(new Error(payload.error.message || payload.error)); else e.resolve(payload.result);
  };
  const headers = (tok, extra) => Object.assign({
    Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream', origin: host, referer: host + '/profile/growth-center',
  }, extra || {});
  const jfetch = async (url, init) => {
    const r = await fetch(url, Object.assign({ signal: ctrl.signal }, init));
    const t = await r.text();
    let j = null; try { j = JSON.parse(t); } catch (_) {}
    if (!r.ok) throw new Error('HTTP ' + r.status + (j && j.msg ? ': ' + j.msg : ''));
    return j || {};
  };
  const sendRpc = async (method, params) => {
    const id = rpcId++;
    const wait = new Promise((resolve, reject) => {
      const t = setTimeout(() => { pending.delete(id); reject(new Error('ACP ' + method + ' 超时')); }, ms);
      pending.set(id, { resolve, reject, timer: t });
    });
    wait.catch(() => {});
    const r = await fetch(acpEndpoint, {
      method: 'POST',
      headers: headers(runtimeToken, { accept: 'application/json, text/event-stream', 'acp-connection-id': connectionId }),
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      signal: ctrl.signal,
    });
    if (!r.ok) throw new Error('ACP 请求 HTTP ' + r.status);
    if (String(r.headers.get('content-type') || '').includes('text/event-stream') && r.body) {
      const reader = r.body.getReader(); const dec = new TextDecoder();
      const parse = sseParser(deliver);
      try { for (;;) { const { done, value } = await reader.read(); if (done) break; parse.feed(dec.decode(value, { stream: true })); } parse.end(); }
      catch (_) {} finally { try { reader.releaseLock(); } catch (_) {} }
    } else {
      const j = await r.json().catch(() => null);
      if (j && j.jsonrpc) deliver(j);
    }
    return wait;
  };
  try {
    // 1) 创建会话
    const conv = await jfetch(host + adapter.endpointsFor('conversations')[0], { method: 'POST', headers: headers(token), body: JSON.stringify({ prompt: text, model: modelName }) });
    conversationId = String(conv.id || conv.conversationId || (conv.info && conv.info.id) || '');
    if (!conversationId) throw new Error('创建会话响应缺少 conversation id');
    // 2) ACP 会话凭证
    let session = conv.session && typeof conv.session === 'object' ? conv.session : null;
    if (!session || !session.link || !session.token) {
      const url = host + adapter.endpointsFor('conversations')[0] + encodeURIComponent(conversationId) + '/session';
      session = await jfetch(url, { method: 'GET', headers: headers(token) });
    }
    acpEndpoint = resolveAcpEndpoint(session.link || session.endpoint, host);
    runtimeToken = String(session.token || session.accessToken || '');
    sessionId = String(session.sessionId || session.session_id || '');
    if (!acpEndpoint || !runtimeToken || !sessionId) throw new Error('会话响应缺少 ACP 连接凭证');
    // 3) 建立 SSE 连接（拿 acp-connection-id；同时后台读流，供 POST JSON-RPC 响应用）
    const connect = await fetch(acpEndpoint, {
      method: 'GET', headers: headers(runtimeToken, { accept: 'text/event-stream' }), signal: ctrl.signal,
    });
    if (!connect.ok) throw new Error('ACP 连接 HTTP ' + connect.status);
    connectionId = String(connect.headers.get('acp-connection-id') || '');
    if (!connectionId) throw new Error('ACP 连接响应缺少 connection id');
    if (connect.body) {
      const reader = connect.body.getReader(); sseReader = reader; const dec = new TextDecoder();
      const parse = sseParser(deliver);
      (async () => { try { for (;;) { const { done, value } = await reader.read(); if (done) break; parse.feed(dec.decode(value, { stream: true })); } parse.end(); } catch (_) {} })();
    }
    // 4) initialize → session/prompt
    await sendRpc('initialize', {
      protocolVersion: 1,
      clientInfo: { name: 'workbuddy-tools-keepalive', version: '0.1.0' },
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, _meta: { 'codebuddy.ai': { question: false, terminalOutput: false } } },
    });
    const res = await sendRpc('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
    return { ok: true, conversationId, sessionId, stopReason: (res && res.stopReason) || null };
  } catch (e) {
    return { ok: false, error: e.name === 'AbortError' ? '激活超时' : e.message, conversationId };
  } finally {
    clearTimeout(timer);
    try { ctrl.abort(); } catch (_) {}
    try { if (connectionId && runtimeToken && acpEndpoint) await fetch(acpEndpoint, { method: 'DELETE', headers: headers(runtimeToken, { 'acp-connection-id': connectionId }), signal: AbortSignal.timeout(3000) }); } catch (_) {}
    for (const [, e] of pending) { clearTimeout(e.timer); e.reject(new Error('ACP 已关闭')); }
    pending.clear();
  }
}

function stateRead() { return readJson(STATE_FILE, {}) || {}; }
function stateSave(s) { atomicWrite(STATE_FILE, JSON.stringify(s, null, 2), 0o600); }

// 一批账号保活：先看今日是否已活跃（已活跃跳过，不消耗调用）
async function runOnce(uids, { force = false, model } = {}) {
  const out = { at: Date.now(), results: [] };
  const today = todayStr();
  for (const uid of uids) {
    // per-uid 互斥：同账号的活跃保活与切号/其它账号操作串行
    const entry = await withUidLock(uid, async () => {
      const a = await fetchTodayActive(uid);
      const e = { uid, activeBefore: a.active, activated: false, activeAfter: a.active };
      if (a.active === true && !force) { e.skipped = '今日已活跃'; } // force:true 才允许对已活跃账号强制重激活（与文档语义一致）
      else if (a.active === false || (force && a.active !== null)) {
        const r = await activate(uid, { model });
        e.activated = !!r.ok;
        if (!r.ok) e.error = r.error;
        else {
          await new Promise((x) => setTimeout(x, 1500));
          const b = await fetchTodayActive(uid);
          e.activeAfter = b.active;
          e.error = b.active === false ? '激活调用成功但活跃地图未更新（可能延迟）' : undefined;
        }
      } else e.skipped = '活跃状态未知（heatmap 不可读，可强制激活）';
      return e;
    });
    out.results.push(entry);
    await new Promise((x) => setTimeout(x, 400));
  }
  const prev = stateRead();
  const byUid = Object.assign({}, prev.byUid || {});
  for (const r of out.results) {
    const old = byUid[r.uid] || {};
    if (old.date === today && old.active === true) { /* 保留当日成功 */ }
    else if (r.activeAfter === true) byUid[r.uid] = { date: today, active: true, at: Date.now() };
    else if (r.activated) byUid[r.uid] = { date: today, active: false, at: Date.now(), error: r.error || null };
  }
  stateSave({ lastRun: out.at, lastResults: out.results.slice(0, 20), byUid });
  const n = out.results.filter((r) => r.activeAfter === true).length;
  log('keepalive', `活跃保活一轮：活跃 ${n}/${out.results.length}（新激活 ${out.results.filter((r) => r.activated).length}）`);
  return { ok: true, ...out };
}

function status() {
  const s = stateRead();
  const today = todayStr();
  return { lastRun: s.lastRun || null, lastResults: s.lastResults || [], today: Object.fromEntries(Object.entries(s.byUid || {}).filter(([, v]) => v.date === today).map(([k, v]) => [k, v])) };
}

// 定时清理：按日状态只保留最近 days 天
function pruneState({ days = 7 } = {}) {
  const st = stateRead(); const cut = todayStr(new Date(Date.now() - days * 86400000));
  let removed = 0;
  for (const [uid, v] of Object.entries(st.byUid || {})) {
    if (!v || !v.date || String(v.date) < cut) { delete st.byUid[uid]; removed++; }
  }
  if (removed) stateSave(st);
  return removed;
}

module.exports = { fetchTodayActive, activate, runOnce, status, todayStr, pruneState };
