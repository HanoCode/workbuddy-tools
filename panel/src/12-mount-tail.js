/* panel/src/12-mount-tail.js · 注入面板片段（由 panel/panel.js 按序拼入同一 IIFE） */
function openModal(title, bodyHtml, footHtml) {
  var ov = document.createElement('div'); ov.className = 'wdmodal';
  ov.innerHTML = '<div class="box"><div class="bh">' + title +
    '<span style="flex:1"></span><button class="ibtn" data-close data-tip="关闭">' + ICONS.x + '</button></div>' +
    '<div class="bb">' + bodyHtml + '</div><div class="bf">' + footHtml + '</div></div>';
  root.appendChild(ov);
  ov.querySelector('[data-close]').addEventListener('click', closeModal);
  ov.addEventListener('click', function(e){ if (!ov._locked && e.target === ov) closeModal(); }); // _locked=运行期防误关
  return ov;
}
function closeModal(){ var m = root.querySelector('.wdmodal'); if (m) m.remove(); }

/* ---------------- 挂载自愈 + 主题观察 ---------------- */
var mo = new MutationObserver(function(){
  if (!document.body.contains(root)) document.body.appendChild(root); // 官方 React 重挂时自愈
  detectTheme();
});
mo.observe(document.body, {childList:true});
mo.observe(document.documentElement, {attributes:true, attributeFilter:['class','data-theme']});
// 自愈定时器：非本代实例（被新注入取代）自清理并停表，杜绝孤儿闭包复活旧面板
var healTimer = setInterval(function(){
  if (window.__wdPanelEpoch !== EPOCH) { teardown(); return; }
  if (!document.body.contains(root)) document.body.appendChild(root);
  if (tipHost && !document.body.contains(tipHost)) tipHide(); // 宿主被重渲染/移除 → 提示滞留兜底
  var staleMenu = root.querySelector('.instmenu');
  if (staleMenu && !state.instMenuOpen) staleMenu.remove();
  detectTheme();
}, 3000);
detectTheme();
setTimeout(resumeSwitchTask, 1000); // 页面导航/重启后接续未完成的切换任务

// 点击非面板区域自动收起（capture 捕获，官方 React 的 stopPropagation 不影响判断）。
// 弹窗打开时其毛玻璃遮罩铺满视口且在 wd-root 内，点击只会命中遮罩自身，不会误关面板。
var docHandler = function(e){
  // 实例菜单打开时：点菜单以外区域（含面板内其他位置）只关菜单，不关面板
  if (state.instMenuOpen) {
    var tg = e.target;
    var inMenu = tg && tg.closest && tg.closest('.instmenu');
    var inChip = tg && tg.closest && tg.closest('#wd-inst');
    if (!inMenu && !inChip) {
      var om = root.querySelector('.instmenu');
      if (om) om.remove();
      var oc = root.querySelector('#wd-inst');
      if (oc) oc.classList.remove('open');
      state.instMenuOpen = false;
      if (tg && tg.closest && tg.closest('#wd-root')) return; // 面板内其他位置：只关菜单
    }
  }
  if (!state.open) return;
  if (e.target && e.target.closest && e.target.closest('#wd-root')) return;
  setPanel(false);
};
document.addEventListener('pointerdown', docHandler, true);

function teardown() {
  try { mo.disconnect(); } catch(_){}
  try { clearInterval(healTimer); } catch(_){}
  try { clearInterval(refreshTimer); } catch(_){}
  try { clearInterval(updatePollTimer); } catch(_){}
  try { if (state.updatePoll) clearInterval(state.updatePoll); state.updatePoll = null; } catch(_){}
  try { document.removeEventListener('visibilitychange', visHandler); } catch(_){}
  try { clearRetry(); } catch(_){}
  try { document.removeEventListener('pointerdown', docHandler, true); } catch(_){}
  try { root.remove(); } catch(_){}
  var reg = window.__wdPanelCleanup || [];
  var i = reg.indexOf(destroyRef);
  if (i >= 0) reg.splice(i, 1);
}
var destroyRef = function(){ teardown(); try { delete window.__wdPanel; } catch(_){ window.__wdPanel = undefined; } };
window.__wdPanelCleanup.push(destroyRef);

/* ---------------- 对外 ---------------- */
window.__wdPanel = {
  _boot: '3.0',
  _epoch: EPOCH,
  destroy: destroyRef,
};
