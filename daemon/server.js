'use strict';
// server.js —— 本地 HTTP API：仅监听 127.0.0.1；X-WorkDaddy-Token 鉴权（/api/status 公开且只含非敏感状态）。
// 安全边界：响应永不包含令牌/凭据内容；CORS 仅回显白名单来源。
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DATA_DIR, log, nowStr } = require('./core.js');
const license = require('./license.js');

// 扩展路由表：[方法, 路径, handler 名, 可选参数提取键]
const EXT_ROUTES = [
  ['POST', '/api/switch/poll', 'switchPoll'],
  ['GET', '/api/capabilities', 'capabilities'],
  ['GET', '/api/license/status', 'licenseStatus'],
  ['POST', '/api/license/activate', 'licenseActivate'],
  ['POST', '/api/license/clear', 'licenseClear'],
  ['GET', '/api/token/keepalive', 'tokenKeepaliveStatus'],
  ['POST', '/api/token/keepalive/run', 'tokenKeepaliveRun'],
  ['POST', '/api/growth/keepalive', 'growthKeepalive'],
  ['GET', '/api/growth/keepalive/status', 'growthKeepaliveStatus'],
  ['POST', '/api/growth/action', 'growthAction'],
  ['GET', '/api/credits/expiry', 'creditsExpiry'],
  ['GET', '/api/credit-ledger', 'creditLedger'],
  ['GET', '/api/upstream-watch', 'upstreamWatchStatus'],
  ['POST', '/api/upstream-watch/run', 'upstreamWatchRun'],
  ['POST', '/api/accounts/skip-tasks', 'accountsSetSkipTasks'],
  ['GET', '/api/usage', 'usageReport'],
  ['POST', '/api/usage/sync', 'usageSync'],
  ['GET', '/api/free-quota', 'freeQuota'],
  ['GET', '/api/free-quota/catalog', 'freeQuotaCatalog'],
  ['POST', '/api/free-quota/refresh', 'freeQuota'],
  ['GET', '/api/session/anchors', 'sessionAnchors', 'id'],
  ['POST', '/api/session/fork', 'sessionFork'],
  ['GET', '/api/session/inspect', 'sessionInspect'],
  ['POST', '/api/session/repair', 'sessionRepair'],
  ['POST', '/api/session/cwd-repair', 'cwdRepair'],
  ['GET', '/api/session/dirty', 'dirtyList', 'uid'],
  ['GET', '/api/pins', 'pinsState'],
  ['POST', '/api/pins/sync', 'pinsSync'],
  ['GET', '/api/housekeeping', 'housekeepingScan'],
  ['POST', '/api/housekeeping/prune', 'housekeepingPrune'],
  ['GET', '/api/ratelimit', 'rateLimitList'],
  ['POST', '/api/ratelimit/report', 'rateLimitReport'],
  ['POST', '/api/ratelimit/clear', 'rateLimitClear'],
  ['GET', '/api/sleep-mode', 'sleepStatus'],
  ['POST', '/api/sleep-mode', 'sleepSet'],
  ['POST', '/api/sleep-now', 'sleepNow'],
  ['GET', '/api/autostart', 'autostartStatus'],
  ['POST', '/api/autostart', 'autostartSet'],
  ['GET', '/api/update/status', 'updateStatus'],
  ['POST', '/api/update/config', 'updaterConfig'],
  ['POST', '/api/update/check', 'updateCheck'],
  ['POST', '/api/update/download', 'updateDownload'],
  ['POST', '/api/update/apply', 'updateApply'],
  ['POST', '/api/update/rollback', 'updateRollback'],
  ['GET', '/api/release/status', 'releaseStatus'],
  ['POST', '/api/release/check', 'releaseCheck'],
  ['POST', '/api/release/apply', 'releaseApply'],
  ['GET', '/api/apps', 'discoveredApps'],
  ['POST', '/api/apps/target', 'setAppTarget'],
  ['GET', '/api/persona', 'personaInfo'],
  ['POST', '/api/persona/config', 'personaConfig'],
  ['POST', '/api/persona/capture', 'personaCapture', 'id'],
  ['POST', '/api/persona/restore', 'personaRestore', 'id'],
  ['POST', '/api/doctor', 'doctorRun'],
  ['POST', '/api/doctor/export', 'doctorExport'],
  ['GET', '/api/todo', 'todo'],
  ['GET', '/api/groups', 'groupsList'],
  ['POST', '/api/groups/create', 'groupsCreate'],
  ['POST', '/api/groups/update', 'groupsUpdate'],
  ['POST', '/api/groups/remove', 'groupsRemove'],
  ['POST', '/api/groups/active', 'groupsActive'],
  ['POST', '/api/groups/account', 'groupsSetAccount'],
  ['GET', '/api/trash', 'trashList'],
  ['POST', '/api/trash/restore', 'trashRestore'],
  ['POST', '/api/trash/purge', 'trashPurge'],
  ['POST', '/api/trash/empty', 'trashEmpty'],
  ['GET', '/api/config-pack/export', 'configPackExport'],
  ['POST', '/api/config-pack/import', 'configPackImport'],
  ['GET', '/api/select', 'selectStatus'],
  ['POST', '/api/select/pick', 'selectPick'],
  ['POST', '/api/select/cooldown', 'selectCooldown'],
  ['POST', '/api/select/clear', 'selectClear'],
  ['POST', '/api/select/pause', 'selectPause'],
  ['GET', '/api/verify/checkin', 'verifyCheckin', 'id'],
  ['GET', '/api/session/links', 'sessionLinks'],
  ['GET', '/api/session/compare', 'sessionCompare', 'rootId'],
  ['POST', '/api/session/sync', 'sessionSync'],
  ['POST', '/api/session/links/cleanup', 'sessionLinksCleanup'],
  ['POST', '/api/growth/plus', 'growthPlus'],
  ['POST', '/api/growth/activity', 'growthActivity'],
  ['POST', '/api/growth/nightowl', 'growthNightOwl'],
  ['POST', '/api/client/relaunch', 'clientRelaunch'],
];

const ORIGIN_RE = /^(file:|null$)|^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$|(\.|^)(workbuddy|codebuddy)\.(cn|ai)$/i;

function createServer({ port, token, handlers }) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${port}`);
    const p = url.pathname;
    const origin = String(req.headers.origin || '');

    // CORS：仅白名单来源回显（file:// 页面 Origin 可能为 "null" 或 file://…）
    if (origin && ORIGIN_RE.test(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Headers', 'X-WorkDaddy-Token, Content-Type');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Vary', 'Origin');
    }
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

    const json = (code, obj) => {
      const body = JSON.stringify(obj);
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(body);
    };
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
    if (needToken) {
      const sup = Buffer.from(String(req.headers['x-workdaddy-token'] || ''));
      const exp = Buffer.from(String(token));
      if (sup.length !== exp.length || !timingSafeEqual(sup, exp)) return json(401, { ok: false, error: '未授权' });
    }

    try {
      // ---- 授权门（分发器单点）：未激活时拦截 Pro 路径与实例代理（清单见 license.js PRO_PATHS） ----
      // 明确的结构化错误码供面板/CLI 识别；文案给出获取路径，不做任何恐吓式提示
      if (license.isProPath(req.method, p)) {
        return json(403, { ok: false, code: 'LICENSE_REQUIRED', feature: p, error: '此能力需激活后使用：关注公众号「科技毒瘤君」回复关键词获取验证码（面板账号页可激活）' });
      }
      if (req.method === 'GET' && p === '/api/status') return json(200, await handlers.status());
      // 轻量存活探针（watchdog 使用；无敏感信息）；与业务接口 /api/health?id= 区分
      // switchRunning：切换事务进行中（watchdog 见此标记则放宽强杀阈值，避免误杀切换中的 daemon）
      if (req.method === 'GET' && p === '/api/ping') return json(200, { ok: true, pid: process.pid, uptime: Math.round(process.uptime()), switchRunning: !!(handlers.switchRunning && handlers.switchRunning()) });
      // 控制台只读汇总（公开、不含任何凭据；操作类端点仍需 token）
      if (req.method === 'GET' && p === '/api/summary') return json(200, await handlers.summary());
      if (req.method === 'GET' && p === '/api/accounts') return json(200, { ok: true, ...(await handlers.accounts()) });
      if (req.method === 'POST' && p === '/api/backup') { const r = await handlers.backup(); return json(r ? 200 : 500, { ok: !!r, ...(r || { ok: false, error: '无可备份的登录文件（客户端尚未登录或文件不可读）' }) }); }
      if (req.method === 'POST' && p === '/api/switch') {
        const body = await readBody(req, 64 * 1024);
        let id = ''; try { id = String(JSON.parse(body).id || ''); } catch (_) {}
        if (!id) return json(400, { ok: false, error: '缺少账号 id' });
        const r = await handlers.switchStart(id);
        return json(r.ok ? 200 : 400, r);
      }
      if (req.method === 'POST' && p === '/api/inject') { const r = await handlers.inject(); return json(200, { ok: !!r }); }
      if (req.method === 'POST' && p === '/api/open-console') { handlers.openConsole(); return json(200, { ok: true }); }
      if (req.method === 'POST' && p === '/api/open-url') {
        const body = await readBody(req, 4096);
        let url = ''; try { url = String(JSON.parse(body || '{}').url || ''); } catch (_) {}
        const r = handlers.openUrl(url);
        return json(r.ok ? 200 : 400, r);
      }
      if (req.method === 'POST' && p === '/api/oauth/start') { const r = await handlers.oauthStart(); return json(200, { ok: true, ...r }); }
      if (req.method === 'GET' && p === '/api/oauth/poll') return json(200, await handlers.oauthPoll(url.searchParams.get('loginId') || ''));
      if (req.method === 'POST' && p === '/api/checkin') {
        const body = await readBody(req, 4096);
        let id = ''; try { id = String(JSON.parse(body || '{}').id || ''); } catch (_) {}
        return json(200, await handlers.checkin(id));
      }
      if (req.method === 'GET' && p === '/api/checkin/status') return json(200, await handlers.checkinStatus());
      if (req.method === 'POST' && p === '/api/accounts/delete') {
        const body = await readBody(req, 4096);
        let id = '', permanent = false;
        try { const j = JSON.parse(body || '{}'); id = String(j.id || ''); permanent = j.permanent === true; } catch (_) {}
        if (!id) return json(400, { ok: false, error: '缺少账号 id' });
        return json(200, handlers.deleteAccount(id, { permanent }));
      }
      if (req.method === 'POST' && p === '/api/accounts/note') {
        const body = await readBody(req, 4096);
        let id = '', note = '';
        try { const j = JSON.parse(body || '{}'); id = String(j.id || ''); note = String(j.note || '').slice(0, 2000); } catch (_) {}
        if (!id) return json(400, { ok: false, error: '缺少账号 id' });
        return json(200, handlers.accountNote(id, note));
      }
      if (req.method === 'POST' && p === '/api/accounts/flags') {
        const body = await readBody(req, 4096);
        let id = '', patch = {};
        try { const j = JSON.parse(body || '{}'); id = String(j.id || ''); patch = j; } catch (_) {}
        if (!id) return json(400, { ok: false, error: '缺少账号 id' });
        const p2 = {};
        if (typeof patch.enabled === 'boolean') p2.disabled = !patch.enabled;
        if (typeof patch.sticky === 'boolean') p2.sticky = patch.sticky;
        return json(200, handlers.flags(id, p2));
      }

      // ---- 健康巡检 / 成长 ----
      if (req.method === 'GET' && p === '/api/health') {
        const id = url.searchParams.get('id') || '';
        const refresh = url.searchParams.get('refresh') === '1';
        const r = await handlers.health(id, { refresh });
        return json(200, r);
      }
      if (req.method === 'GET' && p === '/api/growth') {
        const refresh = url.searchParams.get('refresh') === '1';
        return json(200, await handlers.growthAll(refresh));
      }

      // ---- 成长领奖 ----
      if (req.method === 'POST' && (p === '/api/growth/claim' || p === '/api/growth/redeem' || p === '/api/growth/makeup')) {
        const body = await readBody(req, 4096);
        let j = {}; try { j = JSON.parse(body || '{}'); } catch (_) {}
        const r = p.endsWith('/claim') ? await handlers.growthClaim(j)
          : p.endsWith('/redeem') ? await handlers.growthRedeem(j)
          : await handlers.growthMakeup(j);
        return json(200, r);
      }
      if (req.method === 'POST' && p === '/api/growth/sweep') {
        const body = await readBody(req, 4096);
        let j = {}; try { j = JSON.parse(body || '{}'); } catch (_) {}
        return json(200, await handlers.growthSweep(j));
      }

      // ---- 自动签到调度器 ----
      if (req.method === 'GET' && p === '/api/scheduler') return json(200, handlers.schedulerStatus());
      if (req.method === 'POST' && p === '/api/scheduler/toggle') {
        const body = await readBody(req, 4096);
        let enabled = true; try { enabled = JSON.parse(body || '{}').enabled === true; } catch (_) {}
        return json(200, handlers.schedulerToggle(enabled));
      }
      if (req.method === 'POST' && p === '/api/scheduler/run') return json(200, await handlers.schedulerRun());

      // ---- 会话保留 ----
      if (req.method === 'GET' && p === '/api/keep') return json(200, handlers.keepInfo());
      if (req.method === 'GET' && p === '/api/keep/cleanup') {
        const dry = url.searchParams.get('dry') !== '0';
        return json(200, handlers.keepCleanup({ targetUid: url.searchParams.get('target') || null, dryRun: dry }));
      }
      if (req.method === 'POST' && p === '/api/keep/cleanup') {
        const body = await readBody(req, 4096);
        let j = {}; try { j = JSON.parse(body || '{}'); } catch (_) {}
        // confirm 门槛在 handler 内统一执行（缺省预览）
        return json(200, await handlers.keepCleanup({ targetUid: j.targetUid || null, dryRun: j.dryRun === true, confirm: j.confirm === true }));
      }
      if (req.method === 'POST' && p === '/api/keep/run') {
        const body = await readBody(req, 4096);
        let fromUid = ''; try { fromUid = String(JSON.parse(body || '{}').fromUid || ''); } catch (_) {}
        const r = await handlers.keepRun(fromUid);
        return json(r.ok ? 200 : 400, r);
      }

      // ---- 外部模型（供应商模式） ----
      if (req.method === 'GET' && p === '/api/models') return json(200, handlers.modelsList());
      if (req.method === 'POST' && p === '/api/models/add') {
        const body = await readBody(req, 64 * 1024);
        let patch = {}; try { patch = JSON.parse(body || '{}'); } catch (_) {}
        const r = await handlers.modelsAdd(patch);
        return json(r.ok ? 200 : 400, r);
      }
      if (req.method === 'POST' && p === '/api/models/fetch') {
        const body = await readBody(req, 16 * 1024);
        let patch = {}; try { patch = JSON.parse(body || '{}'); } catch (_) {}
        return json(200, await handlers.modelsFetch(patch));
      }
      if (req.method === 'POST' && p === '/api/models/test') {
        const body = await readBody(req, 64 * 1024);
        let patch = {}; try { patch = JSON.parse(body || '{}'); } catch (_) {}
        return json(200, await handlers.modelsTest(patch));
      }
      if (req.method === 'POST' && p === '/api/models/delete') {
        const body = await readBody(req, 4096);
        let pid = ''; try { pid = String(JSON.parse(body || '{}').pid || ''); } catch (_) {}
        const r = await handlers.modelsRemove(pid);
        return json(r.ok ? 200 : 400, r);
      }
      // 注入开关 / 启动校验恢复 / 厂商登录（详见 models.js、oauth-vendor.js）
      if (req.method === 'POST' && p === '/api/models/inject') {
        const body = await readBody(req, 4096);
        let j = {}; try { j = JSON.parse(body || '{}'); } catch (_) {}
        const r = await handlers.modelsInject(j);
        return json(r.ok ? 200 : 400, r);
      }
      if (req.method === 'POST' && p === '/api/models/reconcile') return json(200, await handlers.modelsReconcile());
      if (req.method === 'GET' && p === '/api/models/oauth/status') return json(200, handlers.modelsOauthStatus());
      if (req.method === 'POST' && p === '/api/models/oauth/start') {
        const body = await readBody(req, 4096);
        let j = {}; try { j = JSON.parse(body || '{}'); } catch (_) {}
        const r = await handlers.modelsOauthStart(j);
        return json(r.ok ? 200 : 400, r);
      }
      if (req.method === 'GET' && p === '/api/models/oauth/poll') return json(200, await handlers.modelsOauthPoll(url.searchParams.get('loginId') || ''));
      if (req.method === 'POST' && p === '/api/models/oauth/exchange') {
        const body = await readBody(req, 16 * 1024);
        let j = {}; try { j = JSON.parse(body || '{}'); } catch (_) {}
        const r = await handlers.modelsOauthExchange(j);
        return json(r.ok === false ? 400 : 200, r);
      }
      if (req.method === 'POST' && p === '/api/models/oauth/cancel') {
        const body = await readBody(req, 4096);
        let j = {}; try { j = JSON.parse(body || '{}'); } catch (_) {}
        return json(200, handlers.modelsOauthCancel(j));
      }
      if (req.method === 'POST' && p === '/api/models/oauth/paste') {
        const body = await readBody(req, 4096);
        let j = {}; try { j = JSON.parse(body || '{}'); } catch (_) {}
        const r = await handlers.modelsOauthPaste(j);
        return json(r.ok ? 200 : 400, r);
      }
      if (req.method === 'POST' && p === '/api/client/restart') {
        try { return json(200, await handlers.clientRestart()); }
        catch (e) { return json(200, { ok: false, error: e.message }); }
      }

      // ---- 设置（config 白名单读写） ----
      if (req.method === 'GET' && p === '/api/config') return json(200, handlers.configGet());
      if (req.method === 'POST' && p === '/api/config') {
        const body = await readBody(req, 4096);
        let patch = {}; try { patch = JSON.parse(body || '{}'); } catch (_) {}
        return json(200, handlers.configSet(patch));
      }

      // ---- WorkBuddy 家族 ----
      if (req.method === 'GET' && p === '/api/family') return json(200, await handlers.familyList());
      if (req.method === 'POST' && (p === '/api/family/start' || p === '/api/family/stop' || p === '/api/family/open')) {
        const body = await readBody(req, 4096);
        let id = ''; try { id = String(JSON.parse(body || '{}').id || ''); } catch (_) {}
        const r = p.endsWith('/start') ? await handlers.familyStart({ id })
          : p.endsWith('/stop') ? await handlers.familyStop({ id })
          : await handlers.familyOpenClient({ id });
        return json(r.ok ? 200 : 400, r);
      }

      // ---- 跨实例代理：/api/i/<id>/api/xxx（token 鉴权已由上方 needToken 覆盖） ----
      if (p.startsWith('/api/i/') && (req.method === 'GET' || req.method === 'POST')) {
        const rest = p.slice('/api/i/'.length); // '<id>/api/xxx'
        const slash = rest.indexOf('/');
        if (slash > 0) {
          const id = rest.slice(0, slash);
          const sub = rest.slice(slash + 1);
          let body = null;
          if (req.method === 'POST') { try { body = JSON.parse(await readBody(req, 4 * 1024 * 1024) || '{}'); } catch (_) { body = {}; } }
          return json(200, await handlers.familyProxy(id, sub, req.method, body));
        }
      }

      // ---- 号池加密导出/导入 ----
      if (req.method === 'POST' && p === '/api/export') {
        const body = await readBody(req, 4096);
        let passphrase = ''; try { passphrase = String(JSON.parse(body || '{}').passphrase || ''); } catch (_) {}
        const r = handlers.exportPool({ passphrase });
        return json(r.ok ? 200 : 400, r);
      }
      if (req.method === 'POST' && p === '/api/import') {
        const body = await readBody(req, 16 * 1024 * 1024);
        let passphrase = '', envelope = null;
        try { const j = JSON.parse(body || '{}'); passphrase = String(j.passphrase || ''); envelope = j.envelope; } catch (_) {}
        const r = handlers.importPool({ passphrase, envelope });
        return json(r.ok ? 200 : 400, r);
      }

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
        const r = (ext[3] ? await fn(params[ext[3]]) : await fn(params));
        const code = r && r.ok === false ? 400 : 200;
        return json(code, r && typeof r === 'object' ? r : { ok: !!r, result: r });
      }

      if (req.method === 'GET' && (p === '/console' || p === '/console/')) return serveConsole(res);
      return json(404, { ok: false, error: 'not found' });
    } catch (e) {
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
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('请求体过大')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// 完整控制台（单页、无构建链）：总览/账号/成长/模型/自动化 五页签。
// 只读汇总（/api/summary）免 token；数据页与操作类需粘贴本机 token（存 localStorage）。
function serveConsole(res) {
  const nonce = crypto.randomBytes(16).toString('base64');
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>WorkBuddy Tools · 控制台</title>
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 48 48'%3E%3Crect width='48' height='48' rx='12' fill='%23111'/%3E%3Crect x='23' y='9' width='20' height='14' rx='5' fill='%23fff' opacity='.38'/%3E%3Crect x='8' y='17' width='22' height='19' rx='6' fill='%23fff'/%3E%3Crect x='14.5' y='24' width='4.4' height='7' rx='2.2' fill='%23111'/%3E%3Crect x='22' y='24' width='4.4' height='7' rx='2.2' fill='%23111'/%3E%3C/svg%3E"><style>
:root{--bg:#f5f5f7;--card:#fff;--tx:#1d1d1f;--t2:#6e6e73;--t3:#a1a1a6;--ln:rgba(0,0,0,.08);--ac:#0066cc;--ok:#248a3d;--okbg:rgba(52,199,89,.14);--er:#d70015;--erbg:rgba(255,59,48,.10);--coin:#d19a00}
@media (prefers-color-scheme: dark){:root{--bg:#161617;--card:#232325;--tx:#f2f2f7;--t2:#a1a1a6;--t3:#78787c;--ln:rgba(255,255,255,.1);--ac:#3f9eff;--ok:#30d158;--okbg:rgba(48,209,88,.16);--er:#ff6961;--erbg:rgba(255,69,58,.14)}.coin{color:#ffd60a}}
*{box-sizing:border-box}body{font:14px/1.65 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;background:var(--bg);color:var(--tx);margin:0;padding:32px 20px 60px}
.wrap{max-width:900px;margin:0 auto}h1{font-size:21px;font-weight:700;letter-spacing:-.01em;margin:0 0 2px}h1 span{color:var(--ac)}
.sub{color:var(--t3);font-size:12.5px;margin-bottom:16px}
.tabs{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:16px}
.tab{border:1px solid var(--ln);background:var(--card);color:var(--t2);border-radius:9px;padding:7px 16px;font-size:13px;font-weight:500;cursor:pointer}
.tab.on{background:var(--ac);color:#fff;border-color:transparent}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:12px;margin-bottom:16px}
.card{background:var(--card);border:1px solid var(--ln);border-radius:14px;padding:16px 18px}
.card .k{color:var(--t2);font-size:12px}.card .v{font-size:22px;font-weight:700;margin-top:2px;font-variant-numeric:tabular-nums}
.card .v small{font-size:13px;font-weight:500;color:var(--t2)}
h2{font-size:15px;font-weight:650;margin:24px 0 10px}
table{width:100%;border-collapse:collapse;background:var(--card);border:1px solid var(--ln);border-radius:14px;overflow:hidden}
th{font-size:12px;color:var(--t2);font-weight:500;text-align:left;padding:10px 14px;border-bottom:1px solid var(--ln)}
td{padding:10px 14px;border-bottom:1px solid var(--ln);font-size:13px}tr:last-child td{border-bottom:none}
.tag{display:inline-block;font-size:11px;font-weight:600;border-radius:999px;padding:1px 9px;line-height:18px}
.t-ok{background:var(--okbg);color:var(--ok)}.t-er{background:var(--erbg);color:var(--er)}.t-g{background:rgba(120,120,128,.14);color:var(--t2)}.t-b{background:rgba(0,122,255,.12);color:var(--ac)}
.btn{border:1px solid var(--ln);background:var(--card);color:var(--tx);border-radius:9px;padding:6px 14px;font-size:12.5px;font-weight:500;cursor:pointer}
.btn.pri{background:var(--ac);color:#fff;border-color:transparent}.btn:disabled{opacity:.45;cursor:default}
.btn.ghost{background:transparent}
input,select{padding:7px 11px;border:1px solid var(--ln);border-radius:9px;background:var(--card);color:var(--tx);font-size:13px;outline:none}
input{width:280px}
.row{display:flex;align-items:center;gap:10px;padding:9px 14px;border-bottom:1px solid var(--ln);font-size:13px;flex-wrap:wrap}
.row:last-child{border-bottom:none}.row .k{flex:1;min-width:0}.row .d{font-size:11px;color:var(--t3);display:block}
.rows{background:var(--card);border:1px solid var(--ln);border-radius:14px;overflow:hidden}
.coin{width:11px;height:11px;vertical-align:-1.5px;margin-right:2px;color:var(--coin)}
.hint{color:var(--t3);font-size:12px;margin-top:14px}.hist{color:var(--t2);font-size:12.5px;padding:3px 0}
.err{color:var(--er)}.lock{background:var(--card);border:1px dashed var(--ln);border-radius:14px;padding:18px}
</style></head><body><div class="wrap">
<h1 style="display:flex;align-items:center;gap:10px"><svg width="30" height="24" viewBox="0 0 48 36" fill="none" aria-hidden="true" style="flex:none;background:#111;border-radius:8px;padding:3px 4px;box-shadow:inset 0 1.5px 0 rgba(255,255,255,.4)"><rect x="21" y="4" width="21" height="15" rx="5" fill="#fff" opacity=".38"/><rect x="6" y="12" width="23" height="19" rx="6" fill="#fff"/><rect x="12.5" y="19" width="4.4" height="7" rx="2.2" fill="#111"/><rect x="20" y="19" width="4.4" height="7" rx="2.2" fill="#111"/></svg>WorkBuddy <span>Tools</span> 控制台</h1>
<div class="sub" id="sub">加载中…</div>
<div class="tabs" id="tabs"></div>
<div id="page"></div>
<div class="hint">数据全部保留在本机；daemon 仅监听 127.0.0.1。总览/账号公开只读；成长/模型/自动化需要本机 token（下方设置页保存）。</div>
<input id="tk" type="password" placeholder="粘贴 API token（WorkDaddy/.api-token）以解锁数据页与操作" style="width:100%;max-width:520px;margin-top:10px;display:block">
<button class="btn" id="tk-save" style="margin-top:8px">保存 token 到本机</button>
</div><script nonce="${nonce}">
const COIN='<svg class="coin" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M9.5 3.2c.35 0 .66.23.77.56l1.14 3.32a2.8 2.8 0 0 0 1.72 1.72l3.32 1.14a.81.81 0 0 1 0 1.53l-3.32 1.14a2.8 2.8 0 0 0-1.72 1.72l-1.14 3.32a.81.81 0 0 1-1.53 0l-1.14-3.32a2.8 2.8 0 0 0-1.72-1.72l-3.32-1.14a.81.81 0 0 1 0-1.53l3.32-1.14a2.8 2.8 0 0 0 1.72-1.72l1.14-3.32c.11-.33.42-.56.77-.56Z"/><path d="M18.6 14.4c.23 0 .44.15.51.37l.63 1.83c.08.22.25.4.47.47l1.83.63a.54.54 0 0 1 0 1.02l-1.83.63a.76.76 0 0 0-.47.47l-.63 1.83a.54.54 0 0 1-1.02 0l-.63-1.83a.76.76 0 0 0-.47-.47l-1.83-.63a.54.54 0 0 1 0-1.02l1.83-.63a.76.76 0 0 0 .47-.47l.63-1.83c.07-.22.28-.37.51-.37Z"/></svg>';
const $=id=>document.getElementById(id);const TK=()=>localStorage.getItem('wd-token')||'';
const fmt=ts=>ts?new Date(ts).toLocaleString('zh-CN',{hour12:false}):'—';
const fmtC=n=>n==null?'—':COIN+(n>=10000?(n/1000).toFixed(1)+'k':String(Math.round(n)));
const esc=s=>String(s==null?'':s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const PAGES=['总览','账号池','成长','用量','会话','模型','自动化','系统'];
let cur='总览';
function renderTabs(){ $('tabs').innerHTML=PAGES.map(p=>'<button class="tab'+(p===cur?' on':'')+'" data-p="'+p+'">'+p+'</button>').join('');
  $('tabs').querySelectorAll('.tab').forEach(b=>b.addEventListener('click',()=>{cur=b.dataset.p;renderTabs();show(cur);}));}
async function j(path,opts){opts=opts||{};const r=await fetch(path,Object.assign({},opts,{headers:Object.assign({'X-WorkDaddy-Token':TK()},opts.headers||{})}));
  const j2=await r.json().catch(()=>({ok:false,error:'HTTP '+r.status}));if(!r.ok||j2.ok===false)throw new Error(j2.error||('HTTP '+r.status));return j2;}
function needToken(){return '<div class="lock">本页需要本机 token：在下方粘贴并保存后自动加载。</div>';}
function setSub(t){$('sub').textContent=t;}
// ---- 总览 ----
async function showSummary(){
  const s=await j('/api/summary');setSub('daemon v'+s.version+' · 当前账号 '+(s.current||'未知'));
  // 未激活：一条静态提示（不打断本页数据查看），引导到客户端面板激活
  const licBanner=(s.license&&s.license.configured&&!s.license.pro)?'<div class="lock" style="margin-bottom:14px">自动化能力未激活（自动签到/巡收/跨机迁移受限，手动操作与数据查看不受影响）。关注公众号 <b>科技毒瘤君</b> 回复关键词获取验证码，在客户端面板「账号」页粘贴激活即可。</div>':'';
  const cd=s.clientDebug||{};
  const relaunchBanner=cd.needsDebugRelaunch?'<div class="card" style="margin-bottom:14px;border-color:#d89614;background:rgba(216,150,20,.09)"><b>⚠ 客户端需要恢复</b><div style="font-size:13px;color:var(--t2);margin:6px 0 10px">WorkBuddy 正在运行，但未以调试模式启动（通常是官方自动更新后重启导致），面板无法注入。点击下方按钮以调试模式重启客户端并恢复注入。</div><button class="btn pri" id="wd-relaunch">重新启动客户端并恢复</button><span id="wd-relaunch-msg" style="margin-left:10px;font-size:12px;color:var(--t2)"></span></div>':'';
  $('page').innerHTML=relaunchBanner+licBanner+'<div class="grid">'+
    '<div class="card"><div class="k">账号池</div><div class="v">'+s.accounts.length+' <small>个</small></div></div>'+
    '<div class="card"><div class="k">池内积分</div><div class="v">'+fmtC(s.totalCredits)+'</div></div>'+
    '<div class="card"><div class="k">今日签到</div><div class="v">'+s.scheduler.todayOk+' <small>/ '+s.scheduler.todayTotal+'</small></div></div>'+
    '<div class="card"><div class="k">自动签到</div><div class="v" style="font-size:16px;margin-top:5px">'+(s.scheduler.enabled?'已开启':'已关闭')+' <small>每 '+s.scheduler.tickMinutes+' 分钟</small></div></div></div>'+
    '<h2>账号池</h2><table><thead><tr><th>账号</th><th>状态</th><th>今日签到</th><th style="text-align:right">积分</th></tr></thead><tbody>'+
    s.accounts.map(a=>'<tr><td><b>'+esc(a.nickname)+'</b>'+(a.isCurrent?' <span class="tag t-b">当前</span>':'')+(a.sticky?' <span class="tag t-g">sticky</span>':'')+'</td>'+
      '<td>'+(a.status==='健康'?'<span class="tag t-ok">健康</span>':a.status==='令牌失效'?'<span class="tag t-er">令牌失效</span>':'<span class="tag t-g">'+esc(a.status)+'</span>')+'</td>'+
      '<td>'+(a.checkedIn?'<span class="tag t-ok">已签</span>':a.checkinFailed?'<span class="tag t-er">失败</span>':'<span class="tag t-g">未签</span>')+'</td>'+
      '<td style="text-align:right">'+(a.creditUnlimited?'∞':fmtC(a.credits))+'</td></tr>').join('')+'</tbody></table>'+
    '<h2>最近会话保留</h2><div class="card">'+(s.keep.history.length?s.keep.history.map(h=>'<div class="hist">'+fmt(h.at)+' · '+esc(h.fromNickname)+' → '+esc(h.toNickname)+' · 复制 <b>'+h.copied+'</b>'+(h.failed?' <span class="err">失败 '+h.failed+'</span>':'')+'</div>').join(''):'切换账号时自动保留最近会话（血缘 '+s.keep.lineage+' 条）。')+'</div>'+
    '<h2>token</h2><div class="rows"><div class="row"><span class="k">已保存 <span class="d">成长/模型/自动化页需要</span></span><span>'+(TK()?'<span class="tag t-ok">已保存</span>':'<span class="tag t-g">未保存</span>')+'</span></div></div>';
  const rb=$('wd-relaunch');
  if(rb)rb.addEventListener('click',async()=>{
    rb.disabled=true;$('wd-relaunch-msg').textContent='正在重启客户端…';
    try{await j('/api/client/relaunch',{method:'POST',body:'{}'});$('wd-relaunch-msg').textContent='已重启，等待面板恢复…';setTimeout(()=>showSummary(),8000);}
    catch(e){$('wd-relaunch-msg').textContent='恢复失败：'+e.message;rb.disabled=false;}
  });
}
// ---- 成长 ----
async function showGrowth(){
  if(!TK()){$('page').innerHTML=needToken();return;}
  setSub('成长（官方 API 直查 · 5 分钟缓存）');
  $('page').innerHTML='<div class="card"><span class="err">加载中…</span></div>';
  try{
    const d=await j('/api/growth');let total=0;
    const rows=(d.accounts||[]).map(a=>{const st=a.streak||{},tk=a.tasks||{},cr=a.credits||{};total+=cr.credits||0;
      const subs=[];if(st.days!=null){subs.push('连续 <b>'+st.days+'</b> 天');if(st.nextTier&&st.nextTierRemaining!=null)subs.push('距 '+esc(st.nextTier)+' 档差 <b>'+st.nextTierRemaining+'</b> 天');if(st.makeupCards>0)subs.push('补签卡 <b>'+st.makeupCards+'</b>');}else if(st.error)subs.push('<span class="err">'+esc(st.error)+'</span>');
      if(tk.total!=null)subs.push('任务 <b>'+(tk.completed||0)+'/'+tk.total+'</b>'+(tk.claimable>0?' · 可领 '+tk.claimable:''));
      const tiers=(st.tiers||[]).filter(t=>t.status&&t.status!=='locked'&&t.status!=='claimed');
      const ck=a.checkin||{};
      return '<tr><td><b>'+esc(a.nickname)+'</b>'+(a.sticky?' <span class="tag t-g">sticky</span>':'')+'</td>'+
        '<td>'+(subs.join('　')||'—')+(tiers.length?'　<button class="btn" data-redeem="'+esc(a.uid)+'" data-tier="'+esc(tiers[0].tier)+'">兑换 '+esc(tiers[0].tier)+' 档</button>':'')+'</td>'+
        '<td>'+(ck.ok?'<span class="tag t-ok">已签</span>':ck.skipped?'<span class="tag t-g">已签</span>':'<span class="tag t-er">未签</span>')+'</td>'+
        '<td style="text-align:right">'+fmtC(cr.creditUnlimited?'∞':cr.credits)+'</td></tr>';
    }).join('');
    $('page').innerHTML='<div class="grid"><div class="card"><div class="k">池内积分</div><div class="v">'+fmtC(total)+'</div></div></div>'+
      '<table><thead><tr><th>账号</th><th>连续 / 任务 / 档位</th><th>签到</th><th style="text-align:right">积分</th></tr></thead><tbody>'+(rows||'<tr><td colspan=4>无启用账号</td></tr>')+'</tbody></table>'+
      '<div class="hint">任务领取与档位兑换在客户端内面板操作（本页随控制台扩展跟进）。</div>';
    $('page').querySelectorAll('[data-redeem]').forEach(b=>b.addEventListener('click',async()=>{
      b.disabled=true;try{const r=await j('/api/growth/redeem',{method:'POST',body:JSON.stringify({id:b.dataset.redeem,tier:b.dataset.tier})});
      alert2(r.ok?'已兑换 ✓':('失败：'+(r.error||'未知')),r.ok);showGrowth();}catch(e){b.disabled=false;alert2(e.message,false);}}));
  }catch(e){$('page').innerHTML='<div class="lock"><span class="err">'+esc(e.message)+'</span></div>';}
}
function alert2(msg,ok){const el=document.createElement('div');el.className='card';el.style.marginTop='10px';el.innerHTML=(ok?'<span class="t-ok">✓ </span>':'<span class="err">✗ </span>')+esc(msg);$('page').prepend(el);setTimeout(()=>el.remove(),4000);}
// ---- 模型 ----
async function showModels(){
  if(!TK()){$('page').innerHTML=needToken();return;}
  setSub('外部模型（官方 models.json 管理）');
  try{
    const d=await j('/api/models');
    const provs=(d.providers||[]).map(p=>'<div class="row"><span class="k"><b>'+esc(p.name)+'</b> <span class="d">'+esc(p.baseUrl)+(p.hasKey?' · 🔑':'')+'</span></span>'+
      '<span class="d" style="flex:none">'+esc((p.models||[]).join(', ').slice(0,60))+'</span>'+
      '<button class="btn" data-test="'+esc(p.pid)+'">测试</button><button class="btn ghost" data-del="'+esc(p.pid)+'" style="color:var(--er)">删除</button></div>').join('');
    $('page').innerHTML='<h2>供应商 <span style="font-weight:400;font-size:12px;color:var(--t3)">'+(d.providers||[]).length+' 个 · 官方 '+d.officialCount+' 项</span></h2>'+
      '<div class="rows">'+(provs||'<div class="row"><span class="k" style="color:var(--t3)">暂无自定义供应商（可在客户端面板新增）</span></div>')+'</div>'+
      '<div class="hint">写入官方 ~/.workbuddy/models.json，重启 WorkBuddy 后可见；测试由 daemon 直连端点。</div>';
    $('page').querySelectorAll('[data-test]').forEach(b=>b.addEventListener('click',async()=>{b.disabled=true;b.textContent='…';
      try{const r=await j('/api/models/test',{method:'POST',body:JSON.stringify({pid:b.dataset.test})});
        b.disabled=false;b.textContent='测试';alert2(r.results?('连通 '+r.okCount+'/'+r.total+'：'+r.results.slice(0,3).map(x=>x.model+(x.ok?' ✓'+x.ms+'ms':' ✗')).join(' · ')):(r.error||'失败'),r.ok);}catch(e){b.disabled=false;alert2(e.message,false);}}));
    $('page').querySelectorAll('[data-del]').forEach(b=>b.addEventListener('click',async()=>{
      if(!confirm('删除该供应商及其全部模型条目？'))return;b.disabled=true;
      try{await j('/api/models/delete',{method:'POST',body:JSON.stringify({pid:b.dataset.del})});showModels();}catch(e){b.disabled=false;alert2(e.message,false);}}));
  }catch(e){$('page').innerHTML='<div class="lock"><span class="err">'+esc(e.message)+'</span></div>';}
}
// ---- 自动化 ----
async function showAuto(){
  setSub('自动签到调度器');
  try{
    const s=await j('/api/scheduler');const t=s.today||{total:0,ok:0,failed:0,accounts:[]};
    const rows=(t.accounts||[]).map(a=>'<div class="row"><span class="k"><b>'+esc(a.nickname)+'</b>'+(a.sticky?' <span class="tag t-g">sticky</span>':'')+'</span>'+
      (a.ok?'<span class="tag t-ok">'+(a.skipped?'已签':'签到 ✓'+(a.reward!=null?' +'+a.reward:''))+'</span>':'<span class="tag t-err" title="'+esc(a.reason)+'">失败</span>')+'</div>').join('');
    $('page').innerHTML='<div class="grid">'+
      '<div class="card"><div class="k">自动签到</div><div class="v" style="font-size:16px">'+(s.enabled?'已开启':'已关闭')+'</div></div>'+
      '<div class="card"><div class="k">节奏</div><div class="v" style="font-size:16px">每 '+s.tickMinutes+' 分钟</div></div>'+
      '<div class="card"><div class="k">今日</div><div class="v">'+t.ok+' <small>/ '+t.total+'</small></div></div>'+
      '<div class="card"><div class="k">上轮</div><div class="v" style="font-size:13px;margin-top:4px">'+fmt(s.lastRun)+'</div></div></div>'+
      '<div class="rows">'+(rows||'<div class="row"><span class="k" style="color:var(--t3)">无启用账号</span></div>')+'</div>'+
      '<div style="display:flex;gap:8px;margin-top:12px"><button class="btn pri" id="run">立即巡签一轮</button>'+
      '<button class="btn" id="tg">'+(s.enabled?'关闭自动签到':'开启自动签到')+'</button></div>';
    $('run').addEventListener('click',async()=>{$('run').disabled=true;$('run').textContent='执行中…';
      try{const r=await j('/api/scheduler/run',{method:'POST'});alert2('完成：成功 '+(r.success||0)+' · 已签 '+(r.skippedAlready||0)+' · 失败 '+(r.failed||0),(r.failed||0)===0);showAuto();}catch(e){alert2(e.message,false);}});$('run').disabled=!TK();
    $('tg').addEventListener('click',async()=>{try{const r=await j('/api/scheduler/toggle',{method:'POST',body:JSON.stringify({enabled:!s.enabled})});alert2(r.enabled?'已开启':'已关闭',true);showAuto();}catch(e){alert2(e.message,false);}});
  }catch(e){$('page').innerHTML='<div class="lock"><span class="err">'+esc(e.message)+'</span></div>';}
}
// ---- 用量 ----
async function showUsage(){
  if(!TK()){$('page').innerHTML=needToken();return;}
  setSub('用量统计（Token 扫本地会话记录 · 积分来自官方用量接口同步）');
  try{
    const d=await j('/api/usage?days=7');const t=d.token||{},tt=t.total||{},c=d.credit||{};
    const tkMin=n=>(Number(n)||0)>=10000?(n/1000).toFixed(1)+'k':String(Math.round(n||0));
    const dayRows=(t.byDay||[]).slice(0,10).map(x=>'<tr><td>'+esc(x.key)+'</td><td style="text-align:right">'+tkMin(x.input)+'</td><td style="text-align:right">'+tkMin(x.output)+'</td><td style="text-align:right">'+tkMin(x.cacheRead)+'</td><td style="text-align:right">'+x.calls+'</td></tr>').join('');
    const modRows=(t.byModel||[]).slice(0,8).map(x=>'<tr><td>'+esc(x.key)+'</td><td style="text-align:right">'+tkMin(x.input+x.output+x.cacheWrite)+'</td><td style="text-align:right">'+x.calls+'</td></tr>').join('');
    const accRows=(t.byAccount||[]).map(x=>'<tr><td>'+esc(x.nickname||x.key)+'</td><td style="text-align:right">'+tkMin(x.input+x.output+x.cacheWrite)+'</td><td style="text-align:right">'+x.calls+'</td></tr>').join('');
    const crRows=(c.byDay||[]).slice(0,10).map(x=>'<tr><td>'+esc(x.key)+'</td><td style="text-align:right">'+fmtC(x.credit)+'</td><td style="text-align:right">'+x.calls+'</td></tr>').join('');
    $('page').innerHTML='<div class="grid">'+
      '<div class="card"><div class="k">Token 总量（7天）</div><div class="v">'+tkMin(tt.total)+' <small>'+tt.calls+' 次调用</small></div></div>'+
      '<div class="card"><div class="k">输入 / 输出</div><div class="v" style="font-size:16px">'+tkMin(tt.input)+' / '+tkMin(tt.output)+'</div></div>'+
      '<div class="card"><div class="k">缓存读 / 写</div><div class="v" style="font-size:16px">'+tkMin(tt.cacheRead)+' / '+tkMin(tt.cacheWrite)+'</div></div>'+
      '<div class="card"><div class="k">积分消耗（已同步）</div><div class="v">'+fmtC((c.total||{}).credit)+' <small>'+((c.total||{}).calls||0)+' 次</small></div></div></div>'+
      '<h2>按天 · Token</h2><table><thead><tr><th>日期</th><th style="text-align:right">输入</th><th style="text-align:right">输出</th><th style="text-align:right">缓存读</th><th style="text-align:right">调用</th></tr></thead><tbody>'+(dayRows||'<tr><td colspan=5 style="color:var(--t3)">暂无用量记录</td></tr>')+'</tbody></table>'+
      '<h2>按模型 · Token</h2><table><thead><tr><th>模型</th><th style="text-align:right">Token</th><th style="text-align:right">调用</th></tr></thead><tbody>'+(modRows||'<tr><td colspan=3 style="color:var(--t3)">—</td></tr>')+'</tbody></table>'+
      '<h2>按账号 · Token</h2><table><thead><tr><th>账号</th><th style="text-align:right">Token</th><th style="text-align:right">调用</th></tr></thead><tbody>'+(accRows||'<tr><td colspan=3 style="color:var(--t3)">—</td></tr>')+'</tbody></table>'+
      '<h2>按天 · 积分</h2><table><thead><tr><th>日期</th><th style="text-align:right">积分</th><th style="text-align:right">调用</th></tr></thead><tbody>'+(crRows||'<tr><td colspan=3 style="color:var(--t3)">尚未同步积分用量</td></tr>')+'</tbody></table>'+
      '<div style="display:flex;gap:8px;margin-top:12px"><button class="btn pri" id="usync">同步积分用量（7天）</button></div>';
    $('usync').addEventListener('click',async()=>{$('usync').disabled=true;$('usync').textContent='同步中…';try{const r=await j('/api/usage/sync',{method:'POST',body:JSON.stringify({days:7})});alert2('同步 '+((r.results||[]).filter(x=>x.ok).length)+'/'+((r.results||[]).length)+' 账号',true);showUsage();}catch(e){$('usync').disabled=false;alert2(e.message,false);}});
  }catch(e){$('page').innerHTML='<div class="lock"><span class="err">'+esc(e.message)+'</span></div>';}
}
// ---- 会话 ----
async function showSessions(){
  if(!TK()){$('page').innerHTML=needToken();return;}
  setSub('会话：分支 / 副本冲突修复 / 备份体检回收 / 目录修复 / 置顶');
  try{
    const ins=await j('/api/session/inspect');const hk=await j('/api/housekeeping');
    const sum=ins.summary||{};
    const bad=(ins.items||[]).slice(0,12).map(x=>'<tr><td>'+esc(String(x.newId).slice(0,8))+'</td><td>'+esc(x.status)+'</td><td>'+esc(x.targetUid.slice(0,8))+'</td></tr>').join('');
    const hrows=(hk.rows||[]).slice(0,10).map(x=>'<tr><td>'+esc(String(x.id).slice(0,8))+'</td><td style="text-align:right">'+(x.bytes/1048576).toFixed(1)+' MB</td><td style="text-align:right">'+x.files+'</td></tr>').join('');
    $('page').innerHTML='<h2>会话分支 <span style="font-weight:400;font-size:12px;color:var(--t3)">从某条消息处切出新会话，源会话不变</span></h2>'+
      '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center"><input id="fork-id" placeholder="会话 ID（jsonl 文件名）" style="width:360px"><button class="btn" id="fork-load">查看锚点</button></div><div id="fork-out"></div>'+
      '<h2>副本健康 <span style="font-weight:400;font-size:12px;color:var(--t3)">血缘副本 '+ins.total+' 个 · 正常 '+(ins.okCount||0)+'</span></h2>'+
      (bad?'<table><thead><tr><th>副本</th><th>问题</th><th>目标账号</th></tr></thead><tbody>'+bad+'</tbody></table>':'<div class="card" style="color:var(--t3)">全部副本正常</div>')+
      '<div style="display:flex;gap:8px;margin-top:10px"><button class="btn" id="rep-dry">修复预览</button><button class="btn pri" id="rep-go">执行修复</button><button class="btn" id="cwd-dry">目录修复预览</button><button class="btn" id="cwd-go">执行目录修复</button></div>'+
      '<h2>会话备份体检 <span style="font-weight:400;font-size:12px;color:var(--t3)">modify_backup_v2 体积（默认单会话上限 2GB）</span></h2>'+
      '<div class="card" style="margin-bottom:8px">共 '+hk.sessions+' 个会话有快照 · 合计 '+(hk.totalBytes/1048576).toFixed(1)+' MB</div>'+
      (hrows?'<table><thead><tr><th>会话</th><th style="text-align:right">快照体积</th><th style="text-align:right">文件数</th></tr></thead><tbody>'+hrows+'</tbody></table>':'')+
      '<div style="display:flex;gap:8px;margin-top:10px"><button class="btn" id="hk-dry">回收预览</button><button class="btn pri" id="hk-go">执行回收</button></div>'+
      '<div class="hint">回收只删除「修改前快照」本身（modify_backup_meta + modify_backup_v2），不碰消息/任务/产物；只处理 1 小时未变动的会话。</div>';
    $('fork-load').addEventListener('click',async()=>{const id=$('fork-id').value.trim();if(!id)return;
      try{const r=await j('/api/session/anchors?id='+encodeURIComponent(id));
        $('fork-out').innerHTML='<div class="rows" style="margin-top:8px">'+(r.anchors||[]).map(a=>'<div class="row"><span class="k">#'+a.n+' · '+esc(a.role)+' · '+esc(a.preview)+'</span><button class="btn" data-fk="'+a.n+'">从此分支</button></div>').join('')+'</div>';
        $('fork-out').querySelectorAll('[data-fk]').forEach(b=>b.addEventListener('click',async()=>{b.disabled=true;try{const f=await j('/api/session/fork',{method:'POST',body:JSON.stringify({id:id,until:b.dataset.fk})});alert2('已分支 → 新会话 '+(f.newId||'').slice(0,8)+'（保留 '+f.keep+' 条，丢弃 '+f.drop+' 条）',true);showSessions();}catch(e){b.disabled=false;alert2(e.message,false);}}));
      }catch(e){$('fork-out').innerHTML='<div class="card"><span class="err">'+esc(e.message)+'</span></div>';}});
    $('rep-dry').addEventListener('click',async()=>{try{const r=await j('/api/session/repair',{method:'POST',body:JSON.stringify({dryRun:true})});alert2('预览：可修复 '+((r.repaired||[]).length)+' · 仅报告 '+((r.reported||[]).length),true);}catch(e){alert2(e.message,false);}});
    $('rep-go').addEventListener('click',async()=>{if(!confirm('执行副本修复？（缺失/损坏的副本 jsonl 将从源会话重建，损坏原文件先备份）'))return;try{const r=await j('/api/session/repair',{method:'POST',body:JSON.stringify({dryRun:false,confirm:true})});alert2('已修复 '+((r.repaired||[]).length)+' 个',true);showSessions();}catch(e){alert2(e.message,false);}});
    $('cwd-dry').addEventListener('click',async()=>{try{const r=await j('/api/session/cwd-repair',{method:'POST',body:JSON.stringify({dryRun:true})});alert2('扫描 '+r.scanned+' · 可重建 '+r.repaired+' · 跳过 '+r.skipped,true);}catch(e){alert2(e.message,false);}});
    $('cwd-go').addEventListener('click',async()=>{try{const r=await j('/api/session/cwd-repair',{method:'POST',body:JSON.stringify({dryRun:false,confirm:true})});alert2('已恢复 '+r.repaired+' 个目录',true);}catch(e){alert2(e.message,false);}});
    $('hk-dry').addEventListener('click',async()=>{try{const r=await j('/api/housekeeping/prune',{method:'POST',body:JSON.stringify({dryRun:true})});alert2('可回收 '+((r.pruned||[]).length)+' 个会话 · 释放 '+(r.freedBytes/1048576).toFixed(1)+' MB',true);}catch(e){alert2(e.message,false);}});
    $('hk-go').addEventListener('click',async()=>{if(!confirm('执行回收？只删修改前快照，不碰会话内容。'))return;try{const r=await j('/api/housekeeping/prune',{method:'POST',body:JSON.stringify({dryRun:false,confirm:true})});alert2('已回收 '+((r.pruned||[]).length)+' 个 · 释放 '+(r.freedBytes/1048576).toFixed(1)+' MB',true);showSessions();}catch(e){alert2(e.message,false);}});
  }catch(e){$('page').innerHTML='<div class="lock"><span class="err">'+esc(e.message)+'</span></div>';}
}
// ---- 系统 ----
async function showSystem(){
  if(!TK()){$('page').innerHTML=needToken();return;}
  setSub('系统：能力自检 / 令牌保活 / 限流 / 休眠 / 自启 / 更新 / 客户端路径');
  try{
    const cap=await j('/api/capabilities');const tk=await j('/api/token/keepalive');const rl=await j('/api/ratelimit');const sl=await j('/api/sleep-mode');const as=await j('/api/autostart');const up=await j('/api/update/status');const app=await j('/api/apps');
    const capRows=(cap.items||[]).map(x=>'<div class="row"><span class="k"><b>'+esc(x.label)+'</b><span class="d">'+esc(x.detail)+'</span></span>'+(x.status==='ok'?'<span class="tag t-ok">正常</span>':x.status==='degraded'?'<span class="tag t-g">降级</span>':'<span class="tag t-er">不可用</span>')+'</div>').join('');
    const tkRows=Object.entries(tk.accounts||{}).map(([uid,v])=>'<div class="row"><span class="k"><b>'+esc(v.nickname)+'</b><span class="d">'+(v.expiresAt?('有效期至 '+fmt(v.expiresAt)+' · 剩 '+v.remainingHours+'h'):'有效期未知')+(v.error?' · '+esc(v.error):'')+'</span></span>'+(v.ok?'<span class="tag t-ok">正常</span>':'<span class="tag t-er">需重登</span>')+'</div>').join('');
    const rlRows=(rl.items||[]).map(x=>'<div class="row"><span class="k"><b>'+esc(x.modelId)+'</b><span class="d">code '+x.reasonCode+' · '+(x.resetAt?('预计解封 '+fmt(x.resetAt)+'（剩 '+x.remainingMin+' 分钟）'):'解封时间未知')+(x.global?' · 模型全局':'')+'</span></span></div>').join('');
    const appRows=(app.apps||[]).map(a=>'<div class="row"><span class="k"><b>'+esc(a.name)+'</b><span class="d">'+esc(a.bin)+'</span></span><span class="tag t-g">'+esc(a.profile)+'</span></div>').join('');
    $('page').innerHTML='<h2>能力自检 <span style="font-weight:400;font-size:12px;color:var(--t3)">正常 '+cap.summary.ok+' · 降级 '+cap.summary.degraded+' · 不可用 '+cap.summary.down+'</span></h2><div class="rows">'+capRows+'</div>'+
      '<h2>令牌保活 <span style="font-weight:400;font-size:12px;color:var(--t3)">到期前自动刷新并落盘</span></h2><div class="rows">'+(tkRows||'<div class="row"><span class="k" style="color:var(--t3)">无账号</span></div>')+'</div>'+
      '<div style="margin-top:8px"><button class="btn pri" id="tkg">立即保活一轮</button></div>'+
      '<h2>模型限流 <span style="font-weight:400;font-size:12px;color:var(--t3)">进行中 '+rl.active+' 条</span></h2>'+(rlRows?'<div class="rows">'+rlRows+'</div>':'<div class="card" style="color:var(--t3)">当前无进行中的限流记录</div>')+
      '<h2>防休眠</h2><div class="rows"><div class="row"><span class="k"><b>'+(sl.mode==='allow'?'允许休眠':sl.mode==='keep'?'持续阻止休眠':'任务期间阻止休眠')+'</b><span class="d">'+(sl.preventing?'电源断言生效中':'未生效')+'</span></span>'+
      '<button class="btn" data-sleep="allow">允许</button><button class="btn" data-sleep="keep">持续阻止</button><button class="btn" data-sleep="until-done">任务期间</button></div></div>'+
      '<h2>开机自启</h2><div class="rows"><div class="row"><span class="k"><b>'+(as.enabled?'已开启':'未开启')+'</b><span class="d">'+esc(as.platform)+' · '+esc(as.label||'')+'</span></span><button class="btn" id="as-toggle">'+(as.enabled?'关闭':'开启')+'</button></div></div>'+
      '<h2>自动更新 <span style="font-weight:400;font-size:12px;color:var(--t3)">当前 v'+esc(up.current)+'</span></h2><div class="rows"><div class="row"><span class="k">清单地址<input id="up-feed" placeholder="https://.../manifest.json" value="'+esc(up.feed||'')+'" style="width:100%;max-width:420px;display:block;margin-top:4px"></span><button class="btn" id="up-save">保存</button><button class="btn" id="up-check">检查更新</button></div></div><div id="up-out"></div>'+
      '<h2>客户端路径发现</h2><div class="rows">'+(appRows||'<div class="row"><span class="k err">未发现客户端</span></div>')+'</div>'+
      '<div class="hint">官方更新可能改变取钥绑定/HTTP 端点/会话库结构：此页能力矩阵按项显示 正常/降级/不可用，便于快速定位。</div>';
    $('tkg').addEventListener('click',async()=>{$('tkg').disabled=true;try{const r=await j('/api/token/keepalive/run',{method:'POST',body:JSON.stringify({})});alert2('刷新 '+(r.summary.refreshed||0)+' · 有效 '+(r.summary.fresh||0)+' · 失败 '+(r.summary.failed||0),true);showSystem();}catch(e){$('tkg').disabled=false;alert2(e.message,false);}});
    $('page').querySelectorAll('[data-sleep]').forEach(b=>b.addEventListener('click',async()=>{try{await j('/api/sleep-mode',{method:'POST',body:JSON.stringify({mode:b.dataset.sleep})});showSystem();}catch(e){alert2(e.message,false);}}));
    $('as-toggle').addEventListener('click',async()=>{try{const r=await j('/api/autostart',{method:'POST',body:JSON.stringify({enabled:!as.enabled})});alert2(r.ok===false?(r.error||'失败'):(r.enabled?'已开启自启':'已关闭自启'),r.ok!==false);showSystem();}catch(e){alert2(e.message,false);}});
    $('up-save').addEventListener('click',async()=>{try{await j('/api/update/config',{method:'POST',body:JSON.stringify({feed:$('up-feed').value.trim()})});alert2('已保存',true);}catch(e){alert2(e.message,false);}});
    $('up-check').addEventListener('click',async()=>{try{const r=await j('/api/update/check',{method:'POST',body:JSON.stringify({})});$('up-out').innerHTML='<div class="card" style="margin-top:8px">'+(r.available?'发现新版本 v'+esc(r.latest)+' <button class="btn" id="up-dl">下载并校验</button>':'已是最新（'+esc(r.current)+'）')+'</div>';const dl=$('up-dl');if(dl)dl.addEventListener('click',async()=>{dl.disabled=true;dl.textContent='下载中…';try{const x=await j('/api/update/download',{method:'POST',body:JSON.stringify({})});if(x.ok){alert2('已下载并校验，点「应用」后重启 daemon',true);$('up-out').innerHTML='<div class="card" style="margin-top:8px">已暂存 v'+esc(x.staged.version)+' <button class="btn pri" id="up-apply">应用更新</button></div>';$('up-apply').addEventListener('click',async()=>{try{const a=await j('/api/update/apply',{method:'POST',body:JSON.stringify({confirm:true})});alert2(a.ok?'已应用，请重启 daemon':'应用失败: '+(a.error||''),a.ok);}catch(e){alert2(e.message,false);}});}else alert2(x.error||'下载失败',false);}catch(e){dl.disabled=false;alert2(e.message,false);}});}catch(e){alert2(e.message||'检查失败',false);}});
  }catch(e){$('page').innerHTML='<div class="lock"><span class="err">'+esc(e.message)+'</span></div>';}
}
const SHOW={ '总览':showSummary,'账号池':showSummary,'成长':showGrowth,'用量':showUsage,'会话':showSessions,'模型':showModels,'自动化':showAuto,'系统':showSystem };
function show(p){ (SHOW[p]||showSummary)().catch(e=>{ $('page').innerHTML='<div class="lock"><span class="err">'+esc(e.message)+'</span></div>'; }); }
$('tk-save').addEventListener('click',()=>{localStorage.setItem('wd-token',$('tk').value.trim());alert2('token 已保存到本机 localStorage',true);show(cur);});
$('tk').value=TK();
renderTabs();show(cur);setInterval(()=>{if(cur==='总览'||cur==='账号池')show(cur);},30000);
</script></body></html>`);
}

module.exports = { createServer };
