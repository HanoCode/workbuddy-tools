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
  '/api/apps', '/api/family', '/api/housekeeping', '/api/session/inspect', '/api/session/dirty', '/api/pins', '/api/persona',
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
function sysRow(label, detail, badge, act, dim){
  var btn = act ? '<button class="btn ghost sm"' + (dim ? ' style="opacity:.55"' : '') + ' data-sys="' + esc(act) + '">' + esc(act.split(':')[0]) + '</button>' : '';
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
  var apps = d['/api/apps'] || {}, fam = d['/api/family'] || [], hk = d['/api/housekeeping'] || {}, ins = d['/api/session/inspect'] || {};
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
      (r.remainingMin != null ? '（剩 ' + r.remainingMin + ' 分钟）' : '') +
      (r.evidenceAt ? ' · 已有恢复实证 ' + esc(fmtTime(r.evidenceAt)) : '') + '</span></span>' +
      '<span class="ctl"><span class="tag ' + (r.recovered ? 't-ok' : 't-err') + '">' +
      esc(r.recovered ? '已恢复' : (r.remainingMin != null ? r.remainingMin + 'm' : '限流')) + '</span></span></div>';
  }).join('');
  var appHtml = (apps.apps || []).map(function(a){
    var cur = (apps.targets || {})[a.profile] || a.bin || '';
    return '<div class="setrow"><span class="k"><b style="font-size:12px">' + esc(a.name || a.label || a.profile) + '</b><span class="d">' + esc(cur) + '</span></span>' +
      '<span class="ctl"><span class="tag ' + (a.installed ? 't-ok' : 't-warn') + '">' + (a.installed ? '已发现' : '未安装') + '</span></span></div>';
  }).join('');
  var famArr = Array.isArray(fam) ? fam : (fam.items || []);
  var famLocked = licLocked(); // 未激活时 /api/family/start|stop 是 Pro 路径：不给 403，改为激活引导
  var famHtml = famArr.map(function(x){
    var act = x.isSelf || !x.installed || !x.apiPort ? '' : (x.running ? '停止:' + x.id : '启动:' + x.id);
    var dim = famLocked && !!act;
    return sysRow(x.label || x.id,
      (x.running ? '运行中' + (x.current ? ' · ' + esc(x.current) : '') : '未运行') + ' · 端口 ' + esc(x.apiPort) + (dim ? ' · 激活后可启停' : ''),
      { text: dim ? '未激活' : (x.isSelf ? '当前实例' : (x.installed ? (x.running ? '已纳管' : '已安装') : '未安装')), cls: x.running ? 't-ok' : '' },
      act, dim);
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
    '<div class="sh" style="margin:13px 2px 8px">WorkBuddy 家族实例纳管 <span class="sub">独立实例 · 状态 / 启停</span></div>' +
    '<div class="group set">' + (famHtml || '<div class="hint" style="padding:10px">未发现可纳管实例</div>') + '</div>' +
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
      sysRow('运行日志', '分片 1MiB × 4 · 7 天保留 · 出站脱敏，可粘贴排障', { text: '查看', cls: 't-ok' }, '运行日志') +
      sysRow('待办概览', '需重登 / 未签 / 临期 / 限流 / 切换状态', { text: '查看', cls: 't-ok' }, '待办概览') +
      sysRow('账号分组', '按组筛选调度与展示', { text: '管理', cls: 't-ok' }, '分组管理') +
      sysRow('回收站', '账号删除与配置备份可恢复', { text: '查看', cls: 't-ok' }, '回收站') +
      sysRow('配置包', '仅设置与偏好（不含凭据/密钥）', { text: '导出/导入', cls: 't-ok' }, '配置包') +
    '</div>' +
    '<div class="hint" style="margin-top:11px">维护类操作会先执行预览或二次确认。</div>';
  var rf = bodyEl.querySelector('#wd-sys-refresh');
  if (rf) rf.addEventListener('click', function(){ state.system = null; renderSystem(); });
  bodyEl.querySelectorAll('[data-sys]').forEach(function(b){
    b.addEventListener('click', function(){ sysAction(b.dataset.sys, b); });
  });
}

function showLogs(){
  return api('/api/logs?lines=120').then(function(r){
    var rows = (r.lines || []).map(function(l){ return esc(l); }).join('\n');
    bodyEl.innerHTML = '<div class="sec-h"><span class="sec-t">运行日志 <b class="num">' + esc(r.count || 0) + ' 行</b></span>' +
      '<span class="sec-a"><button class="btn ghost sm" id="wd-logs-back">返回</button></span></div>' +
      '<div class="hint" style="margin:6px 2px">文件 ' + esc((r.files || []).join(' / ')) + (r.truncated ? ' · 已截取最近 120 行' : '') + '</div>' +
      '<div class="group"><pre style="max-height:420px;overflow:auto;font-size:11px;line-height:1.5;padding:10px;white-space:pre-wrap;word-break:break-all">' +
      (rows || '暂无日志') + '</pre></div>';
    var bk = bodyEl.querySelector('#wd-logs-back');
    if (bk) bk.addEventListener('click', function(){ state.system = null; renderSystem(); });
  }).catch(function(e){ toast('读取日志失败：' + e.message, false); });
}

// 云端定时签到使用说明：面板内嵌 docs/CLOUD_CHECKIN.md 要点，不新开端点、不自动拉取凭据
function showCloudGuide(){
  var row = function(k, d){ return '<div class="setrow"><span class="k">' + esc(k) + '<span class="d">' + esc(d) + '</span></span></div>'; };
  var body = '<div style="max-height:min(68vh,540px);overflow:auto">' +
    '<div class="hint" style="margin-bottom:8px">可选能力，默认关闭。完整说明见随包 docs/CLOUD_CHECKIN.md；面板不能直接开关 GitHub Secret。</div>' +
    '<div class="sh" style="margin:10px 2px 6px">一、先选路径</div><div class="group set">' +
      row('本机系统定时签到（推荐）', '默认开启 · wd schedcheckin install 9 5 或本页「系统定时签到」直接开关 · 凭据不出本机 · daemon 挂掉仍可补签') +
      row('云端定时签到', 'GitHub Actions cron 每日 09:05（UTC+8）· 凭据复制到 GitHub Secrets，离开本机 · 需仓库 Settings 权限') +
    '</div>' +
    '<div class="sh" style="margin:10px 2px 6px">二、开启步骤</div><div class="group set">' +
      row('1 生成凭据串', 'node bin/wd.js cloudexport --show（默认只打印脱敏摘要）；或点下方「复制云端串」，格式 [{ "uid": "...", "token": "eyJ..." }]') +
      row('2 建 Secret', '仓库 Settings → Secrets and variables → Actions → New repository secret，Name = WD_CLOUD_ACCOUNTS，Value = 上一步的串') +
      row('3 验证', 'Actions 页选 Scheduled Checkin (optional) → Run workflow；日志出现 CLAIMED / ALREADY 即生效，之后每日自动执行') +
    '</div>' +
    '<div class="sh" style="margin:10px 2px 6px">三、关闭 / 轮换</div><div class="group set">' +
      row('关闭云端签到', '删除 Secret WD_CLOUD_ACCOUNTS（脚本回到「跳过」），或在 Actions 页停用该 workflow') +
      row('令牌过期 / 换号', '重新 cloudexport --show，更新同名 Secret 的 Value；只做本机签到则删 Secret + wd schedcheckin install 9 5') +
    '</div>' +
    '<div class="sh" style="margin:10px 2px 6px">四、状态与边界</div>' +
    '<div class="hint" style="margin-bottom:6px">CLAIMED / ALREADY 成功或已签；INACTIVE、RETRY 下轮自动重试；未配置 Secret 时打印「跳过」并退出 0，不产生 CI 红灯。CI 变红仅 401 / 令牌类硬失败。</div>' +
    '<div class="hint">风险：云端路径凭据离开本机由 GitHub Secrets 保管，仓库 permissions 为 contents: read；签到接口由桌面端逆向，官方改版可能失效。默认数据面不依赖该工作流。</div>' +
  '</div>';
  var m = openModal('云端定时签到 · 使用说明', body,
    '<button class="btn" data-x>关闭</button><button class="btn pri" id="wd-cloud-copy">复制云端串</button>');
  m.querySelector('[data-x]').addEventListener('click', closeModal);
  m.querySelector('#wd-cloud-copy').addEventListener('click', copyCloudSecret);
}
function copyCloudSecret(){
  if (!confirm('将用本机登录凭据生成明文串并复制到剪贴板，用于 GitHub Secrets（凭据会离开本机）。确定继续？')) return;
  return api('/api/cloud-checkin/export')
    .then(function(r){ copyText(r.secret); toast('已复制 WD_CLOUD_ACCOUNTS，请粘贴到仓库 Settings → Secrets and variables → Actions', true); })
    .catch(function(e){ toast('失败：' + e.message, false); });
}

// onDone：其它 Tab 复用本动作时自定义刷新（自动化 Tab 的定时签到行走这里）
function sysAction(act, btn, onDone){
  var post = function(url, body){
    return api(url, { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body || {}) });
  };
  var reload = function(){ if (onDone) return onDone(); state.system = null; loadSystem().then(renderSystem); };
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
  if (act.indexOf('定时签到:') === 0) {
    var scEn = act.indexOf('开启') > 0;
    return run(post('/api/scheduled-checkin', { enabled: scEn }), scEn ? '系统定时签到已开启（默认 09:05）' : '系统定时签到已关闭');
  }
  if (act === '使用说明') return showCloudGuide();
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
  if (act.indexOf('启动:') === 0 || act.indexOf('停止:') === 0) {
    if (licLocked()) return licNudge('多客户端实例启停');
    var starting = act.indexOf('启动:') === 0;
    var fid = act.split(':')[1];
    return run(post('/api/family/' + (starting ? 'start' : 'stop'), { id: fid }), starting ? '实例已启动' : '实例已停止');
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
  if (act === '运行日志') return showLogs();
  if (act === '待办概览') return todoFlow();
  if (act === '分组管理') return groupsFlow();
  if (act === '回收站') return trashFlow();
  if (act === '配置包') return configPackFlow();
}

