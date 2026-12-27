'use strict';
// trash.js —— 本机回收站：账号删除、配置包导入覆盖等破坏性操作先入站，可恢复/可永久清理。
// 安全边界：仅接收 DATA_DIR 与官方登录目录内的文件；恢复绝不覆盖已存在文件；凭据文件权限 0600。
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
      fs.unlinkSync(abs);
      kept.push({ origin: abs, stored: copyTo, size: stat.size });
    } catch (_) { /* 文件不存在或忙碌，跳过 */ }
  }
  if (!kept.length && !metaEntries) {
    try { fs.rmSync(dest, { recursive: true, force: true }); } catch (_) {}
    return { ok: false, error: '没有可移入回收站的文件' };
  }
  const idx = readIndex();
  idx.items.unshift({ id, kind: String(kind || 'misc'), label: String(label || '').slice(0, 120), createdAt: Date.now(), files: kept, metaEntries });
  idx.items = idx.items.slice(0, MAX_ITEMS);
  writeIndex(idx);
  log('trash', `移入回收站 ${kind} ${label || id}（${kept.length} 文件）`);
  return { ok: true, id, files: kept.length, createdAt: idx.items[0].createdAt };
}

function list({ kind } = {}) {
  const items = readIndex().items.filter((i) => !kind || i.kind === kind)
    .map((i) => ({ id: i.id, kind: i.kind, label: i.label, createdAt: i.createdAt, fileCount: (i.files || []).length, bytes: (i.files || []).reduce((n, f) => n + (f.size || 0), 0) }));
  return { ok: true, items };
}

function find(id) { return readIndex().items.find((i) => i.id === String(id || '')) || null; }

function restore(id) {
  if (!ID_RE.test(String(id || ''))) return { ok: false, error: '回收站条目不存在' };
  const item = find(id);
  if (!item) return { ok: false, error: '回收站条目不存在' };
  // 先校验全部目标可写且不覆盖，避免半恢复
  for (const f of item.files || []) {
    if (!inAllowedRoot(f.origin) || !inAllowedRoot(f.stored)) return { ok: false, error: '恢复路径越界，已拒绝' };
    if (fs.existsSync(f.origin)) return { ok: false, error: '目标文件已存在，拒绝覆盖: ' + path.basename(f.origin) };
    if (!fs.existsSync(f.stored)) return { ok: false, error: '回收站原件缺失，无法恢复' };
  }
  const restored = [];
  for (const f of item.files || []) {
    fs.mkdirSync(path.dirname(f.origin), { recursive: true });
    fs.copyFileSync(f.stored, f.origin);
    fs.chmodSync(f.origin, 0o600);
    fs.unlinkSync(f.stored);
    restored.push(f.origin);
  }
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
  try { fs.rmSync(path.join(TRASH_DIR, item.id), { recursive: true, force: true }); } catch (_) {}
  const idx = readIndex();
  idx.items = idx.items.filter((i) => i.id !== item.id);
  writeIndex(idx);
  log('trash', `已恢复 ${item.kind} ${item.label || item.id}（${restored.length} 文件）`);
  return { ok: true, id: item.id, restored: restored.length };
}

function purge(id) {
  if (!ID_RE.test(String(id || ''))) return { ok: false, error: '回收站条目不存在' };
  const item = find(id);
  if (!item) return { ok: false, error: '回收站条目不存在' };
  const dir = path.join(TRASH_DIR, item.id);
  if (dir.startsWith(TRASH_DIR + path.sep)) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {} }
  const idx = readIndex();
  idx.items = idx.items.filter((i) => i.id !== item.id);
  writeIndex(idx);
  return { ok: true, id: item.id };
}

function empty({ olderThanDays = 30 } = {}) {
  const cutoff = Date.now() - Math.max(1, Number(olderThanDays) || 30) * 86400 * 1000;
  const idx = readIndex();
  const old = idx.items.filter((i) => (i.createdAt || 0) < cutoff);
  for (const i of old) {
    const dir = path.join(TRASH_DIR, i.id);
    if (dir.startsWith(TRASH_DIR + path.sep)) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {} }
  }
  idx.items = idx.items.filter((i) => (i.createdAt || 0) >= cutoff);
  writeIndex(idx);
  return { ok: true, purged: old.length };
}

module.exports = { TRASH_DIR, INDEX_FILE, put, list, restore, purge, empty, inAllowedRoot };
