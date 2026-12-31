/* panel/src/08-tools-flows.js · 注入面板片段（由 panel/panel.js 按序拼入同一 IIFE） */
/* ---------------- doctor / 待办 / 分组 / 回收站 / 配置包 ---------------- */
function doctorFlow(network){
  var m = openModal('doctor 自检', '<div class="hint">正在检查…</div>', '<button class="btn" data-x>关闭</button>');
  m.querySelector('[data-x]').addEventListener('click', closeModal);
  api('/api/doctor', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ network: !!network }) })
    .then(function(r){
      var sum = r.summary || {};
      var rows = (r.items || []).map(function(i){
        return '<div class="setrow"><span class="k"><b style="font-size:12px">' + esc(i.label) + '</b><span class="d">' + esc(i.detail || '') + (i.hint ? ' · ' + esc(i.hint) : '') + '</span></span>' +
          '<span class="ctl"><span class="tag ' + (i.level === 'ok' ? 't-ok' : i.level === 'error' ? 't-err' : 't-warn') + '">' + esc(i.level) + '</span></span></div>';
      }).join('');
      var box = m.querySelector('.bb');
      if (box) box.innerHTML = '<div class="hint" style="margin-bottom:8px">正常 ' + (sum.ok || 0) + ' · 警告 ' + (sum.warn || 0) + ' · 错误 ' + (sum.error || 0) + '</div><div class="group set">' + rows + '</div>';
      var bar = m.querySelector('[data-x]').parentNode;
      var b = document.createElement('button'); b.className = 'btn ghost'; b.textContent = '联网自检';
      b.addEventListener('click', function(){ closeModal(); doctorFlow(true); });
      var ex = document.createElement('button'); ex.className = 'btn ghost'; ex.textContent = '导出诊断包';
      ex.addEventListener('click', function(){
        api('/api/doctor/export', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ network: !!network }) })
          .then(function(rr){ toast(rr.ok ? ('已导出：' + String(rr.path || '').split('/').pop()) : '导出失败', rr.ok !== false); })
          .catch(function(e){ toast('导出失败：' + e.message, false); });
      });
      if (bar) { bar.insertBefore(ex, bar.firstChild); bar.insertBefore(b, bar.firstChild); }
    }).catch(function(e){ toast('自检失败：' + e.message, false); });
}
function todoFlow(){
  var m = openModal('待办概览', '<div class="hint">读取中…</div>', '<button class="btn" data-x>关闭</button>');
  m.querySelector('[data-x]').addEventListener('click', closeModal);
  api('/api/todo').then(function(r){
    var box = m.querySelector('[data-x]').parentNode.previousElementSibling;
    var sum = r.summary || {};
    var rows = (r.items || []).map(function(i){
      return '<div class="setrow"><span class="k"><b style="font-size:12px">' + esc(i.title) + '</b><span class="d">' + esc(i.detail || '') + ' · ' + esc(i.action || '') + '</span></span>' +
        '<span class="ctl"><span class="tag ' + (i.severity === 'high' ? 't-err' : i.severity === 'medium' ? 't-warn' : 't-gray') + '">' + esc(i.severity) + '</span></span></div>';
    }).join('');
    if (box) box.innerHTML = '<div class="hint" style="margin-bottom:8px">共 ' + (sum.total || 0) + ' 项 · 紧急 ' + (sum.high || 0) + '</div>' +
      (rows ? '<div class="group set">' + rows + '</div>' : '<div class="hint">暂无待处理事项</div>');
  }).catch(function(e){ toast('读取待办失败：' + e.message, false); });
}
function groupsFlow(){
  var m = openModal('账号分组', '<div class="hint">读取中…</div>',
    '<button class="btn" data-x>关闭</button><button class="btn pri" id="wd-grp-add">新建分组</button>');
  var box = m.querySelector('[data-x]').parentNode.previousElementSibling;
  function load(){
    Promise.all([api('/api/groups'), api('/api/accounts')]).then(function(rs){
      var gs = rs[0].groups || [], accs = rs[1].accounts || [];
      var rows = gs.map(function(g){
        return '<div class="setrow"><span class="k"><b style="font-size:12px">' + esc(g.name) + '</b><span class="d">' + g.count + ' 个账号' + (rs[0].activeGroup === g.id ? ' · 调度筛选中' : '') + '</span></span>' +
          '<span class="ctl"><button class="btn ghost sm" data-gact="' + esc(g.id) + '" data-what="active">' + (rs[0].activeGroup === g.id ? '取消筛选' : '仅调度此组') + '</button>' +
          '<button class="btn ghost sm" data-gact="' + esc(g.id) + '" data-what="del">删除</button></span></div>';
      }).join('');
      var sel = '<div class="setrow"><span class="k"><b style="font-size:12px">分配账号到分组</b></span><span class="ctl"><select id="wd-grp-uid">' +
        accs.map(function(a){ return '<option value="' + esc(a.id) + '">' + esc(a.nickname) + '</option>'; }).join('') +
        '</select> <select id="wd-grp-gid"><option value="">未分组</option>' +
        gs.map(function(g){ return '<option value="' + esc(g.id) + '">' + esc(g.name) + '</option>'; }).join('') + '</select>' +
        '<button class="btn ghost sm" id="wd-grp-set">保存</button></span></div>';
      if (box) box.innerHTML = (rows || '<div class="hint">暂无分组</div>') + '<div class="group set">' + sel + '</div>';
      if (box) box.querySelectorAll('[data-gact]').forEach(function(b){
        b.addEventListener('click', function(){
          var url = b.dataset.what === 'del' ? '/api/groups/remove' : '/api/groups/active';
          var body = b.dataset.what === 'del' ? { id: b.dataset.gact } : { id: rs[0].activeGroup === b.dataset.gact ? '' : b.dataset.gact };
          api(url, { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body) })
            .then(function(){ load(); }).catch(function(e){ toast(e.message, false); });
        });
      });
      var sv = box && box.querySelector('#wd-grp-set');
      if (sv) sv.addEventListener('click', function(){
        api('/api/groups/account', { method:'POST', headers:{'Content-Type':'application/json'},
          body:JSON.stringify({ id: box.querySelector('#wd-grp-uid').value, group: box.querySelector('#wd-grp-gid').value }) })
          .then(function(){ toast('已分配', true); load(); }).catch(function(e){ toast(e.message, false); });
      });
    }).catch(function(e){ toast(e.message, false); });
  }
  m.querySelector('[data-x]').addEventListener('click', closeModal);
  m.querySelector('#wd-grp-add').addEventListener('click', function(){
    var name = prompt('新分组名称');
    if (!name) return;
    api('/api/groups/create', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ name: name }) })
      .then(function(){ load(); }).catch(function(e){ toast(e.message, false); });
  });
  load();
}
function trashFlow(){
  var m = openModal('回收站', '<div class="hint">读取中…</div>', '<button class="btn" data-x>关闭</button><button class="btn ghost" id="wd-tr-empty">清理 30 天前</button>');
  var box = m.querySelector('[data-x]').parentNode.previousElementSibling;
  function load(){
    api('/api/trash').then(function(r){
      var rows = (r.items || []).map(function(i){
        return '<div class="setrow"><span class="k"><b style="font-size:12px">' + esc(i.label || i.kind) + '</b><span class="d">' + esc(i.kind) + ' · ' + fmtTime(i.createdAt) + ' · ' + i.fileCount + ' 文件</span></span>' +
          '<span class="ctl"><button class="btn ghost sm" data-tr="restore:' + esc(i.id) + '">恢复</button>' +
          '<button class="btn ghost sm" data-tr="purge:' + esc(i.id) + '">彻底删除</button></span></div>';
      }).join('');
      if (box) box.innerHTML = rows ? '<div class="group set">' + rows + '</div>' : '<div class="hint">回收站为空</div>';
      if (box) box.querySelectorAll('[data-tr]').forEach(function(b){
        b.addEventListener('click', function(){
          var p = b.dataset.tr.split(':');
          var doReq = function(confirmFlag){
            // purge 走 daemon confirm 门槛：先预览（dryRun），确认后带 confirm:true 真删
            api('/api/trash/' + p[0], { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(p[0] === 'purge' ? { id: p[1], confirm: confirmFlag === true } : { id: p[1] }) })
              .then(function(rr){
                if (rr && rr.dryRun) {
                  if (window.confirm('永久删除该条目（' + (rr.fileCount || 0) + ' 个文件）？不可恢复。')) return doReq(true);
                  return;
                }
                toast(rr.ok !== false ? '已完成' : (rr.error || '失败'), rr.ok !== false); load();
              })
              .catch(function(e){ toast(e.message, false); });
          };
          doReq(false);
        });
      });
    }).catch(function(e){ toast(e.message, false); });
  }
  m.querySelector('[data-x]').addEventListener('click', closeModal);
  m.querySelector('#wd-tr-empty').addEventListener('click', function(){
    if (!confirm('永久清理 30 天前的回收站条目？')) return;
    api('/api/trash/empty', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ olderThanDays:30, confirm:true }) }).then(load).catch(function(e){ toast(e.message, false); });
  });
  load();
}
function configPackFlow(){
  if (licLocked()) { licNudge('配置包'); return; }
  var m = openModal('配置包（不含凭据）', '<div class="hint">读取中…</div>', '<button class="btn" data-x>关闭</button><button class="btn pri" id="wd-cp-exp">导出配置</button><button class="btn ghost" id="wd-cp-imp">导入配置包</button>');
  var box = m.querySelector('[data-x]').parentNode.previousElementSibling;
  m.querySelector('[data-x]').addEventListener('click', closeModal);
  m.querySelector('#wd-cp-exp').addEventListener('click', function(){
    api('/api/config-pack/export').then(function(r){
      var s = JSON.stringify(r.pack, null, 2);
      var a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([s], { type: 'application/json' }));
      a.download = 'workbuddy-tools-config.json'; a.click();
      toast('已导出配置包（不含凭据与密钥）', true);
    }).catch(function(e){ toast(e.message, false); });
  });
  m.querySelector('#wd-cp-imp').addEventListener('click', function(){
    var s = prompt('粘贴配置包 JSON（将先显示变更预览）');
    if (!s) return;
    var p; try { p = JSON.parse(s); } catch (_) { toast('JSON 解析失败', false); return; }
    api('/api/config-pack/import', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ pack: p }) })
      .then(function(r){
        if (r.ok === false) { toast(r.error || '格式无效', false); return; }
        var c = r.changes || {};
        if (!confirm('将应用：设置 ' + (c.settingsCount || 0) + ' 项 · 分组 ' + (c.groups || 0) + ' · 账号偏好 ' + (c.accountMetaCount || 0) + ' · 供应商 ' + (c.newProviders || 0) + '。\n当前配置会先备份到回收站，确认继续？')) return;
        return api('/api/config-pack/import', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ pack: p, confirm: true }) })
          .then(function(rr){ toast(rr.ok !== false ? '配置包已导入' : (rr.error || '导入失败'), rr.ok !== false); });
      }).catch(function(e){ toast(e.message, false); });
  });
  if (box) box.innerHTML = '<div class="hint">配置包仅包含调度设置、分组、账号备注/sticky 与供应商定义（不含 API 密钥）；导入前自动备份当前配置到回收站。</div>';
}

/* ---------------- 会话分支：按消息锚点切出新会话 ---------------- */
function sessionForkFlow(){
  var m = openModal('分支会话',
    '<div class="hint">按消息锚点从源会话切出分支，重新绑定 sessionId 并写入会话索引，源会话不变。</div>' +
    '<div style="display:flex;gap:6px;margin-top:10px"><input id="wd-fk-id" class="inp" placeholder="源会话 ID（sessionId）" style="flex:1"></div>' +
    '<div id="wd-fk-anchors" class="hint" style="margin-top:9px"></div>',
    '<button class="btn" data-x>取消</button><button class="btn pri" id="wd-fk-load">查找锚点</button>');
  m.querySelector('[data-x]').addEventListener('click', closeModal);
  var inp = m.querySelector('#wd-fk-id'), list = m.querySelector('#wd-fk-anchors');
  function showAnchors(){
    var id = inp.value.trim(); if (!id) { toast('请输入源会话 ID', false); return; }
    list.innerHTML = '<span class="spin"></span> 查找锚点…';
    api('/api/session/anchors?id=' + encodeURIComponent(id)).then(function(r){
      var arr = r.anchors || [];
      if (!arr.length) { list.innerHTML = '未找到消息锚点'; return; }
      list.innerHTML = '<div class="hint" style="margin-bottom:6px">选择切点（保留该锚点及之前消息）：</div>' +
        arr.map(function(a, i){
          var label = '#' + a.n + (a.preview ? ' ' + a.preview.slice(0, 24) : '');
          var until = '#' + a.n;
          return '<button class="btn sm" style="margin:3px 4px 3px 0" data-fk="' + esc(until) + '">' + esc(label) + '</button>';
        }).join('');
      list.querySelectorAll('[data-fk]').forEach(function(b){
        b.addEventListener('click', function(){
          b.disabled = true;
          api('/api/session/fork', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ id:id, until:b.dataset.fk }) })
            .then(function(rr){ toast(rr.ok === false ? ('分支失败：' + (rr.error || '')) : ('已创建分支：' + (rr.title || String(rr.newId || '').slice(0, 8) || '成功') + ' · 保留 ' + (rr.keep || 0) + ' 条'), rr.ok !== false); closeModal(); })
            .catch(function(e){ b.disabled = false; toast('分支失败：' + e.message, false); });
        });
      });
    }).catch(function(e){ list.innerHTML = '<span class="errc">' + esc(e.message) + '</span>'; });
  }
  m.querySelector('#wd-fk-load').addEventListener('click', showAnchors);
  inp.addEventListener('keydown', function(e){ if (e.key === 'Enter') showAnchors(); });
}

