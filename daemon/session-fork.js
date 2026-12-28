'use strict';
// session-fork.js —— 会话分支（原版 session-fork 的 daemon 化版，不依赖页面操作）。
// 把某会话的本机记录按「消息锚点（第 n 条消息）」切成前段 → 新会话：
//   - 只保留到所选消息所在轮次结束（下一条 message 之前），之后内容不纳入；源会话不被修改；
//   - 新 jsonl 每行重绑顶层 sessionId → 新 UUID；附件目录一并复制；
//   - 官方 SQLite sessions 表 INSERT 新行（BEGIN IMMEDIATE 单事务，失败回滚并清文件）。
// 安全边界：只 INSERT 官方库新行；id 严格校验；只在 projects 目录内读写。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { log, atomicWrite, withUidLock } = require('./core.js');
const adapter = require('./adapter.js');

const PROJECTS_DIR = adapter.PROJECTS_DIR;
const DB_FILE = adapter.DB_FILE;
const ROLES = new Set(['user', 'assistant']);
const TITLE_LIMIT = 80;
const DEFAULT_SUFFIX = ' · 分支';

function validSessionId(id) { return typeof id === 'string' && /^[A-Za-z0-9_-]{8,80}$/.test(id); }

function findJsonl(sessionId) {
  let slugs = [];
  try { slugs = fs.readdirSync(PROJECTS_DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch (_) { return null; }
  for (const slug of slugs) {
    const file = path.join(PROJECTS_DIR, slug, sessionId + '.jsonl');
    if (fs.existsSync(file)) return { slug, file };
  }
  return null;
}

function messageText(rec) {
  if (!rec || !Array.isArray(rec.content)) return '';
  let out = '';
  for (const item of rec.content) if (item && typeof item.text === 'string') out += item.text;
  return out.trim();
}
function userQueryText(rec) {
  const raw = messageText(rec);
  if (!raw) return '';
  const m = raw.match(/<user_query>([\s\S]*?)<\/user_query>/);
  if (m) return m[1].trim();
  if (/^\s*<(?:system|context|attachment)/i.test(raw)) return '';
  return raw;
}

function parseRecords(text) {
  const records = []; let skipped = 0;
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { records.push({ line, value: JSON.parse(line) }); } catch (_) { skipped++; }
  }
  return { records, skipped };
}

function buildAnchors(records) {
  const anchors = [];
  records.forEach((entry, index) => {
    const r = entry.value;
    if (!r || r.type !== 'message' || !ROLES.has(r.role)) return;
    const text = r.role === 'user' ? userQueryText(r) : messageText(r);
    if (!text) return;
    anchors.push({ n: anchors.length + 1, index, role: r.role, timestamp: Number(r.timestamp) || 0, chars: text.length, preview: text.replace(/\s+/g, ' ').slice(0, 70) });
  });
  return anchors;
}

function resolveAnchor(spec, anchors) {
  if (spec === undefined || spec === null || spec === true) return null;
  const text = String(spec).replace(/^#/, '').trim();
  if (!text) return null;
  if (/^\d+$/.test(text)) { const n = Number(text); return anchors.find((a) => a.n === n) || null; }
  for (let i = anchors.length - 1; i >= 0; i--) {
    const t = anchors[i].timestamp ? new Date(anchors[i].timestamp).toISOString().slice(5, 16).replace('T', ' ') : '';
    if (t && t.includes(text)) return anchors[i];
  }
  return null;
}

// 切点：锚点所在轮结束（下一条 message 之前），保留完整工具调用链
function cutIndexFor(anchor, records) {
  for (let i = anchor.index + 1; i < records.length; i++) {
    if (records[i].value && records[i].value.type === 'message') return i;
  }
  return records.length;
}

function forkedTitle(title, suffix = DEFAULT_SUFFIX) {
  const base = String(title || '').trim() || '新会话';
  const room = Math.max(1, TITLE_LIMIT - suffix.length);
  return (base.length > room ? base.slice(0, room) : base) + suffix;
}

// 解析并规划（纯函数，不写盘）
function planFork(text, spec) {
  const parsed = parseRecords(text);
  if (!parsed.records.length) return { ok: false, reason: '会话记录为空' };
  const anchors = buildAnchors(parsed.records);
  if (!anchors.length) return { ok: false, reason: '会话里没有可分叉的消息' };
  const anchor = resolveAnchor(spec, anchors);
  if (!anchor) return { ok: false, reason: `锚点无法解析：${String(spec)}（可用 #序号 或 MM-DD HH:MM）`, anchors };
  const cut = cutIndexFor(anchor, parsed.records);
  const kept = parsed.records.slice(0, cut);
  const keptAnchors = anchors.filter((a) => a.index < cut);
  if (!keptAnchors.length) return { ok: false, reason: '分叉点之前没有可保留的消息' };
  return { ok: true, anchor, anchors, keep: keptAnchors.length, drop: anchors.length - keptAnchors.length, kept, keptRecords: kept.length, droppedRecords: parsed.records.length - kept.length };
}

function listAnchors(sessionId) {
  if (!validSessionId(sessionId)) return { ok: false, error: '会话 id 无效' };
  const hit = findJsonl(sessionId);
  if (!hit) return { ok: false, error: '找不到会话记录文件' };
  let text; try { text = fs.readFileSync(hit.file, 'utf8'); } catch (e) { return { ok: false, error: '读取失败: ' + e.message }; }
  const parsed = parseRecords(text);
  const anchors = buildAnchors(parsed.records);
  return { ok: true, sessionId, skippedLines: parsed.skipped, anchors: anchors.map((a) => ({ n: a.n, role: a.role, ts: a.timestamp, preview: a.preview, chars: a.chars })) };
}

// 执行分叉：写新 jsonl + 附件 + DB 行
function forkSession(sessionId, until) { return withUidLock('#store', () => forkSessionInner(sessionId, until)); }
function forkSessionInner(sessionId, until) {
  if (!validSessionId(sessionId)) return { ok: false, error: '会话 id 无效' };
  if (until === undefined || until === null || until === '') return { ok: false, error: '缺少分叉锚点（until = 消息序号或时间）' };
  const hit = findJsonl(sessionId);
  if (!hit) return { ok: false, error: '找不到会话记录文件' };
  let text; try { text = fs.readFileSync(hit.file, 'utf8'); } catch (e) { return { ok: false, error: '读取失败: ' + e.message }; }
  if (text.length > 64 * 1024 * 1024) return { ok: false, error: '会话过大（>64MB），拒绝处理' };
  const plan = planFork(text, until);
  if (!plan.ok) return plan;

  let db;
  try { db = new DatabaseSync(DB_FILE); } catch (e) { return { ok: false, error: 'db-open: ' + e.message }; }
  const newId = crypto.randomUUID();
  const newJsonl = path.join(PROJECTS_DIR, hit.slug, `${newId}.jsonl`);
  const srcDir = path.join(PROJECTS_DIR, hit.slug, sessionId);
  const newDir = path.join(PROJECTS_DIR, hit.slug, newId);
  try {
    const row = db.prepare('SELECT * FROM sessions WHERE id = ? AND deleted_at IS NULL').get(sessionId);
    if (!row) return { ok: false, error: '官方库中找不到该会话（可能已删除）' };
    const columns = db.prepare('PRAGMA table_info(sessions)').all().map((c) => c.name);
    const newTitle = forkedTitle(row.title);
    // 1) 新 jsonl：保留原始行，只重绑顶层 sessionId
    const lines = plan.kept.map((entry) => {
      const v = entry.value;
      if (typeof v.sessionId === 'string') v.sessionId = newId;
      return JSON.stringify(v);
    });
    atomicWrite(newJsonl, lines.join('\n') + '\n', 0o600);
    // 2) 附件目录
    try { if (fs.existsSync(srcDir)) fs.cpSync(srcDir, newDir, { recursive: true, errorOnExist: false, force: false }); } catch (_) {}
    // 3) DB 插入
    const now = Date.now();
    const vals = columns.map((c) => {
      if (c === 'id') return newId;
      if (c === 'title') return newTitle;
      if (c === 'created_at' || c === 'updated_at' || c === 'last_activity_at') return now;
      if (c === 'agent_dirty') return 0;
      if (c === 'agent_dirty_at' || c === 'agent_last_synced' || c === 'verified_at') return null;
      if (c === 'parent_session_id' || c === 'forked_from') return sessionId;
      return row[c] ?? null;
    });
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(`INSERT INTO sessions (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`).run(...vals);
      db.exec('COMMIT');
    } catch (e) { try { db.exec('ROLLBACK'); } catch (_) {} throw e; }
    // 脏索引登记：新分支标记为待校验
    try { require('./session-maint.js').dirtyMarkBatch(String(row.user_id || ''), [newId], 'copyForked'); } catch (_) {}
    log('fork', `会话分支 ${sessionId.slice(0, 8)}… → ${newId.slice(0, 8)}…（保留 ${plan.keep} 条消息，丢弃 ${plan.drop} 条）`);
    return { ok: true, sourceId: sessionId, newId, title: newTitle, keep: plan.keep, drop: plan.drop, keptRecords: plan.keptRecords, droppedRecords: plan.droppedRecords };
  } catch (e) {
    try { fs.existsSync(newJsonl) && fs.unlinkSync(newJsonl); } catch (_) {}
    try { fs.existsSync(newDir) && fs.rmSync(newDir, { recursive: true, force: true }); } catch (_) {}
    return { ok: false, error: e.message };
  } finally { try { db.close(); } catch (_) {} }
}

module.exports = { listAnchors, planFork, forkSession, buildAnchors };
