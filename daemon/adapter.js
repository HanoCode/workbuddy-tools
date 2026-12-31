'use strict';
// adapter.js —— 官方依赖唯一集中层（端点 / 路径 / 魔数 / 能力自检）。
// 官方更新时优先只改本文件：端点路径、登录文件布局、SQLite 位置、密钥绑定名全部在此登记。
// 其余模块通过 adapter.endpointsFor() / adapter.officialJson() 访问官方 HTTP，不再各自硬编码。
const fs = require('node:fs');
const path = require('node:path');
const pp = require('./platform-paths.js');
const hostFailover = require('./host-failover.js');

const WB_ROOT = pp.wbRoot();
const DB_FILE = pp.dbFile();
const PROJECTS_DIR = pp.projectsDir();
const MODELS_FILE = pp.modelsFile();

// 私有绑定与信封常数（keyring.js 使用）
const BINDING = {
  module: 'electron_browser_workbuddy_storage',
  method: 'loggerGet',
  payloadVersion: 1,
  secretField: 'atRestSecretKey',
  aadDomain: 'WB-AAD\0',
  formatField: 'WBEV1',
  suite: 'sym-v1',
};

// ---- 官方 HTTP 端点（数组 = 双前缀兜底，按顺序尝试，404/405 或网络错误自动试下一个） ----
const ENDPOINTS = {
  checkin: ['/v2/billing/meter/daily-checkin', '/billing/meter/daily-checkin'],
  checkinStatus: ['/v2/billing/meter/checkin-activity-status', '/billing/meter/checkin-activity-status'],
  activityReport: ['/v2/report', '/report'],
  activityTasks: ['/portal/activity/tasks', '/v2/portal/activity/tasks'],
  activityTaskClaim: ['/portal/activity/tasks/${code}/claim?activity_code=${activity}', '/v2/portal/activity/tasks/${code}/claim?activity_code=${activity}'],
  compensation: ['/portal/activity/compensation', '/v2/portal/activity/compensation'],
  credits: ['/v2/billing/meter/get-user-resource-summary', '/v2/billing/meter/get-user-resource', '/billing/meter/get-user-resource'],
  tokenRefresh: ['/v2/plugin/auth/token/refresh', '/plugin/auth/token/refresh'],
  oauthState: ['/v2/plugin/auth/state', '/plugin/auth/state'],
  oauthToken: ['/v2/plugin/auth/token', '/plugin/auth/token'],
  streak: ['/v2/activity/growth/streak', '/activity/growth/streak'],
  tasks: ['/v2/activity/growth/tasks', '/activity/growth/tasks'],
  taskClaim: ['/activity/growth/tasks/${code}/claim', '/v2/activity/growth/tasks/${code}/claim'],
  taskAccept: ['/activity/growth/tasks/accept', '/v2/activity/growth/tasks/accept'],
  redeem: ['/activity/growth/redeem', '/v2/activity/growth/redeem'],
  makeup: ['/activity/growth/makeup-cards/use', '/v2/activity/growth/makeup-cards/use'],
  travelConfig: ['/v2/activity/growth/buddy/travel/config', '/activity/growth/buddy/travel/config'],
  travelStatus: ['/activity/growth/buddy/travel/status', '/v2/activity/growth/buddy/travel/status'],
  travelDepart: ['/v2/activity/growth/buddy/travel/depart', '/activity/growth/buddy/travel/depart'],
  travelClaim: ['/activity/growth/buddy/travel/claim', '/v2/activity/growth/buddy/travel/claim'],
  buddyFirst: ['/activity/growth/buddy/first', '/v2/activity/growth/buddy/first'],
  buddyOpen: ['/v2/activity/growth/buddy/open', '/activity/growth/buddy/open'],
  buddySwitch: ['/activity/growth/buddy/switch', '/v2/activity/growth/buddy/switch'],
  buddyInfo: ['/activity/growth/buddy/info', '/v2/activity/growth/buddy/info'],
  buddyList: ['/activity/growth/buddy/list', '/v2/activity/growth/buddy/list'],
  buddyQuota: ['/activity/growth/buddy/quota', '/v2/activity/growth/buddy/quota'],
  lotterySummary: ['/activity/growth/lottery/summary', '/v2/activity/growth/lottery/summary'],
  lotteryChances: ['/activity/growth/lottery/chances', '/v2/activity/growth/lottery/chances'],
  lotteryDraw: ['/activity/growth/lottery/draw', '/v2/activity/growth/lottery/draw'],
  heatmap: ['/activity/growth/heatmap', '/v2/activity/growth/heatmap'],
  usage: ['/billing/meter/get-user-request-usage', '/v2/billing/meter/get-user-request-usage'],
  conversations: ['/console/as/conversations/'],
  // 限时免费额度：产品配置（活动模型 / 名称 / 到期）与只读按账号进度
  personalModels: ['/v2/enterprises/personal/models', '/v3/config'],
  freeQuotaProgress: ['/v2/chat/rate-limit/progress'],
};

const DEFAULT_HOST = 'https://www.codebuddy.cn';
// 官方产品配置接口校验 UA，缺失会返回 12403。
// 版本动态读取已安装客户端 Info.plist：官方更新后自动跟随，避免硬编码版本过期。
function clientVersion() {
  if (process.argv.includes('--wd-key-print')) return '5.14.2'; // 取钥子进程不做应用扫描
  if (process.env.WD_WB_VERSION) return String(process.env.WD_WB_VERSION);
  try {
    const fs = require('node:fs');
    const path = require('node:path');
    // 优先当前生效的官方客户端（WD_APP_BIN / workbuddy-target.json / 推荐路径），再回退其余候选
    const bins = [require('./client.js').appBinFor(), ...require('./appdiscover.js').allBins()].filter(Boolean);
    for (const bin of bins) {
      const app = String(bin).split('/Contents/MacOS/')[0];
      const plist = fs.readFileSync(path.join(app, 'Contents', 'Info.plist'), 'utf8');
      const m = plist.match(/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/);
      if (m) return m[1].trim();
    }
  } catch (_) {}
  return '5.14.2';
}
const CLIENT_UA = { 'User-Agent': `WorkBuddy/${clientVersion()}`, 'X-IDE-Type': 'WorkBuddy', 'X-IDE-Name': 'WorkBuddy', 'X-Product': 'WorkBuddy' };
const RATE_LIMIT_CODES = new Set([6000, 6004]);

// 端点模板 {code} 展开
function endpointsFor(name, vars) {
  const list = ENDPOINTS[name];
  if (!list) throw new Error('未知官方端点: ' + name);
  const out = [];
  for (const e of list) {
    let s = e;
    if (vars) for (const [k, v] of Object.entries(vars)) s = s.split('${' + k + '}').join(encodeURIComponent(String(v)));
    out.push(s);
  }
  return out;
}

// ---- 限流观测钩子（由 daemon 或 ratelimit 模块注入） ----
let rateLimitSink = null;
function setRateLimitSink(fn) { rateLimitSink = typeof fn === 'function' ? fn : null; }
function reportRateLimit(uid, payload, endpoint) {
  if (!rateLimitSink || !payload) return;
  const code = Number(payload.code ?? payload.errorCode ?? payload.errCode);
  if (!RATE_LIMIT_CODES.has(code)) return;
  const d = payload.data || payload.result || payload || {};
  const rawReset = d.resetAt ?? d.reset_at ?? d.expireAt ?? d.expire_at ?? d.expiredAt ?? null;
  let resetAt = rawReset === null ? null : Number(rawReset);
  if (resetAt !== null && Number.isFinite(resetAt) && resetAt < 1e11) resetAt = resetAt * 1000;
  if (!Number.isFinite(resetAt)) resetAt = null;
  const model = d.model || d.modelId || d.model_id || d.modelName || payload.model || '';
  try {
    rateLimitSink({ uid: uid || null, modelId: String(typeof model === 'string' ? model : (model.id || model.modelId || model.name || '')), modelName: String(typeof model === 'string' ? model : (model.name || '')), resetAt, reasonCode: code, source: endpoint || 'api' });
  } catch (_) {}
}

function hostForToken(token, fallback) {
  try {
    const payload = JSON.parse(Buffer.from(String(token).split('.')[1] || '', 'base64').toString('utf8'));
    const m = String(payload.iss || '').match(/(workbuddy|codebuddy)\.(ai|cn)/i);
    if (m) return `https://www.${m[1]}.${m[2]}`.toLowerCase();
  } catch (_) {}
  return fallback || DEFAULT_HOST;
}

// 官方 JSON 调用（唯一入口）：
//   入参：{ uid?, token?, host?, method='GET', endpoint: 'name' | ['/path',...], vars?, body?, headers?, timeoutMs?, auth=true, label? }
//   返回：{ ok, data, code, message, http, endpoint, error, authFailed, rateLimited }
//   语义：HTTP ok 且 code===0（或 code 缺失但 HTTP ok）→ ok；401/code 401/令牌文案 → authFailed；
//         code 6000/6004 → rateLimited 并上报限流台账；404/405/网络错 → 尝试下一个候选端点。
async function officialJson(opts = {}) {
  const keyring = require('./keyring.js');
  let token = opts.token || null;
  if (!token && opts.uid) { try { token = await keyring.validTokenForUid(opts.uid); } catch (_) {} }
  if (opts.auth !== false && !token) return { ok: false, error: '无可用令牌', authFailed: true, code: 'no_token' };
  const host = String(opts.host || (token ? hostForToken(token, null) : null) || DEFAULT_HOST).replace(/\/+$/, '');
  const endpoints = Array.isArray(opts.endpoint) ? opts.endpoint : endpointsFor(opts.endpoint, opts.vars);
  const hosts = hostFailover.candidates(host, opts.failover !== false);
  const method = (opts.method || 'GET').toUpperCase();
  const timeoutMs = Number(opts.timeoutMs) || 12000;
  let last = { ok: false, error: '请求失败', code: 'query_failed' };
  // 外层主机（主入口 → 官方备用入口，最多切一次）；内层为既有路径级双前缀兜底
  for (const h of hosts) {
    let infra = false;
    for (const ep of endpoints) {
      try {
        const headers = Object.assign({ Accept: 'application/json' }, opts.headers || {});
        if (token) headers.Authorization = 'Bearer ' + token;
        if (opts.body !== undefined && opts.body !== null) headers['Content-Type'] = 'application/json';
        const r = await fetch(h + ep, {
          method,
          headers,
          body: opts.body === undefined || opts.body === null ? undefined : JSON.stringify(opts.body),
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (r.status === 404 || r.status === 405) { last = { ok: false, error: `HTTP ${r.status}`, code: 'not_found', http: r.status, endpoint: ep }; continue; }
        // 基础设施类失败：按入口记熔断并切备用入口（业务性拒绝不切）
        if (hostFailover.INFRA_STATUS.has(r.status)) {
          hostFailover.noteFailure(h, 'http');
          last = { ok: false, error: `HTTP ${r.status}`, code: 'network', http: r.status, endpoint: ep };
          infra = true; break;
        }
        let j = null; try { j = await r.json(); } catch (_) {}
        const code = j && j.code !== undefined ? Number(j.code) : null;
        const msg = String((j && (j.msg || j.message || j.error)) || '');
        if (RATE_LIMIT_CODES.has(code)) {
          hostFailover.noteSuccess(h);
          reportRateLimit(opts.uid, j, ep);
          return { ok: false, error: msg || ('限流 code=' + code), code, http: r.status, endpoint: ep, rateLimited: true };
        }
        // 与 health.js 同口径：裸「令牌/token」或业务「未授权」不判失效，避免误标健康态与自动切号
        if (r.status === 401 || code === 401 || /令牌(已)?(失效|过期|无效)|token.*(失效|过期|无效|invalid|expired|revoked)|未登录|not\s*logged\s*in/i.test(msg)) {
          return { ok: false, error: '令牌失效', code: 'auth_failed', http: r.status, endpoint: ep, authFailed: true };
        }
        if (r.ok && (code === 0 || code === null || code === 200)) {
          hostFailover.noteSuccess(h);
          return { ok: true, data: j && j.data !== undefined ? j.data : j, code, endpoint: ep, http: r.status };
        }
        // 业务性拒绝：端点正确，不再试下一个前缀，也不切主机
        return { ok: false, error: msg || `code=${code ?? r.status}`, code: code ?? r.status, http: r.status, endpoint: ep };
      } catch (e) {
        hostFailover.noteFailure(h, 'network');
        last = { ok: false, error: e.message, code: 'network', endpoint: ep };
        infra = true; // 端点用尽后切下一个主机
      }
    }
    if (!infra) break; // 已有业务结论或无基础设施失败
  }
  return last;
}

// ---- 能力矩阵（启动自检 / 控制台展示）：任何一项失效都不会拖垮其它功能面 ----
function probeCapabilities({ cdp } = {}) {
  const out = { checkedAt: Date.now(), items: [] };
  const add = (id, label, status, detail) => out.items.push({ id, label, status, detail: String(detail || '').slice(0, 160) });

  // 1) 取钥（私有绑定）
  try {
    const keyring = require('./keyring.js');
    const exe = require('./appdiscover.js').resolveAppBin({ profile: 'workbuddy-cn' });
    if (!exe) add('keyring', '密钥绑定（取钥）', 'down', '未找到 WorkBuddy 客户端可执行文件');
    else {
      try { keyring.staticKey(); add('keyring', '密钥绑定（取钥）', 'ok', '私有绑定可用 · ' + path.basename(exe)); }
      catch (e) { add('keyring', '密钥绑定（取钥）', 'down', e.message); }
    }
  } catch (e) { add('keyring', '密钥绑定（取钥）', 'down', e.message); }

  // 2) 登录文件布局
  try {
    const pool = require('./pool.js');
    const cur = pool.readCurrent();
    add('authfiles', '登录文件布局', cur ? 'ok' : 'degraded', cur ? `当前=${cur.nickname} · 存储=${cur.store}` : '未检测到明文 uid（可能未登录或官方改了格式）');
    const appDir = pool.APP_AUTH_DIR;
    const obs = fs.existsSync(appDir) ? fs.readdirSync(appDir).filter((f) => f.endsWith('.observation.json')).length : 0;
    add('authstate', '身份观测文件', obs > 0 ? 'ok' : 'degraded', obs > 0 ? `${obs} 个 observation 文件` : '未找到 observation.json（身份校验降级到 JWT 抓包）');
  } catch (e) { add('authfiles', '登录文件布局', 'down', e.message); }

  // 3) 官方 SQLite 与 projects
  try {
    const { DatabaseSync } = require('node:sqlite');
    if (!fs.existsSync(DB_FILE)) add('sqlite', '官方会话库', 'down', 'workbuddy.db 不存在');
    else {
      const db = new DatabaseSync(DB_FILE, { readOnly: true });
      try {
        const cols = db.prepare('PRAGMA table_info(sessions)').all().map((c) => c.name);
        const need = ['id', 'user_id', 'title', 'updated_at', 'deleted_at', 'cwd'];
        const missing = need.filter((c) => !cols.includes(c));
        add('sqlite', '官方会话库', missing.length ? 'degraded' : 'ok', missing.length ? 'sessions 缺列: ' + missing.join(',') : `sessions ${cols.length} 列 · cwd 可用`);
      } catch (e) { add('sqlite', '官方会话库', 'down', e.message); } finally { try { db.close(); } catch (_) {} }
    }
    add('projects', '会话文件目录', fs.existsSync(PROJECTS_DIR) ? 'ok' : 'degraded', PROJECTS_DIR);
    add('modelsfile', '官方 models.json', fs.existsSync(MODELS_FILE) ? 'ok' : 'degraded', fs.existsSync(MODELS_FILE) ? MODELS_FILE : '不存在（首次写入时创建）');
  } catch (e) { add('sqlite', '官方会话库', 'down', e.message); }

  // 4) CDP 面板通道（降级不影响数据面）
  if (cdp) {
    add('cdp', 'CDP 面板通道', cdp.connected ? (cdp.injected ? 'ok' : 'degraded') : 'down',
      cdp.connected ? (cdp.injected ? '已连接且已注入' : '已连接未注入') : '未开放（数据面与控制台照常，重启式切换可用）');
  }

  // 5) 客户端可执行文件发现
  try {
    const disc = require('./appdiscover.js');
    const found = disc.discoverApps();
    add('clientapp', '客户端路径发现', found.length ? 'ok' : 'down', found.length ? found.map((a) => a.name).join(' / ') : '未发现 WorkBuddy 应用');
  } catch (e) { add('clientapp', '客户端路径发现', 'down', e.message); }

  out.summary = {
    ok: out.items.filter((i) => i.status === 'ok').length,
    degraded: out.items.filter((i) => i.status === 'degraded').length,
    down: out.items.filter((i) => i.status === 'down').length,
  };
  return out;
}

module.exports = { WB_ROOT, DB_FILE, PROJECTS_DIR, MODELS_FILE, BINDING, ENDPOINTS, DEFAULT_HOST, CLIENT_UA, RATE_LIMIT_CODES, endpointsFor, officialJson, reportRateLimit, setRateLimitSink, hostForToken, probeCapabilities };
