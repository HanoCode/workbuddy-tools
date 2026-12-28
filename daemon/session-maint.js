'use strict';
// session-maint.js —— 会话维护四件套（原版 session-dirty / session-pin-sync / cwd-repair / 冲突修复的 daemon 化版）：
//   1) 脏索引：记录「需要跨账号同步/待校验」的会话（复制落库、内容变更），供增量同步与巡检使用；
//   2) 置顶同步：官方 SDK（window.wb.conversations.listPinned/pin，经 CDP 页面内调用，可选）读取源账号置顶 →
//      切换时把对应「副本会话」置顶到目标账号队列；SDK 不可用时优雅降级（留队列，不报错）；
//   3) 工作目录修复：官方库 sessions.cwd 指向的目录被删后，按「会话载荷存在 + 路径无符号链接」安全重建（可开关）；
//   4) 副本冲突修复：血缘登记的副本若 DB 行在而 jsonl 丢失/为空/损坏 → 从源会话重建；孤儿文件移入备份区而非直接删除。
// 安全边界：所有写入限制在 projects 目录与自有数据目录内；不触碰原始会话；修复前先备份。
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { DATA_DIR, atomicWrite, readJson, log, withUidLock } = require('./core.js');
const adapter = require('./adapter.js');

const PROJECTS_DIR = adapter.PROJECTS_DIR;
const DB_FILE = adapter.DB_FILE;
const WB_ROOT = adapter.WB_ROOT;
const DIRTY_FILE = path.join(DATA_DIR, 'session-dirty.json');
const PINS_FILE = path.join(DATA_DIR, 'session-pins.json');
const KEEP_FILE = path.join(DATA_DIR, 'session-keep.json');
const REPAIR_BACKUP_DIR = path.join(DATA_DIR, 'session-repair-backups');

// ---------------- 1) 脏索引 ----------------
const DIRTY_VERSION = 1;
function dirtyRead() {
  const raw = readJson(DIRTY_FILE, null);
  const state = { version: DIRTY_VERSION, accounts: {} };
  if (raw && raw.accounts && typeof raw.accounts === 'object') {
    for (const [uid, v] of Object.entries(raw.accounts)) {
      if (!v || typeof v !== 'object') continue;
      const s = {};
      for (const [id, m] of Object.entries(v.sessions || {})) {
        if (m && Number.isFinite(Number(m.at))) s[id] = { at: Number(m.at), event: String(m.event || 'sessionUpdated').slice(0, 40) };
      }
      state.accounts[uid] = { initialized: v.initialized === true, sessions: s };
    }
  }
  return state;
}
function dirtyWrite(state) { atomicWrite(DIRTY_FILE, JSON.stringify(state), 0o600); }
function dirtyMark(uid, sessionId, event = 'sessionUpdated', at = Date.now()) {
  if (!uid || !sessionId) return null;
  const st = dirtyRead();
  const acc = st.accounts[uid] || (st.accounts[uid] = { initialized: false, sessions: {} });
  const prev = acc.sessions[sessionId];
  const marker = { at, event: prev && prev.event === 'sessionSynced' ? 'sessionSynced' : String(event).slice(0, 40) };
  acc.sessions[sessionId] = marker;
  dirtyWrite(st);
  return marker;
}
// 批量标记（会话保留/分支/增量同步后调用，一次落盘；让脏索引成为真实被写入的特性）
function dirtyMarkBatch(uid, sessionIds, event = 'copyKept', at = Date.now()) {
  if (!uid || !Array.isArray(sessionIds) || !sessionIds.length) return 0;
  const st = dirtyRead();
  const acc = st.accounts[uid] || (st.accounts[uid] = { initialized: false, sessions: {} });
  for (const id of sessionIds) {
    if (!id) continue;
    const prev = acc.sessions[id];
    acc.sessions[id] = { at, event: prev && prev.event === 'sessionSynced' ? 'sessionSynced' : String(event).slice(0, 40) };
  }
  dirtyWrite(st);
  return sessionIds.length;
}
function dirtyClear(uid, sessionId) {
  const st = dirtyRead();
  const acc = st.accounts[uid]; if (!acc || !acc.sessions[sessionId]) return false;
  delete acc.sessions[sessionId]; dirtyWrite(st); return true;
}
function dirtyMarkBaseline(uid) {
  const st = dirtyRead();
  const acc = st.accounts[uid] || (st.accounts[uid] = { initialized: false, sessions: {} });
  acc.initialized = true; dirtyWrite(st); return true;
}
function dirtyList(uid) {
  const st = dirtyRead();
  if (uid) { const acc = st.accounts[uid] || { initialized: false, sessions: {} }; return { uid, initialized: acc.initialized, sessions: Object.entries(acc.sessions).map(([id, m]) => ({ id, ...m })) }; }
  return { accounts: Object.entries(st.accounts).map(([u, a]) => ({ uid: u, initialized: a.initialized, count: Object.keys(a.sessions).length, sessions: Object.entries(a.sessions).map(([id, m]) => ({ id, ...m })) })), total: Object.values(st.accounts).reduce((n, a) => n + Object.keys(a.sessions).length, 0) };
}

// ---------------- 2) 置顶同步（官方 SDK，CDP 可选） ----------------
function pinsRead() {
  const raw = readJson(PINS_FILE, null) || {};
  return { version: 1, pinned: raw.pinned && typeof raw.pinned === 'object' ? raw.pinned : {}, pending: raw.pending && typeof raw.pending === 'object' ? raw.pending : {}, delivered: raw.delivered && typeof raw.delivered === 'object' ? raw.delivered : {} };
}
function pinsWrite(s) { atomicWrite(PINS_FILE, JSON.stringify(s, null, 2), 0o600); }
const cleanIds = (ids) => [...new Set((Array.isArray(ids) ? ids : []).filter((id) => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id)))];

const RENDERER_READ = `(async () => {
  try {
    const wb = window.wb;
    if (!wb || !wb.account || typeof wb.account.profile !== 'function' || !wb.conversations || typeof wb.conversations.listPinned !== 'function') return null;
    const p = await wb.account.profile();
    const items = await wb.conversations.listPinned();
    if (!p || !Array.isArray(items)) return null;
    return { uid: String(p.uid || ''), pinned: items.map(x => x && x.id).filter(x => typeof x === 'string') };
  } catch (_) { return null; }
})()`;

function rendererApplyExpr(uid, ids) {
  return `(async () => {
    try {
      const wb = window.wb; const c = wb && wb.conversations;
      if (!wb || !wb.account || typeof wb.account.profile !== 'function' || !c || typeof c.listPinned !== 'function' || typeof c.pin !== 'function') return { ok:false, error:'sdk-unavailable' };
      const want = ${JSON.stringify(ids)};
      const p = await wb.account.profile();
      if (!p || String(p.uid || '') !== ${JSON.stringify(String(uid))}) return { ok:false, error:'identity-mismatch' };
      const before = await c.listPinned(); if (!Array.isArray(before)) return { ok:false, error:'list-failed' };
      const have = new Set(before.map(x => x && x.id));
      for (const id of want.slice().reverse()) {
        if (have.has(id)) continue;
        const r = await c.pin(id);
        if (r && r.errorCode) return { ok:false, error:'pin-failed' };
      }
      return { ok:true, pinned: [...want] };
    } catch (e) { return { ok:false, error:String(e && e.message || e) }; }
  })()`;
}

async function cdpEval(cdp, expression, timeoutMs = 8000) {
  if (!cdp || !cdp.connected) return { ok: false, error: 'cdp-not-connected' };
  try {
    const r = await cdp.sendActive('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r && r.exceptionDetails) return { ok: false, error: '页面执行异常' };
    return { ok: true, value: r && r.result ? r.result.value : undefined };
  } catch (e) { return { ok: false, error: e.message }; }
}

// 从当前页面读取置顶列表（源账号）并更新缓存；返回 {ok, uid, pinned} 或降级信息
async function pinsRefreshFromRenderer(cdp) {
  const r = await cdpEval(cdp, RENDERER_READ);
  if (!r.ok) return { ok: false, error: r.error, degraded: true };
  const v = r.value;
  if (!v || !v.uid) return { ok: false, error: '官方 SDK 不可用（window.wb 未暴露）', degraded: true };
  const s = pinsRead();
  s.pinned[v.uid] = cleanIds(v.pinned);
  pinsWrite(s);
  return { ok: true, uid: v.uid, pinned: s.pinned[v.uid] };
}

// 切换时：把源账号置顶的会话映射成目标账号副本的置顶待办
function pinsEnqueueForSwitch(fromUid, toUid) {
  const s = pinsRead();
  const srcPinned = s.pinned[fromUid] || [];
  if (!srcPinned.length) return { queued: 0 };
  const lineage = readJson(KEEP_FILE, {}) || {};
  const targets = [];
  for (const srcId of srcPinned) {
    const map = lineage[srcId];
    if (map && typeof map === 'object' && typeof map[toUid] === 'string') targets.push(map[toUid]);
  }
  if (!targets.length) return { queued: 0 };
  const cur = new Set(s.pending[toUid] || []);
  let added = 0;
  for (const id of targets) if (!cur.has(id)) { cur.add(id); added++; }
  s.pending[toUid] = cleanIds([...cur]);
  pinsWrite(s);
  return { queued: added, total: s.pending[toUid].length };
}

// 把目标账号待置顶队列应用到当前页面（要求页面当前身份 == 目标账号）
async function pinsFlush(cdp) {
  const s = pinsRead();
  const pendingUids = Object.keys(s.pending).filter((u) => (s.pending[u] || []).length);
  if (!pendingUids.length) return { ok: true, flushed: 0 };
  for (const uid of pendingUids) {
    const ids = s.pending[uid];
    const r = await cdpEval(cdp, rendererApplyExpr(uid, ids), 12000);
    if (!r.ok) continue; // 不是当前账号或 SDK 不可用 → 留队列
    const v = r.value;
    if (!v || !v.ok) continue;
    s.delivered[uid] = cleanIds([...(s.delivered[uid] || []), ...ids]);
    delete s.pending[uid];
    pinsWrite(s);
    log('pins', `置顶同步完成 uid=${uid.slice(0, 8)}… ${ids.length} 条`);
    return { ok: true, flushed: ids.length, uid };
  }
  return { ok: true, flushed: 0 };
}

function pinsState() {
  const s = pinsRead();
  return {
    cachedPinned: Object.fromEntries(Object.entries(s.pinned).map(([u, ids]) => [u, ids.length])),
    pending: Object.fromEntries(Object.entries(s.pending).map(([u, ids]) => [u, ids.length])),
    delivered: Object.fromEntries(Object.entries(s.delivered).map(([u, ids]) => [u, ids.length])),
    note: '置顶读写走官方页面 SDK（window.wb.conversations），无 CDP/无 SDK 时自动降级排队',
  };
}

// ---------------- 3) 工作目录修复 ----------------
function payloadExists(sessionId) {
  const id = String(sessionId || '').trim();
  if (!/^[A-Za-z0-9_-]{8,80}$/.test(id)) return false;
  try {
    for (const e of fs.readdirSync(PROJECTS_DIR, { withFileTypes: true })) {
      if (!e.isDirectory() || e.isSymbolicLink()) continue;
      if (fs.existsSync(path.join(PROJECTS_DIR, e.name, id + '.jsonl')) || fs.existsSync(path.join(PROJECTS_DIR, e.name, id))) return true;
    }
  } catch (_) {}
  return [path.join(WB_ROOT, 'workspace', 'sessions', id), path.join(WB_ROOT, 'tasks', id), path.join(WB_ROOT, 'file-history', id)].some((p) => fs.existsSync(p));
}

function mkdirNoFollow(target) {
  target = path.resolve(String(target || ''));
  if (!path.isAbsolute(target)) throw Object.assign(new Error('非绝对路径'), { code: 'UNSAFE_PATH' });
  const root = path.parse(target).root;
  if (!root || target === root) throw Object.assign(new Error('拒绝在根目录建目录'), { code: 'UNSAFE_PATH' });
  let cur = root;
  for (const part of path.relative(root, target).split(path.sep).filter(Boolean)) {
    cur = path.join(cur, part);
    try {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) throw Object.assign(new Error('路径含符号链接或普通文件'), { code: 'UNSAFE_PATH' });
    } catch (e) {
      if (e.code === 'ENOENT') fs.mkdirSync(cur);
      else throw e;
    }
  }
}

const cwdFailures = new Map();
function repairMissingWorkspaceDirs(opts = {}) { return withUidLock('#store', () => repairMissingWorkspaceDirsInner(opts)); }
function repairMissingWorkspaceDirsInner({ dryRun = false, limit = 2000 } = {}) {
  if (!fs.existsSync(DB_FILE)) return { ok: false, error: '官方会话库不存在' };
  let db; try { db = new DatabaseSync(DB_FILE, { readOnly: true }); } catch (e) { return { ok: false, error: e.message }; }
  let rows = [];
  try { rows = db.prepare("SELECT id, cwd FROM sessions WHERE deleted_at IS NULL AND cwd IS NOT NULL AND cwd != '' LIMIT ?").all(limit); } catch (e) { return { ok: false, error: '读取 sessions.cwd 失败: ' + e.message }; }
  finally { try { db.close(); } catch (_) {} }
  const repaired = [], skipped = [], missingRoots = new Set(), activeKeys = new Set();
  for (const row of rows) {
    const cwd = String(row.cwd || '').trim();
    if (!cwd || !path.isAbsolute(cwd)) { skipped.push({ id: String(row.id).slice(0, 8), reason: 'invalid' }); continue; }
    if (fs.existsSync(cwd)) { cwdFailures.delete(cwd); continue; }
    if (!payloadExists(row.id)) { skipped.push({ id: String(row.id).slice(0, 8), reason: 'no-payload' }); continue; }
    activeKeys.add(cwd);
    const root = path.parse(cwd).root;
    if (root && !fs.existsSync(root)) { missingRoots.add(root); continue; }
    const prev = cwdFailures.get(cwd);
    if (prev && Date.now() < prev.nextRetryAt) { skipped.push({ id: String(row.id).slice(0, 8), reason: 'backoff' }); continue; }
    if (dryRun) { repaired.push(cwd); continue; }
    try {
      mkdirNoFollow(cwd);
      if (fs.statSync(cwd).isDirectory()) { repaired.push(cwd); cwdFailures.delete(cwd); }
    } catch (e) {
      const code = ['EACCES', 'EPERM', 'ENOENT', 'ENOTDIR', 'EEXIST'].includes(e.code) ? e.code : 'UNSAFE_PATH';
      const attempts = prev ? Math.min(prev.attempts + 1, 5) : 1;
      cwdFailures.set(cwd, { attempts, code, nextRetryAt: Date.now() + Math.min(30000 * Math.pow(2, attempts - 1), 300000) });
      skipped.push({ id: String(row.id).slice(0, 8), reason: code });
    }
  }
  for (const k of cwdFailures.keys()) if (!activeKeys.has(k)) cwdFailures.delete(k);
  if (repaired.length && !dryRun) log('cwd-repair', `已恢复 ${repaired.length} 个会话工作目录（消息文件未改动）`);
  return { ok: true, dryRun, scanned: rows.length, repaired: repaired.length, skipped: skipped.length, missingRoots: [...missingRoots], note: 'dryRun=true 时不建目录' };
}

// ---------------- 4) 副本冲突修复 ----------------
// jsonl 索引：一次遍历 projects 子目录建立 sessionId → {slug,file}；短 TTL 缓存，
// 避免每个副本都全目录 stat（3322 副本 × 148 目录 ≈ 49 万次 existsSync，实测 40s+）
let jsonlIdxCache = null, jsonlIdxAt = 0;
function invalidateJsonlIndex() { jsonlIdxCache = null; jsonlIdxAt = 0; }
function jsonlIndex() {
  const now = Date.now();
  if (jsonlIdxCache && now - jsonlIdxAt < 2000) return jsonlIdxCache;
  const idx = new Map();
  try {
    for (const e of fs.readdirSync(PROJECTS_DIR, { withFileTypes: true })) {
      if (!e.isDirectory() || e.isSymbolicLink()) continue;
      const dir = path.join(PROJECTS_DIR, e.name);
      try {
        for (const f of fs.readdirSync(dir)) {
          if (!f.endsWith('.jsonl')) continue;
          const id = f.slice(0, -6);
          if (!idx.has(id)) idx.set(id, { slug: e.name, file: path.join(dir, f) });
        }
      } catch (_) {}
    }
  } catch (_) {}
  jsonlIdxCache = idx; jsonlIdxAt = now;
  return idx;
}
function findJsonl(sessionId) { return jsonlIndex().get(sessionId) || null; }

// 内容检查按 (size, mtimeMs) 缓存：副本 jsonl 合计近 10GB，逐行 JSON.parse 不能每次巡检都重做
const COPY_CHECK_CACHE = new Map();
function countMessages(file) {
  let st;
  try { st = fs.statSync(file); } catch (_) { return { messages: 0, bad: 0 }; }
  const hit = COPY_CHECK_CACHE.get(file);
  if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) return { messages: hit.messages, bad: hit.bad };
  let n = 0, bad = 0;
  try {
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      try { const o = JSON.parse(line); if (o && o.type === 'message') n++; } catch (_) { bad++; }
    }
  } catch (_) { return { messages: 0, bad: 0 }; }
  if (COPY_CHECK_CACHE.size > 20000) COPY_CHECK_CACHE.clear();
  COPY_CHECK_CACHE.set(file, { size: st.size, mtimeMs: st.mtimeMs, messages: n, bad });
  return { messages: n, bad };
}

function listCopyTriples() {
  const lineage = readJson(KEEP_FILE, {}) || {};
  const out = [];
  for (const [sourceId, per] of Object.entries(lineage)) {
    if (!per || typeof per !== 'object' || per.__copyOf) continue;
    for (const [targetUid, newId] of Object.entries(per)) if (typeof newId === 'string' && newId) out.push({ sourceId, targetUid, newId });
  }
  return out;
}

function inspectCopies(opts = {}) {
  // 限时预算：同步扫描不能长时间卡住 daemon 事件循环；未检查的副本下次调用继续补全
  const maxMs = Number.isFinite(opts.maxMs) ? opts.maxMs : 4000;
  const t0 = Date.now();
  let truncated = false;
  const triples = listCopyTriples();
  const rows = new Map();
  let db = null;
  try {
    db = new DatabaseSync(DB_FILE, { readOnly: true });
    for (const t of triples) {
      try { const r = db.prepare('SELECT user_id, title FROM sessions WHERE id = ?').get(t.newId); if (r) rows.set(t.newId, r); } catch (_) {}
    }
  } catch (_) {} finally { try { db && db.close(); } catch (_) {} }
  const items = triples.map((t) => {
    const row = rows.get(t.newId);
    const hit = findJsonl(t.newId);
    let status = 'ok';
    if (!row && !hit) status = 'gone';
    else if (row && !hit) status = 'missing-jsonl';
    else if (!row && hit) status = 'orphan-jsonl';
    else if (row && row.user_id !== t.targetUid) status = 'owner-mismatch';
    else if (hit) {
      if (Date.now() - t0 > maxMs) truncated = true;
      else { const c = countMessages(hit.file); if (c.messages === 0) status = 'empty'; else if (c.bad > 0) status = 'corrupt'; }
    }
    return { ...t, title: row ? String(row.title || '').slice(0, 30) : '', status };
  });
  const summary = {};
  for (const i of items) summary[i.status] = (summary[i.status] || 0) + 1;
  const nonOk = items.filter((i) => i.status !== 'ok');
  return { total: items.length, summary, items: nonOk.slice(0, 100), okCount: summary.ok || 0, truncated, nonOkTotal: nonOk.length };
}

function rebuildCopyFromSource(triple, sourceText) {
  const hit = findJsonl(triple.newId);
  let targetSlug = hit ? hit.slug : null;
  if (!targetSlug) { const s = findJsonl(triple.sourceId); if (!s) return { ok: false, error: 'source-missing' }; targetSlug = s.slug; }
  const dest = path.join(PROJECTS_DIR, targetSlug, triple.newId + '.jsonl');
  // 有损坏的原文件 → 先备份
  if (hit) {
    fs.mkdirSync(REPAIR_BACKUP_DIR, { recursive: true, mode: 0o700 });
    try { fs.copyFileSync(hit.file, path.join(REPAIR_BACKUP_DIR, `${triple.newId}.${Date.now()}.bak`)); } catch (_) {}
  }
  const lines = sourceText.split(/\r?\n/).filter((l) => l.trim()).map((l) => {
    try { const o = JSON.parse(l); if (typeof o.sessionId === 'string') o.sessionId = triple.newId; return JSON.stringify(o); } catch (_) { return l; }
  });
  atomicWrite(dest, lines.join('\n') + '\n', 0o644);
  invalidateJsonlIndex();
  // 附件目录补齐
  const src = findJsonl(triple.sourceId);
  if (src) {
    const sdir = path.join(PROJECTS_DIR, src.slug, triple.sourceId);
    const ddir = path.join(PROJECTS_DIR, targetSlug, triple.newId);
    try { if (fs.existsSync(sdir) && !fs.existsSync(ddir)) fs.cpSync(sdir, ddir, { recursive: true, errorOnExist: false, force: false }); } catch (_) {}
  }
  return { ok: true, file: dest };
}

// 修复副本：重建缺失/空/损坏的 jsonl；孤儿文件移到备份区并从血缘摘除；仅报告不自动修 owner-mismatch/gone
function repairCopies(opts = {}) { return withUidLock('#store', () => repairCopiesInner(opts)); }
function repairCopiesInner({ dryRun = false } = {}) {
  // 修复巡检同样要限时：同步扫描不能长时间卡住 daemon 事件循环；缓存逐步累积，重复执行即可补全
  const ins = inspectCopies({ maxMs: 10000 });
  const out = { dryRun, total: ins.total, checked: ins.total, nonOk: ins.nonOkTotal, repaired: [], reported: [] };
  const triples = listCopyTriples();
  const lineage = readJson(KEEP_FILE, {}) || {};
  let lineageChanged = false;
  for (const t of triples) {
    const item = ins.items.find((x) => x.newId === t.newId);
    if (!item) continue; // ok
    if (['missing-jsonl', 'empty', 'corrupt'].includes(item.status)) {
      if (dryRun) { out.repaired.push({ newId: t.newId.slice(0, 8), action: 'rebuild', from: item.status }); continue; }
      const src = findJsonl(t.sourceId);
      if (!src) { out.reported.push({ newId: t.newId.slice(0, 8), status: item.status, reason: '源会话文件不存在，无法重建' }); continue; }
      let text; try { text = fs.readFileSync(src.file, 'utf8'); } catch (e) { out.reported.push({ newId: t.newId.slice(0, 8), status: item.status, reason: '读取源失败' }); continue; }
      const r = rebuildCopyFromSource(t, text);
      if (r.ok) out.repaired.push({ newId: t.newId.slice(0, 8), action: 'rebuild', from: item.status }); else out.reported.push({ newId: t.newId.slice(0, 8), status: item.status, reason: r.error });
    } else if (item.status === 'orphan-jsonl') {
      if (dryRun) { out.repaired.push({ newId: t.newId.slice(0, 8), action: 'quarantine-orphan' }); continue; }
      const hit = findJsonl(t.newId);
      if (hit) {
        fs.mkdirSync(REPAIR_BACKUP_DIR, { recursive: true, mode: 0o700 });
        // 时间戳命名：不静默覆盖同 id 的旧隔离备份；索引失效防 TTL 内误报
        try { fs.renameSync(hit.file, path.join(REPAIR_BACKUP_DIR, `${t.newId}.${Date.now()}.orphan.jsonl`)); invalidateJsonlIndex(); } catch (_) { continue; }
        const adir = path.join(PROJECTS_DIR, hit.slug, t.newId);
        try { if (fs.existsSync(adir)) fs.renameSync(adir, path.join(REPAIR_BACKUP_DIR, `${t.newId}.${Date.now()}.orphan.dir`)); } catch (_) {}
      }
      if (lineage[t.sourceId]) { delete lineage[t.sourceId][t.targetUid]; if (!Object.keys(lineage[t.sourceId]).length) delete lineage[t.sourceId]; }
      delete lineage[t.newId]; lineageChanged = true;
      out.repaired.push({ newId: t.newId.slice(0, 8), action: 'quarantine-orphan' });
    } else {
      out.reported.push({ newId: t.newId.slice(0, 8), status: item.status });
    }
  }
  if (lineageChanged) atomicWrite(KEEP_FILE, JSON.stringify(lineage), 0o600);
  if (ins.truncated) out.note = '巡检未全覆盖（限时预算），可再次执行以补全';
  else if (ins.nonOkTotal > ins.items.length) out.note = `非 ok 副本共 ${ins.nonOkTotal}，本轮仅处理前 ${ins.items.length}（上限 100），可再次执行以补全`;
  if (out.repaired.length && !dryRun) log('repair', `副本修复：${out.repaired.map((x) => x.action).join(', ')}`);
  return { ok: true, ...out };
}

// 定时清理：脏索引超 days 天移除；置顶每账号上限裁剪；修复备份区超 30 天清理
function pruneState({ days = 14, maxIds = 200, backupDays = 30 } = {}) {
  const cut = Date.now() - days * 86400000;
  let removed = 0;
  const d = dirtyRead(); let dc = false;
  for (const [uid, acc] of Object.entries(d.accounts)) {
    for (const [id, m] of Object.entries(acc.sessions || {})) if (!m || m.at < cut) { delete acc.sessions[id]; removed++; dc = true; }
    if (!Object.keys(acc.sessions || {}).length && acc.initialized !== true) { delete d.accounts[uid]; dc = true; }
  }
  if (dc) dirtyWrite(d);
  const p = pinsRead(); let pc = false;
  for (const k of ['pinned', 'pending', 'delivered']) {
    for (const [uid, ids] of Object.entries(p[k] || {})) {
      const arr = Array.isArray(ids) ? ids : [];
      if (arr.length > maxIds) { p[k][uid] = arr.slice(-maxIds); removed += arr.length - maxIds; pc = true; }
      if (!arr.length) { delete p[k][uid]; pc = true; }
    }
  }
  if (pc) pinsWrite(p);
  // 修复备份区（隔离的损坏副本）超过 backupDays 天清理，不再无限累积
  try {
    if (fs.existsSync(REPAIR_BACKUP_DIR)) {
      const bcut = Date.now() - Math.max(7, Math.round(Number(backupDays) || 30)) * 86400000;
      for (const f of fs.readdirSync(REPAIR_BACKUP_DIR)) {
        const full = path.join(REPAIR_BACKUP_DIR, f);
        try { const st = fs.statSync(full); if (st.mtimeMs < bcut) { fs.rmSync(full, { recursive: true, force: true }); removed++; } } catch (_) {}
      }
    }
  } catch (_) {}
  return removed;
}

module.exports = {
  dirtyList, dirtyMark, dirtyMarkBatch, dirtyClear, dirtyMarkBaseline,
  pinsState, pinsRefreshFromRenderer, pinsEnqueueForSwitch, pinsFlush,
  repairMissingWorkspaceDirs,
  inspectCopies, repairCopies,
  pruneState,
};
