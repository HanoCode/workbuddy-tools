/* panel/src/10-models-oauth.js · 注入面板片段（由 panel/panel.js 按序拼入同一 IIFE） */
/* ---------------- 模型 Tab：供应商管理（provider → 多模型 → 官方 models.json） ---------------- */
function loadModels() {
  var ep = state.epoch;
  return api('/api/models').then(function(d){ if (ep !== state.epoch) return; state.models = d; })
    .catch(function(e){ if (ep !== state.epoch) return; state.models = { error: e.message }; });
}
// 限时免费额度卡片（只读，服务端 percent 为已用百分比；剩余 = 100 - percent）
// 限时免费额度：默认折叠为一行摘要（账号数/最低剩余/最近重置 + 刷新 + 展开），
// 展开才渲染按账号明细——供应商管理是本页主角，账号多时不能被额度区把「添加供应商」挤下屏
function renderModels() {
  if (state.tab !== 'models') return;
  if (state.models && state.models.error) { renderLoadError(state.models.error, function(){ state.models = null; loadModels().then(renderModels); }); return; }
  if (!state.models) {
    bodyEl.innerHTML = '<div class="empty"><span class="spin"></span> <div style="margin-top:8px">读取模型列表…</div></div>';
    loadModels().then(renderModels); return;
  }
  var d = state.models;
  var provs = d.providers || [];
  var rows = provs.map(function(p){
    var chips = (p.models || []).slice(0, 8).map(function(mm){ return '<span class="tag t-blue">' + esc(mm) + '</span>'; }).join('');
    var more = (p.models || []).length > 8 ? '<span class="hint num" style="align-self:center">+' + esc(String((p.models || []).length - 8)) + '</span>' : '';
    var inj = p.inject !== false;
    var injN = (p.written || []).length;
    var badge = p.auth
      ? '<span class="tag ' + (p.auth.lapsed ? 't-err' : 't-ok') + '" data-tip="厂商登录账号' + (p.auth.lapsed ? '（令牌已失效，请重新登录）' : '') + '">' + (p.auth.lapsed ? '登录失效' : '已登录') + (p.auth.account ? ' · ' + esc(p.auth.account) : '') + '</span>'
      : '';
    var injBadge = inj && injN
      ? '<span class="tag t-ok" data-tip="已写入官方 models.json 的条目数（客户端热加载）">已注入 ' + esc(String(injN)) + '</span>'
      : '<span class="tag t-gray">未注入</span>';
    return '<div class="pblock">' +
      '<div class="acc" style="border-bottom:none"><span class="am"><b>' + esc(p.name) + '</b>' + badge + injBadge +
      '<span class="s num" style="font-size:10.5px">' + esc(String(p.baseUrl).slice(0, 44)) + (p.hasKey ? ' · <span style="display:inline-flex;vertical-align:-2px" data-tip="' + (p.gateway ? '网关密钥' : '已配置 API 密钥') + '">' + ICONS.key + '</span>' : '') + '</span></span>' +
      '<span class="ac-ops">' + (p.auth ? '<button class="btn ghost" data-prelogin="' + esc(p.pid) + '"' + (p.auth.lapsed ? ' style="color:var(--wo-t)"' : '') + '>重登</button>' : '') + '<button class="btn ghost" data-pinject="' + esc(p.pid) + '" data-next="' + (inj ? '0' : '1') + '">' + (inj ? '移出' : '注入') + '</button>' +
      '<button class="btn ghost" data-ptest="' + esc(p.pid) + '">测试</button>' +
      '<button class="btn ghost" data-pedit="' + esc(p.pid) + '">编辑</button>' +
      '<button class="btn ghost" data-pdel="' + esc(p.pid) + '" style="color:var(--wr-t)">删除</button></span></div>' +
      '<div style="padding:7px 10px 9px;display:flex;flex-wrap:wrap;gap:4px">' + chips + more + '</div></div>';
  }).join('');
  var official = '<div class="group" style="margin-top:12px"><div class="acc" id="wd-official-toggle" style="cursor:pointer">' +
    '<span class="am"><b>官方内置模型</b><span class="s num">' + esc(String(d.officialCount)) + ' 项 · 只读</span></span>' +
    '<span class="hint num" style="display:inline-flex;align-items:center;gap:3px">' + (state.officialOpen ? '收起 <span style="display:inline-flex;width:11px;height:11px;transform:rotate(180deg)">' + ICONS.chev + '</span>' : '展开 <span style="display:inline-flex;width:11px;height:11px">' + ICONS.chev + '</span>') + '</span></div>' +
    (state.officialOpen ? '<div style="padding:4px 10px 10px;max-height:170px;overflow-y:auto">' +
      (d.officialPreview || []).map(function(m2){
        return '<div class="kv" style="padding:3px 0"><span class="v" data-tip="' + esc(m2.id) + '">' + esc(m2.name || m2.id) + '</span><span class="hint num" style="flex:none">' + esc(m2.vendor || '官方') + '</span></div>';
      }).join('') +
      ((d.officialCount > (d.officialPreview || []).length) ? '<div class="hint" style="padding:4px 0">…共 ' + esc(String(d.officialCount)) + ' 项</div>' : '') + '</div>' : '') +
    '</div>';
  bodyEl.innerHTML =
    '<div class="sec-h"><span class="sec-t">供应商 <b class="num">' + esc(String(provs.length)) + '</b></span><i class="sep"></i>' +
    '<span class="sec-t">模型 <b class="num">' + esc(String(provs.reduce(function(n, p){ return n + (p.models || []).length; }, 0))) + '</b></span>' +
    '<span class="sec-a"><button class="btn ghost" id="wd-p-add">' + ICONS.plus + '添加供应商</button></span></div>' +
    (rows || '<div class="hint" style="margin:2px 2px 12px">尚未添加自定义供应商。点「添加供应商」：订阅类厂商选 tile 直接登录；密钥类选预设 → 填 key → 「获取模型」勾选 → 保存写入官方 models.json（客户端<b>自动热加载</b>）。</div>') +
    (rows ? '<div style="height:10px"></div>' : '') + official;

  var add = bodyEl.querySelector('#wd-p-add');
  if (add) add.addEventListener('click', function(){ addProviderPicker(); });
  bodyEl.querySelectorAll('[data-prelogin]').forEach(function(btn){
    btn.addEventListener('click', function(){
      var p = (state.models.providers || []).filter(function(x){ return x.pid === btn.dataset.prelogin; })[0];
      if (p && p.auth) oauthVendorModal(p.auth.vendor);
    });
  });
  bodyEl.querySelectorAll('[data-pinject]').forEach(function(btn){
    btn.addEventListener('click', function(){
      var next = btn.dataset.next === '1';
      btn.disabled = true; btn.textContent = '…';
      api('/api/models/inject', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ pid:btn.dataset.pinject, inject:next }) })
        .then(function(){
          toast(next ? '已注入官方 models.json（客户端热加载）' : '已移出官方 models.json（台账保留）', true);
          state.models = null;
          loadModels().then(function(){ if (state.tab === 'models') renderModels(); });
        })
        .catch(function(e){ btn.disabled = false; btn.textContent = next ? '注入' : '移出'; toast('操作失败：' + e.message, false); });
    });
  });
  var tg = bodyEl.querySelector('#wd-official-toggle');
  if (tg) tg.addEventListener('click', function(){ state.officialOpen = !state.officialOpen; renderModels(); });
  bodyEl.querySelectorAll('[data-ptest]').forEach(function(btn){
    btn.addEventListener('click', function(){
      btn.disabled = true; btn.textContent = '…';
      api('/api/models/test', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ pid:btn.dataset.ptest }) })
        .then(function(r){
          btn.disabled = false; btn.textContent = '测试';
          if (!r.results) { toast(r.error || '测试失败', false); return; }
          var ok = r.results.filter(function(x){ return x.ok; }).length;
          var bad = r.results.filter(function(x){ return !x.ok; });
          var msg = '连通 ' + ok + '/' + r.total + '：' + r.results.slice(0, 3).map(function(x){ return x.model + (x.ok ? ' ✓' + x.ms + 'ms' : ' ✗'); }).join(' · ') + (r.results.length > 3 ? ' …' : '');
          toast(msg, ok > 0 && bad.length === 0);
          if (bad.length) toast('失败 ' + bad.length + ' 个模型：' + String((bad[0] && bad[0].error) || '').slice(0, 80), false); // 不再向宿主页面 console 打调试信息
        })
        .catch(function(e){ btn.disabled = false; btn.textContent = '测试'; toast('测试失败：' + e.message, false); });
    });
  });
  bodyEl.querySelectorAll('[data-pedit]').forEach(function(btn){
    btn.addEventListener('click', function(){
      var p = (state.models.providers || []).filter(function(x){ return x.pid === btn.dataset.pedit; })[0];
      if (p) providerModal(p);
    });
  });
  bodyEl.querySelectorAll('[data-pdel]').forEach(function(btn){
    btn.addEventListener('click', function(){
      var pname = (state.models.providers || []).filter(function(x){ return x.pid === btn.dataset.pdel; })[0];
      var m = openModal('删除供应商「' + esc(pname ? pname.name : btn.dataset.pdel) + '」',
        '<div class="hint">将从官方 models.json 回收其全部模型条目；台账中的密钥一并删除。</div>',
        '<button class="btn" data-x>取消</button><button class="btn pri" id="wd-pdel-go" style="background:var(--wr)">确认删除</button>');
      m.querySelector('[data-x]').addEventListener('click', closeModal);
      m.querySelector('#wd-pdel-go').addEventListener('click', function(){
        api('/api/models/delete', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ pid:btn.dataset.pdel }) })
          .then(function(){ closeModal(); toast('已删除供应商', true); state.models = null; renderModels(); })
          .catch(function(e){ closeModal(); toast('删除失败：' + e.message, false); });
      });
    });
  });
}

// 统一添加入口（magpie 的 add sheet 范式）：订阅登录 tile 与密钥预设 tile 同一网格，
// 搜索过滤；点订阅 tile → 登录流程（自动开始），点预设 tile → 已套用预设的表单
function addProviderPicker() {
  var oauth = (state.models && state.models.oauthVendors) || [];
  var presets = (state.models && state.models.presets) || [];
  if (!oauth.length && !presets.length) { toast('暂无可用厂商', false); return; }
  var tiles = [{ kind: 'custom', id: '__custom', name: '自定义供应商', tag: '全部手填', cls: 't-blue', desc: '任意 OpenAI 兼容端点：名称 / Base URL / 密钥全部手动填写' }]
    .concat(oauth.map(function(v){
      return { kind: 'oauth', id: v.id, name: v.name, tag: v.mode === 'authcode' ? '授权码登录' : (v.mode === 'device' ? '设备码登录' : '粘贴令牌'), cls: v.mode === 'device' && !v.gateway ? 't-ok' : 't-blue', desc: v.desc || '' };
    }))
    .concat(presets.map(function(p){
      return { kind: 'preset', id: p.id, name: p.name, tag: 'API 密钥', cls: 't-gray', desc: p.hint || '' };
    }));
  var m = openModal('添加供应商',
    '<input id="wd-ap-q" class="lic-inp" placeholder="搜索厂商…" style="width:100%;margin-bottom:8px">' +
    '<div id="wd-ap-grid" class="vgrid" style="max-height:260px"></div>' +
    '<div id="wd-ap-desc" class="hint" style="margin:8px 2px 0;min-height:16px"></div>',
    '<button class="btn" data-x>取消</button>');
  m.querySelector('[data-x]').addEventListener('click', closeModal);
  var grid = m.querySelector('#wd-ap-grid');
  var descEl = m.querySelector('#wd-ap-desc');
  var draw = function(q){
    q = String(q || '').toLowerCase();
    var items = tiles.filter(function(t){ return !q || t.name.toLowerCase().indexOf(q) !== -1; });
    grid.innerHTML = items.map(function(t){
      return '<span class="vtile" data-kind="' + t.kind + '" data-id="' + esc(t.id) + '"><b>' + esc(t.name) + '</b><span class="tag ' + t.cls + '">' + esc(t.tag) + '</span></span>';
    }).join('') + (!items.length ? '<span class="hint" style="grid-column:1/-1">没有匹配的厂商</span>' : '');
    grid.querySelectorAll('.vtile').forEach(function(el){
      el.addEventListener('click', function(){
        var t = tiles.filter(function(x){ return x.kind === el.dataset.kind && x.id === el.dataset.id; })[0];
        if (!t) return;
        closeModal();
        if (t.kind === 'oauth') oauthVendorModal(t.id, true);
        else providerModal(null, t.kind === 'preset' ? t.id : undefined);
      });
    });
  };
  draw('');
  m.querySelector('#wd-ap-q').addEventListener('input', function(){ draw(this.value); });
}

// 供应商新增/编辑表单（参考 Magpie：预设芯片 → 名称/BaseURL/密钥(显隐) → 获取模型勾选 → 测试 → 注入开关）
function providerModal(p, presetId) {
  var isEdit = !!p;
  var presets = (state.models && state.models.presets) || [];
  var fetched = []; // 「获取模型」拉到的完整目录 → 芯片勾选写回输入框
  var selPresetId = presetId || (isEdit && p.gateway && p.protocol === 'anthropic' ? 'anthropic' : null); // 网关型预设（协议转换）选中态
  var m = openModal(isEdit ? '编辑供应商 · ' + esc(p.name) : '新增供应商',
    (presets.length ? '<input id="wd-p-q" class="lic-inp" placeholder="搜索厂商预设…" style="width:100%;margin:2px 0 6px"><div class="preset-grid" id="wd-p-grid" style="max-height:92px;overflow-y:auto"></div>' : '') +
    '<div class="frow"><label>名称</label><input id="wd-p-name" placeholder="例如 DeepSeek" value="' + esc(isEdit ? p.name : '') + '"></div>' +
    '<div class="frow"><label>Base URL</label><input id="wd-p-url" placeholder="https://…/v1" value="' + esc(isEdit ? p.baseUrl : '') + '"></div>' +
    '<div class="frow"><label>API 密钥</label><input id="wd-p-key" type="password" placeholder="' + (isEdit && p.hasKey ? '已保存 · 留空沿用' : '可留空') + '">' +
    '<label class="eye"><input type="checkbox" id="wd-p-eye">显示</label></div>' +
    '<div class="frow"><label>模型</label><input id="wd-p-models" placeholder="模型 ID，逗号分隔 · 例如 glm-4.7, deepseek-chat" value="' + esc(isEdit ? (p.models || []).join(', ') : '') + '"></div>' +
    '<div class="frow"><label></label><span class="rowbtns"><button class="btn ghost" id="wd-p-fetch">获取模型</button><button class="btn ghost" id="wd-p-test">测试模型</button></span></div>' +
    '<div id="wd-p-mbox" class="mbox" style="display:none"></div>' +
    '<div class="frow"><label>能力</label><span style="display:flex;gap:12px;font-size:11.5px;color:var(--wt2)">' +
    '<label style="display:flex;gap:4px;align-items:center"><input type="checkbox" id="wd-p-img"' + (isEdit && p.capabilities && p.capabilities.images ? ' checked' : '') + '>图像</label>' +
    '<label style="display:flex;gap:4px;align-items:center"><input type="checkbox" id="wd-p-re"' + (!isEdit || !p.capabilities || p.capabilities.reasoning !== false ? ' checked' : '') + '>推理</label>' +
    '<label style="display:flex;gap:4px;align-items:center"><input type="checkbox" id="wd-p-tool"' + (!isEdit || !p.capabilities || p.capabilities.toolCall !== false ? ' checked' : '') + '>工具</label></span></div>' +
    '<div class="frow"><label>注入</label><label style="display:flex;gap:6px;align-items:center;font-size:11.5px;color:var(--wt2)"><input type="checkbox" id="wd-p-inject"' + (!isEdit || p.inject !== false ? ' checked' : '') + '>写入官方 models.json（热加载）</label></div>' +
    '<div id="wd-p-st" class="hint" style="margin-top:6px;min-height:16px;word-break:break-all"></div>',
    '<button class="btn" data-x>取消</button><button class="btn pri" id="wd-p-go">' + (isEdit ? '保存' : '添加') + '</button>');
  m.querySelector('[data-x]').addEventListener('click', closeModal);
  var st = function(){ return m.querySelector('#wd-p-st'); };
  m.querySelector('#wd-p-eye').addEventListener('change', function(){
    m.querySelector('#wd-p-key').type = this.checked ? 'text' : 'password';
  });
  // 预设芯片：搜索过滤 + 一键填名称/端点/建议模型（预设不锁定任何字段，均可改）
  var drawPresets = function(q){
    var grid = m.querySelector('#wd-p-grid');
    if (!grid) return;
    q = String(q || '').toLowerCase();
    var items = presets.filter(function(p){ return !q || (p.name + ' ' + p.id).toLowerCase().indexOf(q) !== -1; });
    grid.innerHTML = items.map(function(pr){ return '<span class="pchip' + (pr.id === selPresetId ? ' on' : '') + '" data-preset="' + esc(pr.id) + '">' + esc(pr.name) + '</span>'; }).join('') + (!items.length ? '<span class="hint">没有匹配的预设</span>' : '');
    grid.querySelectorAll('[data-preset]').forEach(function(ch){
      ch.addEventListener('click', function(){
        var pr = presets.filter(function(x){ return x.id === ch.dataset.preset; })[0];
        if (!pr) return;
        selPresetId = pr.id;
        grid.querySelectorAll('.pchip').forEach(function(x){ x.classList.toggle('on', x.dataset.preset === selPresetId); });
        applyPreset(pr);
      });
    });
  };
  drawPresets('');
  var applyPreset = function(pr){
    if (!pr) return;
    m.querySelector('#wd-p-name').value = pr.name;
    m.querySelector('#wd-p-url').value = pr.baseUrl;
    if (pr.models && pr.models.length) m.querySelector('#wd-p-models').value = pr.models.join(', ');
    st().innerHTML = pr.hint ? esc(pr.hint) : '';
  };
  if (selPresetId) applyPreset(presets.filter(function(x){ return x.id === selPresetId; })[0]);
  var pq = m.querySelector('#wd-p-q');
  if (pq) pq.addEventListener('input', function(){ drawPresets(this.value); });
  var syncModelsInput = function(){
    var on = [];
    m.querySelectorAll('#wd-p-mbox [data-mid]').forEach(function(c){ if (c.classList.contains('on')) on.push(c.dataset.mid); });
    var manual = m.querySelector('#wd-p-models').value.split(',').map(function(x){ return x.trim(); }).filter(Boolean).filter(function(x){ return fetched.indexOf(x) === -1; });
    m.querySelector('#wd-p-models').value = manual.concat(on).join(', ');
  };
  var renderMbox = function(){
    var box = m.querySelector('#wd-p-mbox');
    if (!fetched.length) { box.style.display = 'none'; box.innerHTML = ''; return; }
    var cur = {};
    m.querySelector('#wd-p-models').value.split(',').map(function(x){ return x.trim(); }).filter(Boolean).forEach(function(x){ cur[x] = true; });
    var shown = fetched.slice(0, 120);
    box.style.display = 'flex';
    box.innerHTML = '<div style="width:100%;display:flex;gap:8px;align-items:center;margin-bottom:2px"><span class="hint" style="font-size:10.5px">勾选要暴露的模型（' + esc(String(fetched.length)) + '）</span><span style="flex:1"></span><button class="btn ghost" id="wd-p-mall" style="padding:1px 7px;font-size:10px">全选</button><button class="btn ghost" id="wd-p-mnone" style="padding:1px 7px;font-size:10px">清空</button></div>' +
      shown.map(function(id){ return '<span class="mchip' + (cur[id] ? ' on' : '') + '" data-mid="' + esc(id) + '"><span>' + esc(id) + '</span></span>'; }).join('') +
      (fetched.length > shown.length ? '<span class="hint" style="align-self:center">…其余 ' + esc(String(fetched.length - shown.length)) + ' 个未展示（可手输）</span>' : '');
    box.querySelectorAll('[data-mid]').forEach(function(chp){
      chp.addEventListener('click', function(){ chp.classList.toggle('on'); syncModelsInput(); });
    });
    var mall = box.querySelector('#wd-p-mall'), mnone = box.querySelector('#wd-p-mnone');
    if (mall) mall.addEventListener('click', function(){ box.querySelectorAll('[data-mid]').forEach(function(c){ c.classList.add('on'); }); syncModelsInput(); });
    if (mnone) mnone.addEventListener('click', function(){ box.querySelectorAll('[data-mid]').forEach(function(c){ c.classList.remove('on'); }); syncModelsInput(); });
  };
  var form = function(){
    return {
      pid: isEdit ? p.pid : undefined,
      name: m.querySelector('#wd-p-name').value.trim(),
      baseUrl: m.querySelector('#wd-p-url').value.trim(),
      apiKey: m.querySelector('#wd-p-key').value.trim(),
      models: m.querySelector('#wd-p-models').value,
      supportsImages: m.querySelector('#wd-p-img').checked,
      supportsReasoning: m.querySelector('#wd-p-re').checked,
      supportsToolCall: m.querySelector('#wd-p-tool').checked,
      inject: m.querySelector('#wd-p-inject').checked,
    };
  };
  m.querySelector('#wd-p-fetch').addEventListener('click', function(){
    var f = form(); var stEl = st();
    if (!/^https?:\/\//i.test(f.baseUrl)) { stEl.innerHTML = '<span class="errc">Base URL 需以 http(s):// 开头</span>'; return; }
    stEl.innerHTML = '<span class="spin"></span> 拉取模型列表…';
    api('/api/models/fetch', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ url:f.baseUrl, apiKey:f.apiKey }) })
      .then(function(r){
        if (r.ok && r.models && r.models.length) {
          fetched = r.models;
          // 保留手输的、不在目录里的项；勾选态默认 = 当前输入框已有项
          var manual = m.querySelector('#wd-p-models').value.split(',').map(function(x){ return x.trim(); }).filter(Boolean).filter(function(x){ return fetched.indexOf(x) === -1; });
          m.querySelector('#wd-p-models').value = manual.join(', ');
          renderMbox();
          stEl.innerHTML = '<span class="okc">✓ 获取到 ' + esc(String(r.models.length)) + ' 个模型，请在下方勾选</span>';
        } else { stEl.innerHTML = '<span class="errc">✗ ' + esc(r.error || '未获取到模型') + '</span>'; }
      })
      .catch(function(e){ stEl.innerHTML = '<span class="errc">✗ ' + esc(e.message) + '</span>'; });
  });
  m.querySelector('#wd-p-test').addEventListener('click', function(){
    var f = form(); var stEl = st(); var btn = m.querySelector('#wd-p-test');
    var ids = f.models.split(',').map(function(s){ return s.trim(); }).filter(Boolean).slice(0, 12);
    if (!/^https?:\/\//i.test(f.baseUrl)) { stEl.innerHTML = '<span class="errc">Base URL 需以 http(s):// 开头</span>'; return; }
    if (!ids.length) { stEl.innerHTML = '<span class="errc">先填写或获取模型 ID</span>'; return; }
    btn.disabled = true; stEl.innerHTML = '<span class="spin"></span> 逐模型测试中（最多 12 个）…';
    api('/api/models/test', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ url:f.baseUrl, apiKey:f.apiKey, models:ids }) })
      .then(function(r){
        btn.disabled = false;
        stEl.innerHTML = r.results ? r.results.map(function(x){
          return '<div>' + (x.ok ? '<span class="okc">✓ ' + esc(x.model) + ' · ' + esc(String(x.ms)) + 'ms</span>' : '<span class="errc">✗ ' + esc(x.model) + ' · ' + esc(x.error || '失败') + '</span>') + '</div>';
        }).join('') : '<span class="errc">✗ ' + esc(r.error || '失败') + '</span>';
      })
      .catch(function(e){ btn.disabled = false; stEl.innerHTML = '<span class="errc">✗ ' + esc(e.message) + '</span>'; });
  });
  m.querySelector('#wd-p-go').addEventListener('click', function(){
    var f = form(); var stEl = st(); var btn = m.querySelector('#wd-p-go');
    var payload = f;
    var sel = presets.filter(function(x){ return x.id === selPresetId; })[0];
    if (sel && sel.gateway) {
      // 网关型预设（协议转换）：密钥字段=上游厂商 key（auth.token 存本地台账），条目自动用随机网关 key
      if (f.apiKey || !isEdit) {
        if (!f.apiKey) { stEl.innerHTML = '<span class="errc">该预设经本地网关做协议转换，需填上游 API 密钥</span>'; return; }
        payload = {
          pid: f.pid, name: f.name, baseUrl: sel.baseUrl, models: f.models,
          supportsImages: f.supportsImages, supportsReasoning: f.supportsReasoning, supportsToolCall: f.supportsToolCall,
          inject: f.inject,
          gateway: true, protocol: sel.protocol || 'anthropic',
          auth: { type: 'token', vendor: sel.id, accessToken: f.apiKey },
        };
      } // 编辑且密钥留空：沿用台账里的旧 key（不带 auth 字段即可）
    }
    stEl.innerHTML = '<span class="spin"></span> 写入中…';
    btn.disabled = true;
    api('/api/models/add', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(payload) })
      .then(function(r){
        stEl.innerHTML = '<span class="okc">✓ ' + esc(r.note || '已保存') + '</span>';
        state.models = null;
        toast(r.injected === false ? '供应商已保存（未注入）' : '供应商已保存，客户端热加载后可见', true);
        setTimeout(function(){ closeModal(); if (state.tab === 'models') renderModels(); }, 900);
      })
      .catch(function(e){ btn.disabled = false; stEl.innerHTML = '<span class="errc">✗ ' + esc(e.message) + '</span>'; });
  });
}

// 厂商登录弹窗（device code 授权 + 手贴令牌兜底；登录成功自动建网关型供应商并注入）
function oauthVendorModal(preselect, autostart) {
  var vendors = (state.models && state.models.oauthVendors) || [];
  if (!vendors.length) { toast('当前没有可登录的厂商', false); return; }
  var cur = (preselect && vendors.some(function(v){ return v.id === preselect; })) ? preselect : vendors[0].id;
  var m = openModal('登录模型厂商',
    (vendors.length > 4 ? '<input id="wd-ov-q" class="lic-inp" placeholder="搜索厂商…" style="width:100%;margin-bottom:8px">' : '') +
    '<div id="wd-ov-grid" class="vgrid"></div>' +
    '<div id="wd-ov-desc" class="hint" style="margin:8px 2px 0"></div>' +
    '<div id="wd-ov-main"></div>',
    '<button class="btn" data-x>取消</button><button class="btn pri" id="wd-ov-go">开始登录</button>');
  m.querySelector('[data-x]').addEventListener('click', closeModal);
  var timer = null;
  var main = m.querySelector('#wd-ov-main');
  var grid = m.querySelector('#wd-ov-grid');
  var drawGrid = function(q){
    q = String(q || '').toLowerCase();
    var items = vendors.filter(function(v){ return !q || v.name.toLowerCase().indexOf(q) !== -1; });
    grid.innerHTML = items.map(function(v){
      return '<span class="vtile' + (v.id === cur ? ' on' : '') + '" data-ov="' + esc(v.id) + '"><b>' + esc(v.name) + '</b><span class="tag ' + (v.gateway ? 't-blue' : 't-ok') + '">' + (v.gateway ? '网关透传' : '免费直连') + '</span></span>';
    }).join('') + (!items.length ? '<span class="hint" style="grid-column:1/-1">没有匹配的厂商</span>' : '');
    grid.querySelectorAll('[data-ov]').forEach(function(t){
      t.addEventListener('click', function(){ cur = t.dataset.ov; drawGrid(q); drawDesc(); });
    });
  };
  var drawDesc = function(){
    var v = vendors.filter(function(x){ return x.id === cur; })[0] || {};
    m.querySelector('#wd-ov-desc').innerHTML = esc(v.desc || (v.gateway ? '经本地网关透传厂商后端。' : '直连厂商 OpenAI 兼容端点。'));
  };
  drawGrid(''); drawDesc();
  var qEl = m.querySelector('#wd-ov-q');
  if (qEl) qEl.addEventListener('input', function(){ cur = vendors.some(function(v){ return v.id === cur; }) ? cur : vendors[0].id; drawGrid(this.value); });
  var curVendor = function(){ return cur; };
  if (autostart) setTimeout(function(){ var go = m.querySelector('#wd-ov-go'); if (go && !go.disabled && go.style.display !== 'none') go.click(); }, 150);
  var ovDone = function(pr){
    if (timer) clearInterval(timer);
    main.innerHTML = '<span class="okc" style="font-weight:600">✓ 登录成功' + (pr && pr.account ? '：' + esc(pr.account) : '') + '</span>' +
      '<div class="hint" style="margin-top:6px">已' + (pr && pr.updated ? '刷新该账号的登录令牌（就地更新）' : '创建供应商并注入模型') + '（客户端热加载）。模型在 WorkBuddy 对话框里按任务挑。</div>';
    m.querySelector('.bf').innerHTML = '<button class="btn pri" data-done>完成</button>';
    m.querySelector('[data-done]').addEventListener('click', function(){ closeModal(); state.models = null; if (state.tab === 'models') renderModels(); });
    toast('厂商登录成功', true);
  };
  // 授权码通道 UI（Claude）：打开授权页 → 登录后从回调页复制 code#state → 粘贴提交换令牌
  var buildAuthcodeUI = function(r){
    main.innerHTML =
      '<div class="hint">点「打开授权页」登录 Claude；登录成功后浏览器跳到回调页，页面显示一段 <b>code#state</b>（或仅 code）——整段复制粘贴到下面。</div>' +
      '<div style="display:flex;gap:6px;justify-content:center;margin:8px 0">' +
      '<button class="btn ghost" id="wd-ov-open">打开授权页</button></div>' +
      '<div style="display:flex;gap:6px"><input id="wd-ov-code" class="lic-inp" placeholder="粘贴 code#state 或 code" style="flex:1"><button class="btn pri" id="wd-ov-exchange">提交</button></div>' +
      '<div id="wd-ov-st" class="hint" style="margin-top:10px;text-align:center">等待粘贴授权码…</div>';
    m.querySelector('.bf').innerHTML = '<button class="btn" data-x2>关闭</button>';
    m.querySelector('[data-x2]').addEventListener('click', function(){ if (timer) clearInterval(timer); closeModal(); });
    var stEl = m.querySelector('#wd-ov-st');
    m.querySelector('#wd-ov-open').addEventListener('click', function(){ try { window.open(r.verifyUrl, '_blank'); } catch (_) {} });
    m.querySelector('#wd-ov-exchange').addEventListener('click', function(){
      var code = m.querySelector('#wd-ov-code').value.trim();
      if (!code) { toast('先粘贴授权码', false); return; }
      stEl.innerHTML = '<span class="spin"></span> 换取令牌并创建供应商…';
      api('/api/models/oauth/exchange', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ loginId:r.loginId, code:code }) })
        .then(function(pl){ if (pl.status === 'success' || pl.pid) ovDone(pl); else stEl.innerHTML = '<span class="errc">✗ ' + esc(pl.error || '换取失败') + '</span>'; })
        .catch(function(e){ stEl.innerHTML = '<span class="errc">✗ ' + esc(e.message) + '</span>'; });
    });
  };
  m.querySelector('#wd-ov-go').addEventListener('click', function(){
    var btn = m.querySelector('#wd-ov-go');
    btn.disabled = true; btn.textContent = '…';
    api('/api/models/oauth/start', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ vendor:curVendor() }) })
      .then(function(r){
        btn.style.display = 'none';
        if (r.mode === 'authcode') { buildAuthcodeUI(r); return; }
        var vd = (state.models && state.models.oauthVendors || []).filter(function(v){ return v.id === r.vendor; })[0] || {};
        var pasteHtml = vd.paste
          ? '<div class="hint" style="margin-bottom:4px">已有令牌也可以直接粘贴（GitHub token，需含 Copilot 权限）：</div>' +
            '<div style="display:flex;gap:6px"><input id="wd-ov-paste" class="lic-inp" type="password" placeholder="ghp_… / gho_…" style="flex:1"><button class="btn ghost" id="wd-ov-pastego">提交</button></div>'
          : '';
        main.innerHTML =
          '<div class="hint">在浏览器打开 <b>' + esc(r.verifyUrl) + '</b> 并输入以下一次性代码：</div>' +
          '<div class="ucode">' + esc(r.userCode) + '</div>' +
          '<div style="display:flex;gap:6px;justify-content:center;margin-bottom:10px">' +
          '<button class="btn ghost" id="wd-ov-copy">复制代码</button>' +
          '<button class="btn ghost" id="wd-ov-open">打开授权页</button></div>' + pasteHtml +
          '<div id="wd-ov-st" class="hint" style="margin-top:10px;text-align:center"><span class="spin"></span> 等待授权（最长 9 分钟）…</div>';
        m.querySelector('.bf').innerHTML = '<button class="btn" data-x2>关闭</button>';
        m.querySelector('[data-x2]').addEventListener('click', function(){ if (timer) clearInterval(timer); closeModal(); });
        var stEl = m.querySelector('#wd-ov-st');
        m.querySelector('#wd-ov-copy').addEventListener('click', function(){ copyText(r.userCode); toast('已复制：' + r.userCode, true); });
        m.querySelector('#wd-ov-open').addEventListener('click', function(){ try { window.open(r.verifyUrl, '_blank'); } catch (_) {} });
        var pastego = m.querySelector('#wd-ov-pastego');
        if (pastego) pastego.addEventListener('click', function(){
          var tok = m.querySelector('#wd-ov-paste').value.trim();
          if (!tok) { toast('先粘贴令牌', false); return; }
          stEl.innerHTML = '<span class="spin"></span> 校验令牌并创建供应商…';
          api('/api/models/oauth/paste', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ vendor:r.vendor, token:tok }) })
            .then(function(pr){ ovDone(pr); })
            .catch(function(e){ stEl.innerHTML = '<span class="errc">✗ ' + esc(e.message) + '</span>'; });
        });
        var t0 = Date.now();
        timer = setInterval(function(){
          if (!document.body.contains(m)) { clearInterval(timer); return; }
          api('/api/models/oauth/poll?loginId=' + encodeURIComponent(r.loginId)).then(function(pl){
            if (pl.status === 'pending' && Date.now() - t0 < 540000) return;
            clearInterval(timer);
            if (pl.status === 'success') ovDone(pl);
            else if (pl.status === 'error') stEl.innerHTML = '<span class="errc">✗ ' + esc(pl.error || '登录失败') + '</span>';
            else stEl.innerHTML = '<span class="errc">✗ 授权超时，请重试</span>';
          }).catch(function(){ /* 轮询瞬断：下一轮再试 */ });
        }, 2000);
      })
      .catch(function(e){ btn.disabled = false; btn.textContent = '开始登录'; main.innerHTML = '<div class="errc">✗ ' + esc(e.message) + '</div>'; });
  });
}

