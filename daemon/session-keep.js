'use strict';
// session-keep.js —— 会话保留：切换账号时把源账号的会话复制映射到目标账号。
// 数据面（零注入）：官方 SQLite sessions 表（INSERT 新行）+ projects/<slug>/<id>.jsonl 复制
// （逐行重绑顶层 sessionId）+ 会话附件目录复制。
// 安全边界：只 INSERT 官方库新行（BEGIN IMMEDIATE 单会话事务 + 失败回滚并清理已复制文件），
// 不 UPDATE/DELETE 任何官方行；幂等靠血缘映射（同一源会话对同一目标只复制一次）。
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { DATA_DIR, log, atomicWrite, readJson, sleep } = require('./core.js');
const pp = require('./platform-paths.js');

const WB_ROOT = pp.wbRoot();
const DB_FILE = pp.dbFile();
const PROJECTS_DIR = pp.projectsDir();
const KEEP_FILE = path.join(DATA_DIR, 'session-keep.json');
const HISTORY_FILE = path.join(DATA_DIR, 'keep-history.json');
const DEFAULT_LIMIT = 50;

function lineageRead() { return readJson(KEEP_FILE, {}) || {}; }
function lineageMark(sourceId, targetUid, newId, rootSourceId) {
  const m = lineageRead();
  m[sourceId] = m[sourceId] || {};
  const prev = m[sourceId][targetUid];
  m[sourceId][targetUid] = newId;
  // 副本登记：副本本身不可再被复制（防止 A→B→A 来回切换时副本翻倍）
  if (rootSourceId) m[newId] = { __copyOf: rootSourceId };
  if (!prev || rootSourceId) atomicWrite(KEEP_FILE, JSON.stringify(m), 0o600);
  return !prev; // true = 首次复制
}

// projects 全量索引：sessionId → {jsonl 路径, slug}（异步分片，避免阻塞事件循环）
async function buildJsonlIndex() {
  const index = new Map();
  let slugs = [];
  try { slugs = (await fsp.readdir(PROJECTS_DIR, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name); } catch (_) { return index; }
  for (const slug of slugs) {
    const dir = path.join(PROJECTS_DIR, slug);
    let entries; try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch (_) { continue; }
    for (const e of entries) {
      if (e.isFile() && e.name.endsWith('.jsonl')) index.set(e.name.replace(/\.jsonl$/, ''), { jsonl: path.join(dir, e.name), slug });
    }
    await sleep(0);
  }
  return index;
}

function openWritable() {
  return new DatabaseSync(DB_FILE); // 可写连接（官方库为 WAL，多连接安全）
}

function tableColumns(db, table) {
  return db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
}

// 核心复制：sourceUid 的会话 → targetUid；limit<=0 表示全量复制（血缘幂等）
// onProgress({copied,skipped,failed,total})：逐条回调，供切换任务向面板上报同步进度（total=扫描到的会话总数）
async function preserveSessions(sourceUid, targetUid, limit = DEFAULT_LIMIT, onProgress = null) {
  if (sourceUid === targetUid) return { copied: 0, skipped: 0, failed: 0, reason: 'same-account' };
  const all = !(limit > 0);
  let db;
  try { db = openWritable(); } catch (e) { return { copied: 0, skipped: 0, failed: 0, reason: `db-open: ${e.message}` }; }

  try {
    const columns = tableColumns(db, 'sessions');
    // 多取一些再过滤副本，避免副本占满 limit 配额（来回切换场景）；全量模式不加 LIMIT
    const fetchN = all ? -1 : Math.max(limit * 3, limit + 20);
    const rows = db.prepare(
      `SELECT * FROM sessions WHERE user_id = ? AND deleted_at IS NULL AND COALESCE(is_background_automation,0)=0 ORDER BY updated_at DESC LIMIT ?`
    ).all(sourceUid, fetchN);
    const lineage = lineageRead();
    const index = await buildJsonlIndex();

    let copied = 0, skipped = 0, failed = 0;
    let sinceFlush = 0;
    const details = [];
    const flushLineage = () => atomicWrite(KEEP_FILE, JSON.stringify(lineage), 0o600);
    const total = rows.length;
    const tick = () => { if (onProgress) { try { onProgress({ copied, skipped, failed, total }); } catch (_) {} } };
    tick();
    for (const row of rows) {
      if (!all && copied >= limit) { break; }
      // 本身是副本的会话不再复制（副本只属于它的目标账号）
      if (lineage[row.id] && lineage[row.id].__copyOf) { skipped++; tick(); continue; }
      const already = lineage[row.id] && lineage[row.id][targetUid];
      if (already) { skipped++; tick(); continue; }
      const meta = index.get(row.id);
      if (!meta) { failed++; details.push({ id: row.id.slice(0, 8), reason: 'jsonl-missing' }); tick(); continue; }

      const newId = crypto.randomUUID();
      const newJsonl = path.join(PROJECTS_DIR, meta.slug, `${newId}.jsonl`);
      const srcDir = path.join(PROJECTS_DIR, meta.slug, row.id);
      const newDir = path.join(PROJECTS_DIR, meta.slug, newId);

      try {
        // 1) 复制 jsonl（逐行重绑顶层 sessionId）
        const raw = await fsp.readFile(meta.jsonl, 'utf8');
        let hasMessage = false;
        const lines = raw.split('\n').filter((l) => l.trim()).map((l) => {
          try {
            const obj = JSON.parse(l);
            if (obj.type === 'message') hasMessage = true;
            if (typeof obj.sessionId === 'string') obj.sessionId = newId;
            return JSON.stringify(obj);
          } catch (_) { return l; }
        });
        if (!hasMessage) { skipped++; details.push({ id: row.id.slice(0, 8), reason: 'no-message' }); tick(); continue; }
        atomicWrite(newJsonl, lines.join('\n') + '\n', 0o644);

        // 2) 附件目录
        try {
          if (fs.existsSync(srcDir)) await fsp.cp(srcDir, newDir, { recursive: true, force: false });
        } catch (_) { /* 附件缺失不阻断 */ }

        // 3) DB 插入（单会话事务；失败回滚 DB 并清理已复制文件）
        const now = Date.now();
        const vals = columns.map((c) => {
          if (c === 'id') return newId;
          if (c === 'user_id') return targetUid;
          if (c === 'created_at' || c === 'updated_at' || c === 'last_activity_at') return now;
          if (c === 'agent_dirty') return 0;
          if (c === 'agent_dirty_at' || c === 'agent_last_synced' || c === 'verified_at') return null;
          return row[c] ?? null;
        });
        const placeholders = columns.map(() => '?').join(',');
        db.exec('BEGIN IMMEDIATE');
        try {
          db.prepare(`INSERT INTO sessions (${columns.join(',')}) VALUES (${placeholders})`).run(...vals);
          db.exec('COMMIT');
        } catch (e) {
          try { db.exec('ROLLBACK'); } catch (_) {}
          throw e;
        }

        lineage[row.id] = lineage[row.id] || {};
        lineage[row.id][targetUid] = newId;
        lineage[newId] = { __copyOf: row.id }; // 副本不可再被复制，防 A→B→A 翻倍
        if (++sinceFlush >= 25) { flushLineage(); sinceFlush = 0; }
        copied++;
        details.push({ id: row.id.slice(0, 8), newId: newId.slice(0, 8), title: String(row.title || '').slice(0, 30) });
        tick();
        await sleep(0); // 每条让出事件循环，保证 /api/ping 探活不被阻塞
      } catch (e) {
        failed++;
        details.push({ id: row.id.slice(0, 8), reason: e.message.slice(0, 60) });
        tick();
        // 清理半成品
        try { fs.existsSync(newJsonl) && fs.unlinkSync(newJsonl); } catch (_) {}
        try { fs.existsSync(newDir) && fs.rmSync(newDir, { recursive: true, force: true }); } catch (_) {}
      }
    }
    if (sinceFlush) flushLineage();
    log('keep', `会话保留 ${sourceUid.slice(0, 8)}…→${targetUid.slice(0, 8)}…：复制 ${copied} · 跳过 ${skipped} · 失败 ${failed}${all ? '（全量）' : ''}`);
    return { copied, skipped, failed, total: rows.length, details: details.slice(0, 20) };
  } finally {
    db.close();
  }
}

// ---- 面板/控制台展示面：各账号会话数、保留历史、血缘映射数 ----

// 各账号会话数（只读查询；失败返回空数组不抛出）
function sessionCounts() {
  let db;
  try { db = new DatabaseSync(DB_FILE, { readOnly: true }); } catch (_) { return []; }
  try {
    return db.prepare(
      `SELECT user_id AS uid, COUNT(*) AS sessions, MAX(updated_at) AS lastActive
       FROM sessions WHERE deleted_at IS NULL AND COALESCE(is_background_automation,0)=0
       GROUP BY user_id`
    ).all().map((r) => ({ uid: r.uid, sessions: Number(r.sessions) || 0, lastActive: Number(r.lastActive) || 0 }));
  } catch (_) { return []; } finally { try { db.close(); } catch (_) {} }
}

function lineageCount() { return Object.keys(lineageRead()).length; }

const HISTORY_MAX = 30;
function historyRead() { return readJson(HISTORY_FILE, []) || []; }
function historyAppend(entry) {
  const list = historyRead();
  list.unshift({ at: Date.now(), ...entry });
  atomicWrite(HISTORY_FILE, JSON.stringify(list.slice(0, HISTORY_MAX), null, 2), 0o600);
}

module.exports = { preserveSessions, sessionCounts, historyAppend, historyRead, lineageCount };
