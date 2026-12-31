'use strict';
// daemon.js —— WorkBuddy Tools 守护进程入口
// 职责：本地 API（127.0.0.1:47832，token 鉴权）+ CDP 面板通道 + 账号池数据面。
// 安全：仅回环监听；响应不含任何凭据；日志不写令牌。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DATA_DIR, AUTH_FILE, ensureDirs, log, readJson, nowStr, atomicWrite, acquireInstanceLock, releaseInstanceLock, withUidLock } = require('./core.js');
const adapter = require('./adapter.js');
const pool = require('./pool.js');
const { CdpChannel } = require('./channels/cdp.js');
const oauth = require('./oauth.js');
const checkin = require('./checkin.js');
const convert = require('./convert.js');
const sessionCleanup = require('./session-cleanup.js');
const authstate = require('./authstate.js');
const sessionKeep = require('./session-keep.js');
const memoryKeep = require('./memory-keep.js');
const health = require('./health.js');
const keyring = require('./keyring.js');
const growth = require('./growth.js');
const scheduler = require('./scheduler.js');
const family = require('./family.js');
const models = require('./models.js');
const oauthVendor = require('./oauth-vendor.js');
const gateway = require('./gateway.js');
const transfer = require('./transfer.js');
const { createServer } = require('./server.js');
const tokenKeepalive = require('./token-keepalive.js');
const growthKeepalive = require('./growth-keepalive.js');
const sessionFork = require('./session-fork.js');
const sessionMaint = require('./session-maint.js');
const persona = require('./persona.js');
const usage = require('./usage.js');
const housekeeping = require('./housekeeping.js');
const ratelimit = require('./ratelimit.js');
const sleep = require('./sleep.js');
const autostart = require('./autostart.js');
const updater = require('./updater.js');
const releaseUpdater = require('./release-updater.js');
const appdiscover = require('./appdiscover.js');
const { bootEnsureClient } = require('./boot-client.js');
const clientDebug = require('./client-debug-state.js');
const { runningCached: clientRunningCached } = require('./client.js');
const groups = require('./groups.js');
const trash = require('./trash.js');
const configPack = require('./config-pack.js');
const poolSelect = require('./pool-select.js');
const sessionSync = require('./session-sync.js');
const growthPlus = require('./growth-plus.js');
const doctor = require('./doctor.js');
const verify = require('./verify.js');
const license = require('./license.js');

// 切换互斥锁：防止并发 /api/switch 交叉写登录文件（原版 assertAccountSwitchIdle 语义）
let switchInFlight = null;
async function switchAccountFlow(id, taskId = null) {
  if (switchInFlight) return { ok: false, error: '切换进行中，请稍候', busy: true };
  switchInFlight = (async () => {
    try { return await withUidLock('#store', () => switchImpl(id, taskId)); }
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
function switchStart(id) {
  // 同时检查任务状态与互斥锁：自动切号进行中（无 switchTask）时面板切换直接 busy 拒绝，
  // 不再创建一个注定失败的"已完成"任务
  if ((switchTask && switchTask.status === 'running') || switchInFlight) return { ok: false, error: '切换进行中，请稍候', busy: true };
  const taskId = crypto.randomBytes(8).toString('hex');
  const src = pool.readCurrent();
  switchTask = { taskId, status: 'running', startedAt: Date.now(), phase: 'started',
    id: String(id), srcUid: src ? src.uid : null, dstUid: String(id), keep: null, mem: null, result: null, error: null };
  switchTaskPersist();
  switchAccountFlow(id, taskId).then((result) => {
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
  if (t.status === 'done') return { ok: true, status: 'done', result: t.result };
  if (t.status === 'error') return { ok: true, status: 'error', error: t.error };
  const running = { ok: true, status: 'running', taskId: t.taskId };
  if (t.progress) running.progress = t.progress;
  return running;
}

async function switchImpl(id, taskId = null) {
  const before = pool.readCurrent();
  // 任务归属守卫：phase/进度只写入属于本流程的任务（防恢复任务与自动切号交叉覆写）
  const taskMine = !!(taskId && switchTask && switchTask.taskId === taskId);
  // 账号个性化跟随切换（默认关）：离开账号快照 → 目标账号写回（旧布局才需要）
  let personaResult = null;
  try { personaResult = persona.onSwitch(before && before.uid, id); } catch (e) { log('persona', `切换钩子异常: ${e.message}`); }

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
      await restartClient({ appBin: process.env.WD_APP_BIN, cdpPort: CDP_PORT, log: (m) => log('switch', m) });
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

  // 会话保留 + 记忆迁移：身份已生效，会话同步后台进行（进度仍经 switchTask 上报面板），
  // 不再让用户等完整量复制才看到新账号；失败不阻断切换。
  let keep = null, mem = null;
  if (before && before.uid) {
    try { keep = await sessionKeep.preserveSessions(before.uid, r.uid, 0, switchTaskProgress); } // 0 = 源账号全量；进度实时上报面板
    catch (e) { keep = { copied: 0, skipped: 0, failed: 0, reason: e.message }; log('switch', `会话保留异常: ${e.message}`); }
    if (taskMine) { switchTask.phase = 'keep-done'; switchTask.keep = keep; switchTaskPersist(); }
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
  return { ok: true, changed: true, uid: r.uid, nickname: r.nickname, keep, mem, effect, persona: personaResult && !personaResult.skipped ? personaResult : undefined, previous: before ? { uid: before.uid, nickname: before.nickname } : null };
}

const VERSION = (() => { try { return require('../package.json').version; } catch (_) { return '0.0.0'; } })();
const PORT = Number(process.env.WBSWITCH_PORT || 47832);
const CDP_PORT = Number(process.env.WBSWITCH_CDP_PORT || 9222);

ensureDirs();
// ---- 单实例锁（daemon.lock）：同 DATA_DIR 第二个实例直接退出（watchdog 见 code=3 不再拉起） ----
const instanceLock = acquireInstanceLock();
if (!instanceLock.ok) { console.error(`WorkBuddy Tools daemon 已在运行（pid=${instanceLock.pid}）`); process.exit(3); }
process.on('exit', () => { try { releaseInstanceLock(); } catch (_) {} });
// 官方限流观测（code 6000/6004）→ 限流台账
adapter.setRateLimitSink((info) => { try { ratelimit.record(info); } catch (_) {} });
log('boot', `WorkBuddy Tools v${VERSION} 启动 · data=${DATA_DIR}`);
try { const fin = updater.finalizeOnBoot(); if (fin && fin.confirmed) log('boot', `更新已生效：v${fin.from} → v${fin.to}`); } catch (_) {}
if (license.configured()) log('boot', license.isPro() ? '授权：已激活（全功能）' : '授权：未激活（自动化受限，面板账号页可激活）');
else log('boot', '授权：未启用激活门（此构建全功能开放）');

// ---- API Token（32 字节 hex，存 .api-token 0600；面板注入时下发） ----
function loadToken() {
  const file = path.join(DATA_DIR, '.api-token');
  try {
    const t = fs.readFileSync(file, 'utf8').trim();
    if (/^[0-9a-f]{64}$/.test(t)) return t;
  } catch (_) {}
  const t = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(file, t + '\n', { mode: 0o600 });
  log('boot', '已生成新的 API Token');
  return t;
}
const TOKEN = loadToken();

// ---- 供 cdp.js 注入占位替换 ----
globalThis.WD_PORT = PORT;
globalThis.WD_TOKEN = TOKEN;

// ---- 备份调度（防抖）+ 启动即备份 ----
let backupTimer = null;
function scheduleBackup(why) {
  if (backupTimer) return;
  backupTimer = setTimeout(() => {
    backupTimer = null;
    const r = pool.backupCurrent(why);
    // 凭据字节真实变化才清缓存：例行轮询字节未变时清缓存会让面板短暂回到「健康」，
    // 下一轮巡检拿到 401 再翻成「令牌失效」，产生「先正常后失效」的假健康闪烁。
    if (r && r.uid && r.changed) { keyring.invalidateMem(r.uid); health.invalidate(r.uid); checkin.invalidate(r.uid); }
  }, 1500);
}
// Windows：dev 调试模式客户端与 daemon 均读 -dev 凭据；首次启动用原普通模式登录补齐，避免重启后显示未登录
if (process.platform === 'win32') {
  try { require('./win-auth.js').ensureDevFromNormal(); } catch (_) {}
}
pool.backupCurrent('boot');
pool.startWatching(scheduleBackup);

// ---- 中断切换恢复：上个进程死在切换中途 → 如实上报结果 + 自动补跑会话保留/记忆迁移 ----
(function recoverSwitchTask() {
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
            try { keep = await sessionKeep.preserveSessions(t.srcUid, t.dstUid, 0, switchTaskProgress); }
            catch (e) { keep = { copied: 0, skipped: 0, failed: 0, reason: e.message }; }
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
})();

// ---- 启动调和：崩溃窗口兜底（血缘 pending 登记 / 回收站 pending 条目）----
(async () => {
  try {
    const r = await withUidLock('#store', () => sessionKeep.reconcilePendingLineage());
    if (r && r.checked) log('boot', `血缘调和：检查 ${r.checked} 条 pending，处理 ${r.fixed} 条`);
  } catch (e) { log('boot', `血缘调和异常: ${e.message}`); }
  try { if (trash.reconcilePendingTrash()) log('boot', '回收站 pending 条目已调和'); } catch (_) {}
})();

// ---- CDP 面板通道（必须在 HTTP API 监听就绪后启动，避免面板注入时 fetch 撞上未监听端口） ----
// 客户端（重）连上并注入成功后，延迟跑一次 models reconcile：客户端启动 ~6s 会整体重写
// models.json（apiKey 封信封、条目保留）——万一外来注入条目被冲掉，按台账整体恢复
// （reconcile 内建防误判：部分丢失=有意整理不回写，详见 models.js 注释）。延迟 25s 让官方重写先行。
function scheduleReconcile() {
  setTimeout(() => {
    models.reconcile().then((r) => {
      if (r && r.restoredCount) log('boot', `models reconcile：已恢复 ${r.restoredCount} 个供应商的注入条目`);
    }).catch((e) => log('models', `reconcile 异常: ${e.message}`));
  }, 25000).unref?.();
}
const cdp = new CdpChannel({ port: CDP_PORT, onBackup: scheduleBackup, onConnected: scheduleReconcile });

// ---- 启动引导（boot-client.js，原版 launcher 冷启动语义）----
// daemon 就绪时客户端可能没开 CDP（双击图标正常启动/尚未启动）——原版 launcher 会在此场景
// 自动 quit 并带参重启客户端；Lite 无 launcher 层，此职责由 daemon 承担（WD_BOOT_CLIENT=0 跳过）。
let bootClientState = null;

// 能力矩阵 30s 缓存（探测可能触发 Electron 取钥，避免频繁探测）——声明在 handlers 之前（闭包引用顺序）
let capCache = null;

// ---- HTTP API ----
const handlers = {
  async status() {
    const current = pool.readCurrent();
    return {
      ok: true,
      version: VERSION,
      now: Date.now(),
      cdp: { connected: cdp.connected, injected: cdp.injected, port: CDP_PORT, target: cdp.targetUrl.slice(0, 80) },
      client: {
        ...(bootClientState ? { action: bootClientState.action, at: bootClientState.at, error: bootClientState.error || undefined } : {}),
        running: clientRunningCached(),
        cdpReachable: cdp.connected || cdp.endpointReachable,
        ...clientDebug.snapshot(),
      },
      current: current ? { uid: current.uid, nickname: current.nickname } : null,
      accounts: pool.listAccounts().length,
    };
  },
  async accounts() {
    const current = pool.readCurrent();
    const accounts = pool.listAccounts().map((a) => {
      const st = checkin.stateFor(a.uid);
      const h = health.peekHealth(a.uid);
      // 巡检前不冒充「健康」：首轮巡检/缓存失效期间显示「待巡检」，避免假健康后翻失效
      let healthStatus = h ? 'ok' : 'unknown';
      if (a.missing) healthStatus = 'no_backup';
      else if (st && !st.ok && /401|令牌(已)?(失效|过期|无效)|token.*(失效|过期|无效|invalid|expired|revoked)|未登录|not\s*logged\s*in/i.test(st.reason || '')) healthStatus = 'auth_failed';
      else if (h && (h.status === 'auth_failed' || h.expired)) healthStatus = 'auth_failed';
      else if (h && h.ok === false && h.status === 'error') healthStatus = 'unknown';
      const credits = h && typeof h.credits === 'number' ? h.credits : null;
      return {
        ...a,
        checkedIn: !!(st && st.ok),
        checkinStatus: (st && st.status) || (st && st.ok ? 'LEGACY' : null),
        checkinVerified: !!(st && st.verified),
        checkinReward: st && st.reward != null ? st.reward : null,
        health: healthStatus,
        credits,
        // 客户端「积分余额」口径（不含个人体验版包）；面板主显示用，credits 仍为 billing Σ
        clientCredits: h && typeof h.clientCredits === 'number' ? h.clientCredits : credits,
        trialCredits: h ? (h.trialCredits || 0) : 0,
        creditUnlimited: h ? h.creditUnlimited === true : false,
        segments: h && h.segments ? h.segments : null,
        earliestExpiry: h ? h.earliestExpiry : null,
      };
    });
    // 积分不足切换建议（原版 credit-rotation 语义，阈值 50）：当前账号积分偏低 → 推荐余额最高的健康账号
    let suggestion = null;
    const curAcc = current ? accounts.find((a) => a.isCurrent) : null;
    if (curAcc && typeof curAcc.credits === 'number' && curAcc.credits < 50) {
      const best = accounts
        .filter((a) => !a.isCurrent && a.enabled && !a.missing && a.health !== 'auth_failed' && typeof a.credits === 'number' && a.credits > curAcc.credits)
        .sort((a, b) => b.credits - a.credits)[0];
      if (best) suggestion = { fromUid: curAcc.uid, toUid: best.uid, toNickname: best.nickname, toCredits: best.credits };
    }
    return { current, accounts, suggestion };
  },
  async backup() { return pool.backupCurrent('api'); },
  switch(id) { return switchAccountFlow(id); },
  switchStart,
  switchPoll,
  switchRunning() { return !!(switchTask && switchTask.status === 'running') || !!switchInFlight; }, // 覆盖自动切号与恢复流程（watchdog 切号宽限窗依赖）

  async checkin(id) {
    // 免费层：单账号手动签到（人点一下）；池级批量属无人值守自动化（Pro）。触发路径：CLI wd checkin [uid] / API
    if (!id && !license.isPro()) {
      return { ok: false, code: 'LICENSE_REQUIRED', feature: 'checkin-batch', error: '批量签到需激活后使用；单账号：wd checkin <uid>（关注公众号「科技毒瘤君」回复关键词可获取验证码）' };
    }
    const ids = id ? [id] : pool.listAccounts().filter((a) => a.enabled && !a.missing).map((a) => a.uid);
    const results = await checkin.checkinAll(ids);
    const ok = results.filter((r) => r.ok).length;
    return { ok: true, total: results.length, success: ok, results };
  },
  async checkinStatus() {
    return { ok: true, today: nowStr(), state: readJson(path.join(DATA_DIR, 'checkin-state.json'), {}) };
  },
  // 控制台只读汇总（/api/summary 公开）：不含任何令牌/凭据/手机号
  async summary() {
    const current = pool.readCurrent();
    const accounts = pool.listAccounts().map((a) => {
      const st = checkin.stateFor(a.uid);
      const h = health.peekHealth(a.uid);
      return {
        nickname: a.nickname,
        isCurrent: a.isCurrent,
        sticky: a.sticky === true,
        enabled: a.enabled !== false,
        missing: a.missing === true,
        checkedIn: !!(st && st.ok),
        checkinFailed: !!(st && !st.ok),
        credits: h && typeof h.credits === 'number' ? h.credits : null,
        creditUnlimited: h ? h.creditUnlimited === true : false,
        status: a.missing ? '缺失' : (a.hasAppAuth && !a.hasExtAuth) ? '仅应用级' : !h ? '待查' : (h.ok === false ? (h.status === 'auth_failed' ? '令牌失效' : '待查') : '健康'),
      };
    });
    const sch = scheduler.status();
    return {
      ok: true,
      version: VERSION,
      now: Date.now(),
      current: current ? current.nickname : null,
      license: { configured: license.configured(), pro: license.isPro() }, // 公开只读：仅布尔，不含激活码
      totalCredits: accounts.reduce((n, a) => n + (a.creditUnlimited ? 0 : (a.credits || 0)), 0),
      accounts,
      scheduler: { enabled: sch.enabled, lastRun: sch.lastRun, todayOk: sch.today.ok, todayTotal: sch.today.total, tickMinutes: sch.tickMinutes },
      keep: { lineage: sessionKeep.lineageCount(), history: sessionKeep.historyRead().slice(0, 5) },
      clientDebug: { running: clientRunningCached(), cdpReachable: cdp.connected || cdp.endpointReachable, ...clientDebug.snapshot() },
    };
  },
  flags(id, patch) { return pool.setAccountFlags(id, patch); },
  deleteAccount(id, opts) { return pool.deleteAccount(id, { toTrash: !(opts && opts.permanent === true) }); },
  accountNote(id, note) { return pool.setAccountFlags(id, { note }); },
  async inject() { return cdp.inject('api'); },

  // ---- 健康巡检 / 积分 / 成长（0.1.0 后续里程碑） ----
  async health(id, patch) {
    const force = !!(patch && patch.refresh);
    if (id) return { ok: true, ...(await health.checkUid(String(id), { force })) };
    const uids = pool.listAccounts().filter((a) => a.enabled && !a.missing).map((a) => a.uid);
    return { ok: true, results: await health.checkAll(uids, { force }) };
  },
  // ---- 成长领奖（任务领取 / 档位兑换 / 补签卡） ----
  async growthClaim(patch) {
    const id = patch && patch.id, code = patch && patch.code;
    if (!id || !code) return { ok: false, error: '缺少账号或任务 code' };
    return growth.claimTask(String(id), String(code));
  },
  async growthRedeem(patch) {
    const id = patch && patch.id, tier = patch && patch.tier;
    if (!id || !tier) return { ok: false, error: '缺少账号或档位' };
    return growth.redeemTier(String(id), String(tier));
  },
  async growthSweep(patch) {
    const id = patch && patch.id;
    if (!id) return { ok: false, error: '缺少账号' };
    const h = health.peekHealth(String(id));
    if ((h && h.status === 'auth_failed') || tokenKeepalive.authFailedCached(String(id))) return { ok: false, error: '已跳过：该账号令牌失效（请在账号页重新登录后再试）' };
    return growth.sweepAccount(String(id));
  },
  async growthMakeup(patch) {
    const id = patch && patch.id, date = patch && patch.date;
    if (!id || !date) return { ok: false, error: '缺少账号或日期' };
    return growth.useMakeupCard(String(id), String(date));
  },
  async growthAll(refresh) {
    const list = pool.listAccounts();
    const accounts = list.filter((a) => a.enabled && !a.missing);
    const out = [];
    for (const a of accounts) {
      const st = checkin.stateFor(a.uid);
      const g = await growth.fetchGrowth(a.uid, { refresh: refresh === true });
      // 积分：优先健康缓存（扁平 number）；无缓存时补拉一次（5 分钟内共享缓存）
      let credits = null;
      const h = health.peekHealth(a.uid);
      if (h && typeof h.credits === 'number') {
        credits = { credits: h.credits, creditUnlimited: h.creditUnlimited === true, segments: h.segments || [] };
      } else {
        try {
          const f = await health.fetchCredits(a.uid);
          credits = { credits: f.creditUnlimited ? null : f.credits, creditUnlimited: f.creditUnlimited === true, segments: f.segments || [] };
        } catch (_) {}
      }
      out.push({
        uid: a.uid, nickname: a.nickname, sticky: a.sticky === true,
        checkin: { ok: !!(st && st.ok), skipped: !!(st && st.skipped), reward: st && st.reward != null ? st.reward : null, reason: st && !st.ok ? (st.reason || '') : '' },
        streak: g.streak || null,
        tasks: g.tasks || null,
        credits,
      });
      await new Promise((r) => setTimeout(r, 150));
    }
    return { ok: true, accounts: out };
  },

  // ---- 自动签到调度器 ----
  schedulerStatus() { return scheduler.status(); },
  schedulerToggle(enabled) { scheduler.saveConfig({ autoCheckin: enabled === true }); return scheduler.status(); },
  async schedulerRun() { return scheduler.runOnce('manual'); },

  // ---- 配置（设置 Tab 数据面；白名单键） ----
  configGet() { return { ok: true, config: scheduler.loadConfig() }; },
  configSet(patch) {
    const allowed = ['autoCheckin', 'tickMinutes', 'keepLimit', 'checkinAfter', 'autoSwitch', 'autoSwitchCooldownSec', 'autoRewardsSweep', 'autoTokenRefresh', 'tokenRefreshHours', 'autoKeepalive', 'repairDirs', 'autoVendorKeepalive',
      'selectStrategy', 'creditFloor', 'expiringSoonHours', 'idleWeightPerHour', 'idleWeightMax', 'cooldownSec', 'scheduleJitterMin', 'scheduleTimes', 'excludeUids', 'activeGroup', 'autoGrowthPlus', 'autoNightOwl', 'campaignCodes', 'roundBudgetSec', 'allowTasks', 'skipTasks'];
    const p = {};
    for (const k of allowed) if (patch && k in patch) p[k] = patch[k];
    for (const k of ['scheduleTimes', 'excludeUids', 'campaignCodes', 'allowTasks', 'skipTasks']) {
      if (k in p) {
        if (!Array.isArray(p[k])) { delete p[k]; continue; } // 非数组：拒绝该键（保留旧值），不再静默清空
        p[k] = p[k].map(String).slice(0, 50)
          .filter((x) => (k === 'scheduleTimes' ? /^\d{1,2}:\d{2}$/.test(x) && Number(x.split(':')[0]) <= 23 && Number(x.split(':')[1]) <= 59 : /^[A-Za-z0-9_.-]{1,128}$/.test(x)));
      }
    }
    // 布尔开关严格化：手改 config.json / 错误类型（如 "yes"）不再以真值语义意外启用
    for (const k of ['autoCheckin', 'autoSwitch', 'autoRewardsSweep', 'autoTokenRefresh', 'autoKeepalive', 'repairDirs', 'autoVendorKeepalive']) {
      if (k in p) {
        if (p[k] === 'true') p[k] = true; else if (p[k] === 'false') p[k] = false;
        if (typeof p[k] !== 'boolean') delete p[k];
      }
    }
    if ('selectStrategy' in p && !poolSelect.STRATEGIES.has(p.selectStrategy)) delete p.selectStrategy;
    if ('activeGroup' in p) {
      const r = groups.setActive(p.activeGroup);
      if (r.ok === false) return r;
      delete p.activeGroup; // groups.setActive 已同步写入 config.json
    }
    for (const k of ['creditFloor', 'expiringSoonHours', 'idleWeightPerHour', 'idleWeightMax', 'cooldownSec', 'scheduleJitterMin']) {
      if (k in p) p[k] = Math.max(0, Math.min(100000, Number(p[k]) || 0));
    }
    for (const k of ['autoGrowthPlus', 'autoNightOwl']) if (k in p) p[k] = p[k] === true;
    return { ok: true, config: scheduler.saveConfig(p) };
  },

  // ---- WorkBuddy 家族（多实例管理 + 跨实例代理） ----
  async familyList() {
    const registry = family.registry();
    const selfId = (registry.find((e) => e.isSelf) || {}).id || null;
    const instances = [];
    for (const e of registry) instances.push({ ...(await family.statusOf(e)), id: e.id, label: e.label, installed: e.installed, isSelf: e.isSelf, apiPort: e.apiPort, cdpPort: e.cdpPort });
    return { ok: true, selfId, instances };
  },
  async familyStart(patch) {
    const e = family.byId(patch && patch.id);
    if (!e) return { ok: false, error: '未知实例' };
    return family.startInstance(e);
  },
  async familyStop(patch) {
    const e = family.byId(patch && patch.id);
    if (!e) return { ok: false, error: '未知实例' };
    if (e.isSelf) return { ok: false, error: '不能停止当前面板所在实例（用 scripts/stop.sh）' };
    return family.stopInstance(e);
  },
  async familyOpenClient(patch) {
    const e = family.byId(patch && patch.id);
    if (!e) return { ok: false, error: '未知实例' };
    return family.openClient(e);
  },
  async familyProxy(id, rest, method, body) {
    const e = family.byId(id);
    if (!e) return { ok: false, error: '未知实例' };
    return family.proxy(e, rest, method, body);
  },

  // ---- 会话保留（面板展示面 + 手动同步） ----
  keepInfo() {
    const counts = sessionKeep.sessionCounts();
    const names = Object.fromEntries(pool.listAccounts().map((a) => [a.uid, a.nickname]));
    return {
      ok: true,
      current: (pool.readCurrent() || {}).uid || null,
      lineage: sessionKeep.lineageCount(),
      counts: counts.map((c) => ({ ...c, nickname: names[c.uid] || String(c.uid).slice(0, 8) })),
      history: sessionKeep.historyRead().slice(0, 10),
      keepLimit: scheduler.loadConfig().keepLimit || 50,
    };
  },
  async keepRun(fromUid) {
    const current = pool.readCurrent();
    if (!current) return { ok: false, error: '当前无登录账号' };
    if (!fromUid || String(fromUid) === current.uid) return { ok: false, error: '源账号无效（不能是当前账号）' };
    const limit = scheduler.loadConfig().keepLimit || 50;
    const srcName = (pool.listAccounts().find((a) => a.uid === fromUid) || {}).nickname || String(fromUid).slice(0, 8);
    // 与切号/分支/修复共用 #store 锁：并发 preserve 会交叉覆写血缘映射
    const r = await withUidLock('#store', () => sessionKeep.preserveSessions(String(fromUid), current.uid, limit));
    try {
      sessionKeep.historyAppend({ from: String(fromUid), fromNickname: srcName, to: current.uid, toNickname: current.nickname, copied: r.copied || 0, skipped: r.skipped || 0, failed: r.failed || 0, reason: r.reason || null, trigger: 'manual' });
    } catch (_) {}
    return { ok: true, from: String(fromUid), fromNickname: srcName, to: current.uid, ...r };
  },

  // ---- 外部模型（供应商模式） ----
  modelsList() { return models.list(); },
  modelsAdd(patch) { return models.addProvider(patch || {}); },
  modelsRemove(pid) { return models.removeProvider(String(pid || '')); },
  async modelsTest(patch) { return models.testProvider(patch || {}); },
  async modelsFetch(patch) { return models.fetchModels(patch || {}); },
  async modelsInject(patch) { return models.setInject(String((patch || {}).pid || ''), (patch || {}).inject !== false); },
  async modelsReconcile() { return models.reconcile(); },
  modelsOauthStatus() { return oauthVendor.status(); },
  async modelsOauthStart(patch) { return oauthVendor.start(patch || {}); },
  async modelsOauthPoll(loginId) { return oauthVendor.poll(String(loginId || '')); },
  async modelsOauthExchange(patch) { return oauthVendor.exchange(patch || {}); },
  modelsOauthCancel(patch) { return oauthVendor.cancel(String((patch || {}).loginId || '')); },
  async modelsOauthPaste(patch) { return oauthVendor.paste(patch || {}); },
  async gatewayProxy(req, res, url) { return gateway.handle(req, res, url); },
  // 限时免费模型按账号额度（只读）
  async freeQuota(patch) { return require('./free-quota.js').snapshot({ refresh: !!(patch && patch.refresh), uid: (patch && patch.uid) || null }); },
  freeQuotaCatalog(patch) { return require('./free-quota.js').catalog({ refresh: !!(patch && patch.refresh) }); },
  // 重启客户端（用于当前账号令牌失效 → 回到登录页重新登录）
  async clientRestart() {
    const { restartClient } = require('./client.js');
    await restartClient({ appBin: process.env.WD_APP_BIN, cdpPort: CDP_PORT, log: (m) => log('client', m) });
    // 等待面板恢复注入
    for (let i = 0; i < 40; i++) { await new Promise((r) => setTimeout(r, 500)); if (cdp.connected && cdp.injected) break; }
    return { ok: true, note: '客户端已重启；若该账号令牌失效将出现登录页，完成登录后会自动备份入池' };
  },
  // 运行期一键恢复（官方自动更新后客户端丢失 --remote-debugging-port）：不静默重启，用户显式触发。
  // 客户端没在跑也照常执行：restartClient 的 quit 对未运行客户端是 no-op，随后直接带参拉起——
  // 此前对 not-running 直接拒绝（ok:false→HTTP 400），导致 wdctl 恢复分支兜底不可达时
  // 「客户端已退出」场景永远无法把客户端拉回来（v0.4.4 双击注入失败即此因）。
  async clientRelaunch() {
    const { restartClient } = require('./client.js');
    await restartClient({ appBin: process.env.WD_APP_BIN, cdpPort: CDP_PORT, log: (m) => log('client', m) });
    clientDebug.reset((m) => log('cdp', m));
    cdp.forceReconnect();
    await cdp.waitInjected(60000);
    log('cdp', '一键恢复：客户端已以调试模式重启，等待注入');
    return { ok: true, connected: cdp.connected, injected: cdp.injected, note: '客户端已以调试模式重启，面板注入恢复中' };
  },

  // ---- 号池加密导出/导入 ----
  exportPool(patch) { return transfer.exportPool((patch || {}).passphrase); },
  importPool(patch) { return transfer.importPool((patch || {}).passphrase, (patch || {}).envelope); },

  // ---- 能力矩阵（启动自检 / 加固） ----
  capabilities(patch) {
    const now = Date.now();
    let val;
    if (!(patch && patch.refresh === true) && capCache && now - capCache.at < 30000) { val = capCache.val; }
    else { val = adapter.probeCapabilities({ cdp }); capCache = { at: now, val }; }
    // license 状态不进 30s 缓存：激活后面板下一次渲染即全解锁（热生效的正反馈时刻）
    return { ok: true, ...val, license: license.publicState() };
  },

  // ---- 授权 / 激活（纯本地验签；一次激活永久有效，无到期与续期） ----
  licenseStatus() { return { ok: true, ...license.publicState() }; },
  async licenseActivate(patch) {
    const code = String((patch || {}).code || '');
    const r = license.activate(code);
    if (!r.ok) return r;
    // 激活热生效的正反馈：立即补跑一轮自动化（activation 触发在调度器内豁免 Pro 门）；无启用账号则跳过
    let kicked = false;
    try {
      if (pool.listAccounts().some((a) => a.enabled && !a.missing)) {
        scheduler.runOnce('activation').catch((e) => log('license', `激活后巡签异常: ${e.message}`));
        kicked = true;
      }
    } catch (_) {}
    return { ...r, note: r.note || (kicked ? '激活成功：已立即执行一轮自动巡签' : '激活成功') };
  },
  licenseClear(patch) {
    if ((patch || {}).confirm !== true) return { ok: false, confirmRequired: true, error: '清除激活需要 confirm:true 确认（清除后自动化回落免费层）' };
    license.clear();
    return { ok: true, ...license.publicState() };
  },

  // ---- 令牌主动保活 ----
  tokenKeepaliveStatus() { return { ok: true, ...tokenKeepalive.status() }; },
  async tokenKeepaliveRun(patch) { return tokenKeepalive.runOnce({ thresholdHours: Number((patch || {}).thresholdHours) || undefined, force: (patch || {}).force === true }); },

  // ---- 活跃保活 + 成长动作 ----
  async growthKeepalive(patch) {
    const j = patch || {};
    const uids = j.id ? [String(j.id)] : pool.listAccounts().filter((a) => a.enabled !== false && !a.missing).map((a) => a.uid);
    return growthKeepalive.runOnce(uids, { force: j.force === true, model: j.model });
  },
  growthKeepaliveStatus() { return { ok: true, ...growthKeepalive.status() }; },
  async growthAction(patch) {
    const j = patch || {}; const id = String(j.id || '');
    if (!id) return { ok: false, error: '缺少账号' };
    return withUidLock(id, async () => {
      switch (String(j.action || '')) {
        case 'blindbox': return growth.openBlindBox(id, j.count || 1);
        case 'travel': return growth.departTravel(id);
        case 'buddy': return growth.claimFirstBuddy(id);
        case 'travel-status': return growth.travelStatus(id);
        default: return { ok: false, error: '未知动作（blindbox / travel / buddy / travel-status）' };
      }
    });
  },

  // ---- 用量统计（Token 扫 jsonl + 积分读自有 usage.db） ----
  async usageReport(params) {
    const p = params || {}; const days = Math.max(1, Math.min(90, Number(p.days) || 7));
    return { ok: true, token: await usage.scanTokens({ days, uid: p.uid || undefined }), credit: usage.queryCredits({ days, uid: p.uid || undefined }) };
  },
  async usageSync(patch) { return usage.syncCredits({ days: Number((patch || {}).days) || 7, uids: (patch || {}).uids }); },

  // ---- 积分到期分桶 / 收支总账 / 官方端点哨兵 / 账号级任务开关 ----
  creditsExpiry(params) { return require('./expiry.js').buckets(pool.listAccounts(), { days: (params || {}).days || 7 }); },
  creditLedger(params) { const p = params || {}; return require('./credit-ledger.js').report({ uid: p.uid || undefined, days: p.days, limit: p.limit }); },
  upstreamWatchStatus() { return require('./upstream-watch.js').status(); },
  async upstreamWatchRun() { return require('./upstream-watch.js').probe({ force: true }); },
  accountsSetSkipTasks(patch) {
    const j = patch || {};
    const uid = String(j.id || j.uid || '');
    if (!pool.listAccounts().some((a) => a.uid === uid)) return { ok: false, error: '账号不存在' };
    return pool.setAccountFlags(uid, { skipTasks: j.skipTasks === true });
  },

  // ---- 会话分支 / 冲突修复 / 目录修复 / 脏索引 / 置顶 ----
  sessionAnchors(id) { return sessionFork.listAnchors(String(id || '')); },
  sessionFork(patch) { const j = patch || {}; return sessionFork.forkSession(String(j.id || ''), j.until); },
  sessionInspect() { return { ok: true, ...sessionMaint.inspectCopies() }; },
  async sessionRepair(patch) {
    const j = patch || {}; const confirm = j.confirm === true; const dryRun = j.dryRun === true || !confirm;
    const r = await sessionMaint.repairCopies({ dryRun });
    return { ...r, ...(dryRun && j.dryRun === false ? { confirmRequired: true, note: '非预览修复需同时传 confirm:true' } : {}) };
  },
  async cwdRepair(patch) {
    const j = patch || {}; const confirm = j.confirm === true; const dryRun = j.dryRun === true || !confirm;
    const r = await sessionMaint.repairMissingWorkspaceDirs({ dryRun });
    return { ...r, ...(dryRun && j.dryRun === false ? { confirmRequired: true, note: '非预览修复需同时传 confirm:true' } : {}) };
  },
  dirtyList(uid) { return { ok: true, ...sessionMaint.dirtyList(uid || undefined) }; },
  pinsState() { return { ok: true, ...sessionMaint.pinsState() }; },
  async pinsSync() {
    const refreshed = await sessionMaint.pinsRefreshFromRenderer(cdp);
    const flushed = await sessionMaint.pinsFlush(cdp);
    return { ok: true, refreshed, flushed, state: sessionMaint.pinsState() };
  },

  // ---- 会话备份体检与回收 ----
  housekeepingScan(params) { return { ok: true, ...housekeeping.scan({ limitMb: Number((params || {}).limitMb) || undefined }) }; },
  housekeepingPrune(patch) {
    const j = patch || {};
    const confirm = j.confirm === true;
    const dryRun = j.dryRun === true || !confirm;
    const minAgeMs = j.minAgeMs != null ? Math.max(60 * 1000, Number(j.minAgeMs) || 0) : undefined; // 下限 1 分钟，避免撞上正在写入的快照
    const r = housekeeping.prune({ limitMb: Number(j.limitMb) || undefined, minAgeMs, dryRun });
    return { ok: true, ...r, ...(dryRun && j.dryRun === false ? { confirmRequired: true, note: '实际回收需同时传 confirm:true' } : {}) };
  },

  // ---- 限流台账（自动观测 + 页面主动上报） ----
  rateLimitList(params) { return ratelimit.list({ uid: (params || {}).uid || undefined, activeOnly: (params || {}).activeOnly !== false }); },
  rateLimitReport(patch) { return ratelimit.record(patch || {}); },
  rateLimitClear(patch) { return ratelimit.clear(patch || {}); },

  // ---- 防休眠 ----
  sleepStatus() { return sleep.status(); },
  sleepSet(patch) { return sleep.setMode(patch || {}); },
  sleepNow() { return sleep.sleepNow(); },

  // ---- 自启 / 自动更新 / 客户端路径发现 ----
  async autostartStatus() { return autostart.status(); },
  async autostartSet(patch) { return autostart.setEnabled(!!(patch || {}).enabled); },
  updateStatus() { return updater.status(); },
  async updateCheck(patch) { return updater.check({ feed: (patch || {}).feed }); },
  async updateDownload(patch) { return updater.download({ feed: (patch || {}).feed }); },
  updateApply(patch) {
    if ((patch || {}).confirm !== true) return { ok: false, confirmRequired: true, error: '应用更新需要 confirm:true 确认' };
    return updater.apply();
  },
  updateRollback(patch) {
    if ((patch || {}).confirm !== true) return { ok: false, confirmRequired: true, error: '回滚需要 confirm:true 确认' };
    return updater.rollback();
  },
  updaterConfig(patch) { return updater.setConfig(patch || {}); },

  // ---- GitHub Releases 在线更新（整包 .app / dmg / zip）----
  releaseStatus() { return releaseUpdater.status(); },
  async releaseCheck() { return releaseUpdater.check({ force: true }); },
  async releaseApply() {
    const r = await releaseUpdater.apply();
    if (r && r.ok && r.applying) {
      // 先把响应写回面板，再退出让外部脚本等停、备份、替换并启动新版本
      log('updater', `开始应用 v${r.version}（${r.asset}），daemon 即将退出以执行替换`);
      setTimeout(() => {
        try { sleep.shutdown(); } catch (_) {}
        try { cdp.stop(); } catch (_) {}
        try { server.close(); } catch (_) {}
        releaseInstanceLock();
        process.exit(0);
      }, 1500);
    }
    return r;
  },
  discoveredApps() { return { ok: true, apps: appdiscover.discoverApps(), targets: appdiscover.readTargets() }; },
  setAppTarget(patch) { const j = patch || {}; return appdiscover.setTarget(String(j.profile || ''), String(j.bin || '')); },

  // ---- 账号个性化（跟随切换） ----
  personaInfo() { return { ok: true, ...persona.info() }; },
  personaConfig(patch) { const p = {}; if (patch && typeof patch.follow === 'boolean') p.follow = patch.follow; persona.settingsWrite(p); return { ok: true, ...persona.info() }; },
  personaCapture(id) { return persona.capture(String(id || '')); },
  personaRestore(id) { return persona.apply(String(id || '')); },

  oauthStart() { return oauth.start(); },
  oauthPoll(loginId) { return oauth.poll(loginId); },
  async keepCleanup(opts) {
    // 破坏性操作 confirm 门槛（与 repair/prune 一致）：缺省只预览，confirm:true 才真正删除
    const j = opts || {};
    const confirm = j.confirm === true;
    const dryRun = j.dryRun === true || !confirm;
    const r = await withUidLock('#store', () => sessionCleanup.cleanupCopies({ targetUid: j.targetUid || j.uid || null, dryRun }));
    return { ...r, ...(dryRun && j.dryRun === false ? { confirmRequired: true, note: '实际删除需同时传 confirm:true' } : {}) };
  },
  // 打开外部 URL（仅官方域名白名单；面板邀请页等）
  openUrl(url) {
    const u = String(url || '');
    if (!/^https:\/\/([a-z0-9-]+\.)*(workbuddy|codebuddy)\.(cn|ai)\//i.test(u)) return { ok: false, error: '仅允许打开官方域名链接' };
    openExternal(u);
    return { ok: true };
  },
  openConsole() {
    // 用系统默认浏览器打开状态页（不在客户端内开窗）
    openExternal(`http://127.0.0.1:${PORT}/console`);
  },

  // ---- 自检与待办概览 ----
  doctorRun(patch) { return doctor.run({ network: !!(patch && patch.network === true), cdp }); },
  async doctorExport(patch) { return doctor.exportBundle({ network: !!(patch && patch.network === true), cdp }); },
  todo() { return doctor.todo(); },

  // ---- 账号分组 / 回收站 / 配置包 ----
  groupsList() { return groups.list(); },
  groupsCreate(patch) { return groups.create(patch || {}); },
  groupsUpdate(patch) { const j = patch || {}; return groups.update(String(j.id || ''), j); },
  groupsRemove(patch) { return groups.remove(String((patch || {}).id || '')); },
  groupsActive(patch) { return groups.setActive(String((patch || {}).id || '')); },
  groupsSetAccount(patch) { const j = patch || {}; return groups.setAccountGroup(String(j.id || ''), j.group); },
  trashList(patch) { return trash.list({ kind: (patch || {}).kind }); },
  trashRestore(patch) { return trash.restore(String((patch || {}).id || '')); },
  trashPurge(patch) { const j = patch || {}; return trash.purge(String(j.id || ''), { confirm: j.confirm === true }); },
  trashEmpty(patch) { const j = patch || {}; return trash.empty({ olderThanDays: Number(j.olderThanDays) || 30, confirm: j.confirm === true }); },
  configPackExport() { return configPack.exportPack(); },
  configPackImport(patch) { const j = patch || {}; return configPack.importPack(j.pack, { confirm: j.confirm === true }); },

  // ---- 选号与调度策略 ----
  selectStatus() { return poolSelect.status(); },
  selectPick(patch) {
    const j = patch || {};
    return poolSelect.pick(pool.listAccounts(), { dryRun: j.dryRun !== false, group: j.group, currentUid: j.currentUid });
  },
  selectCooldown(patch) { const j = patch || {}; return poolSelect.markCooldown(String(j.id || ''), Number(j.sec), j.reason); },
  selectClear(patch) { return poolSelect.clearCooldown(String((patch || {}).id || '')); },
  selectPause(patch) { const j = patch || {}; return poolSelect.setPaused(String(j.id || ''), j.paused === true); },

  // ---- 服务端回读确认 ----
  async verifyCheckin(id) {
    if (!id) return { ok: false, error: '缺少账号' };
    return verify.verifyCheckinAfterClaim(String(id));
  },

  // ---- 会话增量同步 / 分歧检测 / 关联组 ----
  sessionLinks() { return sessionSync.links(); },
  async sessionCompare(rootId) { return sessionSync.compareGroup(String(rootId || '')); },
  async sessionSync(patch) {
    const j = patch || {};
    // 与其它会话写入共用 #store 锁：并发 sync 的读-改-写会静默丢一次追加
    return withUidLock('#store', () => sessionSync.syncIncremental({
      fromUid: j.fromUid, toUid: j.toUid, sessionId: j.sessionId,
      dryRun: j.dryRun !== false, confirm: j.confirm === true,
    }));
  },
  sessionLinksCleanup(patch) { const j = patch || {}; return sessionSync.cleanupLinks({ dryRun: j.dryRun !== false, confirm: j.confirm === true }); },

  // ---- 成长覆盖补缺 ----
  async growthPlus(patch) {
    const j = patch || {};
    if (!j.id) return { ok: false, error: '缺少账号' };
    const h = health.peekHealth(String(j.id));
    if ((h && h.status === 'auth_failed') || tokenKeepalive.authFailedCached(String(j.id))) return { ok: false, error: '已跳过：该账号令牌失效（请在账号页重新登录后再试）' };
    return growthPlus.sweepAll(String(j.id), { campaignCodes: scheduler.loadConfig().campaignCodes || [] });
  },
  async growthActivity(patch) {
    const id = String((patch || {}).id || '');
    return id ? growthPlus.reportActivity(id) : { ok: false, error: '缺少账号' };
  },
  async growthNightOwl(patch) {
    const id = String((patch || {}).id || '');
    return id ? growthPlus.nightOwl(id, { force: (patch || {}).force === true }) : { ok: false, error: '缺少账号' };
  },
};

// 用参数数组打开外部链接（不经 shell 拼接；跨平台实现见 platform-paths.js）
const { openExternal } = require('./platform-paths.js');

const server = createServer({ port: PORT, token: TOKEN, handlers });
server.listen({ host: '127.0.0.1', port: PORT }, () => {
  log('boot', `API 就绪：http://127.0.0.1:${PORT}/api/status（/console 状态页可用）`);
  // 启动引导与 cdp.start() 并行：引导重启客户端后，cdp 3s 轮询自然连上注入
  bootEnsureClient({ cdpPort: CDP_PORT, appBin: process.env.WD_APP_BIN, log: (m) => log('boot', m) })
    .then((r) => {
      bootClientState = { ...r, at: Date.now() };
      log('boot', `启动引导: ${r.action}${r.error ? '（' + r.error + '）' : ''}`);
    })
    .catch((e) => {
      bootClientState = { action: 'failed', error: e.message, at: Date.now() };
      log('boot', `启动引导异常: ${e.message}`);
    });
  cdp.start();
  // 运行期调试端口丢失检测（官方自动更新后自重启会丢 --remote-debugging-port）：
  // 只检测并暴露 needsDebugRelaunch，恢复由用户在 /console 一键触发，不静默杀进程。
  setInterval(() => {
    try {
      clientDebug.update({
        cdpConnected: cdp.connected,
        cdpReachable: cdp.connected || cdp.endpointReachable,
        clientRunning: clientRunningCached(),
      }, (m) => log('cdp', m));
    } catch (_) {}
  }, 3000);
});
server.on('error', (e) => { log('boot', `端口监听失败: ${e.message}`); process.exit(1); });

// ---- 自动签到调度器（每日自动；面板不设手动签到入口） ----
scheduler.start();
// GitHub Releases 自动检查更新（启动 20s 后首查，之后每 6 小时；只写缓存，下载/应用由面板点击触发）
releaseUpdater.start();
// 自动更新联动：scheduler 发现可自动应用的新版本后回调（watchdog 在跑时退出由它拉起新版）
scheduler.setRestartFn(() => {
  log('boot', '自动更新已应用，退出 daemon 以便 watchdog 拉起新版本');
  try { server.close(); } catch (_) {}
  setTimeout(() => process.exit(0), 300);
});
// 健康联动自动切号（默认关）：把完整切换链注册给调度器
scheduler.setAutoSwitcher(async (toUid) => {
  const r = await handlers.switch(toUid);
  log('autoswitch', `切到 ${(r && r.nickname) || toUid} · effect=${(r && r.effect) || '?'} ok=${r && r.ok}`);
  return r;
});

// ---- 信号处理 ----
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => { log('boot', `收到 ${sig}，退出`); try { sleep.shutdown(); } catch (_) {} cdp.stop(); releaseInstanceLock(); process.exit(0); });
}
// 未捕获异常：记日志并继续（避免单点异常杀死常驻服务），但 5 分钟内连续 ≥5 次
// 说明进程状态可能已损坏——退出交由 watchdog 拉起干净实例
let uncaughtCount = 0, uncaughtWindowStart = 0;
process.on('uncaughtException', (e) => {
  const now = Date.now();
  if (now - uncaughtWindowStart > 5 * 60 * 1000) { uncaughtWindowStart = now; uncaughtCount = 0; }
  uncaughtCount++;
  log('error', `未捕获异常(${uncaughtCount}): ${e.message}\n${(e.stack || '').split('\n')[1] || ''}`);
  if (uncaughtCount >= 5) {
    log('error', '5 分钟内未捕获异常过多，退出交由 watchdog 重启');
    try { releaseInstanceLock(); } catch (_) {}
    process.exit(1);
  }
});
process.on('unhandledRejection', (e) => log('error', `未处理拒绝: ${(e && e.message) || e}`));
