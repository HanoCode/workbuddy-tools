'use strict';
// switch-flow.js —— 账号切换事务：互斥锁、异步任务落盘/轮询、中断任务恢复。
// 由 daemon.js 以工厂创建（注入 cdp 通道），避免入口文件承载切换状态机。
const crypto = require('node:crypto');
const path = require('node:path');
const { DATA_DIR, log, atomicWrite, readJson, withUidLock } = require('./core.js');
const pool = require('./pool.js');
const persona = require('./persona.js');
const sessionMaint = require('./session-maint.js');
const convert = require('./convert.js');
const authstate = require('./authstate.js');
const sessionKeep = require('./session-keep.js');
const sessionCopy = require('./session-copy.js');
const memoryKeep = require('./memory-keep.js');

function createSwitchFlow({ cdp, cdpPort }) {
// 切换互斥锁：防止并发 /api/switch 交叉写登录文件（原版 assertAccountSwitchIdle 语义）
let switchInFlight = null;
async function switchAccountFlow(id, taskId = null, opts = {}) {
  if (switchInFlight) return { ok: false, error: '切换进行中，请稍候', busy: true };
  switchInFlight = (async () => {
    try { return await withUidLock('#store', () => switchImpl(id, taskId, opts)); }
    finally { switchInFlight = null; }
  })();
  return switchInFlight;
}
// 异步切换任务：POST /api/switch 立即返回 taskId，daemon 后台执行，面板轮询结果。
// 避免 Page.navigate / restartClient 销毁发起请求的页面导致 fetch 被中断（Failed to fetch）。
// 任务落盘 switch-task.json：daemon 中途被杀/重启后，boot 时如实上报结果并自动补跑会话保留 + 记忆迁移。
const SWITCH_TASK_FILE = path.join(DATA_DIR, 'switch-task.json');
let switchTask = null;
function switchTaskPersist() {
  if (!switchTask) return;
  try { atomicWrite(SWITCH_TASK_FILE, JSON.stringify(switchTask), 0o600); } catch (_) {}
}
// 会话同步进度：逐条回调（来自 preserveSessions），节流落盘（2s），/api/switch/poll 透传给面板画进度条
let switchProgFlushAt = 0;
function switchTaskProgress(p) {
  if (!switchTask || switchTask.status !== 'running') return;
  switchTask.progress = { phase: 'keep', copied: p.copied || 0, skipped: p.skipped || 0, failed: p.failed || 0, total: p.total || 0 };
  const now = Date.now();
  if (now - switchProgFlushAt > 2000) { switchProgFlushAt = now; switchTaskPersist(); }
}
function switchStart(id, opts = {}) {
  // 同时检查任务状态、互斥锁与会话同步队列：自动切号或血缘同步未完成时直接 busy 拒绝
  if ((switchTask && switchTask.status === 'running') || switchInFlight || !sessionCopy.copyIdle()) return { ok: false, error: '切换进行中，请稍候', busy: true };
  const taskId = crypto.randomBytes(8).toString('hex');
  const src = pool.readCurrent();
  const openSessionId = String((opts && opts.currentConversationId) || '').trim();
  switchTask = { taskId, status: 'running', startedAt: Date.now(), phase: 'started',
    id: String(id), srcUid: src ? src.uid : null, dstUid: String(id), keep: null, mem: null, copy: null, result: null, error: null,
    openSessionId: require('./session-lineage.js').validSessionId(openSessionId) ? openSessionId : '' };
  switchTaskPersist();
  switchAccountFlow(id, taskId, { openSessionId: switchTask.openSessionId }).then((result) => {
    if (switchTask && switchTask.taskId === taskId) {
      switchTask.status = 'done'; switchTask.result = result; switchTask.finishedAt = Date.now();
      switchTaskPersist();
    }
  }).catch((e) => {
    if (switchTask && switchTask.taskId === taskId) {
      switchTask.status = 'error'; switchTask.error = e.message; switchTask.finishedAt = Date.now();
      switchTaskPersist();
      log('switch', `切换任务异常: ${e.message}`);
    }
  });
  return { ok: true, taskId, status: 'running' };
}
function switchPoll(p) {
  const taskId = p && typeof p === 'object' ? p.taskId : p;
  const t = switchTask;
  if (!t) return { ok: false, error: '无切换任务' };
  if (taskId && t.taskId !== String(taskId)) return { ok: false, error: '切换任务不存在或已过期' };
  // phase 透传：面板据此把失败标记到真实中断的步骤，而不是无条件把「备份当前账号」打勾
  if (t.status === 'done') return { ok: true, status: 'done', result: t.result, phase: t.phase };
  if (t.status === 'error') return { ok: true, status: 'error', error: t.error, phase: t.phase };
  const running = { ok: true, status: 'running', taskId: t.taskId, phase: t.phase };
  if (t.progress) running.progress = t.progress;
  return running;
}

async function switchImpl(id, taskId = null, opts = {}) {
  const before = pool.readCurrent();
  // 任务归属守卫：phase/进度只写入属于本流程的任务（防恢复任务与自动切号交叉覆写）
  const taskMine = !!(taskId && switchTask && switchTask.taskId === taskId);
  // 账号个性化跟随切换（默认关）：离开账号快照 → 目标账号写回（旧布局才需要）
  let personaResult = null;
  try { personaResult = persona.onSwitch(before && before.uid, id); } catch (e) { log('persona', `切换钩子异常: ${e.message}`); }

  // 切号前捕获当前会话归属与源账号置顶（渲染层切号后会立即变身份）
  let openSessionId = String((opts && opts.openSessionId) || '');
  if (openSessionId && before && before.uid) {
    try {
      const db = new (require('node:sqlite').DatabaseSync)(require('./platform-paths.js').dbFile(), { readOnly: true });
      try {
        const row = db.prepare('SELECT user_id FROM sessions WHERE id = ? AND deleted_at IS NULL').get(openSessionId);
        if (!row || String(row.user_id || '') !== String(before.uid)) openSessionId = '';
      } finally { db.close(); }
    } catch (_) { openSessionId = ''; }
  }
  try { await sessionMaint.pinsRefreshFromRenderer(cdp); } catch (_) {}

  const r = pool.switchAccount(id);
  if (!r.ok) return r;
  if (taskMine) { switchTask.dstUid = r.uid; switchTask.phase = 'written'; switchTaskPersist(); }
  if (!r.switched) return { ok: true, changed: false, reason: r.reason, uid: r.uid, nickname: (pool.readCurrent() || {}).nickname };

  // 置顶同步：源账号已置顶的会话映射为目标账号「副本」的置顶队列（目标生效后由页面 SDK 落地）
  try { if (before && before.uid && r.uid) sessionMaint.pinsEnqueueForSwitch(before.uid, r.uid); } catch (_) {}
  // 无应用级凭据 → 自动转换（解密扩展层令牌 → 按应用级信封重加密）
  if (!r.hasAppAuth) {
    const conv = convert.convertAndApply(r.uid, r.nickname);
    if (conv.ok) { r.hasAppAuth = true; log('switch', '已自动转换应用级凭据'); }
    else {
      return { ok: true, changed: true, uid: r.uid, nickname: r.nickname, effect: 'credentials-only',
        note: '该账号缺少应用级凭据且自动转换失败（' + conv.reason + '）：请在客户端登录一次该账号后重试' };
    }
  }

  // 身份生效（单次路径）：先等官方 profile 反映目标登录文件，再单次 accountSnapshot 导航。
  // 不再以「20s 抓不到 JWT」触发无谓重启，也不在重启后追加 Page.reload——消除多次闪白/重启。
  const expectUid = r.uid;
  const targetMeta = pool.readBackupAccountBrief(r.uid);
  let effect = 'navigate';
  let profile = null;
  try { profile = await cdp.waitForProfileUid(expectUid, 15000); } catch (_) {}
  if (profile || authstate.readActiveUid() === expectUid) {
    try {
      await cdp.navigateToAccount(profile || targetMeta || { uid: r.uid, nickname: r.nickname });
      effect = 'navigate';
    } catch (e) {
      // 导航异常时不重启客户端，单次 reload 兜底（保留已写入的目标凭据）
      try { await cdp.reload(); effect = 'reload'; } catch (_) { effect = 'navigate-failed'; }
      log('switch', `账号快照导航失败，已改单次刷新: ${e.message}`);
    }
  } else {
    // 主进程确实未读到新登录文件（或 CDP 未连接）：只重启客户端一次，不再追加 reload
    effect = 'restart';
    try {
      const { restartClient } = require('./client.js');
      await restartClient({ appBin: process.env.WD_APP_BIN, cdpPort: cdpPort, log: (m) => log('switch', m) });
      cdp.forceReconnect();
      await cdp.waitInjected(60000);
      let ok = false;
      try { ok = !!(await cdp.waitForProfileUid(expectUid, 20000)); } catch (_) {}
      if (!ok) { try { ok = await authstate.waitForUid(expectUid, 10000); } catch (_) {} }
      effect = ok ? 'restart-verified' : 'restart';
    } catch (e) {
      return { ok: true, changed: true, uid: r.uid, nickname: r.nickname, effect: 'restart-failed', note: '已写入凭据；请手动重启 WorkBuddy 使其生效（' + e.message + '）' };
    }
  }
  // 目标身份就绪后尝试落地置顶队列（失败留队列静默降级）
  try { await sessionMaint.pinsFlush(cdp); } catch (_) {}

  // 会话血缘同步：身份已生效，启动串行同步队列（语义快照合并 / 双向延续 / 冲突分支 /
  // 当前会话退避重试 / 完成后刷新目标列表）。等待队列完成再上报结果，进度实时透传面板。
  let keep = null, mem = null, copy = null;
  if (before && before.uid) {
    try {
      const job = sessionCopy.startCopyJob({
        cdp, sourceUid: before.uid, targetUid: r.uid, openSessionId,
        onProgress: (p) => switchTaskProgress({ ...p, total: p.total || 0 }),
      });
      copy = await job.completion;
    } catch (e) {
      copy = { status: 'error', copied: 0, skipped: 0, failed: 1, conflicts: 0, total: 0, error: e.message };
      log('switch', `会话血缘同步异常: ${e.message}`);
    }
    keep = {
      copied: copy.copied || 0, skipped: copy.skipped || 0,
      failed: (copy.failed || 0) + (copy.conflicts || 0), total: copy.total || 0,
      reason: copy.error || null,
    };
    if (taskMine) {
      switchTask.phase = 'keep-done'; switchTask.keep = keep;
      switchTask.copy = { status: copy.status, total: copy.total, openSessionTargetId: copy.openSessionTargetId || '' };
      switchTaskPersist();
    }
    try {
      sessionKeep.historyAppend({
        from: before.uid, fromNickname: before.nickname,
        to: r.uid, toNickname: r.nickname,
        copied: keep.copied || 0, skipped: keep.skipped || 0, failed: keep.failed || 0,
        reason: keep.reason || null, trigger: 'switch',
      });
    } catch (_) {}
    try { mem = memoryKeep.migrateMemory(before.uid, r.uid); }
    catch (e) { mem = { migrated: 0, skipped: 1, reason: e.message }; }
    if (taskMine) { switchTask.phase = 'mem-done'; switchTask.mem = mem; switchTaskPersist(); }
  }
  return { ok: true, changed: true, uid: r.uid, nickname: r.nickname, keep, mem, copy: copy && { status: copy.status, openSessionTargetId: copy.openSessionTargetId || '' }, effect, persona: personaResult && !personaResult.skipped ? personaResult : undefined, previous: before ? { uid: before.uid, nickname: before.nickname } : null };
}

function recoverSwitchTask() {
  const t = readJson(SWITCH_TASK_FILE, null);
  if (!t || t.status !== 'running') return;
  switchTask = { ...t };
  const nameOf = (uid) => (pool.listAccounts().find((a) => a.uid === uid) || {}).nickname || uid;
  if (Date.now() - (t.startedAt || 0) > 2 * 60 * 60 * 1000) {
    switchTask.status = 'error'; switchTask.error = '切换任务超过 2 小时未完成，已过期（请重新切换）';
    switchTaskPersist(); return;
  }
  if (t.phase === 'started' || !t.dstUid || !t.srcUid) {
    switchTask.status = 'error'; switchTask.error = 'daemon 在写入凭据阶段中断，切换未完成，请重新切换';
    switchTaskPersist(); log('switch', '检测到未完成的切换任务（凭据写入阶段中断）'); return;
  }
  log('switch', `检测到中断的切换任务 ${String(t.srcUid).slice(0, 8)}…→${String(t.dstUid).slice(0, 8)}…，后台补跑会话保留 + 记忆迁移`);
  (async () => {
    // 恢复流程与真实切换共用互斥：持 switchInFlight + #store 锁，防止恢复期间调度器自动切号
    // 并发运行、交叉覆写同一 switchTask（恢复期被覆盖成 done 会让后续中断无法再被恢复）
    switchInFlight = (async () => {
      try {
        return await withUidLock('#store', async () => {
          // 始终跑一次幂等复核：血缘命中会逐条校验目标 DB 行与 jsonl，官方删掉的副本自动重补；
          // 不再因 phase==='keep-done' 直接跳过导致中断/删副本后永久缺会话
          let keep = null;
          {
            let copy = null;
            try {
              copy = await sessionCopy.startCopyJob({
                cdp, sourceUid: t.srcUid, targetUid: t.dstUid, openSessionId: t.openSessionId || '',
                onProgress: (p) => switchTaskProgress({ ...p, total: p.total || 0 }),
              }).completion;
            } catch (e) { copy = { copied: 0, skipped: 0, failed: 1, error: e.message }; }
            keep = { copied: copy.copied || 0, skipped: copy.skipped || 0,
              failed: (copy.failed || 0) + (copy.conflicts || 0), total: copy.total || 0, reason: copy.error || null };
            if (switchTask && switchTask.taskId === t.taskId) { switchTask.phase = 'keep-done'; switchTask.keep = keep; switchTaskPersist(); }
          }
          let mem = t.mem || null;
          if (t.phase !== 'mem-done') {
            try { mem = memoryKeep.migrateMemory(t.srcUid, t.dstUid); }
            catch (e) { mem = { migrated: 0, skipped: 1, reason: e.message }; }
            if (switchTask && switchTask.taskId === t.taskId) { switchTask.phase = 'mem-done'; switchTask.mem = mem; switchTaskPersist(); }
          }
          try { sessionKeep.historyAppend({ from: t.srcUid, fromNickname: nameOf(t.srcUid), to: t.dstUid, toNickname: nameOf(t.dstUid), copied: (keep && keep.copied) || 0, skipped: (keep && keep.skipped) || 0, failed: (keep && keep.failed) || 0, reason: (keep && keep.reason) || null, trigger: 'switch-recovered' }); } catch (_) {}
          if (switchTask && switchTask.taskId === t.taskId) {
            switchTask.status = 'done';
            switchTask.result = { ok: true, changed: true, uid: t.dstUid, nickname: nameOf(t.dstUid), keep: keep || t.keep || { copied: 0, skipped: 0, failed: 0 }, mem: mem || t.mem || undefined, effect: 'recovered', note: 'daemon 中途重启：会话与记忆已在后台自动补同步', previous: t.previous || null };
            switchTaskPersist();
          }
          log('switch', '中断切换补同步完成');
          return { ok: true };
        });
      } finally { switchInFlight = null; }
    })();
  })();
}

// 切换事务进行中（含自动切号与恢复流程；watchdog 切号宽限窗依赖）
function switchRunning() { return !!(switchTask && switchTask.status === 'running') || !!switchInFlight || !sessionCopy.copyIdle(); }
  return { switchAccountFlow, switchStart, switchPoll, switchRunning, recoverSwitchTask };
}
module.exports = { createSwitchFlow };
