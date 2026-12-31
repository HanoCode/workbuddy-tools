/* panel/src/09-settings-keep-growth.js · 注入面板片段（由 panel/panel.js 按序拼入同一 IIFE） */
function renderSettings() {
  if (state.tab !== 'settings') return;
  if (!state.settings) {
    bodyEl.innerHTML = '<div class="empty"><span class="spin"></span> <div style="margin-top:8px">读取配置…</div></div>';
    Promise.all([
      api('/api/config'), api('/api/status').catch(function(){ return null; }),
      api('/api/release/status').catch(function(){ return null; })
    ])
      .then(function(rs){
        if (rs[2]) { state.update = rs[2]; updateBadge(); }
        state.settings = { config: rs[0].config || {}, status: rs[1] };
        renderSettings();
      })
      .catch(function(){ state.settings = { config: {}, status: null }; renderSettings(); });
    return;
  }
  var d = state.settings;
  var cfg = d.config || {};
  var st = d.status || {};
  // -- 通用（仅非自动化偏好；自动化开关已归到「自动化」Tab） --
  var general = '<div class="group set">' +
        '<div class="setrow"><span class="k">手动同步上限 <span class="s2 d">「会话」页手动同步条数；切换时全量复制源账号会话</span></span><span class="ctl"><select id="wd-s-keep">' +
      [10,30,50,100].map(function(v){ return '<option value="' + v + '"' + (Number(cfg.keepLimit) === v ? ' selected' : '') + '>' + v + ' 条</option>'; }).join('') + '</select></span></div>' +
    '<div class="setrow"><span class="k">操作确认提示 <span class="d">切换/停用账号的确认弹窗；已勾选「不再提示」时可在此恢复</span></span><span class="ctl"><button class="btn ghost" id="wd-s-reset-hints">' + (swSkipConfirm() ? '恢复切换确认' : '已开启') + '</button></span></div>' +
    '</div>';
  // -- 客户端 --
  var client = '<div class="group set">' +
    '<div class="setrow"><span class="k">CDP 面板通道 <span class="d">' + (st.cdp && st.cdp.connected ? '已连接 · ' + esc(String(st.cdp.port)) : '未连接（用启动脚本拉起）') + '</span></span><span class="ctl"><button class="btn ghost" id="wd-s-inject">重新注入</button></span></div>' +
    '<div class="setrow"><span class="k">重启客户端 <span class="d">写入凭据/失效重登录时使用</span></span><span class="ctl"><button class="btn ghost" id="wd-s-restart">重启</button></span></div>' +
    '</div>';
  // -- 关于 --
  var ru = state.update || {};
  var updBusy = ru.phase === 'checking' || ru.phase === 'downloading' || ru.phase === 'applying';
  var updTag = ru.available ? '<span class="tag t-warn">发现 v' + esc(ru.latest || '?') + '</span>'
    : (ru.checkError ? '<span class="tag t-err">检查失败</span>'
    : (ru.checkedAt ? '<span class="tag t-ok">已是最新</span>' : ''));
  var updLabel = ru.available ? '立即更新'
    : (ru.phase === 'downloading' ? '下载中…' : (ru.phase === 'applying' ? '更新中…' : (ru.phase === 'checking' ? '检查中…' : '检查更新')));
  var updHint = ru.available
    ? '发现新版本 v' + esc(ru.latest || '?') + (ru.publishedAt ? '（' + esc(fmtDate(ru.publishedAt)) + ' 发布）' : '') + '，点击「立即更新」自动下载、校验并替换程序。'
    : (ru.checkError ? '上次检查失败：' + esc(String(ru.checkError).slice(0, 80))
      : (ru.checkedAt ? '最近检查于 ' + esc(fmtDate(ru.checkedAt)) + ' · 当前已是最新版本' : '尚未检测更新，点击「检查更新」获取最新版本'));
  var about = '<div class="group"><div style="padding:10px 12px;font-size:12px;color:var(--wt2);display:flex;flex-direction:column;gap:5px">' +
    '<div style="display:flex;justify-content:space-between"><span>程序</span><b>WorkBuddy Tools</b></div>' +
    '<div style="display:flex;justify-content:space-between;align-items:center"><span>版本</span>' +
      '<span style="display:flex;align-items:center;gap:6px"><b class="num">' + esc(st.version || ru.current || VERSION) + '</b>' + updTag +
      '<button class="btn ghost sm" id="wd-about-update"' + (updBusy ? ' disabled' : '') + '>' + updLabel + '</button></span></div>' +
    '<div class="hint">' + updHint + '</div>' +
    '<div style="display:flex;justify-content:space-between"><span>许可</span><b>AGPL-3.0 · 与官方无隶属</b></div>' +
    '<div class="hint">账号与配置全部在本机；不提供批量注册，多账号请使用自己合法持有的账号。</div></div></div>';
  // -- 授权（仅构建启用激活门时显示；fail-open 构建无此区块） --
  var lic = state.license;
  var licSec = '';
  if (lic && lic.configured) {
    licSec = '<div class="group set">' +
      '<div class="setrow"><span class="k">激活状态 <span class="d">一次激活永久有效 · ' + (lic.active ? (lic.deviceBound ? '设备绑定码' : '批次码' + (lic.batch ? ' · ' + esc(lic.batch) : '')) : '自动化能力受限，账号页可激活') + '</span></span><span class="ctl"><span class="tag ' + (lic.active ? 't-ok' : 't-g') + '">' + (lic.active ? '已激活' : '未激活') + '</span>' + (lic.active ? '<button class="btn ghost sm" id="wd-lic-clear" style="margin-left:6px">清除激活</button>' : '') + '</span></div>' +
    '</div>';
  }
  bodyEl.innerHTML =
    '<div class="sh" style="margin:2px 2px 8px">通用 <span class="sub">自动化开关见「自动化」Tab</span></div>' + general +
    (licSec ? '<div class="sh" style="margin:13px 2px 8px">授权</div>' + licSec : '') +
    '<div class="sh" style="margin:13px 2px 8px">客户端</div>' + client +
    '<div class="sh" style="margin:13px 2px 8px">邀请好友</div>' +
    '<div class="group"><div style="padding:11px 12px">' +
      '<div style="display:flex;gap:10px;align-items:flex-start">' +
        '<span style="width:34px;height:34px;border-radius:10px;background:var(--wo-weak);color:var(--wo-t);display:flex;align-items:center;justify-content:center;flex:none">' + ICONS.gift + '</span>' +
        '<div style="flex:1;min-width:0">' +
          '<b style="font-size:12.5px">邀请好友，双方都得积分</b>' +
          '<div class="hint" style="margin-top:2px">好友通过邀请链接下载并登录 WorkBuddy，可得最高 <b style="color:var(--wo-t)">2000 积分</b> 新人奖励；你的邀请进度与规则以官方邀请页为准。</div>' +
        '</div>' +
      '</div>' +
      '<div style="display:flex;gap:6px;margin-top:9px">' +
        '<button class="btn pri sm" id="wd-inv-copy">复制邀请链接</button>' +
        '<button class="btn sm" id="wd-inv-open">打开邀请页</button>' +
      '</div>' +
    '</div></div>' +
    '<div class="sh" style="margin:13px 2px 8px">关于</div>' + about;

  var q = function(sel){ return bodyEl.querySelector(sel); };
  var aboutUpd = q('#wd-about-update');
  if (aboutUpd) aboutUpd.addEventListener('click', function(){
    var u = state.update || {};
    if (updateRunning() || u.available || u.phase === 'downloading' || u.phase === 'applying') return openUpdateModal();
    if (u.phase === 'checking') return;
    var btn = this;
    btn.disabled = true; btn.textContent = '检查中…';
    api('/api/release/check', { method:'POST', headers:{'Content-Type':'application/json'}, body:'{}' })
      .then(function(r){ return loadUpdateState().then(function(){ return r; }); })
      .then(function(r){
        if (state.tab !== 'settings') return;
        renderSettings();
        if (r && r.available) { toast('发现新版本 v' + r.latest, true); openUpdateModal(); }
        else toast('已是最新版本 v' + ((r && r.current) || u.current || '?'), true);
      })
      .catch(function(e){
        btn.disabled = false; btn.textContent = '检查更新';
        toast('检查更新失败：' + ((e && e.message) || '网络错误'), false);
      });
  });
  q('#wd-s-reset-hints').addEventListener('click', function(){
    try {
      localStorage.removeItem(SW_SKIP_CONFIRM_KEY);
      localStorage.removeItem('wd-skip-disable-confirm');
    } catch(_){}
    toast('已恢复切换与停用确认提示', true);
    renderSettings();
  });
  q('#wd-s-keep').addEventListener('change', function(){
    api('/api/config', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ keepLimit: Number(this.value) }) })
      .then(function(r){ state.settings.config = r.config; toast('会话保留条数已更新', true); })
      .catch(function(e){ toast('失败：' + e.message, false); });
  });
  q('#wd-s-inject').addEventListener('click', function(){
    this.disabled = true; this.textContent = '注入中…';
    api('/api/inject', { method:'POST' })
      .then(function(r){ toast(r.ok ? '面板已重新注入' : '注入失败', r.ok); if (state.settings) { state.settings.status = null; } renderSettings(); })
      .catch(function(e){ toast('注入失败：' + e.message, false); });
  });
  q('#wd-s-restart').addEventListener('click', function(){
    this.disabled = true; this.textContent = '重启中…';
    api('/api/client/restart', { method:'POST' })
      .then(function(r){ toast(r.note || '客户端已重启', true); })
      .catch(function(e){ toast('重启失败：' + e.message, false); });
  });
  var licClearBtn = q('#wd-lic-clear');
  if (licClearBtn) licClearBtn.addEventListener('click', function(){
    if (!confirm('清除本机激活状态？自动化能力将回落免费层（随时可重新激活）。')) return;
    api('/api/license/clear', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ confirm:true }) })
      .then(function(r){ state.license = r; toast('已清除激活状态', true); renderSettings(); })
      .catch(function(e){ toast(e.message, false); });
  });
}

/* ---------------- 会话 Tab：各账号会话数 + 保留历史 + 手动同步 ----------------：各账号会话数 + 保留历史 + 手动同步 ---------------- */
function loadKeep() {
  var ep = state.epoch;
  return api('/api/keep').then(function(d){ if (ep !== state.epoch) return; state.keep = d; })
    .catch(function(e){ if (ep !== state.epoch) return; state.keep = { error: e.message }; });
}
function renderKeep() {
  if (state.tab !== 'keep') return;
  if (state.keep && state.keep.error) { renderLoadError(state.keep.error, function(){ state.keep = null; loadKeep().then(renderKeep); }); return; }
  if (!state.keep) {
    bodyEl.innerHTML = '<div class="empty"><span class="spin"></span> <div style="margin-top:8px">加载会话数据…</div></div>';
    loadKeep().then(renderKeep); return;
  }
  var d = state.keep;
  var counts = d.counts || [];
  var hist = d.history || [];
  var rows = counts.map(function(c){
    var isCur = c.uid === d.current;
    var sync = (!isCur && c.sessions > 0) ? '<button class="btn ghost" data-ksync="' + esc(c.uid) + '">同步到当前</button>' : '';
    return '<div class="acc' + (isCur ? ' cur' : '') + '"><span class="am"><b>' + esc(c.nickname || String(c.uid).slice(0, 8)) + '</b>' +
      '<span class="s num">最近活跃 ' + esc(fmtTime(c.lastActive).slice(5, 10) || '—') + '</span></span>' +
      '<span class="num" style="font-size:12.5px;font-weight:600">' + esc(String(c.sessions)) + '</span>' + sync + '</div>';
  }).join('');
  var hrows = hist.slice(0, 6).map(function(h){
    return '<div class="runway"><div class="r" style="font-size:11.5px"><span class="t">' + (h.trigger === 'switch' ? '切换' : '手动') + '</span>' +
      esc(h.fromNickname || String(h.from).slice(0, 8)) + ' → ' + esc(h.toNickname || String(h.to).slice(0, 8)) +
      '　复制 <b class="num">' + esc(String(h.copied)) + '</b>' + (h.failed ? ' <span class="errc">失败 ' + esc(String(h.failed)) + '</span>' : '') +
      '<span class="num" style="margin-left:auto;color:var(--wt3)">' + esc(fmtTime(h.at)) + '</span></div></div>';
  }).join('');
  bodyEl.innerHTML =
    '<div class="sec-h"><span class="sec-t">血缘映射 <b class="num">' + esc(String(d.lineage || 0)) + '</b></span><i class="sep"></i>' +
    '<span class="sec-t">手动同步上限 <b class="num">' + esc(String(d.keepLimit || 50)) + '</b> 条</span>' +
    '<span class="sec-a"><button class="btn ghost" id="wd-keep-fork">分支会话</button>' +
    '<button class="btn ghost" id="wd-keep-clean">清理测试副本</button></span></div>' +
    '<div class="sh" style="margin:0 2px 8px">各账号会话 <span class="sub">官方 SQLite 直读</span></div>' +
    '<div class="group">' + (rows || '<div class="empty" style="padding:14px">无会话数据</div>') + '</div>' +
    (hist.length ? '<div class="sh" style="margin:13px 2px 8px">最近保留记录</div>' + hrows : '<div class="hint" style="margin-top:12px">切换账号时将全量复制源账号会话到目标账号（已复制过的按血缘跳过）；手动同步单次上限 ' + esc(String(d.keepLimit || 50)) + ' 条。</div>');
  var kf = bodyEl.querySelector('#wd-keep-fork');
  if (kf) kf.addEventListener('click', function(){ sessionForkFlow(); });
  var kc = bodyEl.querySelector('#wd-keep-clean');
  if (kc) kc.addEventListener('click', function(){
    kc.disabled = true; kc.textContent = '统计中…';
    api('/api/keep/cleanup?dry=1').then(function(r){
      kc.disabled = false; kc.textContent = '清理测试副本';
      if (!r.total) { toast('没有可清理的副本', true); return; }
      if (confirm('将删除 ' + r.total + ' 个测试副本（含消息与索引），原始会话不受影响。确定？')) {
        kc.disabled = true; kc.textContent = '清理中…';
        api('/api/keep/cleanup', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ confirm:true }) })
          .then(function(rr){ toast('已清理 ' + rr.removedRows + ' 个副本 / ' + rr.removedFiles + ' 个文件', true); state.keep = null; renderKeep(); })
          .catch(function(e){ kc.disabled = false; kc.textContent = '清理测试副本'; toast('失败：' + e.message, false); });
      }
    }).catch(function(e){ kc.disabled = false; toast('失败：' + e.message, false); });
  });
  bodyEl.querySelectorAll('[data-ksync]').forEach(function(b){
    b.addEventListener('click', function(){
      b.disabled = true; b.textContent = '同步中…';
      api('/api/keep/run', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ fromUid:b.dataset.ksync }) })
        .then(function(r){ toast('已同步：复制 ' + r.copied + ' · 跳过 ' + r.skipped + ' · 失败 ' + r.failed, r.failed === 0); state.keep = null; renderKeep(); })
        .catch(function(e){ b.disabled = false; b.textContent = '同步到当前'; toast('同步失败：' + e.message, false); });
    });
  });
}

/* ---------------- 自动化 Tab：调度器 / 定时签到 / 自动执行策略 ---------------- */
function loadAuto() {
  var ep = state.epoch;
  return Promise.all([
    api('/api/scheduler'),
    api('/api/scheduled-checkin').catch(function(){ return null; }),
    api('/api/config').catch(function(){ return {}; })
  ]).then(function(rs){
    if (ep !== state.epoch) return;
    state.auto = rs[0];
    state.autoSc = rs[1];
    state.autoCfg = (rs[2] && rs[2].config) || {};
  }).catch(function(e){ if (ep !== state.epoch) return; state.auto = { error: e.message }; });
}
function autoReload(){
  state.auto = null; state.autoSc = null; state.autoCfg = null;
  return loadAuto().then(renderAuto);
}
// 自动执行策略（原「设置 → 通用」）：与调度器同页，避免自动化开关散落
function autoPolicyHtml(cfg){
  return '<div class="group set">' +
    '<div class="setrow"><span class="k">巡签节奏 <span class="d">自动签到与健康巡检的拍间隔</span></span><span class="ctl"><select id="wd-a-tick">' +
      [3,5,10,15,30,60].map(function(v){ return '<option value="' + v + '"' + (Number(cfg.tickMinutes) === v ? ' selected' : '') + '>每 ' + v + ' 分钟</option>'; }).join('') + '</select></span></div>' +
    '<div class="setrow"><span class="k">签到门控 <span class="d">当日到点后才开签（本地时区）</span></span><span class="ctl"><input id="wd-a-gate" placeholder="HH:MM" value="' + esc(String(cfg.checkinAfter || '')) + '" style="width:76px"></span></div>' +
    '<div class="setrow"><span class="k">奖励巡收 <span class="d">每拍自动接取任务/领取奖励/兑换档位/旅行领取/抽奖</span></span><span class="ctl"><button class="btn ghost" id="wd-a-rsw">' + (cfg.autoRewardsSweep ? '已开启' : '已关闭') + '</button></span></div>' +
    '<div class="setrow"><span class="k">令牌主动保活 <span class="d">到期前静默刷新令牌，减少「令牌失效→重新登录」</span></span><span class="ctl"><button class="btn ghost" id="wd-a-tk">' + (cfg.autoTokenRefresh !== false ? '已开启' : '已关闭') + '</button></span></div>' +
    '<div class="setrow"><span class="k">活跃保活 <span class="d">云端会话激活刷当日活跃（每账号每日消耗一次模型调用）</span></span><span class="ctl"><button class="btn ghost" id="wd-a-ka">' + (cfg.autoKeepalive === true ? '已开启' : '已关闭') + '</button></span></div>' +
    '<div class="setrow"><span class="k">工作目录修复 <span class="d">重建被删的会话工作目录（只建目录，不改会话内容）</span></span><span class="ctl"><button class="btn ghost" id="wd-a-cwd">' + (cfg.repairDirs === true ? '已开启' : '已关闭') + '</button></span></div>' +
    '<div class="setrow"><span class="k">自动切号 <span class="d">当前账号失效/积分耗尽时自动切到最优健康账号（sticky 账号不替换）</span></span><span class="ctl"><button class="btn ghost" id="wd-a-asw">' + (cfg.autoSwitch ? '已开启' : '已关闭') + '</button></span></div>' +
    '<div class="setrow"><span class="k">切号冷却 <span class="d">两次自动切号的最小间隔</span></span><span class="ctl"><select id="wd-a-aswcd">' +
      [60,300,900,1800].map(function(v){ return '<option value="' + v + '"' + (Number(cfg.autoSwitchCooldownSec) === v ? ' selected' : '') + '>' + (v / 60) + ' 分钟</option>'; }).join('') + '</select></span></div>' +
    '</div>';
}
function bindAutoPolicy(cfg){
  var q = function(s){ return bodyEl.querySelector(s); };
  var set = function(patch, msg){
    return api('/api/config', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(patch) })
      .then(function(r){ state.autoCfg = r.config; toast(msg, true); autoReload(); })
      .catch(function(e){ toast('失败：' + e.message, false); });
  };
  var btn = function(id, key, label, cur, lockName, confirmMsg){
    var b = q(id); if (!b) return;
    b.addEventListener('click', function(){
      var next = !cur, p = {}; p[key] = next;
      if (next && lockName && licLocked()) { licNudge(lockName); return; }
      if (next && confirmMsg && !confirm(confirmMsg)) return;
      b.disabled = true;
      set(p, label + (next ? '已开启' : '已关闭'));
    });
  };
  var sel = function(id, key, msg, numeric){
    var e = q(id); if (!e) return;
    e.addEventListener('change', function(){
      var p = {}, v = numeric ? Number(this.value) : this.value.trim(); p[key] = v;
      if (key === 'checkinAfter' && v && !/^\d{1,2}:\d{2}$/.test(v)) { toast('格式应为 HH:MM', false); return; }
      set(p, msg);
    });
  };
  sel('#wd-a-tick', 'tickMinutes', '巡签节奏已更新', true);
  sel('#wd-a-gate', 'checkinAfter', '签到门控已保存', false);
  btn('#wd-a-rsw', 'autoRewardsSweep', '奖励巡收', cfg.autoRewardsSweep === true, '奖励巡收');
  btn('#wd-a-tk', 'autoTokenRefresh', '令牌保活', cfg.autoTokenRefresh !== false, '令牌保活');
  btn('#wd-a-ka', 'autoKeepalive', '活跃保活', cfg.autoKeepalive === true, '活跃保活', '开启活跃保活？每个账号每天会消耗一次模型调用用于云端会话激活。');
  btn('#wd-a-cwd', 'repairDirs', '工作目录修复', cfg.repairDirs === true, '工作目录修复');
  btn('#wd-a-asw', 'autoSwitch', '自动切号', cfg.autoSwitch === true, '自动切号');
  sel('#wd-a-aswcd', 'autoSwitchCooldownSec', '切号冷却已更新', true);
}
function renderAuto() {
  if (state.tab !== 'auto') return;
  if (state.auto && state.auto.error) { renderLoadError(state.auto.error, function(){ autoReload(); }); return; }
  if (!state.auto || !state.autoCfg) {
    bodyEl.innerHTML = '<div class="empty"><span class="spin"></span> <div style="margin-top:8px">加载自动化状态…</div></div>';
    loadAuto().then(renderAuto); return;
  }
  var d = state.auto, sc = state.autoSc || {}, cfg = state.autoCfg || {};
  var autoLocked = d.pro === false; // scheduler.status 返回 pro 字段；未激活时开关引导激活，「立即执行」仅签到阶段免费
  var today = d.today || { total: 0, ok: 0, failed: 0, accounts: [] };
  var rows = (today.accounts || []).map(function(a){
    var st = a.ok ? '<span class="tag t-ok">' + (a.skipped ? '已签' : '签到 ✓' + (a.reward != null ? ' +' + esc(String(a.reward)) : '')) + '</span>'
                  : '<span class="tag t-err" data-tip="' + esc(a.reason) + '">失败</span>';
    return '<div class="acc"><span class="am"><b>' + esc(a.nickname) + '</b>' + (a.sticky ? '<span class="tag t-gray" style="margin-left:4px">sticky</span>' : '') + '</span>' + st + '</div>';
  }).join('');
  var sw = d.lastSweep || {};
  var swParts = [];
  if (sw.accepted) swParts.push('接取 ' + sw.accepted);
  if (sw.claimed) swParts.push('领取 ' + sw.claimed);
  if (sw.redeemed) swParts.push('兑换 ' + sw.redeemed);
  if (sw.travel) swParts.push('旅行 ' + sw.travel);
  if (sw.drawn) swParts.push('抽奖 ' + sw.drawn);
  var swErrs = (d.lastSweepDetail || []).filter(function(x){ return !x.ok || (x.errors && x.errors.length); });
  var swErrHtml = swErrs.map(function(x){
    return '<div class="r" style="font-size:11.5px"><span class="t">巡收异常</span><span class="errc">' +
      esc(String(x.uid || '').slice(0, 8) + '… ' + ((x.errors && x.errors[0]) || '失败')) + '</span></div>';
  }).join('');
  bodyEl.innerHTML =
    '<div class="sec-h"><span class="sec-t">自动签到 <b>' + (d.enabled ? '已开启' : '已关闭') + '</b>' + (autoLocked ? PROCHIP : '') + '</span>' +
    '<span class="sec-a"><button class="btn ghost" id="wd-auto-toggle">' + (d.enabled ? '关闭' : '开启') + '</button>' +
    '<button class="btn ghost" id="wd-auto-run">立即执行</button><button class="btn ghost" id="wd-auto-refresh">刷新</button></span></div>' +
    '<div class="sh" style="margin:2px 2px 8px">调度器 <span class="sub">常驻拍 · 官方 API 直调</span></div>' +
    '<div class="runway" style="margin-bottom:10px">' +
    '<div class="r"><span class="t">节奏</span>每 ' + esc(String(Math.round(d.tickMinutes || 15))) + ' 分钟一拍 · 启动后自动首轮 · 每账号每日幂等</div>' +
    '<div class="r"><span class="t">上轮</span>' + (d.lastRun ? esc(fmtTime(d.lastRun)) + '（' + esc(d.lastTrigger === 'manual' ? '手动' : d.lastTrigger === 'boot' ? '启动' : '定时') + '）' : '尚未执行') + '</div>' +
    '<div class="r"><span class="t">今日</span>已签 <b class="num">' + esc(String(today.ok)) + '</b> / ' + esc(String(today.total)) + (today.failed ? '　<span class="errc">失败 ' + esc(String(today.failed)) + '</span>' : '') + '</div>' +
    '<div class="r"><span class="t">巡收</span>' + (d.autoRewardsSweep ? '自动开启' : '自动关闭') + ' · ' +
      (d.lastSweepAt ? esc(fmtTime(d.lastSweepAt)) + ' ' + esc(swParts.length ? swParts.join(' · ') : '无可收奖励') : '尚未执行') +
      (swErrs.length ? '　<span class="errc">异常 ' + esc(String(swErrs.length)) + '</span>' : '') + '</div>' +
    swErrHtml + '</div>' +
    '<div class="group">' + (rows || '<div class="empty" style="padding:14px">池内暂无启用账号</div>') + '</div>' +
    '<div class="sh" style="margin:13px 2px 8px">定时签到 <span class="sub">两条路径 · 每天 09:05 · 本机默认开启</span></div>' +
    '<div class="group set">' +
      sysRow('系统定时签到', (sc.at || '09:05') + (sc.platformKind ? ' · ' + esc(sc.platformKind) : '') + ' · daemon 挂掉仍可补签 · 凭据不出本机',
        { text: sc.enabled ? '已开启' : '未开启', cls: sc.enabled ? 't-ok' : 't-warn' }, '定时签到:' + (sc.enabled ? '关闭' : '开启')) +
      sysRow('云端定时签到', '默认关闭 · GitHub Actions 每日 09:05 · 点击查看使用说明',
        { text: '可选' }, '使用说明') +
    '</div>' +
    '<div class="hint" style="margin:6px 2px 2px">本机路径由 launchd / systemd / 任务计划程序按点拉起，不依赖 daemon；云端路径需仓库 Secret、凭据会离开本机，配置步骤点「使用说明」。</div>' +
    '<div class="sh" style="margin:13px 2px 8px">自动执行策略 <span class="sub">调度器每拍执行的行为</span></div>' +
    autoPolicyHtml(cfg) +
    '<div class="hint" style="margin-top:11px">令牌保活、活跃保活、防休眠与自启的运行状态在「系统」页查看；全程纯 HTTP 直调官方 API，不做任何页面操作。</div>';
  var q = function(sel){ return bodyEl.querySelector(sel); };
  if (q('#wd-auto-toggle')) q('#wd-auto-toggle').addEventListener('click', function(){
    if (autoLocked) { licNudge('自动签到'); return; }
    api('/api/scheduler/toggle', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ enabled:!d.enabled }) })
      .then(function(r){ state.auto = r; toast(r.enabled ? '自动签到已开启' : '自动签到已关闭', true); renderAuto(); })
      .catch(function(e){ toast('切换失败：' + e.message, false); });
  });
  if (q('#wd-auto-run')) q('#wd-auto-run').addEventListener('click', function(){
    var b = q('#wd-auto-run'); b.disabled = true; b.textContent = '执行中…';
    api('/api/scheduler/run', { method:'POST' })
      .then(function(r){ autoReload(); toast('巡签一轮完成：成功 ' + (r.success || 0) + ' · 已签 ' + (r.skippedAlready || 0) + ' · 失败 ' + (r.failed || 0), (r.failed || 0) === 0); })
      .catch(function(e){ b.disabled = false; b.textContent = '立即执行'; toast('执行失败：' + e.message, false); });
  });
  if (q('#wd-auto-refresh')) q('#wd-auto-refresh').addEventListener('click', autoReload);
  bodyEl.querySelectorAll('[data-sys]').forEach(function(b){
    b.addEventListener('click', function(){ sysAction(b.dataset.sys, b, autoReload); });
  });
  bindAutoPolicy(cfg);
}

/* ---------------- 成长 Tab：签到 / 连续 / 积分 / 任务（官方 API 直查） ---------------- */
function loadGrowth(refresh) {
  var ep = state.epoch;
  return api('/api/growth' + (refresh ? '?refresh=1' : '')).then(function(d){ if (ep !== state.epoch) return; state.growth = d; })
    .catch(function(e){
      if (ep !== state.epoch) return;
      if (refresh) { toast('成长数据刷新失败：' + (e.message || ''), false); return; } // 手动刷新失败保留旧数据
      state.growth = { error: e.message };
    });
}
function renderGrowth() {
  if (state.tab !== 'growth') return;
  if (state.growth && state.growth.error) { renderLoadError(state.growth.error, function(){ state.growth = null; loadGrowth().then(renderGrowth); }); return; }
  if (!state.growth) {
    bodyEl.innerHTML = '<div class="empty"><span class="spin"></span> <div style="margin-top:8px">查询官方成长接口…</div></div>';
    loadGrowth().then(renderGrowth); return;
  }
  var d = state.growth;
  var accs = d.accounts || [];
  var total = accs.reduce(function(n, a){ return n + ((a.credits && a.credits.credits) || 0); }, 0);
  var rows = accs.map(function(a){
    var st = a.streak || {}, tk = a.tasks || {}, cr = a.credits || {};
    var sub = [];
    if (st.days != null) {
      sub.push('连续 <b class="num">' + esc(String(st.days)) + '</b> 天');
      if (st.nextTier && st.nextTierRemaining != null) sub.push('距 ' + esc(st.nextTier) + ' 档差 <b class="num">' + esc(String(st.nextTierRemaining)) + '</b> 天');
      if (st.makeupCards != null && st.makeupCards > 0) sub.push('补签卡 <b class="num">' + esc(String(st.makeupCards)) + '</b>');
    } else if (st.error) { sub.push('<span class="errc">' + esc(st.error) + '</span>'); }
    if (tk.total != null) {
      sub.push('任务 <b class="num">' + esc(String(tk.completed || 0)) + '/' + esc(String(tk.total)) + '</b>');
      if (tk.claimable > 0) sub.push('<button class="btn ghost" data-gclaim="' + esc(a.uid) + '" style="color:var(--wg-t);font-weight:600">领取 ' + esc(String(tk.claimable)) + '</button>');
    }
    var tiers = (st.tiers || []).filter(function(t){ return t.status && t.status !== 'locked' && t.status !== 'claimed'; });
    if (tiers.length) sub.push('<button class="btn ghost" data-gredeem="' + esc(a.uid) + '" data-tier="' + esc(String(tiers[0].tier)) + '" style="color:var(--wo-t);font-weight:600">兑换 ' + esc(String(tiers[0].tier)) + ' 档</button>');
    if (a.enabled !== false) sub.push('<button class="btn ghost" data-gsweep="' + esc(a.uid) + '">巡收</button>');
    var ck = a.checkin || {};
    var ckTag = ck.ok ? '<span class="tag t-ok">' + (ck.skipped ? '已签' : '签到 +' + esc(String(ck.reward != null ? ck.reward : 0))) + '</span>'
                      : '<span class="tag t-err" data-tip="' + esc(ck.reason) + '">未签</span>';
    return '<div class="acc"><span class="am"><b>' + esc(a.nickname) + '</b><span class="s" style="margin-top:3px">' + sub.join('　') + '</span></span>' +
      '<span style="display:flex;align-items:center;gap:7px;flex:none">' + ckTag +
      '<span class="num" style="font-size:12.5px;font-weight:700">' + fmtCredits(cr.creditUnlimited ? '∞' : cr.credits) + '</span></span></div>';
  }).join('');
  bodyEl.innerHTML =
    '<div class="sec-h"><span class="sec-t">池内积分 <b class="num">' + fmtCredits(total) + '</b></span>' +
    '<span class="sec-a"><button class="btn ghost" id="wd-growth-rl">刷新</button></span></div>' +
    '<div class="group">' + (rows || '<div class="empty" style="padding:14px">池内暂无启用账号</div>') + '</div>' +
    '<div class="hint" style="margin-top:11px">数据来自官方成长/积分接口（daemon 直查，5 分钟缓存）；档位奖励领取随奖励模块版本开放。' +
    (licLocked() ? '单账号「巡收」属自动化能力，激活后可用。' : '') + '</div>';
  var b = bodyEl.querySelector('#wd-growth-rl');
  if (b) b.addEventListener('click', function(){
    b.disabled = true; b.textContent = '刷新中…';
    loadGrowth(true).then(function(){ state.growth && renderGrowth(); });
  });
  bodyEl.querySelectorAll('[data-gclaim]').forEach(function(btn){
    btn.addEventListener('click', function(){
      var uid = btn.dataset.gclaim;
      var acc = (d.accounts || []).filter(function(x){ return x.uid === uid; })[0];
      var codes = ((((acc || {}).tasks || {}).items) || []).filter(function(t){ return t.claimable; }).map(function(t){ return t.code; });
      if (!codes.length) { toast('没有可领奖励', false); return; }
      btn.disabled = true; btn.textContent = '领取中…';
      var done = 0, okN = 0; var errs = [];
      var next = function(){
        if (done >= codes.length) {
          toast('领取完成：成功 ' + okN + '/' + codes.length + (errs.length ? ' · ' + errs[0] : ''), okN > 0);
          loadGrowth(true).then(function(){ if (state.tab === 'growth') renderGrowth(); });
          return;
        }
        api('/api/growth/claim', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ id:uid, code:codes[done] }) })
          .then(function(r){ done++; if (r.ok) okN++; else errs.push(r.error || '失败'); next(); })
          .catch(function(e){ done++; errs.push(e.message); next(); });
      };
      next();
    });
  });
  bodyEl.querySelectorAll('[data-gredeem]').forEach(function(btn){
    btn.addEventListener('click', function(){
      btn.disabled = true; btn.textContent = '兑换中…';
      api('/api/growth/redeem', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ id:btn.dataset.gredeem, tier:btn.dataset.tier }) })
        .then(function(r){
          btn.disabled = false;
          toast(r.ok ? '档位奖励已兑换 ✓' : '兑换失败：' + (r.error || '未知'), r.ok);
          loadGrowth(true).then(function(){ if (state.tab === 'growth') renderGrowth(); });
        })
        .catch(function(e){ btn.disabled = false; toast('兑换失败：' + e.message, false); });
    });
  });
  bodyEl.querySelectorAll('[data-gsweep]').forEach(function(btn){
    btn.addEventListener('click', function(){
      if (licLocked()) { licNudge('奖励巡收'); return; }
      btn.disabled = true; btn.textContent = '巡收中…';
      api('/api/growth/sweep', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ id:btn.dataset.gsweep }) })
        .then(function(r){
          btn.disabled = false; btn.textContent = '巡收';
          var m = fmtSweep(r);
          toast(m.msg, r.ok && m.good);
          loadGrowth(true).then(function(){ if (state.tab === 'growth') renderGrowth(); });
        })
        .catch(function(e){
          btn.disabled = false; btn.textContent = '巡收';
          // ok:false 的巡收结果（HTTP 200 + errors[] 明细）沿用成功路径格式化，避免误报成 "HTTP 200"
          var r = e.body;
          if (r && r.errors && r.errors.length) toast(fmtSweep(r).msg, false);
          else toast('巡收失败：' + e.message, false);
        });
    });
  });
}

