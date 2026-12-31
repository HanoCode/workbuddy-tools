/* panel/src/03-api-refresh.js · 注入面板片段（由 panel/panel.js 按序拼入同一 IIFE） */
/* ---------------- API ---------------- */
function apiBase() { return state.instance ? API + '/api/i/' + state.instance : API; } // 面板路径自带前导 /，代理拼为 /api/i/<id>/api/xxx
// 巡收结果摘要（自动化页「巡收」按钮用；曾被误嵌进 api() 作用域导致 ReferenceError 吞掉真实结果）
function fmtSweep(r) {
  var parts = [];
  if (r.accepted) parts.push('接取 ' + r.accepted);
  if (r.claimed) parts.push('领取 ' + r.claimed);
  if (r.redeemed) parts.push('兑换 ' + r.redeemed);
  if (r.travel) parts.push('旅行 ' + r.travel);
  if (r.drawn) parts.push('抽奖 ' + r.drawn);
  var errHint = r.errors && r.errors.length ? ' · 异常 ' + r.errors.length + '：' + r.errors[0] : '';
  return { msg: (parts.length ? '巡收完成：' + parts.join(' · ') : '巡收完成：暂无可收奖励') + errHint, good: !(r.errors && r.errors.length) };
}
function api(path, opts) {
  opts = opts || {};
  return fetch(apiBase() + path, Object.assign({}, opts, {
    headers: Object.assign({'X-WorkDaddy-Token': TOKEN}, (opts.headers||{})),
  })).then(function(r){ return r.json().then(function(j){ if (!r.ok || j.ok === false) { var e = new Error(j.error || ('HTTP '+r.status)); e.busy = j.busy === true; e.body = j; throw e; } return j; }); });
}
function copyText(text) {
  var done = function(){ toast('已复制到剪贴板', true); };
  var fallback = function(){
    var ta = document.createElement('textarea');
    ta.value = text; ta.style.cssText = 'position:fixed;opacity:0';
    document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); done(); } catch (e) { toast('复制失败，请手动选择链接', false); }
    ta.remove();
  };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(done, fallback);
  } else fallback();
}
function toast(msg, ok) {
  var t = document.createElement('div'); t.className = 'toast';
  t.innerHTML = '<span class="' + (ok === false ? 'errc' : 'okc') + '">' + ICONS.check + '</span>' + esc(msg);
  root.appendChild(t);
  setTimeout(function(){ t.style.opacity = '0'; t.style.transition = 'opacity .3s'; setTimeout(function(){ t.remove(); }, 320); }, 2600);
}

/* ---------------- 主题跟随客户端 ---------------- */
function detectTheme() {
  var de = document.documentElement, b = document.body;
  var dark = (de.classList && de.classList.contains('cb-dark')) ||
    (de.getAttribute('data-theme') === 'dark') ||
    (b && b.getAttribute && b.getAttribute('data-vscode-theme-kind') && /dark/i.test(b.getAttribute('data-vscode-theme-kind'))) ||
    (b && b.getAttribute && b.getAttribute('data-vscode-theme-name') && /night|dark/i.test(b.getAttribute('data-vscode-theme-name')));
  root.setAttribute('data-theme', dark ? 'dark' : 'light');
}

/* ---------------- 骨架 ---------------- */
root.innerHTML = '<style>' + CSS + '</style>' +
  '<button class="fab" id="wd-fab" data-tip="WorkBuddy Tools" aria-label="WorkBuddy Tools，点击打开面板">' +
    '<span class="ndot"></span>' +
    '<svg viewBox="0 0 48 36" fill="none" aria-hidden="true">' +
      '<rect x="21" y="4" width="21" height="15" rx="5" fill="#fff" opacity=".38"/>' +
      '<rect x="6" y="12" width="23" height="19" rx="6" fill="#fff"/>' +
      '<rect class="eye" x="12.5" y="19" width="4.4" height="7" rx="2.2" fill="#111"/>' +
      '<rect class="eye" x="20" y="19" width="4.4" height="7" rx="2.2" fill="#111"/>' +
    '</svg></button>' +
  '<div class="panel hide" id="wd-panel">' +
    '<div class="ph"><span class="bmark"><svg viewBox="0 0 32 28" fill="none" aria-hidden="true">' +
      '<rect x="14" y="3" width="14" height="10" rx="3.5" fill="#fff" opacity=".38"/>' +
      '<rect x="4" y="9" width="15" height="13" rx="4" fill="#fff"/>' +
      '<rect x="8" y="13.5" width="2.8" height="4.6" rx="1.4" fill="#111"/>' +
      '<rect x="12.6" y="13.5" width="2.8" height="4.6" rx="1.4" fill="#111"/>' +
    '</svg></span><span class="bname">WorkBuddy Tools</span>' +
      '<span class="bver" id="wd-ver"></span>' +
      '<button class="ichip" id="wd-inst" data-tip="客户端管理 · 切换实例管理">…' + ICONS.chev + '</button>' +
      '<span class="hbtn"><span class="pstat" id="wd-stat"><i></i><span id="wd-stat-t">连接中…</span></span>' +
      '<button class="ibtn" id="wd-update" data-tip="检查更新"><span class="uic">' + ICONS.update + '<span class="ndot" id="wd-update-dot"></span></span><span class="utxt" id="wd-update-txt"></span></button>' +
      '<button class="ibtn" id="wd-refresh" data-tip="刷新额度与积分">' + ICONS.refresh + '</button>' +
      '<button class="ibtn" id="wd-close" data-tip="收起">' + ICONS.x + '</button></span></div>' +
    '<div class="ptabs" id="wd-tabs"></div>' +
    '<div class="pb" id="wd-body"></div>' +
    '<div class="pfoot"><button class="pub-link" id="wd-pub" data-tip="查看公众号二维码">' +
      '<span class="picon">' + ICONS.wechat + '</span>' +
      '<span class="ptxt">关注微信公众号【<b>' + esc(PUB_NAME) + '</b>】，获取更多工具和资讯</span></button>' +
      '<button class="btn full" id="wd-add-foot">' + ICONS.plus + ' 登录新账号</button></div>' +
  '</div>';

var fab = root.querySelector('#wd-fab');
var panel = root.querySelector('#wd-panel');
var tabsEl = root.querySelector('#wd-tabs');
var bodyEl = root.querySelector('#wd-body');

tabsEl.innerHTML = TABS.map(function(t){ return '<button class="ptab' + (state.tab===t.id?' on':'') + '" data-t="' + t.id + '">' + t.icon + '<span>' + t.name + '</span></button>'; }).join('');
tabsEl.addEventListener('click', function(e){
  var b = e.target.closest('[data-t]'); if (!b) return;
  state.tab = b.dataset.t;
  tabsEl.querySelectorAll('.ptab').forEach(function(x){ x.classList.toggle('on', x.dataset.t === state.tab); });
  renderTab();
});
fab.addEventListener('click', function(){ setPanel(!state.open); });
root.querySelector('#wd-close').addEventListener('click', function(){ setPanel(false); });
root.querySelector('#wd-refresh').addEventListener('click', function(){ forceRefresh({ manual:true }); });
root.querySelector('#wd-update').addEventListener('click', onUpdateClick);
root.querySelector('#wd-inst').addEventListener('click', function(){ toggleInstMenu(); });
loadFamily().then(updateInstChip).catch(function(){}); // 头部实例胶囊初始化
root.querySelector('#wd-add-foot').addEventListener('click', function(){ oauthFlow(); });
root.querySelector('#wd-pub').addEventListener('click', openPubModal);

function openPubModal() {
  openModal(
    '<span class="pub-ic">' + ICONS.wechat + '</span>关注微信公众号 · ' + esc(PUB_NAME),
    '<div class="pub-modal">' +
      '<div class="pub-qr">' + LIC_QR_SVG + '</div>' +
      '<div class="pub-name">微信扫码关注 <b>' + esc(PUB_NAME) + '</b></div>' +
      '<div class="pub-desc">获取更多工具和资讯，第一时间获取更新与实用技巧</div>' +
      '<div class="pub-code">发送关键词 <b>' + esc(LIC_KEYWORD) + '</b> 可获取验证码，解锁自动化功能</div>' +
    '</div>',
    '<button class="btn pri" id="wd-pub-ok">知道了</button>'
  );
  var ok = root.querySelector('#wd-pub-ok');
  if (ok) ok.addEventListener('click', closeModal);
}

// 邀请好友：复制/打开（事件委托，设置页任意重渲染后仍生效）
root.addEventListener('click', function(e){
  var t = e.target && e.target.closest ? e.target.closest('#wd-inv-copy, #wd-inv-open, #wd-inv-close, #wd-lic-go, #wd-lic-dismiss, #wd-lic-expand') : null;
  if (!t) return;
  if (t.id === 'wd-inv-close') {
    try { localStorage.setItem('wd-invite-dismissed', '1'); } catch (e2) {}
    if (state.tab === 'accounts' && !state.detailUid) renderAccounts();
    return;
  }
  // 激活卡：收起→一条安静入口线；展开→恢复完整卡；激活/复制设备码
  if (t.id === 'wd-lic-dismiss') {
    try { localStorage.setItem('wd-license-dismissed', '1'); } catch (e2) {}
    if (state.tab === 'accounts' && !state.detailUid) renderAccounts();
    return;
  }
  if (t.id === 'wd-lic-expand') {
    try { localStorage.removeItem('wd-license-dismissed'); } catch (e2) {}
    if (state.tab === 'accounts' && !state.detailUid) renderAccounts();
    requestAnimationFrame(focusLicInput);
    return;
  }
  if (t.id === 'wd-lic-go') return activateLicense();
  if (t.id === 'wd-inv-copy') return copyText(INVITE_URL);
  api('/api/open-url', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ url: INVITE_URL }) })
    .then(function(r){ toast(r.ok ? '已在系统浏览器打开邀请页' : (r.error || '打开失败'), r.ok); })
    .catch(function(e2){ toast('打开失败：' + e2.message, false); });
});

/* ---------------- 悬停提示（data-tip）：原生 title 在客户端里延迟大且部分场景不显示 ----------------
 * 委托 root 的 mouseover/out，弹出的 .wdtip 是 root 下 fixed 定位元素，不被面板 overflow 裁剪。
 * 必须在骨架 innerHTML 之后挂载——innerHTML 赋值会清掉先 append 的子节点。 */
var tipEl = document.createElement('div');
tipEl.className = 'wdtip';
root.appendChild(tipEl);
var tipTimer = null;
var tipHost = null;
function tipHide(){ clearTimeout(tipTimer); tipHost = null; tipEl.style.opacity = '0'; }
root.addEventListener('pointerdown', function(){ tipHide(); }, true);
root.addEventListener('mouseover', function(e){
  var t = e.target && e.target.closest ? e.target.closest('[data-tip]') : null;
  if (!t || (e.relatedTarget && t.contains(e.relatedTarget))) return; // 宿主内部移动不重复触发
  clearTimeout(tipTimer);
  tipTimer = setTimeout(function(){
    var txt = t.getAttribute('data-tip');
    if (!txt) return;
    tipHost = t;
    tipEl.textContent = txt;
    tipEl.style.display = 'block';
    tipEl.style.opacity = '0';
    var r = t.getBoundingClientRect();
    var x = Math.min(Math.max(8, r.left + r.width / 2 - tipEl.offsetWidth / 2), window.innerWidth - tipEl.offsetWidth - 8);
    var y = r.top - tipEl.offsetHeight - 7;
    if (y < 8) y = r.bottom + 7; // 顶部放不下 → 显示在下方
    tipEl.style.left = Math.round(x) + 'px';
    tipEl.style.top = Math.round(y) + 'px';
    tipEl.style.opacity = '1';
  }, 150);
});
root.addEventListener('mouseout', function(e){
  var t = e.target && e.target.closest ? e.target.closest('[data-tip]') : null;
  if (!t || (e.relatedTarget && t.contains(e.relatedTarget))) return;
  tipHide();
});

function setPanel(v) {
  state.open = v;
  panel.classList.toggle('hide', !v);
  if (!v) {
    tipHide();
    var im = root.querySelector('.instmenu');
    if (im) im.remove();
    var ic = root.querySelector('#wd-inst');
    if (ic) ic.classList.remove('open');
    state.instMenuOpen = false;
  }
  detectTheme();
  if (v) {
    refresh(); renderTab();
    loadUpdateState();
    // 打开面板自动刷新：限免额度与积分强制回源（60s 节流，避免频繁开关面板重复打官方接口）
    if (Date.now() - (state.lastForceAt || 0) > 60000) forceRefresh();
  }
}

/* ---------------- 数据 ---------------- */
var refreshTimer = null;
var retryTimer = null;
var retryDelay = 0;
function clearRetry(){ if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; } retryDelay = 0; }
// 限免快照跨重置点自愈：缓存里含「剩余 0 且重置点刚过」的模型时，超过 60s 自动重拉一次
// （非 force，吃 daemon 端宽限窗短 TTL；查到恢复后的真实额度后回到正常 30s 节拍）
function maybeHealFreeQuota() {
  if (!state.open || !state.freeQuota || state.freeQuota.error || !Array.isArray(state.freeQuota.accounts)) return;
  var t = Date.now();
  var stale = state.freeQuota.accounts.some(function(a){
    return a && a.ok && (a.models || []).some(function(m){ return m && m.remaining <= 0 && m.resetAt && m.resetAt <= t && t - m.resetAt < 10 * 60 * 1000; });
  });
  if (!stale) return;
  var lastAt = state.freeQuota.at || 0;
  if (t - lastAt < 60000 || t - (state.fqHealAt || 0) < 60000) return;
  state.fqHealAt = t;
  loadFreeQuota().then(function(){ if (state.open) renderTab(); });
}

function refresh() {
  // license 状态随轮询轻量同行（旧 daemon 无此端点时回落 null → 视为未启用激活门，UI 不出现）
  return Promise.all([
    api('/api/accounts'),
    api('/api/license/status').catch(function(){ return null; }),
  ]).then(function(rs){
    var d = rs[0];
    clearRetry();
    state.license = rs[1] || null;
    state.accounts = d.accounts || [];
    state.suggestion = d.suggestion || null;
    state.current = d.current || null;
    state.loaded = true; state.conn = true;
    updateConn(true);
    loadUpdateState();
    if (state.open) {
      // 用户正在输入（备注/签到门控等表单）时跳过本拍重绘，避免 30s 轮询清掉未保存内容
      var ae = document.activeElement;
      if (ae && bodyEl.contains(ae) && /^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName)) return;
      maybeHealFreeQuota();
      renderTab();
    }
  }).catch(function(e){
    state.conn = false; updateConn(false);
    // 列表态才整体替换；详情视图保留原内容，仅更新连接徽章
    var hint = /failed to fetch/i.test(e.message || '')
      ? '本地服务未运行或正在重启，请运行 sbin/watchdog.sh start'
      : e.message;
    if (state.open && state.tab === 'accounts' && !state.detailUid) bodyEl.innerHTML = '<div class="empty">无法连接本地服务<br><span class="hint">' + esc(hint) + ' · 自动重连中</span></div>';
    // 断连退避重试（2s → 4s → 8s → 16s → 20s），daemon 恢复后自动重绘，无需手动刷新页面
    if (!retryTimer && state.open) {
      retryDelay = retryDelay ? Math.min(retryDelay * 2, 20000) : 2000;
      retryTimer = setTimeout(function(){ retryTimer = null; refresh(); }, retryDelay);
    }
  });
}
function updateConn(ok){
  var s = root.querySelector('#wd-stat');
  s.className = 'pstat' + (ok ? '' : ' off');
  root.querySelector('#wd-stat-t').textContent = ok ? '已连接' : '未连接';
}
refreshTimer = setInterval(function(){ if (state.open) refresh(); }, 30000);
// 后台定期取 daemon 的更新状态（daemon 每 30 分钟回源 GitHub）：有新版本时图标亮起并提示
var updatePollTimer = setInterval(function(){ if (!document.hidden) loadUpdateState(); }, 5 * 60 * 1000);
var visHandler = function(){ if (!document.hidden) loadUpdateState(); };
document.addEventListener('visibilitychange', visHandler);
refresh();

// 限时免费额度快照（daemon 端 5 分钟缓存；force 才触发真实查询）
function loadFreeQuota(force) {
  if (state.freeQuotaFlight) return state.freeQuotaFlight;
  if (!force && state.freeQuota && !state.freeQuota.error) return Promise.resolve(state.freeQuota);
  var ep = state.epoch;
  state.freeQuotaFlight = (force
    ? api('/api/free-quota/refresh', { method:'POST', headers:{'Content-Type':'application/json'}, body:'{"refresh":true}' })
    : api('/api/free-quota'))
    .then(function(d){ if (ep !== state.epoch) return null; state.freeQuota = d; state.freeQuotaFlight = null; return d; },
          function(e){ if (ep !== state.epoch) return null; state.freeQuotaFlight = null; state.freeQuota = { error: (e && e.message) || '加载失败' }; return state.freeQuota; });
  return state.freeQuotaFlight;
}

// 强制刷新（手动点刷新按钮 / 打开面板自动触发）：限免额度与积分均跳过 daemon 5 分钟缓存回源官方接口，
// 完成后重绘当前 Tab。并发去重；manual=true 时给出 toast 反馈。
function forceRefresh(opts) {
  opts = opts || {};
  if (state.refreshing) return state.refreshing;
  state.lastForceAt = Date.now();
  var btn = root.querySelector('#wd-refresh');
  if (btn) btn.classList.add('spin');
  var ep = state.epoch;
  var p = Promise.all([
    loadFreeQuota(true),
    api('/api/health?refresh=1').catch(function(){ return null; }),
  ]).then(function(){
    if (ep !== state.epoch) return null;
    return refresh();
  }).then(function(){
    if (ep !== state.epoch) return;
    if (opts.manual) toast('额度与积分已刷新', true);
  }).catch(function(e){
    if (opts.manual) toast('刷新失败：' + ((e && e.message) || '未知错误'), false);
  }).then(function(){
    state.refreshing = null;
    var b = root.querySelector('#wd-refresh');
    if (b) b.classList.remove('spin');
  });
  state.refreshing = p;
  return p;
}

