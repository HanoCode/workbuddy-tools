'use strict';
// usage.js —— Token / 积分 / 模型用量统计（D0 数据面，零注入）。
//   1) Token 用量：只读扫描 ~/.workbuddy/projects/**/*.jsonl（消息记录里的 usage 字段），
//      按天 / 模型 / 账号聚合；按记录摘要去重（复制产生的副本会话整体排除，防翻倍）。
//   2) 积分用量：官方 POST /billing/meter/get-user-request-usage 分页拉取 → 落自有 SQLite（DATA_DIR/usage.db），
//      按天 / 模型 / 账号聚合。
// 安全边界：只读官方文件；自有库只存用量元数据（不存消息正文、不存令牌）；接口只回聚合与模型名。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DATA_DIR, atomicWrite, readJson, log } = require('./core.js');
const adapter = require('./adapter.js');
const pool = require('./pool.js');

const PROJECTS_DIR = adapter.PROJECTS_DIR;
const DB_FILE = adapter.DB_FILE;
const USAGE_DB = path.join(DATA_DIR, 'usage.db');
const KEEP_FILE = path.join(DATA_DIR, 'session-keep.json');

const TOKEN_FIELDS = {
  input: ['input_tokens', 'prompt_tokens', 'inputTokens', 'promptTokens'],
  output: ['output_tokens', 'completion_tokens', 'outputTokens', 'completionTokens'],
  cacheRead: ['cache_read_input_tokens', 'cache_read_tokens', 'cacheReadTokens', 'cached_tokens', 'cacheTokens'],
  cacheWrite: ['cache_write_input_tokens', 'cacheWriteInputTokens', 'cache_creation_input_tokens', 'cache_write_tokens', 'prompt_cache_write_tokens', 'cacheWriteTokens', 'cachedWriteTokens'],
};

function numberField(o, fields) { for (const f of fields) { const v = Number(o[f]); if (Number.isFinite(v) && v > 0) return v; } return 0; }
function positiveFields(o) { return TOKEN_FIELDS.input.some((f) => o[f] !== undefined) || TOKEN_FIELDS.output.some((f) => o[f] !== undefined); }

function findUsage(v, depth = 0) {
  if (!v || typeof v !== 'object' || depth > 4) return null;
  if (positiveFields(v) || Object.values(TOKEN_FIELDS).some((fs) => fs.some((f) => v[f] !== undefined))) return v;
  for (const c of Object.values(v)) { const u = findUsage(c, depth + 1); if (u) return u; }
  return null;
}
function findText(v, fields, depth = 0) {
  if (!v || typeof v !== 'object' || depth > 4) return '';
  for (const f of fields) if (typeof v[f] === 'string' && v[f].trim()) return v[f].trim();
  for (const c of Object.values(v)) { const t = findText(c, fields, depth + 1); if (t) return t; }
  return '';
}
function timestampValue(v, fallback) {
  if (typeof v === 'number' && Number.isFinite(v)) return v < 1e12 ? v * 1000 : v;
  if (typeof v === 'string' && v.trim()) { const n = Number(v); if (Number.isFinite(n)) return n < 1e12 ? n * 1000 : n; const p = Date.parse(v); if (Number.isFinite(p)) return p; }
  return fallback;
}
function localDay(ts) {
  const d = new Date(ts); if (!Number.isFinite(d.getTime())) return null;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function walkJsonl(root, maxFiles = 5000) {
  const out = [];
  const walk = (dir) => {
    if (out.length >= maxFiles) return;
    let entries; try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const e of entries) {
      if (out.length >= maxFiles) return;
      if (e.name === 'subagents' || e.name.startsWith('.')) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile() && e.name.endsWith('.jsonl')) out.push(full);
    }
  };
  walk(fs.existsSync(PROJECTS_DIR) ? PROJECTS_DIR : root);
  return out;
}

// 会话 → 账号归属（读官方库 sessions 表；只读）
function sessionOwners() {
  const map = new Map();
  try {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(DB_FILE, { readOnly: true });
    try { for (const r of db.prepare('SELECT id, user_id FROM sessions').all()) map.set(String(r.id), String(r.user_id)); } finally { db.close(); }
  } catch (_) {}
  return map;
}

// 副本会话 id 集合（session-keep 血缘里的 __copyOf 键）：副本内容与源相同，不重复计费
function copySessionIds() {
  const set = new Set();
  const lineage = readJson(KEEP_FILE, {}) || {};
  for (const [id, v] of Object.entries(lineage)) if (v && v.__copyOf) set.add(id);
  return set;
}

// per-file 解析缓存：file → {mtimeMs, size, records}；同时持久化到 usage-cache.json（重启免全量重扫）
const fileCache = new Map();
const CACHE_FILE = path.join(DATA_DIR, 'usage-cache.json');
let cacheLoaded = false;
let cacheDirty = false;
function loadCache() {
  if (cacheLoaded) return;
  cacheLoaded = true;
  const raw = readJson(CACHE_FILE, null);
  if (raw && raw.files && typeof raw.files === 'object') {
    for (const [f, e] of Object.entries(raw.files)) {
      if (e && Number.isFinite(e.mtimeMs) && Number.isFinite(e.size) && Array.isArray(e.records)) fileCache.set(f, e);
    }
  }
}
function saveCache() {
  if (!cacheDirty) return;
  cacheDirty = false;
  try {
    const files = {};
    let n = 0;
    for (const [f, e] of fileCache) { if (!Number.isFinite(e.mtimeMs)) continue; files[f] = e; if (++n >= 3000) break; }
    const text = JSON.stringify({ version: 1, at: Date.now(), files });
    if (text.length > 8 * 1024 * 1024) return; // 超大不落盘（下次仍可重扫）
    atomicWrite(CACHE_FILE, text, 0o600);
  } catch (_) {}
}

function parseFile(file, owners, copies) {
  loadCache();
  const sessionId = path.basename(file, '.jsonl');
  if (copies.has(sessionId)) return { sessionId, skippedCopy: true, records: [] };
  let stat; try { stat = fs.statSync(file); } catch (_) { return { sessionId, records: [] }; }
  const cached = fileCache.get(file);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached;
  const owner = owners.get(sessionId) || '';
  const records = [];
  let parseErrors = 0;
  let text; try { text = fs.readFileSync(file, 'utf8'); } catch (_) { return { sessionId, records: [] }; }
  const occurrences = new Map();
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let rec; try { rec = JSON.parse(line); } catch (_) { parseErrors++; continue; }
    if (!rec || typeof rec !== 'object' || rec.isSnapshotUpdate) continue;
    const usage = findUsage(rec.message && rec.message.usage) || findUsage(rec.providerData && rec.providerData.usage) || findUsage(rec);
    if (!usage) continue;
    const ts = timestampValue(rec.timestamp || rec.created_at || rec.createdAt || rec.startedAt || usage.timestamp, NaN);
    if (!Number.isFinite(ts)) continue;
    const input = numberField(usage, TOKEN_FIELDS.input);
    const output = numberField(usage, TOKEN_FIELDS.output);
    const cacheRead = numberField(usage, TOKEN_FIELDS.cacheRead);
    const cacheWrite = numberField(usage, TOKEN_FIELDS.cacheWrite);
    if (!(input || output || cacheRead || cacheWrite)) continue;
    const model = findText(rec, ['model', 'modelName', 'model_id', 'modelId']) || findText(usage, ['model', 'modelName', 'model_id', 'modelId']) || '(unknown)';
    const digest = crypto.createHash('sha256').update(line).digest('hex');
    const occ = (occurrences.get(digest) || 0) + 1; occurrences.set(digest, occ);
    records.push({ key: digest + ':' + occ, ts, model, account: owner, input, output, cacheRead, cacheWrite });
  }
  const entry = { sessionId, mtimeMs: stat.mtimeMs, size: stat.size, records, parseErrors };
  fileCache.set(file, entry);
  cacheDirty = true;
  return entry;
}

function cleanCache() {
  try {
    const files = new Set(walkJsonl());
    for (const f of fileCache.keys()) if (!files.has(f)) { fileCache.delete(f); cacheDirty = true; }
  } catch (_) {}
}

// 日期字符串解析为本地时区日界（Date.parse('YYYY-MM-DD') 按规范是 UTC 午夜，会随本地时区漂移）
function parseLocalDate(s, endOfDay = false) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || '').trim());
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 0, 0, 0, 0);
  return endOfDay ? d.getTime() + 86400000 - 1 : d.getTime();
}

function bounds(days, from, until) {
  const n = Math.max(1, Math.min(90, Number(days) || 7));
  const now = Date.now();
  const start = new Date(); start.setHours(0, 0, 0, 0); start.setDate(start.getDate() - (n - 1));
  const lower = from ? (parseLocalDate(from) ?? Date.parse(from)) : start.getTime();
  const upper = until ? ((parseLocalDate(until, true) ?? (Date.parse(until) + 86400000 - 1))) : now;
  return { lower: Number.isFinite(lower) ? lower : start.getTime(), upper: Number.isFinite(upper) ? Math.min(upper, now) : now, days: n };
}

async function scanTokens({ days = 7, from, until, uid, maxMs = 8000, maxFiles = 2000 } = {}) {
  const { lower, upper } = bounds(days, from, until);
  const files = walkJsonl();
  const owners = sessionOwners();
  const copies = copySessionIds();
  const seen = new Set();
  const byDay = new Map(), byModel = new Map(), byAccount = new Map();
  const total = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, calls: 0 };
  let parseErrors = 0, filesUsed = 0, truncated = false;
  const t0 = Date.now();
  const bump = (map, key, r, accountName) => {
    const cur = map.get(key) || { key, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, calls: 0, ...(accountName !== undefined ? { nickname: accountName } : {}) };
    cur.input += r.input; cur.output += r.output; cur.cacheRead += r.cacheRead; cur.cacheWrite += r.cacheWrite; cur.calls += 1;
    map.set(key, cur);
  };
  const names = new Map(pool.listAccounts().map((a) => [a.uid, a.nickname]));
  let loop = 0;
  for (const file of files) {
    // 时间/数量预算：避免首次全量扫描拖垮 HTTP 与 watchdog；已解析结果落盘，重复刷新逐步补全
    if (Date.now() - t0 > maxMs || loop >= maxFiles) { truncated = true; break; }
    // 每 100 个文件让出事件循环，避免首次全量扫描阻塞 HTTP 探活触发 watchdog 误杀
    if (++loop % 100 === 0) await new Promise((r) => setImmediate(r));
    const e = parseFile(file, owners, copies);
    if (e.skippedCopy) continue;
    parseErrors += e.parseErrors || 0;
    if (!e.records.length) continue;
    filesUsed++;
    for (const r of e.records) {
      if (r.ts < lower || r.ts > upper) continue;
      if (uid && r.account !== uid) continue;
      if (seen.has(r.key)) continue; // 全池去重：同一条 API 调用只计一次
      seen.add(r.key);
      total.input += r.input; total.output += r.output; total.cacheRead += r.cacheRead; total.cacheWrite += r.cacheWrite; total.calls += 1;
      const day = localDay(r.ts);
      bump(byDay, day, r);
      bump(byModel, r.model, r);
      const accKey = r.account || 'unknown';
      bump(byAccount, accKey, r, names.get(accKey) || (accKey === 'unknown' ? '未知账号' : accKey.slice(0, 8)));
    }
  }
  cleanCache();
  saveCache();
  total.total = total.input + total.output + total.cacheWrite;
  const arr = (m) => [...m.values()].map((x) => ({ ...x, total: x.input + x.output + x.cacheWrite })).sort((a, b) => b.total - a.total);
  return {
    range: { from: lower, until: upper, days: Math.max(1, Math.ceil((upper - lower) / 86400000)) },
    total, byDay: arr(byDay).sort((a, b) => String(b.key).localeCompare(String(a.key))), byModel: arr(byModel), byAccount: arr(byAccount),
    files: filesUsed, parseErrors, truncated, scanned: loop,
  };
}

// ---------------- 积分用量（自有 SQLite） ----------------
let _db = null;
function usageDb() {
  if (_db) return _db;
  const { DatabaseSync } = require('node:sqlite');
  fs.mkdirSync(path.dirname(USAGE_DB), { recursive: true });
  const db = new DatabaseSync(USAGE_DB);
  db.exec(`CREATE TABLE IF NOT EXISTS credit_usage (
    uid TEXT NOT NULL, request_id TEXT NOT NULL, request_time INTEGER NOT NULL, usage_date TEXT NOT NULL,
    credit REAL NOT NULL, model TEXT, client TEXT, agent_purpose TEXT,
    PRIMARY KEY (uid, request_id))`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_credit_usage_date ON credit_usage (usage_date)');
  try { fs.chmodSync(USAGE_DB, 0o600); } catch (_) {}
  _db = db;
  return db;
}

function pad2(n) { return String(n).padStart(2, '0'); }
function fmtLocal(d) { return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`; }
function parseRequestTime(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v < 1e12 ? v * 1000 : v;
  const s = String(v || '').trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) { const n = Number(s); return n < 1e12 ? n * 1000 : n; }
  const p = Date.parse(s.replace(' ', 'T'));
  return Number.isFinite(p) ? p : null;
}

// 单账号同步官方用量（分页，上限 10 页 × 100 条）
async function syncCreditsUid(uid, { days = 7, maxPages = 10 } = {}) {
  const end = new Date();
  const start = new Date(); start.setHours(0, 0, 0, 0); start.setDate(start.getDate() - (Math.max(1, Math.min(90, Number(days) || 7)) - 1));
  const token = await pool.listAccounts().some((a) => a.uid === uid) ? require('./keyring.js').validTokenForUid(uid) : null;
  if (!token) return { uid, ok: false, error: '无可用令牌' };
  const host = adapter.hostForToken(token, adapter.DEFAULT_HOST);
  const headers = { origin: host, referer: host + '/profile/plans-usage', 'x-client-platform': 'web', accept: 'application/json, text/plain, */*' };
  const db = usageDb();
  const insert = db.prepare(`INSERT INTO credit_usage (uid, request_id, request_time, usage_date, credit, model, client, agent_purpose)
    VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(uid, request_id) DO UPDATE SET request_time=excluded.request_time, usage_date=excluded.usage_date, credit=excluded.credit, model=excluded.model, client=excluded.client, agent_purpose=excluded.agent_purpose`);
  let fetched = 0, pages = 0, total = null, lastErr = '';
  for (let page = 1; page <= maxPages; page++) {
    const r = await adapter.officialJson({
      uid, token, host, endpoint: 'usage', method: 'POST', headers,
      body: { startTime: fmtLocal(start), endTime: fmtLocal(end), pageNum: page, pageSize: 100 }, timeoutMs: 15000,
    });
    if (!r.ok) { lastErr = r.error || '拉取失败'; break; }
    const d = r.data || {};
    const rows = Array.isArray(d.data) ? d.data : (Array.isArray(d.rows) ? d.rows : null);
    if (!rows) { lastErr = '用量响应结构异常'; break; }
    if (total === null && Number.isFinite(Number(d.total))) total = Number(d.total);
    pages++;
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const requestId = String(row.requestId || row.request_id || '').trim().slice(0, 200);
      const ts = parseRequestTime(row.requestTime ?? row.request_time ?? row.createTime);
      const credit = Number(row.credit ?? row.credits ?? 0);
      if (!requestId || ts === null || !Number.isFinite(credit) || credit < 0) continue;
      const modelRaw = row.model;
      const model = typeof modelRaw === 'string' ? modelRaw : (modelRaw && (modelRaw.name || modelRaw.model || modelRaw.id)) || String(row.modelName || '');
      insert.run(uid, requestId, ts, localDay(ts) || '', credit, String(model || '').slice(0, 120), String(row.client || '').slice(0, 60), String(row.agentPurpose || row.agent_purpose || '').slice(0, 80));
      fetched++;
    }
    if (rows.length < 100 || (total !== null && page * 100 >= total)) break;
    await new Promise((x) => setTimeout(x, 200));
  }
  return { uid, ok: !lastErr, fetched, pages, total, error: lastErr || undefined };
}

async function syncCredits({ days = 7, uids } = {}) {
  const list = (uids && uids.length ? uids : pool.listAccounts().filter((a) => a.enabled !== false && !a.missing).map((a) => a.uid));
  const results = [];
  for (const uid of list) {
    try { results.push(await syncCreditsUid(uid, { days })); } catch (e) { results.push({ uid, ok: false, error: e.message }); }
    await new Promise((x) => setTimeout(x, 300));
  }
  log('usage', `积分用量同步：${results.filter((r) => r.ok).length}/${results.length} 成功，共 ${results.reduce((n, r) => n + (r.fetched || 0), 0)} 条`);
  return { ok: true, results };
}

function queryCredits({ days = 7, uid } = {}) {
  const n = Math.max(1, Math.min(90, Number(days) || 7));
  const start = new Date(); start.setHours(0, 0, 0, 0); start.setDate(start.getDate() - (n - 1));
  const fromDate = localDay(start.getTime());
  const db = usageDb();
  const where = uid ? 'WHERE usage_date >= ? AND uid = ?' : 'WHERE usage_date >= ?';
  const args = uid ? [fromDate, uid] : [fromDate];
  const byDay = db.prepare(`SELECT usage_date AS key, SUM(credit) AS credit, COUNT(*) AS calls FROM credit_usage ${where} GROUP BY usage_date ORDER BY usage_date DESC`).all(...args);
  const byModel = db.prepare(`SELECT model AS key, SUM(credit) AS credit, COUNT(*) AS calls FROM credit_usage ${where} GROUP BY model ORDER BY credit DESC LIMIT 20`).all(...args);
  const byAccount = db.prepare(`SELECT uid AS key, SUM(credit) AS credit, COUNT(*) AS calls FROM credit_usage ${where} GROUP BY uid ORDER BY credit DESC`).all(...args);
  const names = new Map(pool.listAccounts().map((a) => [a.uid, a.nickname]));
  const total = db.prepare(`SELECT COALESCE(SUM(credit),0) AS credit, COUNT(*) AS calls FROM credit_usage ${where}`).get(...args);
  return {
    range: { days: n, fromDate },
    total: { credit: Number(total.credit) || 0, calls: Number(total.calls) || 0 },
    byDay: byDay.map((x) => ({ key: x.key, credit: Number(x.credit) || 0, calls: Number(x.calls) || 0 })),
    byModel: byModel.map((x) => ({ key: x.key || '(unknown)', credit: Number(x.credit) || 0, calls: Number(x.calls) || 0 })),
    byAccount: byAccount.map((x) => ({ key: x.key, nickname: names.get(x.key) || String(x.key).slice(0, 8), credit: Number(x.credit) || 0, calls: Number(x.calls) || 0 })),
  };
}

// 积分用量行按日清理：usage.db 是全库唯一无界增长的存储，日清理只保留最近 keepDays 天
function pruneOld(keepDays = 90) {
  let removed = 0;
  try {
    const n = Math.max(30, Math.min(365, Math.round(Number(keepDays) || 90)));
    const cutoff = new Date(); cutoff.setDate(cutoff.getDate() - n);
    const cutoffDay = localDay(cutoff.getTime());
    if (!cutoffDay) return 0;
    const db = usageDb();
    const info = db.prepare('DELETE FROM credit_usage WHERE usage_date < ? AND usage_date != \'\'').run(cutoffDay);
    removed = Number(info.changes) || 0;
    if (removed > 0) log('usage', `积分用量清理：删除 ${cutoffDay} 之前的 ${removed} 行`);
  } catch (_) {}
  return removed;
}

// walkJsonl / parseFile / sessionOwners / copySessionIds 供 ratelimit-scan.js 复用同一套
// 只读遍历与 per-file 缓存纪律（避免两套会话文件扫描逻辑漂移）。
module.exports = { scanTokens, syncCredits, syncCreditsUid, queryCredits, pruneOld, walkJsonl, parseFile, sessionOwners, copySessionIds };
