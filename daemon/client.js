'use strict';
// client.js —— WorkBuddy 客户端进程管理（跨平台：macOS / Windows / Linux）：精确身份退出 + 调试模式重启。
// 安全：只按官方安装路径精确匹配进程，绝不按镜像名批量杀。
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { IS_MAC, IS_WIN, DATA_DIR, log } = require('./core.js');
const pp = require('./platform-paths.js');

// 工具自身 .app（WorkBuddy Tools.app/Contents/MacOS/launch）不是官方客户端。
// 即使 appdiscover 被绕过，也绝不允许把它当客户端重启，否则会形成「重启工具启动器」套娃。
function isToolOwnApp(bin) {
  const b = String(bin || '');
  if (!b) return false;
  if (/WorkBuddy Tools\.app/i.test(b) || /(^|\/)launch$/i.test(b)) return true;
  try {
    const app = b.split('/Contents/MacOS/')[0];
    if (app && /com\.hano\.workbuddytools/.test(fs.readFileSync(path.join(app, 'Contents', 'Info.plist'), 'utf8'))) return true;
  } catch (_) {}
  return false;
}

function clientProfile() {
  const p = String(process.env.WD_CLIENT_PROFILE || process.env.WD_PROFILE || '').trim().toLowerCase();
  return p === 'ai' || p === 'workbuddy-ai' ? 'workbuddy-ai' : 'workbuddy-cn';
}

function appBinFor({ appBin } = {}) {
  // 路径自动发现：显式参数 → WD_APP_BIN → workbuddy-target.json → 扫描安装目录（见 appdiscover.js）
  const profile = clientProfile();
  return appBin || require('./appdiscover.js').resolveAppBin({ profile })
    || pp.appBinCandidates(profile)[0] || '';
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
// pkill -f 用 POSIX ERE 匹配命令行；绝对路径中的 '.'、'+' 等必须转义，否则会误伤相似路径的进程
function escapePkillPattern(s) { return String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
function run(cmd, args, timeout = 5000, extraEnv = null) {
  return new Promise((resolve) => execFile(cmd, args, {
    timeout, maxBuffer: 4 * 1024 * 1024, windowsHide: true, ...(extraEnv ? { env: { ...process.env, ...extraEnv } } : {}),
  }, (err, stdout) => resolve({ ok: !err, out: String(stdout || '') })));
}

// Windows：按 ExecutablePath 精确匹配（不按进程名批量杀）
async function winProcesses(bin) {
  const ps = `Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -eq '${String(bin).replace(/'/g, "''")}' } | Select-Object -ExpandProperty ProcessId`;
  const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], 8000);
  if (!r.ok) return [];
  return r.out.split(/\s+/).map((s) => Number(s)).filter((n) => Number.isInteger(n) && n > 0);
}

// Windows 轻量存在性探测：tasklist 原生 NT API，不经 WMI/PowerShell。
// 原版实测每 5s 冷启 PowerShell 全量 CIM 会让 WmiPrvSE 持续高 CPU、单轮 2.4-6.7s；
// 精确路径校验仍由 winProcesses() 负责（退出/重启等安全路径）。
function winLightRunning(bin) {
  // 平台注入测试在 POSIX 宿主上 path.basename 不认反斜杠，统一按两种分隔符切分
  const name = String(bin || '').split(/[\\/]/).pop() || '';
  if (!name) return false;
  try {
    const out = require('node:child_process').execFileSync('tasklist',
      ['/FI', `IMAGENAME eq ${name}`, '/NH', '/FO', 'CSV'],
      { encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const text = String(out || '');
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`"${escaped}"\\s*,\\s*"\\d+"`, 'i').test(text)) return true;
    // 仅明确无匹配时才判未运行；输出格式异常时保守返回 true，交由 CIM 精确判定
    if (/INFO:|信息:|No tasks|没有运行/i.test(text) || !text.trim()) return false;
    return true;
  } catch (_) { return true; }
}

// Linux：按 /proc/<pid>/cmdline 的 argv0 精确匹配（realpath 比对），
// 不用 pgrep -f / pkill -f 的子串匹配，避免误杀命令行里恰含路径的 shell/编辑器。
function linuxPids(bin, procRoot = '/proc') {
  const target = String(bin || '').trim();
  if (!target) return [];
  let canonical = target;
  try { canonical = fs.realpathSync(target); } catch (_) {}
  let entries;
  try { entries = fs.readdirSync(procRoot); } catch (_) { return []; }
  const pids = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    let raw = '';
    try { raw = fs.readFileSync(path.join(procRoot, entry, 'cmdline'), 'utf8'); } catch (_) { continue; }
    const argv0 = raw.split('\0')[0];
    if (!argv0) continue;
    if (argv0 === target) { pids.push(Number(entry)); continue; }
    try { if (fs.realpathSync(argv0) === canonical) pids.push(Number(entry)); } catch (_) {}
  }
  return pids;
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
        { timeout: 8000, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
      return /\d/.test(String(out || ''));
    }
    if (IS_MAC) return macAppPids(bin).length > 0;
    return linuxPids(bin).length > 0;
  } catch (_) { return false; }
}

// 优雅退出官方客户端（macOS: osascript quit → 精确 kill PID；Win: 优雅关窗 → 复验后强杀；Linux: 精确 PID SIGTERM→SIGKILL）
async function quitClient(appBin) {
  const bin = appBin || appBinFor();
  if (!bin) return false;
  const base = String(bin || '');
  if (IS_MAC) {
    const appName = /WorkBuddy\s*AI\.app/i.test(base) ? 'WorkBuddy AI' : /CodeBuddy/.test(base) ? 'CodeBuddy' : 'WorkBuddy';
    await run('osascript', ['-e', `quit app "${appName}"`], 8000);
    for (let i = 0; i < 20; i++) { await sleep(500); if (!running(bin)) return true; }
    // 对齐原版：按官方二进制绝对路径精确 pkill -f（lsof 在受限环境可能看不到主进程），
    // 只匹配官方安装路径，绝不按镜像名批量杀；路径含 '.'/'+' 等正则元字符必须转义，防误杀。
    const pattern = escapePkillPattern(base);
    await run('pkill', ['-f', pattern]);
    for (let i = 0; i < 10; i++) { await sleep(500); if (!running(bin)) return true; }
    await run('pkill', ['-9', '-f', pattern]);
    for (let i = 0; i < 10; i++) { await sleep(500); if (!running(bin)) return true; }
  } else if (IS_WIN) {
    // 冷启动（客户端未运行）时跳过 PowerShell CIM 全量查询，直接返回
    if (!winLightRunning(bin)) return true;
    const pids = await winProcesses(bin);
    for (const pid of pids) {
      // 先优雅请求关闭主窗口（让 Electron 落盘会话/登录态），超时才强杀；
      // 直接 Stop-Process -Force 会截断登录凭据写入，导致重启后客户端「未登录」。
      await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($p) { $null = $p.CloseMainWindow() }`]);
    }
    for (let i = 0; i < 10; i++) { await sleep(500); if (!(await winProcesses(bin)).length) return true; }
    // 强杀前复验 PID 仍属于目标可执行文件，防 PID 复用误杀无关进程
    const survivors = await winProcesses(bin);
    for (const pid of pids) {
      if (!survivors.includes(pid)) continue;
      await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Stop-Process -Id ${pid} -Force -ErrorAction SilentlyContinue`]);
    }
    for (let i = 0; i < 10; i++) { await sleep(500); if (!(await winProcesses(bin)).length) return true; }
  } else {
    for (const pid of linuxPids(bin)) { try { process.kill(pid, 'SIGTERM'); } catch (_) {} }
    for (let i = 0; i < 8; i++) { await sleep(500); if (!running(bin)) return true; }
    for (const pid of linuxPids(bin)) { try { process.kill(pid, 'SIGKILL'); } catch (_) {} }
  }
  for (let i = 0; i < 10; i++) { await sleep(500); if (!running(bin)) return true; }
  return false;
}

// Windows 启动环境隔离（对齐原版 workbuddy-launch-env.js #424）：
// 官方更新器启动时会从 TEMP 恢复缓存的 Setup.exe 并检查更新源；共享 TEMP 或继承
// 另一端的 WORKBUDDY_CONFIG_DIR 会导致跨端安装器/数据目录串台、登录态错乱。
const WIN_UPDATE_ORIGINS = { 'workbuddy-cn': 'https://www.workbuddy.cn', 'workbuddy-ai': 'https://www.workbuddy.ai' };
function winLaunchEnv(cdpPort) {
  const profile = clientProfile();
  const dataRoot = pp.wbRoot();
  const tempDir = path.join(DATA_DIR, 'client-tmp', profile);
  fs.mkdirSync(tempDir, { recursive: true, mode: 0o700 });
  const env = { ...process.env };
  const overrides = {
    NODE_ENV: 'development',
    WORKBUDDY_REMOTE_DEBUGGING_PORT: String(cdpPort),
    WORKBUDDY_UPDATE_URL: WIN_UPDATE_ORIGINS[profile] || WIN_UPDATE_ORIGINS['workbuddy-cn'],
    WORKBUDDY_CONFIG_DIR: dataRoot,
    CODEBUDDY_CONFIG_DIR: dataRoot,
    WORKBUDDY_DATA_FOLDER_NAME: path.basename(dataRoot),
    TEMP: tempDir,
    TMP: tempDir,
  };
  // Windows 环境变量大小写不敏感：先清掉别名，再写规范名（否则 Node 只会透传第一个大小写变体）
  for (const k of Object.keys(env)) {
    if (Object.hasOwn(overrides, k.toUpperCase())) delete env[k];
  }
  return Object.assign(env, overrides);
}

// 重启客户端：quit → 带调试端口拉起 → 等待 CDP 就绪。
// macOS 走 open -a --args（不注入 NODE_ENV）；Win/Linux 保留环境模式（见下方分支注释）。
// 串行化：boot 引导 / 切号链路 / 手动重启共用一个重启队列，避免并发 quit+spawn 交叉。
let restartChain = Promise.resolve();
async function restartClientOnce({ appBin, cdpPort = 9222, log: writeLog = () => {} } = {}) {
  const bin = appBinFor({ appBin });
  if (!bin || !fs.existsSync(bin)) throw new Error('未找到官方客户端可执行文件（可在系统页手工指定路径）');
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
    if (IS_WIN) {
      try { require('./win-auth.js').ensureDevFromNormal(); } catch (_) {}
    }
    const env = IS_WIN ? winLaunchEnv(cdpPort) : {
      ...process.env,
      NODE_ENV: 'development',
      WORKBUDDY_REMOTE_DEBUGGING_PORT: String(cdpPort),
    };
    // 关键（原版 #468）：WorkBuddy 是 GUI 程序，windowsHide:true 会把 STARTUPINFO.wShowWindow
    // 置为 SW_HIDE，Electron 主窗口继承它后隐藏启动、只剩托盘图标。只对控制台子进程用 windowsHide。
    const child = require('node:child_process').spawn(bin, [`--remote-debugging-port=${cdpPort}`], {
      // 对齐原版 win-launcher.js:1176：cwd 设为客户端所在目录，避免 Electron 相对资源路径解析错乱
      cwd: path.dirname(bin), env, detached: true, stdio: 'ignore', windowsHide: false,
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
  const bin = appBinFor();
  const val = IS_WIN ? winLightRunning(bin) : running(bin);
  runCache = { at: now, val };
  return val;
}

function path0(p) { return String(p || '').slice(0, 60); }

module.exports = {
  restartClient, quitClient, appBinFor, running, runningCached, winLightRunning, winLaunchEnv,
  linuxPids, isToolOwnApp, macAppPids, parseLsofPids, clientProfile, escapePkillPattern,
};
