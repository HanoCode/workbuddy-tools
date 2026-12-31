'use strict';
// core.js —— 路径、日志、原子写等基础工具（零第三方依赖）
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const pp = require('./platform-paths.js');

const IS_MAC = pp.IS_MAC;
const IS_WIN = pp.IS_WIN;
const IS_LINUX = pp.IS_LINUX;

const appSupport = pp.appSupport();

// 数据目录沿用原 WorkDaddy 布局：旧用户账号备份零迁移直接可用。
// 可用 WD_DATA_DIR 覆盖（多 profile 并行实例时使用，如 WorkBuddy AI 演示实例）。
const DATA_DIR = process.env.WD_DATA_DIR
  ? path.resolve(process.env.WD_DATA_DIR)
  : pp.dataDirFor('workbuddy-cn');
const WB_ROOT_FALLBACK = pp.wbRoot();

// 官方登录文件（跨平台；扩展层与令牌域保持一致，不做跨候选混写）。WD_AUTH_FILE 可覆盖。
const extensionAuth = pp.extensionAuth();
const AUTH_FILE = pp.authFileFor('workbuddy-cn');

function ensureDirs() {
  const appauth = process.env.WD_DATA_DIR
    ? path.join(path.resolve(process.env.WD_DATA_DIR), 'appauth')
    : path.join(DATA_DIR, 'appauth');
  for (const dir of [DATA_DIR, path.join(DATA_DIR, 'accounts'), appauth, extensionAuth]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  try { fs.chmodSync(DATA_DIR, 0o700); } catch (_) {}
}

// ---- 运行日志：有界分片 + 出站脱敏 + 面板可读 ----
// 借鉴 NextAgentX runtime_log.rs 的设计（仅设计，不复制代码）：
//   · 永不失败：全部 IO 包 try/catch，日志旁路异常不得影响业务。
//   · 有界：1MiB × 4 分片、7 天保留；轮转用 rename（原子），不做读-改-写，
//     避免 watchdog 与 daemon 并发 append 同一文件时互相吞行。
//   · 出站 redact：日志可能被贴进 issue，token / 密码 / JWT / 信封值一律脱敏。
//   · 本机全路径允许出现在日志正文；对外诊断包仍不出现路径（分工不变）。
const LOG_MAX_BYTES = 1024 * 1024;
const LOG_SHARDS = 4;
const LOG_KEEP_MS = 7 * 86400 * 1000;
let logFile = null;
const shardPath = (i) => path.join(DATA_DIR, `daemon-lite.${i}.log`);

const REDACT_RULES = [
  [/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[REDACTED_JWT]'],
  [/((?:token|password|passwd|secret|api[_-]?key|authorization|access[_-]?token|refresh[_-]?token|credential)\s*[:=]\s*)(["']?)([^\s"',;&]{6,})/gi, '$1$2[REDACTED]'],
  [/(["']?(?:token|password|apiKey|accessToken|refreshToken|secret)["']?\s*:\s*["'])([^"']{6,})/gi, '$1[REDACTED]'],
  [/([?&](?:token|key|secret|code|access_token)=)[^&\s]+/gi, '$1[REDACTED]'],
];
function redact(s) {
  let out = String(s == null ? '' : s);
  for (const [re, rep] of REDACT_RULES) out = out.replace(re, rep);
  return out;
}

function rotateLog() {
  try {
    if (!logFile) logFile = path.join(DATA_DIR, 'daemon-lite.log');
    const now = Date.now();
    for (let i = LOG_SHARDS - 1; i >= 1; i--) {
      const from = shardPath(i), to = shardPath(i + 1);
      if (i + 1 > LOG_SHARDS - 1) { try { fs.unlinkSync(from); } catch (_) {} continue; }
      try { if (fs.existsSync(from)) fs.renameSync(from, to); } catch (_) {}
    }
    try { fs.renameSync(logFile, shardPath(1)); } catch (_) {}
    // 7 天保留：清理超期分片
    for (let i = 1; i <= LOG_SHARDS; i++) {
      try { const st = fs.statSync(shardPath(i)); if (now - st.mtimeMs > LOG_KEEP_MS) fs.unlinkSync(shardPath(i)); } catch (_) {}
    }
  } catch (_) {}
}

// 只追加，不重写；level 仅影响前缀（默认 info，保持既有行格式兼容）
function log(tag, msg, level = 'info') {
  const prefix = level && level !== 'info' ? `[${String(level).toUpperCase()}] ` : '';
  const line = `${new Date().toISOString()} [${tag}] ${prefix}${redact(msg)}`;
  if (process.stderr.isTTY || process.stdout.isTTY) console.log(line);
  try {
    if (!logFile) logFile = path.join(DATA_DIR, 'daemon-lite.log');
    try { const st = fs.statSync(logFile); if (st.size >= LOG_MAX_BYTES) rotateLog(); } catch (_) {}
    fs.appendFileSync(logFile, line + '\n');
  } catch (_) {}
}

// 面板/控制台只读入口：按「旧分片 → 当前」合并尾部 N 行；只回文件名，不回本机绝对路径
function logFiles() {
  if (!logFile) logFile = path.join(DATA_DIR, 'daemon-lite.log');
  const out = [];
  for (let i = LOG_SHARDS - 1; i >= 1; i--) { try { if (fs.existsSync(shardPath(i))) out.push(shardPath(i)); } catch (_) {} }
  out.push(logFile);
  return out;
}
function readLog({ lines = 200, tag, level } = {}) {
  const n = Math.max(1, Math.min(2000, Number(lines) || 200));
  const out = [];
  for (const f of logFiles()) {
    let text = '';
    try { text = fs.readFileSync(f, 'utf8'); } catch (_) { continue; }
    for (const l of text.split(/\r?\n/)) {
      if (!l.trim()) continue;
      if (tag && !l.includes(`[${tag}]`)) continue;
      if (level && !l.includes(`[${String(level).toUpperCase()}]`)) continue;
      out.push(redact(l)); // 二次脱敏：历史分片可能写于 redact 之前
    }
  }
  return { ok: true, lines: out.slice(-n), count: Math.min(n, out.length), truncated: out.length > n, files: logFiles().map((f) => path.basename(f)) };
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

// node:sqlite：22.5 引入（需 --experimental-sqlite）；22.13+/23.4+ 无需 flag；<22.5 直接不可用。
function parseNodeVer(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(String(v || ''));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}
function nodeFlags(v = process.versions.node) {
  const p = parseNodeVer(v);
  if (!p) return [];
  const [maj, min] = p;
  if ((maj === 22 && min >= 5 && min < 13) || (maj === 23 && min < 4)) return ['--experimental-sqlite'];
  return [];
}
// 返回null 表示可用；否则返回面向用户的错误文案（daemon 启动前调用，避免顶层 require('node:sqlite') 直接 MODULE_NOT_FOUND）
function nodeVersionIssue(v = process.versions.node) {
  const p = parseNodeVer(v);
  if (!p) return '';
  const [maj, min] = p;
  if (maj > 22 || (maj === 22 && min >= 5)) return '';
  return `Node.js ${v} 版本过低：需要 ≥ 22.5（依赖内置 node:sqlite）。请升级 Node.js 后重试。`;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha8 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 8);
const nowStr = () => { const d = new Date(); const p = (n) => String(n).padStart(2, '0'); return `${p(d.getHours())}:${p(d.getMinutes())}`; };

// ---- 单实例锁：同一 DATA_DIR 只允许一个 daemon（O_EXCL + pid 存活复核；陈旧锁自动接管） ----
const LOCK_FILE = path.join(DATA_DIR, 'daemon.lock');
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
function acquireInstanceLock() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(LOCK_FILE, 'wx', 0o600);
      fs.writeSync(fd, String(process.pid) + '\n');
      fs.closeSync(fd);
      return { ok: true, pid: process.pid };
    } catch (e) {
      if (e.code !== 'EEXIST') return { ok: true, pid: process.pid }; // 文件系统异常不阻断启动
      let old = 0;
      try { old = Number(fs.readFileSync(LOCK_FILE, 'utf8').trim()); } catch (_) {}
      if (old && old !== process.pid && pidAlive(old)) return { ok: false, pid: old };
      try { fs.unlinkSync(LOCK_FILE); } catch (_) {} // 陈旧锁
    }
  }
  return { ok: false, pid: 0 };
}
function releaseInstanceLock() {
  try { if (Number(fs.readFileSync(LOCK_FILE, 'utf8').trim()) === process.pid) fs.unlinkSync(LOCK_FILE); } catch (_) {}
}

// ---- per-uid / 命名互斥（串行化同一账号或同一存储上的并发操作：签到/巡收/令牌刷新/切号/会话修复）----
// 语义：同 key 的任务按调用顺序排队执行（不丢弃、不重入）；不同 key 互不阻塞。
const uidLocks = new Map();
async function withUidLock(key, fn) {
  const k = String(key || '');
  const prev = uidLocks.get(k) || Promise.resolve();
  let release;
  const gate = new Promise((r) => { release = r; });
  const chained = prev.then(() => gate);
  uidLocks.set(k, chained);
  try {
    await prev.catch(() => {});
    return await fn();
  } finally {
    release();
    if (uidLocks.get(k) === chained) uidLocks.delete(k);
  }
}
function uidLockHeld(key) { return uidLocks.has(String(key || '')); }

module.exports = { IS_MAC, IS_WIN, IS_LINUX, appSupport, DATA_DIR, AUTH_FILE, extensionAuth, WB_ROOT_FALLBACK, ensureDirs, log, redact, readLog, rotateLog, atomicWrite, readJson, nodeFlags, parseNodeVer, nodeVersionIssue, sleep, sha8, nowStr, acquireInstanceLock, releaseInstanceLock, LOCK_FILE, withUidLock, uidLockHeld };
