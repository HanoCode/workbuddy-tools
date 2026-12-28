'use strict';
// session-sync.js —— 会话增量同步（加法同步 + 内容指纹 + 分歧检测 + 坏行诊断）。
// 与 session-keep.js 共用血缘映射（session-keep.json），不改动切换时的全量复制语义。
// 安全边界：只向已有血缘副本尾部追加缺失消息；不改写/删除目标已有行；默认 dryRun。
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const pp = require('./platform-paths.js');
const { DATA_DIR, readJson, atomicWrite, log, sleep } = require('./core.js');

const PROJECTS_DIR = pp.projectsDir();
const DB_FILE = pp.dbFile();
const KEEP_FILE = path.join(DATA_DIR, 'session-keep.json');
const MAX_APPEND = 200;

function lineageRead() { return readJson(KEEP_FILE, {}) || {}; }
function stableStringify(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? '';
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']';
  return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + stableStringify(v[k])).join(',') + '}';
}
function fingerprint(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const core = {
    type: obj.type || 'message',
    id: obj.id || obj.messageId || obj.uuid || '',
    role: obj.role || (obj.message && obj.message.role) || '',
    content: obj.content !== undefined ? obj.content : (obj.message && obj.message.content),
  };
  return crypto.createHash('sha256').update(stableStringify(core)).digest('hex').slice(0, 24);
}
function parseJsonl(raw) {
  const lines = String(raw || '').split('\n').filter((l) => l.trim());
  const messages = [];
  const badLines = [];
  lines.forEach((line, idx) => {
    let obj = null;
    try { obj = JSON.parse(line); } catch (e) { badLines.push({ line: idx + 1, bytes: Buffer.byteLength(line), reason: 'json-invalid' }); return; }
    if (obj && obj.type === 'message') {
      const fp = fingerprint(obj);
      if (fp) messages.push({ fp, raw: line, obj });
    }
  });
  return { lines, messages, badLines };
}
function compareContent(srcRaw, dstRaw) {
  const a = parseJsonl(srcRaw), b = parseJsonl(dstRaw);
  const aSet = new Set(a.messages.map((m) => m.fp));
  const bSet = new Set(b.messages.map((m) => m.fp));
  const common = a.messages.filter((m) => bSet.has(m.fp)).length;
  const onlyA = a.messages.filter((m) => !bSet.has(m.fp));
  const onlyB = b.messages.filter((m) => !aSet.has(m.fp));
  // 目标存在源没有的消息 ⇒ 分歧（加法同步不能安全覆盖）
  const diverged = onlyB.length > 0;
  return {
    common,
    onlySource: onlyA.length,
    onlyTarget: onlyB.length,
    diverged,
    totalSource: a.messages.length,
    totalTarget: b.messages.length,
    badLines: { source: a.badLines.slice(0, 10), target: b.badLines.slice(0, 10) },
    missing: onlyA.slice(0, MAX_APPEND),
  };
}

// 只追加目标缺失的尾部消息（若目标存在分歧则拒绝），重绑 sessionId
function appendMissingLines(srcRaw, dstRaw, targetSessionId) {
  const cmp = compareContent(srcRaw, dstRaw);
  if (cmp.diverged) return { ok: false, diverged: true, reason: '目标存在源没有的消息，需人工处理分歧', ...cmp };
  if (!cmp.missing.length) return { ok: true, appended: 0, ...cmp };
  const existing = String(dstRaw || '').replace(/\n+$/, '');
  const add = cmp.missing.map((m) => {
    const obj = { ...m.obj };
    if (typeof obj.sessionId === 'string') obj.sessionId = String(targetSessionId);
    return JSON.stringify(obj);
  }).join('\n');
  return { ok: true, appended: add.length ? cmp.missing.length : 0, content: existing + '\n' + add + '\n', ...cmp };
}

// 官方 SQLite 会话元数据索引：sessionId → {title, updatedAt, uid, cwd}
function sessionIndex() {
  const out = new Map();
  try {
    const db = new DatabaseSync(DB_FILE, { readOnly: true });
    try {
      const rows = db.prepare('SELECT id, user_id, title, updated_at, cwd FROM sessions WHERE deleted_at IS NULL').all();
      for (const r of rows) out.set(r.id, { uid: r.user_id, title: r.title || '', updatedAt: r.updated_at || 0, cwd: r.cwd || '' });
    } finally { try { db.close(); } catch (_) {} }
  } catch (_) {}
  return out;
}

async function jsonlPath(sessionId) {
  let slugs = [];
  try { slugs = (await fsp.readdir(PROJECTS_DIR, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name); } catch (_) { return null; }
  for (const slug of slugs) {
    const p = path.join(PROJECTS_DIR, slug, `${sessionId}.jsonl`);
    try { await fsp.access(p); return p; } catch (_) {}
  }
  return null;
}

// 关联会话组：血缘映射 → 同组各账号副本
function links() {
  const lineage = lineageRead();
  const meta = sessionIndex();
  const groups = new Map();
  const rootOf = (id) => {
    let cur = String(id), guard = 0;
    while (lineage[cur] && lineage[cur].__copyOf && guard++ < 10) cur = String(lineage[cur].__copyOf);
    return cur;
  };
  for (const [srcId, val] of Object.entries(lineage)) {
    if (!val || typeof val !== 'object' || val.__copyOf) continue;
    const root = rootOf(srcId);
    if (!groups.has(root)) groups.set(root, { rootId: root, members: [] });
    const g = groups.get(root);
    const rootMeta = meta.get(root) || {};
    g.title = g.title || rootMeta.title || '';
    for (const [uid, copyId] of Object.entries(val)) {
      if (typeof copyId !== 'string' || !copyId) continue;
      const m = meta.get(copyId) || {};
      g.members.push({ uid, sessionId: copyId, title: m.title || '', updatedAt: m.updatedAt || 0, exists: !!m.uid });
    }
    const rm = meta.get(root);
    if (rm) g.members.push({ uid: rm.uid, sessionId: root, title: rm.title || '', updatedAt: rm.updatedAt || 0, exists: true });
  }
  const list = [...groups.values()].filter((g) => g.members.length > 1).map((g) => ({
    ...g,
    members: [...new Map(g.members.map((m) => [`${m.uid}:${m.sessionId}`, m])).values()].sort((a, b) => b.updatedAt - a.updatedAt),
  }));
  return { ok: true, groups: list, total: list.length };
}

// 按关联组对比内容指纹（谁落后、谁分叉、坏行诊断）
async function compareGroup(rootId) {
  const all = links().groups;
  const g = all.find((x) => x.rootId === String(rootId)) || all.find((x) => x.members.some((m) => m.sessionId === String(rootId)));
  if (!g) return { ok: false, error: '关联会话组不存在' };
  const members = [];
  for (const m of g.members) {
    const p = await jsonlPath(m.sessionId);
    let raw = '';
    try { raw = p ? await fsp.readFile(p, 'utf8') : ''; } catch (_) {}
    const parsed = parseJsonl(raw);
    members.push({ ...m, jsonl: p, totalMessages: parsed.messages.length, badLines: parsed.badLines.slice(0, 10), fingerprintHead: parsed.messages.slice(0, 3).map((x) => x.fp) });
  }
  const base = members[0];
  const comparisons = [];
  for (const m of members.slice(1)) {
    let rawA = '', rawB = '';
    try { if (base && base.jsonl) rawA = await fsp.readFile(base.jsonl, 'utf8'); } catch (_) {}
    try { if (m.jsonl) rawB = await fsp.readFile(m.jsonl, 'utf8'); } catch (_) {}
    comparisons.push({ from: base.sessionId, to: m.sessionId, toUid: m.uid, ...(() => { const c = compareContent(rawA, rawB); delete c.missing; return c; })() });
  }
  return { ok: true, rootId: g.rootId, title: g.title, members, comparisons };
}

// 增量同步：从源会话向目标血缘副本追加缺失消息（默认 dryRun；分歧自动跳过）
async function syncIncremental({ fromUid, toUid, sessionId, dryRun = true, confirm = false } = {}) {
  const effectiveDry = dryRun !== false || confirm !== true;
  if (!fromUid || !toUid || fromUid === toUid) return { ok: false, error: '源/目标账号无效' };
  const lineage = lineageRead();
  const srcId = String(sessionId || '');
  const dstId = lineage[srcId] && lineage[srcId][toUid];
  if (!dstId) return { ok: false, error: '目标账号没有该会话的血缘副本（请先用会话保留复制）' };
  const [srcPath, dstPath] = await Promise.all([jsonlPath(srcId), jsonlPath(dstId)]);
  if (!srcPath || !dstPath) return { ok: false, error: '源或目标会话文件缺失' };
  const [srcRaw, dstRaw] = await Promise.all([fsp.readFile(srcPath, 'utf8'), fsp.readFile(dstPath, 'utf8')]);
  const result = appendMissingLines(srcRaw, dstRaw, dstId);
  if (!result.ok) return { ok: false, ...result };
  if (effectiveDry) return { ok: true, dryRun: true, fromUid, toUid, srcId, dstId, appended: result.appended, common: result.common, badLines: result.badLines };
  if (result.appended > 0) {
    const bak = `${dstPath}.sync-bak-${Date.now()}`;
    await fsp.copyFile(dstPath, bak);
    atomicWrite(dstPath, result.content, 0o600);
    try {
      const db = new DatabaseSync(DB_FILE);
      try { db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(Date.now(), dstId); } finally { db.close(); }
    } catch (_) {}
    // 脏索引登记：本次增量同步的目标副本标记为待校验
    try { require('./session-maint.js').dirtyMarkBatch(String(toUid), [dstId], 'sessionUpdated'); } catch (_) {}
    log('session-sync', `增量同步 uid=${String(fromUid).slice(0, 8)}…→${String(toUid).slice(0, 8)}… 追加 ${result.appended} 条`);
  }
  return { ok: true, dryRun: false, fromUid, toUid, srcId, dstId, appended: result.appended, common: result.common };
}

// 清理失效血缘关联（只删本工具血缘记录，不碰官方会话内容）
function cleanupLinks({ dryRun = true, confirm = false } = {}) {
  const lineage = lineageRead();
  const meta = sessionIndex();
  const remove = [];
  for (const [srcId, val] of Object.entries(lineage)) {
    if (val && val.__copyOf) { if (!meta.has(srcId)) remove.push(srcId); continue; }
    if (val && typeof val === 'object') {
      for (const [uid, copyId] of Object.entries(val)) if (typeof copyId === 'string' && !meta.has(copyId)) remove.push(`${srcId}:${uid}`);
    }
  }
  if (dryRun || confirm !== true) return { ok: true, dryRun: true, count: remove.length, items: remove.slice(0, 30) };
  for (const key of remove) {
    if (key.includes(':')) {
      const [srcId, uid] = key.split(':');
      if (lineage[srcId] && lineage[srcId][uid]) delete lineage[srcId][uid];
    } else delete lineage[key];
  }
  atomicWrite(KEEP_FILE, JSON.stringify(lineage), 0o600);
  return { ok: true, dryRun: false, count: remove.length };
}

// 清理增量同步备份（.sync-bak-<ts>）：每次真实同步都会整份拷贝目标文件，不清理会无限累积
function pruneBackups(keepDays = 7) {
  let removed = 0;
  try {
    const cutoff = Date.now() - Math.max(1, Math.min(90, Math.round(Number(keepDays) || 7))) * 86400000;
    const walk = (dir) => {
      let entries; try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
      for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) { walk(full); continue; }
        if (e.isFile() && /\.sync-bak-\d+$/.test(e.name)) {
          const ts = Number(e.name.match(/\.sync-bak-(\d+)$/)[1]);
          if (Number.isFinite(ts) && ts < cutoff) { try { fs.unlinkSync(full); removed++; } catch (_) {} }
        }
      }
    };
    if (fs.existsSync(PROJECTS_DIR)) walk(PROJECTS_DIR);
  } catch (_) {}
  return removed;
}

module.exports = { KEEP_FILE, stableStringify, fingerprint, parseJsonl, compareContent, appendMissingLines, links, compareGroup, syncIncremental, cleanupLinks, pruneBackups };
