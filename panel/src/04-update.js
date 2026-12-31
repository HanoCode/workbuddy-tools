/* panel/src/04-update.js · 注入面板片段（由 panel/panel.js 按序拼入同一 IIFE） */
/* ---------------- 在线更新（GitHub Releases 整包） ---------------- */
function pad2(n){ return n < 10 ? '0' + n : '' + n; }
function fmtBytes(n){
  n = Number(n) || 0;
  if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
  if (n >= 1024) return Math.round(n / 1024) + ' KB';
  return n + ' B';
}
function fmtDate(ts){
  if (!ts) return '';
  var d = new Date(ts);
  if (isNaN(d.getTime())) return '';
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
}
var UPDATE_POLL_MS = 700;
function loadUpdateState(){
  var ep = state.epoch;
  return api('/api/release/status').then(function(d){
    if (ep !== state.epoch) return null;
    state.update = d; updateBadge(); notifyUpdate(d); return d;
  }).catch(function(){ return null; });
}
function updateBadge(){
  var u = state.update || {};
  var has = u.available === true;
  var running = updateRunning();
  var task = state.updateTask;
  var verEl = root.querySelector('#wd-ver');
  if (verEl && u.current) verEl.textContent = 'v' + u.current;
  var b = root.querySelector('#wd-update'); if (!b) return;
  b.classList.toggle('has-upd', has || running);
  var txt = root.querySelector('#wd-update-txt');
  if (txt) txt.textContent = running
    ? ('更新中' + (task && task.stage === 'downloading' ? ' ' + (Number(task.percent) || 0) + '%' : ''))
    : (has ? ('有更新 v' + (u.latest || '')) : '');
  var tip = running
    ? ('正在后台更新 v' + ((task && task.version) || u.latest || '') + (task && task.stage === 'downloading' ? ' ' + (Number(task.percent) || 0) + '%' : '') + '，点击查看进度')
    : (has ? ('发现新版本 v' + (u.latest || '') + '，点击更新') : '检查更新');
  b.setAttribute('data-tip', tip);
  var fab = root.querySelector('#wd-fab');
  if (fab) {
    fab.classList.toggle('has-upd', has || running);
    fab.setAttribute('data-tip', running ? ('WorkBuddy Tools · 正在后台更新 v' + ((task && task.version) || u.latest || '') + '，点击查看进度')
      : (has ? ('WorkBuddy Tools · 发现新版本 v' + (u.latest || '') + '，点击更新') : 'WorkBuddy Tools'));
  }
}
// 后台轮询到新版本：图标亮起红点（头部更新图标 + 悬浮球）并提示一次；同一版本不重复打扰
function notifyUpdate(d){
  if (!d || d.available !== true || !d.latest) return;
  if (state.updateNotified === d.latest) return;
  state.updateNotified = d.latest;
  try {
    if (localStorage.getItem('wd-update-notified') === d.latest) return;
    localStorage.setItem('wd-update-notified', d.latest);
  } catch (_) {}
  toast('发现新版本 v' + d.latest + '，点击更新图标查看更新内容', true);
}
function onUpdateClick(){
  var u = state.update || {};
  if (updateRunning() || (u.available && u.latest)) return openUpdateModal();
  if (u.phase === 'downloading' || u.phase === 'applying') return openUpdateModal();
  var btn = root.querySelector('#wd-update');
  if (btn) btn.classList.add('spin');
  api('/api/release/check', { method:'POST', headers:{'Content-Type':'application/json'}, body:'{}' })
    .then(function(r){
      if (btn) btn.classList.remove('spin');
      if (r && r.available) {
        return loadUpdateState().then(function(){ updateBadge(); openUpdateModal(); });
      }
      toast('已是最新版本 v' + ((r && r.current) || u.current || '?') + '，未发现更新', true);
      return loadUpdateState();
    })
    .catch(function(e){
      if (btn) btn.classList.remove('spin');
      toast(((e && e.message) || '检查更新失败'), false);
    });
}
// 更新说明 Markdown → 安全 HTML（仅支持标题/列表/表格/行内代码/加粗；先转义再拼标签）
function mdInline(s){
  return esc(s)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/\[([^\]]+)\]\((?:https?:)?\/\/[^\s)]+\)/g, '$1');
}
function renderNotes(md){
  var lines = String(md || '').replace(/\r/g, '').split('\n');
  var out = [], list = [], table = [], para = [];
  function flushList(){
    if (!list.length) return;
    out.push('<ul>' + list.map(function(x){ return '<li>' + mdInline(x) + '</li>'; }).join('') + '</ul>');
    list = [];
  }
  function flushTable(){
    if (!table.length) return;
    var rows = table.filter(function(r){ return !/^\s*\|?[\s:|-]+\|?\s*$/.test(r); });
    if (rows.length) {
      var cells = function(r){
        return r.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(function(c){ return mdInline(c.trim()); });
      };
      var html = '<table>';
      rows.forEach(function(r, i){
        var tag = i === 0 ? 'th' : 'td';
        html += '<tr>' + cells(r).map(function(c){ return '<' + tag + '>' + c + '</' + tag + '>'; }).join('') + '</tr>';
      });
      out.push(html + '</table>');
    }
    table = [];
  }
  function flushPara(){
    if (!para.length) return;
    out.push('<p>' + para.map(mdInline).join('<br>') + '</p>');
    para = [];
  }
  function flushAll(){ flushList(); flushTable(); flushPara(); }
  lines.forEach(function(line){
    var t = line.trim();
    var h = /^#{1,6}\s+(.+)$/.exec(t);
    var li = /^[-*]\s+(.+)$/.exec(t);
    if (/^\|.*\|$/.test(t) || (table.length && /^\|/.test(t))) {
      flushList(); flushPara(); table.push(t); return;
    }
    if (h) { flushAll(); out.push('<h4>' + mdInline(h[1]) + '</h4>'); return; }
    if (li) { flushTable(); flushPara(); list.push(li[1]); return; }
    if (!t) { flushAll(); return; }
    if (/^(-{3,}|\*{3,})$/.test(t)) { flushAll(); return; }
    flushList(); flushTable(); para.push(t);
  });
  flushAll();
  return out.join('');
}
function updateRunning(){ var t = state.updateTask; return !!(t && t.stage !== 'error' && t.stage !== 'done'); }
function updateTaskHtml(t){
  if (!t) return '';
  if (t.stage === 'checking') return '正在检查最新版本…';
  if (t.stage === 'downloading') return '正在下载 v' + esc(t.version || '') + '（' + esc(t.asset || '安装包') + ' · ' + fmtBytes(t.done) + ' / ' + fmtBytes(t.total) + '）';
  if (t.stage === 'applying') return '<span class="okc">✓</span> 更新包已校验，正在替换程序并重启服务…可最小化到后台，完成后自动生效。';
  if (t.stage === 'restart') return '正在重启服务以完成更新，请稍候…（面板将在新版本启动后自动恢复）';
  if (t.stage === 'done') return '<span class="okc">✓</span> 已更新到 v' + esc(t.version || '') + '，重新打开客户端后生效。';
  if (t.stage === 'error') return '<span class="errc">✗ 更新失败：' + esc(t.error || '未知错误') + '</span>';
  return '';
}
function updateBtnText(t){
  if (!t) return '立即更新';
  if (t.stage === 'downloading') return '下载中 ' + (Number(t.percent) || 0) + '%';
  if (t.stage === 'applying' || t.stage === 'restart') return '正在更新…';
  if (t.stage === 'done') return '已更新';
  if (t.stage === 'error') return '重试';
  return '准备中…';
}
function openUpdateModal(){
  var u = state.update || {};
  var canApply = u.canApply !== false;
  var notes = String(u.notes || '').trim();
  var t = state.updateTask;
  var latest = (t && t.version) || u.latest || u.targetVersion || '?';
  var running = updateRunning();
  var defaultSt = canApply
    ? '点击「立即更新」：自动下载安装包并校验 SHA-256，随后替换程序并重启服务，账号与配置保留；更新在后台进行，可最小化弹窗。'
    : esc(u.applyBlock || '当前环境不支持自动更新');
  closeModal();
  var m = openModal(
    '发现新版本 v' + esc(latest),
    '<div class="upd-box">' +
      '<div class="upd-cur">当前 v' + esc(u.current || '?') + ' → 最新 v' + esc(latest) +
        (u.publishedAt ? ' · <span class="hint">' + esc(fmtDate(u.publishedAt)) + '</span>' : '') + '</div>' +
      (notes ? '<div class="upd-notes">' + renderNotes(notes) + '</div>' : '<div class="hint" style="margin-bottom:10px">该版本未提供更新说明</div>') +
      '<div class="upd-st" id="wd-upd-st">' + (t ? updateTaskHtml(t) : defaultSt) + '</div>' +
      (canApply ? '' : '<div class="hint" style="margin-top:6px">可在 GitHub Releases 手动下载：HanoCode/workbuddy-tools</div>') +
      '<div class="upd-bar" style="' + (t ? 'display:block' : '') + '"><i style="width:' + (t ? (Number(t.percent) || 0) : 0) + '%"></i></div>' +
    '</div>',
    '<button class="btn ghost" data-close-x>' + (running ? '最小化' : '稍后再说') + '</button>' +
    (canApply ? '<button class="btn pri" id="wd-upd-go"' + (running ? ' disabled' : '') + '>' + esc(t ? updateBtnText(t) : '立即更新') + '</button>' : '')
  );
  m._isUpdate = true;
  m.querySelector('[data-close-x]').addEventListener('click', closeModal);
  var go = m.querySelector('#wd-upd-go');
  if (go) go.addEventListener('click', function(){ startUpdateApply(); });
}
function paintUpdateModal(){
  var m = root.querySelector('.wdmodal'); if (!m || !m._isUpdate) return;
  var t = state.updateTask;
  var st = m.querySelector('#wd-upd-st'); if (st && t) st.innerHTML = updateTaskHtml(t);
  var bar = m.querySelector('.upd-bar'); if (bar) bar.style.display = t ? 'block' : 'none';
  var fill = m.querySelector('.upd-bar i'); if (fill) fill.style.width = (t ? (Number(t.percent) || 0) : 0) + '%';
  var go = m.querySelector('#wd-upd-go');
  if (go && t) { go.disabled = updateRunning() || t.stage === 'done'; go.textContent = updateBtnText(t); }
  var min = m.querySelector('[data-close-x]'); if (min) min.textContent = updateRunning() ? '最小化' : '稍后再说';
}
// 后台更新任务与弹窗解耦：弹窗最小化/关闭后继续下载与替换，重开弹窗可看到实时进度
function applyResultOf(d, t){
  var la = d && d.lastApply;
  if (!la || !t || !t.version || la.to !== t.version) return null;
  if (Number(la.at) < (t.startedAt || 0)) return null;
  return la;
}
function stopUpdatePoll(){
  if (state.updatePoll) { clearInterval(state.updatePoll); state.updatePoll = null; }
}
function failUpdateTask(msg){
  var t = state.updateTask; if (!t) return;
  t.stage = 'error'; t.error = msg || '未知错误';
  stopUpdatePoll(); updateBadge(); paintUpdateModal();
}
function syncUpdateTask(d){
  if (!d) return;
  state.update = d; updateBadge();
  var t = state.updateTask;
  if (!t || t.stage === 'error' || t.stage === 'done') return;
  var la = applyResultOf(d, t);
  if (la && la.ok === true) {
    t.stage = 'done'; stopUpdatePoll(); updateBadge(); paintUpdateModal(); return;
  }
  if (la && la.ok === false && la.error) { failUpdateTask(la.error); return; }
  if (d.phase === 'downloading' && d.progress) {
    t.stage = 'downloading';
    t.percent = Number(d.progress.percent) || 0;
    t.version = d.progress.version || d.targetVersion || t.version;
    t.asset = d.progress.asset || t.asset || '';
    t.done = d.progress.done; t.total = d.progress.total;
  } else if (d.phase === 'applying') {
    t.stage = 'applying'; t.percent = 100;
  } else if (d.phase === 'idle' && t.stage === 'restart' && t.version && d.current === t.version) {
    t.stage = 'done'; stopUpdatePoll();
  }
  updateBadge(); paintUpdateModal();
}
function startUpdateApply(){
  if (updateRunning()) return;
  var ver = (state.update && (state.update.latest || state.update.targetVersion)) || '';
  state.updateTask = { stage: 'checking', percent: 0, version: ver, asset: '', done: 0, total: 0, error: '', startedAt: Date.now() };
  stopUpdatePoll();
  state.updatePoll = setInterval(function(){
    var t = state.updateTask;
    if (!t || t.stage === 'error' || t.stage === 'done') { stopUpdatePoll(); return; }
    if (Date.now() - (t.startedAt || 0) > 120000) {
      failUpdateTask('更新超时：替换程序未在 2 分钟内完成，请检查 updates/release/apply.log'); return;
    }
    api('/api/release/status').then(function(d){ syncUpdateTask(d); }).catch(function(){
      var cur = state.updateTask;
      if (!cur || cur.stage === 'error' || cur.stage === 'done') return;
      if (Date.now() - (cur.startedAt || 0) > 120000) {
        failUpdateTask('更新超时：服务未能在 2 分钟内重启，请检查 updates/release/apply.log');
        return;
      }
      cur.stage = 'restart';
      paintUpdateModal();
    });
  }, UPDATE_POLL_MS);
  updateBadge(); paintUpdateModal();
  api('/api/release/apply', { method:'POST', headers:{'Content-Type':'application/json'}, body:'{}' })
    .then(function(r){
      var t = state.updateTask; if (!t) return;
      if (r && r.applying) {
        t.stage = 'applying'; t.percent = 100;
        updateBadge(); paintUpdateModal();
        return;
      }
      failUpdateTask((r && r.error) || '未知错误');
    })
    .catch(function(e){
      var t = state.updateTask; if (!t) return;
      var msg = (e && e.message) || '未知错误';
      // 宿主通道中断（daemon 已退出或 Broker 回收请求）≠ 更新失败：复核后台状态后再判定
      if (!/Broker|execution attempt|Failed to fetch|NetworkError|fetch failed|ECONNRESET|socket hang up/i.test(msg)) {
        failUpdateTask(msg); return;
      }
      api('/api/release/status').then(function(d){
        var cur = state.updateTask; if (!cur || cur.stage === 'error' || cur.stage === 'done') return;
        if ((d && (d.phase === 'downloading' || d.phase === 'applying' || d.phase === 'checking')) || applyResultOf(d, cur)) {
          cur.stage = 'applying'; cur.percent = 100;
          updateBadge(); paintUpdateModal();
        } else failUpdateTask(msg);
      }).catch(function(){
        // 服务已退出进入替换窗口：保持 restart 轮询，交由超时/结果判定
      });
    });
}

