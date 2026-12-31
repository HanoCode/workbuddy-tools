/* panel/src/06-license-accounts.js · 注入面板片段（由 panel/panel.js 按序拼入同一 IIFE） */
/* ---------------- 授权/激活（纯本地验签；一次激活永久有效，无到期无续期） ---------------- */
function licLocked() { return !!(state.license && state.license.configured && !state.license.active); }
function licenseCardHtml() {
  if (!state.license || !state.license.configured || state.license.active) return '';
  var dismissed = false;
  try { dismissed = localStorage.getItem('wd-license-dismissed') === '1'; } catch (e) {}
  // 已手动收起：只留一条安静的入口线，不弹窗、不阻断（点开即恢复完整卡片）
  if (dismissed) {
    return '<div class="lic-bar" id="wd-lic-expand">' + ICONS.lock +
      '<span style="flex:1">自动化功能未激活（签到/巡收/迁移等手动功能不受影响）</span>' +
      '<button class="btn sm" style="flex:none">激活</button></div>';
  }
  return '<div class="lic">' +
    '<button class="iconbtn licx" id="wd-lic-dismiss" data-tip="收起（免费功能不受影响）">' + ICONS.x + '</button>' +
    '<div class="lic-h"><span class="lk">' + ICONS.lock + '</span>激活 WorkBuddy Tools</div>' +
    '<div class="lic-body">' +
      '<div class="lic-qr">' + LIC_QR_SVG + '</div>' +
      '<div class="lic-steps">' +
        '<div class="st"><span class="n">1</span><span>微信扫码关注（或搜索公众号 <b>' + esc(PUB_NAME) + '</b>）</span></div>' +
        '<div class="st"><span class="n">2</span><span>发送关键词 <b>' + esc(LIC_KEYWORD) + '</b> 获取验证码</span></div>' +
        '<div class="st"><span class="n">3</span><span>整段粘贴到下方，点「激活」——一次激活永久有效</span></div>' +
        '<div class="hint" style="margin-top:5px">激活仅用于支撑持续更新；免费功能不受影响，激活不收集任何个人数据。</div>' +
      '</div>' +
    '</div>' +
    '<div class="lic-go"><input id="wd-lic-code" class="lic-inp" placeholder="粘贴验证码（支持带换行/空格）" autocomplete="off" spellcheck="false">' +
      '<button class="btn pri sm" id="wd-lic-go">激活</button></div>' +
    '<div id="wd-lic-err" class="lic-err"></div>' +
  '</div>';
}
function focusLicInput() {
  var el = bodyEl.querySelector('#wd-lic-code');
  if (el) { try { el.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch (e) {} el.focus(); }
}
// Pro 功能点击引导：切回账号页展开激活卡并聚焦输入框——一次点击完成全部引导，不留死胡同
function licNudge(feature) {
  try { localStorage.removeItem('wd-license-dismissed'); } catch (e) {}
  toast('「' + feature + '」需激活：扫码关注公众号回复 ' + LIC_KEYWORD + ' 获取验证码', false);
  if (state.tab !== 'accounts' || state.detailUid) {
    state.tab = 'accounts'; state.detailUid = null;
    tabsEl.querySelectorAll('.ptab').forEach(function(x){ x.classList.toggle('on', x.dataset.t === 'accounts'); });
  }
  renderTab();
  requestAnimationFrame(focusLicInput);
}
function activateLicense() {
  var inp = bodyEl.querySelector('#wd-lic-code');
  var errEl = bodyEl.querySelector('#wd-lic-err');
  var btn = bodyEl.querySelector('#wd-lic-go');
  var code = inp ? inp.value.trim() : '';
  if (errEl) errEl.textContent = '';
  if (!code) { if (errEl) errEl.textContent = '请先粘贴公众号回复的验证码'; return; }
  if (btn) { btn.disabled = true; btn.textContent = '激活中…'; }
  api('/api/license/activate', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ code: code }) })
    .then(function(r){
      // 合并最新状态并整体重绘：激活后面板各页锁标即刻消失（daemon 同时已自动补跑一轮巡签）
      state.license = Object.assign({}, state.license, r, { active: true });
      try { localStorage.removeItem('wd-license-dismissed'); } catch (e2) {}
      toast(r.note || '激活成功：自动化已解锁', true);
      renderTab();
    })
    .catch(function(e){
      if (btn) { btn.disabled = false; btn.textContent = '激活'; }
      if (errEl) errEl.textContent = e.message || '激活失败，请核对验证码';
    });
}

function inviteCardHtml() {
  try { if (localStorage.getItem('wd-invite-dismissed') === '1') return ''; } catch (e) {}
  return '<div class="sh" style="margin-top:0">邀请好友</div>' +
    '<div class="inv">' +
      '<button class="inv-x" id="wd-inv-close" data-tip="关闭" aria-label="关闭邀请卡片">' + ICONS.x + '</button>' +
      '<div class="inv-h">' +
        '<span class="inv-ic">' + ICONS.gift + '</span>' +
        '<div class="inv-c">' +
          '<div class="inv-t">邀请好友，双方都得积分</div>' +
          '<div class="hint" style="margin-top:2px">好友通过邀请链接下载并登录 WorkBuddy，可得最高 <b style="color:var(--wo-t)">2000 积分</b> 新人奖励；你的邀请进度与规则以官方邀请页为准。</div>' +
        '</div>' +
      '</div>' +
      '<div style="display:flex;gap:6px;margin-top:8px">' +
        '<button class="btn pri sm" id="wd-inv-copy">复制邀请链接</button>' +
        '<button class="btn sm" id="wd-inv-open">打开邀请页</button>' +
      '</div>' +
    '</div>';
}

function renderAccounts() {
  if (!state.loaded) { bodyEl.innerHTML = '<div class="empty">加载中…</div>'; return; }
  var accs = state.accounts;
  // 总计与单卡同口径：clientCredits（客户端「积分余额」，不含体验版）优先
  var totalCredits = accs.reduce(function(n, a){
    if (a.creditUnlimited) return n;
    var v = typeof a.clientCredits === 'number' ? a.clientCredits : a.credits;
    return n + (typeof v === 'number' ? v : 0);
  }, 0);
  function card(a){
    var dis = a.missing || a.enabled === false;
    var cls = 'acard' + (a.isCurrent ? ' cur' : '') + (dis ? ' dis' : '');
    // 行 1：身份 + 状态胶囊（唯一实心强调 = 当前）+ 常驻操作；异常状态优先展示，健康态保持安静
    var tags = '';
    if (a.missing) tags += '<span class="tag t-err">备份缺失</span>';
    else if (a.enabled === false) tags += '<span class="tag t-gray">已停用</span>';
    else if (a.health === 'auth_failed') tags += '<span class="tag t-err">令牌失效</span>';
    if (a.isCurrent) tags += '<span class="tag t-cur">当前</span>';
    if (a.checkedIn && !dis && a.health !== 'auth_failed') tags += '<span class="tag t-ok">已签到</span>';
    // 限时免费模型剩余额度（取该账号所有限免模型的最低剩余%，便于横向挑号）
    var fq = state.freeQuota && (state.freeQuota.accounts || []).filter(function(x){ return x.uid === a.id; })[0];
    if (fq && !fq.authFailed && fq.ok && fq.models && fq.models.length) {
      var now = Date.now();
      var low = Math.min.apply(null, fq.models.map(function(m){ return m.remaining; }));
      tags += '<span class="tag ' + (low <= 10 ? 't-err' : low <= 25 ? 't-warn' : 't-blue') + '" data-tip="' + freeQuotaTip(fq, low) + '">限免 ' + esc(String(low)) + '%</span>';
      tags += resetTag(fq.models, now);
    }
    var ops = '<button class="star' + (a.sticky ? ' on' : '') + '" data-star="' + esc(a.id) + '" data-tip="sticky（调度优先）">' + ICONS.star + '</button>' +
      '<button class="iconbtn" data-inspect="' + esc(a.id) + '" data-tip="健康巡检">' + ICONS.pulse + '</button>';
    // 令牌失效的账号：主操作是「重新登录」而非「切换」——切换过去让客户端进登录页，手动登录后自动备份入池
    var needLogin = a.health === 'auth_failed' && !a.missing;
    if (!a.isCurrent && !a.missing) ops += needLogin
      ? '<button class="btn sm relogin" data-relogin="' + esc(a.id) + '">重新登录</button>'
      : '<button class="btn pri sm" data-switch="' + esc(a.id) + '">切换</button>';
    if (a.isCurrent && needLogin) ops += '<button class="btn sm relogin" data-gologin="' + esc(a.id) + '">去登录</button>';
    // 行 2：手机 ↔ 备份（label↔value 两端对齐）
    var row2 = '<div class="ac-l"><span class="k">手机</span><span class="v num">' + (!a.missing && a.uin ? esc(maskUin(a.uin)) : '—') + '</span>' +
      '<span class="r">' + (a.missing
        ? '<span class="k">备份</span><span class="v errc">缺失</span>'
        : '<span class="k">备份</span><span class="v num">' + esc(a.lastSeen ? fmtTime(a.lastSeen).slice(5) : '—') + '</span>') + '</span></div>';
    // 行 3：剩余积分 ↔ 最近到期/签到奖励；异常与无数据态用单行提示替代，避免空占位
    var cr = a.credits; // number|null（creditUnlimited 时为 null）
    var line3 = '';
    if (a.health === 'auth_failed' && !dis) {
      line3 = '<div class="ac-hint">' + (a.isCurrent
        ? '令牌已失效 · 点「去登录」重启客户端进登录页，登录后自动备份入池'
        : '令牌已失效 · 点「重新登录」切换后完成登录，成功后自动入池') + '</div>';
    } else if (a.creditUnlimited || cr != null) {
      var r3 = '';
      if (!a.creditUnlimited && a.earliestExpiry) {
        var soonDays = Math.ceil((a.earliestExpiry - Date.now()) / 86400000);
        var expTag = soonDays <= 7 ? '<span class="tag t-warn" data-tip="7 天内到期">7天内</span>' : '';
        r3 = '<span class="k">最近到期</span><span class="v num">' + esc(fmtDay(a.earliestExpiry)) + '</span>' + expTag;
      }
      else if (a.checkedIn && a.checkinReward != null) r3 = '<span class="k">签到奖励</span><span class="v num okc">+' + esc(String(a.checkinReward)) + '</span>';
      // 主显示与客户端「积分余额」同口径（不含个人体验版包）；含体验版时悬停说明差额
      var trial = a.trialCredits || 0;
      var crTip = trial > 0 ? ' data-tip="另含个人体验版 ' + esc(String(trial)) + ' 分，客户端「积分余额」口径不含，此处已同步"' : '';
      line3 = '<div class="ac-l"><span class="k">剩余</span><span class="v strong num"' + crTip + '>' + fmtCredits(a.creditUnlimited ? '∞' : (typeof a.clientCredits === 'number' ? a.clientCredits : cr)) + '</span><span class="r">' + r3 + '</span></div>';
    } else if (dis) {
      line3 = '<div class="ac-hint" style="color:var(--wt3)">' + (a.missing ? '备份文件缺失 · 不参与调度' : '已停用 · 不参与调度') + '</div>';
    } else {
      line3 = '<div class="ac-hint" style="color:var(--wt3)">积分待巡检填充（调度器每 15 分钟自动巡检）</div>';
    }
    return '<div class="' + cls + '" data-detail="' + esc(a.id) + '">' +
      '<div class="ac-h"><span class="ac-n">' + esc(a.nickname) + '</span>' +
      '<span class="ac-tags">' + tags + '</span>' +
      '<span class="ac-ops">' + ops + '</span></div>' +
      row2 + line3 + quotaBar(a) + '</div>';
  }
  var sug = '';
    if (state.suggestion) {
      var sg = state.suggestion;
      sug = '<div class="group" style="margin:-4px 0 12px;padding:10px 12px;display:flex;align-items:center;gap:10px">' +
        '<span class="tag t-warn">积分不足</span><span class="hint" style="flex:1">当前账号积分偏低 · 建议切换到 <b style="color:var(--wtext)">' +
        esc(sg.toNickname) + '</b>（<span class="num">' + esc(String(sg.toCredits)) + '</span> 分）</span>' +
        '<button class="btn pri sm" data-switch="' + esc(sg.toUid) + '">切换</button></div>';
    }
    var html = licenseCardHtml() + inviteCardHtml() +
    '<div class="sec-h"><span class="sec-t">账号数 <b class="num">' + accs.length + '</b></span><i class="sep"></i>' +
    '<span class="sec-t">总积分 <b class="num">' + fmtCredits(totalCredits) + '</b></span>' +
    '<span class="sec-a"><button class="btn ghost" id="wd-export">' + ICONS.upload + '导出</button>' +
    '<button class="btn ghost" id="wd-import">' + ICONS.download + '导入</button></span></div>' +

    sug +
    '<div class="acards">' + (accs.length ? accs.map(card).join('') : '<div class="empty" style="padding:18px">池内暂无账号</div>') + '</div>' +
    '<div class="hint" style="margin:10px 2px 2px">点卡片查看账号详情（积分包 / 成长 / 巡检 / 管理）。</div>';
  bodyEl.innerHTML = html;

  bodyEl.querySelectorAll('[data-detail]').forEach(function(c){
    c.addEventListener('click', function(){ state.detailUid = c.dataset.detail; renderTab(); });
  });
  bodyEl.querySelectorAll('[data-switch]').forEach(function(b){
    b.addEventListener('click', function(e){ e.stopPropagation(); switchFlow(b.dataset.switch, b); });
  });
  bodyEl.querySelectorAll('[data-relogin]').forEach(function(b){
    b.addEventListener('click', function(e){ e.stopPropagation(); switchFlow(b.dataset.relogin, b, { relogin: true }); });
  });
  bodyEl.querySelectorAll('[data-gologin]').forEach(function(b){
    b.addEventListener('click', function(e){ e.stopPropagation(); goLoginFlow(b.dataset.gologin); });
  });
  bodyEl.querySelectorAll('[data-star]').forEach(function(b){
    b.addEventListener('click', function(e){
      e.stopPropagation();
      var id = b.dataset.star;
      var a = state.accounts.filter(function(x){ return x.id === id; })[0];
      var on = !(a && a.sticky);
      b.disabled = true;
      api('/api/accounts/flags', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ id:id, sticky:on }) })
        .then(function(){ toast(on ? '已设为 sticky（调度优先）' : '已取消 sticky', true); refresh(); })
        .catch(function(e2){ b.disabled = false; toast('设置失败：' + e2.message, false); });
    });
  });
  bodyEl.querySelectorAll('[data-inspect]').forEach(function(b){
    b.addEventListener('click', function(e){ e.stopPropagation(); healthFlow(b.dataset.inspect); });
  });
  var q = function(sel){ return bodyEl.querySelector(sel); };
  if (q('#wd-export')) q('#wd-export').addEventListener('click', exportFlow);
  if (q('#wd-import')) q('#wd-import').addEventListener('click', importFlow);
}

/* ---------------- 账号详情（点卡片进入的二级页） ---------------- */
function backToList(){ state.detailUid = null; renderTab(); }

function renderDetail(uid) {
  if (state.tab !== 'accounts' || state.detailUid !== uid) return;
  var q = function(sel){ return bodyEl.querySelector(sel); };
  var a = state.accounts.filter(function(x){ return x.id === uid; })[0];
  if (!a) { state.detailUid = null; return renderTab(); }
  var g = null;
  if (state.growth && state.growth.accounts) g = state.growth.accounts.filter(function(x){ return x.uid === uid; })[0] || null;
  var kc = null;
  if (state.keep && state.keep.counts) kc = state.keep.counts.filter(function(x){ return x.uid === uid; })[0] || null;
  var missingG = !state.growth, missingK = !state.keep;

  // -- 头部：返回 + 昵称 + 状态 --
  var stTag = a.health === 'auth_failed' ? '<span class="tag t-err">令牌失效</span>'
    : a.health === 'no_backup' ? '<span class="tag t-err">备份缺失</span>'
    : a.health === 'unknown' ? '<span class="tag t-gray">待巡检</span>'
    : '<span class="tag t-ok">健康</span>';
  var head = '<div class="dh"><button class="bk" id="wd-back" data-tip="返回账号列表">' + ICONS.back + '</button><span class="dt">' + esc(a.nickname) + '</span>' + stTag +
    (a.isCurrent ? '<span class="tag t-cur">当前</span>' : '') + (a.sticky ? '<span class="tag t-gray">sticky</span>' : '') +
    (a.enabled === false ? '<span class="tag t-gray">停用</span>' : '') + '</div>';

  // -- 概览：积分 + 今日签到 + 会话数（mini stat 卡） --
  var cr = a.credits;
  var crShow = a.creditUnlimited ? null : (typeof a.clientCredits === 'number' ? a.clientCredits : cr);
  var trialNote = !a.creditUnlimited && (a.trialCredits || 0) > 0
    ? '<div class="hint" style="margin:1px 0 0" data-tip="个人体验版包不计入客户端「积分余额」，与客户端口径保持一致">另含体验版 ' + esc(String(a.trialCredits)) + ' 分</div>' : '';
  var ovCells = '';
  ovCells += '<div class="mc" style="flex:1.2"><div class="k">剩余积分</div><div class="v">' +
    (a.creditUnlimited ? '∞' : fmtCredits(crShow)) + '</div>' +
    trialNote +
    (a.checkinReward != null ? '<div class="hint" style="margin:1px 0 0">签到奖励 +' + esc(String(a.checkinReward)) + '</div>' : '') + '</div>';
  ovCells += '<div class="mc"><div class="k">今日签到</div><div class="v">' +
    (a.checkedIn ? '<span class="tag t-ok">已签' + (a.checkinReward != null ? ' +' + esc(String(a.checkinReward)) : '') + '</span>' : '<span class="tag t-gray">未签</span>') + '</div></div>';
  ovCells += '<div class="mc"><div class="k">会话数</div><div class="v">' +
    (kc ? esc(String(kc.sessions)) : (missingK ? '<span class="spin"></span>' : '—')) + '</div></div>';
  var overview = '<div class="mini">' + ovCells + '</div>' +
    '<div style="display:flex;align-items:center;gap:8px;margin:0 1px 12px">' +
    (a.health === 'auth_failed' ? '<span class="hint errc">令牌失效 · 请在客户端登录一次该账号以恢复</span>' : '<span class="hint">数据来自 daemon 巡检缓存（每 15 分钟自动刷新）</span>') +
    '<button class="btn ghost" id="wd-d-inspect" style="margin-left:auto">' + ICONS.pulse + ' 重新巡检</button></div>';

  // -- 积分包（先到期先用） --
  var segRows = (a.segments || []).map(function(s){
    var trialTag = s.trial ? ' <span class="tag t-gray">体验版</span>' : '';
    var soonTag = s.expiresAt && s.expiresAt > Date.now() && s.expiresAt - Date.now() <= 7 * 86400000 ? ' <span class="tag t-warn">7天内</span>' : '';
    return '<div class="kv"><span class="v" data-tip="' + esc(s.source) + '">' + esc(String(s.source || '资源包').slice(0, 30)) + trialTag + soonTag + '</span>' +
      '<span class="num">' + esc(String(s.remaining)) + '/' + esc(String(s.total)) + '</span>' +
      '<span class="num" style="color:var(--wt3);width:64px;text-align:right">到期 ' + esc(fmtDay(s.expiresAt) || '—') + '</span></div>';
  }).join('');
  var segsSec = '<div class="sh" style="margin:0 2px 8px">积分包 <span class="sub">先到期先用</span>' +
    (a.earliestExpiry ? '<span class="lk" id="wd-d-exp">最近 ' + esc(fmtDay(a.earliestExpiry)) + '</span>' : '') + '</div>' +
    '<div class="group">' + (segRows || '<div class="empty" style="padding:12px">无积分包（待巡检或已用尽）</div>') + '</div>';

  // -- 成长（连续 / 任务，来自 /api/growth） --
  var growthHtml;
  if (g) {
    var s2 = g.streak || {}, t2 = g.tasks || {};
    var gRows =
      '<div class="kv"><span class="k">连续活跃</span><span class="v num">' + (s2.days != null ? esc(String(s2.days)) + ' 天（本月 ' + esc(String(s2.monthTotal != null ? s2.monthTotal : '—')) + ' 天）' : '<span class="errc">' + esc(s2.error || '—') + '</span>') + '</span></div>' +
      (s2.nextTier ? '<div class="kv"><span class="k">下一档位</span><span class="v num">' + esc(s2.nextTier) + ' 还差 ' + esc(String(s2.nextTierRemaining != null ? s2.nextTierRemaining : '—')) + ' 天' + (s2.makeupCards ? ' · 补签卡 ' + esc(String(s2.makeupCards)) : '') + '</span></div>' : '') +
      (t2.total != null ? '<div class="kv"><span class="k">成长任务</span><span class="v num">' + esc(String(t2.completed || 0)) + '/' + esc(String(t2.total)) + ' 完成' + (t2.claimable > 0 ? ' · <span class="okc">可领 ' + esc(String(t2.claimable)) + '</span>' : '') + (t2.creditSum ? ' · 奖励 ' + esc(String(t2.creditSum)) + ' 分' : '') + '</span></div>' : '<div class="kv"><span class="k">成长任务</span><span class="v">' + esc(t2.error || '—') + '</span></div>');
    growthHtml = '<div class="group">' + gRows + '</div>';
  } else {
    growthHtml = '<div class="group"><div class="empty" style="padding:12px">' + (missingG ? '<span class="spin"></span> 查询成长数据…' : '暂无成长数据') + '</div></div>';
  }

  // -- 账号信息 --
  var infoRows =
    '<div class="kv"><span class="k">账号 uid</span><span class="v num" data-tip="' + esc(a.uid) + '">' + esc(maskUid(a.uid)) + '</span></div>' +
    '<div class="kv"><span class="k">手机</span><span class="v num">' + esc(a.uin ? maskUin(a.uin) : '—') + '</span></div>' +
    '<div class="kv"><span class="k">加入号池</span><span class="v num">' + esc(fmtTime(a.firstSeen)) + '</span></div>' +
    '<div class="kv"><span class="k">最近备份</span><span class="v num">' + esc(fmtTime(a.lastSeen)) + '</span></div>' +
    '<div class="kv"><span class="k">应用级凭据</span><span class="v">' + (a.hasAppAuth ? '<span class="tag t-ok">已有</span>' : '<span class="tag t-gray">缺失（切换时自动转换）</span>') + '</span></div>' +
    '<div class="kv"><span class="k">扩展层备份</span><span class="v">' + (a.hasExtAuth ? '<span class="tag t-ok">已有</span>' : '<span class="tag t-gray">仅应用级</span>') + '</span></div>' +
    '<div class="kv"><span class="k">备注</span><span class="v"><input id="wd-d-note" value="' + esc(a.note || '') + '" placeholder="备注（仅本机 meta）"></span>' +
    '<button class="btn ghost" id="wd-d-note-save">保存</button></div>';

  // -- 操作 --
  var ops = '<div class="group">';
  var detailNeedLogin = a.health === 'auth_failed' && !a.missing;
  if (!a.isCurrent && !a.missing) ops += detailNeedLogin
    ? '<div class="acc"><span class="am"><b>重新登录</b><span class="s">令牌已失效：切换到该账号后完成登录，自动备份入池</span></span><button class="btn sm" id="wd-d-relogin" style="background:var(--wo);color:#fff;border-color:transparent;font-weight:600">重新登录</button></div>'
    : '<div class="acc"><span class="am"><b>切换到该账号</b><span class="s">备份当前 → 写凭据 → 会话保留 → 生效</span></span><button class="btn pri sm" id="wd-d-switch">切换</button></div>';
  if (a.isCurrent && detailNeedLogin) ops += '<div class="acc"><span class="am"><b>去登录</b><span class="s">重启客户端进入登录页；登录后自动备份入池</span></span><button class="btn sm" id="wd-d-gologin" style="background:var(--wo);color:#fff;border-color:transparent;font-weight:600">去登录</button></div>';
  ops += '<div class="acc"><span class="am"><b>sticky 调度优先</b><span class="s">巡签与调度的优先账号</span></span><button class="btn ghost" id="wd-d-sticky">' + (a.sticky ? '取消' : '设为 sticky') + '</button></div>';
  ops += '<div class="acc"><span class="am"><b>' + (a.enabled === false ? '启用账号' : '停用账号') + '</b><span class="s">停用后调度器跳过该账号</span></span><button class="btn ghost" id="wd-d-enable">' + (a.enabled === false ? '启用' : '停用') + '</button></div>';
  ops += '<div class="acc"><span class="am"><b>跳过成长任务</b><span class="s">仅跳过签到以外的成长巡收/补缺，不影响切换与签到</span></span><button class="btn ghost" id="wd-d-skiptasks">' + (a.skipTasks ? '已跳过 · 点击恢复' : '未跳过 · 点击设置') + '</button></div>';
  if (!a.isCurrent) ops += '<div class="acc"><span class="am"><b>删除账号</b><span class="s">删除本机备份与元数据，不可恢复</span></span><button class="btn ghost" id="wd-d-del" style="color:var(--wr-t)">删除</button></div>';
  ops += '</div>';

  bodyEl.innerHTML = head + overview + segsSec +
    '<div class="sh" style="margin:13px 2px 8px">成长 <span class="sub">官方 API 直查</span><span class="lk" id="wd-d-growth-rl">刷新</span></div>' + growthHtml +
    '<div class="sh" style="margin:13px 2px 8px">账号信息</div><div class="group">' + infoRows + '</div>' +
    '<div class="sh" style="margin:13px 2px 8px">操作</div>' + ops;

  q('#wd-back').addEventListener('click', backToList);
  q('#wd-d-inspect').addEventListener('click', function(){ healthFlow(uid); });
  q('#wd-d-growth-rl').addEventListener('click', function(){
    loadGrowth(true).then(function(){ if (state.detailUid === uid) renderDetail(uid); });
  });
  if (q('#wd-d-switch')) q('#wd-d-switch').addEventListener('click', function(e){ e.stopPropagation(); switchFlow(uid, q('#wd-d-switch')); });
  if (q('#wd-d-relogin')) q('#wd-d-relogin').addEventListener('click', function(e){ e.stopPropagation(); switchFlow(uid, q('#wd-d-relogin'), { relogin: true }); });
  if (q('#wd-d-gologin')) q('#wd-d-gologin').addEventListener('click', function(e){ e.stopPropagation(); goLoginFlow(uid); });
  q('#wd-d-sticky').addEventListener('click', function(){
    api('/api/accounts/flags', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ id:uid, sticky:!a.sticky }) })
      .then(function(){ toast(!a.sticky ? '已设为 sticky' : '已取消 sticky', true); refresh(); })
      .catch(function(e){ toast('失败：' + e.message, false); });
  });
  q('#wd-d-skiptasks').addEventListener('click', function(){
    api('/api/accounts/skip-tasks', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ id:uid, skipTasks:a.skipTasks !== true }) })
      .then(function(){ toast(a.skipTasks ? '已恢复成长任务' : '已跳过成长任务', true); refresh(); if (state.detailUid === uid) renderDetail(uid); })
      .catch(function(e){ toast('失败：' + e.message, false); });
  });
  q('#wd-d-enable').addEventListener('click', function(){
    var doSet = function(){
      api('/api/accounts/flags', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ id:uid, enabled:a.enabled === false }) })
        .then(function(){ toast(a.enabled === false ? '已启用' : '已停用', true); refresh(); if (state.detailUid === uid) renderDetail(uid); })
        .catch(function(e){ toast('失败：' + e.message, false); });
    };
    if (a.enabled === false) return doSet(); // 启用无需确认
    if (localStorage.getItem('wd-skip-disable-confirm') === '1') return doSet(); // 勾选过「不再提示」
    var m = openModal('停用账号「' + esc(a.nickname) + '」',
      '<div class="hint">停用后调度器跳过该账号（不巡签、不参与调度），备份保留；随时可在此重新启用。</div>',
      '<div class="hint" style="margin-top:9px"><label style="display:flex;gap:6px;align-items:center"><input type="checkbox" id="wd-dis-skip">不再提示（可在设置页重置提示）</label></div>' +
      '<button class="btn" data-x>取消</button><button class="btn pri" id="wd-dis-go" style="background:var(--wo)">确认停用</button>');
    m.querySelector('[data-x]').addEventListener('click', closeModal);
    m.querySelector('#wd-dis-skip').addEventListener('change', function(){
      localStorage.setItem('wd-skip-disable-confirm', this.checked ? '1' : '0');
    });
    m.querySelector('#wd-dis-go').addEventListener('click', function(){ closeModal(); doSet(); });
  });
  var del = q('#wd-d-del');
  if (del) del.addEventListener('click', function(){
    var m = openModal('删除账号「' + esc(a.nickname) + '」',
      '<div class="hint">将删除本机备份（accounts/appauth）与元数据，<b class="errc">不可恢复</b>。当前登录账号不可删除。确定删除？</div>',
      '<button class="btn" data-x>取消</button><button class="btn pri" id="wd-del-go" style="background:var(--wr)">确认删除</button>');
    m.querySelector('[data-x]').addEventListener('click', closeModal);
    m.querySelector('#wd-del-go').addEventListener('click', function(){
      api('/api/accounts/delete', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ id:uid }) })
        .then(function(r){ closeModal(); toast(r.ok ? '已删除' : (r.error || '删除失败'), r.ok !== false); backToList(); refresh(); })
        .catch(function(e){ closeModal(); toast('删除失败：' + e.message, false); });
    });
  });
  q('#wd-d-note-save').addEventListener('click', function(){
    api('/api/accounts/note', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ id:uid, note:q('#wd-d-note').value.trim() }) })
      .then(function(){ toast('备注已保存', true); refresh(); })
      .catch(function(e){ toast('保存失败：' + e.message, false); });
  });

  // 惰性数据：成长 / 会话数就绪后原位刷新详情
  if (missingG) loadGrowth().then(function(){ if (state.detailUid === uid) renderDetail(uid); });
  if (missingK) loadKeep().then(function(){ if (state.detailUid === uid) renderDetail(uid); });
}

/* ---------------- 健康巡检（单账号：令牌 + 积分） ---------------- */
function healthFlow(id) {
  var a = state.accounts.filter(function(x){ return x.id === id; })[0];
  var m = openModal('健康巡检 · ' + esc(a ? a.nickname : String(id).slice(0, 8)),
    '<div id="wd-hi" class="hint"><span class="spin"></span> 正在巡检（令牌有效性 + 官方积分接口）…</div>',
    '<button class="btn" data-x>关闭</button>');
  m.querySelector('[data-x]').addEventListener('click', closeModal);
  api('/api/health?id=' + encodeURIComponent(id)).then(function(r){
    var segs = (r.segments || []).map(function(s){
      return '<div class="acc" style="border:none;padding:5px 2px"><span class="am"><b style="font-size:12px">' + esc(String(s.source || '资源包').slice(0, 22)) + '</b><span class="s num">到期 ' + esc(fmtDay(s.expiresAt) || '—') + '</span></span><span class="num" style="font-size:12px;font-weight:600">' + esc(String(s.remaining)) + '/' + esc(String(s.total)) + '</span></div>';
    }).join('');
    var st = r.status === 'ok' ? '<span class="badge b-ok"><i></i>健康</span>' : '<span class="badge b-err"><i></i>' + esc(r.reason || r.status) + '</span>';
    m.querySelector('#wd-hi').innerHTML =
      '<div style="display:flex;align-items:center;gap:8px;margin-bottom:10px">' + st +
      '<span class="hint" style="margin-left:auto">' + esc(fmtTime(r.checkedAt)) + '</span></div>' +
      (r.status === 'ok'
        ? '<div class="group">' + (r.creditUnlimited
            ? '<div class="acc" style="border:none;padding:6px 2px"><span class="am"><b>积分无限制</b></span></div>'
            : '<div class="acc" style="border:none;padding:6px 2px"><span class="am"><b>剩余积分</b></span><span class="num" style="font-size:14px;font-weight:700">' + fmtCredits(r.credits) + '</span></div>') +
            (r.earliestExpiry ? '<div class="acc" style="border:none;padding:6px 2px;border-top:1px solid var(--wline2)"><span class="am"><b>最近到期</b></span><span class="num" style="font-size:12px">' + esc(fmtDay(r.earliestExpiry)) + '</span></div>' : '') +
            (segs ? '<div style="border-top:1px solid var(--wline2);padding:6px 2px 2px"><div class="hint" style="margin-bottom:2px">积分包（先到期先用）</div>' + segs + '</div>' : '') + '</div>'
        : '<div class="hint">巡检未通过：' + esc(r.reason || r.status) + '</div>');
    refresh();
  }).catch(function(e){
    m.querySelector('#wd-hi').innerHTML = '<span class="errc">✗ 巡检失败：' + esc(e.message) + '</span>';
  });
}

/* ---------------- 号池加密导出/导入 ---------------- */
function exportFlow() {
  if (licLocked()) { licNudge('号池加密导出'); return; }
  var m = openModal('加密导出号池',
    '<div class="hint" style="margin-bottom:10px">将全部账号备份（含应用级凭据）打包为 AES-256-GCM 加密文件，写入指定目录（默认本机 <b>WorkDaddy/exports/</b>）。口令用于加密，不会保存——忘记将无法解密。</div>' +
    '<input id="wd-exp-dir" type="text" placeholder="保存目录（绝对路径，留空用默认 exports）" style="width:100%;padding:8px 10px;border:1px solid var(--wline);border-radius:9px;background:var(--wsoft);color:var(--wtext);font-size:13px;outline:none;margin-bottom:8px">' +
    '<input id="wd-exp-pw" type="password" placeholder="加密口令（≥6 位）" style="width:100%;padding:8px 10px;border:1px solid var(--wline);border-radius:9px;background:var(--wsoft);color:var(--wtext);font-size:13px;outline:none;margin-bottom:8px">' +
    '<div id="wd-exp-st" class="hint"></div>',
    '<button class="btn" data-x>取消</button><button class="btn pri" id="wd-exp-go">导出</button>');
  m.querySelector('[data-x]').addEventListener('click', closeModal);
  m.querySelector('#wd-exp-go').addEventListener('click', function(){
    var pw = m.querySelector('#wd-exp-pw').value;
    var dir = m.querySelector('#wd-exp-dir').value.trim();
    if (pw.length < 6) { m.querySelector('#wd-exp-st').innerHTML = '<span class="errc">口令至少 6 位</span>'; return; }
    var go = m.querySelector('#wd-exp-go'); go.disabled = true;
    m.querySelector('#wd-exp-st').innerHTML = '<span class="spin"></span> 加密导出中…';
    api('/api/export', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ passphrase:pw, dir:dir }) })
      .then(function(r){
        m.querySelector('#wd-exp-st').innerHTML = '<span class="okc" style="font-weight:600">✓ 已导出 ' + esc(String(r.accounts)) + ' 个账号</span><div class="hint" style="word-break:break-all">' + esc(r.file) + '</div>';
        m.querySelector('.bf').innerHTML = '<button class="btn pri" data-done>完成</button>';
        m.querySelector('[data-done]').addEventListener('click', closeModal);
      })
      .catch(function(e){ go.disabled = false; m.querySelector('#wd-exp-st').innerHTML = '<span class="errc">✗ ' + esc(e.message) + '</span>'; });
  });
}

function importFlow() {
  if (licLocked()) { licNudge('号池导入'); return; }
  var m = openModal('加密导入号池',
    '<div class="hint" style="margin-bottom:10px">选择 .wdpool 导出文件并输入原口令；同名且同字节的备份会跳过，当前登录不受影响。</div>' +
    '<div style="display:flex;align-items:center;gap:8px;margin-bottom:8px">' +
      '<button type="button" class="btn" id="wd-imp-pick">选择文件</button>' +
      '<span id="wd-imp-fname" style="min-width:0;flex:1;font-size:12px;color:var(--wt2);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">未选择文件</span>' +
      '<input id="wd-imp-file" type="file" accept=".wdpool,application/json" style="display:none">' +
    '</div>' +
    '<input id="wd-imp-pw" type="password" placeholder="解密口令" style="width:100%;padding:8px 10px;border:1px solid var(--wline);border-radius:9px;background:var(--wsoft);color:var(--wtext);font-size:13px;outline:none;margin-bottom:8px">' +
    '<div id="wd-imp-st" class="hint"></div>',
    '<button class="btn" data-x>取消</button><button class="btn pri" id="wd-imp-go" disabled>导入</button>');
  m.querySelector('[data-x]').addEventListener('click', closeModal);
  var impFile = m.querySelector('#wd-imp-file');
  var impName = m.querySelector('#wd-imp-fname');
  m.querySelector('#wd-imp-pick').addEventListener('click', function(){ impFile.click(); });
  impFile.addEventListener('change', function(){
    var f = this.files && this.files[0];
    impName.textContent = f ? f.name : '未选择文件';
    impName.style.color = f ? 'var(--wtext)' : 'var(--wt2)';
    m.querySelector('#wd-imp-go').disabled = !f;
  });
  m.querySelector('#wd-imp-go').addEventListener('click', function(){
    var f = m.querySelector('#wd-imp-file').files[0];
    var pw = m.querySelector('#wd-imp-pw').value;
    if (!f) return;
    var go = m.querySelector('#wd-imp-go'); go.disabled = true;
    m.querySelector('#wd-imp-st').innerHTML = '<span class="spin"></span> 读取并解密中…';
    var fr = new FileReader();
    fr.onload = function(){
      var envelope;
      try { envelope = JSON.parse(String(fr.result)); } catch (_) {
        go.disabled = false; m.querySelector('#wd-imp-st').innerHTML = '<span class="errc">✗ 不是有效的导出文件</span>'; return;
      }
      api('/api/import', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ passphrase:pw, envelope:envelope }) })
        .then(function(r){
          m.querySelector('#wd-imp-st').innerHTML = '<span class="okc" style="font-weight:600">✓ 导入完成：新增 ' + esc(String(r.imported)) + ' · 跳过 ' + esc(String(r.skipped)) + '</span>';
          m.querySelector('.bf').innerHTML = '<button class="btn pri" data-done>完成</button>';
          m.querySelector('[data-done]').addEventListener('click', function(){ closeModal(); refresh(); });
          toast('导入完成：+' + r.imported + ' 个账号');
        })
        .catch(function(e){ go.disabled = false; m.querySelector('#wd-imp-st').innerHTML = '<span class="errc">✗ ' + esc(e.message) + '</span>'; });
    };
    fr.onerror = function(){ go.disabled = false; m.querySelector('#wd-imp-st').innerHTML = '<span class="errc">✗ 文件读取失败</span>'; };
    fr.readAsText(f);
  });
}

// ---- 实例短标签：workbuddy-cn→CN · codebuddy-ai→CB·AI ----
function instShort(id){
  if (!id) return '本实例';
  var m = { 'workbuddy-cn':'CN', 'workbuddy-ai':'AI', 'codebuddy-cn':'CB·CN', 'codebuddy-ai':'CB·AI' };
  return m[id] || id.replace(/^.*-/, '').toUpperCase();
}
function loadFamily(){
  // 家族视图永远直连本地 daemon（/api/family 不允许被代理，见 family.proxy 的防递归拦截）
  var ep = state.epoch;
  return fetch(API + '/api/family', { headers: { 'X-WorkDaddy-Token': TOKEN } })
    .then(function(r){ return r.json(); })
    .then(function(d){ if (ep !== state.epoch) return; state.family = (d && d.ok !== false) ? d : { error: (d && d.error) || '家族状态获取失败' }; })
    .catch(function(e){ if (ep !== state.epoch) return; state.family = { error: e.message }; });
}
function updateInstChip(){
  var chip = root.querySelector('#wd-inst'); if (!chip) return;
  var self = (state.family && state.family.selfId) || null;
  var cur = state.instance;
  var label = cur ? instShort(cur) : (self ? instShort(self) : '实例');
  chip.innerHTML = '<span>' + esc(label) + '</span>' + ICONS.chev;
  chip.classList.toggle('ext', !!cur);
}
function toggleInstMenu(){
  var old = root.querySelector('.instmenu');
  var chipEl = root.querySelector('#wd-inst');
  if (old) { old.remove(); state.instMenuOpen = false; if (chipEl) chipEl.classList.remove('open'); return; }
  state.instMenuOpen = true;
  if (chipEl) chipEl.classList.add('open');
  var menu = document.createElement('div');
  menu.className = 'instmenu';
  menu.innerHTML = '<div style="padding:9px 12px;font-size:11px;color:var(--wt3)"><span class="spin"></span> 探测实例状态…</div>';
  root.appendChild(menu);
  // 定位：对齐胶囊左缘，并夹在视口内（避免右侧被裁切）
  var chip = root.querySelector('#wd-inst');
  var place = function(){
    if (!chip || !menu.isConnected) return;
    var r = chip.getBoundingClientRect();
    var w = menu.offsetWidth || 340, h = menu.offsetHeight || 200;
    var left = r.left - 8;
    if (left + w > window.innerWidth - 10) left = window.innerWidth - 10 - w;
    if (left < 10) left = 10;
    menu.style.left = left + 'px';
    var top = r.bottom + 6;
    if (top + h > window.innerHeight - 10) top = Math.max(10, r.top - h - 6);
    menu.style.top = top + 'px';
  };
  place();
  var render = function(){
    if (!state.instMenuOpen || !document.body.contains(menu)) return;
    var d = state.family;
    if (!d || d.error) { menu.innerHTML = '<div style="padding:10px 12px" class="hint">' + esc((d && d.error) || '家族状态获取失败（daemon 未连接？）') + '</div>'; return; }
    var rows = (d.instances || []).map(function(inst){
      var cur = (state.instance || d.selfId) === inst.id;
      var sub = inst.running ? ((inst.current || '未登录') + ' · ' + (inst.accounts || 0) + ' 账号') : (inst.installed ? '未运行' : '未安装');
      var btns = '';
      if (inst.installed && !cur) btns += '<button class="btn pri sm" data-imanage="' + inst.id + '">管理</button>'; // 未运行时点击会自动启动再切换
      if (!inst.running && inst.installed) btns += '<button class="btn ghost" data-istart="' + inst.id + '">启动</button>';
      if (inst.running && !inst.isSelf) btns += '<button class="btn ghost" data-istop="' + inst.id + '">停止</button>';
      if (inst.installed) btns += '<button class="btn ghost" data-iopen="' + inst.id + '" data-tip="拉起客户端（CDP）">客户端</button>';
      return '<div class="mi' + (cur ? ' cur' : '') + '"><span class="dot' + (inst.running ? ' on' : '') + '"></span>' +
        '<span class="nm">' + esc(inst.label) + '</span>' +
        '<span class="sub" title="' + esc(inst.id) + '">' + esc(sub) + '</span>' + btns + '</div>';
    }).join('');
    menu.innerHTML = '<div style="padding:8px 12px;font-size:11px;font-weight:600;color:var(--wt2)">WorkBuddy 家族</div>' +
      (rows || '<div class="hint" style="padding:10px 12px">无实例</div>') +
      '<div class="hint" style="padding:6px 12px 9px;border-top:1px solid var(--wline2)">「管理」后面板数据面切换到该实例；客户端内注入位置不变。</div>';
    menu.querySelectorAll('[data-imanage]').forEach(function(b){
      b.addEventListener('click', function(){ switchInstance(b.dataset.imanage, menu); });
    });
    menu.querySelectorAll('[data-istart]').forEach(function(b){
      b.addEventListener('click', function(){
        b.disabled = true; b.textContent = '启动中…';
        api('/api/family/start', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ id:b.dataset.istart }) })
          .then(function(){ toast('实例已启动', true); loadFamily().then(function(){ if (state.instMenuOpen) render(); }); })
          .catch(function(e){ b.disabled = false; b.textContent = '启动'; toast('启动失败：' + e.message, false); });
      });
    });
    menu.querySelectorAll('[data-istop]').forEach(function(b){
      b.addEventListener('click', function(){
        b.disabled = true; b.textContent = '停止中…';
        api('/api/family/stop', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ id:b.dataset.istop }) })
          .then(function(r){ toast(r.ok ? '实例已停止' : (r.error || '停止失败'), r.ok); loadFamily().then(function(){ if (state.instMenuOpen) render(); }); })
          .catch(function(e){ b.disabled = false; b.textContent = '停止'; toast('停止失败：' + e.message, false); });
      });
    });
    menu.querySelectorAll('[data-iopen]').forEach(function(b){
      b.addEventListener('click', function(){
        b.disabled = true;
        api('/api/family/open', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ id:b.dataset.iopen }) })
          .then(function(r){ toast(r.ok ? '客户端已就绪（CDP）' : (r.error || '失败'), r.ok); b.disabled = false; })
          .catch(function(e){ b.disabled = false; toast('失败：' + e.message, false); });
      });
    });
    place();
  };
  loadFamily().then(function(){ render(); place(); });
}
function switchInstance(id, menu){
  var self = (state.family && state.family.selfId) || null;
  var inst = (state.family && state.family.instances || []).filter(function(x){ return x.id === id; })[0];
  var go = function(){
    state.instance = (id === self) ? null : id;
    state.epoch++; // 请求代际 +1：旧实例的在途响应返回后按 epoch 丢弃，防止跨实例串数据
    // 各 Tab 缓存属于实例，全部失效
    state.accounts = []; state.current = null; state.loaded = false;
    state.keep = null; state.auto = null; state.growth = null; state.models = null; state.settings = null; state.detailUid = null; state.viewKey = null;
    state.freeQuota = null; state.freeQuotaTried = false; state.family = null; state.usage = null; state.system = null;
    if (menu) menu.remove();
    state.instMenuOpen = false;
    var chip2 = root.querySelector('#wd-inst');
    if (chip2) chip2.classList.remove('open');
    updateInstChip(); refresh(); renderTab();
    toast('已切换管理：' + instShort(id) + (state.instance ? '（经代理）' : ''), true);
  };
  if (inst && !inst.running) {
    toast('实例未运行，正在启动…', true);
    api('/api/family/start', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ id:id }) })
      .then(go)
      .catch(function(e){ toast('启动失败：' + e.message, false); });
  } else go();
}

