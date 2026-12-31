/* panel/src/05-render-core.js · 注入面板片段（由 panel/panel.js 按序拼入同一 IIFE） */
/* ---------------- Tab 渲染 ---------------- */
function renderTab() {
  tipHide();
  // 仅在视图切换（换 tab / 进详情 / 返回列表）时回到顶部；同视图定时重绘保留滚动位置
  var vk = state.tab + (state.tab === 'accounts' && state.detailUid ? ':' + state.detailUid : '');
  var sameView = vk === state.viewKey;
  if (!sameView) { bodyEl.scrollTop = 0; state.viewKey = vk; }
  var st0 = sameView ? bodyEl.scrollTop : 0;
  if ((state.tab === 'models' || (state.tab === 'accounts' && !state.detailUid)) && !state.freeQuota && !state.freeQuotaFlight && !state.freeQuotaTried) {
    state.freeQuotaTried = true;
    var fqTab = state.tab;
    loadFreeQuota().then(function(){ if (state.tab === fqTab) renderTab(); });
  }
  var out;
  if (state.tab === 'accounts') out = state.detailUid ? renderDetail(state.detailUid) : renderAccounts();
  else if (state.tab === 'settings') out = renderSettings();
  else if (state.tab === 'keep') out = renderKeep();
  else if (state.tab === 'auto') out = renderAuto();
  else if (state.tab === 'growth') out = renderGrowth();
  else if (state.tab === 'models') out = renderModels();
  else if (state.tab === 'usage') out = renderUsage();
  else if (state.tab === 'system') out = renderSystem();
  if (sameView) bodyEl.scrollTop = st0; // innerHTML 重建会清滚动位置：同视图重绘后恢复
  return out;
}
// Tab 级加载失败态：错误信息 + 重试按钮（失败不再无限自动重取）
function renderLoadError(msg, retry) {
  bodyEl.innerHTML = '<div class="empty">加载失败<br><span class="hint">' + esc(msg || '未知错误') + '</span>' +
    '<div style="margin-top:10px"><button class="btn ghost" id="wd-retry">重试</button></div></div>';
  var b = bodyEl.querySelector('#wd-retry');
  if (b) b.addEventListener('click', function(){ b.disabled = true; b.textContent = '重试中…'; retry(); });
}

function maskUid(s){
  s = String(s || '');
  if (!s) return '—';
  if (s.length <= 4) return s[0] + '***' + s[s.length - 1];
  return s[0] + '**********' + s[s.length - 1];
}
function maskUin(s){
  s = String(s || '');
  return s.length >= 7 ? s.slice(0, 3) + '****' + s.slice(-4) : s;
}
function fmtTime(ts){
  if (!ts) return '—';
  var d = new Date(ts);
  if (isNaN(d.getTime())) return '—';
  var p = function(n){ return String(n).padStart(2, '0'); };
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}
// 限免额度重置倒计时（取最早一次即将到来的重置）
function fmtResetIn(ts, now){
  var mins = Math.round((ts - (now || Date.now())) / 60000);
  if (mins <= 0) return '';
  var h = Math.floor(mins / 60), m = mins % 60;
  return (h ? h + '小时' : '') + (m ? m + '分' : (h ? '' : '<1分'));
}
function earliestReset(models, now){
  var t = now || Date.now(), best = null;
  (models || []).forEach(function(m){
    if (!m || !m.resetAt || m.resetAt <= t) return;
    if (!best || m.resetAt < best.resetAt || (m.resetAt === best.resetAt && m.remaining < best.remaining)) best = m;
  });
  return best;
}
// 重置点刚过的宽限窗（与 daemon free-quota.js 的 RESET_GRACE_MS 一致）：窗内显示待刷新并可自动重拉
function resetTag(models, now){
  var t = now || Date.now();
  var rm = earliestReset(models, t);
  if (rm) {
    var rin = fmtResetIn(rm.resetAt, t);
    if (rin) return '<span class="tag t-gray" data-tip="' + esc(rm.name + ' 将于 ' + fmtTime(rm.resetAt) + ' 重置（' + rin + '后）') + '">重置 ' + esc(rin) + '</span>';
  }
  // 重置点已过但快照仍显示耗尽：官方侧大概率已恢复，等自动重查（10 分钟窗内）
  var ex = (models || []).filter(function(m){
    return m && m.remaining <= 0 && m.resetAt && m.resetAt <= t && t - m.resetAt < 10 * 60 * 1000;
  }).sort(function(a, b){ return b.resetAt - a.resetAt; })[0];
  if (ex) return '<span class="tag t-gray" data-tip="' + esc(ex.name + ' 重置点已过（' + fmtTime(ex.resetAt) + '），额度自动刷新中') + '">重置待刷新</span>';
  return '';
}
// 限免额度悬停明细：按活动目录列出全部限免模型；额度接口未返回的显式标注「暂无额度数据」。
// 每行一项、不重复重置时间（由 resetTag 单独承担），避免单行提示过长溢出视口。
function freeQuotaTip(fq, low){
  var models = (fq && fq.models) || [];
  var byId = {};
  models.forEach(function(m){ if (m && m.model) byId[m.model] = m; });
  var cat = state.freeQuota && state.freeQuota.catalog;
  var order = [], nameById = {};
  ((cat && cat.promotions) || []).forEach(function(p){
    (p.modelIds || []).forEach(function(id){ if (order.indexOf(id) < 0) order.push(id); });
  });
  ((cat && cat.caps) || []).forEach(function(c){
    if (!c || !c.freeId) return;
    if (order.indexOf(c.freeId) < 0) order.push(c.freeId);
    if (c.displayName) nameById[c.freeId] = c.displayName;
  });
  models.forEach(function(m){ if (m && m.model && order.indexOf(m.model) < 0) order.push(m.model); });
  var head = '限免额度 · 最低 ' + esc(String(low)) + '%';
  if (order.length > models.length) head += '（' + models.length + '/' + order.length + ' 项有数据）';
  var lines = [head];
  order.forEach(function(id){
    var m = byId[id];
    var nm = (m && m.name) || nameById[id] || id;
    lines.push(esc(nm) + '  ' + (m ? esc(String(m.remaining)) + '%' : '暂无额度数据'));
  });
  return lines.join('&#10;');
}

// 积分图标：SF Symbols「sparkles」双星形（主星 + 伴星），暖金随主题；
// fmtCredits 返回安全 HTML（值全部来自内部：数字/'∞'/null），调用处不要再 esc()——会转义掉 SVG
var ICON_CREDITS = '<svg class="coin" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">' +
  '<path d="M9.5 3.2c.35 0 .66.23.77.56l1.14 3.32a2.8 2.8 0 0 0 1.72 1.72l3.32 1.14a.81.81 0 0 1 0 1.53l-3.32 1.14a2.8 2.8 0 0 0-1.72 1.72l-1.14 3.32a.81.81 0 0 1-1.53 0l-1.14-3.32a2.8 2.8 0 0 0-1.72-1.72l-3.32-1.14a.81.81 0 0 1 0-1.53l3.32-1.14a2.8 2.8 0 0 0 1.72-1.72l1.14-3.32c.11-.33.42-.56.77-.56Z"/>' +
  '<path d="M18.6 14.4c.23 0 .44.15.51.37l.63 1.83c.08.22.25.4.47.47l1.83.63a.54.54 0 0 1 0 1.02l-1.83.63a.76.76 0 0 0-.47.47l-.63 1.83a.54.54 0 0 1-1.02 0l-.63-1.83a.76.76 0 0 0-.47-.47l-1.83-.63a.54.54 0 0 1 0-1.02l1.83-.63a.76.76 0 0 0 .47-.47l.63-1.83c.07-.22.28-.37.51-.37Z"/></svg>';
function fmtCredits(n){
  if (n == null) return '—';
  if (n === '∞' || n === Infinity) return '∞';
  var t;
  if (n >= 10000) { var k = (n / 1000).toFixed(1); t = (k.slice(-1) === '0' ? k.slice(0, -2) : k) + 'k'; }
  else t = Math.round(n).toLocaleString('en-US');
  return ICON_CREDITS + esc(t);
}
function fmtDay(ts){ if (!ts) return ''; var d = new Date(ts); return isNaN(d.getTime()) ? '' : (d.getMonth() + 1) + '/' + d.getDate(); }

// 额度条：积分包余量 Σremaining/Σtotal（先到期先用）；无限积分或无数据不渲染，不造假数据
function quotaBar(a){
  if (a.creditUnlimited || !a.segments || !a.segments.length) return '';
  var rem = 0, tot = 0;
  a.segments.forEach(function(s){ rem += s.remaining || 0; tot += s.total || 0; });
  if (tot <= 0) return '';
  var pct = Math.max(0, Math.min(100, Math.round(rem / tot * 100)));
  var tone = pct <= 10 ? ' err' : pct <= 25 ? ' amb' : '';
  return '<div class="ac-q"><i class="' + tone + '" style="width:' + pct + '%"></i></div>';
}

