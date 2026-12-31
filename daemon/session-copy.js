'use strict';
// session-copy.js —— 血缘会话同步引擎与串行队列（方案 B 接线层）。
// 以 session-lineage.js 的语义快照合并内核替代一次性全量 INSERT：
//   血缘多成员 + revision 快速路径 + 双向合并 + 冲突分支 + 当前会话退避重试 + 目标列表刷新。
// 兼容：同时维护旧 session-keep.json 映射，置顶同步/关联组/增量 API 均无需改动。
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { DATA_DIR, log, atomicWrite, readJson, sleep } = require('./core.js');
const pp = require('./platform-paths.js');
const lineageSync = require('./session-lineage.js');

const WB_ROOT = pp.wbRoot();
const DB_FILE = pp.dbFile();
const BACKUP_ROOT = path.join(DATA_DIR, 'session-lineage-backups');
const LINEAGE_FILE = path.join(DATA_DIR, 'session-lineage.json');
const KEEP_FILE = path.join(DATA_DIR, 'session-keep.json');
const FINGERPRINT_VERSION = 4;
const ACTIVE_RETRY_DELAYS = [350, 700, 1200];
const CONCURRENCY = 4;

// ---------------- 血缘元数据（兼容旧 session-keep.json） ----------------
function lineageRead() {
  const raw = readJson(LINEAGE_FILE, null);
  const state = raw && raw.version === 1 && raw.lineages && typeof raw.lineages === 'object'
    ? { version: 1, lineages: raw.lineages, index: raw.index && typeof raw.index === 'object' ? raw.index : {} }
    : { version: 1, lineages: {}, index: {} };
  importLegacyLineage(state);
  return state;
}

function lineageWrite(state) {
  atomicWrite(LINEAGE_FILE, JSON.stringify(state), 0o600);
}

// 把历史 session-keep.json 映射转成 lineage 种子；fingerprintVersion=0 强制首次语义复核后升级
function importLegacyLineage(state) {
  const legacy = readJson(KEEP_FILE, {}) || {};
  for (const [srcId, val] of Object.entries(legacy)) {
    if (!val || typeof val !== 'object' || val.__copyOf) continue;
    const lineageId = state.index[`*:${srcId}`] || srcId;
    if (!state.lineages[lineageId]) {
      state.lineages[lineageId] = { members: [], mappings: {} };
    }
    const g = state.lineages[lineageId];
    for (const [uid, copyId] of Object.entries(val)) {
      if (typeof copyId !== 'string' || !copyId || uid === '__copyOf') continue;
      if (!g.members.some((m) => m.uid === uid && m.id === copyId)) g.members.push({ uid, id: copyId });
      state.index[`${uid}:${copyId}`] = lineageId;
      if (!g.mappings[uid] || g.mappings[uid].targetId !== copyId) {
        g.mappings[uid] = { targetId: copyId, fingerprintVersion: 0, status: 'legacy' };
      }
    }
  }
  // 已升级的映射回填 index（含分支副本）
  for (const [lineageId, g] of Object.entries(state.lineages)) {
    for (const m of g.members || []) state.index[`${m.uid}:${m.id}`] = lineageId;
    for (const [uid, map] of Object.entries(g.mappings || {})) {
      if (map && map.targetId) state.index[`${uid}:${map.targetId}`] = lineageId;
    }
  }
}

// 写回旧格式，保证 pinsEnqueueForSwitch / session-sync.links / compareGroup 等既有功能一致
function syncLegacyKeep(state, lineageId, sourceUid, targetUid, targetId) {
  const g = state.lineages[lineageId];
  if (!g) return;
  const rootId = lineageId;
  const keep = readJson(KEEP_FILE, {}) || {};
  const rootEntry = keep[rootId] && typeof keep[rootId] === 'object' && !keep[rootId].__copyOf ? keep[rootId] : {};
  rootEntry[targetUid] = targetId;
  if (sourceUid && sourceUid !== targetUid) rootEntry[sourceUid] = rootEntry[sourceUid] || rootId;
  keep[rootId] = rootEntry;
  if (targetId !== rootId) keep[targetId] = { __copyOf: rootId };
  for (const m of g.members || []) {
    if (m.uid === targetUid && m.id !== rootId && m.id !== targetId) keep[m.id] = { __copyOf: rootId };
  }
  atomicWrite(KEEP_FILE, JSON.stringify(keep), 0o600);
}

function lineageOf(state, uid, id) {
  return state.index[`${uid}:${id}`] || null;
}

function ensureLineage(state, sourceUid, sourceId, targetUid) {
  let lineageId = lineageOf(state, sourceUid, sourceId);
  // 副本继续对话时，沿 __copyOf 或既有 mapping 归到原始血缘，而非新建孤立血缘
  if (!lineageId) {
    const legacy = readJson(KEEP_FILE, {}) || {};
    const marker = legacy[sourceId];
    if (marker && typeof marker.__copyOf === 'string') lineageId = lineageOf(state, sourceUid, marker.__copyOf) || marker.__copyOf;
  }
  if (!lineageId) lineageId = sourceId;
  if (!state.lineages[lineageId]) state.lineages[lineageId] = { members: [], mappings: {} };
  const g = state.lineages[lineageId];
  if (!g.members.some((m) => m.uid === sourceUid && m.id === sourceId)) g.members.push({ uid: sourceUid, id: sourceId });
  state.index[`${sourceUid}:${sourceId}`] = lineageId;
  return lineageId;
}

// ---------------- SQLite 行与 revision ----------------
function openDb() { return new DatabaseSync(DB_FILE); }

function tableColumns(db, table) {
  return db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
}

function sessionRows(db, uid) {
  const cols = tableColumns(db, 'sessions');
  const hasBg = cols.includes('is_background_automation');
  const sql = `SELECT * FROM sessions WHERE user_id = ? AND deleted_at IS NULL` +
    (hasBg ? ' AND COALESCE(is_background_automation,0)=0' : '') + ' ORDER BY updated_at DESC';
  return { cols, rows: db.prepare(sql).all(uid) };
}

function rowById(db, id) {
  try { return db.prepare('SELECT * FROM sessions WHERE id = ? AND deleted_at IS NULL').get(id) || null; }
  catch (_) { return null; }
}

function rowRevision(row) {
  if (!row) return '';
  return JSON.stringify([
    row.updated_at || 0, row.last_activity_at || 0, row.title || '', row.custom_title || '',
    row.status || '', row.cwd || '',
  ]);
}

function titlePair(row) { return JSON.stringify([row?.title || '', row?.custom_title || '']); }

function insertCopiedSession(db, cols, row, targetUid, newId) {
  const now = Date.now();
  const placeholders = cols.map(() => '?').join(',');
  const vals = cols.map((c) => {
    if (c === 'id') return newId;
    if (c === 'user_id') return targetUid;
    if (c === 'created_at' || c === 'updated_at' || c === 'last_activity_at') return now;
    if (c === 'agent_dirty') return 0;
    if (c === 'agent_dirty_at' || c === 'agent_last_synced' || c === 'verified_at') return null;
    return row[c] ?? null;
  });
  db.prepare(`INSERT INTO sessions (${cols.join(',')}) VALUES (${placeholders})`).run(...vals);
  return rowById(db, newId);
}

function updateCopiedSession(db, cols, fromRow, toRow) {
  const patch = {
    title: fromRow.title || '',
    custom_title: fromRow.custom_title || '',
    status: fromRow.status || 'Pending',
    updated_at: Number(fromRow.updated_at || 0),
    last_activity_at: Number(fromRow.last_activity_at || fromRow.updated_at || 0),
  };
  const keys = Object.keys(patch).filter((k) => cols.includes(k));
  if (!keys.length) return toRow;
  db.prepare(`UPDATE sessions SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ? AND user_id = ? AND deleted_at IS NULL`)
    .run(...keys.map((k) => patch[k]), toRow.id, toRow.user_id);
  return rowById(db, toRow.id) || Object.assign({}, toRow, patch);
}

// ---------------- 单会话血缘同步 ----------------
const lineageLocks = new Map();
async function withLineageLock(lineageId, fn) {
  const prev = lineageLocks.get(lineageId) || Promise.resolve();
  let release;
  const gate = new Promise((r) => { release = r; });
  const chained = prev.then(() => gate);
  lineageLocks.set(lineageId, chained);
  try { await prev.catch(() => {}); return await fn(); }
  finally { release(); if (lineageLocks.get(lineageId) === chained) lineageLocks.delete(lineageId); }
}

// 源/目标 DB 行未变才允许发布；与 applySnapshotAsync 的 guard/commit 配合防止竞态
function rowGuard(db, sourceRow, targetRow, sourceId, targetId) {
  return async () => {
    const freshSrc = rowById(db, sourceId) || (sourceRow && sourceRow.id === sourceId ? sourceRow : null);
    const freshDst = targetId ? rowById(db, targetId) : null;
    if (sourceRow && JSON.stringify(freshSrc) !== JSON.stringify(sourceRow)) throw Error('会话记录正在变化，请稍后重试');
    if (targetRow && JSON.stringify(freshDst) !== JSON.stringify(targetRow)) throw Error('会话记录正在变化，请稍后重试');
  };
}

async function copySessionRecord(srcRow, targetUid, opts = {}) {
  const sourceUid = String(opts.sourceUid || srcRow.user_id || '');
  const sourceId = String(srcRow.id || '');
  if (!sourceUid || !sourceId || sourceUid === targetUid) return { status: 'skipped', sourceId, targetId: null };
  const state = lineageRead();
  const lineageId = ensureLineage(state, sourceUid, sourceId, targetUid);
  return withLineageLock(lineageId, async () => {
    const db = openDb();
    try {
      const cols = tableColumns(db, 'sessions');
      const g = state.lineages[lineageId];
      const legacy = readJson(KEEP_FILE, {}) || {};
      const legacyMap = legacy[lineageId] && typeof legacy[lineageId] === 'object' && !legacy[lineageId].__copyOf ? legacy[lineageId] : {};
      const candidateIds = [...new Set([
        ...(g.members || []).filter((m) => m.uid === targetUid).map((m) => m.id),
        g.mappings?.[targetUid]?.targetId,
        typeof legacyMap[targetUid] === 'string' ? legacyMap[targetUid] : '',
      ].filter((id) => typeof id === 'string' && lineageSync.validSessionId(id)))];
      const aliases = [...new Set([
        ...(g.members || []).map((m) => m.id),
        ...candidateIds,
        sourceId,
      ])];
      const preferredId = g.mappings?.[targetUid]?.targetId || (typeof legacyMap[targetUid] === 'string' ? legacyMap[targetUid] : '');
      const mapping = g.mappings?.[targetUid] || null;
      const existing = (mapping?.targetId && candidateIds.includes(mapping.targetId) ? rowById(db, mapping.targetId) : null) ||
        candidateIds.map((id) => rowById(db, id)).find((r) => r && String(r.user_id) === targetUid) || null;

      // revision 快速路径：两端行版本号与映射一致 ⇒ 无需扫磁盘
      if (opts.auto && mapping && mapping.fingerprintVersion === FINGERPRINT_VERSION &&
        mapping.sourceRevision === rowRevision(srcRow) && mapping.targetRevision === rowRevision(existing) &&
        titlePair(srcRow) === titlePair(existing)) {
        return { status: 'skipped', sourceId, targetId: existing?.id || mapping.targetId, branched: false, copiedBytes: 0, sourceBytes: 0, totalBytes: 0 };
      }

      const cache = opts.cache || null;
      const readAndRepair = async (id) => {
        let snapshot = await lineageSync.readSnapshotAsync(WB_ROOT, id, aliases, cache);
        const row = rowById(db, id);
        const repaired = await lineageSync.repairRuntimeIdentity(snapshot, {
          backupRoot: BACKUP_ROOT,
          guard: rowGuard(db, row, null, id, id),
          commit: async (verify) => { await rowGuard(db, row, null, id, id)(); await verify(); },
        });
        if (repaired.copied) snapshot = await lineageSync.readSnapshotAsync(WB_ROOT, id, aliases, cache);
        return snapshot;
      };

      const left = await readAndRepair(sourceId);
      // 源会话尚未落盘（消息文件缺失/无消息）时必须抛错：当前会话会走退避重试，
      // 绝不能把空快照发布成空副本，否则落后内容永久丢失。
      if (!left.records || !left.records.length) throw Error('会话消息文件没有消息，未同步');
      const selection = await lineageSync.selectTargetSnapshot(left, candidateIds, async (id) => {
        await sleep(0);
        return readAndRepair(id);
      }, preferredId);
      const branched = selection.comparison?.kind === 'conflict';
      let targetId = branched ? crypto.randomUUID() : selection.targetId;
      if (!targetId) return { status: 'conflict', sourceId, targetId: null, branched: false, copiedBytes: 0 };
      if (branched) aliases.push(targetId);
      let targetRow = candidateIds.map((id) => rowById(db, id)).find((r) => r && r.id === targetId && String(r.user_id) === targetUid) || null;
      let right = targetRow ? await readAndRepair(targetId) : {
        root: left.root, id: targetId, aliases, files: new Map(), records: null, transcriptKey: null, totalBytes: 0, cache: null,
      };
      const comparison = branched ? { kind: 'conflict' } : lineageSync.compareSnapshots(left, right);
      const warning = Math.max(left.totalBytes, right.totalBytes) > 100 * 1024 * 1024 ? '会话超过 100 MB，同步可能较慢' : '';
      let copiedBytes = 0;
      let changed = branched || !targetRow;

      const publish = async (from, to, fromRow, toRow, missingOnly = false) => {
        const guard = rowGuard(db, fromRow, toRow, from.id, to.id);
        const applied = await lineageSync.applySnapshotAsync(from, to, {
          backupRoot: BACKUP_ROOT, missingOnly, guard,
          onProgress: opts.onProgress,
          commit: async (verify) => {
            await guard();
            await verify();
            if (!toRow) targetRow = insertCopiedSession(db, cols, fromRow, targetUid, to.id);
            else if (!missingOnly) targetRow = updateCopiedSession(db, cols, fromRow, toRow);
          },
        });
        copiedBytes += applied.copiedBytes || 0;
        changed = true;
      };

      if (comparison.kind === 'conflict') {
        if (!targetRow) await publish(left, right, srcRow, null, false);
      } else if (comparison.kind === 'equal') {
        if (targetRow && titlePair(srcRow) !== titlePair(targetRow)) {
          const base = mapping && mapping.sourceTitle !== undefined ? JSON.stringify([mapping.sourceTitle, mapping.targetTitle]) : null;
          if (base === null || titlePair(srcRow) === base || titlePair(targetRow) === base) {
            targetRow = updateCopiedSession(db, cols, srcRow, targetRow);
            changed = true;
          }
        }
      } else if (comparison.kind === 'left-extends') {
        await publish(left, right, srcRow, targetRow, false);
      } else if (comparison.kind === 'right-extends') {
        await publish(right, left, targetRow, srcRow, false);
      } else if (comparison.kind === 'repair') {
        if (comparison.missingRight) await publish(left, right, srcRow, targetRow, true);
        if (comparison.missingLeft) {
          left = await readAndRepair(sourceId);
          right = await readAndRepair(targetId);
          await publish(right, left, targetRow, srcRow, true);
        }
      }

      if (!targetRow) return { status: 'conflict', sourceId, targetId: null, branched: false, copiedBytes: 0 };
      const finalRow = targetRow;
      g.mappings[targetUid] = {
        targetId: finalRow.id, status: 'copied', fingerprintVersion: FINGERPRINT_VERSION,
        sourceRevision: rowRevision(rowById(db, sourceId) || srcRow),
        targetRevision: rowRevision(finalRow),
        sourceTitle: titlePair(srcRow), targetTitle: titlePair(finalRow),
        branched, updatedAt: Date.now(),
      };
      if (!g.members.some((m) => m.uid === targetUid && m.id === finalRow.id)) {
        g.members.push({ uid: targetUid, id: finalRow.id, branchCopy: branched });
      }
      state.index[`${targetUid}:${finalRow.id}`] = lineageId;
      lineageWrite(state);
      syncLegacyKeep(state, lineageId, sourceUid, targetUid, finalRow.id);
      try { require('./session-maint.js').dirtyMarkBatch(targetUid, [finalRow.id], 'copyKept'); } catch (_) {}
      return {
        status: changed ? 'copied' : 'skipped', sourceId, targetId: finalRow.id, branched: branched && changed,
        copiedBytes, sourceBytes: left.totalBytes, totalBytes: Math.max(left.totalBytes, right.totalBytes), warning,
      };
    } finally { db.close(); }
  });
}

// ---------------- 串行队列（切号后触发） ----------------
const copyQueue = [];
let copyWorkerRunning = false;
const activeJobs = new Map();

function copyIdle() {
  return !copyWorkerRunning && !copyQueue.length && !lineageLocks.size;
}

function activeCopyJob(targetUid = '') {
  const jobs = [...activeJobs.values()].filter((j) => !targetUid || j.targetUid === targetUid);
  return jobs.find((j) => j.status === 'queued' || j.status === 'running') || null;
}

function runCopyQueue() {
  if (copyWorkerRunning || !copyQueue.length) return;
  copyWorkerRunning = true;
  const item = copyQueue.shift();
  item.run()
    .catch((e) => {
      item.job.status = 'error';
      item.job.error = String(e.message || e).slice(0, 240);
      item.job.finishedAt = Date.now();
      log('lineage', `同步任务失败: ${item.job.error}`);
    })
    .finally(async () => {
      if (item.job.status === 'running' || item.job.status === 'queued') item.job.status = 'done';
      if (!item.job.finishedAt) item.job.finishedAt = Date.now();
      copyWorkerRunning = false;
      runCopyQueue();
      try { await item.complete(item.job); } catch (_) {}
    });
}

// 官方 SQLite 写入绕过列表变更通知，复制结束后主动刷新目标账号列表
async function refreshWorkBuddySessionList(cdp, targetUid) {
  if (!cdp || !cdp.connected || !targetUid) return false;
  const expr = `(async function(){try{var c=window.wb&&window.wb.conversations;if(!c||typeof c.ensureList!=='function')return false;await c.ensureList('local',{view:'active',page:1,size:100000});return true;}catch(e){return false;}})()`;
  try {
    const r = await Promise.race([
      cdp.sendActive('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }),
      new Promise((resolve) => setTimeout(() => resolve(null), 2000)),
    ]);
    return !!(r && r.result && r.result.value === true);
  } catch (_) { return false; }
}

function startCopyJob({ cdp, sourceUid, targetUid, openSessionId = '', onProgress = null, onDone = null } = {}) {
  const source = String(sourceUid || '');
  const target = String(targetUid || '');
  const id = crypto.randomUUID();
  const job = {
    id, status: 'queued', sourceUid: source, targetUid: target,
    openSessionId: String(openSessionId || ''), openSessionTargetId: '',
    plan: [], total: 0, processed: 0, copied: 0, skipped: 0, failed: 0, conflicts: 0,
    copiedBytes: 0, startedAt: Date.now(), finishedAt: null, error: null, details: [],
  };
  activeJobs.set(id, job);
  const run = async () => {
    job.status = 'running';
    // 让切号响应、CDP 导航与注入先完成，避免微任务饿死渲染层 I/O
    await sleep(120);
    let db;
    try { db = openDb(); const { rows } = sessionRows(db, source); job.plan = rows; }
    finally { try { db?.close(); } catch (_) {} }
    job.total = job.plan.length;
    const syncCache = new Map();
    let next = 0;
    const worker = async () => {
      for (;;) {
        const index = next++;
        if (index >= job.plan.length) return;
        const src = job.plan[index];
        const active = job.openSessionId && String(src.id) === job.openSessionId;
        let result = null;
        let lastError = null;
        for (let attempt = 0; attempt <= (active ? ACTIVE_RETRY_DELAYS.length : 0); attempt++) {
          try {
            result = await copySessionRecord(src, target, {
              sourceUid: source, auto: true, cache: syncCache,
              onProgress: (p) => { job.copiedBytes += Number(p.bytes) || 0; },
            });
            break;
          } catch (e) {
            lastError = e;
            if (!active || attempt >= ACTIVE_RETRY_DELAYS.length) break;
            await sleep(ACTIVE_RETRY_DELAYS[attempt]);
          }
        }
        job.processed++;
        const emptyTransient = !result && lastError &&
          ['会话消息文件没有消息，未同步', '会话消息文件为空，未同步'].includes(String(lastError.message));
        if (emptyTransient) {
          job.skipped++;
          job.details.push({ id: src.id, status: 'skipped', reason: 'empty-message-file' });
        } else if (!result) {
          job.failed++;
          job.details.push({ id: src.id, status: 'failed', error: String(lastError?.message || lastError).slice(0, 200) });
          log('lineage', `${source.slice(0, 8)}…→${target.slice(0, 8)}… 会话 ${src.id.slice(0, 8)} 失败: ${lastError?.message}`);
        } else {
          if (active && result.targetId) job.openSessionTargetId = result.targetId;
          if (result.status === 'skipped') job.skipped++;
          else if (result.status === 'conflict') job.conflicts++;
          else job.copied++;
          job.details.push({ id: src.id, status: result.status, targetId: result.targetId, branched: !!result.branched });
        }
        if (onProgress) { try { onProgress({ processed: job.processed, total: job.total, copied: job.copied, skipped: job.skipped, failed: job.failed, conflicts: job.conflicts }); } catch (_) {} }
        await sleep(0);
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, Math.max(1, job.plan.length)) }, () => worker()));
    // 复制完成后把源账号置顶映射到目标副本并刷新官方列表
    try {
      const sessMaint = require('./session-maint.js');
      if (job.openSessionId) {
        const st = lineageRead();
        const gid = lineageOf(st, source, job.openSessionId);
        if (gid && st.lineages[gid]?.mappings?.[target]?.targetId) {
          job.openSessionTargetId = st.lineages[gid].mappings[target].targetId;
        }
      }
      await sessMaint.pinsRefreshFromRenderer(cdp);
      sessMaint.pinsEnqueueForSwitch(source, target);
      await sessMaint.pinsFlush(cdp);
    } catch (_) {}
    await refreshWorkBuddySessionList(cdp, target);
    job.status = job.failed || job.conflicts ? 'partial' : 'done';
    job.finishedAt = Date.now();
    if (job.copied || job.failed) log('lineage', `${source.slice(0, 8)}…→${target.slice(0, 8)}… total=${job.total} copied=${job.copied} skipped=${job.skipped} failed=${job.failed} conflicts=${job.conflicts}`);
    const cleanup = setTimeout(() => activeJobs.delete(id), 30 * 60 * 1000);
    if (cleanup.unref) cleanup.unref();
  };
  let complete;
  Object.defineProperty(job, 'completion', { value: new Promise((resolve) => { complete = resolve; }) });
  copyQueue.push({
    job, run,
    complete: async (finished) => { try { if (onDone) await onDone(finished); } finally { complete(finished); } },
  });
  runCopyQueue();
  return job;
}

module.exports = {
  BACKUP_ROOT, LINEAGE_FILE, lineageRead, lineageWrite, lineageOf,
  copySessionRecord, startCopyJob, copyIdle, activeCopyJob, refreshWorkBuddySessionList,
  pruneSyncBackups: (days = 30) => lineageSync.pruneSyncBackups(BACKUP_ROOT, { maxAgeMs: days * 86400000 }),
};
