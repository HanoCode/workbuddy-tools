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
    logFile: path.join(dataDir, 'daemon-lite.log'),
    watchdogPid: path.join(dataDir, 'watchdog.pid'),
    watchdogStop: path.join(dataDir, 'watchdog.stop'),
    watchdogLog: path.join(dataDir, 'watchdog.log'),
  };
}

function daemonEnv(cfg) {
  const env = {
    ...process.env,
    NODE_ENV: 'development',
    WD_DATA_DIR: cfg.dataDir,
    WD_AUTH_FILE: cfg.authFile,
    WBSWITCH_PORT: String(cfg.port),
    WBSWITCH_CDP_PORT: String(cfg.cdpPort),
  };
  if (cfg.appBin) env.WD_APP_BIN = cfg.appBin;
  return env;
}
// node:sqlite 在 Node 22.5~22.12 需要该 flag；新版为 no-op，Node 24+ 不需要
function nodeFlags() {
  return Number(process.versions.node.split('.')[0]) <= 22 ? ['--experimental-sqlite'] : [];
}
function pidAlive(pid) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (_) { return false; }
}
function lockPid(cfg) {
  try { return Number(fs.readFileSync(cfg.lockFile, 'utf8').trim()); } catch (_) { return 0; }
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
async function postApi(cfg, p) {
  const t = token(cfg);
  if (!t) return null;
  try {
    const r = await fetch(`http://127.0.0.1:${cfg.port}${p}`, {
      method: 'POST', headers: { 'X-WorkDaddy-Token': t, 'Content-Type': 'application/json' },
      body: '{}', signal: AbortSignal.timeout(10000),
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

async function start(cfg) {
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  let st = await apiStatus(cfg);
  if (st) {
    console.log(`daemon 已在运行（端口 ${cfg.port}）`);
  } else {
    const pid = spawnDetached(cfg, DAEMON, cfg.logFile);
    console.log(`→ 启动 daemon（pid ${pid}，端口 ${cfg.port}）…`);
    if (!await waitFor(() => apiStatus(cfg), 20, 500)) {
      console.error(`✗ daemon 启动失败，日志：${cfg.logFile}`);
      return 1;
    }
    console.log('✓ daemon 就绪');
  }
  // daemon 的 bootEnsureClient 负责拉起/重启客户端；已运行的实例若未注入则显式重启一次
  st = await apiStatus(cfg);
  if (st && st.cdp && st.cdp.injected === false) {
    console.log('→ 面板未注入，重启客户端为调试模式…');
    await postApi(cfg, '/api/client/restart');
  }
  const injected = await waitFor(async () => { const s = await apiStatus(cfg); return !!(s && s.cdp && s.cdp.injected); }, 30, 1000);
  console.log(injected ? '✓ 面板已注入（右下角机器人按钮）' : '… 尚未确认注入，详见状态页');
  console.log(`状态页: http://127.0.0.1:${cfg.port}/console`);
  console.log(`数据目录: ${cfg.dataDir}`);
  console.log(`停止: node bin/wdctl.js stop${cfg.profile === 'ai' ? ' --profile=ai' : ''}`);
  return 0;
}

async function stop(cfg) {
  const pid = lockPid(cfg);
  if (pidAlive(pid)) {
    try { process.kill(pid, 'SIGTERM'); } catch (_) {}
    const gone = await waitFor(async () => !pidAlive(pid), 12, 500);
    if (!gone) {
      // SIGTERM 6s 未退出（如卡在同步大 IO）→ 升级 SIGKILL，而不是照常报成功
      console.log(`… SIGTERM 未退出，升级 SIGKILL（pid ${pid}）`);
      try { process.kill(pid, 'SIGKILL'); } catch (_) {}
      const gone2 = await waitFor(async () => !pidAlive(pid), 8, 250);
      if (!gone2) { console.error(`✗ daemon 停止失败（pid ${pid} 仍存活）`); return 1; }
    }
    console.log(`✓ daemon 已停止（pid ${pid}）`);
  } else {
    console.log('daemon 未在运行');
  }
  // Windows 的 SIGTERM 走 TerminateProcess，不触发 daemon 的 exit 钩子 → 主动清理陈旧锁
  if (fs.existsSync(cfg.lockFile) && !pidAlive(lockPid(cfg))) {
    try { fs.unlinkSync(cfg.lockFile); } catch (_) {}
  }
  if (String(process.env.STOP_NO_CLIENT_RESTART || '') === '1') {
    console.log('提示：客户端仍以调试模式运行；下次正常打开客户端即恢复普通模式。');
    return 0;
  }
  try {
    process.env.WD_DATA_DIR = cfg.dataDir;
    const client = require('../daemon/client.js');
    const bin = client.appBinFor({ appBin: cfg.appBin });
    if (bin && client.running(bin)) {
      console.log('→ 以普通模式重启客户端…');
      await client.quitClient(bin);
      const env = { ...process.env };
      delete env.NODE_ENV;
      delete env.WORKBUDDY_REMOTE_DEBUGGING_PORT;
      const c = spawn(bin, [], { env, detached: true, stdio: 'ignore', windowsHide: true });
      c.unref();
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
  const c = spawn(process.execPath, [...nodeFlags(), '--watch', DAEMON], { env: daemonEnv(cfg), stdio: 'inherit' });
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

module.exports = { resolveConfig, nodeFlags, PROFILES };
if (require.main === module) main().then((c) => { process.exitCode = c; }, (e) => { console.error(e.message); process.exitCode = 1; });
