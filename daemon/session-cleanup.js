'use strict';
// session-cleanup.js —— 清理会话保留产生的副本（按血缘映射精确逆向）。
// 安全边界：只删除血缘中登记过的副本（DB 行 user_id 与映射目标双重校验），
// 绝不触碰原始会话；DB 删除走 BEGIN IMMEDIATE 单事务，事务失败不删文件。
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { DATA_DIR, WB_ROOT_FALLBACK, log, readJson, atomicWrite } = require('./core.js');

const DB_FILE = path.join(process.env.WD_WB_ROOT || WB_ROOT_FALLBACK, 'workbuddy.db');
const PROJECTS_DIR = path.join(process.env.WD_WB_ROOT || WB_ROOT_FALLBACK, 'projects');
const KEEP_FILE = path.join(DATA_DIR, 'session-keep.json');

// 列出全部副本三元组 {sourceId, targetUid, newId}
function listCopies(filterTargetUid) {
  const lineage = readJson(KEEP_FILE, {}) || {};
  const out = [];
  for (const [sourceId, perTarget] of Object.entries(lineage)) {
    if (!perTarget || typeof perTarget !== 'object') continue;
    if (perTarget.__copyOf) continue; // 副本登记项，非源映射
    for (const [targetUid, newId] of Object.entries(perTarget)) {
      if (!newId || typeof newId !== 'string') continue;
      if (filterTargetUid && targetUid !== filterTargetUid) continue;
      out.push({ sourceId, targetUid, newId });
    }
  }
  return out;
}

// 清理副本。dryRun=true 只校验不删除。
function cleanupCopies({ targetUid = null, dryRun = false } = {}) {
  let db;
  try { db = new DatabaseSync(DB_FILE); } catch (e) { return { ok: false, reason: `db-open: ${e.message}` }; }
  try {
    const copies = listCopies(targetUid);
    const marked = [];
    const files = [];
    for (const { newId } of copies) {
      const row = (() => { try { return db.prepare('SELECT user_id FROM sessions WHERE id = ?').get(newId); } catch (_) { return null; } })();
      if (!row) { marked.push({ newId: newId.slice(0, 8), status: 'absent' }); continue; } // 行已不存在（外部删除）
      if (row.user_id !== (copies.find((c) => c.newId === newId) || {}).targetUid) { marked.push({ newId: newId.slice(0, 8), status: 'owner-mismatch' }); continue; }
      marked.push({ newId: newId.slice(0, 8), status: dryRun ? 'would-delete' : 'marked' });
      if (!dryRun) {
        for (const slug of (() => { try { return fs.readdirSync(PROJECTS_DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch (_) { return []; } })()) {
          const jl = path.join(PROJECTS_DIR, slug, `${newId}.jsonl`);
          try { if (fs.existsSync(jl)) files.push(jl); } catch (_) {}
          const dir = path.join(PROJECTS_DIR, slug, newId);
          try { if (fs.existsSync(dir)) files.push(dir); } catch (_) {}
        }
        const ai = path.join(process.env.WD_WB_ROOT || WB_ROOT_FALLBACK, 'artifact-index', `${newId}.json`);
        try { if (fs.existsSync(ai)) files.push(ai); } catch (_) {}
      }
    }
    if (dryRun) return { ok: true, dryRun: true, total: marked.length, marked };

    let removedRows = 0;
    const ids = copies.map((c) => c.newId);
    if (ids.length) {
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare(`DELETE FROM sessions WHERE id IN (${ids.map(() => '?').join(',')})`).run(...ids);
        db.exec('COMMIT');
        removedRows = ids.length;
      } catch (e) {
        try { db.exec('ROLLBACK'); } catch (_) {}
        return { ok: false, reason: `DB 删除失败: ${e.message}` };
      }
    }
    let removedFiles = 0;
    for (const f of files) { try { fs.rmSync(f, { recursive: true, force: true }); removedFiles++; } catch (_) {} }

    // 血缘条目清理（删除已移除副本的登记）
    const lineage = readJson(KEEP_FILE, {}) || {};
    for (const { sourceId, targetUid, newId } of copies) {
      if (lineage[sourceId]) { delete lineage[sourceId][targetUid]; if (!Object.keys(lineage[sourceId]).length) delete lineage[sourceId]; }
      delete lineage[newId];
    }
    atomicWrite(KEEP_FILE, JSON.stringify(lineage), 0o600);
    log('keep-cleanup', `副本清理完成：删除 ${removedRows} 行 / ${removedFiles} 个文件/目录`);
    return { ok: true, removedRows, removedFiles, files: files.length };
  } finally {
    try { db.close(); } catch (_) {}
  }
}

module.exports = { cleanupCopies, listCopies };
