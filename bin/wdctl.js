#!/usr/bin/env node
'use strict';
// wdctl.js —— 跨平台一键启停（macOS / Windows / Linux），替代仅 macOS 的 .sh 入口。
// daemon 启动后自行完成客户端引导与面板注入（boot-client.js + channels/cdp.js），
// 本入口只负责守护/停止/状态，不重复实现客户端拉起逻辑。
// 用法: node bin/wdctl.js start|stop|status|dev|watchdog [--profile=cn|ai]
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const pp = require('../daemon/platform-paths.js');

const ROOT = path.resolve(__dirname, '..');
const DAEMON = path.join(ROOT, 'daemon', 'daemon.js');
const WATCHDOG = path.join(ROOT, 'daemon', 'watchdog.js');
const PROFILES = {
  cn: { key: 'workbuddy-cn', port: 47832, cdpPort: 9222 },
  ai: { key: 'workbuddy-ai', port: 47836, cdpPort: 9225 },
};

function argOf(argv, name, fallback) {
  const hit = argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
}
// 纯配置解析（可注入 env/argv，便于离线单测）；路径一律经 platform-paths.js
function resolveConfig({ env = process.env, argv = process.argv.slice(2), platform = process.platform } = {}) {
  const profile = String(argOf(argv, 'profile', env.PROFILE || 'cn')).toLowerCase();
  const meta = PROFILES[profile] || PROFILES.cn;
  const port = Number(env.WBSWITCH_PORT || meta.port);
  const cdpPort = Number(env.WBSWITCH_CDP_PORT || meta.cdpPort);
  const dataDir = env.WD_DATA_DIR ? path.resolve(env.WD_DATA_DIR) : pp.dataDirFor(meta.key);
  return {
    root: ROOT, platform, profile: PROFILES[profile] ? profile : 'cn', profileKey: meta.key,
    port, cdpPort, dataDir,
    authFile: env.WD_AUTH_FILE ? path.resolve(env.WD_AUTH_FILE) : pp.authFileFor(meta.key),
    appBin: env.WD_APP_BIN || '',
    lockFile: path.join(dataDir, 'daemon.lock'),
    launcherLock: path.join(dataDir, 'launcher.lock'),
    logFile: path.join(dataDir, 'daemon-lite.log'),
    watchdogPid: path.join(dataDir, 'watchdog.pid'),
    watchdogStop: path.join(dataDir, 'watchdog.stop'),
    watchdogLog: path.join(dataDir, 'watchdog.log'),
  };
}

function daemonEnv(cfg) {
  // AI 与 CN 的官方数据根彼此独立（~/.workbuddy-ai vs ~/.workbuddy，原版 profiles.js）；
  // 否则 AI 实例会复用 CN 的会话库、模型配置与应用级凭据，出现串端/登录态错乱。
  const wbRoot = pp.wbRootFor(cfg.profileKey);
  const env = {
    ...process.env,
    NODE_ENV: 'development',
    WD_CLIENT_PROFILE: cfg.profileKey,
    WD_DATA_DIR: cfg.dataDir,
    WD_AUTH_FILE: cfg.authFile,
    WD_WB_ROOT: wbRoot,
    WD_APP_AUTH_DIR: path.join(wbRoot, 'auth'),
    WD_MODELS_FILE: path.join(wbRoot, 'models.json'),
    WBSWITCH_PORT: String(cfg.port),
    WBSWITCH_CDP_PORT: String(cfg.cdpPort),
  };
  if (cfg.appBin) env.WD_APP_BIN = cfg.appBin;
  return env;
}
// node:sqlite：22.5 引入（需 --experimental-sqlite）；22.13+/23.4+ 无需 flag（与 daemon/core.js 同口径）
function nodeFlags(v = process.versions.node) {
  const m = /^(\d+)\.(\d+)\./.exec(String(v || ''));
  if (!m) return [];
  const maj = Number(m[1]), min = Number(m[2]);
  if ((maj === 22 && min >= 5 && min < 13) || (maj === 23 && min < 4)) return ['--experimental-sqlite'];
  return [];
}
function nodeVersionIssue(v = process.versions.node) {
  const m = /^(\d+)\.(\d+)\./.exec(String(v || ''));
  if (!m) return '';
  const maj = Number(m[1]), min = Number(m[2]);
  if (maj > 22 || (maj === 22 && min >= 5)) return '';
  return `Node.js ${v} 版本过低：需要 ≥ 22.5（依赖内置 node:sqlite）。请升级 Node.js 后重试。`;
}
function pidAlive(pid) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (_) { return false; }
}
function lockPid(cfg) {
  try { return Number(fs.readFileSync(cfg.lockFile, 'utf8').trim()); } catch (_) { return 0; }
}
// 启动器单实例锁：重复双击 .cmd / .vbs 时不再叠开多个等待 60s 的进程与窗口。
// 只锁 wdctl start 的引导阶段，daemon 就绪并注入后即释放；不影响 daemon 自身 daemon.lock。
function acquireLauncherLock(cfg) {
  const file = cfg.launcherLock || path.join(cfg.dataDir, 'launcher.lock');
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  const readOld = () => { try { return Number(fs.readFileSync(file, 'utf8').trim()); } catch (_) { return 0; } };
  const release = () => {
    try { if (readOld() === process.pid) fs.unlinkSync(file); } catch (_) {}
  };
  const old = readOld();
  if (pidAlive(old)) return { ok: false, pid: old, release };
  try {
    const fd = fs.openSync(file, 'wx');
    fs.writeSync(fd, String(process.pid) + '\n');
    fs.closeSync(fd);
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    const cur = readOld();
    if (pidAlive(cur)) return { ok: false, pid: cur, release };
    try { fs.writeFileSync(file, String(process.pid) + '\n'); } catch (_) {}
  }
  return { ok: true, release };
}
async function getJson(url, ms = 1500) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(ms) });
    return r.ok ? await r.json() : null;
  } catch (_) { return null; }
}
async function apiStatus(cfg) { return getJson(`http://127.0.0.1:${cfg.port}/api/status`); }
async function cdpUp(cfg) { return !!(await getJson(`http://127.0.0.1:${cfg.cdpPort}/json/version`)); }
async function waitFor(fn, tries, gapMs) {
  for (let i = 0; i < tries; i++) { if (await fn()) return true; if (i < tries - 1) await new Promise((r) => setTimeout(r, gapMs)); }
  return false;
}
function token(cfg) {
  try { return fs.readFileSync(path.join(cfg.dataDir, '.api-token'), 'utf8').trim(); } catch (_) { return ''; }
}
async function postApi(cfg, p, timeoutMs = 10000) {
  const t = token(cfg);
  if (!t) return null;
  try {
    const r = await fetch(`http://127.0.0.1:${cfg.port}${p}`, {
      method: 'POST', headers: { 'X-WorkDaddy-Token': t, 'Content-Type': 'application/json' },
      body: '{}', signal: AbortSignal.timeout(timeoutMs),
    });
    return r.ok ? await r.json() : null;
  } catch (_) { return null; }
}
function spawnDetached(cfg, script, logFile) {
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  const out = fs.openSync(logFile, 'a');
  const child = spawn(process.execPath, [...nodeFlags(), script], {
    env: daemonEnv(cfg), detached: true, stdio: ['ignore', out, out], windowsHide: true,
  });
  fs.closeSync(out);
  child.unref();
  return child.pid;
}

function localVersion(cfg) {
  try { return String(require(path.join(cfg.root, 'package.json')).version || ''); } catch (_) { return ''; }
}
function shouldReplaceDaemon(runningVersion, localVer) {
  return !!(runningVersion && localVer && runningVersion !== localVer);
}

async function stopDaemon(cfg) {
  const pid = lockPid(cfg);
  if (pidAlive(pid)) {
    try { process.kill(pid, 'SIGTERM'); } catch (_) {}
    const gone = await waitFor(async () => !pidAlive(pid), 12, 500);
    if (!gone) {
      // SIGTERM 6s 未退出（如卡在同步大 IO）→ 升级 SIGKILL，而不是照常报成功
      console.log(`… SIGTERM 未退出，升级 SIGKILL（pid ${pid}）`);
      try { process.kill(pid, 'SIGKILL'); } catch (_) {}
      const gone2 = await waitFor(async () => !pidAlive(pid), 8, 250);
      if (!gone2) { console.error(`✗ daemon 停止失败（pid ${pid} 仍存活）`); return false; }
    }
    console.log(`✓ daemon 已停止（pid ${pid}）`);
  } else {
    console.log('daemon 未在运行');
  }
  // Windows 的 SIGTERM 走 TerminateProcess，不触发 daemon 的 exit 钩子 → 主动清理陈旧锁
  if (fs.existsSync(cfg.lockFile) && !pidAlive(lockPid(cfg))) {
    try { fs.unlinkSync(cfg.lockFile); } catch (_) {}
  }
  return true;
}

async function start(cfg) {
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  const launchLock = acquireLauncherLock(cfg);
  if (!launchLock.ok) {
    console.log(`→ WorkBuddy Tools 已在启动中（pid ${launchLock.pid}），跳过重复启动`);
    return 0;
  }
  process.once('exit', launchLock.release);
  try {
    return await startInner(cfg);
  } finally {
    launchLock.release();
  }
}

async function startInner(cfg) {
  let st = await apiStatus(cfg);
  const want = localVersion(cfg);
  // 对齐原版 launcher：常驻守护版本与本次安装版本不一致时必须替换，
  // 否则双击新版 .app 仍连着旧进程，新代码永远不生效。
  if (st && shouldReplaceDaemon(st.version, want)) {
    console.log(`→ 检测到旧版守护 v${st.version}，替换为 v${want}…`);
    if (!await stopDaemon(cfg)) return 1;
    await waitFor(async () => !(await apiStatus(cfg)), 6, 300);
    st = null;
  }
  let freshStart = false;
  if (st) {
    console.log(`daemon 已在运行（端口 ${cfg.port}，v${st.version || '?'}）`);
  } else {
    freshStart = true;
    const pid = spawnDetached(cfg, DAEMON, cfg.logFile);
    console.log(`→ 启动 daemon（pid ${pid}，端口 ${cfg.port}）…`);
    if (!await waitFor(() => apiStatus(cfg), 20, 500)) {
      console.error(`✗ daemon 启动失败，日志：${cfg.logFile}`);
      return 1;
    }
    console.log('✓ daemon 就绪');
  }
  // daemon 的 bootEnsureClient 负责冷启动引导（避免与此处并发重启客户端）；
  // 复用已运行守护时若 CDP 断连，则由这里主动 /api/client/relaunch 恢复调试模式
  // （对齐原版 launcher 的自动重启+手动注入语义）。
  let injected = false;
  let recovered = false;
  for (let i = 0; i < 60; i++) {
    const s = await apiStatus(cfg);
    if (s && s.cdp && s.cdp.injected) { injected = true; break; }
    if (!freshStart && !recovered && i >= 3) {
      recovered = true;
      const dbg = s && s.clientDebug;
      const need = (dbg && dbg.needsDebugRelaunch) || !(await cdpUp(cfg));
      if (need) {
        console.log('→ 面板未注入，重启客户端为调试模式…');
        // relaunch 内部最长约 148s（退出 28s + CDP 等待 60s + waitInjected 60s），
        // 超时必须大于该上限，否则每次慢启动都会超时并误触发第二次客户端重启
        const r = await postApi(cfg, '/api/client/relaunch', 180000);
        // 仅显式失败才兜底 restart；超时（null）不代表失败，避免重复重启客户端
        if (r && r.ok === false) await postApi(cfg, '/api/client/restart', 180000);
      }
    }
    if (i === 4 || i === 18) await postApi(cfg, '/api/inject');
    if (i < 59) await new Promise((r) => setTimeout(r, 1000));
  }
  console.log(injected ? '✓ 面板已注入（右下角机器人按钮）' : `… 面板尚未注入；排障见 http://127.0.0.1:${cfg.port}/console`);
  console.log(`数据目录: ${cfg.dataDir}`);
  console.log(`停止: node bin/wdctl.js stop${cfg.profile === 'ai' ? ' --profile=ai' : ''}`);
  return 0;
}

async function stop(cfg) {
  if (!await stopDaemon(cfg)) return 1;
  if (String(process.env.STOP_NO_CLIENT_RESTART || '') === '1') {
    console.log('提示：客户端仍以调试模式运行；下次正常打开客户端即恢复普通模式。');
    return 0;
  }
  try {
    process.env.WD_DATA_DIR = cfg.dataDir;
    process.env.WD_CLIENT_PROFILE = cfg.profileKey;
    const client = require('../daemon/client.js');
    const bin = client.appBinFor({ appBin: cfg.appBin });
    if (bin && client.running(bin)) {
      console.log('→ 以普通模式重启客户端…');
      await client.quitClient(bin);
      const env = { ...process.env };
      delete env.NODE_ENV;
      delete env.WORKBUDDY_REMOTE_DEBUGGING_PORT;
      if (process.platform === 'win32') {
        try { require('../daemon/win-auth.js').ensureNormalFromDev(); } catch (_) {}
      }
      if (process.platform === 'darwin') {
        // 对齐原版：LaunchServices 启动 .app，避免 Electron 单实例锁吞掉参数/丢失应用身份
        const appBundle = path.resolve(bin, '..', '..', '..');
        spawn('open', ['-a', appBundle], { env, detached: true, stdio: 'ignore' }).unref();
      } else {
        // GUI 程序不能用 windowsHide:true（会隐藏主窗口，只剩托盘；原版 #468）
        const c = spawn(bin, [], { cwd: path.dirname(bin), env, detached: true, stdio: 'ignore', windowsHide: false });
        c.unref();
      }
      console.log('✓ 客户端已恢复普通模式（注入面板已清除）');
    }
  } catch (e) { console.log(`（客户端重启跳过：${e.message}）`); }
  return 0;
}

async function status(cfg) {
  const st = await apiStatus(cfg);
  console.log(`平台        ${cfg.platform}`);
  console.log(`profile     ${cfg.profile} (${cfg.profileKey})`);
  console.log(`daemon      ${st ? `运行中 · 端口 ${cfg.port}` : '未运行'}${st && st.version ? ` · v${st.version}` : ''}`);
  console.log(`CDP 端口    ${cfg.cdpPort} · ${(await cdpUp(cfg)) ? '就绪' : '未开放'}`);
  console.log(`面板注入    ${st && st.cdp ? (st.cdp.injected ? '已注入' : '未注入') : '—'}`);
  console.log(`数据目录    ${cfg.dataDir}`);
  console.log(`状态页      http://127.0.0.1:${cfg.port}/console`);
  return st ? 0 : 1; // daemon 未运行时退出码 1，便于脚本判定
}

async function dev(cfg) {
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  console.log(`→ 开发模式（node --watch，端口 ${cfg.port}；Ctrl+C 退出）`);
  const c = spawn(process.execPath, [...nodeFlags(), '--watch', DAEMON], { env: daemonEnv(cfg), stdio: 'inherit', windowsHide: true });
  return new Promise((resolve) => c.on('exit', (code) => resolve(code || 0)));
}

async function watchdog(cfg, action) {
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  const pid = (() => { try { return Number(fs.readFileSync(cfg.watchdogPid, 'utf8').trim()); } catch (_) { return 0; } })();
  if (action === 'start') {
    if (pidAlive(pid)) { console.log(`watchdog 已在运行（pid ${pid}）`); return 0; }
    const p = spawnDetached(cfg, WATCHDOG, cfg.watchdogLog);
    console.log(`✓ watchdog 已启动（pid ${p}）`);
    return 0;
  }
  if (action === 'stop') {
    if (pidAlive(pid)) {
      try { fs.writeFileSync(cfg.watchdogStop, String(Date.now())); } catch (_) {}
      await waitFor(async () => !pidAlive(pid), 12, 500);
      console.log('✓ watchdog 已停止');
    } else console.log('watchdog 未在运行');
    return 0;
  }
  if (action === 'status') {
    console.log(pidAlive(pid) ? `watchdog 运行中（pid ${pid}）` : 'watchdog 未运行');
    return 0;
  }
  console.error('用法: wdctl.js watchdog start|stop|status');
  return 1;
}

async function main() {
  const raw = process.argv.slice(2);
  // --help/-h 会被下方的 -- 过滤器剥掉并落到 status 探测——显式拦截
  if (raw.includes('-h') || raw.includes('--help') || raw.includes('help')) {
    console.log('用法: node bin/wdctl.js start|stop|status|dev|watchdog [--profile=cn|ai]');
    console.log('  start      启动 daemon（自动引导客户端 + 注入面板）');
    console.log('  stop       停止 daemon 并以普通模式重启客户端');
    console.log('  status     平台 / 端口 / 注入 / 数据目录（daemon 未运行时退出码 1）');
    console.log('  dev        开发模式（node --watch）');
    console.log('  watchdog start|stop|status    守护进程管理（异常退出指数退避重启）');
    return 0;
  }
  const issue = nodeVersionIssue();
  if (issue) { console.error('✗ ' + issue); return 1; }
  const argv = raw.filter((a) => !a.startsWith('--'));
  const cmd = argv[0] || 'status';
  const cfg = resolveConfig();
  if (cmd === 'start') return start(cfg);
  if (cmd === 'stop') return stop(cfg);
  if (cmd === 'status') return status(cfg);
  if (cmd === 'dev') return dev(cfg);
  if (cmd === 'watchdog') return watchdog(cfg, argv[1] || 'status');
  console.error('用法: wdctl.js start|stop|status|dev|watchdog [--profile=cn|ai]');
  return 1;
}

module.exports = { resolveConfig, daemonEnv, nodeFlags, nodeVersionIssue, PROFILES, localVersion, shouldReplaceDaemon, acquireLauncherLock };
if (require.main === module) main().then((c) => { process.exitCode = c; }, (e) => { console.error(e.message); process.exitCode = 1; });
