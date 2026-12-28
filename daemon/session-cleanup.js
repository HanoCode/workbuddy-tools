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
// 归属校验是删除的前提：owner-mismatch 的副本完全不碰（DB 行 / 文件 / 血缘都不动）；
// absent（DB 行已不存在）的副本只清孤儿文件与血缘登记。文件先于 DB 删除：崩溃窗口复跑可收敛。
function cleanupCopies({ targetUid = null, dryRun = false } = {}) {
  let db;
  try { db = new DatabaseSync(DB_FILE); } catch (e) { return { ok: false, reason: `db-open: ${e.message}` }; }
  try {
    const copies = listCopies(targetUid);
    // 目录清单一次建立（此前每副本重扫全 projects 树，3322 副本 × 148 目录 ≈ 49 万次 existsSync）
    const slugs = (() => { try { return fs.readdirSync(PROJECTS_DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch (_) { return []; } })();
    const collectFiles = (newId) => {
      const out = [];
      for (const slug of slugs) {
        const jl = path.join(PROJECTS_DIR, slug, `${newId}.jsonl`);
        try { if (fs.existsSync(jl)) out.push(jl); } catch (_) {}
        const dir = path.join(PROJECTS_DIR, slug, newId);
        try { if (fs.existsSync(dir)) out.push(dir); } catch (_) {}
      }
      const ai = path.join(process.env.WD_WB_ROOT || WB_ROOT_FALLBACK, 'artifact-index', `${newId}.json`);
      try { if (fs.existsSync(ai)) out.push(ai); } catch (_) {}
      return out;
    };
    const marked = [];
    const mismatch = new Set();
    const verifiedIds = []; // DB 行存在且 user_id 与血缘目标一致 → 可删
    const orphanIds = [];   // DB 行已不存在 → 只清文件与血缘
    const files = [];
    for (const c of copies) {
      const row = (() => { try { return db.prepare('SELECT user_id FROM sessions WHERE id = ?').get(c.newId); } catch (_) { return null; } })();
      if (!row) {
        marked.push({ newId: c.newId.slice(0, 8), status: dryRun ? 'would-delete-orphan' : 'absent' });
        orphanIds.push(c.newId);
        files.push(...collectFiles(c.newId));
        continue;
      }
      if (String(row.user_id) !== String(c.targetUid)) {
        mismatch.add(c.newId);
        marked.push({ newId: c.newId.slice(0, 8), status: 'owner-mismatch', owner: String(row.user_id).slice(0, 8) });
        continue;
      }
      marked.push({ newId: c.newId.slice(0, 8), status: dryRun ? 'would-delete' : 'marked' });
      verifiedIds.push(c.newId);
      files.push(...collectFiles(c.newId));
    }
    if (dryRun) return { ok: true, dryRun: true, total: marked.length, marked, files: files.length, deletable: verifiedIds.length, orphans: orphanIds.length, mismatch: mismatch.size };

    // 1) 文件先行删除（行未删前崩溃 → 复跑重走 verified 分支收敛；不产生不可恢复孤儿）
    let removedFiles = 0;
    for (const f of files) { try { fs.rmSync(f, { recursive: true, force: true }); removedFiles++; } catch (_) {} }

    // 2) DB 删除（只删校验通过的行——此前把 mismatch/absent 的 id 也放进 DELETE，血缘误标时会删掉别人账号的会话）
    let removedRows = 0;
    if (verifiedIds.length) {
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare(`DELETE FROM sessions WHERE id IN (${verifiedIds.map(() => '?').join(',')})`).run(...verifiedIds);
        db.exec('COMMIT');
        removedRows = verifiedIds.length;
      } catch (e) {
        try { db.exec('ROLLBACK'); } catch (_) {}
        return { ok: false, reason: `DB 删除失败: ${e.message}`, removedFiles };
      }
    }

    // 3) 血缘登记清理（只清 verified + absent；mismatch 的映射保留——它仍真实存在）
    const lineage = readJson(KEEP_FILE, {}) || {};
    for (const c of copies) {
      if (mismatch.has(c.newId)) continue;
      if (lineage[c.sourceId]) { delete lineage[c.sourceId][c.targetUid]; if (!Object.keys(lineage[c.sourceId]).length) delete lineage[c.sourceId]; }
      delete lineage[c.newId];
    }
    atomicWrite(KEEP_FILE, JSON.stringify(lineage), 0o600);
    log('keep-cleanup', `副本清理完成：删除 ${removedRows} 行 / ${removedFiles} 个文件/目录${mismatch.size ? `（跳过归属不符 ${mismatch.size}）` : ''}`);
    return { ok: true, removedRows, removedFiles, files: files.length, mismatch: mismatch.size, orphans: orphanIds.length };
  } finally {
    try { db.close(); } catch (_) {}
  }
}

module.exports = { cleanupCopies, listCopies };
