/* panel/src/02-dom-icons.js · 注入面板片段（由 panel/panel.js 按序拼入同一 IIFE） */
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

