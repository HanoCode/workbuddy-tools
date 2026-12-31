'use strict';
// platform-paths.js —— 跨平台路径解析唯一来源（macOS / Windows / Linux）。
// 不猜单一官方路径：按优先级返回候选并做存在性探测；环境变量始终最高优先级。
// 与旧版 macOS 默认布局完全一致，避免行为回归。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const cp = require('./client-profiles.js');

const IS_MAC = process.platform === 'darwin';
const IS_WIN = process.platform === 'win32';
const IS_LINUX = process.platform === 'linux';

const AUTH_NAMES = {
  'workbuddy-cn': 'workbuddy-desktop.info',
  'workbuddy-ai': 'workbuddy-desktop-ai.info',
  'codebuddy-cn': 'codebuddy-desktop.info',
  'codebuddy-ai': 'codebuddy-desktop-ai.info',
};

function homeDir(platform = process.platform) {
  if (platform === 'win32') return process.env.USERPROFILE || os.homedir();
  return process.env.HOME || os.homedir();
}
// XDG 规范：变量必须为绝对路径，否则忽略回退默认值（防手改环境变量把数据写进相对路径）
function xdgEnv(name, fallback) {
  const v = process.env[name];
  return v && path.isAbsolute(v) ? v : fallback;
}
function appSupport(platform = process.platform) {
  if (platform === 'win32') return process.env.APPDATA || path.join(homeDir(platform), 'AppData', 'Roaming');
  if (platform === 'linux') return xdgEnv('XDG_CONFIG_HOME', path.join(homeDir(platform), '.config'));
  return path.join(homeDir(platform), 'Library', 'Application Support');
}
// 扩展数据根（CodeBuddyExtension 登录凭据所在）：Windows 为 %LOCALAPPDATA%，
// Linux 为 $XDG_DATA_HOME，macOS 与应用支持根相同。与参考实现 scripts/platform.js 对齐。
function dataSupport(platform = process.platform) {
  if (platform === 'win32') return process.env.LOCALAPPDATA || path.join(homeDir(platform), 'AppData', 'Local');
  if (platform === 'linux') return xdgEnv('XDG_DATA_HOME', path.join(homeDir(platform), '.local', 'share'));
  return appSupport(platform);
}
function wbRoot() { return process.env.WD_WB_ROOT || path.join(homeDir(), '.workbuddy'); }
// 按 profile 推导官方数据根：AI 端与 CN 端各用独立目录（原版 profiles.js），
// 避免继承自父进程的 WD_WB_ROOT 把 AI 实例指到 CN 的 ~/.workbuddy（串端）。
function wbRootFor(profile) {
  const p = cp.byId(profile);
  const rel = p ? p.wbRoot : (/ai$/i.test(String(profile || '')) ? '.workbuddy-ai' : null);
  if (rel && rel !== '.workbuddy') return path.join(homeDir(), rel);
  return wbRoot();
}
function projectsDir() { return path.join(wbRoot(), 'projects'); }
function dbFile() { return path.join(wbRoot(), 'workbuddy.db'); }
function modelsFile() { return process.env.WD_MODELS_FILE || path.join(wbRoot(), 'models.json'); }
function extensionAuth(platform = process.platform) { return path.join(dataSupport(platform), 'CodeBuddyExtension', 'Data', 'Public', 'auth'); }
function appAuthDir() { return process.env.WD_APP_AUTH_DIR || path.join(wbRoot(), 'auth'); }
function appAuthName() {
  return process.env.WD_APP_AUTH_NAME || (process.env.NODE_ENV === 'development' ? 'workbuddy-desktop-dev.info' : 'workbuddy-desktop.info');
}
function appAuthFile() { return path.join(appAuthDir(), appAuthName()); }
function appAuthVariants() {
  return ['workbuddy-desktop-dev.info', 'workbuddy-desktop.info'].map((n) => path.join(appAuthDir(), n));
}
function authNameFor(profile) {
  const p = cp.byId(profile);
  return (p && p.authName) || AUTH_NAMES[String(profile || 'workbuddy-cn')] || AUTH_NAMES['workbuddy-cn'];
}
function authFileFor(profile, env = process.env) {
  if (env.WD_AUTH_FILE) return path.resolve(env.WD_AUTH_FILE);
  return path.join(extensionAuth(), authNameFor(profile));
}
// 扩展层缺失时（Windows/Linux 常见：应用级登录存储先落地），按候选探测回退
function authCandidates(profile, env = process.env) {
  const name = authNameFor(profile);
  const out = [authFileFor(profile, env)];
  const add = (p) => { if (p && !out.includes(p)) out.push(p); };
  add(path.join(appAuthDir(), name));
  add(path.join(appAuthDir(), 'workbuddy-desktop-dev.info'));
  add(path.join(appAuthDir(), 'workbuddy-desktop.info'));
  // Linux Electron 默认 userData 在 $XDG_CONFIG_HOME/<productName>（原版 platform.js linuxDataRootCandidates）；
  // 产品名大小写随品牌而异，漏掉会找不到已落盘的应用级登录凭据。
  if (IS_LINUX) {
    const isAI = /ai/i.test(String(profile || 'workbuddy-cn'));
    const products = isAI ? ['workbuddy-ai', 'WorkBuddy AI', 'WorkBuddyAI'] : ['workbuddy', 'WorkBuddy'];
    for (const product of products) {
      add(path.join(appSupport(), product, 'auth', name));
      add(path.join(appSupport(), product, 'auth', 'workbuddy-desktop-dev.info'));
      add(path.join(appSupport(), product, 'auth', 'workbuddy-desktop.info'));
    }
  }
  add(path.join(appSupport(), 'WorkBuddy', 'auth', name));
  add(path.join(appSupport(), 'CodeBuddy', 'auth', name));
  return out;
}
function resolveAuthFile(profile, env = process.env) {
  const list = authCandidates(profile, env);
  return list.find((p) => { try { return fs.existsSync(p); } catch (_) { return false; } }) || list[0];
}

// 客户端可执行文件候选（按平台；存在性由 appdiscover 复核）
function appBinCandidates(profile) {
  const p = String(profile || 'workbuddy-cn');
  const isAI = /ai/i.test(p);
  const isCode = /^codebuddy/.test(p);
  const family = isCode ? 'CodeBuddy' : 'WorkBuddy';
  const aiSuffix = isAI ? ' AI' : '';
  if (IS_MAC) {
    return [
      path.join('/Applications', `${family}${aiSuffix}.app`, 'Contents', 'MacOS', 'Electron'),
      path.join(homeDir(), 'Applications', `${family}${aiSuffix}.app`, 'Contents', 'MacOS', 'Electron'),
    ];
  }
  if (IS_WIN) {
    const local = process.env.LOCALAPPDATA || path.join(homeDir(), 'AppData', 'Local');
    const roots = [path.join(local, 'Programs'), 'C:\\Program Files', 'C:\\Program Files (x86)'];
    const exe = `${family.replace(/\s+/g, '')}${isAI ? 'AI' : ''}.exe`;
    return roots.map((r) => path.join(r, `${family}${aiSuffix}`, exe));
  }
  if (IS_LINUX) {
    // 对齐原版 platform.js LINUX_APP_CANDIDATES（实测 5.5.4：/opt/WorkBuddy/workbuddy）
    const data = dataSupport();
    if (isAI) {
      return [
        path.join(data, 'workbuddy-ai', 'app', 'workbuddy'),
        '/opt/WorkBuddyAI/workbuddy',
        '/opt/WorkBuddyAI/WorkBuddyAI',
        '/usr/bin/workbuddy-ai',
      ];
    }
    if (isCode) {
      const slug = `${family}-${isAI ? 'ai' : 'cn'}`.toLowerCase();
      return [
        `/opt/${family}/codebuddy`,
        '/usr/bin/codebuddy',
        path.join(data, slug, 'codebuddy'),
      ];
    }
    return [
      '/opt/WorkBuddy/workbuddy',
      '/usr/lib/workbuddy/workbuddy',
      '/usr/bin/workbuddy',
      '/usr/local/bin/workbuddy',
      path.join(data, 'workbuddy', 'workbuddy'),
    ];
  }
  return [];
}

function dataDirFor(profile) {
  const p = cp.byId(profile);
  if (p && p.dataDir) return path.join(appSupport(), p.dataDir); // 每个 profile 独立数据目录，避免串端
  return path.join(appSupport(), 'WorkDaddy');
}

// 打开外部 URL（参数数组，不经 shell）
function openExternal(url) {
  const u = String(url || '');
  if (IS_MAC) execFile('open', [u], () => {});
  else if (IS_WIN) execFile('rundll32.exe', ['url.dll,FileProtocolHandler', u], { windowsHide: true }, () => {});
  else execFile('xdg-open', [u], () => {});
}

module.exports = {
  IS_MAC, IS_WIN, IS_LINUX, openExternal,
  homeDir, appSupport, dataSupport, wbRoot, wbRootFor, projectsDir, dbFile, modelsFile,
  extensionAuth, appAuthDir, appAuthName, appAuthFile, appAuthVariants,
  AUTH_NAMES, authNameFor, authFileFor, authCandidates, resolveAuthFile,
  appBinCandidates, dataDirFor,
};
