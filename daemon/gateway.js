'use strict';
// gateway.js —— 本地透传/转换网关：WorkBuddy 自定义模型条目（url 指向 daemon）→ 厂商后端。
// 两类供应商：
//   ① 厂商登录型（auth.type='oauth'，vendor def gateway:true）：短时令牌懒刷新 + 专有头（copilot），
//      上游协议由 def.backend.protocol 声明（缺省 openai 直透）。
//   ② 令牌型（auth.type='token'）：用户自己的上游 key（存台账 auth.accessToken），p.protocol='anthropic'
//      时做 OpenAI chat/completions ↔ Anthropic messages 协议转换（protocol.js），其余直透。
// 对 WorkBuddy 始终是纯 OpenAI chat/completions 形状：
//   POST /wdgw/<pid>/v1/chat/completions   GET /wdgw/<pid>/v1/models（/v1 可省）
// 安全：仅 127.0.0.1 监听（server.js 已保证）；路径级鉴权 = 该 provider 台账 apiKey（Bearer，随机网关 key）。
const { Readable } = require('node:stream');
const { log } = require('./core.js');
const models = require('./models.js');
const oauthVendor = require('./oauth-vendor.js');
const protocol = require('./protocol.js');

const BODY_LIMIT = 64 * 1024 * 1024; // 与 magpie 同量级的请求体上限

// ---- 短时令牌缓存：pid → { token, expiresAt, inflight }（厂商登录型专用） ----
const tokenCache = new Map();

async function vendorToken(p, opts = {}) {
  const def0 = oauthVendor.vendorDef(p.auth.vendor);
  if (def0 && def0.refresh) return refreshGrantToken(p, def0, opts); // refreshGrant 型（claude）：令牌在台账，过期刷并回写
  const cached = tokenCache.get(p.pid);
  const fresh = cached && cached.token && cached.expiresAt > Date.now() + 120000;
  if (!opts.force && fresh) return cached.token;
  if (cached && cached.inflight && (!opts.force || cached.beganAt > Date.now() - 15000)) return cached.inflight;
  const def = oauthVendor.vendorDef(p.auth.vendor);
  const beganAt = Date.now();
  const inflight = (async () => {
    const t = await oauthVendor.exchangeVendorToken(def, p.auth.accessToken);
    tokenCache.set(p.pid, { token: t.token, expiresAt: t.expiresAt });
    return t.token;
  })();
  if (cached) { cached.inflight = inflight; cached.beganAt = beganAt; }
  else tokenCache.set(p.pid, { inflight, beganAt });
  try { return await inflight; }
  finally { const c = tokenCache.get(p.pid); if (c && c.inflight === inflight) { c.inflight = null; } }
}

// refreshGrant 型令牌（claude 等）：台账 auth.accessToken 为现行令牌；过期/强制时用 refresh_token 换新并回写台账
// （refreshProviderToken 有网关守卫：只更新 auth，不动条目的网关 key）
async function refreshGrantToken(p, def, opts = {}) {
  const cached = tokenCache.get(p.pid);
  const fresh = cached && cached.token && cached.expiresAt > Date.now() + 120000;
  if (!opts.force && fresh) return cached.token;
  // daemon 重启后缓存为空：台账令牌仍新鲜就直接用
  if (!opts.force && p.auth.accessToken && Number(p.auth.expiresAt) > Date.now() + 120000) {
    tokenCache.set(p.pid, { token: p.auth.accessToken, expiresAt: Number(p.auth.expiresAt) });
    return p.auth.accessToken;
  }
  const t = await oauthVendor.refreshVendorTokens(p);
  const r = await models.refreshProviderToken(p.pid, t);
  if (!r.ok) throw new Error(r.error || '令牌续期回写失败');
  tokenCache.set(p.pid, { token: t.accessToken, expiresAt: t.expiresAt || 0 });
  return t.accessToken;
}

function sendJson(res, code, obj) {
  if (res.headersSent) { try { res.end(); } catch (_) {} return; }
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function readBodyRaw(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let n = 0;
    req.on('data', (c) => {
      n += c.length;
      if (n > limit) { reject(new Error('payload_too_large')); try { req.destroy(); } catch (_) {} return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(chunks.length ? Buffer.concat(chunks) : undefined));
    req.on('error', reject);
  });
}

function safeParseOrRaw(s) {
  try { return JSON.parse(s); } catch (_) { return { error: { message: String(s).slice(0, 300) } }; }
}

// 请求头薄清理：透传 content-type/accept，剥离 hop-by-hop 与鉴权类（鉴权按协议重建）
function cleanRequestHeaders(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    const kl = k.toLowerCase();
    if (['host', 'connection', 'authorization', 'x-api-key', 'content-length', 'transfer-encoding', 'accept-encoding', 'keep-alive', 'origin', 'referer', 'anthropic-version'].includes(kl)) continue;
    out[kl] = Array.isArray(v) ? v.join(', ') : v;
  }
  return out;
}

// OpenAI 客户端路径 → 上游路径；返回 null = 该协议不支持此路径
function mapPath(proto, rest) {
  if (proto !== 'anthropic') return rest; // openai 形状直透
  if (/^\/chat\/completions$/.test(rest)) return '/v1/messages';
  if (/^\/models$/.test(rest)) return '/v1/models';
  if (/^\/completions$/.test(rest) || /^\/responses$/.test(rest)) return null;
  return rest;
}

async function handle(req, res, url) {
  try {
    const m = /^\/wdgw\/([A-Za-z0-9]+)(\/.*)$/.exec(url.pathname);
    if (!m) return sendJson(res, 404, { error: 'not_found' });
    const pid = m[1];
    const rest = m[2].replace(/^\/v1(?=\/)/, ''); // /v1/chat/completions 与 /chat/completions 等价
    const p = models.managedRead().providers[pid];
    if (!p || !p.auth) return sendJson(res, 404, { error: 'provider_not_found' });
    const isVendor = p.auth.type === 'oauth';
    let def = null;
    if (isVendor) {
      def = oauthVendor.vendorDef(p.auth.vendor);
      if (!def || !def.gateway || !def.backend) return sendJson(res, 404, { error: 'vendor_not_gateway' });
    }
    // 鉴权：Bearer = 台账 apiKey（即官方 models.json 条目里的那把网关 key）
    const bt = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || ''));
    const key = bt && bt[1].trim();
    if (!key || key !== p.apiKey) return sendJson(res, 401, { error: 'unauthorized' });

    // 协议与上游地址：令牌型用 p.protocol/p.upstreamBase，厂商登录型用 def.backend
    const proto = p.protocol === 'anthropic' ? 'anthropic'
      : (def && def.backend && def.backend.protocol) || 'openai';
    const base = (def && def.backend && def.backend.base) || p.upstreamBase;
    if (!base || !/^https?:\/\//i.test(String(base))) return sendJson(res, 404, { error: 'no_upstream' });
    const upPath = mapPath(proto, rest);
    if (!upPath) return sendJson(res, 400, { error: 'unsupported_protocol_path' });
    const upstream = String(base).replace(/\/+$/, '') + upPath;
    const isChat = /^\/chat\/completions$/.test(rest);

    // 协议转换分支：anthropic 的 chat 请求要先看 body 才能构造上游请求
    let body = null;
    let converted = null; // { openaiBody, anthBody, upstreamModel }
    if (proto === 'anthropic' && isChat && req.method === 'POST') {
      try { body = await readBodyRaw(req, BODY_LIMIT); }
      catch (e) { return sendJson(res, e.message === 'payload_too_large' ? 413 : 400, { error: e.message }); }
      let openaiBody;
      try { openaiBody = JSON.parse(body.toString('utf8') || '{}'); }
      catch (_) { return sendJson(res, 400, { error: 'invalid_json' }); }
      const upstreamModel = protocol.resolveUpstreamModel(p, openaiBody.model);
      converted = { openaiBody, anthBody: protocol.chatToAnthropic(openaiBody, upstreamModel), upstreamModel };
      body = Buffer.from(JSON.stringify(converted.anthBody));
    } else if (req.method !== 'GET' && req.method !== 'HEAD') {
      try { body = await readBodyRaw(req, BODY_LIMIT); }
      catch (e) { return sendJson(res, e.message === 'payload_too_large' ? 413 : 400, { error: e.message }); }
    }

    const ac = new AbortController();
    let done = false;
    res.on('close', () => { if (!done) ac.abort(new Error('client_disconnected')); });

    // 上游令牌与鉴权头：anthropic 协议按 authMode（x-api-key=API key / bearer=OAuth 令牌，均带版本头）；
    // openai 协议 Bearer + 厂商专有头
    let token = isVendor ? await vendorToken(p) : p.auth.accessToken;
    const vendorHeaders = (def && def.backend && def.backend.headers) || {};
    const authMode = (def && def.backend && def.backend.authMode) || (proto === 'anthropic' ? 'x-api-key' : 'bearer');
    const anthropicAuth = authMode === 'bearer'
      ? { authorization: `Bearer ${String(token)}`, 'anthropic-version': protocol.ANTHROPIC_VERSION }
      : { 'x-api-key': String(token), 'anthropic-version': protocol.ANTHROPIC_VERSION };
    const authHeaders = proto === 'anthropic'
      ? Object.assign(anthropicAuth, vendorHeaders)
      : Object.assign({ authorization: `Bearer ${String(token)}` }, vendorHeaders);
    const baseHeaders = Object.assign(cleanRequestHeaders(req.headers), authHeaders);

    const go = () => fetch(upstream, {
      method: req.method,
      headers: baseHeaders,
      body,
      signal: ac.signal,
      redirect: 'manual',
    });

    let r = await go();
    if (r.status === 401 && isVendor && !ac.signal.aborted) {
      try { await r.body?.cancel(); } catch (_) {}
      token = await vendorToken(p, { force: true }); // 厂商令牌中途过期：强刷一次再试
      if (proto === 'anthropic' && authMode !== 'bearer') baseHeaders['x-api-key'] = String(token);
      else baseHeaders.authorization = `Bearer ${String(token)}`;
      r = await go();
    }

    // 错误：Anthropic 错误形状 → OpenAI 错误形状（HTTP 状态保持）
    if (r.status >= 400) {
      const ct = String(r.headers.get('content-type') || '');
      const raw = await r.text().catch(() => '');
      let out = safeParseOrRaw(raw);
      if (proto === 'anthropic' && ct.includes('json') && out && out.type === 'error') {
        out = protocol.anthropicErrorToChat(out);
      }
      done = true;
      sendJson(res, r.status, out);
      log('gateway', `上游 ${r.status} ${pid}${upPath}`);
      return;
    }

    // anthropic chat 成功响应：流式 → SSE 逐事件转译；非流式 → JSON 转换
    if (proto === 'anthropic' && isChat && converted) {
      const ct = String(r.headers.get('content-type') || '');
      if (converted.anthBody.stream === true || ct.includes('event-stream')) {
        done = true;
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
        await new Promise((resolve, reject) => {
          const stream = protocol.transformAnthropicSSE(r.body, converted.upstreamModel);
          stream.on('error', reject);
          res.on('error', reject);
          stream.on('end', resolve);
          stream.pipe(res);
        });
        return;
      }
      const j = await r.json().catch(() => null);
      const out = j ? protocol.anthropicToChat(j, converted.upstreamModel) : { error: { message: '上游响应解析失败', type: 'bad_upstream' } };
      done = true;
      return sendJson(res, j ? 200 : 502, out);
    }

    // 直透（openai 协议 / anthropic 的 /models 等）
    const headers = {};
    r.headers.forEach((v, k) => {
      const kl = k.toLowerCase();
      // content-encoding/length 剥掉：fetch 已自动解压，流式长度未知
      if (['content-length', 'content-encoding', 'transfer-encoding', 'connection', 'keep-alive'].includes(kl)) return;
      headers[kl] = v;
    });
    done = true;
    res.writeHead(r.status, headers);
    if (!r.body) return res.end();
    await new Promise((resolve, reject) => {
      const stream = Readable.fromWeb(r.body);
      stream.on('error', reject);
      res.on('error', reject);
      stream.on('end', resolve);
      stream.pipe(res);
    });
    if (r.status >= 400) log('gateway', `上游 ${r.status} ${pid}${rest}`);
  } catch (e) {
    if (String(e.cause || e.message || '').includes('client_disconnected')) { try { res.destroy(); } catch (_) {} return; }
    log('gateway', `转发异常: ${e.message}`);
    sendJson(res, 502, { error: 'upstream_error', message: String(e.message).slice(0, 160) });
  }
}

// ---- 定时保活（scheduler Pro 门调用）：临期预刷新 + 失效标记 ----
// 厂商登录 token 本身长期有效；真正短命的是厂商 API 令牌——提前换好，用户发消息零等待。
// 令牌型供应商（静态 key）无续期需求，不在本函数范围。
async function keepalive() {
  const managed = models.managedRead();
  const targets = Object.values(managed.providers).filter((p) => p.auth && p.auth.type === 'oauth' && p.inject !== false);
  if (!targets.length) return { ok: true, checked: 0 };
  let okN = 0, lapsed = 0;
  let dirty = false;
  for (const p of targets) {
    const def = oauthVendor.vendorDef(p.auth.vendor);
    try {
      if (def && def.refresh) {
        // refresh 型：直连厂商（qwen）与网关型（claude）统一——临期（<1h）才刷；
        // refreshProviderToken 内部按 gateway 守卫：直连同步条目 apiKey，网关型只更新 auth
        if (!p.auth.expiresAt || p.auth.expiresAt - Date.now() < 3600 * 1000) {
          const t = await oauthVendor.refreshVendorTokens(p);
          const r = await models.refreshProviderToken(p.pid, t);
          if (!r.ok) throw new Error(r.error || '续期回写失败');
        }
        p.auth.lastOkAt = Date.now();
        dirty = true;
        okN++;
      } else {
        const token = await vendorToken(p, { force: true });
        if (p.auth.lapsedAt) { delete p.auth.lapsedAt; dirty = true; }
        p.auth.lastOkAt = Date.now();
        p.auth.tokenExpiresAt = tokenCache.get(p.pid)?.expiresAt || null;
        dirty = true;
        okN++;
      }
    } catch (e) {
      const fatal = Number(e.status) === 401 || Number(e.status) === 403;
      if (fatal) { p.auth.lapsedAt = Date.now(); dirty = true; lapsed++; log('gateway', `供应商 ${p.name} 令牌已失效（需重新登录）`); }
      // 网络类错误不标记失效，下一拍再试
    }
  }
  if (dirty) models.managedWrite(managed);
  return { ok: true, checked: targets.length, okCount: okN, lapsed };
}

module.exports = { handle, keepalive, vendorToken };
