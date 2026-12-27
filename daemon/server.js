'use strict';
// server.js —— 本地 HTTP API：仅监听 127.0.0.1；X-WorkDaddy-Token 鉴权（/api/status 公开且只含非敏感状态）。
// 安全边界：响应永不包含令牌/凭据内容；CORS 仅回显白名单来源。
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { DATA_DIR, log, nowStr } = require('./core.js');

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
    const needToken = !(p === '/api/status' || p === '/console' || p === '/api/summary');
    if (needToken) {
      const sup = Buffer.from(String(req.headers['x-workdaddy-token'] || ''));
      const exp = Buffer.from(String(token));
      if (sup.length !== exp.length || !timingSafeEqual(sup, exp)) return json(401, { ok: false, error: '未授权' });
    }

    try {
      if (req.method === 'GET' && p === '/api/status') return json(200, await handlers.status());
      // 控制台只读汇总（公开、不含任何凭据；操作类端点仍需 token）
      if (req.method === 'GET' && p === '/api/summary') return json(200, await handlers.summary());
      if (req.method === 'GET' && p === '/api/accounts') return json(200, { ok: true, ...(await handlers.accounts()) });
      if (req.method === 'POST' && p === '/api/backup') { const r = await handlers.backup(); return json(r ? 200 : 500, { ok: !!r, ...(r || {}) }); }
      if (req.method === 'POST' && p === '/api/switch') {
        const body = await readBody(req, 64 * 1024);
        let id = ''; try { id = String(JSON.parse(body).id || ''); } catch (_) {}
        if (!id) return json(400, { ok: false, error: '缺少账号 id' });
        const r = await handlers.switch(id);
        return json(r.ok ? 200 : 400, r);
      }
      if (req.method === 'POST' && p === '/api/inject') { const r = await handlers.inject(); return json(200, { ok: !!r }); }
      if (req.method === 'POST' && p === '/api/open-console') { handlers.openConsole(); return json(200, { ok: true }); }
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
        let id = ''; try { id = String(JSON.parse(body || '{}').id || ''); } catch (_) {}
        if (!id) return json(400, { ok: false, error: '缺少账号 id' });
        return json(200, handlers.deleteAccount(id));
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
        const r = await handlers.health(id);
        return json(200, r);
      }
      if (req.method === 'GET' && p === '/api/growth') {
        const refresh = url.searchParams.get('refresh') === '1';
        return json(200, await handlers.growthAll(refresh));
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
        let targetUid = null; try { targetUid = JSON.parse(body || '{}').targetUid || null; } catch (_) {}
        return json(200, handlers.keepCleanup({ targetUid, dryRun: false }));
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
        const r = handlers.modelsAdd(patch);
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
        const r = handlers.modelsRemove(pid);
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

// 完整控制台（单页、无构建链）：跟随系统明暗；只读汇总免 token；
// 调度器开关/立即执行需粘贴 token（存 localStorage，不下发到任何远端）。
function serveConsole(res) {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>WorkDaddy · 控制台</title><style>
:root{--bg:#f5f5f7;--card:#fff;--tx:#1d1d1f;--t2:#6e6e73;--t3:#a1a1a6;--ln:rgba(0,0,0,.08);--ac:#0066cc;--ok:#248a3d;--okbg:rgba(52,199,89,.14);--er:#d70015;--erbg:rgba(255,59,48,.10)}
@media (prefers-color-scheme: dark){.coin{color:#ffd60a}:root{--bg:#161617;--card:#232325;--tx:#f2f2f7;--t2:#a1a1a6;--t3:#78787c;--ln:rgba(255,255,255,.1);--ac:#3f9eff;--ok:#30d158;--okbg:rgba(48,209,88,.16);--er:#ff6961;--erbg:rgba(255,69,58,.14)}}
*{box-sizing:border-box}body{font:14px/1.65 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;background:var(--bg);color:var(--tx);margin:0;padding:36px 20px 60px}
.wrap{max-width:860px;margin:0 auto}h1{font-size:21px;font-weight:700;letter-spacing:-.01em;margin:0 0 2px}h1 span{color:var(--ac)}
.sub{color:var(--t3);font-size:12.5px;margin-bottom:20px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:12px;margin-bottom:16px}
.card{background:var(--card);border:1px solid var(--ln);border-radius:14px;padding:16px 18px}
.card .k{color:var(--t2);font-size:12px}.card .v{font-size:22px;font-weight:700;margin-top:2px;font-variant-numeric:tabular-nums}
.card .v small{font-size:13px;font-weight:500;color:var(--t2)}
.coin{width:11px;height:11px;vertical-align:-1.5px;margin-right:2px;color:#d19a00}
h2{font-size:15px;font-weight:650;margin:26px 0 10px}
table{width:100%;border-collapse:collapse;background:var(--card);border:1px solid var(--ln);border-radius:14px;overflow:hidden}
th{font-size:12px;color:var(--t2);font-weight:500;text-align:left;padding:10px 14px;border-bottom:1px solid var(--ln)}
td{padding:10px 14px;border-bottom:1px solid var(--ln);font-size:13px}tr:last-child td{border-bottom:none}
.tag{display:inline-block;font-size:11px;font-weight:600;border-radius:999px;padding:1px 9px;line-height:18px}
.t-ok{background:var(--okbg);color:var(--ok)}.t-er{background:var(--erbg);color:var(--er)}.t-g{background:rgba(120,120,128,.14);color:var(--t2)}.t-b{background:rgba(0,122,255,.12);color:var(--ac)}
.btn{border:1px solid var(--ln);background:var(--card);color:var(--tx);border-radius:9px;padding:6px 14px;font-size:12.5px;font-weight:500;cursor:pointer}
.btn.pri{background:var(--ac);color:#fff;border-color:transparent}.btn:disabled{opacity:.45;cursor:default}
input{padding:7px 11px;border:1px solid var(--ln);border-radius:9px;background:var(--card);color:var(--tx);font-size:13px;outline:none;width:280px}
.hint{color:var(--t3);font-size:12px;margin-top:14px}.hist{color:var(--t2);font-size:12.5px;padding:3px 0}
.err{color:var(--er)}
</style></head><body><div class="wrap">
<h1>WorkDaddy <span>Lite</span> 控制台</h1>
<div class="sub" id="sub">加载中…</div>
<div class="grid" id="grid"></div>
<h2>账号池</h2>
<table id="acc"><thead><tr><th>账号</th><th>状态</th><th>今日签到</th><th style="text-align:right">积分</th></tr></thead><tbody><tr><td colspan="4">加载中…</td></tr></tbody></table>
<h2>调度器 <span style="font-weight:400;font-size:12px;color:var(--t3)">（开关与执行需 token）</span></h2>
<div class="card"><div id="sch">加载中…</div>
<div style="display:flex;gap:8px;align-items:center;margin-top:12px;flex-wrap:wrap">
<input id="tk" type="password" placeholder="粘贴 API token（.api-token）以解锁操作">
<button class="btn" id="tk-save">保存到本机</button>
<button class="btn pri" id="run" disabled>立即巡签一轮</button>
<span id="msg" class="hint" style="margin:0"></span></div></div>
<h2>最近会话保留</h2>
<div class="card" id="keep">加载中…</div>
<div class="hint">数据全部保留在本机；daemon 仅监听 127.0.0.1。本页只读汇总不含任何凭据；操作接口需本机 token 鉴权。</div>
</div><script>
const $=id=>document.getElementById(id);const TK=()=>localStorage.getItem('wd-token')||'';
const fmt=ts=>ts?new Date(ts).toLocaleString('zh-CN',{hour12:false}):'—';
const COIN='<svg class="coin" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M9.5 3.2c.35 0 .66.23.77.56l1.14 3.32a2.8 2.8 0 0 0 1.72 1.72l3.32 1.14a.81.81 0 0 1 0 1.53l-3.32 1.14a2.8 2.8 0 0 0-1.72 1.72l-1.14 3.32a.81.81 0 0 1-1.53 0l-1.14-3.32a2.8 2.8 0 0 0-1.72-1.72l-3.32-1.14a.81.81 0 0 1 0-1.53l3.32-1.14a2.8 2.8 0 0 0 1.72-1.72l1.14-3.32c.11-.33.42-.56.77-.56Z"/><path d="M18.6 14.4c.23 0 .44.15.51.37l.63 1.83c.08.22.25.4.47.47l1.83.63a.54.54 0 0 1 0 1.02l-1.83.63a.76.76 0 0 0-.47.47l-.63 1.83a.54.54 0 0 1-1.02 0l-.63-1.83a.76.76 0 0 0-.47-.47l-1.83-.63a.54.54 0 0 1 0-1.02l1.83-.63a.76.76 0 0 0 .47-.47l.63-1.83c.07-.22.28-.37.51-.37Z"/></svg>';
const fmtC=n=>n==null?'—':COIN+(n>=10000?(n/1000).toFixed(1)+'k':String(Math.round(n)));
async function load(){
  try{
    const s=await(await fetch('/api/summary')).json();
    $('sub').textContent='daemon v'+s.version+' · 当前账号 '+(s.current||'未知')+' · 刷新于 '+fmt(s.now);
    $('grid').innerHTML=
      '<div class="card"><div class="k">账号池</div><div class="v">'+s.accounts.length+' <small>个</small></div></div>'+
      '<div class="card"><div class="k">池内积分</div><div class="v">'+fmtC(s.totalCredits)+'</div></div>'+
      '<div class="card"><div class="k">今日签到</div><div class="v">'+s.scheduler.todayOk+' <small>/ '+s.scheduler.todayTotal+'</small></div></div>'+
      '<div class="card"><div class="k">自动签到</div><div class="v" style="font-size:16px;margin-top:5px">'+(s.scheduler.enabled?'已开启':'已关闭')+' <small>每 '+s.scheduler.tickMinutes+' 分钟</small></div></div>';
    $('acc').querySelector('tbody').innerHTML=s.accounts.map(a=>
      '<tr><td><b>'+a.nickname+'</b>'+(a.isCurrent?' <span class="tag t-b">当前</span>':'')+(a.sticky?' <span class="tag t-g">sticky</span>':'')+(a.missing?' <span class="tag t-er">缺失</span>':(!a.enabled?' <span class="tag t-g">停用</span>':''))+'</td>'+
      '<td>'+(a.status==='健康'?'<span class="tag t-ok">健康</span>':a.status==='令牌失效'?'<span class="tag t-er">令牌失效</span>':'<span class="tag t-g">'+a.status+'</span>')+'</td>'+
      '<td>'+(a.checkedIn?'<span class="tag t-ok">已签</span>':a.checkinFailed?'<span class="tag t-er">失败</span>':'<span class="tag t-g">未签</span>')+'</td>'+
      '<td style="text-align:right;font-variant-numeric:tabular-nums">'+(a.creditUnlimited?'∞':fmtC(a.credits))+'</td></tr>').join('');
    $('sch').innerHTML='状态：<b>'+(s.scheduler.enabled?'已开启':'已关闭')+'</b> · 上轮 '+fmt(s.scheduler.lastRun)+' · 今日 '+s.scheduler.todayOk+'/'+s.scheduler.todayTotal;
    $('keep').innerHTML=(s.keep.history.length?s.keep.history.map(h=>'<div class="hist">'+fmt(h.at)+' · '+h.fromNickname+' → '+h.toNickname+' · 复制 <b>'+h.copied+'</b>'+(h.failed?(' <span class="err">失败 '+h.failed+'</span>'):'')+'</div>').join(''):'切换账号时将自动保留最近会话（血缘映射 '+s.keep.lineage+' 条）。');
    $('run').disabled=!TK();
  }catch(e){ $('sub').textContent='加载失败：'+e.message; }
}
$('tk-save').addEventListener('click',()=>{localStorage.setItem('wd-token',$('tk').value.trim());$('msg').textContent='已保存到本机 localStorage';$('run').disabled=!TK();});
$('run').addEventListener('click',()=>{
  $('run').disabled=true;$('msg').textContent='执行中…';
  fetch('/api/scheduler/run',{method:'POST',headers:{'X-WorkDaddy-Token':TK()}})
    .then(r=>r.json()).then(j=>{$('msg').textContent=j.ok?('完成：成功 '+(j.success||0)+' · 已签 '+(j.skippedAlready||0)+' · 失败 '+(j.failed||0)):('失败：'+(j.error||j.reason||''));load();})
    .catch(e=>{$('msg').textContent='失败：'+e.message;}).finally(()=>{$('run').disabled=!TK();});
});
load();setInterval(load,30000);
</script></body></html>`);
}

module.exports = { createServer };
