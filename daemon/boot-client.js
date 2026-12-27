'use strict';
// boot-client.js —— daemon 启动时的客户端引导（对齐原版 WorkDaddy launcher 冷启动三分支）。
// 原版该职责在 launcher（WorkDaddy.app/Contents/MacOS/launcher、win-launcher.js）：
//   已在 CDP 模式 → 不重启只注入；未运行 → 带参启动；在运行但无 CDP → quit 后带参重启。
// Lite 没有 launcher 层（autostart → watchdog → daemon），此职责由 daemon 承担：
//   1) CDP 已就绪                          → 不动客户端，交给 cdp.start() 连接注入
//   2) 未运行                              → 以 NODE_ENV=development + 调试端口直接拉起
//   3) 在运行但无 CDP                      → 自动 quit → 带参重新拉起（osascript 优雅退出优先）
//   4) 在运行且进程已带调试参数但端口未开   → 视为冷启动中，宽限复查后仍不动（cdp.start() 继续轮询）
// 为什么必须重启：调试参数只在进程启动时生效，Electron 单实例机制下对已运行实例再带参启动
// 只会把参数转发给首实例后退出（原版 win-launcher.js 同款注释）。
// 探测窗口（~12s）+ 宽限（~5s）再决策：daemon 自启可能早于客户端冷启动（约 12-15s），
// 避免把「即将自行开出 CDP」的客户端误杀。
// 跳过开关：WD_BOOT_CLIENT=0/off/false 时只探测不动客户端（完全手动管控场景）。
// 安全边界：进程识别只按官方安装路径精确匹配（同 client.js），绝不按镜像名批量杀。
const { execFile } = require('node:child_process');
const { sleep: coreSleep, IS_WIN } = require('./core.js');

// 纯决策（可单测）：cdpUp 优先；未运行 → 拉起；在运行带参 → 等待；在运行无参 → 重启
function decideBootAction({ cdpUp, running, hasCdpArg }) {
  if (cdpUp) return 'cdp-ready';
  if (!running) return 'launch';
  return hasCdpArg ? 'waiting' : 'relaunch';
}

// 探测调试端口是否就绪（/json/version 可达即视为 CDP 模式）
async function probeCdpPort(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1500) });
    return r.ok;
  } catch (_) { return false; }
}

// 按官方安装路径精确识别进程：是否在运行 + 是否带 --remote-debugging-port 参数。
// ps 输出做绝对路径子串匹配（路径含 .app/Contents/MacOS/Electron，不会误伤其他 Electron 应用）；
// ps 看不到环境变量，env-only 启动（WORKBUDDY_REMOTE_DEBUGGING_PORT）的进程靠宽限探测兜底。
// 进程探测命令封装：覆盖同步抛错与异步 error 事件（系统策略拒绝 spawn 时降级为未运行）
function execProbe(cmd, args, timeout) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok, out) => { if (!done) { done = true; resolve({ ok, out }); } };
    try {
      const child = execFile(cmd, args, { encoding: 'utf8', timeout, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => finish(!err, String(stdout || '')));
      child.on?.('error', () => finish(false, ''));
    } catch (_) { finish(false, ''); }
  });
}

function inspectClientProcess(bin) {
  if (IS_WIN) {
    return execProbe('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -eq '${String(bin).replace(/'/g, "''")}' } | Select-Object -ExpandProperty CommandLine`], 8000)
      .then(({ ok, out }) => {
        if (!ok) return { running: false, hasCdpArg: false };
        const lines = out.split('\n').filter((l) => l.trim());
        return { running: lines.length > 0, hasCdpArg: lines.some((l) => /--remote-debugging-port(?:=|\s+)\d+/.test(l)) };
      });
  }
  return execProbe('ps', [process.platform === 'darwin' ? '-axo' : '-eo', process.platform === 'darwin' ? 'command=' : 'args='], 5000)
    .then(({ ok, out }) => {
      if (!ok) return { running: false, hasCdpArg: false };
      const lines = out.split('\n').filter((l) => l.includes(bin));
      return { running: lines.length > 0, hasCdpArg: lines.some((l) => /--remote-debugging-port(?:=|\s+)\d+/.test(l)) };
    });
}

function isOff(v) {
  const s = String(v == null ? '' : v).trim().toLowerCase();
  return s === '0' || s === 'off' || s === 'false';
}

// 引导编排：依赖全部可注入（单测不碰网络/进程/真实客户端）。
// 返回 { action, error? }，action ∈ cdp-ready | launched | relaunched | waiting | skipped | unsupported | failed
async function bootEnsureClient(opts = {}) {
  const o = {
    cdpPort: 9222,
    appBin: null,
    bin: null, // 显式指定二进制路径（默认经 client.appBinFor 自动发现）
    platform: process.platform,
    enabled: process.env.WD_BOOT_CLIENT, // 显式传参优先于环境变量
    probeAttempts: 6, // 首轮探测窗口 ~12s
    probeGapMs: 2000,
    graceMs: 5000,    // 决策前宽限一轮（env-only 启动 / 冷启动中）
    probe: probeCdpPort,
    inspect: inspectClientProcess,
    client: null,     // 生产路径按需 require('./client.js')；测试注入桩
    sleep: coreSleep,
    log: () => {},
    ...opts,
  };
  if (isOff(o.enabled)) return { action: 'skipped' };
  if (!['darwin', 'win32', 'linux'].includes(o.platform)) return { action: 'unsupported' };
  const up = async () => { try { return await o.probe(o.cdpPort); } catch (_) { return false; } };
  try {
    // 1) 首轮探测窗口：daemon 可能先于客户端就绪
    for (let i = 0; i < o.probeAttempts; i++) {
      if (await up()) return { action: 'cdp-ready' };
      if (i < o.probeAttempts - 1) await o.sleep(o.probeGapMs);
    }
    const client = o.client || require('./client.js');
    const doRestart = o.restart || ((p = {}) => client.restartClient({ appBin: o.appBin, cdpPort: o.cdpPort, log: o.log, ...p }));
    const bin = o.bin || client.appBinFor({ appBin: o.appBin });
    // 2) 已带调试参数但端口未开 → 冷启动中：宽限复查，仍无 CDP 就交给 cdp.start() 等待
    const first = await o.inspect(bin);
    if (first.running && first.hasCdpArg) {
      await o.sleep(o.graceMs);
      if (await up()) return { action: 'cdp-ready' };
      o.log(`客户端已带调试参数但 CDP 未就绪（${bin.slice(0, 60)}），继续轮询`);
      return { action: 'waiting' };
    }
    // 3) 宽限一轮：进程可能带 WORKBUDDY_REMOTE_DEBUGGING_PORT 环境变量启动（ps 看不到 env）
    await o.sleep(o.graceMs);
    if (await up()) return { action: 'cdp-ready' };
    // 4) 决策执行（决策前取最新进程状态）
    const st = await o.inspect(bin);
    const action = decideBootAction({ cdpUp: false, running: st.running, hasCdpArg: st.hasCdpArg });
    if (action === 'waiting') {
      o.log('客户端进程带调试参数但 CDP 未就绪，交由面板通道继续轮询');
      return { action: 'waiting' };
    }
    o.log(action === 'launch' ? '客户端未运行，以调试模式拉起' : '客户端在运行但未开 CDP，自动重启为调试模式');
    await doRestart();
    return { action: action === 'launch' ? 'launched' : 'relaunched' };
  } catch (e) {
    return { action: 'failed', error: String((e && e.message) || e) };
  }
}

module.exports = { decideBootAction, probeCdpPort, inspectClientProcess, bootEnsureClient };
