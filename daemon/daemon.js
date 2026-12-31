'use strict';
// daemon.js —— WorkBuddy Tools 守护进程入口
// 职责：启动编排（锁、令牌、CDP 通道、HTTP 监听、调度与信号）。
// 业务实现：handlers.js（API 处理器）、switch-flow.js（切号事务）、server.js（HTTP 层）。
// 安全：仅回环监听；响应不含任何凭据；日志不写令牌。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DATA_DIR, ensureDirs, log, atomicWrite, acquireInstanceLock, releaseInstanceLock, withUidLock, nodeVersionIssue } = require('./core.js');
// 版本门必须在任何 require('node:sqlite') 的模块之前：否则低版本 Node 直接抛 MODULE_NOT_FOUND 难以定位
{ const issue = nodeVersionIssue(); if (issue) { console.error(issue); process.exit(1); } }
const adapter = require('./adapter.js');
const pool = require('./pool.js');
const { CdpChannel } = require('./channels/cdp.js');
const keyring = require('./keyring.js');
const health = require('./health.js');
const checkin = require('./checkin.js');
const scheduler = require('./scheduler.js');
const models = require('./models.js');
const { createServer } = require('./server.js');
const updater = require('./updater.js');
const releaseUpdater = require('./release-updater.js');
const ratelimit = require('./ratelimit.js');
const sleep = require('./sleep.js');
const license = require('./license.js');
const { bootEnsureClient } = require('./boot-client.js');
const clientDebug = require('./client-debug-state.js');
const { runningCached: clientRunningCached } = require('./client.js');
const sessionKeep = require('./session-keep.js');
const trash = require('./trash.js');
const { createSwitchFlow } = require('./switch-flow.js');
const { createHandlers } = require('./handlers.js');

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
try { keyring.prewarm(); } catch (_) {}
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
  atomicWrite(file, t + '\n', 0o600);
  try { fs.chmodSync(file, 0o600); } catch (_) {}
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

// ---- CDP 面板通道 + 切换事务 ----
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
const switchFlow = createSwitchFlow({ cdp, cdpPort: CDP_PORT });
// ---- 中断切换恢复：上个进程死在切换中途 → 如实上报结果 + 自动补跑会话保留/记忆迁移 ----
switchFlow.recoverSwitchTask();

// ---- 启动调和：崩溃窗口兜底（血缘 pending 登记 / 回收站 pending 条目）----
(async () => {
  try {
    const r = await withUidLock('#store', () => sessionKeep.reconcilePendingLineage());
    if (r && r.checked) log('boot', `血缘调和：检查 ${r.checked} 条 pending，处理 ${r.fixed} 条`);
  } catch (e) { log('boot', `血缘调和异常: ${e.message}`); }
  try { if (trash.reconcilePendingTrash()) log('boot', '回收站 pending 条目已调和'); } catch (_) {}
})();

// ---- 启动引导（boot-client.js，原版 launcher 冷启动语义）----
// daemon 就绪时客户端可能没开 CDP（双击图标正常启动/尚未启动）——原版 launcher 会在此场景
// 自动 quit 并带参重启客户端；Lite 无 launcher 层，此职责由 daemon 承担（WD_BOOT_CLIENT=0 跳过）。
let bootClientState = null;

// ---- HTTP API ----
let server = null;
const handlers = createHandlers({
  cdp,
  cdpPort: CDP_PORT,
  port: PORT,
  version: VERSION,
  switchFlow,
  getBootClientState: () => bootClientState,
  exitForUpdate: () => {
    try { sleep.shutdown(); } catch (_) {}
    try { cdp.stop(); } catch (_) {}
    try { releaseInstanceLock(); } catch (_) {}
    let done = false;
    const finish = () => { if (done) return; done = true; process.exit(0); };
    try { if (server) server.close(finish); else finish(); } catch (_) { finish(); }
    setTimeout(finish, 2000).unref();
  },
});
server = createServer({ port: PORT, token: TOKEN, handlers });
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
// 系统定时签到默认开启：首次启动自动安装系统任务（launchd/systemd/schtasks），凭据不出本机。
// 用户显式关闭后 decided=true，后续启动不再拉起。
require('./scheduled-checkin.js').ensureDefault()
  .then((r) => {
    if (r && r.ok) log('schedcheckin', `首次启动默认开启检查：${r.skipped || (r.enabled ? '已开启 09:05' : '未开启')}`);
    else if (r && r.ok === false) log('schedcheckin', `首次默认开启未成功：${r.error || '未知原因'}（下次启动重试）`);
  })
  .catch((e) => log('schedcheckin', `默认开启检查失败: ${e.message}`));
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
