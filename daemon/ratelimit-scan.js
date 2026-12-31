'use strict';
// ratelimit-scan.js —— 只读扫描本地官方会话日志，为限流台账补充「恢复实证」与客户端侧限流事件。
// 借鉴 NextAgentX client_limits.rs / magicapple123 README §5 的工程思路（仅设计，不复制代码）：
//   · 只读硬约束：绝不写官方 SQLite / 官方 jsonl；唯一写操作是自身扫描缓存与 ratelimit 台账。
//   · 尾部有界读取：32KB 起翻倍，上限 2MB；解析前做廉价子串预筛；缓存键 = 路径 + (mtime,size)。
//   · 只认结构完整的官方报错（结构化 error 字段），不扫正文，避免把「引用过这句话的回复」当真限流。
//   · 反证优先：限流事件之后的「成功模型活动」（含 usage 计数）作为 evidenceAt 写入台账。
// 时区：数字/ISO 重置时间统一走 free-quota.normalizeReset；文案里的 UTC+8 归一后仍走同一时间戳口径。
const fs = require('node:fs');
const path = require('node:path');
const { DATA_DIR, atomicWrite, readJson, log } = require('./core.js');
const usage = require('./usage.js');
const ratelimit = require('./ratelimit.js');
const freeQuota = require('./free-quota.js');

const CACHE_FILE = path.join(DATA_DIR, 'ratelimit-scan-cache.json');
const TAIL_START = 32 * 1024;
const TAIL_MAX = 2 * 1024 * 1024;
const MAX_FILES = 2000;
const CACHE_MAX = 3000;
const CHEAP_LIMIT = /6000|6004|reset at|额度耗尽|配额|rate.?limit|用量限制|频率限制/i;
const CHEAP_USAGE = /input_tokens|output_tokens|prompt_tokens|completion_tokens|inputTokens|outputTokens/;
const TOKEN_KEYS = ['input_tokens', 'output_tokens', 'prompt_tokens', 'completion_tokens', 'inputTokens', 'outputTokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'];

function readCache() {
  const raw = readJson(CACHE_FILE, null);
  return raw && raw.files && typeof raw.files === 'object' ? raw : { version: 1, at: 0, files: {} };
}
function writeCache(c) {
  try {
    const files = {};
    let n = 0;
    for (const [k, v] of Object.entries(c.files)) { files[k] = v; if (++n >= CACHE_MAX) break; }
    atomicWrite(CACHE_FILE, JSON.stringify({ version: 1, at: Date.now(), files }), 0o600);
  } catch (_) {}
}

function timestamp(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v < 1e12 ? v * 1000 : v;
  if (typeof v === 'string' && v.trim()) {
    const n = Number(v); if (Number.isFinite(n)) return n < 1e12 ? n * 1000 : n;
    const p = Date.parse(v); if (Number.isFinite(p)) return p;
  }
  return NaN;
}

// 尾部有界读取：从 TAIL_START 起翻倍，直到解析出至少一条完整行或读尽文件；丢弃首行残片。
function tailLines(file) {
  let size = TAIL_START;
  let st;
  try { st = fs.statSync(file); } catch (_) { return []; }
  while (size <= TAIL_MAX) {
    const start = Math.max(0, st.size - size);
    const len = Math.min(size, st.size - start);
    if (len <= 0) return [];
    let text = '';
    try {
      const fd = fs.openSync(file, 'r');
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, start);
      fs.closeSync(fd);
      text = buf.toString('utf8');
    } catch (_) { return []; }
    if (start > 0) text = text.slice(text.indexOf('\n') + 1);
    const lines = text.split(/\r?\n/).filter((l) => l.trim());
    if (lines.length >= 1 || start === 0 || size >= st.size) return lines;
    size *= 2;
  }
  return [];
}

function parseReset(msg, err) {
  const raw = err.resetAt ?? err.reset_at ?? err.expireAt ?? err.expire_at ?? err.expiredAt;
  if (raw !== undefined && raw !== null && raw !== '') {
    const n = freeQuota.normalizeReset(raw);
    if (n > 0) return n;
  }
  const m = /will reset at\s+(\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2})?)\s*UTC\+8/i.exec(msg);
  if (m) { const n = Date.parse(m[1].replace(' ', 'T') + '+08:00'); if (Number.isFinite(n)) return n; }
  return null;
}

function classify(rec) {
  if (!rec || typeof rec !== 'object' || rec.isSnapshotUpdate) return null;
  const ts = timestamp(rec.timestamp || rec.created_at || rec.createdAt || rec.startedAt);
  if (!Number.isFinite(ts)) return null;
  const model = String(rec.model || rec.modelId || rec.modelName
    || (rec.message && (rec.message.model || rec.message.modelId)) || '').slice(0, 120);
  // 1) 结构化官方限流报错（不扫正文）
  const err = rec.error || (rec.message && rec.message.error) || (rec.providerData && rec.providerData.error);
  if (err && typeof err === 'object') {
    const code = Number(err.code ?? err.errorCode ?? err.errCode);
    const msg = String(err.message || err.msg || '');
    if (ratelimit.CODES.has(code) || /will reset at|额度耗尽|配额.*(重置|用尽)|rate.?limit.*exceed/i.test(msg)) {
      return { kind: 'limit', ts, model, reasonCode: ratelimit.CODES.has(code) ? code : 6004, resetAt: parseReset(msg, err) };
    }
  }
  // 2) 成功模型活动：usage 字段里存在正 token 计数
  const u = (rec.message && rec.message.usage) || (rec.providerData && rec.providerData.usage) || rec.usage;
  if (u && typeof u === 'object' && TOKEN_KEYS.some((k) => Number(u[k]) > 0)) {
    return { kind: 'success', ts, model };
  }
  return null;
}

// 只读扫描：返回 { ok, scanned, parsed, limits, recorded, evidence, updated, truncated, at }
async function scan({ maxMs = 4000, maxFiles = MAX_FILES } = {}) {
  const t0 = Date.now();
  const cache = readCache();
  const files = usage.walkJsonl('', maxFiles);
  const owners = usage.sessionOwners();
  const copies = usage.copySessionIds();
  const alive = new Set(files);
  for (const k of Object.keys(cache.files)) if (!alive.has(k)) delete cache.files[k];
  const evidence = [];
  const limits = [];
  let scanned = 0, parsed = 0, truncated = false;
  for (const file of files) {
    if (Date.now() - t0 > maxMs) { truncated = true; break; }
    if (++scanned % 200 === 0) await new Promise((r) => setImmediate(r));
    const sessionId = path.basename(file, '.jsonl');
    if (copies.has(sessionId)) continue; // 副本会话内容与源相同，不重复计
    let st; try { st = fs.statSync(file); } catch (_) { continue; }
    const hit = cache.files[file];
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
      if (Array.isArray(hit.evidence)) evidence.push(...hit.evidence);
      if (Array.isArray(hit.limits)) limits.push(...hit.limits);
      continue;
    }
    const uid = owners.get(sessionId) || '';
    const ev = [], lim = [];
    for (const line of tailLines(file)) {
      if (!CHEAP_LIMIT.test(line) && !CHEAP_USAGE.test(line)) continue; // 廉价预筛
      let rec; try { rec = JSON.parse(line); } catch (_) { continue; }
      const c = classify(rec);
      if (!c) continue;
      if (c.kind === 'success' && uid && c.model) ev.push({ uid, modelId: c.model, at: c.ts });
      else if (c.kind === 'limit' && uid && c.model) lim.push({ uid, modelId: c.model, reasonCode: c.reasonCode, resetAt: c.resetAt, at: c.ts });
    }
    cache.files[file] = { mtimeMs: st.mtimeMs, size: st.size, evidence: ev.slice(-200), limits: lim.slice(-50) };
    evidence.push(...ev); limits.push(...lim);
    parsed++;
  }
  writeCache(cache);
  let recorded = 0;
  for (const l of limits) {
    const r = ratelimit.record({ uid: l.uid, modelId: l.modelId, reasonCode: l.reasonCode, resetAt: l.resetAt, source: 'scan' });
    if (r.ok && !r.deduped) recorded++;
  }
  const marked = ratelimit.markEvidence(evidence);
  return { ok: true, scanned, parsed, limits: limits.length, recorded, evidence: evidence.length, updated: marked.updated, truncated, at: Date.now() };
}

let lastScan = 0;
const INTERVAL_MS = 30 * 60 * 1000;
function due(now = Date.now()) { return now - lastScan >= INTERVAL_MS; }
// 低频巡检接线：失败不抛错、不阻断调度
async function tick() {
  if (!due()) return { ok: true, skipped: true, reason: '距上次扫描不足 30 分钟' };
  lastScan = Date.now();
  try { return await scan(); } catch (e) { log('ratelimit-scan', `巡检异常: ${e.message}`); return { ok: false, error: e.message }; }
}
function status() { return { lastScan, intervalMs: INTERVAL_MS, due: due(), cache: fs.existsSync(CACHE_FILE) }; }

module.exports = { scan, tick, due, status, classify, parseReset, tailLines };
