'use strict';
// core-routes.js —— 核心内联路由（鉴权/授权门之后、扩展路由表之前分发）。
// 入参均由 server.js 提供；命中时直接写出响应（调用方据 res.headersSent 判定），未命中返回 false。
module.exports = async function handleCoreRoutes({ req, res, url, p, json, readBody, handlers }) {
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
        let id = '', currentConversationId = '';
        try { const j = JSON.parse(body); id = String(j.id || ''); currentConversationId = String(j.currentConversationId || ''); } catch (_) {}
        if (!id) return json(400, { ok: false, error: '缺少账号 id' });
        const r = await handlers.switchStart(id, { currentConversationId });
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
        const r = await handlers.checkin(id);
        return json(r && r.ok === false ? 400 : 200, r);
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
        let passphrase = '', dir = '';
        try { const j = JSON.parse(body || '{}'); passphrase = String(j.passphrase || ''); dir = String(j.dir || '').trim(); } catch (_) {}
        const r = handlers.exportPool({ passphrase, dir });
        return json(r.ok ? 200 : 400, r);
      }
      if (req.method === 'POST' && p === '/api/import') {
        const body = await readBody(req, 16 * 1024 * 1024);
        let passphrase = '', envelope = null;
        try { const j = JSON.parse(body || '{}'); passphrase = String(j.passphrase || ''); envelope = j.envelope; } catch (_) {}
        const r = handlers.importPool({ passphrase, envelope });
        return json(r.ok ? 200 : 400, r);
      }
  return false;
};
