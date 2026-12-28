'use strict';
// client.js —— WorkBuddy 客户端进程管理（跨平台：macOS / Windows / Linux）：精确身份退出 + 调试模式重启。
// 安全：只按官方安装路径精确匹配进程，绝不按镜像名批量杀。
const { execFile } = require('node:child_process');
const { IS_MAC, IS_WIN, log } = require('./core.js');
const pp = require('./platform-paths.js');

function appBinFor({ appBin } = {}) {
  // 路径自动发现：显式参数 → WD_APP_BIN → workbuddy-target.json → 扫描安装目录（见 appdiscover.js）
  return appBin || require('./appdiscover.js').resolveAppBin({ profile: 'workbuddy-cn' })
    || pp.appBinCandidates('workbuddy-cn')[0] || '';
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function run(cmd, args, timeout = 5000) {
  return new Promise((resolve) => execFile(cmd, args, { timeout, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => resolve({ ok: !err, out: String(stdout || '') })));
}

// Windows：按 ExecutablePath 精确匹配（不按进程名批量杀）
async function winProcesses(bin) {
  const ps = `Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -eq '${String(bin).replace(/'/g, "''")}' } | Select-Object -ExpandProperty ProcessId`;
  const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], 8000);
  if (!r.ok) return [];
  return r.out.split(/\s+/).map((s) => Number(s)).filter((n) => Number.isInteger(n) && n > 0);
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
    require('node:child_process').execFileSync('pgrep', ['-f', bin], { timeout: 5000, stdio: 'ignore' }); // 两分支同为 pgrep，去掉死三元
    return true;
  } catch (_) { return false; }
}

// 优雅退出官方客户端（macOS: osascript quit → 精确 pkill；Win: 精确 Stop-Process；Linux: 精确 pkill）
async function quitClient(appBin) {
  const bin = appBin || appBinFor();
  if (!bin) return false;
  const base = String(bin || '');
  if (IS_MAC) {
    const appName = /WorkBuddy\s*AI\.app/i.test(base) ? 'WorkBuddy AI' : /CodeBuddy/.test(base) ? 'CodeBuddy' : 'WorkBuddy';
    await run('osascript', ['-e', `quit app "${appName}"`], 8000);
    for (let i = 0; i < 20; i++) { await sleep(500); if (!running(bin)) return true; }
    await run('pkill', ['-f', bin]);
  } else if (IS_WIN) {
    const pids = await winProcesses(bin);
    for (const pid of pids) await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Stop-Process -Id ${pid} -Force -ErrorAction SilentlyContinue`]);
  } else {
    await run('pkill', ['-f', bin]);
  }
  for (let i = 0; i < 10; i++) { await sleep(500); if (!running(bin)) return true; }
  return false;
}

// 重启客户端：quit → 以 NODE_ENV=development + 调试端口拉起 → 等待 CDP 就绪。
// NODE_ENV=development 必须带上：5.14+ 只在此模式保留调试参数（见分析文档 3.1）。
// 串行化：boot 引导 / 切号链路 / 手动重启共用一个重启队列，避免并发 quit+spawn 交叉。
let restartChain = Promise.resolve();
async function restartClientOnce({ appBin, cdpPort = 9222, log: writeLog = () => {} } = {}) {
  const bin = appBinFor({ appBin });
  if (!bin || !require('node:fs').existsSync(bin)) throw new Error('未找到官方客户端可执行文件（可在系统页手工指定路径）');
  writeLog(`重启客户端（${path0(bin)}）…`);
  await quitClient(bin);
  const env = {
    ...process.env,
    NODE_ENV: 'development',
    WORKBUDDY_REMOTE_DEBUGGING_PORT: String(cdpPort),
  };
  const child = require('node:child_process').spawn(bin, [`--remote-debugging-port=${cdpPort}`], {
    env, detached: true, stdio: 'ignore',
  });
  child.unref();
  // 等 CDP 就绪（最多 30s）
  for (let i = 0; i < 60; i++) {
    await sleep(500);
    try {
      const r = await fetch(`http://127.0.0.1:${cdpPort}/json/version`, { signal: AbortSignal.timeout(1000) });
      if (r.ok) { writeLog('客户端已就绪（CDP 开放）'); return true; }
    } catch (_) {}
  }
  throw new Error('CDP 30s 未就绪');
}

function restartClient(opts) {
  const next = restartChain.then(() => restartClientOnce(opts));
  restartChain = next.then(() => {}, () => {}); // 队尾吞错，保证后续排队任务不被前序失败卡死
  return next;
}

function path0(p) { return String(p || '').slice(0, 60); }

module.exports = { restartClient, quitClient, appBinFor, running };
