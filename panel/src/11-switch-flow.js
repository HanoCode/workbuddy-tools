/* panel/src/11-switch-flow.js · 注入面板片段（由 panel/panel.js 按序拼入同一 IIFE） */
/* ---------------- 登录新账号（免退出 OAuth，真实调用） ---------------- */
function oauthFlow() {
  var m = openModal('登录新账号',
    '<div class="hint" style="margin-bottom:12px">系统浏览器将打开官方授权页；完成登录后账号自动加入号池——<b>不会退出当前登录</b>。</div>' +
    '<div id="wd-oauth-st" class="hint">准备中…</div>',
    '<span class="hint" style="margin-right:auto">轮询授权结果（最长 15 分钟）</span>' +
    '<button class="btn" data-x>关闭</button>');
  m.querySelector('[data-x]').addEventListener('click', closeModal);
  var st = m.querySelector('#wd-oauth-st');
  api('/api/oauth/start', {method:'POST'}).then(function(r){
    st.innerHTML = '已打开系统浏览器完成授权：<br><span class="mono" style="word-break:break-all">' + esc(r.authUrl) + '</span>' +
      '<div style="margin-top:8px"><span class="spin"></span> 等待授权结果…</div>';
    var t0 = Date.now();
    var deadline = (r && r.expiresAt) ? r.expiresAt : (t0 + 900000);
    var timer = setInterval(function(){
      if (!document.body.contains(m)) { clearInterval(timer); return; }
      api('/api/oauth/poll?loginId=' + encodeURIComponent(r.loginId)).then(function(p){
        if (p.status === 'pending' && Date.now() < deadline) return;
        clearInterval(timer);
        if (p.status === 'success') {
          st.innerHTML = '<span class="okc" style="font-weight:600">✓ 登录成功：' + esc(p.account.nickname) + '</span> · 已加入号池';
          toast('新账号已入池：' + p.account.nickname);
          refresh(); setTimeout(renderTab, 400);
          m.querySelector('.bf').innerHTML = '<button class="btn pri" data-done>完成</button>';
          m.querySelector('[data-done]').addEventListener('click', closeModal);
          return;
        } else if (p.status === 'error') {
          st.innerHTML = '<span class="errc">✗ ' + esc(p.error || '登录失败') + '</span>';
        } else if (p.status === 'expired') {
          st.innerHTML = '<span class="errc">✗ 授权超时，请重试</span>';
        } else {
          st.innerHTML = '<span class="errc">✗ 授权等待超时（15 分钟），请关闭后重试</span>'; // pending 撞上时限：明确报错而非永久转圈
        }
      }).catch(function(e){ clearInterval(timer); st.innerHTML = '<span class="errc">✗ 轮询失败：' + esc(e.message || '未知错误') + '</span>'; });
    }, 1500);
  }).catch(function(e){
    st.innerHTML = '<span class="errc">✗ ' + esc(e.message) + '</span>';
  });
}

/* ---------------- 切换流程（异步任务 + 轮询，导航/重启不中断请求） ---------------- */
var SW_TASK_KEY = 'wd-switch-task';
function wdCurrentConvId() {
  try {
    var c = window.wb && window.wb.conversations;
    if (c && c.currentId) return String(c.currentId);
    var root = document.querySelector('.cr-document[data-root-id]');
    if (root && root.getAttribute('data-root-id')) return String(root.getAttribute('data-root-id'));
    var sel = document.querySelector('[data-conversation-id].active,[data-conversation-id][aria-selected="true"],[data-conversation-id][class*="active"]');
    if (sel) return String(sel.getAttribute('data-conversation-id') || sel.getAttribute('data-id') || '');
  } catch (_) {}
  return '';
}
function swTaskSet(taskId){ try { localStorage.setItem(SW_TASK_KEY, JSON.stringify({ taskId:taskId, at:Date.now() })); } catch(_){} }
function swTaskClear(){ try { localStorage.removeItem(SW_TASK_KEY); } catch(_){} }
function swTaskGet(){ try { return JSON.parse(localStorage.getItem(SW_TASK_KEY) || 'null'); } catch(_){ return null; } }
function pollSwitch(taskId, onProgress) {
  var t0 = Date.now(), fails = 0;
  return new Promise(function(resolve, reject){
    (function tick(){
      api('/api/switch/poll', {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({taskId:taskId})})
        .then(function(p){
          fails = 0;
          if (p.status === 'running') {
            if (onProgress && p.progress) { try { onProgress(p.progress); } catch(_){} }
            if (Date.now() - t0 > 1200000) return reject(new Error('切换超时（超过 10 分钟）'));
            return setTimeout(tick, 700);
          }
          if (p.status === 'error') { var e = new Error(p.error || '切换失败'); e.phase = p.phase; return reject(e); }
          resolve(p.result || p);
        })
        .catch(function(e){
          // daemon 明确返回的业务错误（如任务已过期）不是网络瞬断，立即结束轮询，避免空转 25 次后误报「无法连接本地服务」
          if (e && e.body) return reject(e);
          // 页面导航 / 客户端重启 / daemon 自愈期间 fetch 可能瞬断，继续轮询
          fails++;
          if (fails >= 25 || Date.now() - t0 > 1200000) return reject(new Error('无法连接本地服务：' + e.message));
          setTimeout(tick, 1200);
        });
    })();
  });
}
function resumeSwitchTask() {
  var t = swTaskGet();
  if (!t || !t.taskId || Date.now() - t.at > 1200000) { swTaskClear(); return; }
  pollSwitch(t.taskId).then(function(r){
    swTaskClear();
    if (!r || !r.ok) return;
    var keep = r.keep || {};
    var memT = r.mem && r.mem.migrated ? ' · 记忆已同步' : '';
    toast('已切换到「' + (r.nickname || r.uid) + '」· 会话保留 复制 ' + (keep.copied||0) + ' · 跳过 ' + (keep.skipped||0) + ' · 失败 ' + (keep.failed||0) + memT + (r.note ? '（' + r.note + '）' : ''), true);
    refresh();
  }).catch(function(e){ swTaskClear(); toast('切换结果待确认：' + e.message, false); });
}
/* ---------------- 切换弹窗最小化：缩成左下角悬浮胶囊，任务继续后台轮询 ---------------- */
var swMini = null;
function swMiniFmt(label, elapsedSec) {
  var prog = swMini && swMini.prog;
  var seg = prog && prog.total ? ' · 同步 ' + ((prog.copied||0)+(prog.skipped||0)+(prog.failed||0)) + '/' + prog.total : '';
  var s = elapsedSec;
  return label + seg + ' · ' + (s >= 60 ? Math.floor(s / 60) + 'm' + (s % 60 < 10 ? '0' : '') + (s % 60) + 's' : s + 's');
}
function swMiniProgress(p) {
  if (!swMini) return;
  swMini.prog = p;
  var tEl = swMini.chip.querySelector('.t');
  if (tEl) tEl.textContent = swMiniFmt(swMini.label, Math.round((Date.now() - swMini.t0) / 1000));
}
function swMiniStart(m, label) {
  if (swMini || (m.style.display === 'none' && m.dataset.swHidden !== '1')) return;
  m.style.display = 'none';
  var t0 = Date.now();
  var chip = document.createElement('div'); chip.className = 'wd-swmini';
  chip.innerHTML = '<span class="spin"></span><span class="t">' + esc(label) + ' · 0s</span>';
  chip.setAttribute('data-tip', '点击恢复进度窗口');
  var tEl = chip.querySelector('.t');
  var timer = setInterval(function(){
    if (!document.body.contains(chip)) { clearInterval(timer); return; }
    tEl.textContent = swMiniFmt(label, Math.round((Date.now() - t0) / 1000));
  }, 1000);
  chip.addEventListener('click', function(){
    clearInterval(timer);
    chip.remove();
    if (m.dataset.swHidden !== '1') m.style.display = '';
    if (swMini && swMini.chip === chip) swMini = null;
  });
  root.appendChild(chip);
  swMini = { chip: chip, modal: m, timer: timer, t0: t0, label: label, prog: null };
  toast('切换已在后台运行，可继续使用面板', true);
}
function swMiniClear() {
  if (!swMini) return null;
  var mini = swMini;
  clearInterval(mini.timer);
  try { mini.chip.remove(); } catch (_) {}
  swMini = null;
  return mini;
}
// 弹窗内步骤进度条（会话同步阶段）：步骤列表下方细进度条 + 数字（弹窗可见时由 pollSwitch 回调驱动）
function swModalProgress(m, p) {
  var box = m.querySelector('#wd-sw');
  if (!box) return;
  var el = m.querySelector('#wd-sw-prog');
  if (!p || !p.total) { if (el) el.remove(); return; }
  if (!el) {
    el = document.createElement('div'); el.id = 'wd-sw-prog';
    el.style.cssText = 'margin:10px 2px 2px';
    el.innerHTML = '<div style="height:5px;border-radius:4px;background:var(--wsoft);overflow:hidden"><div id="wd-sw-prog-bar" style="height:100%;width:0;background:var(--wda);border-radius:4px;transition:width .25s"></div></div>' +
      '<div id="wd-sw-prog-t" class="hint" style="margin-top:5px">正在同步会话…</div>';
    box.appendChild(el);
  }
  var done = (p.copied||0)+(p.skipped||0)+(p.failed||0);
  var pct = Math.min(100, Math.round(done / p.total * 100));
  var bar = el.querySelector('#wd-sw-prog-bar'); if (bar) bar.style.width = pct + '%';
  var t = el.querySelector('#wd-sw-prog-t'); if (t) t.textContent = '同步会话 ' + done + '/' + p.total + '（复制 ' + (p.copied||0) + ' · 跳过 ' + (p.skipped||0) + (p.failed ? ' · 失败 ' + p.failed : '') + '）';
}
var SW_SKIP_CONFIRM_KEY = 'wd-skip-switch-confirm';
function swSkipConfirm(){ try { return localStorage.getItem(SW_SKIP_CONFIRM_KEY) === '1'; } catch(_){ return false; } }
function swSkipConfirmSet(v){ try { localStorage.setItem(SW_SKIP_CONFIRM_KEY, v ? '1' : '0'); } catch(_){} }
function switchFlow(id, btn, opts) {
  opts = opts || {};
  var a = state.accounts.filter(function(x){ return x.id === id; })[0];
  if (swSkipConfirm()) {
    // 勾选「下次不再提示」后直接切换，不再弹确认框；隐藏占位承载既有进度胶囊与结果收尾
    var hidden = document.createElement('div');
    hidden.dataset.swHidden = '1';
    hidden.style.display = 'none';
    hidden.innerHTML = '<div class="bb"></div><div class="bf"></div><div class="steps" id="wd-sw"></div>';
    root.appendChild(hidden);
    toast('正在切换到「' + (a ? a.nickname : id) + '」…', true);
    runSwitch(id, opts, hidden);
    return;
  }
  var reloginHint = opts.relogin
    ? '<div class="hint" style="margin-bottom:9px;color:var(--wo-t)">该账号令牌已失效：切换后客户端将进入登录页，请<b>手动完成登录</b>；登录成功后会自动备份入池（无需其他操作）。</div>'
    : '';
  var m = openModal((opts.relogin ? '重新登录 · ' : '切换到「') + esc(a ? a.nickname : id) + (opts.relogin ? '' : '」'),
    reloginHint +
    '<div class="hint" style="margin-bottom:12px">将执行：备份当前 → 写入目标凭据 → 血缘会话保留（语义增量合并、当前会话优先、冲突建分支）+ 记忆迁移 → 页面导航生效（必要时自动重启客户端）；不阻塞使用，中途退出也会在后台补同步。</div>' +
    '<div class="steps" id="wd-sw"></div>',
    '<label style="display:flex;align-items:center;gap:6px;font-size:12px;color:var(--wt2);margin-right:auto"><input type="checkbox" id="wd-sw-skip"> 下次不再提示</label>' +
    '<button class="btn" data-x>取消</button><button class="btn pri" id="wd-sw-go">开始切换</button>');
  m.querySelector('[data-x]').addEventListener('click', closeModal);
  m.querySelector('#wd-sw-skip').addEventListener('change', function(){ swSkipConfirmSet(this.checked); });
  m.querySelector('#wd-sw-go').addEventListener('click', function(){ runSwitch(id, opts, m); });
}
function runSwitch(id, opts, m) {
  opts = opts || {};
  var a = state.accounts.filter(function(x){ return x.id === id; })[0];
  {
    var go = m.querySelector('#wd-sw-go'); if (go) go.disabled = true;
    var swLabel = '切换' + (opts.relogin ? '' : '到「' + (a ? a.nickname : id) + '」');
    // 运行期：锁遮罩、X 与「取消」都转为最小化（daemon 侧任务无法取消，不能让用户误以为已中止）
    m._locked = true;
    var xbtn = m.querySelector('[data-close]');
    if (xbtn) {
      var nx = xbtn.cloneNode(true);
      nx.setAttribute('data-tip', '最小化到后台');
      xbtn.replaceWith(nx);
      nx.addEventListener('click', function(){ swMiniStart(m, swLabel); });
    }
    var bf = m.querySelector('.bf');
    var cx = bf.querySelector('[data-x]');
    if (cx) cx.remove();
    var miniBtn = document.createElement('button');
    miniBtn.className = 'btn ghost'; miniBtn.textContent = '最小化';
    miniBtn.addEventListener('click', function(){ swMiniStart(m, swLabel); });
    bf.insertBefore(miniBtn, go);
    m.querySelector('#wd-sw').innerHTML =
      step(1,'备份当前账号') + step(2,'写入目标凭据') + step(3,'同步会话与记忆') + step(4,'刷新生效并读取新账号');
    var steps = m.querySelectorAll('.step');
    function mark(i, cls, ic){ steps[i].className = 'step ' + cls; steps[i].querySelector('.sic').innerHTML = ic; }
    var okc = '<span style="color:var(--wg-t)">' + ICONS.check + '</span>';
    var spin = '<span class="spin"></span>';
    mark(0,'doing',spin);
    api('/api/switch', {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({id:id, currentConversationId: wdCurrentConvId()})})
      .then(function(r){
        if (!r.taskId) return r; // 兼容旧版 daemon：直接返回结果
        swTaskSet(r.taskId);
        mark(0,'done',okc); mark(1,'doing',spin);
        return pollSwitch(r.taskId, function(p){
          if (m.style.display !== 'none') swModalProgress(m, p); // 弹窗可见：步骤下进度条
          swMiniProgress(p); // 最小化胶囊：文字进度
        });
      })
      .then(function(r){
        var mini = swMiniClear();
        if (mini && mini.modal === m && m.style.display === 'none') {
          // 最小化期间完成：不弹窗，胶囊处 toast 收尾
          m.remove();
          toast('已切换到「' + (r.nickname || id) + '」' + (r.mem && r.mem.migrated ? '，记忆已同步' : '') + (r.note ? '（' + r.note + '）' : ''), true);
          refresh();
          return;
        }
        swTaskClear();
        var keep = r.keep || {};
        var keepLine = '会话保留：复制 ' + (keep.copied||0) + ' · 跳过 ' + (keep.skipped||0) + ' · 失败 ' + (keep.failed||0) +
          (keep.reason ? '（' + esc(keep.reason) + '）' : '');
        var memLine = r.mem ? ' · 记忆' + (r.mem.migrated ? '已同步' : '无变化') : '';
        mark(0,'done',okc); mark(1,'done',okc); mark(2,'done',okc);
        mark(3,'done',okc);
        var box = m.querySelector('.bb');
        box.innerHTML = '<div style="display:flex;flex-direction:column;align-items:center;gap:9px;padding:12px 0 6px">' +
          '<span style="width:42px;height:42px;border-radius:50%;background:var(--wg-weak);color:var(--wg-t);display:flex;align-items:center;justify-content:center">' + ICONS.check + '</span>' +
          '<b style="font-size:14.5px">已切换到「' + esc(r.nickname || id) + '」</b>' +
          '<div class="hint">' + esc(keepLine) + memLine +
          (r.changed === false ? ' · 该账号已是当前账号' : (r.reload ? ' · 页面已刷新生效' : ' · ' + esc(r.note || ''))) + '</div></div>';
        m.querySelector('.bf').innerHTML = '<button class="btn pri" data-x2>完成</button>';
        m.querySelector('[data-x2]').addEventListener('click', function(){ closeModal(); refresh(); });
        toast(opts.relogin
          ? '已切换到 ' + (r.nickname || id) + ' · 请在登录页完成登录，成功后自动入池'
          : '已切换到 ' + (r.nickname || id) + '，保留 ' + (keep.copied||0) + ' 个会话' + (r.mem && r.mem.migrated ? '，记忆已同步' : ''));
      })
      .catch(function(e){
        var mini = swMiniClear();
        if (mini && mini.modal === m && m.style.display === 'none') {
          m.remove();
          toast('切换失败：' + e.message, false);
          refresh();
          return;
        }
        var box = m.querySelector('.bb'); var first = box.querySelector('.hint');
        var err = document.createElement('div'); err.className = 'hint'; err.style.color = e.busy ? 'var(--wo-t)' : 'var(--wr-t)';
        var all = m.querySelectorAll('.step');
        if (e.busy) {
          // 上一轮切换仍在进行（身份校验/重启客户端可能耗时 1 分钟），不是失败
          if (all[1]) { all[1].className = 'step doing'; all[1].querySelector('.sic').innerHTML = spin; }
          err.textContent = '已有切换正在进行（' + e.message + '），请等待其完成后再试';
        } else {
          // 按 daemon 任务 phase 标记真实中断点：started→步骤1、written→步骤3、keep/mem 完成→步骤4
          var phase = e.phase || (e.body ? 'started' : '');
          var doneCount = phase === 'written' ? 2 : (phase === 'keep-done' || phase === 'mem-done') ? 3 : 0;
          for (var i = 0; i < all.length; i++) {
            if (i < doneCount) { all[i].className = 'step done'; all[i].querySelector('.sic').innerHTML = okc; }
            else if (i === doneCount) { all[i].className = 'step'; all[i].querySelector('.sic').innerHTML = ICONS.x; all[i].querySelector('.sic').style.color = 'var(--wr-t)'; }
          }
          err.textContent = '切换失败：' + e.message;
        }
        box.insertBefore(err, first);
        m.querySelector('.bf').innerHTML = '<button class="btn pri" data-x3>关闭</button>';
        m.querySelector('[data-x3]').addEventListener('click', closeModal);
      });
    function step(n, t){ return '<div class="step"><span class="sic">' + n + '</span><div><div class="st">' + esc(t) + '</div></div></div>'; }
  }
}
/* ---------------- 重新登录当前账号（令牌失效 → 重启客户端进登录页） ---------------- */
function goLoginFlow(id) {
  var a = state.accounts.filter(function(x){ return x.id === id; })[0];
  var m = openModal('重新登录「' + esc(a ? a.nickname : '') + '」',
    '<div class="hint" style="margin-bottom:10px">当前账号令牌已失效。将<b>重启 WorkBuddy</b>——启动时读取到失效凭据会直接进入登录页；你在官方登录页完成登录后，daemon 会监听到新凭据并<b>自动备份入池</b>（约 20 秒，面板自动恢复）。</div>' +
    '<div id="wd-gl-st" class="hint"></div>',
    '<button class="btn" data-x>取消</button><button class="btn pri" id="wd-gl-go" style="background:var(--wo)">重启并登录</button>');
  m.querySelector('[data-x]').addEventListener('click', closeModal);
  m.querySelector('#wd-gl-go').addEventListener('click', function(){
    var go = m.querySelector('#wd-gl-go'); go.disabled = true;
    m.querySelector('#wd-gl-st').innerHTML = '<span class="spin"></span> 正在重启客户端…（约 20 秒）';
    api('/api/client/restart', { method:'POST' })
      .then(function(r){
        m.querySelector('#wd-gl-st').innerHTML = '<span class="okc" style="font-weight:600">✓ 客户端已重启</span><div class="hint" style="margin-top:4px">' + esc(r.note || '请在登录页完成登录') + '</div>';
        m.querySelector('.bf').innerHTML = '<button class="btn pri" data-done>完成</button>';
        m.querySelector('[data-done]').addEventListener('click', function(){ closeModal(); refresh(); });
      })
      .catch(function(e){
        go.disabled = false;
        m.querySelector('#wd-gl-st').innerHTML = '<span class="errc">✗ 重启失败：' + esc(e.message) + '</span>';
      });
  });
}

