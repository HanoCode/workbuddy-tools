'use strict';
// watchdog.js —— daemon 守护进程（原版 watchdog 语义）：独立运行，拉起并监护 daemon，异常退出自动拉起（指数退避）。
// 用法：node daemon/watchdog.js   （或通过 autostart 开机自启 / sbin/watchdog.sh）
// 停止：touch <DATA_DIR>/watchdog.stop 或向 watchdog 发 SIGTERM（会一并优雅结束 daemon）。
// 单例：watchdog.pid（同 DATA_DIR 只允许一个 watchdog）。daemon 自身另有 daemon.lock（核心单实例锁）。
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { DATA_DIR, log, nodeFlags } = require('./core.js');

const PROBE_PORT = Number(process.env.WBSWITCH_PORT || 47832);
const PROBE_INTERVAL_MS = 15 * 1000;
const PROBE_TIMEOUT_MS = 5000;
const PROBE_START_GRACE_MS = 20 * 1000;
const PROBE_MAX_FAILS = 3;
// 切号事务宽限：ping 曾回报 switchRunning 后的这段时间内，强杀阈值放宽（大账号全量同步+客户端重启
// 可能让 daemon 数十秒不应答——13:03 曾被 3 败误杀，切换任务中断）。宽限期内连败 SWITCH_GRACE_FAILS 才强杀。
const SWITCH_GRACE_WINDOW_MS = 15 * 60 * 1000;
const SWITCH_GRACE_FAILS = 40;

const DAEMON = path.join(__dirname, 'daemon.js');
const PID_FILE = path.join(DATA_DIR, 'watchdog.pid');
const STOP_FILE = path.join(DATA_DIR, 'watchdog.stop');
const LOG_FILE = path.join(DATA_DIR, 'watchdog.log');
const DAEMON_LOCK = path.join(DATA_DIR, 'daemon.lock');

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
  try {
    // O_EXCL 创建：并发启动只有一方真正持有（读-判-写存在 TOCTOU，两个 watchdog 可能都"赢"）
    const fd = fs.openSync(PID_FILE, 'wx');
    fs.writeSync(fd, String(process.pid) + '\n');
    fs.closeSync(fd);
    try { fs.chmodSync(PID_FILE, 0o600); } catch (_) {}
    return { ok: true };
  } catch (e) {
    if (e.code === 'EEXIST') {
      const old = Number(fs.readFileSync(PID_FILE, 'utf8').trim());
      if (old && old !== process.pid && alive(old)) return { ok: false, pid: old };
      fs.writeFileSync(PID_FILE, String(process.pid) + '\n', { mode: 0o600 }); // 陈旧文件覆盖
      return { ok: true };
    }
    throw e;
  }
}

let child = null;
let stopping = false;
let restarts = 0;
let lastStart = 0;
let probeFails = 0;
let probing = false;
let lastSwitchSeenAt = 0; // 最近一次 ping 回报 switchRunning=true 的时刻（切号宽限窗口依据）

function probeHealth() {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port: PROBE_PORT, path: '/api/ping', timeout: PROBE_TIMEOUT_MS }, (res) => {
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => {
        if (res.statusCode !== 200) return resolve({ ok: false, switchRunning: false });
        let sw = false;
        try { sw = JSON.parse(body).switchRunning === true; } catch (_) {}
        resolve({ ok: true, switchRunning: sw });
      });
    });
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, switchRunning: false }); });
    req.on('error', () => resolve({ ok: false, switchRunning: false }));
  });
}

function daemonLockPid() { try { return Number(fs.readFileSync(DAEMON_LOCK, 'utf8').trim()); } catch (_) { return 0; } }

function startDaemon() {
  // 领养：daemon 仍在运行（实例锁在）时只监护不重复拉起——防「spawn→锁冲突 exit(3)→watchdog 退出」循环
  // （launchd KeepAlive 会在 watchdog 被 kill -9 后重启 watchdog，此时 daemon 可能还活着）
  const lockPid = daemonLockPid();
  if (lockPid && lockPid !== process.pid && alive(lockPid)) {
    child = {
      pid: lockPid, adopted: true,
      kill(s) { try { process.kill(lockPid, s || 'SIGTERM'); } catch (_) {} },
      once() {}, on() {},
    };
    lastStart = Date.now();
    probeFails = 0;
    wlog(`领养运行中的 daemon pid=${lockPid}（监护模式）`);
    return;
  }
  const out = fs.openSync(LOG_FILE, 'a');
  lastStart = Date.now();
  probeFails = 0;
  // Windows/Linux 客户端以 dev 模式拉起（NODE_ENV=development 保住 CDP 端口），
  // daemon 必须同域读写 ~/.workbuddy/auth/workbuddy-desktop-dev.info；
  // 自启（schtasks/systemd → watchdog）不继承 shell 环境，否则重启后两端凭据域错开导致「未登录」。
  // macOS 客户端经 LaunchServices 以普通模式启动，daemon 保持普通域。
  const devEnv = process.platform === 'win32' || process.platform === 'linux';
  const env = devEnv ? { ...process.env, NODE_ENV: 'development' } : process.env;
  // Node 22.5~22.12 需 --experimental-sqlite 才能加载 node:sqlite，缺 flag 会启动即崩并无限重启
  child = spawn(process.execPath, [...nodeFlags(), DAEMON], { env, stdio: ['ignore', out, out], windowsHide: true });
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
  const finish = () => {
    cleanup();
    // Windows 下 child.kill('SIGTERM') 是 TerminateProcess，daemon 的退出钩子不会执行；
    // 仅清理 PID 已不存在的陈旧 daemon.lock，避免下次启动被误判已有实例。
    try { const p = daemonLockPid(); if (p && !alive(p)) fs.unlinkSync(DAEMON_LOCK); } catch (_) {}
    try { fs.unlinkSync(STOP_FILE); } catch (_) {}
    process.exit(0);
  };
  if (!child) return finish();
  try { child.kill('SIGTERM'); } catch (_) {}
  const t = setTimeout(() => { try { child && child.kill('SIGKILL'); } catch (_) {} finish(); }, 5000);
  if (child.adopted) {
    // 领养的伪 child 没有 exit 事件：轮询存活，daemon 退出即提前收尾（不再固定等满 5s 后 SIGKILL）
    const poll = setInterval(() => {
      if (!alive(child.pid)) { clearInterval(poll); clearTimeout(t); finish(); }
    }, 250);
    setTimeout(() => { clearInterval(poll); }, 5200).unref?.();
  } else {
    child.once('exit', () => { clearTimeout(t); finish(); });
  }
}

const lock = acquire();
if (!lock.ok) { console.error(`watchdog 已在运行（pid=${lock.pid}）`); process.exit(0); }
if (fs.existsSync(STOP_FILE)) { try { fs.unlinkSync(STOP_FILE); } catch (_) {} }
wlog(`watchdog 启动 pid=${process.pid} data=${DATA_DIR}`);
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('exit', cleanup);
// 心跳探活：进程在但 HTTP 无响应（卡死/死锁）→ 连续失败达到阈值后强杀重启
function relaunchSoon(delayMs) {
  setTimeout(() => { if (!stopping && !child && !fs.existsSync(STOP_FILE)) startDaemon(); }, delayMs);
}
// 注意：定时器不可 unref——领养模式（监护外部 daemon）没有子进程句柄撑住事件循环，
// unref 会让 watchdog 启动后立即静默退出（exit 0），launchd 见 0 退出码也不重启。
setInterval(async () => {
  if (stopping || !child || probing) return;
  if (Date.now() - lastStart < PROBE_START_GRACE_MS) return;
  probing = true;
  try {
    // 领养的子进程没有 exit 事件：自行探测存活，死亡则立即拉起新实例
    if (child.adopted && !alive(child.pid)) {
      wlog(`领养的 daemon 已退出（pid=${child.pid}）`);
      child = null; probeFails = 0;
      if (!fs.existsSync(STOP_FILE)) relaunchSoon(500);
      return;
    }
    const ok = await probeHealth();
    if (stopping || !child) return;
    if (ok.ok) {
      if (ok.switchRunning) {
        lastSwitchSeenAt = Date.now();
        probeFails = 0; // 切号事务进行中：不积累失败，防止大同步/重启窗口期被误杀
        return;
      }
      if (probeFails) wlog(`健康探针恢复（此前失败 ${probeFails} 次）`);
      probeFails = 0;
      return;
    }
    probeFails++;
    // 切号宽限窗口内放宽强杀阈值（40 次 ≈ 10 分钟），窗口外维持 3 次快速强杀
    const inSwitchGrace = Date.now() - lastSwitchSeenAt < SWITCH_GRACE_WINDOW_MS;
    const maxFails = inSwitchGrace ? SWITCH_GRACE_FAILS : PROBE_MAX_FAILS;
    wlog(`健康探针失败 ${probeFails}/${maxFails}（端口 ${PROBE_PORT} 无响应）${inSwitchGrace ? '［切号宽限中］' : ''}`);
    if (probeFails >= maxFails) {
      probeFails = 0;
      wlog('daemon 疑似卡死，强制结束并重启');
      const wasAdopted = child.adopted;
      try { child.kill('SIGKILL'); } catch (_) {}
      if (wasAdopted) { child = null; relaunchSoon(1000); } // 领养无 exit 事件，自行排程重启
    }
  } finally { probing = false; }
}, PROBE_INTERVAL_MS);

startDaemon();
// 停止文件监听（外部优雅停止：touch watchdog.stop）
setInterval(() => { if (fs.existsSync(STOP_FILE)) shutdown('stop-file'); }, 1000);
