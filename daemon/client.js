'use strict';
// client.js —— WorkBuddy 客户端进程管理（跨平台：macOS / Windows / Linux）：精确身份退出 + 调试模式重启。
// 安全：只按官方安装路径精确匹配进程，绝不按镜像名批量杀。
const { execFile } = require('node:child_process');
const path = require('node:path');
const { IS_MAC, IS_WIN, log } = require('./core.js');
const pp = require('./platform-paths.js');

// 工具自身 .app（WorkBuddy Tools.app/Contents/MacOS/launch）不是官方客户端。
// 即使 appdiscover 被绕过，也绝不允许把它当客户端重启，否则会形成「重启工具启动器」套娃。
function isToolOwnApp(bin) {
  const b = String(bin || '');
  if (!b) return false;
  if (/WorkBuddy Tools\.app/i.test(b) || /(^|\/)launch$/i.test(b)) return true;
  try {
    const app = b.split('/Contents/MacOS/')[0];
    if (app && /com\.hano\.workbuddytools/.test(require('node:fs').readFileSync(path.join(app, 'Contents', 'Info.plist'), 'utf8'))) return true;
  } catch (_) {}
  return false;
}

function appBinFor({ appBin } = {}) {
  // 路径自动发现：显式参数 → WD_APP_BIN → workbuddy-target.json → 扫描安装目录（见 appdiscover.js）
  return appBin || require('./appdiscover.js').resolveAppBin({ profile: 'workbuddy-cn' })
    || pp.appBinCandidates('workbuddy-cn')[0] || '';
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function run(cmd, args, timeout = 5000, extraEnv = null) {
  return new Promise((resolve) => execFile(cmd, args, {
    timeout, maxBuffer: 4 * 1024 * 1024, ...(extraEnv ? { env: { ...process.env, ...extraEnv } } : {}),
  }, (err, stdout) => resolve({ ok: !err, out: String(stdout || '') })));
}

// Windows：按 ExecutablePath 精确匹配（不按进程名批量杀）
async function winProcesses(bin) {
  const ps = `Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -eq '${String(bin).replace(/'/g, "''")}' } | Select-Object -ExpandProperty ProcessId`;
  const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], 8000);
  if (!r.ok) return [];
  return r.out.split(/\s+/).map((s) => Number(s)).filter((n) => Number.isInteger(n) && n > 0);
}

// macOS：按可执行文件绝对路径精确取 PID。
// 沙箱/受限终端下 ps -axo 与 pgrep -f 可能看不到 Electron 主进程（operation not permitted），
// 但 lsof -nP -a -d txt 可读到主进程的可执行文件映射；按完整路径精确匹配，不误伤其他 Electron 应用。
// 不限制进程首列名（企业版二进制名可能不叫 Electron）。
function parseLsofPids(out, bin) {
  const pids = new Set();
  for (const line of String(out || '').split('\n')) {
    const s = line.trim();
    if (!s.endsWith(' ' + bin)) continue;
    const pid = Number(s.split(/\s+/)[1]);
    if (Number.isInteger(pid) && pid > 0) pids.add(pid);
  }
  return [...pids];
}

function macAppPids(bin) {
  if (!bin) return [];
  try {
    // 必须带 -c Electron 过滤并设置 maxBuffer：全量 lsof txt 在本机达 1.6MB，
    // 超 Node 默认 1MB 缓冲会抛 ENOBUFS → 误判客户端未运行 → 不退出旧实例 →
    // open -a 被 Electron 单实例锁吞掉 --remote-debugging-port，CDP 永远不开。
    const out = require('node:child_process').execFileSync('lsof', ['-nP', '-c', 'Electron', '-a', '-d', 'txt'],
      { timeout: 8000, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return parseLsofPids(out, bin);
  } catch (_) { return []; }
}

function running(bin) {
  if (!bin) return false;
  try {
    if (IS_WIN) {
      // 必须检查输出：powershell 无匹配进程时同样以 0 退出，仅凭退出码会误判为「在运行」
      const out = require('node:child_process').execFileSync('powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command',
          `Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -eq '${String(bin).replace(/'/g, "''")}' } | Select-Object -ExpandProperty ProcessId`],
        { timeout: 8000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      return /\d/.test(String(out || ''));
    }
    if (IS_MAC) return macAppPids(bin).length > 0;
    require('node:child_process').execFileSync('pgrep', ['-f', bin], { timeout: 5000, stdio: 'ignore' });
    return true;
  } catch (_) { return false; }
}

// 优雅退出官方客户端（macOS: osascript quit → 精确 kill PID；Win: 精确 Stop-Process；Linux: 精确 pkill）
async function quitClient(appBin) {
  const bin = appBin || appBinFor();
  if (!bin) return false;
  const base = String(bin || '');
  if (IS_MAC) {
    const appName = /WorkBuddy\s*AI\.app/i.test(base) ? 'WorkBuddy AI' : /CodeBuddy/.test(base) ? 'CodeBuddy' : 'WorkBuddy';
    await run('osascript', ['-e', `quit app "${appName}"`], 8000);
    for (let i = 0; i < 20; i++) { await sleep(500); if (!running(bin)) return true; }
    // 对齐原版：按官方二进制绝对路径精确 pkill -f（lsof 在受限环境可能看不到主进程），
    // 只匹配官方安装路径，绝不按镜像名批量杀。
    await run('pkill', ['-f', base]);
    for (let i = 0; i < 10; i++) { await sleep(500); if (!running(bin)) return true; }
    await run('pkill', ['-9', '-f', base]);
    for (let i = 0; i < 10; i++) { await sleep(500); if (!running(bin)) return true; }
  } else if (IS_WIN) {
    const pids = await winProcesses(bin);
    for (const pid of pids) await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Stop-Process -Id ${pid} -Force -ErrorAction SilentlyContinue`]);
  } else {
    await run('pkill', ['-f', bin]);
  }
  for (let i = 0; i < 10; i++) { await sleep(500); if (!running(bin)) return true; }
  return false;
}

// 重启客户端：quit → 带调试端口拉起 → 等待 CDP 就绪。
// macOS 走 open -a --args（不注入 NODE_ENV）；Win/Linux 保留环境模式（见下方分支注释）。
// 串行化：boot 引导 / 切号链路 / 手动重启共用一个重启队列，避免并发 quit+spawn 交叉。
let restartChain = Promise.resolve();
async function restartClientOnce({ appBin, cdpPort = 9222, log: writeLog = () => {} } = {}) {
  const bin = appBinFor({ appBin });
  if (!bin || !require('node:fs').existsSync(bin)) throw new Error('未找到官方客户端可执行文件（可在系统页手工指定路径）');
  if (isToolOwnApp(bin)) throw new Error(`拒绝重启工具自身启动器（${path0(bin)}）；应指向官方 WorkBuddy 客户端`);
  writeLog(`重启客户端（${path0(bin)}）…`);
  if (!await quitClient(bin)) throw new Error('旧客户端退出失败，放弃带参重启（避免参数被单实例锁吞掉）');
  if (IS_MAC) {
    // 对齐原版 WorkDaddy launcher（build-mac-dmg.sh）：LaunchServices 持有目标 app 身份，
    // 仅传 --remote-debugging-port，不注入 NODE_ENV / WORKBUDDY_REMOTE_DEBUGGING_PORT。
    // 5.14.2 实测直启二进制 + 这两项环境变量会被剥离调试参数（CDP 60s 未就绪）；
    // 单实例吞参数的风险由前置 quitClient 兜住：确认旧进程退出后才 open -a。
    const appBundle = path.resolve(bin, '..', '..', '..');
    const opened = await run('/usr/bin/open', ['-a', appBundle, '--args', `--remote-debugging-port=${cdpPort}`], 8000);
    if (!opened.ok) throw new Error(`open -a 启动客户端失败（${appBundle}）`);
    await run('osascript', ['-e', `tell application "${path.basename(appBundle, '.app')}" to activate`], 5000);
  } else {
    // Windows / Linux 沿用环境模式（原版 win-launcher.js environmentMode）
    const env = {
      ...process.env,
      NODE_ENV: 'development',
      WORKBUDDY_REMOTE_DEBUGGING_PORT: String(cdpPort),
    };
    const child = require('node:child_process').spawn(bin, [`--remote-debugging-port=${cdpPort}`], {
      env, detached: true, stdio: 'ignore',
    });
    child.unref();
  }
  // 等 CDP 就绪（最多 60s，对齐原版 launcher 等待窗口）
  for (let i = 0; i < 120; i++) {
    await sleep(500);
    try {
      const r = await fetch(`http://127.0.0.1:${cdpPort}/json/version`, { signal: AbortSignal.timeout(1000) });
      if (r.ok) { writeLog('客户端已就绪（CDP 开放）'); return true; }
    } catch (_) {}
  }
  throw new Error('CDP 60s 未就绪');
}

function restartClient(opts) {
  const next = restartChain.then(() => restartClientOnce(opts));
  restartChain = next.then(() => {}, () => {}); // 队尾吞错，保证后续排队任务不被前序失败卡死
  return next;
}

// 低频缓存进程探测（每 15s 一次），避免运行期状态轮询每 3s 阻塞事件循环
let runCache = { at: 0, val: false };
function runningCached({ ttlMs = 15000 } = {}) {
  const now = Date.now();
  if (now - runCache.at < ttlMs) return runCache.val;
  const val = running(appBinFor());
  runCache = { at: now, val };
  return val;
}

function path0(p) { return String(p || '').slice(0, 60); }

module.exports = { restartClient, quitClient, appBinFor, running, runningCached, isToolOwnApp, macAppPids, parseLsofPids };
