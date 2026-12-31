'use strict';
// family.js —— WorkBuddy 家族多实例管理（workbuddy-cn / codebuddy-cn / workbuddy-ai / codebuddy-ai …）。
// 每个实例 = 独立官方客户端 + 独立 daemon（各自 API/CDP 端口与数据目录）。
// 职责：注册表（内置 4 ID，family.json 可覆盖/扩展）、状态探测（各实例 /api/status）、
// 实例 daemon 启停（spawn/kill pidfile）、按实例拉起客户端（统一走 client.restartClient）、
// 兄弟实例 API 令牌读取（供 daemon 代理跨实例管理）。
// 安全边界：仅回环；实例令牌只在 daemon 内存中使用，API 响应永不回传。
const fs = require('node:fs');
const path = require('node:path');
const { DATA_DIR, atomicWrite, log, nodeFlags } = require('./core.js');
const pp = require('./platform-paths.js');

const DAEMON_FILE = path.join(__dirname, 'daemon.js');

// 内置家族注册表（跨平台路径由 platform-paths 解析；应用/登录文件存在才视为已安装）
const BUILTIN = [
  { id: 'workbuddy-cn', label: 'WorkBuddy CN', appName: 'WorkBuddy', apiPort: 47832, cdpPort: 9222 },
  { id: 'codebuddy-cn', label: 'CodeBuddy CN', appName: 'CodeBuddy', apiPort: 47834, cdpPort: 9224 },
  { id: 'workbuddy-ai', label: 'WorkBuddy AI', appName: 'WorkBuddy AI', apiPort: 47836, cdpPort: 9225 },
  { id: 'codebuddy-ai', label: 'CodeBuddy AI', appName: 'CodeBuddy AI', apiPort: 47835, cdpPort: 9227 },
].map((e) => ({
  ...e,
  appBin: pp.appBinCandidates(e.id).find((p) => fs.existsSync(p)) || pp.appBinCandidates(e.id)[0] || '',
  authFile: pp.authFileFor(e.id),
  dataDir: pp.dataDirFor(e.id),
}));

// 注册表：BUILTIN + DATA_DIR/family.json 覆盖/扩展（自定义条目至少给 id/label/apiPort）
function registry() {
  let custom = {};
  try { custom = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'family.json'), 'utf8')) || {}; } catch (_) {}
  const byId = {};
  for (const e of BUILTIN) byId[e.id] = { ...e };
  for (const [id, patch] of Object.entries(custom || {})) {
    if (!patch || typeof patch !== 'object') continue;
    byId[id] = Object.assign({}, byId[id] || { authFile: '', appBin: '' }, patch, { id });
  }
  const selfPort = Number(process.env.WBSWITCH_PORT || 47832);
  const disc = require('./appdiscover.js');
  return Object.values(byId).map((e) => {
    // 路径自动发现：内置路径不存在时按 profile 扫描（企业专享版 / 非默认安装位置也能用）
    let appBin = e.appBin;
    if (!appBin || !fs.existsSync(appBin)) {
      try { appBin = disc.resolveAppBin({ profile: e.id }) || appBin; } catch (_) {}
    }
    return {
      ...e,
      appBin,
      installed: (appBin && fs.existsSync(appBin)) || (e.authFile && fs.existsSync(e.authFile)),
      isSelf: Number(e.apiPort) === selfPort,
      pidFile: path.join(e.dataDir, 'workdaddy-lite.pid'),
    };
  });
}

function byId(id) { return registry().find((e) => e.id === String(id || '')) || null; }

// 实例 API 令牌（代理用；从不回传）
function tokenFor(entry) {
  try { return fs.readFileSync(path.join(entry.dataDir, '.api-token'), 'utf8').trim() || null; } catch (_) { return null; }
}

// 状态探测：GET 该实例 /api/status（公开端点，无需令牌）
async function statusOf(entry) {
  try {
    const r = await fetch(`http://127.0.0.1:${entry.apiPort}/api/status`, { signal: AbortSignal.timeout(900) });
    const j = await r.json();
    if (!j || j.ok === false) return { running: false };
    return { running: true, version: j.version, current: j.current ? j.current.nickname : null, accounts: j.accounts || 0, injected: !!(j.cdp && j.cdp.injected), cdpConnected: !!(j.cdp && j.cdp.connected) };
  } catch (_) { return { running: false }; }
}

// 家族全量状态（面板/控制台用）
async function listStatus() {
  const entries = registry();
  const out = [];
  for (const e of entries) out.push({ ...(await statusOf(e)), id: e.id, label: e.label, installed: e.installed, isSelf: e.isSelf, apiPort: e.apiPort, cdpPort: e.cdpPort });
  return out;
}

// 实例 daemon 环境（纯函数，可单测）：按 profile 隔离数据根/应用级凭据/模型配置（同 bin/wdctl.js daemonEnv）。
// 否则从 CN daemon 启动 AI 实例时会继承其 WD_WB_ROOT 等变量，落到 CN 的 ~/.workbuddy 串端。
function instanceEnv(entry) {
  const wbRoot = pp.wbRootFor(entry.id);
  return {
    ...process.env,
    NODE_ENV: 'development',
    WD_CLIENT_PROFILE: entry.id,
    WD_DATA_DIR: entry.dataDir,
    WD_AUTH_FILE: entry.authFile || undefined,
    WD_APP_BIN: entry.appBin || undefined,
    WD_WB_ROOT: wbRoot,
    WD_APP_AUTH_DIR: path.join(wbRoot, 'auth'),
    WD_MODELS_FILE: path.join(wbRoot, 'models.json'),
    WBSWITCH_PORT: String(entry.apiPort),
    WBSWITCH_CDP_PORT: String(entry.cdpPort),
  };
}

// 启动实例 daemon（同仓库代码 + 实例专属 env），最多等 12s 就绪
async function startInstance(entry) {
  const st = await statusOf(entry);
  if (st.running) return { ok: true, already: true };
  fs.mkdirSync(entry.dataDir, { recursive: true });
  const child = require('node:child_process').spawn(process.execPath, [...nodeFlags(), DAEMON_FILE], {
    cwd: path.join(__dirname, '..'),
    env: instanceEnv(entry),
    detached: true, stdio: 'ignore', windowsHide: true,
  });
  child.unref();
  atomicWrite(path.join(entry.dataDir, 'workdaddy-lite.pid'), String(child.pid) + '\n', 0o600); // 供 stopInstance 使用
  for (let i = 0; i < 24; i++) {
    await new Promise((r) => setTimeout(r, 500));
    const s = await statusOf(entry);
    if (s.running) { log('family', `实例已启动 ${entry.id}（端口 ${entry.apiPort}）`); return { ok: true, started: true }; }
  }
  return { ok: false, error: '实例 daemon 12s 未就绪（查看其数据目录日志）' };
}

// 停止实例 daemon（kill 其 pidfile 记录的 pid），最多等 4s
async function stopInstance(entry) {
  const pid = (() => { try { return Number(fs.readFileSync(entry.pidFile, 'utf8').trim()); } catch (_) { return null; } })();
  if (!pid) return { ok: false, error: '无运行记录（pidfile 缺失）——可能由外部启动，请手动结束该进程' };
  // 身份核验 1：端口 ping 报告的 pid 应与 pidfile 一致（陈旧 pidfile / 端口被无关进程占用时不误杀）
  const live = await fetch(`http://127.0.0.1:${entry.apiPort}/api/ping`, { signal: AbortSignal.timeout(800) })
    .then((r) => r.json()).catch(() => null);
  if (live && live.ok && Number(live.pid) && Number(live.pid) !== pid) {
    return { ok: false, error: `端口 ${entry.apiPort} 上是 pid ${live.pid}，与记录 ${pid} 不一致，拒绝误杀` };
  }
  // 身份核验 2：pidfile 陈旧且 pid 已被其它进程复用时拒绝 kill（Windows 用 CIM 读取命令行）
  if (process.platform === 'win32') {
    const cmd = await new Promise((res) => require('node:child_process').execFile('powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command',
        `(Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}" -ErrorAction SilentlyContinue).CommandLine`],
      { timeout: 4000, windowsHide: true, encoding: 'utf8' }, (err, out) => res(err ? null : String(out || ''))));
    if (cmd !== null && cmd.trim() && !/daemon[\\/]daemon\.js|watchdog\.js/i.test(cmd)) {
      return { ok: false, error: `pid ${pid} 已被其它进程占用（${cmd.trim().slice(0, 60)}），拒绝误杀` };
    }
  } else {
    const cmd = await new Promise((res) => require('node:child_process').execFile('ps', ['-p', String(pid), '-o', 'command='], { timeout: 3000 }, (err, out) => res(err ? null : String(out || ''))));
    if (cmd !== null && !/daemon[\\/]daemon\.js|watchdog\.js/.test(cmd)) {
      return { ok: false, error: `pid ${pid} 已被其它进程占用（${cmd.slice(0, 60)}），拒绝误杀` };
    }
  }
  try { process.kill(pid, 'SIGTERM'); } catch (e) {
    if (String(e.message).includes('ESRCH')) return { ok: true, already: true }; // 进程已不存在 = 已停止
    return { ok: false, error: 'kill 失败: ' + e.message };
  }
  for (let i = 0; i < 8; i++) {
    await new Promise((r) => setTimeout(r, 500));
    const st = await statusOf(entry);
    if (!st.running) { log('family', `实例已停止 ${entry.id}`); return { ok: true }; }
  }
  return { ok: false, error: '停止超时（实例可能仍在收尾）' };
}

// 按实例拉起官方客户端（统一复用 client.restartClient：macOS open -a --args，Win/Linux 环境模式）
async function openClient(entry) {
  const cdpUp = await fetch(`http://127.0.0.1:${entry.cdpPort}/json/version`, { signal: AbortSignal.timeout(800) })
    .then((r) => r.ok).catch(() => false);
  if (cdpUp) return { ok: true, already: true };
  if (!entry.appBin || !fs.existsSync(entry.appBin)) return { ok: false, error: '官方应用未安装：' + entry.appBin };
  try {
    await require('./client.js').restartClient({ appBin: entry.appBin, cdpPort: entry.cdpPort, log: (m) => log('family', m) });
    log('family', `客户端已就绪 ${entry.id}（CDP ${entry.cdpPort}）`);
    return { ok: true, started: true };
  } catch (e) { return { ok: false, error: e.message }; }
}

// 跨实例代理：把 rest（'api/...'）转发到目标实例（带其令牌）。禁 family/i 嵌套防递归。
async function proxy(entry, rest, method, body) {
  rest = String(rest || '').replace(/^\/+/, ''); // 容忍调用方拼接出的前导斜杠
  if (!/^api\//.test(rest) || /^api\/(family|i)(\/|$)/.test(rest)) { log('family', `代理拒绝: ${entry.id} rest=${rest}`); return { ok: false, error: '代理路径不允许' }; }
  const token = tokenFor(entry);
  if (!token) return { ok: false, error: '目标实例尚未初始化（无 API token）——请先启动一次该实例' };
  try {
    const r = await fetch(`http://127.0.0.1:${entry.apiPort}/${rest}`, {
      method,
      headers: { 'X-WorkDaddy-Token': token, 'Content-Type': 'application/json' },
      body: method === 'GET' || method === 'HEAD' ? undefined : JSON.stringify(body || {}),
      signal: AbortSignal.timeout(120000),
    });
    return await r.json().catch(() => ({ ok: false, error: 'HTTP ' + r.status }));
  } catch (e) { return { ok: false, error: '实例请求失败: ' + e.message }; }
}

module.exports = { registry, byId, statusOf, listStatus, tokenFor, instanceEnv, startInstance, stopInstance, openClient, proxy };
