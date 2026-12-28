'use strict';
// trash.js —— 本机回收站：账号删除、配置包导入覆盖等破坏性操作先入站，可恢复/可永久清理。
// 安全边界：仅接收 DATA_DIR 与官方登录目录内的文件；恢复不覆盖内容不同的已存在文件；凭据文件权限 0600。
// 一致性：先登记（pending）再动原文件——崩溃后由 reconcilePendingTrash() 补完删除或保留原件。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DATA_DIR, atomicWrite, readJson, log } = require('./core.js');
const pool = require('./pool.js');

const TRASH_DIR = path.join(DATA_DIR, 'trash');
const INDEX_FILE = path.join(DATA_DIR, 'trash-index.json');
const ID_RE = /^[A-Za-z0-9_-]{4,64}$/;
const MAX_ITEMS = 100;

function readIndex() { const j = readJson(INDEX_FILE, { items: [] }) || { items: [] }; return Array.isArray(j.items) ? j : { items: [] }; }
function writeIndex(idx) { atomicWrite(INDEX_FILE, JSON.stringify(idx, null, 2), 0o600); }

function roots() {
  return [DATA_DIR, path.resolve(pool.APP_AUTH_DIR)];
}
function inAllowedRoot(file) {
  const abs = path.resolve(file);
  return roots().some((r) => abs === r || abs.startsWith(r + path.sep));
}

function put(kind, files = [], { label = '', metaEntries = null } = {}) {
  const id = `${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
  const dest = path.join(TRASH_DIR, id);
  const kept = [];
  try { fs.mkdirSync(dest, { recursive: true }); } catch (e) { return { ok: false, error: e.message }; }
  // 先登记 pending 条目再动原文件：崩溃后 reconcilePendingTrash 能按登记补完或保留原件
  const idx = readIndex();
  const entry = { id, kind: String(kind || 'misc'), label: String(label || '').slice(0, 120), createdAt: Date.now(), files: kept, metaEntries, pending: true };
  idx.items.unshift(entry);
  // 超限驱逐的条目：目录一并删除（否则泄漏且不可列出/恢复/清理）
  if (idx.items.length > MAX_ITEMS) {
    for (const ev of idx.items.slice(MAX_ITEMS)) {
      const evDir = path.join(TRASH_DIR, ev.id);
      if (evDir.startsWith(TRASH_DIR + path.sep)) { try { fs.rmSync(evDir, { recursive: true, force: true }); } catch (_) {} }
    }
    idx.items = idx.items.slice(0, MAX_ITEMS);
  }
  writeIndex(idx);
  for (const file of files) {
    const abs = path.resolve(String(file || ''));
    if (!inAllowedRoot(abs)) continue;
    try {
      const stat = fs.statSync(abs);
      if (!stat.isFile()) continue;
      const name = `${path.basename(abs)}.${kept.length}`;
      const copyTo = path.join(dest, name);
      fs.copyFileSync(abs, copyTo);
      fs.chmodSync(copyTo, 0o600);
      kept.push({ origin: abs, stored: copyTo, size: stat.size });
      writeIndex(idx); // 登记落盘后再删原件（索引不落后于已删除的文件）
      fs.unlinkSync(abs);
    } catch (_) { /* 文件不存在或忙碌，跳过 */ }
  }
  if (!kept.length && !metaEntries) {
    try { fs.rmSync(dest, { recursive: true, force: true }); } catch (_) {}
    const idx2 = readIndex();
    idx2.items = idx2.items.filter((i) => i.id !== id);
    writeIndex(idx2);
    return { ok: false, error: '没有可移入回收站的文件' };
  }
  entry.pending = false;
  writeIndex(idx);
  log('trash', `移入回收站 ${kind} ${label || id}（${kept.length} 文件）`);
  return { ok: true, id, files: kept.length, createdAt: entry.createdAt };
}

// 启动调和：崩溃遗留的 pending 条目——已复制成功的文件补删原件，未复制的保留原件
function reconcilePendingTrash() {
  const idx = readIndex();
  const pending = idx.items.filter((i) => i.pending === true);
  if (!pending.length) return 0;
  let resolved = 0;
  for (const item of pending) {
    const files = item.files || [];
    if (!files.length) {
      // 登记后未及复制任何文件：条目作废
      try { fs.rmSync(path.join(TRASH_DIR, item.id), { recursive: true, force: true }); } catch (_) {}
      idx.items = idx.items.filter((i) => i.id !== item.id);
      resolved++;
      continue;
    }
    let allDone = true;
    for (const f of files) {
      try {
        if (fs.existsSync(f.origin) && fs.existsSync(f.stored)) fs.unlinkSync(f.origin); // 已复制 → 补删原件
        if (!fs.existsSync(f.stored) && !fs.existsSync(f.origin)) { /* 两者皆失：无从恢复，仅记账 */ }
        else if (fs.existsSync(f.origin) && !fs.existsSync(f.stored)) allDone = false; // 原件还在且未复制成功：保留待重试
      } catch (_) { allDone = false; }
    }
    if (allDone) { item.pending = false; resolved++; }
  }
  writeIndex(idx);
  if (resolved) log('trash', `回收站调和：${resolved} 条 pending 条目已处理`);
  return resolved;
}

function list({ kind } = {}) {
  const items = readIndex().items.filter((i) => !kind || i.kind === kind)
    .map((i) => ({ id: i.id, kind: i.kind, label: i.label, createdAt: i.createdAt, pending: i.pending === true, fileCount: (i.files || []).length, bytes: (i.files || []).reduce((n, f) => n + (f.size || 0), 0) }));
  return { ok: true, items };
}

function find(id) { return readIndex().items.find((i) => i.id === String(id || '')) || null; }

// 恢复（逐文件容错：已恢复过/内容相同的文件跳过，失败的保留条目可重试）
function restore(id) {
  if (!ID_RE.test(String(id || ''))) return { ok: false, error: '回收站条目不存在' };
  const item = find(id);
  if (!item) return { ok: false, error: '回收站条目不存在' };
  const restored = [];
  const errors = [];
  for (const f of item.files || []) {
    try {
      if (!inAllowedRoot(f.origin) || !inAllowedRoot(f.stored)) { errors.push(`${path.basename(f.origin)}: 恢复路径越界，已拒绝`); continue; }
      if (!fs.existsSync(f.stored)) {
        // 原件缺失：目标已存在（此前轮次已恢复）视为已完成；否则该文件不可恢复
        if (fs.existsSync(f.origin)) { restored.push(f.origin); continue; }
        errors.push(`${path.basename(f.origin)}: 回收站原件缺失`);
        continue;
      }
      if (fs.existsSync(f.origin)) {
        // 已恢复过（上次部分失败的重试）或目标被重建：字节相同视为已恢复；不同则拒绝覆盖
        const a = (() => { try { return fs.readFileSync(f.origin); } catch (_) { return null; } })();
        const b = (() => { try { return fs.readFileSync(f.stored); } catch (_) { return null; } })();
        if (a && b && a.equals(b)) { restored.push(f.origin); try { fs.unlinkSync(f.stored); } catch (_) {} continue; }
        errors.push(`${path.basename(f.origin)}: 目标已存在且内容不同，拒绝覆盖`);
        continue;
      }
      fs.mkdirSync(path.dirname(f.origin), { recursive: true });
      fs.copyFileSync(f.stored, f.origin);
      fs.chmodSync(f.origin, 0o600);
      fs.unlinkSync(f.stored);
      restored.push(f.origin);
    } catch (e) { errors.push(`${path.basename(f.origin)}: ${e.message}`); }
  }
  if (restored.length) {
    // 恢复 meta 条目（仅目标条目不存在时写回，防覆盖新账号）
    if (item.metaEntries && typeof item.metaEntries === 'object') {
      const metaFile = path.join(DATA_DIR, 'meta.json');
      const meta = readJson(metaFile, { accounts: {} }) || { accounts: {} };
      meta.accounts = meta.accounts || {};
      let changed = false;
      for (const [uid, entry] of Object.entries(item.metaEntries)) {
        if (!meta.accounts[uid]) { meta.accounts[uid] = entry; changed = true; }
      }
      if (changed) atomicWrite(metaFile, JSON.stringify(meta, null, 2), 0o600);
    }
  }
  if (errors.length) {
    // 部分失败：条目保留在索引（原件未动的可重试；已恢复的重试会按字节相等跳过）
    writeIndex(readIndex());
    return { ok: false, id: item.id, restored: restored.length, errors: errors.slice(0, 10), error: `部分文件未恢复（${errors.length}），条目已保留可重试` };
  }
  if (!item.files || item.files.length === 0) {
    writeIndex(readIndex());
    return { ok: true, id: item.id, restored: 0 };
  }
  try { fs.rmSync(path.join(TRASH_DIR, item.id), { recursive: true, force: true }); } catch (_) {}
  const idx = readIndex();
  idx.items = idx.items.filter((i) => i.id !== item.id);
  writeIndex(idx);
  log('trash', `已恢复 ${item.kind} ${item.label || item.id}（${restored.length} 文件）`);
  return { ok: true, id: item.id, restored: restored.length };
}

// 永久删除单条（confirm 门槛：与 repair/prune 一致，缺省只预览）
function purge(id, { confirm = false } = {}) {
  if (!ID_RE.test(String(id || ''))) return { ok: false, error: '回收站条目不存在' };
  const item = find(id);
  if (!item) return { ok: false, error: '回收站条目不存在' };
  if (!confirm) return { ok: true, dryRun: true, id: item.id, kind: item.kind, fileCount: (item.files || []).length, bytes: (item.files || []).reduce((n, f) => n + (f.size || 0), 0), note: '预览：带 confirm:true 永久删除' };
  const dir = path.join(TRASH_DIR, item.id);
  if (dir.startsWith(TRASH_DIR + path.sep)) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {} }
  const idx = readIndex();
  idx.items = idx.items.filter((i) => i.id !== item.id);
  writeIndex(idx);
  log('trash', `已永久删除回收站条目 ${item.kind} ${item.label || item.id}`);
  return { ok: true, id: item.id };
}

function empty({ olderThanDays = 30, confirm = false } = {}) {
  // 显式 0 = 清空全部（CLI `wd trash empty 0`）；缺省/非法值回退 30 天
  const days = olderThanDays === undefined || olderThanDays === null || !Number.isFinite(Number(olderThanDays))
    ? 30 : Math.max(0, Number(olderThanDays));
  const cutoff = Date.now() - days * 86400 * 1000;
  const idx = readIndex();
  const old = idx.items.filter((i) => (i.createdAt || 0) < cutoff);
  if (!confirm) return { ok: true, dryRun: true, olderThanDays: Math.max(1, Number(olderThanDays) || 30), wouldPurge: old.length, bytes: old.reduce((n, i) => n + (i.files || []).reduce((m, f) => m + (f.size || 0), 0), 0), note: '预览：带 confirm:true 执行' };
  for (const i of old) {
    const dir = path.join(TRASH_DIR, i.id);
    if (dir.startsWith(TRASH_DIR + path.sep)) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {} }
  }
  idx.items = idx.items.filter((i) => (i.createdAt || 0) >= cutoff);
  writeIndex(idx);
  if (old.length) log('trash', `回收站清理：永久删除 ${old.length} 条（> ${olderThanDays} 天）`);
  return { ok: true, purged: old.length };
}

module.exports = { TRASH_DIR, INDEX_FILE, put, list, restore, purge, empty, inAllowedRoot, reconcilePendingTrash };
