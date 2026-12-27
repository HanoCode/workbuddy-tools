'use strict';
// core.js —— 路径、日志、原子写等基础工具（零第三方依赖）
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const IS_MAC = process.platform === 'darwin';
const IS_WIN = process.platform === 'win32';
const IS_LINUX = process.platform === 'linux';

const appSupport = IS_WIN
  ? path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'))
  : IS_LINUX
    ? (process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'))
    : path.join(os.homedir(), 'Library', 'Application Support');

// 数据目录沿用原 WorkDaddy 布局：旧用户账号备份零迁移直接可用。
// 可用 WD_DATA_DIR 覆盖（多 profile 并行实例时使用，如 WorkBuddy AI 演示实例）。
const DATA_DIR = process.env.WD_DATA_DIR
  ? path.resolve(process.env.WD_DATA_DIR)
  : path.join(appSupport, 'WorkDaddy');
const WB_ROOT_FALLBACK = path.join(os.homedir(), '.workbuddy');

// 官方登录文件（macOS 路径；其余平台后续接入）。WD_AUTH_FILE 可覆盖（AI 版等）。
const extensionAuth = path.join(appSupport, 'CodeBuddyExtension', 'Data', 'Public', 'auth');
const AUTH_FILE = process.env.WD_AUTH_FILE
  ? path.resolve(process.env.WD_AUTH_FILE)
  : path.join(extensionAuth, 'workbuddy-desktop.info');

function ensureDirs() {
  const appauth = process.env.WD_DATA_DIR
    ? path.join(path.resolve(process.env.WD_DATA_DIR), 'appauth')
    : path.join(DATA_DIR, 'appauth');
  for (const dir of [DATA_DIR, path.join(DATA_DIR, 'accounts'), appauth, extensionAuth]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  try { fs.chmodSync(DATA_DIR, 0o700); } catch (_) {}
}

// 轻量日志：超过 1MB 时截断保留尾部后重写（低频写，简单可靠）。
// nohup 场景 stdout 已重定向到同一文件，因此非 TTY 时不再 console 输出（避免双写）。
let logFile = null;
function log(tag, msg) {
  const line = `${new Date().toISOString()} [${tag}] ${msg}`;
  if (process.stderr.isTTY || process.stdout.isTTY) console.log(line);
  try {
    if (!logFile) logFile = path.join(DATA_DIR, 'daemon-lite.log');
    let content = '';
    try {
      content = fs.readFileSync(logFile, 'utf8');
      if (content.length > 1024 * 1024) content = content.slice(-512 * 1024);
    } catch (_) {}
    fs.writeFileSync(logFile, content + line + '\n');
  } catch (_) {}
}

// 原子写：tmp → rename，可指定权限（默认 0600）
function atomicWrite(file, data, mode = 0o600) {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  fs.writeFileSync(tmp, data, { mode });
  try { fs.chmodSync(tmp, mode); } catch (_) {}
  fs.renameSync(tmp, file);
}

function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return fallback; }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha8 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 8);
const nowStr = () => { const d = new Date(); const p = (n) => String(n).padStart(2, '0'); return `${p(d.getHours())}:${p(d.getMinutes())}`; };

module.exports = { IS_MAC, IS_WIN, IS_LINUX, appSupport, DATA_DIR, AUTH_FILE, extensionAuth, WB_ROOT_FALLBACK, ensureDirs, log, atomicWrite, readJson, sleep, sha8, nowStr };
