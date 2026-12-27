'use strict';
// watchdog.js —— daemon 守护进程（原版 watchdog 语义）：独立运行，拉起并监护 daemon，异常退出自动拉起（指数退避）。
// 用法：node daemon/watchdog.js   （或通过 autostart 开机自启 / sbin/watchdog.sh）
// 停止：touch <DATA_DIR>/watchdog.stop 或向 watchdog 发 SIGTERM（会一并优雅结束 daemon）。
// 单例：watchdog.pid（同 DATA_DIR 只允许一个 watchdog）。daemon 自身另有 daemon.lock（核心单实例锁）。
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { DATA_DIR, log } = require('./core.js');

const PROBE_PORT = Number(process.env.WBSWITCH_PORT || 47832);
const PROBE_INTERVAL_MS = 15 * 1000;
const PROBE_TIMEOUT_MS = 5000;
const PROBE_START_GRACE_MS = 20 * 1000;
const PROBE_MAX_FAILS = 3;

const DAEMON = path.join(__dirname, 'daemon.js');
const PID_FILE = path.join(DATA_DIR, 'watchdog.pid');
const STOP_FILE = path.join(DATA_DIR, 'watchdog.stop');
const LOG_FILE = path.join(DATA_DIR, 'watchdog.log');

function wlog(msg) {
  const line = `${new Date().toISOString()} [watchdog] ${msg}`;
  try { fs.appendFileSync(LOG_FILE, line + '\n'); } catch (_) {}
  log('watchdog', msg);
}

function alive(pid) { try { process.kill(pid, 0); return true; } catch (_) { return false; } }

function acquire() {
  try {
    const old = Number(fs.readFileSync(PID_FILE, 'utf8').trim());
    if (old && old !== process.pid && alive(old)) return { ok: false, pid: old };
  } catch (_) {}
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(PID_FILE, String(process.pid) + '\n', { mode: 0o600 });
  return { ok: true };
}

let child = null;
let stopping = false;
let restarts = 0;
let lastStart = 0;
let probeFails = 0;
let probing = false;

function probeHealth() {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port: PROBE_PORT, path: '/api/ping', timeout: PROBE_TIMEOUT_MS }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
  });
}

function startDaemon() {
  const out = fs.openSync(LOG_FILE, 'a');
  lastStart = Date.now();
  probeFails = 0;
  child = spawn(process.execPath, [DAEMON], { env: process.env, stdio: ['ignore', out, out] });
  wlog(`daemon 已拉起 pid=${child.pid}`);
  child.on('exit', (code, signal) => {
    child = null;
    if (stopping) return;
    if (code === 3) { wlog('daemon 报告已有实例在运行（锁被占用），watchdog 退出'); cleanup(); process.exit(0); }
    const ranMs = Date.now() - lastStart;
    if (ranMs > 60000) restarts = 0; // 稳定运行后重置退避
    restarts++;
    const delay = Math.min(30000, 1000 * Math.pow(2, Math.min(restarts - 1, 5)));
    wlog(`daemon 退出 code=${code} signal=${signal || '-'}，${Math.round(delay / 1000)}s 后重启（第 ${restarts} 次）`);
    setTimeout(() => { if (!stopping && !fs.existsSync(STOP_FILE)) startDaemon(); }, delay);
  });
}

function cleanup() {
  try { if (Number(fs.readFileSync(PID_FILE, 'utf8').trim()) === process.pid) fs.unlinkSync(PID_FILE); } catch (_) {}
}

function shutdown(why) {
  if (stopping) return;
  stopping = true;
  wlog(`收到停止信号（${why}），结束 daemon…`);
  try { fs.writeFileSync(STOP_FILE, String(Date.now())); } catch (_) {}
  const finish = () => { cleanup(); try { fs.unlinkSync(STOP_FILE); } catch (_) {} process.exit(0); };
  if (!child) return finish();
  try { child.kill('SIGTERM'); } catch (_) {}
  const t = setTimeout(() => { try { child && child.kill('SIGKILL'); } catch (_) {} finish(); }, 5000);
  child.once('exit', () => { clearTimeout(t); finish(); });
}

const lock = acquire();
if (!lock.ok) { console.error(`watchdog 已在运行（pid=${lock.pid}）`); process.exit(0); }
if (fs.existsSync(STOP_FILE)) { try { fs.unlinkSync(STOP_FILE); } catch (_) {} }
wlog(`watchdog 启动 pid=${process.pid} data=${DATA_DIR}`);
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('exit', cleanup);
// 心跳探活：进程在但 HTTP 无响应（卡死/死锁）→ 连续失败达到阈值后强杀重启
setInterval(async () => {
  if (stopping || !child || probing) return;
  if (Date.now() - lastStart < PROBE_START_GRACE_MS) return;
  probing = true;
  try {
    const ok = await probeHealth();
    if (stopping || !child) return;
    if (ok) { if (probeFails) wlog(`健康探针恢复（此前失败 ${probeFails} 次）`); probeFails = 0; return; }
    probeFails++;
    wlog(`健康探针失败 ${probeFails}/${PROBE_MAX_FAILS}（端口 ${PROBE_PORT} 无响应）`);
    if (probeFails >= PROBE_MAX_FAILS) {
      probeFails = 0;
      wlog('daemon 疑似卡死，强制结束并重启');
      try { child.kill('SIGKILL'); } catch (_) {}
    }
  } finally { probing = false; }
}, PROBE_INTERVAL_MS).unref?.();

startDaemon();
// 停止文件监听（外部优雅停止：touch watchdog.stop）
setInterval(() => { if (fs.existsSync(STOP_FILE)) shutdown('stop-file'); }, 1000).unref?.();
