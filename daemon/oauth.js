'use strict';
// oauth.js —— 免退出登录新账号（官方 OAuth 流程，daemon 直调）：
// 1) POST /v2/plugin/auth/state?platform=<p> → {state, authUrl}
// 2) 系统浏览器打开 authUrl，用户完成登录授权
// 3) 轮询 GET /v2/plugin/auth/token?state= → 待授权(code 11217) / 成功(code 0 + tokens)
// 4) 带 Bearer 调 /v2/plugin/login/account?state= → 账号信息
// 5) 以当前登录文件为模板合成新账号信封 → 只写备份、不动当前登录文件
const crypto = require('node:crypto');
const path = require('node:path');
const { AUTH_FILE, DATA_DIR, log, readJson } = require('./core.js');
const { openExternal } = require('./platform-paths.js');
const pool = require('./pool.js');
const health = require('./health.js');
const checkin = require('./checkin.js');

const HOST = 'https://www.codebuddy.cn'; // CN 域（与官方登录文件 auth.domain 一致）
const PLATFORM = process.env.WD_OAUTH_PLATFORM || 'workbuddy';
const TTL_MS = 15 * 60 * 1000;

const states = new Map(); // loginId → {state, expiresAt, authUrl, account| null, error}

function openInBrowser(url) { openExternal(url); }

async function jFetch(url, opts = {}) {
  const r = await fetch(url, { signal: AbortSignal.timeout(10000), ...opts });
  return r.json();
}

// 开始登录：拿 state + authUrl 并打开浏览器
async function start() {
  // 端点来自 adapter（双前缀兜底：/v2/plugin/auth/state → /plugin/auth/state）
  const eps = require('./adapter.js').endpointsFor('oauthState');
  let j = null;
  for (const ep of eps) {
    const r = await fetch(`${HOST}${ep}?platform=${PLATFORM}`, { method: 'POST', signal: AbortSignal.timeout(10000) });
    if (r.status === 404 || r.status === 405) continue;
    try { j = await r.json(); } catch (_) { j = null; }
    if (j) break;
  }
  if (!j || j.code !== 0 || !j.data || !j.data.state) {
    const msg = j && j.msg ? j.msg : 'state 接口返回异常';
    log('oauth', `start 失败: ${msg}`);
    throw new Error(msg);
  }
  const loginId = crypto.randomBytes(8).toString('hex');
  states.set(loginId, { state: j.data.state, authUrl: j.data.authUrl, expiresAt: Date.now() + TTL_MS, account: null, error: null });
  // 15 分钟后清理
  setTimeout(() => states.delete(loginId), TTL_MS + 1000).unref?.();
  openInBrowser(j.data.authUrl);
  log('oauth', `start ok loginId=${loginId} state=${j.data.state.slice(0, 8)}…`);
  return { loginId, authUrl: j.data.authUrl, expiresAt: Date.now() + TTL_MS };
}

// 轮询一次
async function poll(loginId) {
  const st = states.get(loginId);
  if (!st) return { status: 'not_found' };
  if (Date.now() > st.expiresAt) { states.delete(loginId); return { status: 'expired' }; }
  if (st.account) return { status: 'success', account: st.account };
  if (st.error) return { status: 'error', error: st.error };

  let tok = null;
  for (const ep of require('./adapter.js').endpointsFor('oauthToken')) {
    try {
      const r = await fetch(`${HOST}${ep}?state=${encodeURIComponent(st.state)}`, { signal: AbortSignal.timeout(10000) });
      if (r.status === 404 || r.status === 405) continue;
      tok = await r.json();
      if (tok) break;
    } catch (_) {}
  }
  if (tok && tok.code === 11217) return { status: 'pending' }; // login ing...
  if (!tok || tok.code !== 0 || !tok.data) {
    const err = `token 轮询异常: ${(tok && tok.msg) || 'unknown'}`;
    log('oauth', `poll fail loginId=${loginId}: ${err}`);
    st.error = err; states.delete(loginId);
    return { status: 'error', error: err };
  }

  const tk = tok.data;
  const access = tk.accessToken || tk.access_token;
  const refresh = tk.refreshToken || tk.refresh_token;
  if (!access) {
    st.error = 'token 响应缺少 accessToken'; states.delete(loginId);
    return { status: 'error', error: st.error };
  }

  // 拉账号信息（uid/nickname）
  let account = {};
  try {
    const acc = await jFetch(`${HOST}/v2/plugin/login/account?state=${encodeURIComponent(st.state)}`, {
      headers: { Authorization: `Bearer ${access}` },
    });
    if (acc && acc.code === 0 && acc.data) account = acc.data;
  } catch (_) { /* 账号信息失败不阻断：uid 可能直接在 token 响应里 */ }
  const uid = account.uid || tk.uid || account.userId;
  if (!uid) {
    st.error = '未取到 uid（账号信息接口无数据）'; states.delete(loginId);
    return { status: 'error', error: st.error };
  }
  const nickname = account.nickname || account.name || `账号 ${String(uid).slice(0, 8)}`;

  // 以当前登录文件为模板合成信封（保留官方结构；token 按原信封模板封装——与官方备份一致，绝不降级明文）
  const template = readJson(AUTH_FILE) || {};
  const now = Date.now();
  const expiresIn = Number(tk.expiresIn || tk.expires_in || 0);
  const refreshExpiresIn = Number(tk.refreshExpiresIn || tk.refresh_expires_in || 0);
  const newAccount = Object.assign({}, template.account || {}, account.account || {}, {
    uid, nickname, uin: account.uin || '', type: account.type || 'personal', lastLogin: 'True',
  });
  const newAuth = Object.assign({}, template.auth || {}, {
    tokenType: 'Bearer',
    domain: (account.domain || template.auth && template.auth.domain || 'www.codebuddy.cn'),
    lastRefreshTime: String(now),
  });
  // 过期时间不继承模板旧值：官方响应未给出时显式删除，避免健康检查把新登录误判为已过期
  if (expiresIn) newAuth.expiresAt = String(now + expiresIn * 1000); else delete newAuth.expiresAt;
  if (refreshExpiresIn) newAuth.refreshExpiresAt = String(now + refreshExpiresIn * 1000); else delete newAuth.refreshExpiresAt;
  try {
    const keyring = require('./keyring.js');
    const key = keyring.staticKey();
    if (keyring.isEnvelope(template.auth && template.auth.accessToken)) {
      const envT = keyring.envelopeOf(template.auth.accessToken);
      const envR = keyring.isEnvelope(template.auth && template.auth.refreshToken) ? keyring.envelopeOf(template.auth.refreshToken) : envT;
      newAuth.accessToken = keyring.sealValue(access, envT, key);
      if (refresh) newAuth.refreshToken = keyring.sealValue(refresh, envR, key);
    } else {
      // 模板无信封（官方明文格式）→ 保持与模板一致的明文；persistTokens 同样会按明文模板跳过
      newAuth.accessToken = access;
      if (refresh) newAuth.refreshToken = refresh;
    }
  } catch (e) {
    // 取钥失败（客户端未运行等）：宁可不封装也不伪造假信封，明确告警留给下次刷新重封装
    log('oauth', `令牌封装失败（${e.message}），本次以模板一致格式写入备份`);
    newAuth.accessToken = access;
    if (refresh) newAuth.refreshToken = refresh;
  }
  const envelope = Object.assign({}, template, {
    account: newAccount, auth: newAuth,
    accounts: [newAccount], allAccounts: [newAccount],
  });

  // 先判定「已有账号凭据更新 vs 全新账号」（saveExternalAccount 会建 meta，之后读就恒为 existed）
  const existed = !!((readJson(path.join(DATA_DIR, 'meta.json'), {}) || {}).accounts || {})[uid];
  // 只写备份（保存到池），不动当前登录文件；已有应用级备份的账号同步写入新令牌
  const saved = pool.saveExternalAccount(uid, nickname, Buffer.from(JSON.stringify(envelope, null, 2), 'utf8'), {
    accessToken: access, refreshToken: refresh,
    lastRefreshTime: newAuth.lastRefreshTime, expiresAt: newAuth.expiresAt, refreshExpiresAt: newAuth.refreshExpiresAt,
  });
  // 令牌域切换：新令牌入池后让内存旧令牌、积分/健康缓存与当天签到失败记录失效（下次巡检按新令牌重探）
  require('./keyring.js').invalidateMem(uid);
  health.invalidate(uid);
  checkin.invalidate(uid);
  st.account = { uid, nickname, uin: newAccount.uin || '', existed };
  states.delete(loginId);
  log('oauth', `登录成功 uid=${String(uid).slice(0, 8)}… nickname=${nickname} backup=${saved ? 'ok' : 'fail'} existed=${existed}`);
  return { status: 'success', account: st.account, existed };
}

module.exports = { start, poll };
