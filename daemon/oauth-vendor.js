'use strict';
// oauth-vendor.js —— 模型供应商的「厂商登录」（第三方 OAuth/订阅令牌）。
// 与 oauth.js（WorkBuddy 官方账号登录）完全独立：状态机同形（start/poll + 内存态 + TTL），端点无关。
// 通道：① device code（RFC 8628，当前支持 GitHub Copilot）② 手贴令牌（用户从别处取 token 粘贴）。
// 登录成功 → 经 models.addProvider 建供应商（gateway:true，baseUrl 指向本地透传网关 gateway.js），
// 注入条目的 url 是 daemon 的 /wdgw/<pid>/v1/…，由网关负责厂商短时令牌与专有头——
// 对 WorkBuddy 始终是纯 OpenAI 兼容形状。
// 范围取舍（设计定稿）：ChatGPT / Gemini / Claude 订阅的 OAuth 令牌只在厂商自家后端协议上有效
// （Responses API / cloudcode-pa / Anthropic Messages），直连 WorkBuddy 必须做协议转换——
// 这部分由 magpie 网关承担（面板「桥接 magpie」入口）。本表只登记「登录后即可直用」的厂商；
// 以后新增厂商：在 VENDOR_DEFS 补一项（device 端点 + backend 形状），网关自动跟进。
const crypto = require('node:crypto');
const { log } = require('./core.js');
const models = require('./models.js');

// ---- 厂商定义 ----
// backend.headers 会被网关注入每个转发请求（薄覆盖：请求同名头优先级更低）。
// exchange：GitHub OAuth token → Copilot 短时 API 令牌（~30min，gateway 懒刷新）。
const VENDOR_DEFS = {
  copilot: {
    id: 'copilot',
    name: 'GitHub Copilot',
    gateway: true,
    paste: true, // 手贴 GitHub token 通道（需含 Copilot 权限）
    desc: '用 Copilot 订阅的模型，经本地网关透传；也支持手贴 GitHub token',
    device: {
      codeEndpoint: 'https://github.com/login/device/code',
      tokenEndpoint: 'https://github.com/login/oauth/access_token',
      clientId: 'Iv1.b507a08c87ecfe98', // GitHub Copilot 官方 OAuth app（公开值，同 VS Code 扩展）
      scope: 'read:user copilot',
    },
    userEndpoint: 'https://api.github.com/user',
    exchangeEndpoint: 'https://api.github.com/copilot_internal/v2/token',
    backend: {
      base: 'https://api.githubcopilot.com',
      headers: {
        'copilot-integration-id': 'vscode-chat',
        'editor-version': 'vscode/1.99.0',
        'editor-plugin-version': 'copilot/1.271.0',
        'user-agent': 'GitHubCopilot/1.271.0',
      },
    },
    suggest: ['gpt-4.1', 'gpt-4.1-mini', 'claude-sonnet-4.5', 'gemini-2.5-pro'],
  },
  qwen: {
    id: 'qwen',
    name: 'Qwen (通义)',
    gateway: false, // 直连：登录令牌本身就是标准 OpenAI 兼容 Bearer，无需网关
    device: {
      // 端点与 client_id 以官方 qwen-code 仓库 packages/core/src/qwen/qwenOAuth2.ts 为准（2026-12 核对）：
      // base=chat.qwen.ai、path=/api/v1/oauth2/*（注意是 oauth2 不是 oauth）、client 已换代，且设备码流带 PKCE
      codeEndpoint: 'https://chat.qwen.ai/api/v1/oauth2/device/code',
      tokenEndpoint: 'https://chat.qwen.ai/api/v1/oauth2/token',
      clientId: 'f0304373b74a44d2b584a3fb70ca9e56',
      scope: 'openid profile email model.completion',
      form: true, // OAuth2 标准表单编码（GitHub 那家收 JSON，这家只收表单）
      pkce: true, // 设备码请求带 S256 code_challenge，轮询带 code_verifier（refresh 不需要）
    },
    baseUrl: 'https://api.qwen.ai/compatible-mode/v1', // 订阅令牌的 OpenAI 兼容端点（compatible-mode）
    modelsEndpoint: 'https://api.qwen.ai/compatible-mode/v1/models',
    refresh: true, // 标准 refresh_token 续期（临期由 keepalive 刷，回写台账与官方条目；不需要 code_verifier）
    suggest: ['qwen3.8-max', 'qwen3-coder-plus'],
    desc: '官方 OAuth 登录，免费额度（约 2000 次/天），直连 OpenAI 兼容端点，令牌自动续期',
  },
  claude: {
    id: 'claude',
    name: 'Claude 订阅',
    gateway: true, // 上游是 Anthropic 协议（api.anthropic.com），经本地网关做协议转换
    desc: '用 Claude Pro/Max 订阅的模型：浏览器授权后粘贴回调码，经本地网关协议转换，令牌自动续期',
    // 官方 CLI 同款 OAuth（公开值；来源：claude-code 及开源复刻 coyote/src/client/claude_oauth.rs）：
    // 授权码 + PKCE + 手动回调（用户从 console 回调页复制 code#state 粘贴回来），无 loopback 端口
    authcode: {
      authorizeEndpoint: 'https://claude.ai/oauth/authorize',
      tokenEndpoint: 'https://console.anthropic.com/v1/oauth/token',
      clientId: '9d1c250a-e61b-44d9-88ed-5944d1962f5e',
      scope: 'org:create_api_key user:profile user:inference',
      redirectUri: 'https://console.anthropic.com/oauth/code/callback',
      pkce: true,
      json: true, // token 端点收 JSON（Claude 例外；多数厂商收表单）
      extraHeaders: { 'anthropic-beta': 'oauth-2025-04-20' }, // token 请求与 API 调用都要带
      extraAuthorizeParams: { code: 'true' }, // 官方 CLI 同款参数（返回授权码而非直接发令牌）
    },
    backend: {
      base: 'https://api.anthropic.com',
      protocol: 'anthropic',
      authMode: 'bearer', // OAuth 令牌走 Authorization: Bearer（不是 x-api-key）
      headers: { 'anthropic-beta': 'oauth-2025-04-20' },
    },
    refresh: true, // refresh_token 标准 grant 续期（临期由 keepalive 刷，回写台账 auth）
    suggest: ['claude-sonnet-4-5', 'claude-opus-4-6', 'claude-haiku-4-5'],
  },
};

function vendorDef(vendor) { return VENDOR_DEFS[String(vendor || '')] || null; }

// PKCE（RFC 7636）：S256，verifier 进轮询，challenge 进设备码申请
function pkcePair() {
  const verifier = crypto.randomBytes(48).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

// 设备码端点请求体：GitHub 收 JSON；OAuth2 标准端点（Qwen）收表单编码
function deviceRequest(def, params) {
  if (def.device.form) return { body: String(new URLSearchParams(params)), contentType: 'application/x-www-form-urlencoded' };
  return { body: JSON.stringify(params), contentType: 'application/json' };
}
function publicDefs() {
  return Object.values(VENDOR_DEFS).map((d) => ({
    id: d.id, name: d.name, gateway: !!d.gateway, paste: !!d.paste,
    mode: d.authcode ? 'authcode' : (d.device ? 'device' : 'paste'),
    desc: d.desc || '',
    suggest: d.suggest || [],
  }));
}

// ---- Copilot 短时令牌换取（登录校验与网关共用；401/403 = 无 Copilot 订阅） ----
async function exchangeVendorToken(def, accessToken) {
  const r = await fetch(def.exchangeEndpoint, {
    headers: {
      authorization: `Bearer ${accessToken}`,
      accept: 'application/json',
      'editor-version': 'vscode/1.99.0',
      'editor-plugin-version': 'copilot/1.271.0',
      'user-agent': 'GitHubCopilot/1.271.0',
    },
    signal: AbortSignal.timeout(15000),
  });
  if (!r.ok) { const e = new Error(`令牌校验 HTTP ${r.status}`); e.status = r.status; throw e; }
  const j = await r.json().catch(() => ({}));
  const token = j.token || j.access_token;
  if (!token) throw new Error('令牌校验响应缺少 token');
  const expiresAt = Number(j.expires_at) > 0 ? Number(j.expires_at) * 1000 : Date.now() + 25 * 60 * 1000;
  return { token, expiresAt };
}

// ---- 登录状态机（内存态；daemon 重启即清空，重扫一遍 device 流程代价低） ----
const states = new Map(); // loginId → state
const LOGIN_TTL_MS = 15 * 60 * 1000;

function prune() {
  const now = Date.now();
  for (const [k, st] of states) {
    if (st.status !== 'success' && now > (st.expiresAt || 0) + LOGIN_TTL_MS) states.delete(k);
  }
}

async function start({ vendor } = {}) {
  const def = vendorDef(vendor && vendor.id !== undefined ? vendor.id : vendor);
  if (!def) return { ok: false, error: `未支持的厂商「${String(vendor && vendor.id || vendor || '')}」（当前支持：${Object.keys(VENDOR_DEFS).join('/')}）` };
  if (!def.device && !def.authcode) return { ok: false, error: '该厂商暂不支持在线登录，可改用手动粘贴令牌' };
  prune();
  if (def.authcode) {
    // 授权码通道（Claude）：构造授权 URL → 用户浏览器登录 → 回调页复制 code#state → exchange() 完成换令牌
    const cfg = def.authcode;
    const pkce = pkcePair();
    const state = crypto.randomBytes(12).toString('base64url');
    const loginId = 'vo' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
    const url = new URL(cfg.authorizeEndpoint);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', cfg.clientId);
    url.searchParams.set('redirect_uri', cfg.redirectUri);
    url.searchParams.set('scope', cfg.scope);
    url.searchParams.set('code_challenge', pkce.challenge);
    url.searchParams.set('code_challenge_method', 'S256');
    url.searchParams.set('state', state);
    if (cfg.extraAuthorizeParams) for (const [k, v] of Object.entries(cfg.extraAuthorizeParams)) url.searchParams.set(k, v);
    const st = {
      loginId, vendor: def.id, mode: 'authcode', status: 'pending',
      codeVerifier: pkce.verifier, authState: state, verifyUrl: url.toString(),
      expiresAt: Date.now() + 10 * 60 * 1000, nextPollAt: 0, createdAt: Date.now(),
    };
    states.set(loginId, st);
    log('oauth-vendor', `开始 ${def.name} 授权码登录 ${loginId}`);
    return { ok: true, loginId, vendor: def.id, mode: 'authcode', authorizeUrl: url.toString(), verifyUrl: url.toString(), expiresAt: st.expiresAt };
  }
  let r;
  let verifier = ''; // PKCE verifier：必须活过 try 块（st 构造在块外）
  try {
    const params = { client_id: def.device.clientId, scope: def.device.scope };
    if (def.device.pkce) {
      const pkce = pkcePair();
      verifier = pkce.verifier;
      params.code_challenge = pkce.challenge;
      params.code_challenge_method = 'S256';
    }
    const req = deviceRequest(def, params);
    r = await fetch(def.device.codeEndpoint, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': req.contentType, 'user-agent': 'WorkDaddy-Lite' },
      body: req.body,
      signal: AbortSignal.timeout(12000),
    });
  } catch (e) { return { ok: false, error: `设备码申请失败：${e.message}` }; }
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.device_code || !j.user_code) return { ok: false, error: `设备码申请失败：HTTP ${r.status} ${String(j.error || j.message || '')}`.slice(0, 140) };
  const loginId = 'vo' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
  const st = {
    loginId, vendor: def.id, mode: 'device', status: 'pending',
    deviceCode: j.device_code, userCode: j.user_code,
    ...(verifier ? { codeVerifier: verifier } : {}),
    verifyUrl: j.verification_uri || 'https://github.com/login/device',
    interval: Math.max(4, Number(j.interval) || 5) * 1000,
    expiresAt: Date.now() + (Number(j.expires_in) > 0 ? Number(j.expires_in) * 1000 : 9 * 60 * 1000),
    nextPollAt: 0, createdAt: Date.now(),
  };
  states.set(loginId, st);
  log('oauth-vendor', `开始 ${def.name} 设备码登录 ${loginId}`);
  return { ok: true, loginId, vendor: def.id, userCode: st.userCode, verifyUrl: st.verifyUrl, expiresAt: st.expiresAt };
}

// 登录完成：校验 → 拉账号/模型 → 建供应商。
// 网关型（copilot）：exchange 校验订阅（401/403=无订阅），供应商指向本地网关；
// 直连型（qwen）：令牌即标准 OpenAI 兼容 Bearer，供应商直连厂商端点，refresh_token 入台账供续期。
async function finishLogin(st, def, accessToken, extra = {}) {
  try {
    if (def.gateway) await exchangeVendorToken(def, accessToken); // 401/403 → 无订阅
    let account = '';
    if (def.userEndpoint) {
      try {
        const u = await fetch(def.userEndpoint, {
          headers: { authorization: `Bearer ${accessToken}`, accept: 'application/vnd.github+json', 'user-agent': 'WorkDaddy-Lite' },
          signal: AbortSignal.timeout(10000),
        });
        if (u.ok) { const j = await u.json().catch(() => ({})); account = String(j.login || ''); }
      } catch (_) {}
    }
    // 模型目录：能拉真实列表就用真实列表，失败退建议列表
    let modelList = (def.suggest || []).slice();
    try {
      const listUrl = def.modelsEndpoint || (def.backend && def.backend.base + '/models');
      const listHeaders = def.gateway
        ? { ...def.backend.headers, authorization: `Bearer ${accessToken}`, accept: 'application/json' }
        : { authorization: `Bearer ${accessToken}`, accept: 'application/json' };
      const mr = await fetch(listUrl, { headers: listHeaders, signal: AbortSignal.timeout(15000) });
      if (mr.ok) {
        const mj = await mr.json().catch(() => null);
        const arr = (mj && (mj.data || mj.models)) || [];
        const ids = arr.map((m) => (typeof m === 'string' ? m : m && m.id)).filter(Boolean);
        if (ids.length) modelList = ids.slice(0, 60);
      }
    } catch (_) {}
    // upsert：同厂商+同账号已登录过 → 复用 pid 就地刷新（令牌/模型目录/条目），不新建；
    // 不同账号各自一个 provider（多账号并存，magpie 的 provider#slot 语义）
    const existing = models.findVendorProvider(def.id, account);
    const r = await models.addProvider({
      ...(existing ? { pid: existing.pid } : {}),
      name: (def.name || st.vendor) + (account ? ` · ${account}` : ''),
      ...(def.gateway
        ? { gateway: true, ...(def.backend && def.backend.protocol ? { protocol: def.backend.protocol } : {}) }
        : { baseUrl: def.baseUrl }),
      models: modelList,
      auth: {
        type: 'oauth', vendor: def.id, accessToken, account,
        ...(extra.refreshToken ? { refreshToken: extra.refreshToken } : {}),
        ...(extra.expiresAt ? { expiresAt: extra.expiresAt } : {}),
      },
      supportsImages: false, supportsReasoning: true, supportsToolCall: true,
    });
    if (!r.ok) return r;
    st.status = 'success'; st.pid = r.pid; st.account = account || def.name;
    states.set(st.loginId, st);
    log('oauth-vendor', `${def.name} 登录完成 ${account || ''} → ${existing ? '就地更新' : '新建'}供应商 ${r.pid}（${modelList.length} 模型）`);
    return { ok: true, pid: r.pid, account: st.account, updated: !!existing };
  } catch (e) {
    const msg = Number(e.status) === 401 || Number(e.status) === 403
      ? (def.gateway ? '该账号未订阅 Copilot（或无 Copilot 权限）' : '令牌无效或已过期')
      : `登录完成失败：${e.message}`;
    return { ok: false, error: msg };
  }
}

async function poll(loginId) {
  prune();
  const st = states.get(String(loginId || ''));
  if (!st) return { ok: true, status: 'expired' };
  if (st.status === 'success') return { ok: true, status: 'success', pid: st.pid, vendor: st.vendor, account: st.account };
  if (st.status === 'error') return { ok: true, status: 'error', error: st.error };
  if (Date.now() > st.expiresAt) { states.delete(st.loginId); return { ok: true, status: 'expired' }; }
  if (st.mode === 'authcode') return { ok: true, status: 'pending', verifyUrl: st.verifyUrl }; // 等用户粘贴回调码（exchange 推进）
  if (st.mode === 'device' && Date.now() >= (st.nextPollAt || 0)) {
    st.nextPollAt = Date.now() + st.interval;
    const def = vendorDef(st.vendor);
    try {
      const pollParams = { client_id: def.device.clientId, device_code: st.deviceCode, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' };
      if (st.codeVerifier) pollParams.code_verifier = st.codeVerifier;
      const req = deviceRequest(def, pollParams);
      const r = await fetch(def.device.tokenEndpoint, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': req.contentType, 'user-agent': 'WorkDaddy-Lite' },
        body: req.body,
        signal: AbortSignal.timeout(12000),
      });
      const j = await r.json().catch(() => ({}));
      if (j.access_token) {
        const done = await finishLogin(st, def, j.access_token, {
          refreshToken: j.refresh_token || '',
          expiresAt: Number(j.expires_in) > 0 ? Date.now() + Number(j.expires_in) * 1000 : 0,
        });
        if (done.ok) return { ok: true, status: 'success', pid: done.pid, vendor: st.vendor, account: done.account };
        st.status = 'error'; st.error = done.error;
        return { ok: true, status: 'error', error: done.error };
      }
      const err = String(j.error || '');
      if (err === 'slow_down') st.interval += 5000;
      else if (err === 'expired_token') { states.delete(st.loginId); return { ok: true, status: 'expired' }; }
      else if (err && err !== 'authorization_pending') { st.status = 'error'; st.error = `登录失败：${err}`; }
      // authorization_pending / 网络瞬断：保持 pending，下轮再试
    } catch (_) {}
  }
  return { ok: true, status: 'pending', userCode: st.userCode, verifyUrl: st.verifyUrl };
}

// 标准 OAuth refresh_token 续期（直连厂商，如 qwen）。4xx 由调用方标记 lapsed。
async function refreshVendorTokens(p) {
  const def = vendorDef(p.auth.vendor);
  const cfg = def && def.refresh ? (def.authcode || def.device) : null;
  if (!cfg) throw new Error('该厂商不支持令牌续期');
  if (!p.auth.refreshToken) throw new Error('缺少 refresh_token（重新登录一次即可）');
  const params = { client_id: cfg.clientId, refresh_token: p.auth.refreshToken, grant_type: 'refresh_token' };
  const json = !!cfg.json;
  const r = await fetch(cfg.tokenEndpoint, {
    method: 'POST',
    headers: Object.assign({ accept: 'application/json', 'user-agent': 'WorkDaddy-Lite' }, json ? { 'content-type': 'application/json' } : { 'content-type': 'application/x-www-form-urlencoded' }, cfg.extraHeaders || {}),
    body: json ? JSON.stringify(params) : String(new URLSearchParams(params)),
    signal: AbortSignal.timeout(15000),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) { const e = new Error(`令牌续期 HTTP ${r.status}`); e.status = r.status; throw e; }
  return {
    accessToken: j.access_token,
    refreshToken: j.refresh_token || p.auth.refreshToken,
    expiresAt: Number(j.expires_in) > 0 ? Date.now() + Number(j.expires_in) * 1000 : 0,
  };
}

// 授权码通道（Claude）：用户粘贴回调页的 code（支持 "code#state" 整段），换令牌 → 建供应商
async function exchange({ loginId, code } = {}) {
  prune();
  const st = states.get(String(loginId || ''));
  if (!st || st.mode !== 'authcode') return { ok: false, error: '登录会话不存在或已过期，请重新开始登录' };
  if (st.status === 'success') return { ok: true, status: 'success', pid: st.pid, vendor: st.vendor, account: st.account };
  const def = vendorDef(st.vendor);
  const cfg = def.authcode;
  let raw = String(code || '').trim();
  // 支持 "code#state" 整段粘贴：取 code，并校验 state（防错行）
  const hash = raw.indexOf('#');
  if (hash !== -1) {
    const pastedState = raw.slice(hash + 1).trim();
    if (pastedState && st.authState && pastedState !== st.authState) return { ok: false, error: 'state 不匹配，请重新发起登录' };
    raw = raw.slice(0, hash).trim();
  }
  if (!raw) return { ok: false, error: '缺少授权码' };
  const body = {
    grant_type: 'authorization_code',
    code: raw,
    client_id: cfg.clientId,
    redirect_uri: cfg.redirectUri,
    code_verifier: st.codeVerifier,
  };
  try {
    const r = await fetch(cfg.tokenEndpoint, {
      method: 'POST',
      headers: Object.assign({ accept: 'application/json', 'content-type': 'application/json', 'user-agent': 'WorkDaddy-Lite' }, cfg.extraHeaders || {}),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.access_token) {
      const msg = String(j.error_description || j.error || j.message || '').slice(0, 140);
      return { ok: false, error: `换令牌失败：HTTP ${r.status} ${msg}` };
    }
    const done = await finishLogin(st, def, j.access_token, {
      refreshToken: j.refresh_token || '',
      expiresAt: Number(j.expires_in) > 0 ? Date.now() + Number(j.expires_in) * 1000 : 0,
    });
    if (done.ok) return { ok: true, status: 'success', pid: done.pid, vendor: st.vendor, account: done.account };
    st.status = 'error'; st.error = done.error;
    return done;
  } catch (e) {
    return { ok: false, error: `换令牌失败：${e.message}` };
  }
}

// 手贴令牌通道：用户从别处拿到 GitHub token（需含 copilot 权限）直接建供应商——复用登录完成的校验/建商逻辑
async function paste({ vendor, token } = {}) {
  const def = vendorDef(vendor);
  if (!def) return { ok: false, error: `未支持的厂商「${String(vendor || '')}」（当前支持：${Object.keys(VENDOR_DEFS).join('/')}）` };
  token = String(token || '').trim();
  if (!token) return { ok: false, error: '缺少令牌' };
  return finishLogin({ vendor: def.id }, def, token);
}

function cancel(loginId) {
  const st = states.get(String(loginId || ''));
  if (st) states.delete(st.loginId);
  return { ok: true };
}

function status() {
  prune();
  return {
    ok: true,
    vendors: publicDefs(),
    logins: [...states.values()].map((s) => ({ loginId: s.loginId, vendor: s.vendor, status: s.status, account: s.account || '', pid: s.pid || '' })),
  };
}

module.exports = { start, poll, paste, exchange, cancel, status, vendorDef, publicDefs, exchangeVendorToken, refreshVendorTokens, VENDOR_DEFS };
