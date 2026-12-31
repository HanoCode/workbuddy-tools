'use strict';
// channels/cdp.js —— CDP 面板通道（纯 UI 注入）：
// 探测调试端口 → 选 WorkBuddy 页面 target → WebSocket 连接 → 注入轻量面板 →
// 页面加载后补注 + 挂载校验 → Network 认证事件触发账号备份回调。
// 不做任何页面操作（无输入、无点击、无弹窗处理）。
// 另注入一条隐藏样式，屏蔽官方开发模式自带的性能浮层（见 PERF_HIDE）。
const { log, sleep } = require('../core.js');

const panelSource = require('../../panel/panel.js');
const clientProfiles = require('../client-profiles.js');
const API_RE = /\/auth|\/token|login|realms/i; // 登录/令牌类请求特征（只看 URL，不读请求体）

// 若用户自行以官方开发模式（NODE_ENV=development）启动客户端，渲染层会常驻性能浮层
// （CPU / Memory / FPS）。本工具 macOS 走 open -a 不带 NODE_ENV，正常不会出现该浮层；
// 这里仍注入一条隐藏样式作为兼容兜底：不改官方逻辑、不动桥接对象，浮层节点仍由官方 React 管理
// （CSS 隐藏不会与 React 的挂载/卸载冲突）。两个选择器互为兜底，防官方改名后静默失效。
const PERF_HIDE = `(() => {
  const add = () => {
    const parent = document.head || document.documentElement;
    if (!parent) return false;
    if (!document.getElementById('wd-perf-hide')) {
      const s = document.createElement('style');
      s.id = 'wd-perf-hide';
      s.textContent = '.workbuddy-performance-monitor,[data-testid=performance-monitor]{display:none!important}';
      parent.appendChild(s);
    }
    return true;
  };
  // 新文档钩子触发时 <html> 可能尚未创建：等根节点出现再挂
  if (!add()) new MutationObserver((_, mo) => { if (add()) mo.disconnect(); }).observe(document, { childList: true });
})()`;

class CdpChannel {
  constructor({ port = 9222, onBackup, onConnected }) {
    this.port = port;
    this.onBackup = onBackup || (() => {});
    this.onConnected = onConnected || null; // 客户端（重）连上并完成注入后触发一次（models reconcile 用）
    this.ws = null;
    this.seq = 0;
    this.pending = new Map(); // id → {resolve,reject}
    this.connected = false;
    this.injected = false;
    this.endpointReachable = false;
    this.targetUrl = '';
    this.stopped = false;
    this.reconnectTimer = null;
    this.injectChain = Promise.resolve(); // 串行化注入：connect 延时注入与 page-load 注入不并发重刷面板
    this.epoch = 0; // 每次 stop/forceReconnect 递增：陈旧 WS 的 onclose 与旧 start 循环一律失效
  }

  log(m) { log('cdp', m); }

  async probe() {
    try {
      const r = await fetch(`http://127.0.0.1:${this.port}/json/list`, { signal: AbortSignal.timeout(1500) });
      this.endpointReachable = true;
      const list = await r.json();
      // 选主页面：只认注册表中 desktop 类客户端的渲染页（WorkBuddy 家族的 .app 路径 /
      // Qoder、Trae 的 <slug>-app:// 自定义协议 / title 品牌前缀）；设置窗口/工具窗口降权。
      // 判据集中在 client-profiles.targetProfile，避免在此散落品牌正则；第三方页面一律不注入。
      const score = (t) => {
        const url = String(t.url || '');
        const title = String(t.title || '');
        if (!clientProfiles.isClientTarget(url, title)) return -1;
        if (/windowAppId=settings|windowKind=settings|utility/i.test(url)) return 5;
        return 10;
      };
      const candidates = list.filter((t) => t.type === 'page').map((t) => ({ t, s: score(t) })).filter((x) => x.s >= 0);
      candidates.sort((a, b) => b.s - a.s);
      return candidates.length ? candidates[0].t : null;
    } catch (_) { this.endpointReachable = false; return null; }
  }

  send(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== 1) return reject(new Error('CDP 未连接'));
      const id = ++this.seq;
      this.pending.set(id, { resolve, reject });
      const msg = { id, method, params };
      if (sessionId) msg.sessionId = sessionId;
      this.ws.send(JSON.stringify(msg));
      setTimeout(() => {
        if (this.pending.has(id)) { this.pending.delete(id); reject(new Error(`CDP 超时: ${method}`)); }
      }, 15000);
    });
  }

  // 窗口失焦时页面 lifecycle 变 inactive，evaluate 会失效——先激活再重试一次（原版语义）
  async sendActive(method, params = {}) {
    try {
      return await this.send(method, params);
    } catch (e) {
      if (!/inactive/i.test(String(e.message))) throw e;
      try { await this.send('Page.setWebLifecycleState', { state: 'active' }); } catch (_) {}
      return this.send(method, params);
    }
  }

  async connect(target) {
    const epoch = this.epoch;
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    this.targetUrl = target.url || '';
    this.ws = ws;
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = () => reject(new Error('WS 错误'));
      setTimeout(() => reject(new Error('WS 连接超时')), 8000);
    });
    // 连接期间被 forceReconnect/stop 取代：丢弃过期 WS，避免与新一轮循环并存
    if (this.stopped || this.epoch !== epoch || this.ws !== ws) { try { ws.close(); } catch (_) {} return; }
    ws.onmessage = (ev) => this.onMessage(String(ev.data));
    ws.onclose = () => {
      if (this.ws !== ws) return; // 陈旧 WS 关闭不触发重连
      this.connected = false; this.injected = false; this.ws = null;
      if (!this.stopped) { this.log('连接断开，5 秒后重连'); this.scheduleReconnect(5000, epoch); }
    };
    this.connected = true;
    await this.send('Page.enable');
    await this.send('Network.enable');
    // 先隐藏官方性能浮层，再挂面板（register：预置到后续新文档，刷新/切号导航不闪现）
    await this.hidePerfMonitor(true);
    this.log(`已连接 target=${String(this.targetUrl).slice(0, 60)}`);
    setTimeout(() => {
      this.inject('connect').then((ok) => {
        // 注入成功才视为「客户端已就绪」：给启动重写 models.json 的路径让路（约启动后 6s，回调侧再延迟）
        if (ok && typeof this.onConnected === 'function') { try { this.onConnected(); } catch (_) {} }
      }).catch(() => {});
    }, 800);
  }

  onMessage(raw) {
    let msg; try { msg = JSON.parse(raw); } catch (_) { return; }
    if (msg.id && this.pending.has(msg.id)) {
      const p = this.pending.get(msg.id); this.pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message || 'CDP error'));
      else p.resolve(msg.result);
      return;
    }
    const m = msg.method || '';
    if (m === 'Page.loadEventFired') this.inject('page-load');
    else if (m === 'Network.requestWillBeSent') {
      const url = String((msg.params && msg.params.request && msg.params.request.url) || '');
      if (API_RE.test(url)) this.onBackup('network-auth');
    }
  }

  // 隐藏官方性能浮层（见 PERF_HIDE）：立即作用于当前文档，幂等。
  // register=true 时同时预置到后续新文档——每个 CDP 会话只需注册一次，故仅 connect 传入。
  async hidePerfMonitor(register = false) {
    try {
      await this.send('Runtime.evaluate', { expression: PERF_HIDE });
      if (register) await this.send('Page.addScriptToEvaluateOnNewDocument', { source: PERF_HIDE });
      return true;
    } catch (e) { this.log(`性能浮层隐藏失败: ${e.message}`); return false; }
  }

  // 注入面板：两步（先清理旧实例与孤儿定时器再注入），带挂载校验与重试。
  // 串行化：connect 延时注入与 page-load 注入不并发执行，避免反复移除 #wd-root 造成面板闪烁；
  // 陈旧代际实例直接清理后重注（不再整页 reload 增加一次无谓闪白）。
  async inject(reason = 'manual', attempt = 0) {
    const run = () => this.injectOnce(reason, attempt);
    const next = this.injectChain.then(run, run);
    this.injectChain = next.then(() => {}, () => {});
    return next;
  }

  async injectOnce(reason = 'manual', attempt = 0) {
    if (!this.connected) return false;
    await this.hidePerfMonitor();
    let script;
    try { script = panelSource.source(); } catch (e) { this.log(`面板脚本读取失败: ${e.message}`); return false; }
    script = script
      .replace(/__WD_API__/g, `http://127.0.0.1:${globalThis.WD_PORT || 47832}`)
      .replace(/__WD_TOKEN__/g, String(globalThis.WD_TOKEN || ''));
    const cleanup = `try{(window.__wdPanelCleanup||[]).forEach(function(d){try{d()}catch(e){}})}catch(e){};try{while(document.getElementById('wd-root'))document.getElementById('wd-root').remove()}catch(e){};1`;
    try {
      await this.sendActive('Runtime.evaluate', { expression: cleanup });
      await this.sendActive('Runtime.evaluate', { expression: script, returnByValue: false });
    } catch (e) { this.log(`注入失败(${reason}): ${e.message}`); return false; }
    // 挂载校验：最多 5 次 × 350ms（要求实例唯一）
    for (let i = 0; i < 5; i++) {
      await sleep(350);
      try {
        const r = await this.send('Runtime.evaluate', { expression: `(function(){var n=document.querySelectorAll('#wd-root');return n.length===1 && !!n[0].querySelector('#wd-fab');})()`, returnByValue: true });
        if (r && r.result && r.result.value === true) {
          this.injected = true;
          this.log(`面板已挂载（${reason}${attempt ? `,重试${attempt}` : ''}）`);
          return true;
        }
      } catch (_) {}
    }
    if (attempt < 2) { await sleep(700); return this.injectOnce(reason + '-retry', attempt + 1); }
    this.injected = false;
    return false;
  }

  async reload() {
    if (!this.connected) throw new Error('CDP 未连接，无法刷新页面');
    await this.send('Page.reload', { ignoreCache: false });
    this.log('已触发页面刷新（使新凭据生效）');
  }

  // 官方语义的切号生效方式：导航到 renderer 入口并携带 accountSnapshot（目标账号快照），
  // 客户端据此直接以目标身份初始化（原版 WorkDaddy 同款参数，URL 双重编码）。
  async navigateToAccount(account) {
    if (!this.connected) throw new Error('CDP 未连接');
    const cur = await this.send('Runtime.evaluate', { expression: 'location.href', returnByValue: true });
    const href = String((cur.result && cur.result.value) || '');
    const url = new URL(href);
    const snap = JSON.stringify(Object.assign({
      version: 1, type: 'personal', editionType: 'free', isPro: false, isAdmin: false,
      oneidAccountId: '', showDefaultPermission: true,
    }, account, { savedAt: Date.now() }));
    url.searchParams.delete('accountSnapshot');
    url.searchParams.set('accountSnapshot', encodeURIComponent(snap)); // searchParams 再编码一次 = 官方双重编码
    await this.send('Page.navigate', { url: url.toString() });
    this.log('已导航至账号快照（切号免重启生效）');
  }

  // 等待渲染层官方 profile 对象变为目标 uid（主进程读到新登录文件的权威信号，原版 readRendererAccountSnapshot 语义）。
  // 返回匹配到的 profile（含 uid/nickname/type 等快照字段），超时返回 null。
  async waitForProfileUid(expectedUid, budgetMs = 15000) {
    const want = String(expectedUid || '');
    if (!want || !this.connected) return null;
    const expr = `(async function(){try{var p=globalThis.wb&&globalThis.wb.account&&typeof globalThis.wb.account.profile==='function'?await globalThis.wb.account.profile():null;return p&&p.uid?{uid:String(p.uid),nickname:p.nickname,type:p.type,editionType:p.editionType,enterpriseId:p.enterpriseId,enterpriseName:p.enterpriseName,enterpriseUserName:p.enterpriseUserName,avatarUrl:p.avatarUrl,isPro:p.isPro,isAdmin:p.isAdmin,oneidAccountId:p.oneidAccountId,enableArdotDesign:p.enableArdotDesign,showDefaultPermission:p.showDefaultPermission,href:location.href}:null;}catch(e){return null;}})()`;
    const deadline = Date.now() + budgetMs;
    while (Date.now() < deadline) {
      try {
        const r = await this.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
        const p = r && r.result && r.result.value;
        if (p && String(p.uid) === want) return p;
      } catch (_) {}
      await sleep(400);
    }
    return null;
  }

  // 读取渲染层当前会话 ID（与面板 wdCurrentConvId 同口径）：自动切号路径没有面板入参，
  // 由此补上 openSessionId，让会话血缘同步的「当前会话优先/退避重试」对自动切号同样生效。
  async currentConversationId() {
    if (!this.connected) return '';
    const expr = `(function(){try{
      var c=window.wb&&window.wb.conversations;
      if(c&&c.currentId)return String(c.currentId);
      var r=document.querySelector('.cr-document[data-root-id]');
      if(r&&r.getAttribute('data-root-id'))return String(r.getAttribute('data-root-id'));
      var s=document.querySelector('[data-conversation-id].active,[data-conversation-id][aria-selected="true"],[data-conversation-id][class*="active"]');
      if(s)return String(s.getAttribute('data-conversation-id')||s.getAttribute('data-id')||'');
    }catch(e){}return '';})()`;
    try {
      const r = await this.sendActive('Runtime.evaluate', { expression: expr, returnByValue: true });
      return String((r && r.result && r.result.value) || '').slice(0, 200);
    } catch (_) { return ''; }
  }

  // 校验 webapp 实际使用的账号身份：捕获 Authorization JWT 的 uid。返回 true = 与期望 uid 一致。
  // opts.trigger：先挂监听再触发加载（导航路径必须如此——accountSnapshot 参数会被 SPA 在启动后剥掉，
  // 二次 reload 会丢失快照退回旧身份，导致「导航→校验必失败→再多一次重启」）。
  // opts.reload：无 trigger 时主动刷新一次（重启兜底路径用）。opts.budgetMs：等待窗口（默认 30s）。
  async captureWebappUid(expectedUid, opts = {}) {
    const budgetMs = Number(opts.budgetMs) > 0 ? Number(opts.budgetMs) : 30000;
    if (!this.connected) return false;
    try { await this.send('Network.enable'); } catch (_) {}
    const seen = new Set();
    const onMsg = (raw) => {
      try {
        const m = JSON.parse(raw);
        if (m.method === 'Network.requestWillBeSent') {
          const h = (m.params.request.headers || {});
          const auth = h.Authorization || h.authorization || '';
          if (/Bearer /.test(auth)) {
            try {
              const payload = JSON.parse(Buffer.from(auth.slice(7).split('.')[1], 'base64').toString('utf8'));
              const uid = payload.uid || payload.user_id || payload.sub;
              if (uid) seen.add(uid);
            } catch (_) {}
          }
        }
      } catch (_) {}
    };
    this.ws.addEventListener('message', onMsg);
    try {
      if (opts.trigger) await opts.trigger();
      else if (opts.reload) await this.send('Page.reload', { ignoreCache: false });
      // 等待页面发出认证请求（冷启动约 12-15s；出现期望 uid 即成功）
      const deadline = Date.now() + budgetMs;
      while (Date.now() < deadline) {
        await sleep(500);
        if (seen.has(expectedUid)) return true;
      }
      return false; // 有请求但 uid 不匹配 → 身份未切换
    } finally {
      try { this.ws.removeEventListener('message', onMsg); } catch (_) {}
      // 保持 Network 开启：cdp.connect() 本就 Network.enable，关闭会导致 onMessage 的
      // network-auth 备份回调停摆，切号后新令牌只能等 60s 轮询才入池（拖累签到/健康态）。
    }
  }

  // 兼容旧签名：刷新页面并捕获 JWT uid
  async verifyWebappUid(expectedUid) {
    return this.captureWebappUid(expectedUid, { reload: true });
  }

  // 重连定时器去重：保证任意时刻最多一条 probe/connect 循环
  scheduleReconnect(delay, epoch) {
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    const expected = epoch === undefined ? this.epoch : epoch;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.stopped && this.epoch === expected) this.start(expected);
    }, delay);
  }

  // 强制重连（客户端重启后旧 WS 已死）：先 stop 阻塞旧循环，再起唯一新循环
  forceReconnect() {
    this.stop();
    this.start();
  }

  // 等待真实重连 + 注入完成（最多 timeoutMs）
  async waitInjected(timeoutMs = 60000) {
    for (let i = 0; i < timeoutMs / 500; i++) {
      if (this.connected && this.injected) return true;
      await sleep(500);
    }
    return this.connected && this.injected;
  }

  async start(epoch = this.epoch) {
    this.stopped = false;
    this.epoch = epoch;
    for (;;) {
      if (this.stopped || this.epoch !== epoch) return;
      const target = await this.probe();
      if (this.stopped || this.epoch !== epoch) return;
      if (target) {
        try { await this.connect(target); return; }
        catch (e) { this.log(`连接失败: ${e.message}`); }
      }
      if (this.stopped || this.epoch !== epoch) return;
      await sleep(3000);
    }
  }

  stop() {
    this.stopped = true;
    this.epoch++;
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    const ws = this.ws;
    this.ws = null;
    this.connected = false; this.injected = false;
    try { ws && ws.close(); } catch (_) {}
  }
}

module.exports = { CdpChannel };
