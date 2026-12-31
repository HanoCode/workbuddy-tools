/* panel/src/07-usage-system.js · 注入面板片段（由 panel/panel.js 按序拼入同一 IIFE） */
/* ---------------- 用量 Tab：Token / 积分 / 模型用量 ---------------- */
function loadUsage(){
  var ep = state.epoch;
  return api('/api/usage?days=' + state.usageDays).then(function(d){ if (ep !== state.epoch) return; state.usage = d; })
    .catch(function(e){ if (ep !== state.epoch) return; state.usage = { error: e.message }; });
}
function fmtN(n){ return Number(n || 0).toLocaleString('en-US'); }
function renderUsage(){
  if (state.tab !== 'usage') return;
  if (!state.usage) {
    bodyEl.innerHTML = '<div class="empty"><span class="spin"></span> <div style="margin-top:8px">统计 Token 与积分用量…</div></div>';
    loadUsage().then(renderUsage); return;
  }
  var u = state.usage;
  if (u.error) {
    bodyEl.innerHTML = '<div class="empty">用量统计失败<br><span class="hint">' + esc(u.error) + '</span></div>';
    var rb0 = bodyEl.querySelector('#wd-usage-retry');
    if (rb0) rb0.addEventListener('click', function(){ state.usage = null; renderUsage(); });
    return;
  }
  var tk = u.token || {}, cr = u.credit || {};
  var tt = tk.total || {}, ct = cr.total || {};
  var days = [7, 30, 90].map(function(n){
    return '<button class="btn ghost sm" data-ud="' + n + '"' + (state.usageDays === n ? ' style="background:var(--wda-weak);color:var(--wda-text)"' : '') + '>' + n + ' 天</button>';
  }).join('');
  var row = function(label, val, sub){
    return '<div class="setrow"><span class="k">' + esc(label) + (sub ? '<span class="d">' + esc(sub) + '</span>' : '') + '</span><span class="ctl"><b class="num">' + val + '</b></span></div>';
  };
  var modelRows = (tk.byModel || []).slice(0, 10).map(function(m){
    return row(m.key || '(unknown)', fmtN(m.total) + ' tok', '输入 ' + fmtN(m.input) + ' · 输出 ' + fmtN(m.output) + ' · 缓存写 ' + fmtN(m.cacheWrite));
  }).join('');
  var accRows = (tk.byAccount || []).map(function(a){
    var nm = a.nickname || String(a.key || '').slice(0, 8);
    return row(nm, fmtN(a.total) + ' tok', String(a.key || '').slice(0, 8) + '… · 输入 ' + fmtN(a.input) + ' · 输出 ' + fmtN(a.output));
  }).join('');
  var creditRows = (cr.byModel || []).slice(0, 10).map(function(m){
    return row(m.key || '(unknown)', fmtN(m.credit) + ' 分', m.calls + ' 次调用');
  }).join('');
  bodyEl.innerHTML =
    '<div class="sec-h"><span class="sec-t">用量统计 <b class="num">' + esc(String(state.usageDays)) + ' 天</b></span>' +
    '<span class="sec-a">' + days + '<button class="btn ghost sm" id="wd-usage-sync">同步积分</button></span></div>' +
    '<div class="group set">' +
      row('Token 合计', fmtN(tt.total), '输入 ' + fmtN(tt.input) + ' · 输出 ' + fmtN(tt.output) + ' · 缓存写 ' + fmtN(tt.cacheWrite)) +
      row('积分合计', fmtN(ct.credit) + ' 分', ct.calls + ' 次调用 · 自有 usage.db') +
      row('扫描文件', fmtN(tk.files), '已扫描 ' + fmtN(tk.scanned) + ' · 解析异常 ' + fmtN(tk.parseErrors) + (tk.truncated ? ' · 达限时上限，刷新可补全' : '')) +
    '</div>' +
    '<div class="sh" style="margin:13px 2px 8px">按模型 <span class="sub">Token</span></div>' +
    '<div class="group set">' + (modelRows || '<div class="hint" style="padding:10px">暂无记录</div>') + '</div>' +
    '<div class="sh" style="margin:13px 2px 8px">按账号 <span class="sub">Token</span></div>' +
    '<div class="group set">' + (accRows || '<div class="hint" style="padding:10px">暂无记录</div>') + '</div>' +
    '<div class="sh" style="margin:13px 2px 8px">按模型 <span class="sub">积分消耗</span></div>' +
    '<div class="group set">' + (creditRows || '<div class="hint" style="padding:10px">暂无积分记录，点右上角「同步积分」拉取</div>') + '</div>';
  bodyEl.querySelectorAll('[data-ud]').forEach(function(b){
    b.addEventListener('click', function(){ state.usageDays = Number(b.dataset.ud); state.usage = null; renderUsage(); });
  });
  var sb = bodyEl.querySelector('#wd-usage-sync');
  if (sb) sb.addEventListener('click', function(){
    if (licLocked()) { licNudge('积分同步'); return; }
    sb.disabled = true; sb.textContent = '同步中…';
    api('/api/usage/sync', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ days: state.usageDays }) })
      .then(function(r){
        var ok = (r.results || []).filter(function(x){ return x.ok; }).length;
        toast('积分同步：' + ok + '/' + (r.results || []).length + ' 账号成功', true);
        state.usage = null; renderUsage();
      })
      .catch(function(e){ sb.disabled = false; sb.textContent = '同步积分'; toast('同步失败：' + e.message, false); });
  });
}

/* ---------------- 系统 Tab：保活 / 限流 / 休眠 / 自启 / 更新 / 维护 ---------------- */
var SYS_PATHS = [
  '/api/capabilities?refresh=1', '/api/token/keepalive', '/api/growth/keepalive/status',
  '/api/ratelimit?activeOnly=false', '/api/sleep-mode', '/api/autostart', '/api/update/status', '/api/release/status',
  '/api/apps', '/api/housekeeping', '/api/session/inspect', '/api/session/dirty', '/api/pins', '/api/persona',
];
function loadSystem(){
  var ep = state.epoch;
  return Promise.all(SYS_PATHS.map(function(p){ return api(p).catch(function(){ return null; }); }))
    .then(function(rs){
      if (ep !== state.epoch) return; // 旧实例的在途系统快照丢弃
      var d = {};
      SYS_PATHS.forEach(function(p, i){ d[p.split('?')[0]] = rs[i]; });
      state.system = d;
    });
}
function sysRow(label, detail, badge, act){
  var btn = act ? '<button class="btn ghost sm" data-sys="' + esc(act) + '">' + esc(act.split(':')[0]) + '</button>' : '';
  return '<div class="setrow"><span class="k">' + esc(label) + (detail ? '<span class="d">' + esc(detail) + '</span>' : '') +
    '</span><span class="ctl">' + (badge ? '<span class="tag ' + (badge.cls || '') + '">' + esc(badge.text) + '</span>' : '') + btn + '</span></div>';
}
function renderSystem(){
  if (state.tab !== 'system') return;
  if (!state.system) {
    bodyEl.innerHTML = '<div class="empty"><span class="spin"></span> <div style="margin-top:8px">读取系统状态…</div></div>';
    loadSystem().then(renderSystem); return;
  }
  var d = state.system;
  var caps = d['/api/capabilities'] || {}, tk = d['/api/token/keepalive'] || {}, ka = d['/api/growth/keepalive/status'] || {};
  var rl = d['/api/ratelimit'] || {}, sl = d['/api/sleep-mode'] || {}, au = d['/api/autostart'] || {}, up = d['/api/update/status'] || {};
  var ru = d['/api/release/status'] || {};
  var apps = d['/api/apps'] || {}, hk = d['/api/housekeeping'] || {}, ins = d['/api/session/inspect'] || {};
  var dirty = d['/api/session/dirty'] || {}, pins = d['/api/pins'] || {}, persona = d['/api/persona'] || {};
  var capHtml = caps.items ? caps.items.map(function(i){
    return '<div class="setrow"><span class="k"><b style="font-size:12px">' + esc(i.label) + '</b><span class="d">' + esc(i.detail || '') + '</span></span>' +
      '<span class="ctl"><span class="tag ' + (i.status === 'ok' ? 't-ok' : i.status === 'down' ? 't-err' : 't-warn') + '">' + esc(i.status) + '</span></span></div>';
  }).join('') : '<div class="hint" style="padding:10px">能力自检不可用</div>';
  var tkSum = tk.summary || {};
  // /api/growth/keepalive/status 的 today 是 { uid: {active,...} } 对象，不是数组
  var kaToday = Array.isArray(ka.today) ? ka.today : Object.values(ka.today || {});
  var kaActive = kaToday.filter(function(x){ return x.active === true; }).length;
  var rlHtml = (rl.items || []).slice(0, 8).map(function(r){
    var when = r.resetAt ? fmtTime(r.resetAt) : '未知';
    return '<div class="setrow"><span class="k"><b style="font-size:12px">' + esc(r.modelName || r.modelId) + '</b>' +
      '<span class="d">code ' + esc(r.reasonCode) + (r.global ? ' · 模型全局' : '') + ' · 预计解封 ' + esc(when) +
      (r.remainingMin != null ? '（剩 ' + r.remainingMin + ' 分钟）' : '') + '</span></span>' +
      '<span class="ctl"><span class="tag t-err">' + esc(r.remainingMin != null ? r.remainingMin + 'm' : '限流') + '</span></span></div>';
  }).join('');
  var appHtml = (apps.apps || []).map(function(a){
    var cur = (apps.targets || {})[a.profile] || a.bin || '';
    return '<div class="setrow"><span class="k"><b style="font-size:12px">' + esc(a.name || a.label || a.profile) + '</b><span class="d">' + esc(cur) + '</span></span>' +
      '<span class="ctl"><span class="tag ' + (a.installed ? 't-ok' : 't-warn') + '">' + (a.installed ? '已发现' : '未安装') + '</span></span></div>';
  }).join('');
  bodyEl.innerHTML =
    '<div class="sec-h"><span class="sec-t">系统状态</span><span class="sec-a"><button class="btn ghost sm" id="wd-sys-refresh">刷新</button></span></div>' +
    '<div class="sh" style="margin:0 2px 8px">能力自检 <span class="sub">正常 ' + esc((caps.summary || {}).ok || 0) + ' · 降级 ' + esc((caps.summary || {}).degraded || 0) + ' · 不可用 ' + esc((caps.summary || {}).down || 0) + '</span></div>' +
    '<div class="group set">' + capHtml + '</div>' +
    '<div class="sh" style="margin:13px 2px 8px">保活与限流</div>' +
    '<div class="group set">' +
      sysRow('令牌主动保活', '刷新 ' + (tkSum.refreshed || 0) + ' · 有效 ' + (tkSum.fresh || 0) + ' · 失败 ' + (tkSum.failed || 0),
        { text: tkSum.failed ? '有失败' : '正常', cls: tkSum.failed ? 't-warn' : 't-ok' }, '刷新令牌') +
      sysRow('今日活跃', ka.lastRun ? '最近 ' + fmtTime(ka.lastRun) + ' · 活跃 ' + kaActive + '/' + kaToday.length : '尚未执行活跃保活',
        { text: kaActive + (kaToday.length ? '/' + kaToday.length : ''), cls: kaToday.length && kaActive < kaToday.length ? 't-warn' : 't-ok' }, '激活:确认消耗一次模型调用') +
      sysRow('模型限流', rl.total ? '共 ' + rl.total + ' 条 · 活跃 ' + rl.active : '当前无活跃限流记录',
        { text: rl.active ? '限流 ' + rl.active : '正常', cls: rl.active ? 't-err' : 't-ok' }, rl.total ? '清除限流' : '') +
      rlHtml +
    '</div>' +
    '<div class="sh" style="margin:13px 2px 8px">休眠 / 自启 / 更新</div>' +
    '<div class="group set">' +
      sysRow('防休眠', '模式 ' + (sl.mode || 'allow') + (sl.preventing ? ' · 断言生效中' : ''),
        { text: sl.preventing ? '阻止中' : '允许休眠', cls: sl.preventing ? 't-warn' : 't-ok' }, '休眠模式:' + (sl.mode === 'keep' ? '允许休眠' : '保持唤醒')) +
      sysRow('开机自启', au.label || '', { text: au.enabled ? (au.loaded ? '已加载' : '已安装') : '未开启', cls: au.enabled ? 't-ok' : '' }, '自启:' + (au.enabled ? '关闭' : '开启')) +
      sysRow('自动更新', '当前 v' + esc(ru.current || up.current || '?') + ' · GitHub Releases' + (ru.checkedAt ? ' · 检查于 ' + esc(fmtDate(ru.checkedAt)) : ''),
        { text: ru.available ? ('发现 v' + esc(ru.latest || '?')) : (ru.checkError ? '检查失败' : '已是最新'), cls: ru.available ? 't-warn' : (ru.checkError ? 't-err' : 't-ok') },
        ru.available ? '立即更新' : '检查更新') +
      (up.staged ? sysRow('待应用版本', 'v' + esc(up.staged.version) + ' · 应用后由 watchdog 拉起', null, '应用更新') : '') +
      (up.journal ? sysRow('更新备份', '可回滚至 v' + esc(up.journal.from || '?'), null, '回滚') : '') +
    '</div>' +
    '<div class="sh" style="margin:13px 2px 8px">客户端路径 / 个性化跟随</div>' +
    '<div class="group set">' + (appHtml || '<div class="hint" style="padding:10px">未发现客户端</div>') +
      sysRow('个性化跟随', '布局 ' + esc(persona.layout || '?') + ' · 快照 ' + (Array.isArray(persona.snapshots) ? persona.snapshots.length : (Number(persona.snapshots) || 0)),
        { text: persona.follow ? '开启' : '关闭', cls: persona.follow ? 't-ok' : '' }, '个性化:' + (persona.follow ? '关闭' : '开启')) +
    '</div>' +
    '<div class="sh" style="margin:13px 2px 8px">备份回收 / 会话维护</div>' +
    '<div class="group set">' +
      sysRow('会话备份体积', (hk.sessions || 0) + ' 个会话 · ' + (hk.totalBytes ? (hk.totalBytes / 1073741824).toFixed(2) + ' GB' : '0') + ' / 上限 ' + ((hk.limitBytes || 0) / 1073741824).toFixed(0) + ' GB',
        { text: hk.totalBytes > hk.limitBytes ? '超上限' : '正常', cls: hk.totalBytes > hk.limitBytes ? 't-warn' : 't-ok' }, '回收备份') +
      sysRow('副本体检', '共 ' + (ins.total || 0) + ' · 正常 ' + (ins.okCount || 0) + ' · 异常 ' + ((ins.items || []).length) + (ins.truncated ? ' · 巡检未全覆盖，刷新补全' : ''),
        { text: (ins.items || []).length ? '需修复' : '正常', cls: (ins.items || []).length ? 't-warn' : 't-ok' }, (ins.items || []).length ? '修复副本' : '') +
      sysRow('工作目录 / 脏索引', '脏索引 ' + (dirty.total || 0) + ' · 置顶待同步 ' + (Array.isArray(pins.pending) ? pins.pending.length : Object.values(pins.pending || {}).reduce(function(n, v){ return n + (Number(v) || 0); }, 0)),
        { text: '维护', cls: 't-ok' }, '目录修复') +
      sysRow('置顶同步', (pins.note || '').slice(0, 60), null, '置顶同步') +
    '</div>' +
    '<div class="sh" style="margin:13px 2px 8px">自检 · 待办 · 分组与备份</div>' +
    '<div class="group set">' +
      sysRow('doctor 自检', '离线检查目录/凭据/会话库/路径/锁，脱敏输出', { text: '运行', cls: 't-ok' }, '自检') +
      sysRow('待办概览', '需重登 / 未签 / 临期 / 限流 / 切换状态', { text: '查看', cls: 't-ok' }, '待办概览') +
      sysRow('账号分组', '按组筛选调度与展示', { text: '管理', cls: 't-ok' }, '分组管理') +
      sysRow('回收站', '账号删除与配置备份可恢复', { text: '查看', cls: 't-ok' }, '回收站') +
      sysRow('配置包', '仅设置与偏好（不含凭据/密钥）', { text: '导出/导入', cls: 't-ok' }, '配置包') +
    '</div>' +
    '<div class="hint" style="margin-top:11px">维护类操作会先执行预览或二次确认；更多明细见控制台（「打开状态页」）。</div>';
  var rf = bodyEl.querySelector('#wd-sys-refresh');
  if (rf) rf.addEventListener('click', function(){ state.system = null; renderSystem(); });
  bodyEl.querySelectorAll('[data-sys]').forEach(function(b){
    b.addEventListener('click', function(){ sysAction(b.dataset.sys, b); });
  });
}

function sysAction(act, btn){
  var post = function(url, body){
    return api(url, { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body || {}) });
  };
  var reload = function(){ state.system = null; loadSystem().then(renderSystem); };
  var run = function(p, msg){
    btn.disabled = true; btn.textContent = '处理中…';
    return p.then(function(r){
      toast(msg || (r && (r.note || '已完成')) || '已完成', true);
      reload();
    }).catch(function(e){ btn.disabled = false; toast('失败：' + e.message, false); });
  };
  if (act === '刷新令牌') return run(post('/api/token/keepalive/run', { force:true }), '已触发令牌刷新');
  if (act.indexOf('激活:') === 0) {
    if (!confirm('活跃保活会为每个账号消耗一次模型调用以刷新当日活跃，确定继续？')) return;
    return run(post('/api/growth/keepalive', { force:true }), '已触发活跃保活');
  }
  if (act === '清除限流') {
    if (!confirm('清除全部限流记录？（仅清除本地台账，不影响官方限流状态）')) return;
    return run(post('/api/ratelimit/clear', {}), '限流台账已清除');
  }
  if (act.indexOf('休眠模式:') === 0) {
    var mode = act.indexOf('允许休眠') > 0 ? 'allow' : 'keep';
    return run(post('/api/sleep-mode', { mode: mode }), mode === 'allow' ? '已允许休眠' : '已开启防休眠');
  }
  if (act.indexOf('自启:') === 0) {
    var en = act.indexOf('开启') > 0;
    return run(post('/api/autostart', { enabled: en }), en ? '开机自启已开启' : '开机自启已关闭');
  }
  if (act === '检查更新') {
    return api('/api/release/check', { method:'POST', headers:{'Content-Type':'application/json'}, body:'{}' })
      .then(function(r){
        toast(r && r.available ? ('发现新版本 v' + r.latest + '，点击头部更新图标或此处「立即更新」') : ('已是最新版本 v' + ((r && r.current) || '?')), true);
        return loadUpdateState();
      })
      .then(function(){ reload(); })
      .catch(function(e){ btn.disabled = false; toast('失败：' + (e.message || '网络错误'), false); });
  }
  if (act === '立即更新') {
    return api('/api/release/status')
      .then(function(d){ state.update = d; updateBadge(); if (d && d.available) openUpdateModal(); else toast('已是最新版本', true); })
      .catch(function(e){ toast('失败：' + (e.message || '网络错误'), false); });
  }
  if (act === '应用更新') {
    if (!confirm('应用已暂存的更新？应用后 daemon 将重启。')) return;
    return run(post('/api/update/apply', { confirm:true }), '更新已应用');
  }
  if (act === '回滚') {
    if (!confirm('回滚到上一个版本？')) return;
    return run(post('/api/update/rollback', { confirm:true }), '已回滚');
  }
  if (act.indexOf('个性化:') === 0) {
    var f = act.indexOf('开启') > 0;
    return run(post('/api/persona/config', { follow: f }), f ? '个性化跟随已开启' : '个性化跟随已关闭');
  }
  if (act === '回收备份') {
    if (!confirm('回收旧会话备份？将删除超出保留期的备份文件。')) return;
    return run(post('/api/housekeeping/prune', { dryRun:false, confirm:true }), '备份回收完成');
  }
  if (act === '修复副本') {
    if (!confirm('修复异常会话副本？损坏文件会先备份。')) return;
    return run(post('/api/session/repair', { dryRun:false, confirm:true }), '副本修复完成');
  }
  if (act === '目录修复') {
    if (!confirm('补建缺失的会话工作目录？')) return;
    return run(post('/api/session/cwd-repair', { dryRun:false, confirm:true }), '工作目录修复完成');
  }
  if (act === '置顶同步') return run(post('/api/pins/sync', {}), '置顶同步完成');
  if (act === '自检') return doctorFlow(false);
  if (act === '待办概览') return todoFlow();
  if (act === '分组管理') return groupsFlow();
  if (act === '回收站') return trashFlow();
  if (act === '配置包') return configPackFlow();
}

