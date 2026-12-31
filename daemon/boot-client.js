'use strict';
// boot-client.js —— daemon 启动时的客户端引导（对齐原版 WorkDaddy launcher 冷启动三分支）。
// 原版该职责在 launcher（WorkDaddy.app/Contents/MacOS/launcher、win-launcher.js）：
//   已在 CDP 模式 → 不重启只注入；未运行 → 带参启动；在运行但无 CDP → quit 后带参重启。
// Lite 没有 launcher 层（autostart → watchdog → daemon），此职责由 daemon 承担：
//   1) CDP 已就绪                          → 不动客户端，交给 cdp.start() 连接注入
//   2) 未运行                              → 带调试端口拉起（macOS open -a --args，Win/Linux 环境模式）
//   3) 在运行但无 CDP                      → 自动 quit → 带参重新拉起（osascript 优雅退出优先）
//   4) 在运行且进程已带调试参数但端口未开   → 视为冷启动中，宽限复查后仍不动（cdp.start() 继续轮询）
// 为什么必须重启：调试参数只在进程启动时生效，Electron 单实例机制下对已运行实例再带参启动
// 只会把参数转发给首实例后退出（原版 win-launcher.js 同款注释）。
// 探测窗口（~0.5s）+ 宽限（~1s）快决策：带调试参数冷启动的进程由 hasCdpArg 精确识别并保持等待，
// 不会误杀；普通模式客户端无需长等 10+ 秒才重启，双击启动器可立即反馈。
// 跳过开关：WD_BOOT_CLIENT=0/off/false 时只探测不动客户端（完全手动管控场景）。
// 安全边界：进程识别只按官方安装路径精确匹配（同 client.js），绝不按镜像名批量杀。
const { execFile } = require('node:child_process');
const { sleep: coreSleep, IS_WIN } = require('./core.js');

// 纯决策（可单测）：cdpUp 优先；未运行 → 拉起；探测受限/带参 → 等待；确认无参 → 重启
function decideBootAction({ cdpUp, running, hasCdpArg, inspectFailed }) {
  if (cdpUp) return 'cdp-ready';
  if (!running) return 'launch';
  // ps 被系统策略拒绝时无法确认是否带调试参数：保守等待，绝不误杀冷启动中的客户端
  if (inspectFailed) return 'waiting';
  return hasCdpArg ? 'waiting' : 'relaunch';
}

// 宽限期内的轻量存在性复核：复用首轮状态前，确认客户端没有在这 1s 内刚被启动。
// Windows 用 tasklist（不经 CIM 全量扫描），macOS/Linux 用已有 PID 探测；无法判定时保持首轮状态。
function lightClientRunning(bin, client, platform) {
  try {
    if (platform === 'win32' && client && typeof client.winLightRunning === 'function') return !!client.winLightRunning(bin);
    if (platform === 'darwin' && client && typeof client.macAppPids === 'function') return client.macAppPids(bin).length > 0;
    if (platform === 'linux' && client && typeof client.linuxPids === 'function') return client.linuxPids(bin).length > 0;
  } catch (_) {}
  return false;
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
      const child = execFile(cmd, args, { encoding: 'utf8', timeout, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (err, stdout) => finish(!err, String(stdout || '')));
      child.on?.('error', () => finish(false, ''));
    } catch (_) { finish(false, ''); }
  });
}

function inspectClientProcess(bin, clientModule) {
  if (IS_WIN) {
    // 冷启动客户端未运行时，tasklist 轻量探测即可排除，省去一次 PowerShell CIM 全量扫描（2-6s）
    if (clientModule && clientModule.winLightRunning && !clientModule.winLightRunning(bin)) {
      return Promise.resolve({ running: false, hasCdpArg: false });
    }
    return execProbe('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -eq '${String(bin).replace(/'/g, "''")}' } | Select-Object -ExpandProperty CommandLine`], 8000)
      .then(({ ok, out }) => {
        // CIM 查询失败（超时/系统策略拒绝）≠ 客户端未运行：与 macOS/Linux 同口径标 inspectFailed，
        // 保守等待而非误判未运行后重启客户端
        if (!ok) return { running: true, hasCdpArg: false, inspectFailed: true };
        const lines = out.split('\n').filter((l) => l.trim());
        return { running: lines.length > 0, hasCdpArg: lines.some((l) => /--remote-debugging-port(?:=|\s+)\d+/.test(l)) };
      });
  }
  // macOS：受限终端下 ps -axo / pgrep -f 看不到 Electron 主进程；
  // 用 client.macAppPids（lsof txt 精确路径匹配）判断「在不在跑」，再按需读 argv。
  if (process.platform === 'darwin') {
    const pids = (clientModule && clientModule.macAppPids
      ? clientModule.macAppPids
      : require('./client.js').macAppPids)(bin);
    if (!pids.length) return Promise.resolve({ running: false, hasCdpArg: false });
    return execProbe('ps', ['-p', pids.join(','), '-o', 'args='], 3000)
      .then(({ ok, out }) => ({ running: true, hasCdpArg: ok && /--remote-debugging-port(?:=|\s+)\d+/.test(out), ...(ok ? {} : { inspectFailed: true }) }));
  }
  // Linux：与 client.linuxPids 同口径按 /proc argv0 精确取 PID，
  // 不用 ps -eo args= 的子串匹配（会误命中命令行里含该路径的 shell/编辑器）；
  // ps 被策略拒绝时标记 inspectFailed，保守等待而非误判未运行并重启客户端。
  const pids = (clientModule && clientModule.linuxPids
    ? clientModule.linuxPids
    : require('./client.js').linuxPids)(bin);
  if (!pids.length) return Promise.resolve({ running: false, hasCdpArg: false });
  return execProbe('ps', ['-p', pids.join(','), '-o', 'args='], 3000)
    .then(({ ok, out }) => ({ running: true, hasCdpArg: ok && /--remote-debugging-port(?:=|\s+)\d+/.test(out), ...(ok ? {} : { inspectFailed: true }) }));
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
    probeAttempts: 2, // 首轮探测窗口 ~0.5s（快速判定普通模式客户端）
    probeGapMs: 500,
    graceMs: 1000,    // 决策前宽限一轮（env-only 启动 / 冷启动中）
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
    // 硬防线：拒绝把工具自身 .app 的启动器当官方客户端重启（否则形成套娃，永远无法注入）
    const isOwn = client.isToolOwnApp || require('./client.js').isToolOwnApp;
    if (isOwn(bin)) {
      const msg = `拒绝引导工具自身启动器（${String(bin).slice(0, 60)}）；应指向官方 WorkBuddy 客户端`;
      o.log(msg);
      return { action: 'failed', error: msg };
    }
    // 2) 已带调试参数但端口未开 → 冷启动中：宽限复查，仍无 CDP 就交给 cdp.start() 等待
    const first = await o.inspect(bin, client);
    if (first.running && (first.hasCdpArg || first.inspectFailed)) {
      await o.sleep(o.graceMs);
      if (await up()) return { action: 'cdp-ready' };
      o.log(`客户端已带调试参数或进程探测受限、CDP 未就绪（${bin.slice(0, 60)}），继续轮询`);
      return { action: 'waiting' };
    }
    // 3) 宽限一轮：进程可能带 WORKBUDDY_REMOTE_DEBUGGING_PORT 环境变量启动（ps 看不到 env）
    await o.sleep(o.graceMs);
    if (await up()) return { action: 'cdp-ready' };
    // 4) 决策执行：复用首轮进程状态（宽限期间未做状态变更，避免 Windows 再跑一次 CIM 全量扫描）
    // 但客户端可能在宽限期内刚启动：轻量复核一次，命中则等待 CDP 而非把冷启动实例重启掉
    if (!first.running && lightClientRunning(bin, client, o.platform)) {
      o.log('宽限期内客户端已启动，交由面板通道继续轮询，不重启');
      return { action: 'waiting' };
    }
    const st = first;
    const action = decideBootAction({ cdpUp: false, running: st.running, hasCdpArg: st.hasCdpArg, inspectFailed: st.inspectFailed });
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
