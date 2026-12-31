'use strict';
// server.js —— 本地 HTTP API：仅监听 127.0.0.1；X-WorkDaddy-Token 鉴权（/api/status 公开且只含非敏感状态）。
// 安全边界：响应永不包含令牌/凭据内容；CORS 仅回显白名单来源。
// 路由实现见 routes.js（扩展路由表）/ core-routes.js（核心内联路由）/ console-page.js（控制台页）。
const http = require('node:http');
const { log } = require('./core.js');
const license = require('./license.js');
const { EXT_ROUTES } = require('./routes.js');
const { serveConsole } = require('./console-page.js');
const handleCoreRoutes = require('./core-routes.js');

const ORIGIN_RE = /^(file:|null$)|^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$|(\.|^)(workbuddy|codebuddy)\.(cn|ai)$/i;
// 防 DNS rebinding：仅接受回环 Host（攻击域解析到 127.0.0.1 时 Host 仍是攻击域）
const LOOPBACK_HOST_RE = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;
// 仅本机页面（状态页 / CLI）可免 token 调用的端点：拒绝第三方 Origin（含 sandbox iframe 的 "null" 与 file:）
const LOOPBACK_ORIGIN_RE = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;

function createServer({ port, token, handlers }) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${port}`);
    const p = url.pathname;
    const origin = String(req.headers.origin || '');

    const json = (code, obj) => {
      const body = JSON.stringify(obj);
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(body);
    };
    const host = String(req.headers.host || '');
    if (host && !LOOPBACK_HOST_RE.test(host)) return json(403, { ok: false, error: '非法 Host（仅允许回环访问）' });

    // CORS：仅白名单来源回显（file:// 页面 Origin 可能为 "null" 或 file://…）
    if (origin && ORIGIN_RE.test(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Headers', 'X-WorkDaddy-Token, Content-Type');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Vary', 'Origin');
    }
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

    // 模型网关透传（公开路径，无 X-WorkDaddy-Token——调用方是 WorkBuddy 客户端自己）：
    // /wdgw/<pid>/v1/chat/completions；鉴权在 gateway.js 内做（Bearer = 该 provider 台账网关 key）
    if (p.startsWith('/wdgw/')) {
      try { await handlers.gatewayProxy(req, res, url); }
      catch (e) {
        if (!res.headersSent) { res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ error: 'gateway_error' })); }
      }
      return;
    }
    // /api/client/relaunch 仅 loopback 可达且不返回凭据：面板消失时用户仍需从状态页一键恢复注入
    const needToken = !(p === '/api/status' || p === '/api/ping' || p === '/console' || p === '/api/summary' || p === '/api/client/relaunch' || p.startsWith('/wdgw/'));
    let tokenOk = false;
    if (needToken) {
      const sup = Buffer.from(String(req.headers['x-workdaddy-token'] || ''));
      const exp = Buffer.from(String(token));
      if (sup.length !== exp.length || !timingSafeEqual(sup, exp)) return json(401, { ok: false, error: '未授权' });
      tokenOk = true;
    }
    // 免 token 端点的来源门（不依赖 CORS：sandbox iframe 的 Origin 为 "null"、file: 页面亦不信任）
    if (p === '/api/summary' && origin && !LOOPBACK_ORIGIN_RE.test(origin)) return json(403, { ok: false, error: '仅允许本机状态页读取' });
    if (p === '/api/client/relaunch' && !tokenOk && origin && !LOOPBACK_ORIGIN_RE.test(origin)) return json(403, { ok: false, error: '仅允许本机来源触发恢复' });

    try {
      // ---- 授权门（分发器单点）：未激活时拦截 Pro 路径与实例代理（清单见 license.js PRO_PATHS） ----
      // 明确的结构化错误码供面板/CLI 识别；文案给出获取路径，不做任何恐吓式提示
      if (license.isProPath(req.method, p)) {
        return json(403, { ok: false, code: 'LICENSE_REQUIRED', feature: p, error: '此能力需激活后使用：关注公众号「科技毒瘤君」回复关键词获取验证码（面板账号页可激活）' });
      }
      await handleCoreRoutes({ req, res, url, p, json, readBody, handlers });
      if (res.headersSent) return;
      // ---- 扩展能力路由（表驱动：METHOD 路径 → handlers 方法名；GET 取 query，POST 取 JSON body） ----
      const ext = EXT_ROUTES.find((r) => r[0] === req.method && r[1] === p);
      if (ext) {
        const fn = handlers[ext[2]];
        if (typeof fn !== 'function') return json(501, { ok: false, error: '该能力未接线: ' + ext[2] });
        let params = {};
        if (req.method === 'GET') { for (const [k, v] of url.searchParams.entries()) params[k] = v; }
        else {
          const raw = await readBody(req, 64 * 1024).catch(() => '');
          if (raw) { try { params = JSON.parse(raw) || {}; } catch (_) { params = {}; } }
        }
        const r = (ext[3] ? await fn(params[ext[3]], res) : await fn(params, res));
        const code = r && r.ok === false ? 400 : 200;
        return json(code, r && typeof r === 'object' ? r : { ok: !!r, result: r });
      }

      if (req.method === 'GET' && (p === '/console' || p === '/console/')) return serveConsole(res);
      return json(404, { ok: false, error: 'not found' });
    } catch (e) {
      if (e && e.statusCode === 413) return json(413, { ok: false, error: '请求体过大' });
      log('api', `处理失败 ${p}: ${e.message}`);
      return json(500, { ok: false, error: '内部错误' });
    }
  });
  return server;
}

function timingSafeEqual(a, b) {
  let diff = a.length ^ b.length;
  for (let i = 0; i < a.length && i < b.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        const err = new Error('请求体过大'); err.statusCode = 413;
        reject(err);
        req.removeAllListeners('data');
        req.resume(); // 丢弃剩余请求体，保持连接可读以便回 413
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
module.exports = { createServer, EXT_ROUTES };
