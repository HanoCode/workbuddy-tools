/* WorkBuddy Tools · 注入面板（纯 UI）
 * 由 daemon 通过 CDP Runtime.evaluate 注入 WorkBuddy 渲染进程。
 * 只做展示与操作入口：全部数据经 X-WorkDaddy-Token 调本地 daemon API；
 * 不读取页面内容、不操作输入、不点官方按钮。
 * 视觉：Apple HIG 紧凑悬浮面板（vibrancy 毛玻璃、分段控件、inset grouped 列表、
 * 系统字阶与 SF Symbols 风格图标）；借鉴参考图的信息层级但不照搬，跟随客户端明暗。
 * 数据源：积分/健康（/api/health 5 分钟缓存）、成长（/api/growth）、调度器（/api/scheduler）、
 * 会话（/api/keep）、模型（/api/models）、号池导出导入（/api/export|import）——全部 daemon 直调官方 API/本地数据。
 */
;(function () {
'use strict';
// 代际自守护：注入竞态/旧版实例的孤儿定时器会复活旧 root。
// 每个实例带 epoch；启动时跑掉所有已登记的旧实例清理器，并删除非本代 root。
try {
  (window.__wdPanelCleanup || []).forEach(function (d) { try { d(); } catch (e) {} });
} catch (e) {}
window.__wdPanelCleanup = [];
try { while (document.getElementById('wd-root')) document.getElementById('wd-root').remove(); } catch (e) {}
window.__wdPanelEpoch = (window.__wdPanelEpoch || 0) + 1;
var EPOCH = window.__wdPanelEpoch;
var API = '__WD_API__';
var TOKEN = '__WD_TOKEN__';
var VERSION = '0.1.0-lite';

function esc(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];});}

/* ---------------- 样式（Apple HIG 令牌，wd- 前缀隔离） ---------------- */
var CSS = [
':root,:host{--wda:#007aff;--wda-h:#0a84ff;--wda-weak:rgba(0,122,255,.10);--wda-text:#0066d6;',
'--wfabric:rgba(250,250,252,.78);--wcard:rgba(255,255,255,.68);--wsoft:rgba(120,120,128,.07);',
'--wfill:rgba(120,120,128,.09);--wfill2:rgba(120,120,128,.15);--wline:rgba(0,0,0,.09);--wline2:rgba(0,0,0,.055);',
'--wtext:#1c1c1e;--wt2:#6e6e73;--wt3:#8e8e93;',
'--wg:#34c759;--wg-t:#248a3d;--wg-weak:rgba(52,199,89,.13);',
'--wo:#ff9500;--wo-t:#b25000;--wo-weak:rgba(255,149,0,.14);',
'--wr:#ff3b30;--wr-t:#d70015;--wr-weak:rgba(255,59,48,.12);',
'--wshadow:0 18px 48px rgba(0,0,0,.16),0 2px 8px rgba(0,0,0,.06);}',
'#wd-root[data-theme=dark]{--wda:#0a84ff;--wda-h:#309eff;--wda-weak:rgba(10,132,255,.18);--wda-text:#64b5ff;',
'--wfabric:rgba(34,34,38,.76);--wcard:rgba(46,46,50,.66);--wsoft:rgba(255,255,255,.06);',
'--wfill:rgba(255,255,255,.09);--wfill2:rgba(255,255,255,.15);--wline:rgba(255,255,255,.12);--wline2:rgba(255,255,255,.07);',
'--wtext:#f2f2f7;--wt2:#a1a1a6;--wt3:#8e8e93;',
'--wg:#30d158;--wg-t:#30d158;--wg-weak:rgba(48,209,88,.18);',
'--wo:#ff9f0a;--wo-t:#ffb340;--wo-weak:rgba(255,159,10,.18);',
'--wr:#ff453a;--wr-t:#ff6961;--wr-weak:rgba(255,69,58,.18);',
'--wshadow:0 24px 64px rgba(0,0,0,.55),0 2px 10px rgba(0,0,0,.35);}',
'#wd-root{position:fixed;z-index:2147483000;font:13px/1.45 -apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC","Microsoft YaHei",sans-serif;color:var(--wtext);letter-spacing:-.01em;',
'left:0;top:0;width:0;height:0;pointer-events:none;-webkit-font-smoothing:antialiased}',
'#wd-root *{box-sizing:border-box;pointer-events:auto}',
'#wd-root .num{font-variant-numeric:tabular-nums}',
'#wd-root .fab{position:fixed;right:18px;bottom:18px;width:46px;height:36px;border-radius:13px;border:0;background:#111;cursor:pointer;',
'display:flex;align-items:center;justify-content:center;box-shadow:inset 0 2px 0 rgba(255,255,255,.5),0 8px 16px rgba(0,0,0,.30);transition:transform .18s ease}',
'#wd-root[data-theme=dark] .fab{box-shadow:inset 0 2px 0 rgba(255,255,255,.32),0 8px 16px rgba(0,0,0,.55),0 0 0 1.5px rgba(255,255,255,.26)}',
'#wd-root .fab:hover{transform:translateY(-1px) scale(1.05)}',
'#wd-root .fab .ndot{position:absolute;top:-4px;right:-4px;width:11px;height:11px;border-radius:50%;background:var(--wda);box-shadow:0 0 0 2px rgba(255,255,255,.92);display:none;pointer-events:none}',
'#wd-root .fab.has-upd .ndot{display:block}',
'#wd-root .fab:active{transform:translateY(0) scale(.98)}',
// 新 logo（2026-12-28）：「双卡叠切」——前卡带眨眼双目（吉祥物延续），后卡 ghost 表达号池/多账号切换
'#wd-root .fab svg{width:34px;height:26px;display:block}',
'#wd-root .fab .eye{transform-box:fill-box;transform-origin:center;animation:wdblink 7s infinite}',
'#wd-root .fab:hover .eye{transform:scale(1.15)}',
'@keyframes wdblink{0%,43%,47%,100%{transform:scaleY(1)}45%{transform:scaleY(.15)}}',
'@media (prefers-reduced-motion:reduce){#wd-root .fab .eye{animation:none}}',
'#wd-root .panel{position:fixed;right:18px;bottom:68px;width:540px;max-width:calc(100vw - 36px);height:min(560px,calc(100vh - 96px));display:flex;flex-direction:column;',
'background:var(--wfabric);backdrop-filter:blur(30px) saturate(180%);-webkit-backdrop-filter:blur(30px) saturate(180%);',
'border:1px solid var(--wline);border-radius:14px;box-shadow:var(--wshadow);overflow:hidden;animation:wdpop .16s ease-out}',
'#wd-root .panel.hide{display:none}',
'@keyframes wdpop{from{opacity:.6;transform:scale(.97) translateY(5px)}}',
'#wd-root .ph{height:42px;flex:none;display:flex;align-items:center;gap:8px;padding:0 9px 0 12px;border-bottom:1px solid var(--wline2)}',
'#wd-root .bmark{width:22px;height:22px;border-radius:7px;background:#111;display:flex;align-items:center;justify-content:center;flex:none;box-shadow:inset 0 1px 0 rgba(255,255,255,.45)}',
'#wd-root[data-theme=dark] .bmark{box-shadow:inset 0 1px 0 rgba(255,255,255,.28),0 0 0 1.5px rgba(255,255,255,.22)}',
'#wd-root .bmark svg{width:16px;height:13px;display:block}',
'#wd-root .bname{font-size:14px;font-weight:600;letter-spacing:-.02em;white-space:nowrap}',
'#wd-root .bver{font-size:10.5px;font-weight:500;color:var(--wt3);white-space:nowrap;font-variant-numeric:tabular-nums;margin-top:2px}',
'#wd-root .pstat{display:flex;align-items:center;gap:5px;font-size:10.5px;color:var(--wt2);background:var(--wsoft);border-radius:999px;padding:2px 8px;white-space:nowrap}',
'#wd-root .pstat i{width:6px;height:6px;border-radius:50%;background:var(--wg);flex:none}',
'#wd-root .pstat.off i{background:var(--wo)}',
'#wd-root .hbtn{margin-left:auto;display:flex;align-items:center;gap:3px;flex:none}',
'#wd-root .ibtn{width:26px;height:26px;border:none;background:none;border-radius:8px;color:var(--wt2);display:flex;align-items:center;justify-content:center;cursor:pointer;position:relative}',
'#wd-root .ibtn:hover{background:var(--wfill);color:var(--wtext)}',
'#wd-root .ibtn.spin{color:var(--wda);pointer-events:none}',
'#wd-root .ibtn.spin svg{opacity:0}',
'#wd-root .ibtn.spin::after{content:\'\';position:absolute;left:50%;top:50%;width:13px;height:13px;margin:-6.5px 0 0 -6.5px;border:1.6px solid rgba(128,128,128,.22);border-top-color:currentColor;border-radius:50%;box-sizing:border-box;animation:wdspin .7s linear infinite}',
'#wd-root .ibtn .uic{position:relative;display:flex;align-items:center;justify-content:center}',
'#wd-root .ibtn .ndot{position:absolute;top:-3px;right:-4px;width:7px;height:7px;border-radius:50%;background:var(--wda);box-shadow:0 0 0 1.5px var(--wfabric);display:none}',
'#wd-root .ibtn.has-upd{color:var(--wda)}',
'#wd-root .ibtn.has-upd .ndot{display:block}',
'#wd-root .ibtn .utxt{display:none;font-size:10.5px;font-weight:600;line-height:1;white-space:nowrap}',
'#wd-root .ibtn#wd-update.has-upd{width:auto;padding:0 7px;gap:4px}',
'#wd-root .ibtn#wd-update.has-upd .utxt{display:inline}',
'@keyframes wdspin{to{transform:rotate(360deg)}}',
'@media (prefers-reduced-motion:reduce){#wd-root .ibtn.spin::after{animation-duration:1.6s}}',
'#wd-root .ptabs{flex:none;display:flex;gap:1px;padding:2px;margin:9px 12px 0;background:var(--wfill);border-radius:9px}',
'#wd-root .ptab{flex:1;display:flex;align-items:center;justify-content:center;gap:5px;padding:6px 4px;font-size:11.5px;font-weight:500;color:var(--wt2);border-radius:7px;border:none;background:none;cursor:pointer;white-space:nowrap}',
'#wd-root .ptab svg{width:14px;height:14px;flex:none}',
'#wd-root .ptab:hover{color:var(--wtext)}',
'#wd-root .ptab.on{background:var(--wcard);color:var(--wtext);font-weight:600;box-shadow:0 1px 3px rgba(0,0,0,.10),0 .5px 1px rgba(0,0,0,.05)}',
'#wd-root .pb{flex:1;overflow-y:auto;padding:12px 12px 10px;min-height:100px}',
'#wd-root .pfoot{flex:none;height:46px;border-top:1px solid var(--wline2);padding:0 12px;display:flex;align-items:center;gap:8px}',
'#wd-root .pfoot .hint{font-size:10.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
'#wd-root .pfoot .btn.full{margin-left:auto;padding:6px 13px;font-size:12px;font-weight:600;border-radius:8px;background:var(--wda);color:#fff;border:none;flex:none}',
'#wd-root .pfoot .btn.full:hover{background:var(--wda-h)}',
'#wd-root .sec-h{display:flex;align-items:center;gap:8px;margin:0 1px 9px}',
'#wd-root .sec-t{font-size:12.5px;color:var(--wt2);white-space:nowrap}',
'#wd-root .sec-t b{font-size:13px;font-weight:600;color:var(--wtext);margin-left:4px}',
'#wd-root .sep{width:1px;height:12px;background:var(--wline);flex:none}',
'#wd-root .sec-a{margin-left:auto;display:flex;align-items:center;gap:6px;flex:none}',
'#wd-root .link{border:none;background:none;padding:0;font-size:11.5px;font-weight:500;color:var(--wda-text);cursor:pointer}',
'#wd-root .link:hover{text-decoration:underline}',
'#wd-root .acards{display:flex;flex-direction:column;gap:8px}',
'#wd-root .acard{background:var(--wcard);border:1px solid var(--wline2);border-radius:12px;padding:11px 12px 12px}',
'#wd-root .acard.cur{background:var(--wda-weak);border-color:rgba(0,122,255,.18)}',
'#wd-root .acard.dis{opacity:.55}',
'#wd-root .ac-h{display:flex;align-items:center;gap:6px;min-width:0}',
'#wd-root .ac-n{font-size:14px;font-weight:600;letter-spacing:-.01em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex:1 1 auto;min-width:0}',
'#wd-root .ac-tags{display:flex;align-items:center;gap:4px;flex:none;max-width:55%;overflow:hidden}',
'#wd-root .ac-ops{display:flex;align-items:center;gap:4px;flex:none}',
'#wd-root .ac-l{display:flex;align-items:baseline;gap:6px;margin-top:7px;font-size:11px;color:var(--wt3);min-width:0}',
'#wd-root .ac-l .k{flex:none}',
'#wd-root .ac-l .v{font-size:11.5px;font-weight:500;color:var(--wtext);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}',
'#wd-root .ac-l .v.strong{font-weight:650}',
'#wd-root .ac-l .r{margin-left:auto;display:flex;align-items:baseline;gap:6px;flex:none;max-width:62%;min-width:0}',
'#wd-root .ac-l .r .v{flex:none;max-width:96px}',
'#wd-root .ac-hint{margin-top:7px;font-size:11px;line-height:1.5;color:var(--wo-t)}',
'#wd-root .ac-q{height:4px;border-radius:999px;background:var(--wfill);overflow:hidden;margin-top:9px}',
'#wd-root .ac-q i{display:block;height:100%;border-radius:999px;background:var(--wg);transition:width .3s ease}',
'#wd-root .ac-q i.amb{background:var(--wo)}',
'#wd-root .ac-q i.err{background:var(--wr)}',
'#wd-root .tag{font-size:10px;font-weight:600;border-radius:999px;padding:0 7px;line-height:17px;white-space:nowrap;flex:none;border:1px solid transparent}',
'#wd-root .t-cur{background:var(--wda);color:#fff;border-color:transparent}',
'#wd-root .t-ok{background:var(--wg-weak);color:var(--wg-t);border-color:rgba(52,199,89,.32)}',
'#wd-root .t-warn{background:var(--wo-weak);color:var(--wo-t);border-color:rgba(255,149,0,.24)}',
'#wd-root .t-err{background:var(--wr-weak);color:var(--wr-t);border-color:rgba(255,59,48,.24)}',
'#wd-root .t-gray{background:var(--wfill);color:var(--wt2)}',
'#wd-root .t-blue{background:var(--wda-weak);color:var(--wda-text);border-color:rgba(0,122,255,.22)}',
'#wd-root .acard[data-detail]{cursor:pointer;transition:transform .12s ease,box-shadow .12s ease}',
'#wd-root .acard[data-detail]:hover{transform:translateY(-1px);box-shadow:0 4px 14px rgba(0,0,0,.08)}',
'#wd-root .dh{display:flex;align-items:center;gap:7px;margin:0 1px 10px}',
'#wd-root .dh .bk{width:26px;height:26px;border:none;background:var(--wfill);border-radius:8px;padding:0;color:var(--wt2);cursor:pointer;display:flex;align-items:center;justify-content:center;flex:none}',
'#wd-root .dh .bk:hover{background:var(--wfill2);color:var(--wtext)}',
'#wd-root .dh .dt{font-size:13.5px;font-weight:650;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
'#wd-root .mini{display:flex;gap:8px;margin-bottom:12px}',
'#wd-root .mini .mc{flex:1;min-width:0;background:var(--wcard);border:1px solid var(--wline2);border-radius:11px;padding:9px 11px}',
'#wd-root .mini .k{font-size:11px;color:var(--wt3)}',
'#wd-root .mini .v{font-size:19px;font-weight:700;font-variant-numeric:tabular-nums;line-height:1.3;margin-top:3px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
'#wd-root .kv{display:flex;align-items:center;gap:8px;padding:7px 10px;border-bottom:1px solid var(--wline2);font-size:12px}',
'#wd-root .group .kv:last-child{border-bottom:none}',
'#wd-root .kv .k{width:72px;color:var(--wt3);flex:none}',
'#wd-root .kv .v{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
'#wd-root .kv .v input{width:100%;padding:4px 8px;border:1px solid var(--wline);border-radius:7px;background:var(--wsoft);color:var(--wtext);font-size:12px;outline:none}',
'#wd-root svg.coin{width:11px;height:11px;vertical-align:-1.5px;margin-right:2px;color:#d19a00}',
'#wd-root[data-theme=dark] svg.coin{color:#ffd60a}',
'#wd-root .mini .v svg.coin,#wd-root .v.strong svg.coin{width:13px;height:13px;vertical-align:-2px}',
'#wd-root .pblock{background:var(--wcard);border:1px solid var(--wline2);border-radius:11px;overflow:hidden;margin-bottom:8px}',
'#wd-root .frow{display:flex;align-items:center;gap:8px;margin-bottom:8px}',
'#wd-root .frow > label{width:62px;flex:none;font-size:12px;color:var(--wt2);text-align:right}',
'#wd-root .frow input{flex:1;min-width:0;padding:7px 10px;border:1px solid var(--wline);border-radius:9px;background:var(--wsoft);color:var(--wtext);font-size:12.5px;outline:none}',
'#wd-root .frow .eye{display:flex;align-items:center;gap:3px;flex:none;font-size:11px;color:var(--wt2);cursor:pointer}',
'#wd-root .frow .rowbtns{display:flex;gap:6px}',
'#wd-root .ichip{margin-left:6px;display:inline-flex;align-items:center;gap:3px;border:1px solid var(--wline);background:var(--wfill);color:var(--wt2);border-radius:999px;padding:2px 7px 2px 9px;font-size:10.5px;font-weight:600;cursor:pointer;white-space:nowrap;flex:none;letter-spacing:0}',
'#wd-root .ichip svg{width:9px;height:9px;flex:none;transition:transform .15s ease}',
'#wd-root .ichip.open svg{transform:rotate(180deg)}',
'#wd-root .ichip:hover{background:var(--wfill2);color:var(--wtext)}',
'#wd-root .ichip.ext{background:var(--wda-weak);color:var(--wda-text);border-color:rgba(0,122,255,.22)}',
'#wd-root .instmenu{position:fixed;z-index:2147483800;width:340px;max-width:calc(100vw - 20px);background:var(--wfabric);backdrop-filter:blur(30px) saturate(180%);-webkit-backdrop-filter:blur(30px) saturate(180%);border:1px solid var(--wline);border-radius:12px;box-shadow:var(--wshadow);overflow:hidden;animation:wdpop .14s ease-out}',
'#wd-root .instmenu .mi{display:flex;align-items:center;gap:8px;padding:9px 12px;border-bottom:1px solid var(--wline2);font-size:12px;min-width:0}',
'#wd-root .instmenu .mi:last-child{border-bottom:none}',
'#wd-root .instmenu .dot{width:7px;height:7px;border-radius:50%;flex:none;background:var(--wt3)}',
'#wd-root .instmenu .dot.on{background:var(--wg)}',
'#wd-root .instmenu .mi .nm{font-weight:600;white-space:nowrap}',
'#wd-root .instmenu .mi .sub{font-size:10.5px;color:var(--wt3);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex:1 1 auto;min-width:0}',
'#wd-root .instmenu .mi.cur .nm{color:var(--wda-text)}',
'#wd-root .instmenu .mi .btn{flex:none}',
'#wd-root .set select,#wd-root .set input{padding:5px 9px;border:1px solid var(--wline);border-radius:8px;background:var(--wsoft);color:var(--wtext);font-size:12px;outline:none}',
'#wd-root .setrow{display:flex;align-items:center;gap:10px;padding:8px 10px;border-bottom:1px solid var(--wline2);font-size:12px}',
'#wd-root .setrow:last-child{border-bottom:none}',
'#wd-root .setrow .k{flex:1;min-width:0}',
'#wd-root .setrow .k .d{font-size:10.5px;color:var(--wt3)}',
'#wd-root .setrow .ctl{flex:none;display:flex;align-items:center;gap:6px}',
'#wd-root .iconbtn{border:none;background:var(--wfill);color:var(--wt2);cursor:pointer;width:24px;height:24px;border-radius:8px;display:flex;align-items:center;justify-content:center;padding:0}',
'#wd-root .iconbtn:hover{background:var(--wfill2);color:var(--wtext)}',
'#wd-root .star{background:var(--wfill);color:var(--wt3);cursor:pointer;width:24px;height:24px;border-radius:8px;display:flex;align-items:center;justify-content:center;padding:0;border:none}',
'#wd-root .star:hover{background:var(--wfill2)}',
'#wd-root .star.on{color:var(--wo)}',
'#wd-root .star.on svg{fill:currentColor}',
'#wd-root .btn{display:inline-flex;align-items:center;gap:5px;border-radius:8px;padding:5px 11px;font-weight:500;font-size:12px;border:1px solid var(--wline);cursor:pointer;background:var(--wsoft);color:var(--wtext);white-space:nowrap}',
'#wd-root .btn:hover{background:var(--wfill2)}',
'#wd-root .btn.pri{background:var(--wda);color:#fff;border-color:transparent}#wd-root .btn.pri:hover{background:var(--wda-h)}',
'#wd-root .btn.soft{background:var(--wda-weak);color:var(--wda-text);border-color:transparent}',
'#wd-root .btn.relogin{background:var(--wo);color:#fff;border-color:transparent;font-weight:600}',
'#wd-root .btn.relogin:hover{filter:brightness(1.07)}',
'#wd-root .btn.ghost{background:var(--wsoft);border-color:transparent;color:var(--wtext);padding:4px 9px;font-size:11.5px;border-radius:8px}',
'#wd-root .btn.sm{padding:3px 9px;font-size:11.5px;border-radius:8px}',
'#wd-root .btn:disabled{opacity:.45;cursor:default}',
'#wd-root .badge{display:inline-flex;align-items:center;gap:5px;font-size:11px;font-weight:600;border-radius:7px;padding:2px 8px;line-height:17px;white-space:nowrap}',
'#wd-root .badge i{width:6px;height:6px;border-radius:50%;background:currentColor}',
'#wd-root .b-ok{background:var(--wg-weak);color:var(--wg-t)}',
'#wd-root .b-warn{background:var(--wo-weak);color:var(--wo-t)}',
'#wd-root .b-err{background:var(--wr-weak);color:var(--wr-t)}',
'#wd-root .b-gray{background:var(--wfill);color:var(--wt2)}',
'#wd-root .b-blue{background:var(--wda-weak);color:var(--wda-text)}',
'#wd-root .group{background:var(--wcard);border:1px solid var(--wline2);border-radius:11px;overflow:hidden}',
'#wd-root .acc{display:flex;align-items:center;gap:8px;padding:8px 10px;border-bottom:1px solid var(--wline2)}',
'#wd-root .group .acc:last-child{border-bottom:none}',
'#wd-root .acc.cur{background:var(--wda-weak)}',
'#wd-root .acc.dis{opacity:.5}',
'#wd-root .am{flex:1;min-width:0}',
'#wd-root .am b{font-size:12.5px;font-weight:600;display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
'#wd-root .am .s{font-size:11px;color:var(--wt2);display:flex;gap:7px;align-items:center;flex-wrap:wrap}',
'#wd-root .inv{position:relative;background:var(--wcard);border:1px solid var(--wline2);border-radius:12px;padding:10px 11px 9px;margin-bottom:10px}','#wd-root .inv-h{display:flex;gap:9px;align-items:flex-start}','#wd-root .inv-ic{width:34px;height:34px;border-radius:10px;background:var(--wo-weak);color:var(--wo-t);display:flex;align-items:center;justify-content:center;flex:none}','#wd-root .inv-ic svg{width:17px;height:17px}','#wd-root .inv-c{flex:1;min-width:0;padding-right:20px}','#wd-root .inv-t{font-size:12.5px;font-weight:600}','#wd-root .inv-x{position:absolute;right:7px;top:7px;width:22px;height:22px;border:none;background:none;border-radius:7px;color:var(--wt3);cursor:pointer;display:flex;align-items:center;justify-content:center;padding:0}','#wd-root .inv-x:hover{background:var(--wfill);color:var(--wtext)}','#wd-root .inv-u{margin-top:7px;font-size:10.5px;color:var(--wt3);word-break:break-all;-webkit-user-select:text;user-select:text}','#wd-root .sh{display:flex;align-items:center;gap:8px;font-size:12px;font-weight:600;margin:2px 2px 8px}',
'#wd-root .sh .sub{font-weight:400;color:var(--wt3);font-size:11px}',
'#wd-root .sh .lk{margin-left:auto;font-size:11px;font-weight:500;color:var(--wda-text);cursor:pointer}',
'#wd-root .hint{font-size:11.5px;color:var(--wt3);line-height:1.5}',
'#wd-root .empty{padding:34px 20px;text-align:center;color:var(--wt3);font-size:12.5px}',
'#wd-root .empty .ic{width:40px;height:40px;margin:0 auto 10px;border-radius:12px;background:var(--wfill);display:flex;align-items:center;justify-content:center;color:var(--wt2)}',
'#wd-root .wdmodal{position:fixed;inset:0;z-index:2147483600;background:rgba(0,0,0,.28);backdrop-filter:blur(8px) saturate(1.2);-webkit-backdrop-filter:blur(8px) saturate(1.2);display:flex;align-items:center;justify-content:center}',
'#wd-root .wdmodal .box{width:400px;max-width:calc(100vw - 36px);background:var(--wfabric);backdrop-filter:blur(30px) saturate(180%);-webkit-backdrop-filter:blur(30px) saturate(180%);border:1px solid var(--wline);border-radius:14px;box-shadow:var(--wshadow);overflow:hidden;animation:wdpop .16s ease-out}',
'#wd-root .wdmodal .bh{display:flex;align-items:center;gap:8px;padding:12px 14px;border-bottom:1px solid var(--wline2);font-weight:600;font-size:13.5px}',
'#wd-root .wdmodal .bb{padding:14px}',
'#wd-root .wdmodal .bf{display:flex;justify-content:flex-end;gap:8px;padding:11px 14px;border-top:1px solid var(--wline2)}',
'#wd-root .upd-box{font-size:12px;line-height:1.6}',
'#wd-root .upd-cur{color:var(--wt2);margin-bottom:8px}',
'#wd-root .upd-notes{background:var(--wsoft);border:1px solid var(--wline2);border-radius:9px;padding:9px 10px;max-height:220px;overflow:auto;word-break:break-word;font-size:11.5px;color:var(--wtext);margin-bottom:10px}',
'#wd-root .upd-notes h4{font-size:12px;font-weight:600;margin:8px 0 4px}',
'#wd-root .upd-notes h4:first-child{margin-top:0}',
'#wd-root .upd-notes p{margin:4px 0}',
'#wd-root .upd-notes ul{margin:4px 0;padding-left:18px}',
'#wd-root .upd-notes li{margin:2px 0}',
'#wd-root .upd-notes code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:10.5px;background:var(--wfill);border-radius:4px;padding:0 4px}',
'#wd-root .upd-notes table{border-collapse:collapse;width:100%;font-size:10.5px;margin:4px 0}',
'#wd-root .upd-notes th,#wd-root .upd-notes td{border:1px solid var(--wline);padding:2px 5px;text-align:left;vertical-align:top}',
'#wd-root .upd-notes th{background:var(--wfill);font-weight:600}',
'#wd-root .upd-st{font-size:11.5px;color:var(--wt2)}',
'#wd-root .upd-bar{height:4px;border-radius:99px;background:var(--wfill2);overflow:hidden;margin-top:8px;display:none}',
'#wd-root .upd-bar i{display:block;height:100%;width:0;background:var(--wda);border-radius:99px;transition:width .25s}',
'#wd-root .steps{display:flex;flex-direction:column;margin-top:2px}',
'#wd-root .step{display:flex;gap:12px;position:relative;padding-bottom:15px}',
'#wd-root .step:last-child{padding-bottom:0}',
'#wd-root .step::before{content:"";position:absolute;left:11px;top:24px;bottom:2px;width:2px;background:var(--wline)}',
'#wd-root .step:last-child::before{display:none}',
'#wd-root .sic{width:24px;height:24px;border-radius:50%;display:flex;align-items:center;justify-content:center;background:var(--wfill);color:var(--wt2);flex:none;z-index:1;font-size:11px;font-weight:600}',
'#wd-root .step.done .sic{background:var(--wg-weak);color:var(--wg-t)}',
'#wd-root .step.doing .sic{background:var(--wda-weak);color:var(--wda-text)}',
'#wd-root .st{font-weight:600;font-size:12.5px}',
'#wd-root .sd{font-size:11.5px;color:var(--wt3)}',
'#wd-root .spin{width:13px;height:13px;border:2px solid var(--wfill2);border-top-color:var(--wda);border-radius:50%;animation:wdrot .7s linear infinite;display:inline-block;vertical-align:-2px}',
'@keyframes wdrot{to{transform:rotate(360deg)}}',
'#wd-root .runway{display:flex;flex-direction:column;gap:7px;font-size:12px}',
'#wd-root .runway .r{display:flex;align-items:center;gap:9px;background:var(--wsoft);border-radius:9px;padding:8px 10px}',
'#wd-root .runway .t{font-size:10.5px;font-weight:600;color:var(--wda-text);background:var(--wda-weak);border-radius:6px;padding:1px 7px;flex:none}',
'#wd-root .toast{position:fixed;left:50%;bottom:76px;transform:translateX(-50%);z-index:2147483700;background:var(--wfabric);backdrop-filter:blur(24px) saturate(180%);-webkit-backdrop-filter:blur(24px) saturate(180%);border:1px solid var(--wline);border-radius:11px;box-shadow:var(--wshadow);padding:8px 14px;font-size:12px;font-weight:500;display:flex;gap:8px;align-items:center;animation:wdpop .16s ease-out;max-width:calc(100vw - 40px)}',
// 切换任务最小化胶囊：挂在 root 下（面板收起后仍在），左下角不与 FAB/面板/Toast 冲突
'#wd-root .wd-swmini{position:fixed;left:18px;bottom:18px;z-index:2147483600;display:flex;align-items:center;gap:8px;background:var(--wfabric);backdrop-filter:blur(24px) saturate(180%);-webkit-backdrop-filter:blur(24px) saturate(180%);border:1px solid var(--wline);border-radius:999px;box-shadow:var(--wshadow);padding:7px 13px;font-size:12px;font-weight:500;cursor:pointer;animation:wdpop .16s ease-out;max-width:calc(100vw - 80px);white-space:nowrap}',
'#wd-root .wd-swmini:hover{border-color:var(--wda)}',
'#wd-root .wd-swmini .spin{width:12px;height:12px;flex:none}',
'#wd-root .wd-swmini .t{overflow:hidden;text-overflow:ellipsis}',
'#wd-root .okc{color:var(--wg-t)}#wd-root .errc{color:var(--wr-t)}',
// 自绘悬停提示（data-tip）：原生 title 在客户端里延迟大且部分场景不显示；fixed 定位挂 root 下不被面板 overflow 裁剪
'#wd-root .wdtip{position:fixed;z-index:2147483900;display:none;pointer-events:none;background:rgba(24,24,26,.94);color:#fff;font-size:11px;font-weight:500;line-height:1.4;padding:6px 9px;border-radius:7px;white-space:pre-line;max-width:260px;overflow-wrap:anywhere;box-shadow:0 4px 16px rgba(0,0,0,.28);opacity:0;transition:opacity .12s ease}',
'#wd-root[data-theme=dark] .wdtip{background:rgba(70,70,74,.96);border:1px solid rgba(255,255,255,.13)}',
// 授权/激活卡（只在未激活且构建启用激活门时出现；激活后仅设置页留状态卡）
'#wd-root .lic{position:relative;background:var(--wcard);border:1px solid var(--wline2);border-radius:12px;padding:11px 12px;margin-bottom:8px}',
'#wd-root .lic .licx{position:absolute;top:7px;right:7px}',
'#wd-root .lic-h{display:flex;align-items:center;gap:6px;font-size:12.5px;font-weight:600;color:var(--wtext)}',
'#wd-root .lic-h .lk{width:14px;height:14px;flex:none;color:var(--wo-t)}',
'#wd-root .lic-body{display:flex;gap:10px;margin-top:9px}',
'#wd-root .lic-qr{width:110px;height:110px;flex:none;background:#fff;border-radius:10px;padding:5px;border:1px solid var(--wline2)}',
'#wd-root .lic-steps{flex:1;min-width:0;font-size:11.5px;color:var(--wt2);line-height:1.6}',
'#wd-root .lic-steps b{color:var(--wtext)}',
'#wd-root .lic-steps .n{display:inline-flex;width:15px;height:15px;border-radius:50%;background:var(--wsoft);color:var(--wt2);font-size:10px;font-weight:600;align-items:center;justify-content:center;margin-right:4px;flex:none}',
'#wd-root .lic-steps .st{display:flex;align-items:flex-start;margin-bottom:3px}',
'#wd-root .lic-go{display:flex;gap:6px;margin-top:8px}',
'#wd-root .lic-inp{flex:1;min-width:0;padding:7px 9px;border:1px solid var(--wline2);border-radius:9px;background:var(--wsoft);color:var(--wtext);font-size:11.5px;outline:none}',
'#wd-root .lic-inp:focus{border-color:rgba(0,122,255,.45);background:var(--wcard)}',
'#wd-root .lic-err{margin-top:6px;font-size:11px;color:var(--wr-t);word-break:break-all}',
'#wd-root .lic-bar{display:flex;align-items:center;gap:6px;background:var(--wcard);border:1px dashed var(--wline2);border-radius:10px;padding:7px 10px;margin-bottom:8px;font-size:11.5px;color:var(--wt2);cursor:pointer}',
'#wd-root .lic-bar .lk{width:12px;height:12px;flex:none;color:var(--wo-t)}',
'#wd-root .prochip{display:inline-flex;align-items:center;gap:3px;font-size:10px;font-weight:600;color:var(--wo-t);background:var(--wo-weak);border-radius:6px;padding:1.5px 6px;line-height:15px;white-space:nowrap;vertical-align:1px;margin-left:5px}',
'#wd-root .prochip svg{width:9.5px;height:9.5px}',
// 模型页：预设芯片 / 模型勾选芯片 / 厂商登录授权码（providerModal、oauthVendorModal）
'#wd-root .preset-grid{display:flex;flex-wrap:wrap;gap:5px;margin:2px 0 10px}',
'#wd-root .pchip{font-size:11px;padding:4px 9px;border:1px solid var(--wline2);border-radius:8px;background:var(--wsoft);cursor:pointer;color:var(--wtext);white-space:nowrap}',
'#wd-root .pchip:hover{border-color:rgba(0,122,255,.45);background:var(--wda-weak)}',
'#wd-root .pchip.on{background:var(--wda-weak);border-color:rgba(0,122,255,.5);color:var(--wda-text);font-weight:600}',
'#wd-root .mbox{max-height:150px;overflow-y:auto;border:1px solid var(--wline2);border-radius:9px;padding:6px 8px;margin-top:6px;display:flex;flex-wrap:wrap;gap:4px;background:var(--wsoft)}',
'#wd-root .mchip{display:inline-flex;align-items:center;gap:4px;font-size:11px;padding:2.5px 8px;border-radius:7px;border:1px solid var(--wline2);background:var(--wcard);cursor:pointer;max-width:100%}',
'#wd-root .mchip.on{border-color:rgba(0,122,255,.5);background:var(--wda-weak);color:var(--wda-text)}',
'#wd-root .mchip span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:180px}',
'#wd-root .ucode{font:600 22px/1.3 ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:.28em;text-align:center;padding:12px 8px;margin:8px 0;background:var(--wfill);border-radius:10px;user-select:all}',
'#wd-root .vgrid{display:grid;grid-template-columns:repeat(auto-fill,minmax(132px,1fr));gap:6px;max-height:196px;overflow-y:auto;padding:1px}',
'#wd-root .vtile{display:flex;flex-direction:column;gap:3px;align-items:flex-start;padding:8px 9px;border:1px solid var(--wline2);border-radius:9px;background:var(--wsoft);cursor:pointer;font-size:11.5px;min-width:0}',
'#wd-root .vtile:hover{border-color:rgba(0,122,255,.45)}',
'#wd-root .vtile.on{border-color:rgba(0,122,255,.6);background:var(--wda-weak);box-shadow:inset 0 0 0 1px rgba(0,122,255,.35)}',
'#wd-root .vtile b{font-size:11.5px;max-width:100%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
].join('\n');

/* ---------------- DOM ---------------- */
var root = document.createElement('div');
root.id = 'wd-root';
root.setAttribute('data-epoch', String(EPOCH));
document.body.appendChild(root);

/* SF Symbols 风格：圆角端点、统一 1.8 线宽、小尺寸仍清晰。
 * 机器人形象（FAB/面板标/自动化 tab）沿用原版 WorkDaddy 的角色设计：
 * 黑色圆角壳 + 单天线 + 两只竖圆角眼（scripts/assets/workdaddy-logo.svg 同源）。 */
var ICONS = {
  accounts:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="8" r="3.4"/><path d="M5.5 19.5a6.5 6.5 0 0 1 13 0"/></svg>',
  keep:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M5 5.5h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H10l-4.5 3v-3H5a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2z"/><path d="M8.5 10.5h7M8.5 13.5h4"/></svg>',
  auto:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="4.5" y="8.5" width="15" height="11" rx="4"/><path d="M12 8.5V6"/><circle cx="12" cy="5" r="1" fill="currentColor" stroke="none"/><rect x="8.4" y="12.4" width="2.6" height="4.2" rx="1.3" fill="currentColor" stroke="none"/><rect x="13" y="12.4" width="2.6" height="4.2" rx="1.3" fill="currentColor" stroke="none"/></svg>',
  growth:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 18.5 9.5 13l3.5 3.5L20 8"/><path d="M15 8h5v5"/></svg>',
  models:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="6" width="12" height="12" rx="2.5"/><path d="M9.5 2.5v3.5M14.5 2.5v3.5M9.5 18v3.5M14.5 18v3.5M2.5 9.5H6M2.5 14.5H6M18 9.5h3.5M18 14.5h3.5"/></svg>',
  gear:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M4 7h16M4 12h16M4 17h16"/><circle cx="9" cy="7" r="2" fill="var(--wfabric)"/><circle cx="15" cy="12" r="2" fill="var(--wfabric)"/><circle cx="10" cy="17" r="2" fill="var(--wfabric)"/></svg>',
  ext:'<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 4.5h5.5V10M19.5 4.5l-9 9M17.5 13.5v5a2 2 0 0 1-2 2h-10a2 2 0 0 1-2-2v-10a2 2 0 0 1 2-2h5"/></svg>',
  x:'<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M17.5 6.5 6.5 17.5M6.5 6.5l11 11"/></svg>',
  refresh:'<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3"/><path d="M19.5 4.5v4.2h-4.2"/></svg>',
  update:'<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3.5v11.5"/><path d="m7.5 10.5 4.5 4.5 4.5-4.5"/><path d="M4.5 20h15"/></svg>',
  check:'<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12.5 4.5 4.5L19 7"/></svg>',
  star:'<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m12 3.5 2.6 5.3 5.9.8-4.3 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8L3.5 9.6l5.9-.8z"/></svg>',
  plus:'<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>',
  pulse:'<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12h3.5l2.2-5.5 3.6 11 2.4-5.5H21"/></svg>',
  upload:'<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 15V4M8 8l4-4 4 4M4.5 14.5V18a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-3.5"/></svg>',
  download:'<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v11M8 11l4 4 4-4M4.5 14.5V18a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-3.5"/></svg>',
  chev:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>',
  usage:'<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20h16M7 16v-5M12 16V6M17 16v-8"/></svg>',
  system:'<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="4.5" width="17" height="6" rx="2"/><rect x="3.5" y="13.5" width="17" height="6" rx="2"/><circle cx="7" cy="7.5" r="1" fill="currentColor" stroke="none"/><circle cx="7" cy="16.5" r="1" fill="currentColor" stroke="none"/></svg>',
  back:'<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M14.5 5.5 8 12l6.5 6.5"/></svg>',
};
var INVITE_URL = 'https://www.workbuddy.cn/events/invite?inviteCode=fntjcqbnstn4';
ICONS.gift = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 11.5h16v8a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 19.5v-8Z"/><path d="M2.8 8.2A1.2 1.2 0 0 1 4 7h16a1.2 1.2 0 0 1 1.2 1.2v1.6A1.2 1.2 0 0 1 20 11H4a1.2 1.2 0 0 1-1.2-1.2V8.2Z"/><path d="M12 7v14"/><path d="M12 7c-2.1 0-4.6-.5-4.6-2.4 0-1.5 1.5-2.2 2.6-1.7 1.2.6 2 2.2 2 4.1Z"/><path d="M12 7c2.1 0 4.6-.5 4.6-2.4 0-1.5-1.5-2.2-2.6-1.7C12.8 3.5 12 5.1 12 7Z"/></svg>';
ICONS.key = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="14" r="4"/><path d="m11 11 8.5-8.5M16.5 5.5 19 8M13.5 8.5 16 11"/></svg>';
ICONS.lock = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="10.5" width="14" height="9.5" rx="2.2"/><path d="M8.5 10.5V7.8a3.5 3.5 0 0 1 7 0v2.7"/></svg>';
// Pro 锁标（内联 SVG：客户端 Chromium 会把 ✦/🔒 等特殊字形回退成超大字，图标一律 SVG）
var PROCHIP = '<span class="prochip">' + ICONS.lock + 'Pro</span>';
var PUB_NAME = '科技毒瘤君';
var LIC_KEYWORD = 'WD';
// 公众号二维码（33×33 模块，内联 SVG；由 scripts 层从公众号卡片解码重编码，改码需同步更新）
var LIC_QR_SVG = '<svg viewBox="-2 -2 37 37" width="100%" height="100%" shape-rendering="crispEdges" aria-label="科技毒瘤君公众号二维码"><rect x="-2" y="-2" width="37" height="37" fill="#fff"/><path d="M0 0h7v1h-7zM9 0h1v1h-1zM13 0h2v1h-2zM17 0h1v1h-1zM19 0h2v1h-2zM23 0h2v1h-2zM26 0h7v1h-7zM0 1h1v1h-1zM6 1h1v1h-1zM10 1h2v1h-2zM13 1h5v1h-5zM20 1h2v1h-2zM24 1h1v1h-1zM26 1h1v1h-1zM32 1h1v1h-1zM0 2h1v1h-1zM2 2h3v1h-3zM6 2h1v1h-1zM8 2h1v1h-1zM10 2h1v1h-1zM12 2h2v1h-2zM17 2h7v1h-7zM26 2h1v1h-1zM28 2h3v1h-3zM32 2h1v1h-1zM0 3h1v1h-1zM2 3h3v1h-3zM6 3h1v1h-1zM8 3h1v1h-1zM12 3h1v1h-1zM14 3h1v1h-1zM16 3h1v1h-1zM19 3h2v1h-2zM23 3h1v1h-1zM26 3h1v1h-1zM28 3h3v1h-3zM32 3h1v1h-1zM0 4h1v1h-1zM2 4h3v1h-3zM6 4h1v1h-1zM8 4h2v1h-2zM11 4h2v1h-2zM15 4h1v1h-1zM18 4h1v1h-1zM22 4h2v1h-2zM26 4h1v1h-1zM28 4h3v1h-3zM32 4h1v1h-1zM0 5h1v1h-1zM6 5h1v1h-1zM8 5h1v1h-1zM11 5h1v1h-1zM15 5h4v1h-4zM20 5h1v1h-1zM22 5h1v1h-1zM26 5h1v1h-1zM32 5h1v1h-1zM0 6h7v1h-7zM8 6h1v1h-1zM10 6h1v1h-1zM12 6h1v1h-1zM14 6h1v1h-1zM16 6h1v1h-1zM18 6h1v1h-1zM20 6h1v1h-1zM22 6h1v1h-1zM24 6h1v1h-1zM26 6h7v1h-7zM8 7h1v1h-1zM11 7h2v1h-2zM14 7h2v1h-2zM18 7h1v1h-1zM21 7h1v1h-1zM23 7h2v1h-2zM0 8h1v1h-1zM2 8h5v1h-5zM9 8h4v1h-4zM14 8h2v1h-2zM17 8h2v1h-2zM22 8h1v1h-1zM24 8h1v1h-1zM26 8h5v1h-5zM0 9h1v1h-1zM4 9h2v1h-2zM7 9h1v1h-1zM16 9h1v1h-1zM18 9h2v1h-2zM21 9h3v1h-3zM25 9h2v1h-2zM29 9h2v1h-2zM2 10h1v1h-1zM4 10h1v1h-1zM6 10h1v1h-1zM8 10h1v1h-1zM10 10h2v1h-2zM15 10h2v1h-2zM18 10h1v1h-1zM20 10h3v1h-3zM28 10h1v1h-1zM30 10h2v1h-2zM3 11h3v1h-3zM14 11h2v1h-2zM20 11h3v1h-3zM24 11h1v1h-1zM26 11h1v1h-1zM28 11h3v1h-3zM0 12h4v1h-4zM5 12h2v1h-2zM8 12h3v1h-3zM12 12h1v1h-1zM18 12h2v1h-2zM21 12h1v1h-1zM23 12h1v1h-1zM25 12h1v1h-1zM28 12h2v1h-2zM31 12h1v1h-1zM0 13h1v1h-1zM4 13h2v1h-2zM7 13h1v1h-1zM9 13h1v1h-1zM12 13h1v1h-1zM14 13h4v1h-4zM20 13h2v1h-2zM23 13h2v1h-2zM26 13h1v1h-1zM29 13h4v1h-4zM1 14h3v1h-3zM6 14h1v1h-1zM10 14h1v1h-1zM13 14h2v1h-2zM17 14h1v1h-1zM19 14h1v1h-1zM21 14h1v1h-1zM25 14h1v1h-1zM29 14h3v1h-3zM3 15h1v1h-1zM5 15h1v1h-1zM8 15h1v1h-1zM11 15h1v1h-1zM16 15h1v1h-1zM19 15h4v1h-4zM24 15h3v1h-3zM29 15h2v1h-2zM0 16h2v1h-2zM6 16h1v1h-1zM9 16h2v1h-2zM12 16h1v1h-1zM14 16h1v1h-1zM16 16h2v1h-2zM19 16h1v1h-1zM22 16h4v1h-4zM27 16h2v1h-2zM30 16h1v1h-1zM32 16h1v1h-1zM0 17h2v1h-2zM3 17h1v1h-1zM5 17h1v1h-1zM8 17h2v1h-2zM13 17h1v1h-1zM16 17h5v1h-5zM22 17h2v1h-2zM26 17h2v1h-2zM29 17h3v1h-3zM0 18h1v1h-1zM3 18h1v1h-1zM6 18h2v1h-2zM11 18h1v1h-1zM14 18h4v1h-4zM20 18h1v1h-1zM22 18h1v1h-1zM24 18h1v1h-1zM28 18h1v1h-1zM30 18h2v1h-2zM0 19h1v1h-1zM2 19h2v1h-2zM5 19h1v1h-1zM7 19h4v1h-4zM12 19h2v1h-2zM15 19h1v1h-1zM17 19h4v1h-4zM24 19h2v1h-2zM28 19h4v1h-4zM2 20h1v1h-1zM4 20h1v1h-1zM6 20h3v1h-3zM11 20h2v1h-2zM14 20h3v1h-3zM19 20h5v1h-5zM25 20h1v1h-1zM27 20h1v1h-1zM29 20h1v1h-1zM31 20h1v1h-1zM0 21h2v1h-2zM3 21h3v1h-3zM8 21h1v1h-1zM10 21h2v1h-2zM13 21h3v1h-3zM17 21h2v1h-2zM21 21h1v1h-1zM23 21h2v1h-2zM29 21h1v1h-1zM32 21h1v1h-1zM0 22h1v1h-1zM5 22h2v1h-2zM12 22h1v1h-1zM15 22h2v1h-2zM20 22h2v1h-2zM25 22h1v1h-1zM27 22h1v1h-1zM29 22h1v1h-1zM31 22h1v1h-1zM0 23h1v1h-1zM3 23h1v1h-1zM7 23h1v1h-1zM9 23h3v1h-3zM13 23h1v1h-1zM15 23h1v1h-1zM21 23h3v1h-3zM25 23h1v1h-1zM28 23h1v1h-1zM30 23h1v1h-1zM32 23h1v1h-1zM0 24h1v1h-1zM2 24h1v1h-1zM6 24h3v1h-3zM10 24h8v1h-8zM23 24h7v1h-7zM31 24h2v1h-2zM8 25h3v1h-3zM14 25h1v1h-1zM16 25h1v1h-1zM19 25h3v1h-3zM23 25h2v1h-2zM28 25h1v1h-1zM30 25h1v1h-1zM32 25h1v1h-1zM0 26h7v1h-7zM9 26h1v1h-1zM11 26h1v1h-1zM13 26h1v1h-1zM15 26h2v1h-2zM18 26h1v1h-1zM20 26h2v1h-2zM23 26h2v1h-2zM26 26h1v1h-1zM28 26h1v1h-1zM30 26h2v1h-2zM0 27h1v1h-1zM6 27h1v1h-1zM8 27h2v1h-2zM12 27h2v1h-2zM16 27h1v1h-1zM19 27h1v1h-1zM21 27h4v1h-4zM28 27h1v1h-1zM30 27h1v1h-1zM0 28h1v1h-1zM2 28h3v1h-3zM6 28h1v1h-1zM8 28h4v1h-4zM13 28h2v1h-2zM18 28h1v1h-1zM21 28h1v1h-1zM24 28h6v1h-6zM31 28h2v1h-2zM0 29h1v1h-1zM2 29h3v1h-3zM6 29h1v1h-1zM8 29h1v1h-1zM11 29h3v1h-3zM15 29h2v1h-2zM20 29h1v1h-1zM22 29h4v1h-4zM27 29h4v1h-4zM32 29h1v1h-1zM0 30h1v1h-1zM2 30h3v1h-3zM6 30h1v1h-1zM8 30h1v1h-1zM12 30h3v1h-3zM18 30h2v1h-2zM22 30h1v1h-1zM26 30h2v1h-2zM29 30h1v1h-1zM0 31h1v1h-1zM6 31h1v1h-1zM9 31h2v1h-2zM12 31h1v1h-1zM16 31h1v1h-1zM18 31h4v1h-4zM24 31h1v1h-1zM27 31h4v1h-4zM0 32h7v1h-7zM8 32h4v1h-4zM14 32h1v1h-1zM17 32h3v1h-3zM22 32h3v1h-3zM26 32h3v1h-3zM31 32h1v1h-1z" fill="#111"/></svg>';

var TABS = [
  {id:'accounts', name:'账号', icon:ICONS.accounts},
  {id:'keep', name:'会话', icon:ICONS.keep},
  {id:'auto', name:'自动化', icon:ICONS.auto},
  {id:'growth', name:'成长', icon:ICONS.growth},
  {id:'usage', name:'用量', icon:ICONS.usage},
  {id:'models', name:'模型', icon:ICONS.models},
  {id:'system', name:'系统', icon:ICONS.system},
  {id:'settings', name:'设置', icon:ICONS.gear},
];

var state = { open:false, tab:'accounts', accounts:[], current:null, loaded:false, conn:false,
  keep:null, auto:null, growth:null, models:null, usage:null, system:null, usageDays:7,
  freeQuota:null, freeQuotaFlight:null, freeQuotaTried:false, fqHealAt:0, fqOpen:false, viewKey:null,
  instance:null, family:null, settings:null, instMenuOpen:false, epoch:0, license:null,
  refreshing:null, lastForceAt:0, update:null, updateNotified:null, updateTask:null, updatePoll:null };

/* ---------------- API ---------------- */
function apiBase() { return state.instance ? API + '/api/i/' + state.instance : API; } // 面板路径自带前导 /，代理拼为 /api/i/<id>/api/xxx
// 巡收结果摘要（自动化页「巡收」按钮用；曾被误嵌进 api() 作用域导致 ReferenceError 吞掉真实结果）
function fmtSweep(r) {
  var parts = [];
  if (r.accepted) parts.push('接取 ' + r.accepted);
  if (r.claimed) parts.push('领取 ' + r.claimed);
  if (r.redeemed) parts.push('兑换 ' + r.redeemed);
  if (r.travel) parts.push('旅行 ' + r.travel);
  if (r.drawn) parts.push('抽奖 ' + r.drawn);
  var errHint = r.errors && r.errors.length ? ' · 异常 ' + r.errors.length + '：' + r.errors[0] : '';
  return { msg: (parts.length ? '巡收完成：' + parts.join(' · ') : '巡收完成：暂无可收奖励') + errHint, good: !(r.errors && r.errors.length) };
}
function api(path, opts) {
  opts = opts || {};
  return fetch(apiBase() + path, Object.assign({}, opts, {
    headers: Object.assign({'X-WorkDaddy-Token': TOKEN}, (opts.headers||{})),
  })).then(function(r){ return r.json().then(function(j){ if (!r.ok || j.ok === false) { var e = new Error(j.error || ('HTTP '+r.status)); e.busy = j.busy === true; e.body = j; throw e; } return j; }); });
}
function copyText(text) {
  var done = function(){ toast('已复制到剪贴板', true); };
  var fallback = function(){
    var ta = document.createElement('textarea');
    ta.value = text; ta.style.cssText = 'position:fixed;opacity:0';
    document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); done(); } catch (e) { toast('复制失败，请手动选择链接', false); }
    ta.remove();
  };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(done, fallback);
  } else fallback();
}
function toast(msg, ok) {
  var t = document.createElement('div'); t.className = 'toast';
  t.innerHTML = '<span class="' + (ok === false ? 'errc' : 'okc') + '">' + ICONS.check + '</span>' + esc(msg);
  root.appendChild(t);
  setTimeout(function(){ t.style.opacity = '0'; t.style.transition = 'opacity .3s'; setTimeout(function(){ t.remove(); }, 320); }, 2600);
}

/* ---------------- 主题跟随客户端 ---------------- */
function detectTheme() {
  var de = document.documentElement, b = document.body;
  var dark = (de.classList && de.classList.contains('cb-dark')) ||
    (de.getAttribute('data-theme') === 'dark') ||
    (b && b.getAttribute && b.getAttribute('data-vscode-theme-kind') && /dark/i.test(b.getAttribute('data-vscode-theme-kind'))) ||
    (b && b.getAttribute && b.getAttribute('data-vscode-theme-name') && /night|dark/i.test(b.getAttribute('data-vscode-theme-name')));
  root.setAttribute('data-theme', dark ? 'dark' : 'light');
}

/* ---------------- 骨架 ---------------- */
root.innerHTML = '<style>' + CSS + '</style>' +
  '<button class="fab" id="wd-fab" data-tip="WorkBuddy Tools" aria-label="WorkBuddy Tools，点击打开面板">' +
    '<span class="ndot"></span>' +
    '<svg viewBox="0 0 48 36" fill="none" aria-hidden="true">' +
      '<rect x="21" y="4" width="21" height="15" rx="5" fill="#fff" opacity=".38"/>' +
      '<rect x="6" y="12" width="23" height="19" rx="6" fill="#fff"/>' +
      '<rect class="eye" x="12.5" y="19" width="4.4" height="7" rx="2.2" fill="#111"/>' +
      '<rect class="eye" x="20" y="19" width="4.4" height="7" rx="2.2" fill="#111"/>' +
    '</svg></button>' +
  '<div class="panel hide" id="wd-panel">' +
    '<div class="ph"><span class="bmark"><svg viewBox="0 0 32 28" fill="none" aria-hidden="true">' +
      '<rect x="14" y="3" width="14" height="10" rx="3.5" fill="#fff" opacity=".38"/>' +
      '<rect x="4" y="9" width="15" height="13" rx="4" fill="#fff"/>' +
      '<rect x="8" y="13.5" width="2.8" height="4.6" rx="1.4" fill="#111"/>' +
      '<rect x="12.6" y="13.5" width="2.8" height="4.6" rx="1.4" fill="#111"/>' +
    '</svg></span><span class="bname">WorkBuddy Tools</span>' +
      '<span class="bver" id="wd-ver"></span>' +
      '<button class="ichip" id="wd-inst" data-tip="客户端管理 · 切换实例管理">…' + ICONS.chev + '</button>' +
      '<span class="hbtn"><span class="pstat" id="wd-stat"><i></i><span id="wd-stat-t">连接中…</span></span>' +
      '<button class="ibtn" id="wd-update" data-tip="检查更新"><span class="uic">' + ICONS.update + '<span class="ndot" id="wd-update-dot"></span></span><span class="utxt" id="wd-update-txt"></span></button>' +
      '<button class="ibtn" id="wd-refresh" data-tip="刷新额度与积分">' + ICONS.refresh + '</button>' +
      '<button class="ibtn" id="wd-open-console" data-tip="打开完整控制台">' + ICONS.ext + '</button>' +
      '<button class="ibtn" id="wd-close" data-tip="收起">' + ICONS.x + '</button></span></div>' +
    '<div class="ptabs" id="wd-tabs"></div>' +
    '<div class="pb" id="wd-body"></div>' +
    '<div class="pfoot"><span class="hint" id="wd-site"></span>' +
      '<button class="btn full" id="wd-add-foot">' + ICONS.plus + ' 登录新账号</button></div>' +
  '</div>';

var fab = root.querySelector('#wd-fab');
var panel = root.querySelector('#wd-panel');
var tabsEl = root.querySelector('#wd-tabs');
var bodyEl = root.querySelector('#wd-body');

tabsEl.innerHTML = TABS.map(function(t){ return '<button class="ptab' + (state.tab===t.id?' on':'') + '" data-t="' + t.id + '">' + t.icon + '<span>' + t.name + '</span></button>'; }).join('');
tabsEl.addEventListener('click', function(e){
  var b = e.target.closest('[data-t]'); if (!b) return;
  state.tab = b.dataset.t;
  tabsEl.querySelectorAll('.ptab').forEach(function(x){ x.classList.toggle('on', x.dataset.t === state.tab); });
  renderTab();
});
fab.addEventListener('click', function(){ setPanel(!state.open); });
root.querySelector('#wd-close').addEventListener('click', function(){ setPanel(false); });
root.querySelector('#wd-refresh').addEventListener('click', function(){ forceRefresh({ manual:true }); });
root.querySelector('#wd-update').addEventListener('click', onUpdateClick);
root.querySelector('#wd-open-console').addEventListener('click', function(){ api('/api/open-console', {method:'POST'}).catch(function(){}); });
root.querySelector('#wd-inst').addEventListener('click', function(){ toggleInstMenu(); });
loadFamily().then(updateInstChip).catch(function(){}); // 头部实例胶囊初始化
root.querySelector('#wd-add-foot').addEventListener('click', function(){ oauthFlow(); });

// 邀请好友：复制/打开（事件委托，设置页任意重渲染后仍生效）
root.addEventListener('click', function(e){
  var t = e.target && e.target.closest ? e.target.closest('#wd-inv-copy, #wd-inv-open, #wd-inv-close, #wd-lic-go, #wd-lic-dismiss, #wd-lic-expand') : null;
  if (!t) return;
  if (t.id === 'wd-inv-close') {
    try { localStorage.setItem('wd-invite-dismissed', '1'); } catch (e2) {}
    if (state.tab === 'accounts' && !state.detailUid) renderAccounts();
    return;
  }
  // 激活卡：收起→一条安静入口线；展开→恢复完整卡；激活/复制设备码
  if (t.id === 'wd-lic-dismiss') {
    try { localStorage.setItem('wd-license-dismissed', '1'); } catch (e2) {}
    if (state.tab === 'accounts' && !state.detailUid) renderAccounts();
    return;
  }
  if (t.id === 'wd-lic-expand') {
    try { localStorage.removeItem('wd-license-dismissed'); } catch (e2) {}
    if (state.tab === 'accounts' && !state.detailUid) renderAccounts();
    requestAnimationFrame(focusLicInput);
    return;
  }
  if (t.id === 'wd-lic-go') return activateLicense();
  if (t.id === 'wd-inv-copy') return copyText(INVITE_URL);
  api('/api/open-url', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ url: INVITE_URL }) })
    .then(function(r){ toast(r.ok ? '已在系统浏览器打开邀请页' : (r.error || '打开失败'), r.ok); })
    .catch(function(e2){ toast('打开失败：' + e2.message, false); });
});

/* ---------------- 悬停提示（data-tip）：原生 title 在客户端里延迟大且部分场景不显示 ----------------
 * 委托 root 的 mouseover/out，弹出的 .wdtip 是 root 下 fixed 定位元素，不被面板 overflow 裁剪。
 * 必须在骨架 innerHTML 之后挂载——innerHTML 赋值会清掉先 append 的子节点。 */
var tipEl = document.createElement('div');
tipEl.className = 'wdtip';
root.appendChild(tipEl);
var tipTimer = null;
var tipHost = null;
function tipHide(){ clearTimeout(tipTimer); tipHost = null; tipEl.style.opacity = '0'; }
root.addEventListener('pointerdown', function(){ tipHide(); }, true);
root.addEventListener('mouseover', function(e){
  var t = e.target && e.target.closest ? e.target.closest('[data-tip]') : null;
  if (!t || (e.relatedTarget && t.contains(e.relatedTarget))) return; // 宿主内部移动不重复触发
  clearTimeout(tipTimer);
  tipTimer = setTimeout(function(){
    var txt = t.getAttribute('data-tip');
    if (!txt) return;
    tipHost = t;
    tipEl.textContent = txt;
    tipEl.style.display = 'block';
    tipEl.style.opacity = '0';
    var r = t.getBoundingClientRect();
    var x = Math.min(Math.max(8, r.left + r.width / 2 - tipEl.offsetWidth / 2), window.innerWidth - tipEl.offsetWidth - 8);
    var y = r.top - tipEl.offsetHeight - 7;
    if (y < 8) y = r.bottom + 7; // 顶部放不下 → 显示在下方
    tipEl.style.left = Math.round(x) + 'px';
    tipEl.style.top = Math.round(y) + 'px';
    tipEl.style.opacity = '1';
  }, 150);
});
root.addEventListener('mouseout', function(e){
  var t = e.target && e.target.closest ? e.target.closest('[data-tip]') : null;
  if (!t || (e.relatedTarget && t.contains(e.relatedTarget))) return;
  tipHide();
});

function setPanel(v) {
  state.open = v;
  panel.classList.toggle('hide', !v);
  if (!v) {
    tipHide();
    var im = root.querySelector('.instmenu');
    if (im) im.remove();
    var ic = root.querySelector('#wd-inst');
    if (ic) ic.classList.remove('open');
    state.instMenuOpen = false;
  }
  detectTheme();
  if (v) {
    refresh(); renderTab();
    loadUpdateState();
    // 打开面板自动刷新：限免额度与积分强制回源（60s 节流，避免频繁开关面板重复打官方接口）
    if (Date.now() - (state.lastForceAt || 0) > 60000) forceRefresh();
  }
}

/* ---------------- 数据 ---------------- */
var refreshTimer = null;
var retryTimer = null;
var retryDelay = 0;
function clearRetry(){ if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; } retryDelay = 0; }
// 限免快照跨重置点自愈：缓存里含「剩余 0 且重置点刚过」的模型时，超过 60s 自动重拉一次
// （非 force，吃 daemon 端宽限窗短 TTL；查到恢复后的真实额度后回到正常 30s 节拍）
function maybeHealFreeQuota() {
  if (!state.open || !state.freeQuota || state.freeQuota.error || !Array.isArray(state.freeQuota.accounts)) return;
  var t = Date.now();
  var stale = state.freeQuota.accounts.some(function(a){
    return a && a.ok && (a.models || []).some(function(m){ return m && m.remaining <= 0 && m.resetAt && m.resetAt <= t && t - m.resetAt < 10 * 60 * 1000; });
  });
  if (!stale) return;
  var lastAt = state.freeQuota.at || 0;
  if (t - lastAt < 60000 || t - (state.fqHealAt || 0) < 60000) return;
  state.fqHealAt = t;
  loadFreeQuota().then(function(){ if (state.open) renderTab(); });
}

function refresh() {
  // license 状态随轮询轻量同行（旧 daemon 无此端点时回落 null → 视为未启用激活门，UI 不出现）
  return Promise.all([
    api('/api/accounts'),
    api('/api/license/status').catch(function(){ return null; }),
  ]).then(function(rs){
    var d = rs[0];
    clearRetry();
    state.license = rs[1] || null;
    state.accounts = d.accounts || [];
    state.suggestion = d.suggestion || null;
    state.current = d.current || null;
    state.loaded = true; state.conn = true;
    updateConn(true);
    loadUpdateState();
    if (state.open) {
      // 用户正在输入（备注/签到门控等表单）时跳过本拍重绘，避免 30s 轮询清掉未保存内容
      var ae = document.activeElement;
      if (ae && bodyEl.contains(ae) && /^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName)) return;
      maybeHealFreeQuota();
      renderTab();
    }
  }).catch(function(e){
    state.conn = false; updateConn(false);
    // 列表态才整体替换；详情视图保留原内容，仅更新连接徽章
    var hint = /failed to fetch/i.test(e.message || '')
      ? '本地服务未运行或正在重启，请运行 sbin/watchdog.sh start'
      : e.message;
    if (state.open && state.tab === 'accounts' && !state.detailUid) bodyEl.innerHTML = '<div class="empty">无法连接本地服务<br><span class="hint">' + esc(hint) + ' · 自动重连中</span></div>';
    // 断连退避重试（2s → 4s → 8s → 16s → 20s），daemon 恢复后自动重绘，无需手动刷新页面
    if (!retryTimer && state.open) {
      retryDelay = retryDelay ? Math.min(retryDelay * 2, 20000) : 2000;
      retryTimer = setTimeout(function(){ retryTimer = null; refresh(); }, retryDelay);
    }
  });
}
function updateConn(ok){
  var s = root.querySelector('#wd-stat');
  s.className = 'pstat' + (ok ? '' : ' off');
  root.querySelector('#wd-stat-t').textContent = ok ? '已连接' : '未连接';
  var site = root.querySelector('#wd-site');
  var d = state.current && state.current.domain;
  site.textContent = d ? '当前站点 · ' + d : '';
}
refreshTimer = setInterval(function(){ if (state.open) refresh(); }, 30000);
// 后台定期取 daemon 的更新状态（daemon 每 30 分钟回源 GitHub）：有新版本时图标亮起并提示
var updatePollTimer = setInterval(function(){ if (!document.hidden) loadUpdateState(); }, 5 * 60 * 1000);
var visHandler = function(){ if (!document.hidden) loadUpdateState(); };
document.addEventListener('visibilitychange', visHandler);
refresh();

// 限时免费额度快照（daemon 端 5 分钟缓存；force 才触发真实查询）
function loadFreeQuota(force) {
  if (state.freeQuotaFlight) return state.freeQuotaFlight;
  if (!force && state.freeQuota && !state.freeQuota.error) return Promise.resolve(state.freeQuota);
  var ep = state.epoch;
  state.freeQuotaFlight = (force
    ? api('/api/free-quota/refresh', { method:'POST', headers:{'Content-Type':'application/json'}, body:'{"refresh":true}' })
    : api('/api/free-quota'))
    .then(function(d){ if (ep !== state.epoch) return null; state.freeQuota = d; state.freeQuotaFlight = null; return d; },
          function(e){ if (ep !== state.epoch) return null; state.freeQuotaFlight = null; state.freeQuota = { error: (e && e.message) || '加载失败' }; return state.freeQuota; });
  return state.freeQuotaFlight;
}

// 强制刷新（手动点刷新按钮 / 打开面板自动触发）：限免额度与积分均跳过 daemon 5 分钟缓存回源官方接口，
// 完成后重绘当前 Tab。并发去重；manual=true 时给出 toast 反馈。
function forceRefresh(opts) {
  opts = opts || {};
  if (state.refreshing) return state.refreshing;
  state.lastForceAt = Date.now();
  var btn = root.querySelector('#wd-refresh');
  if (btn) btn.classList.add('spin');
  var ep = state.epoch;
  var p = Promise.all([
    loadFreeQuota(true),
    api('/api/health?refresh=1').catch(function(){ return null; }),
  ]).then(function(){
    if (ep !== state.epoch) return null;
    return refresh();
  }).then(function(){
    if (ep !== state.epoch) return;
    if (opts.manual) toast('额度与积分已刷新', true);
  }).catch(function(e){
    if (opts.manual) toast('刷新失败：' + ((e && e.message) || '未知错误'), false);
  }).then(function(){
    state.refreshing = null;
    var b = root.querySelector('#wd-refresh');
    if (b) b.classList.remove('spin');
  });
  state.refreshing = p;
  return p;
}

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
function syncUpdateTask(d){
  if (!d) return;
  state.update = d; updateBadge();
  var t = state.updateTask;
  if (!t || t.stage === 'error' || t.stage === 'done') return;
  if (d.phase === 'downloading' && d.progress) {
    t.stage = 'downloading';
    t.percent = Number(d.progress.percent) || 0;
    t.version = d.progress.version || d.targetVersion || t.version;
    t.asset = d.progress.asset || t.asset || '';
    t.done = d.progress.done; t.total = d.progress.total;
  } else if (d.phase === 'applying') {
    t.stage = 'applying'; t.percent = 100;
  } else if (d.phase === 'idle' && t.stage === 'restart' && t.version && d.current === t.version) {
    t.stage = 'done';
    if (state.updatePoll) { clearInterval(state.updatePoll); state.updatePoll = null; }
  }
  updateBadge(); paintUpdateModal();
}
function startUpdateApply(){
  if (updateRunning()) return;
  var ver = (state.update && (state.update.latest || state.update.targetVersion)) || '';
  state.updateTask = { stage: 'checking', percent: 0, version: ver, asset: '', done: 0, total: 0, error: '' };
  if (state.updatePoll) { clearInterval(state.updatePoll); state.updatePoll = null; }
  state.updatePoll = setInterval(function(){
    api('/api/release/status').then(function(d){ syncUpdateTask(d); }).catch(function(){
      var t = state.updateTask;
      if (!t || t.stage === 'error' || t.stage === 'done') return;
      t.stage = 'restart';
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
      t.stage = 'error'; t.error = (r && r.error) || '未知错误';
      if (state.updatePoll) { clearInterval(state.updatePoll); state.updatePoll = null; }
      updateBadge(); paintUpdateModal();
    })
    .catch(function(e){
      var t = state.updateTask; if (!t) return;
      t.stage = 'error'; t.error = (e && e.message) || '未知错误';
      if (state.updatePoll) { clearInterval(state.updatePoll); state.updatePoll = null; }
      updateBadge(); paintUpdateModal();
    });
}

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
    '<div class="hint" style="margin-bottom:10px">将全部账号备份（含应用级凭据）打包为 AES-256-GCM 加密文件，写入本机 <b>WorkDaddy/exports/</b>。口令用于加密，不会保存——忘记将无法解密。</div>' +
    '<input id="wd-exp-pw" type="password" placeholder="加密口令（≥6 位）" style="width:100%;padding:8px 10px;border:1px solid var(--wline);border-radius:9px;background:var(--wsoft);color:var(--wtext);font-size:13px;outline:none;margin-bottom:8px">' +
    '<div id="wd-exp-st" class="hint"></div>',
    '<button class="btn" data-x>取消</button><button class="btn pri" id="wd-exp-go">导出</button>');
  m.querySelector('[data-x]').addEventListener('click', closeModal);
  m.querySelector('#wd-exp-go').addEventListener('click', function(){
    var pw = m.querySelector('#wd-exp-pw').value;
    if (pw.length < 6) { m.querySelector('#wd-exp-st').innerHTML = '<span class="errc">口令至少 6 位</span>'; return; }
    var go = m.querySelector('#wd-exp-go'); go.disabled = true;
    m.querySelector('#wd-exp-st').innerHTML = '<span class="spin"></span> 加密导出中…';
    api('/api/export', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ passphrase:pw }) })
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
    '<input id="wd-imp-file" type="file" accept=".wdpool,application/json" style="width:100%;font-size:12px;margin-bottom:8px;color:var(--wt2)">' +
    '<input id="wd-imp-pw" type="password" placeholder="解密口令" style="width:100%;padding:8px 10px;border:1px solid var(--wline);border-radius:9px;background:var(--wsoft);color:var(--wtext);font-size:13px;outline:none;margin-bottom:8px">' +
    '<div id="wd-imp-st" class="hint"></div>',
    '<button class="btn" data-x>取消</button><button class="btn pri" id="wd-imp-go" disabled>导入</button>');
  m.querySelector('[data-x]').addEventListener('click', closeModal);
  m.querySelector('#wd-imp-file').addEventListener('change', function(){ m.querySelector('#wd-imp-go').disabled = !this.files || !this.files[0]; });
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

function renderSettings() {
  if (state.tab !== 'settings') return;
  if (!state.settings) {
    bodyEl.innerHTML = '<div class="empty"><span class="spin"></span> <div style="margin-top:8px">读取配置…</div></div>';
    Promise.all([
      api('/api/config'), api('/api/family'), api('/api/status').catch(function(){ return null; }),
      api('/api/capabilities').catch(function(){ return null; }),
      api('/api/ratelimit').catch(function(){ return null; }),
      api('/api/growth/keepalive/status').catch(function(){ return null; }),
      api('/api/release/status').catch(function(){ return null; })
    ])
      .then(function(rs){
        if (rs[6]) { state.update = rs[6]; updateBadge(); }
        state.settings = { config: rs[0].config || {}, family: rs[1], status: rs[2], caps: rs[3], rl: rs[4], ka: rs[5] };
        renderSettings();
      })
      .catch(function(){ state.settings = { config: {}, family: null, status: null }; renderSettings(); });
    return;
  }
  var d = state.settings;
  var cfg = d.config || {};
  var fam = d.family || { instances: [] };
  var st = d.status || {};
  // -- 通用 --
  var general = '<div class="group set">' +
    '<div class="setrow"><span class="k">自动签到 <span class="d">每拍只签当日未签账号，幂等</span></span><span class="ctl"><button class="btn ghost" id="wd-s-auto">' + (cfg.autoCheckin ? '已开启 · 点击关闭' : '已关闭 · 点击开启') + '</button></span></div>' +
    '<div class="setrow"><span class="k">巡签节奏 <span class="d">自动签到与健康巡检的拍间隔</span></span><span class="ctl"><select id="wd-s-tick">' +
      [3,5,10,15,30,60].map(function(v){ return '<option value="' + v + '"' + (Number(cfg.tickMinutes) === v ? ' selected' : '') + '>每 ' + v + ' 分钟</option>'; }).join('') + '</select></span></div>' +
    '<div class="setrow"><span class="k">签到门控 <span class="d">当日到点后才开签（本地时区）</span></span><span class="ctl"><input id="wd-s-gate" placeholder="HH:MM" value="' + esc(String(cfg.checkinAfter || '')) + '" style="width:76px"></span></div>' +
    '<div class="setrow"><span class="k">奖励巡收 <span class="d">每拍自动接取任务/领取奖励/兑换档位/旅行领取/抽奖（全走官方任务体系）</span></span><span class="ctl"><button class="btn ghost" id="wd-s-rsw">' + (cfg.autoRewardsSweep ? '已开启（默认开）' : '已关闭') + '</button></span></div>' +
    '<div class="setrow"><span class="k">令牌主动保活 <span class="d">到期前静默刷新令牌，减少「令牌失效→重新登录」</span></span><span class="ctl"><button class="btn ghost" id="wd-s-tk">' + (cfg.autoTokenRefresh !== false ? '已开启（默认开）' : '已关闭') + '</button></span></div>' +
    '<div class="setrow"><span class="k">活跃保活 <span class="d">云端会话激活刷当日活跃（默认关 · 每账号每日消耗一次模型调用）</span></span><span class="ctl"><button class="btn ghost" id="wd-s-ka">' + (cfg.autoKeepalive === true ? '已开启' : '已关闭（默认关）') + '</button></span></div>' +
    '<div class="setrow"><span class="k">工作目录修复 <span class="d">重建被删的会话工作目录（只建目录，不改会话内容）</span></span><span class="ctl"><button class="btn ghost" id="wd-s-cwd">' + (cfg.repairDirs === true ? '已开启' : '已关闭（默认关）') + '</button></span></div>' +
        '<div class="setrow"><span class="k">自动切号 <span class="d">当前账号失效/积分耗尽时自动切到最优健康账号（会话保留+完整切换链；sticky 账号不会被替换）</span></span><span class="ctl"><button class="btn ghost" id="wd-s-asw">' + (cfg.autoSwitch ? '已开启（默认关）' : '已关闭（默认关）') + '</button></span></div>' +
    '<div class="setrow"><span class="k">切号冷却 <span class="d">两次自动切号的最小间隔</span></span><span class="ctl"><select id="wd-s-aswcd">' +
      [60, 300, 900, 1800].map(function(v){ return '<option value="' + v + '"' + (Number(cfg.autoSwitchCooldownSec) === v ? ' selected' : '') + '>' + (v >= 60 ? (v / 60) + ' 分钟' : v + ' 秒') + '</option>'; }).join('') + '</select></span></div>' +
        '<div class="setrow"><span class="k">手动同步上限 <span class="s2 d">「会话」页手动同步条数；切换时全量复制源账号会话</span></span><span class="ctl"><select id="wd-s-keep">' +
      [10,30,50,100].map(function(v){ return '<option value="' + v + '"' + (Number(cfg.keepLimit) === v ? ' selected' : '') + '>' + v + ' 条</option>'; }).join('') + '</select></span></div>' +
    '<div class="setrow"><span class="k">操作确认提示 <span class="d">切换/停用账号的确认弹窗；已勾选「不再提示」时可在此恢复</span></span><span class="ctl"><button class="btn ghost" id="wd-s-reset-hints">' + (swSkipConfirm() ? '恢复切换确认' : '已开启') + '</button></span></div>' +
    '</div>';
  // -- 客户端 --
  var client = '<div class="group set">' +
    '<div class="setrow"><span class="k">CDP 面板通道 <span class="d">' + (st.cdp && st.cdp.connected ? '已连接 · ' + esc(String(st.cdp.port)) : '未连接（用启动脚本拉起）') + '</span></span><span class="ctl"><button class="btn ghost" id="wd-s-inject">重新注入</button></span></div>' +
    '<div class="setrow"><span class="k">重启客户端 <span class="d">写入凭据/失效重登录时使用</span></span><span class="ctl"><button class="btn ghost" id="wd-s-restart">重启</button></span></div>' +
    '</div>';
  // -- 实例家族 --
  var instRows = (fam.instances || []).map(function(inst){
    var cur = (state.instance || fam.selfId) === inst.id;
    return '<div class="setrow"><span class="k"><b style="font-size:12px">' + esc(inst.label) + (cur ? ' <span class="tag t-cur">管理中</span>' : '') + '</b>' +
      '<span class="d">' + (inst.running ? '运行中 · ' + esc(String(inst.accounts || 0)) + ' 账号 · ' + (inst.current || '未登录') : (inst.installed ? '未运行' : '未安装')) + '</span></span>' +
      '<span class="ctl">' +
      (inst.installed && !cur ? '<button class="btn ghost" data-imanage="' + esc(inst.id) + '">管理</button>' : '') +
      (!inst.running && inst.installed ? '<button class="btn ghost" data-istart="' + esc(inst.id) + '">启动</button>' : '') +
      '</span></div>';
  }).join('');
  var familySec = '<div class="group set">' + (instRows || '<div class="hint" style="padding:10px 12px">家族状态获取失败</div>') + '</div>' +
    '<div class="hint" style="margin:6px 2px 2px">也可点面板头部的实例胶囊随时切换管理。</div>';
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
  // -- 系统状态（能力自检降级提示 / 限流解封 / 今日活跃保活） --
  var caps = d.caps || null, rl = d.rl || null, ka = d.ka || null;
  var sysHtml = '';
  if (caps && caps.items) {
    var sSum = caps.summary || {};
    var abnormal = (caps.items || []).filter(function(i){ return i.status !== 'ok'; });
    sysHtml += '<div class="setrow"><span class="k">能力自检 <span class="d">' + esc('正常 ' + (sSum.ok || 0) + ' · 降级 ' + (sSum.degraded || 0) + ' · 不可用 ' + (sSum.down || 0)) + '</span></span><span class="ctl"><span class="tag ' + ((sSum.degraded || sSum.down) ? 't-g' : 't-ok') + '">' + ((sSum.degraded || sSum.down) ? '有降级' : '正常') + '</span></span></div>';
    abnormal.forEach(function(i){
      sysHtml += '<div class="setrow"><span class="k"><b style="font-size:12px">' + esc(i.label) + '</b><span class="d">' + esc(i.detail) + '</span></span><span class="ctl"><span class="tag ' + (i.status === 'down' ? 't-g' : '') + '">' + esc(i.status) + '</span></span></div>';
    });
  }
  var rlItems = (rl && rl.items) ? rl.items : [];
  if (rlItems.length) {
    rlItems.slice(0, 5).forEach(function(r){
      var when = r.resetAt ? new Date(r.resetAt).toLocaleString('zh-CN', { hour12: false }) : '未知';
      sysHtml += '<div class="setrow"><span class="k"><b style="font-size:12px">限流 · ' + esc(r.modelName || r.modelId) + '</b><span class="d">' + esc('code ' + r.reasonCode + (r.global ? ' · 模型全局' : '')) + ' · 预计解封 ' + esc(when) + (r.remainingMin != null ? esc('（剩 ' + r.remainingMin + ' 分钟）') : '') + '</span></span><span class="ctl"><span class="tag t-g">' + esc(r.remainingMin != null ? r.remainingMin + 'm' : '限流') + '</span></span></div>';
    });
  } else if (rl) {
    sysHtml += '<div class="setrow"><span class="k">模型限流 <span class="d">当前无活跃限流记录</span></span><span class="ctl"><span class="tag t-ok">正常</span></span></div>';
  }
  if (ka) {
    var todayKa = ka.today || {};
    var actN = Object.keys(todayKa).filter(function(k){ return todayKa[k] && todayKa[k].active === true; }).length;
    var kaN = Object.keys(todayKa).length;
    sysHtml += '<div class="setrow"><span class="k">今日活跃 <span class="d">' + esc(ka.lastRun ? '最近一轮 ' + new Date(ka.lastRun).toLocaleString('zh-CN', { hour12: false }) : '尚未执行活跃保活') + '</span></span><span class="ctl"><span class="tag ' + (kaN && actN < kaN ? '' : 't-ok') + '">' + esc(actN + (kaN ? ' / ' + kaN : '')) + '</span></span></div>';
  }
  if (!sysHtml) sysHtml = '<div class="hint" style="padding:10px 12px">系统状态暂不可用</div>';

  // -- 授权（仅构建启用激活门时显示；fail-open 构建无此区块） --
  var lic = state.license;
  var licSec = '';
  if (lic && lic.configured) {
    licSec = '<div class="group set">' +
      '<div class="setrow"><span class="k">激活状态 <span class="d">一次激活永久有效 · ' + (lic.active ? (lic.deviceBound ? '设备绑定码' : '批次码' + (lic.batch ? ' · ' + esc(lic.batch) : '')) : '自动化能力受限，账号页可激活') + '</span></span><span class="ctl"><span class="tag ' + (lic.active ? 't-ok' : 't-g') + '">' + (lic.active ? '已激活' : '未激活') + '</span>' + (lic.active ? '<button class="btn ghost sm" id="wd-lic-clear" style="margin-left:6px">清除激活</button>' : '') + '</span></div>' +
    '</div>';
  }
  bodyEl.innerHTML =
    '<div class="sh" style="margin:2px 2px 8px">通用</div>' + general +
    (licSec ? '<div class="sh" style="margin:13px 2px 8px">授权</div>' + licSec : '') +
    '<div class="sh" style="margin:13px 2px 8px">系统状态 <span class="sub">能力自检 · 限流 · 活跃保活</span></div><div class="group set">' + sysHtml + '</div>' +
    '<div class="sh" style="margin:13px 2px 8px">客户端</div>' + client +
    '<div class="sh" style="margin:13px 2px 8px">WorkBuddy 家族 <span class="sub">多实例管理与切换</span></div>' + familySec +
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
  q('#wd-s-auto').addEventListener('click', function(){
    if (!cfg.autoCheckin && licLocked()) { licNudge('自动签到'); return; }
    api('/api/config', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ autoCheckin: !cfg.autoCheckin }) })
      .then(function(r){ state.settings.config = r.config; toast(r.config.autoCheckin ? '自动签到已开启' : '自动签到已关闭', true); renderSettings(); })
      .catch(function(e){ toast('失败：' + e.message, false); });
  });
  q('#wd-s-tick').addEventListener('change', function(){
    api('/api/config', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ tickMinutes: Number(this.value) }) })
      .then(function(r){ state.settings.config = r.config; toast('巡签节奏已更新', true); })
      .catch(function(e){ toast('失败：' + e.message, false); });
  });
  q('#wd-s-gate').addEventListener('change', function(){
    var v = this.value.trim();
    if (v && !/^\d{1,2}:\d{2}$/.test(v)) { toast('格式应为 HH:MM', false); return; }
    api('/api/config', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ checkinAfter: v }) })
      .then(function(r){ state.settings.config = r.config; toast('签到门控已保存', true); })
      .catch(function(e){ toast('失败：' + e.message, false); });
  });
  q('#wd-s-rsw').addEventListener('click', function(){
    if (!cfg.autoRewardsSweep && licLocked()) { licNudge('奖励巡收'); return; }
    api('/api/config', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ autoRewardsSweep: !cfg.autoRewardsSweep }) })
      .then(function(r){ state.settings.config = r.config; toast(r.config.autoRewardsSweep ? '奖励巡收已开启' : '奖励巡收已关闭', true); renderSettings(); })
      .catch(function(e){ toast('失败：' + e.message, false); });
  });
  q('#wd-s-asw').addEventListener('click', function(){
    if (!cfg.autoSwitch && licLocked()) { licNudge('自动切号'); return; }
    api('/api/config', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ autoSwitch: !cfg.autoSwitch }) })
      .then(function(r){ state.settings.config = r.config; toast(r.config.autoSwitch ? '自动切号已开启' : '自动切号已关闭', true); renderSettings(); })
      .catch(function(e){ toast('失败：' + e.message, false); });
  });
  q('#wd-s-aswcd').addEventListener('change', function(){
    api('/api/config', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ autoSwitchCooldownSec: Number(this.value) }) })
      .then(function(r){ state.settings.config = r.config; toast('切号冷却已更新', true); })
      .catch(function(e){ toast('失败：' + e.message, false); });
  });
  q('#wd-s-keep').addEventListener('change', function(){
    api('/api/config', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ keepLimit: Number(this.value) }) })
      .then(function(r){ state.settings.config = r.config; toast('会话保留条数已更新', true); })
      .catch(function(e){ toast('失败：' + e.message, false); });
  });
  q('#wd-s-tk').addEventListener('click', function(){
    if (cfg.autoTokenRefresh === false && licLocked()) { licNudge('令牌保活'); return; }
    api('/api/config', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ autoTokenRefresh: cfg.autoTokenRefresh === false }) })
      .then(function(r){ state.settings.config = r.config; toast(r.config.autoTokenRefresh ? '令牌保活已开启' : '令牌保活已关闭', true); renderSettings(); })
      .catch(function(e){ toast('失败：' + e.message, false); });
  });
  q('#wd-s-ka').addEventListener('click', function(){
    if (!cfg.autoKeepalive && licLocked()) { licNudge('活跃保活'); return; }
    if (!cfg.autoKeepalive && !confirm('开启活跃保活？每个账号每天会消耗一次模型调用用于云端会话激活。')) return;
    api('/api/config', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ autoKeepalive: cfg.autoKeepalive !== true }) })
      .then(function(r){ state.settings.config = r.config; toast(r.config.autoKeepalive ? '活跃保活已开启' : '活跃保活已关闭', true); renderSettings(); })
      .catch(function(e){ toast('失败：' + e.message, false); });
  });
  q('#wd-s-cwd').addEventListener('click', function(){
    if (!cfg.repairDirs && licLocked()) { licNudge('工作目录修复'); return; }
    api('/api/config', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ repairDirs: cfg.repairDirs !== true }) })
      .then(function(r){ state.settings.config = r.config; toast(r.config.repairDirs ? '工作目录修复已开启' : '工作目录修复已关闭', true); renderSettings(); })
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
  bodyEl.querySelectorAll('[data-imanage]').forEach(function(b){
    b.addEventListener('click', function(){ switchInstance(b.dataset.imanage, null); });
  });
  bodyEl.querySelectorAll('[data-istart]').forEach(function(b){
    b.addEventListener('click', function(){
      if (licLocked()) { licNudge('多实例管理'); return; }
      b.disabled = true; b.textContent = '启动中…';
      api('/api/family/start', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ id:b.dataset.istart }) })
        .then(function(){ toast('实例已启动', true); state.settings = null; renderSettings(); })
        .catch(function(e){ b.disabled = false; b.textContent = '启动'; toast('启动失败：' + e.message, false); });
    });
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

/* ---------------- 自动化 Tab：自动签到调度器 ---------------- */
function loadAuto() {
  var ep = state.epoch;
  return api('/api/scheduler').then(function(d){ if (ep !== state.epoch) return; state.auto = d; })
    .catch(function(e){ if (ep !== state.epoch) return; state.auto = { error: e.message }; });
}
function renderAuto() {
  if (state.tab !== 'auto') return;
  if (state.auto && state.auto.error) { renderLoadError(state.auto.error, function(){ state.auto = null; loadAuto().then(renderAuto); }); return; }
  if (!state.auto) {
    bodyEl.innerHTML = '<div class="empty"><span class="spin"></span> <div style="margin-top:8px">加载调度器状态…</div></div>';
    loadAuto().then(renderAuto); return;
  }
  var d = state.auto;
  var autoLocked = d.pro === false; // scheduler.status 返回 pro 字段；未激活时开关引导激活，「立即执行」恒免费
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
    '<button class="btn ghost" id="wd-auto-run">立即执行</button></span></div>' +
    '<div class="runway" style="margin-bottom:12px">' +
    '<div class="r"><span class="t">节奏</span>每 ' + esc(String(Math.round(d.tickMinutes || 15))) + ' 分钟一拍 · 启动后自动首轮 · 每账号每日幂等</div>' +
    '<div class="r"><span class="t">上轮</span>' + (d.lastRun ? esc(fmtTime(d.lastRun)) + '（' + esc(d.lastTrigger === 'manual' ? '手动' : d.lastTrigger === 'boot' ? '启动' : '定时') + '）' : '尚未执行') + '</div>' +
    '<div class="r"><span class="t">今日</span>已签 <b class="num">' + esc(String(today.ok)) + '</b> / ' + esc(String(today.total)) + (today.failed ? '　<span class="errc">失败 ' + esc(String(today.failed)) + '</span>' : '') + '</div>' +
    '<div class="r"><span class="t">巡收</span>' + (d.autoRewardsSweep ? '自动开启' : '自动关闭') + ' · ' +
      (d.lastSweepAt ? esc(fmtTime(d.lastSweepAt)) + ' ' + esc(swParts.length ? swParts.join(' · ') : '无可收奖励') : '尚未执行') +
      (swErrs.length ? '　<span class="errc">异常 ' + esc(String(swErrs.length)) + '</span>' : '') + '</div>' +
    swErrHtml + '</div>' +
    '<div class="group">' + (rows || '<div class="empty" style="padding:14px">池内暂无启用账号</div>') + '</div>' +
    '<div class="hint" style="margin-top:11px">奖励巡收（任务接取/领取、档位兑换、旅行、盲盒、抽奖）随每拍自动执行；令牌保活、活跃保活、防休眠与自启在「系统」页管理。全程纯 HTTP 直调官方 API，不做任何页面操作。</div>';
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
      .then(function(r){ state.auto = null; loadAuto().then(renderAuto); toast('巡签一轮完成：成功 ' + (r.success || 0) + ' · 已签 ' + (r.skippedAlready || 0) + ' · 失败 ' + (r.failed || 0), (r.failed || 0) === 0); })
      .catch(function(e){ b.disabled = false; b.textContent = '立即执行'; toast('执行失败：' + e.message, false); });
  });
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
          if (p.status === 'error') return reject(new Error(p.error || '切换失败'));
          resolve(p.result || p);
        })
        .catch(function(e){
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
    '<div class="hint" style="margin-bottom:12px">将执行：备份当前 → 写入目标凭据 → 会话保留（后台全量复制源账号会话）+ 记忆迁移 → 页面导航生效（必要时自动重启客户端）；不阻塞使用，中途退出也会在后台补同步。</div>' +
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
    api('/api/switch', {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({id:id})})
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
        mark(0,'done',okc);
        var box = m.querySelector('.bb'); var first = box.querySelector('.hint');
        var err = document.createElement('div'); err.className = 'hint'; err.style.color = e.busy ? 'var(--wo-t)' : 'var(--wr-t)';
        var st1 = m.querySelectorAll('.step')[1];
        if (e.busy) {
          // 上一轮切换仍在进行（身份校验/重启客户端可能耗时 1 分钟），不是失败
          if (st1) { st1.className = 'step doing'; st1.querySelector('.sic').innerHTML = spin; }
          err.textContent = '已有切换正在进行（' + e.message + '），请等待其完成后再试';
        } else {
          if (st1) { st1.className = 'step'; st1.querySelector('.sic').innerHTML = ICONS.x; st1.querySelector('.sic').style.color = 'var(--wr-t)'; }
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
})();
