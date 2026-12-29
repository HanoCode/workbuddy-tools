'use strict';
// appdiscover.js —— 官方客户端路径自动发现（替代硬编码 /Applications/WorkBuddy.app）。
// 候选来源（优先级从高到低）：
//   1) 环境变量 WD_APP_BIN（显式指定）
//   2) DATA_DIR/workbuddy-target.json（{ "<profile>": "<bin>" } 手工锁定，原版 workbuddy-target 语义）
//   3) 系统扫描：macOS /Applications、~/Applications 下 *.app（读 Info.plist 的 CFBundleName/CFBundleExecutable）；
//      Windows %LOCALAPPDATA%\Programs\*；Linux /opt/*、/usr/share/*
//   4) 常见安装位兜底
// 企业专享版 / VPC 客户端（名字仍含 WorkBuddy）会被自动发现并归到对应 profile。
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { DATA_DIR, readJson, log } = require('./core.js');

const TARGET_FILE = path.join(DATA_DIR, 'workbuddy-target.json');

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
  } else if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const roots = [path.join(local, 'Programs'), 'C:\\Program Files', 'C:\\Program Files (x86)'];
    for (const root of roots) {
      let entries; try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch (_) { continue; }
      for (const e of entries) {
        if (!e.isDirectory()) continue;
        const dir = path.join(root, e.name);
        let files; try { files = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { continue; }
        for (const f of files) {
          if (!f.isFile() || !/\.exe$/i.test(f.name) || !/workbuddy|codebuddy/i.test(f.name)) continue;
          const p = path.join(dir, f.name);
          if (seen.has(p)) continue;
          seen.add(p);
          const label = e.name + ' ' + f.name;
          out.push({ name: label, appPath: dir, bin: p, profile: hintProfile(label, p) });
        }
      }
    }
  } else {
    const roots = ['/opt', '/usr/share', path.join(os.homedir(), '.local', 'share')];
    for (const root of roots) {
      let entries; try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch (_) { continue; }
      for (const e of entries) {
        if (!e.isDirectory() || !/workbuddy|codebuddy/i.test(e.name)) continue;
        const dir = path.join(root, e.name);
        let files; try { files = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) {}
        for (const f of files || []) {
          if (!f.isFile() || !/workbuddy|codebuddy/i.test(f.name)) continue;
          const p = path.join(dir, f.name);
          try { fs.accessSync(p, fs.constants.X_OK); } catch (_) { continue; }
          if (seen.has(p)) continue;
          seen.add(p);
          out.push({ name: e.name, appPath: dir, bin: p, profile: hintProfile(e.name + ' ' + f.name, p) });
        }
      }
    }
  }
  return out.filter((a) => a.profile);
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

module.exports = { PROFILES, TARGET_FILE, discoverApps, resolveAppBin, allBins, readTargets, setTarget, hintProfile };
