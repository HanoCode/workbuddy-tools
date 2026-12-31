'use strict';
// client-profiles.js —— WorkBuddy 家族 4 实例的唯一注册表（零依赖、纯数据）。
// 只管理 WorkBuddy / CodeBuddy 的 CN / AI 四个官方客户端；不纳管其他工具。
//   kind: 'desktop' = 独立官方客户端，可启停独立 daemon（family 实例模型，独立端口/数据目录）。
// 另导出 CDP target 判据（targetProfile / isClientTarget），供 channels/cdp.js 决定注入哪些页面。
// appdiscover.js 的扫描仍以系统实际存在的文件为准：注册表只提供匹配规则。

// 顺序即 hintProfile 的优先级：AI 先于通用 CN 名（通用名会抢走组合名，必须排最后）
const PROFILES = [
  { id: 'workbuddy-ai', label: 'WorkBuddy AI', appName: 'WorkBuddy AI', kind: 'desktop', apiPort: 47836, cdpPort: 9225,
    match: /workbuddy\s*ai|workbuddyai/i, authName: 'workbuddy-desktop-ai.info', wbRoot: '.workbuddy-ai', dataDir: 'WorkDaddy-AI-lite' },
  { id: 'codebuddy-ai', label: 'CodeBuddy AI', appName: 'CodeBuddy AI', kind: 'desktop', apiPort: 47835, cdpPort: 9227,
    match: /codebuddy\s*ai|codebuddyai/i, authName: 'codebuddy-desktop-ai.info', wbRoot: '.workbuddy-ai', dataDir: 'WorkDaddy-CodeBuddy-AI' },
  { id: 'codebuddy-cn', label: 'CodeBuddy CN', appName: 'CodeBuddy', kind: 'desktop', apiPort: 47834, cdpPort: 9224,
    match: /codebuddy(?!\s*ai)/i, authName: 'codebuddy-desktop.info', wbRoot: '.workbuddy', dataDir: 'WorkDaddy-CodeBuddy-CN' },
  { id: 'workbuddy-cn', label: 'WorkBuddy CN', appName: 'WorkBuddy', kind: 'desktop', apiPort: 47832, cdpPort: 9222,
    match: /workbuddy(?!\s*ai)/i, authName: 'workbuddy-desktop.info', wbRoot: '.workbuddy', dataDir: 'WorkDaddy' },
];

const BY_ID = new Map(PROFILES.map((p) => [p.id, p]));
const IDS = PROFILES.map((p) => p.id);
const DESKTOP = PROFILES.filter((p) => p.kind === 'desktop');

function byId(id) { return BY_ID.get(String(id || '')) || null; }
const MATCH_ORDER = ['workbuddy-ai', 'codebuddy-ai', 'codebuddy-cn', 'workbuddy-cn'];
function hintProfile(text) {
  const n = String(text || '');
  for (const id of MATCH_ORDER) { const p = BY_ID.get(id); if (p && p.match.test(n)) return id; }
  for (const p of PROFILES) if (p.match.test(n)) return p.id;
  return null;
}
function anyMatch(text) { return PROFILES.some((p) => p.match.test(String(text || ''))); }

// CDP 渲染页识别的唯一来源：只认注册表中 desktop 类客户端，特征由 appName 派生。
//   自定义协议  <slug>-app://   （如 qoder-app://，仅当注册表含该客户端时生效）
//   macOS 包路径 /<App>( AI)?.app/ （实测 WorkBuddy: file:///Applications/WorkBuddy.app/…）
//   title 品牌前缀（实测 WorkBuddy: "WorkBuddy"）
// 刻意不用宽松的 match 文本规则：第三方页面里出现品牌字样不得被当成客户端注入面板。
function targetProfile(url, title) {
  const u = String(url || ''), t = String(title || '');
  let best = null;
  for (const p of DESKTOP) {
    const base = String(p.appName || '').replace(/\s+(AI|CN)$/i, '').trim();
    if (!base) continue;
    const esc = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const slug = base.toLowerCase().replace(/\s+/g, '');
    // AI 版包名为 "<Base> AI.app"；非 AI 版为 "<Base>.app"。分开匹配避免 CN 端口被误标成 AI profile
    const isAI = /\s+AI$/i.test(String(p.appName || ''));
    const bundle = isAI
      ? new RegExp(`/${esc}(?:\\s|%20)AI\\.app/`, 'i')
      : new RegExp(`/${esc}(?:\\s|%20)?\\.app/`, 'i');
    const titleRe = isAI ? new RegExp(`^${esc}\\s+AI$`, 'i') : new RegExp(`^${esc}(?:\\s+CN)?$`, 'i');
    const hit = new RegExp(`^${slug}-app://`, 'i').test(u)
      || bundle.test(u)
      || titleRe.test(t);
    if (hit && (!best || String(p.appName).length > String(best.appName).length)) best = p;
  }
  return best ? best.id : null;
}
function isClientTarget(url, title) { return targetProfile(url, title) !== null; }

module.exports = { PROFILES, BY_ID, IDS, DESKTOP, byId, hintProfile, anyMatch, targetProfile, isClientTarget };
