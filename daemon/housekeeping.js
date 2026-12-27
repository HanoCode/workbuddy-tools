'use strict';
// housekeeping.js —— 会话备份体积体检与回收（原版 session-backup-housekeeping.js 移植）。
// 背景：客户端会在每个会话目录保存「文件修改前快照」modify_backup_v2 + .modify_backup_meta（用于撤销）。
// 它按被改文件全量留底：一次会话整理/删除大目录（如搬走微信/飞书/模型权重），单会话就能占十几 GB 且永不过期。
// 策略：默认单会话上限 2GB；只处理超过 minAge（默认 1h）未变动的会话（避免撞上正在写入的快照）；
//      回收顺序：先删 .modify_backup_meta（索引），再删 modify_backup_v2 —— 不碰消息、任务、产物文件。
// 安全边界：只删上述两处；路径固定拼在 workspace/sessions/<id>/ 下；拒绝符号链接目录目标。
const fs = require('node:fs');
const path = require('node:path');
const adapter = require('./adapter.js');

const DEFAULT_LIMIT_BYTES = 2 * 1024 * 1024 * 1024;
const DEFAULT_MIN_AGE_MS = 60 * 60 * 1000;
const SCAN_CAP_FACTOR = 1.25;

function sessionsRoot() { return path.join(adapter.WB_ROOT, 'workspace', 'sessions'); }

function dirBytes(dir, capBytes) {
  let bytes = 0, files = 0, capped = false;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    let entries; try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch (_) { continue; }
    for (const e of entries) {
      const p = path.join(cur, e.name);
      if (e.isDirectory()) { stack.push(p); continue; }
      if (!e.isFile()) continue;
      try { bytes += fs.lstatSync(p).size; files++; } catch (_) {}
      if (bytes > capBytes) return { bytes, files, capped: true };
    }
  }
  return { bytes, files, capped };
}

function measure(sessionId, cap) {
  const base = path.join(sessionsRoot(), sessionId);
  const backupDir = path.join(base, 'modify_backup_v2');
  let st; try { st = fs.lstatSync(backupDir); } catch (_) { return null; }
  if (!st.isDirectory() || st.isSymbolicLink()) return null;
  const m = dirBytes(backupDir, cap);
  return { id: sessionId, backupDir, bytes: m.bytes, files: m.files, capped: m.capped, mtimeMs: st.mtimeMs };
}

function listSessionDirs() {
  try { return fs.readdirSync(sessionsRoot(), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch (_) { return []; }
}

// 只体检不删除
function scan({ limitMb } = {}) {
  const limit = Math.max(1, Number(limitMb) || DEFAULT_LIMIT_BYTES / 1024 / 1024) * 1024 * 1024;
  const cap = Math.round(limit * SCAN_CAP_FACTOR);
  const rows = [];
  for (const id of listSessionDirs()) { const r = measure(id, cap); if (r && r.files > 0) rows.push(r); }
  rows.sort((a, b) => b.bytes - a.bytes);
  return { root: sessionsRoot(), limitBytes: limit, sessions: rows.length, totalBytes: rows.reduce((n, r) => n + r.bytes, 0), rows: rows.slice(0, 50) };
}

// 超过上限的会话整份回收修改前备份
function prune({ limitMb, minAgeMs, dryRun = false } = {}) {
  const limit = Math.max(1, Number(limitMb) || DEFAULT_LIMIT_BYTES / 1024 / 1024) * 1024 * 1024;
  const minAge = Math.max(0, Number(minAgeMs) || DEFAULT_MIN_AGE_MS);
  const now = Date.now();
  const cap = Math.round(limit * SCAN_CAP_FACTOR);
  const res = { dryRun, limitBytes: limit, minAgeMs: minAge, scanned: 0, pruned: [], skipped: [], freedBytes: 0 };
  for (const id of listSessionDirs()) {
    res.scanned++;
    const row = measure(id, cap);
    if (!row || row.bytes <= limit) continue;
    if (now - row.mtimeMs < minAge) { res.skipped.push({ id: id.slice(0, 8), reason: 'recent', bytes: row.bytes }); continue; }
    if (dryRun) { res.pruned.push({ id: id.slice(0, 8), bytes: row.bytes, files: row.files, capped: row.capped }); res.freedBytes += row.bytes; continue; }
    try {
      const base = path.join(sessionsRoot(), id);
      const metaDir = path.join(base, '.modify_backup_meta');
      try { const m = fs.lstatSync(metaDir); if (m.isDirectory() && !m.isSymbolicLink()) fs.rmSync(metaDir, { recursive: true, force: true }); } catch (_) {}
      fs.rmSync(row.backupDir, { recursive: true, force: true });
      res.pruned.push({ id: id.slice(0, 8), bytes: row.bytes, files: row.files, capped: row.capped });
      res.freedBytes += row.bytes;
    } catch (e) { res.skipped.push({ id: id.slice(0, 8), reason: 'error', error: String(e.message).slice(0, 100) }); }
  }
  return res;
}

module.exports = { scan, prune, DEFAULT_LIMIT_BYTES, DEFAULT_MIN_AGE_MS };
