'use strict';
// appdiscover.js —— 官方客户端路径自动发现（替代硬编码 /Applications/WorkBuddy.app）。
// 候选来源（优先级从高到低）：
//   1) 环境变量 WD_APP_BIN（显式指定）
//   2) DATA_DIR/workbuddy-target.json（{ "<profile>": "<bin>" } 手工锁定，原版 workbuddy-target 语义）
//   3) 系统扫描：
//      - macOS /Applications、~/Applications 下 *.app（读 Info.plist 的 CFBundleName/CFBundleExecutable）
//      - Windows：运行中的 WorkBuddy/CodeBuddy 进程 ExecutablePath（最准，兼容任意安装盘符与版本目录）
//                 → 各盘符 Product 根目录/Program Files 下按版本目录递归 → 注册表 InstallLocation
//      - Linux /opt/*、/usr/share/*
//   4) 常见安装位兜底
// 企业专享版 / VPC 客户端（名字仍含 WorkBuddy）会被自动发现并归到对应 profile。
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { DATA_DIR, readJson, log } = require('./core.js');

const TARGET_FILE = path.join(DATA_DIR, 'workbuddy-target.json');
// Windows 进程/注册表探测缓存，避免 resolveAppBin/allBins 高频调用反复拉起 powershell
const WIN_PROC_TTL_MS = 15000;
let winProcCache = { at: 0, bins: [] };
let winRegCache = { at: 0, dirs: [] };

const PROFILES = {
  'workbuddy-cn': { match: (n) => /workbuddy/i.test(n) && !/\bAI\b|workbuddy\s*ai|workbuddyai/i.test(n), label: 'WorkBuddy CN' },
  'workbuddy-ai': { match: (n) => /workbuddy\s*ai|workbuddyai/i.test(n), label: 'WorkBuddy AI' },
  'codebuddy-cn': { match: (n) => /codebuddy/i.test(n) && !/\bAI\b|codebuddy\s*ai|codebuddyai/i.test(n), label: 'CodeBuddy CN' },
  'codebuddy-ai': { match: (n) => /codebuddy\s*ai|codebuddyai/i.test(n), label: 'CodeBuddy AI' },
};

function hintProfile(name, bin) {
  const n = String(name || '') + ' ' + String(bin || '');
  for (const id of ['workbuddy-ai', 'codebuddy-ai', 'codebuddy-cn', 'workbuddy-cn']) {
    if (PROFILES[id].match(n)) return id;
  }
  return null;
}

function macBundleBin(appPath) {
  // 读 Info.plist 的 CFBundleExecutable（官方为 Electron；改名后仍可定位）
  try {
    const plist = fs.readFileSync(path.join(appPath, 'Contents', 'Info.plist'), 'utf8');
    const m = plist.match(/<key>CFBundleExecutable<\/key>\s*<string>([^<]+)<\/string>/);
    if (m) {
      const p = path.join(appPath, 'Contents', 'MacOS', m[1].trim());
      if (fs.existsSync(p)) return p;
    }
  } catch (_) {}
  const fallback = path.join(appPath, 'Contents', 'MacOS', 'Electron');
  return fs.existsSync(fallback) ? fallback : null;
}

function macBundleName(appPath) {
  try {
    const plist = fs.readFileSync(path.join(appPath, 'Contents', 'Info.plist'), 'utf8');
    const m = plist.match(/<key>CFBundleDisplayName<\/key>\s*<string>([^<]+)<\/string>/) || plist.match(/<key>CFBundleName<\/key>\s*<string>([^<]+)<\/string>/);
    if (m) return m[1].trim();
  } catch (_) {}
  return path.basename(appPath, '.app');
}

// ---- Windows 专用：可执行文件名筛选 / 进程与注册表探测 / 多盘符深度扫描 ----
const WIN_EXE_PREFIX = /^(?:workbuddy|codebuddy)/i;
const WIN_EXE_EXCLUDE = /update|uninstall|repair|sharetarget|crashpad|setup|launcher|tools/i;
const WIN_DIR_EXCLUDE = /^(?:\.|node_modules|locales|resources|assets|share-target)/i;

// Windows 路径在 POSIX 宿主上做平台注入测试时 path.basename 不认反斜杠，统一用兼容切分
function winBasename(s) { return String(s || '').split(/[\\/]/).pop() || ''; }
function winDirname(s) { const a = String(s || '').split(/[\\/]/); a.pop(); return a.join(path.sep) || String(s || ''); }

// 排除更新服务、卸载器、分享目标、工具自身启动器与 .stub 占位目录
function isWinClientExe(p) {
  const s = String(p || '');
  if (!/\.exe$/i.test(s)) return false;
  const base = winBasename(s);
  if (!WIN_EXE_PREFIX.test(base) || WIN_EXE_EXCLUDE.test(base)) return false;
  if (/workbuddy\s*tools/i.test(s)) return false;
  const parts = s.split(/[\\/]/);
  for (const seg of parts) if (WIN_DIR_EXCLUDE.test(seg)) return false;
  return true;
}

// 候选排序：真实主程序优先于其他同名 exe；版本号高的目录优先
function winAppScore(a) {
  const base = winBasename(String(a.bin || '')).toLowerCase();
  let s = 0;
  if (base === 'workbuddy-app.exe' || base === 'codebuddy-app.exe') s += 300;
  else if (base === 'workbuddy.exe' || base === 'codebuddy.exe') s += 200;
  else if (base === 'electron.exe') s += 100;
  if (a.fromProcess) s += 1000;
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(a.bin || '').replace(/\\/g, '/'));
  if (m) s += Math.min(99, Number(m[1])) * 100 + Math.min(99, Number(m[2])) * 10 + Math.min(99, Number(m[3])) / 10;
  return s;
}

// 解析 Win32_Process ExecutablePath 输出（纯函数，便于单测）
function parseWinExecutablePaths(out, existsFn) {
  const exists = existsFn || ((p) => { try { return fs.existsSync(p); } catch (_) { return false; } });
  const seen = new Set();
  const list = [];
  for (const line of String(out || '').split(/\r?\n/)) {
    const p = line.trim();
    if (!p || !isWinClientExe(p) || seen.has(p.toLowerCase())) continue;
    if (!exists(p)) continue;
    seen.add(p.toLowerCase());
    list.push(p);
  }
  return list;
}

// 从正在运行的进程反查官方客户端绝对路径：兼容任意盘符（D:\WorkBuddy\versions\5.13.2\...）
// 与 client.js/boot-client.js 的 ExecutablePath -eq '<bin>' 精确匹配天然一致。
function winRunningBins(execFn) {
  const run = execFn || ((cmd, args, opts) => execFileSync(cmd, args, opts));
  if (!execFn && Date.now() - winProcCache.at < WIN_PROC_TTL_MS) return winProcCache.bins.slice();
  let bins = [];
  try {
    const out = run('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      "Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -match 'WorkBuddy|CodeBuddy' } | Select-Object -ExpandProperty ExecutablePath",
    ], { encoding: 'utf8', timeout: 6000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    bins = parseWinExecutablePaths(out && out.stdout !== undefined ? out.stdout : out);
  } catch (_) { bins = []; }
  if (!execFn) winProcCache = { at: Date.now(), bins };
  return bins.slice();
}

// 解析 reg query InstallLocation 输出（纯函数，便于单测）
function parseWinRegInstallLocations(out) {
  const dirs = [];
  for (const line of String(out || '').split(/\r?\n/)) {
    const m = line.match(/InstallLocation\s+REG_SZ\s+(.+)$/i);
    if (m) {
      const d = m[1].trim().replace(/^"|"$/g, '');
      if (d && /workbuddy|codebuddy/i.test(d) && !/workbuddy\s*tools/i.test(d)) dirs.push(d);
    }
  }
  return dirs;
}

function winRegistryDirs(execFn) {
  const run = execFn || ((cmd, args, opts) => execFileSync(cmd, args, opts));
  if (!execFn && Date.now() - winRegCache.at < WIN_PROC_TTL_MS) return winRegCache.dirs.slice();
  const keys = [
    'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  ];
  const dirs = [];
  for (const k of keys) {
    try {
      const out = run('reg.exe', ['query', k, '/s', '/v', 'InstallLocation'],
        { encoding: 'utf8', timeout: 4000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
      for (const d of parseWinRegInstallLocations(out && out.stdout !== undefined ? out.stdout : out)) {
        if (!dirs.includes(d)) dirs.push(d);
      }
    } catch (_) {}
  }
  if (!execFn) winRegCache = { at: Date.now(), dirs };
  return dirs.slice();
}

// Windows 盘符枚举：SystemDrive 优先，其次 A..Z 中真实存在的盘（覆盖 D:\WorkBuddy 这类自定义安装盘）
function winDriveRoots() {
  const letters = [];
  const sys = String(process.env.SystemDrive || 'C:').charAt(0).toUpperCase();
  if (/^[A-Z]$/.test(sys)) letters.push(sys);
  for (let c = 65; c <= 90; c++) {
    const l = String.fromCharCode(c);
    if (!letters.includes(l)) letters.push(l);
  }
  const roots = [];
  for (const l of letters) {
    const drive = `${l}:\\`;
    try { if (!fs.existsSync(drive)) continue; } catch (_) { continue; }
    roots.push(path.join(drive, 'WorkBuddy'), path.join(drive, 'CodeBuddy'));
  }
  return roots;
}

function winScanDir(dir, out, seen, depth, fromProcess) {
  if (depth < 0) return;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (WIN_DIR_EXCLUDE.test(e.name)) continue;
    if (e.isDirectory()) {
      // 只递归与产品相关的目录或版本目录，控制遍历规模
      if (depth > 0 && (/workbuddy|codebuddy/i.test(e.name) || /^\d+\.\d+/.test(e.name) || /^versions$/i.test(e.name))) {
        winScanDir(full, out, seen, depth - 1, fromProcess);
      }
      continue;
    }
    if (!e.isFile() || !isWinClientExe(full)) continue;
    const key = full.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const label = winBasename(path.dirname(full)) + ' ' + e.name;
    const profile = hintProfile(label, full);
    if (!profile) continue;
    out.push({ name: label, appPath: path.dirname(full), bin: full, profile, fromProcess });
  }
}

function envOff(v) { return ['1', 'true', 'yes', 'off'].includes(String(v || '').trim().toLowerCase()); }

function winDiscoverApps() {
  const out = [];
  const seen = new Set();
  const noProc = envOff(process.env.WD_WIN_NO_PROCESS);
  const noReg = envOff(process.env.WD_WIN_NO_REGISTRY);
  // 1) 运行中进程（最准，直接取 ExecutablePath）
  if (!noProc) {
    for (const bin of winRunningBins()) {
      const key = bin.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const profile = hintProfile(bin, bin);
      if (profile) out.push({ name: winBasename(bin), appPath: winDirname(bin), bin, profile, fromProcess: true });
    }
  }
  // 2) 常规安装根 + 各盘符产品根 + 注册表 InstallLocation
  //    WD_WIN_SCAN_ROOTS 可用于隔离测试/限定扫描范围（分号分隔）
  const customRoots = process.env.WD_WIN_SCAN_ROOTS
    ? String(process.env.WD_WIN_SCAN_ROOTS).split(/[;|]/).map((s) => s.trim()).filter(Boolean)
    : null;
  const roots = customRoots || [
    path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Programs'),
    'C:\\Program Files', 'C:\\Program Files (x86)',
    ...winDriveRoots(),
    ...(noReg ? [] : winRegistryDirs()),
  ];
  for (const root of roots) {
    try { if (!fs.existsSync(root)) continue; } catch (_) { continue; }
    if (isWinClientExe(root)) {
      // 注册表可能直接给出 exe 路径
      const key = root.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        const profile = hintProfile(root, root);
        if (profile) out.push({ name: winBasename(root), appPath: winDirname(root), bin: root, profile });
      }
      continue;
    }
    winScanDir(root, out, seen, 3, false);
  }
  out.sort((a, b) => winAppScore(b) - winAppScore(a));
  return out;
}

function scanDir(dir, out, seen) {
  let entries; try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (process.platform === 'darwin') {
      if (!e.isDirectory() || !e.name.endsWith('.app')) continue;
      if (!/workbuddy|codebuddy/i.test(e.name)) continue;
      // 工具自身的 .app（CFBundleExecutable=launch）不是官方客户端：排除后可避免 daemon 把启动器当客户端重启
      try {
        const ownPlist = fs.readFileSync(path.join(full, 'Contents', 'Info.plist'), 'utf8');
        if (/com\.hano\.workbuddytools/.test(ownPlist)) continue;
      } catch (_) {}
      const bin = macBundleBin(full);
      if (!bin || seen.has(bin)) continue;
      seen.add(bin);
      const name = macBundleName(full);
      out.push({ name, appPath: full, bin, profile: hintProfile(name, bin) });
    }
  }
}

function discoverApps() {
  if (process.platform === 'win32') return winDiscoverApps();
  const out = [];
  const seen = new Set();
  if (process.platform === 'darwin') {
    scanDir('/Applications', out, seen);
    scanDir(path.join(os.homedir(), 'Applications'), out, seen);
    // 常见兜底（若扫描目录无权限）
    const fallbacks = [
      ['/Applications/WorkBuddy.app', 'WorkBuddy', 'workbuddy-cn'],
      ['/Applications/WorkBuddy AI.app', 'WorkBuddy AI', 'workbuddy-ai'],
      ['/Applications/CodeBuddy.app', 'CodeBuddy', 'codebuddy-cn'],
      ['/Applications/CodeBuddy AI.app', 'CodeBuddy AI', 'codebuddy-ai'],
    ];
    for (const [appPath, name, profile] of fallbacks) {
      const bin = macBundleBin(appPath);
      if (bin && !seen.has(bin)) { seen.add(bin); out.push({ name, appPath, bin, profile }); }
    }
  } else {
    linuxDiscoverApps(out, seen);
  }
  return out.filter((a) => a.profile);
}

// Linux：官方包把 Electron 主程序铺在安装目录（/opt/WorkBuddy/workbuddy、
// /usr/lib/workbuddy/workbuddy、/usr/bin/workbuddy），海外版常见副本在
// $XDG_DATA_HOME/workbuddy-ai/app/workbuddy。按候选根递归两层，仅收 +x 主程序。
function linuxDiscoverApps(out, seen) {
  const home = process.env.HOME || os.homedir();
  const data = require('./platform-paths.js').dataSupport();
  const roots = ['/opt', '/usr/lib', '/usr/share', '/usr/bin', '/usr/local/bin', data, path.join(home, '.local', 'share')];
  const add = (p) => {
    const key = p.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    const label = path.basename(path.dirname(p)) + ' ' + path.basename(p);
    const profile = hintProfile(label, p);
    if (profile) out.push({ name: label, appPath: path.dirname(p), bin: p, profile });
  };
  const scan = (dir, depth) => {
    if (depth < 0) return;
    let entries; try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (depth > 0 && (/workbuddy|codebuddy/i.test(e.name) || e.name === 'app' || /^\d+\.\d+/.test(e.name))) scan(full, depth - 1);
        continue;
      }
      if (!e.isFile() || !/^(?:workbuddy|codebuddy)/i.test(e.name)) continue;
      try { fs.accessSync(full, fs.constants.X_OK); } catch (_) { continue; }
      add(full);
    }
  };
  for (const root of roots) {
    try {
      if (fs.statSync(root).isFile() && /^(?:workbuddy|codebuddy)/i.test(path.basename(root))) {
        fs.accessSync(root, fs.constants.X_OK);
        add(root);
        continue;
      }
    } catch (_) { continue; }
    scan(root, 2);
  }
}

// 手工锁定（原版 workbuddy-target.json 语义：{ "workbuddy-cn": "/path/to/Electron" }）
function readTargets() {
  const j = readJson(TARGET_FILE, {}) || {};
  const out = {};
  for (const [k, v] of Object.entries(j)) {
    const bin = typeof v === 'string' ? v : (v && typeof v.bin === 'string' ? v.bin : '');
    if (bin && fs.existsSync(bin)) out[k] = bin;
  }
  return out;
}

// 解析某 profile 的客户端可执行文件。返回绝对路径或 null。
function resolveAppBin({ profile = 'workbuddy-cn', env = process.env } = {}) {
  // 环境指定对全部 profile 生效（family.startInstance 会给每个实例传其专属 WD_APP_BIN；
  // 原写法只对 CN/显式 WD_APP_BIN_PROFILE 生效，AI 等实例明明有专属 bin 却可能被同名扫描结果覆盖）
  if (env.WD_APP_BIN && fs.existsSync(env.WD_APP_BIN)) return env.WD_APP_BIN;
  const targets = readTargets();
  if (targets[profile]) return targets[profile];
  const apps = discoverApps();
  const hit = apps.find((a) => a.profile === profile);
  if (hit) return hit.bin;
  // 未匹配到 profile 时退回任意一个 WorkBuddy（仅 CN 默认 profile 允许兜底）
  if (profile === 'workbuddy-cn') {
    const any = apps.find((a) => /^workbuddy/.test(a.profile || ''));
    if (any) return any.bin;
  }
  return null;
}

// 供 keyring 取钥遍历：所有候选可执行文件
function allBins() {
  const out = [];
  const add = (b) => { if (b && !out.includes(b)) out.push(b); };
  if (process.env.WD_APP_BIN) add(process.env.WD_APP_BIN);
  for (const b of Object.values(readTargets())) add(b);
  for (const a of discoverApps()) add(a.bin);
  return out;
}

// 写入手工锁定（供 /api/client/target 或 CLI 使用）
function setTarget(profile, bin) {
  if (!PROFILES[profile]) return { ok: false, error: '未知 profile' };
  if (!bin || !fs.existsSync(bin)) return { ok: false, error: '可执行文件不存在' };
  const cur = readJson(TARGET_FILE, {}) || {};
  cur[profile] = bin;
  fs.mkdirSync(path.dirname(TARGET_FILE), { recursive: true });
  fs.writeFileSync(TARGET_FILE, JSON.stringify(cur, null, 2), { mode: 0o600 });
  log('discover', `已锁定 ${profile} 客户端：${bin}`);
  return { ok: true, targets: cur };
}

module.exports = {
  PROFILES, TARGET_FILE, discoverApps, resolveAppBin, allBins, readTargets, setTarget, hintProfile,
  isWinClientExe, winAppScore, parseWinExecutablePaths, parseWinRegInstallLocations,
  winRunningBins, winRegistryDirs, winDriveRoots, winScanDir, winDiscoverApps,
};
