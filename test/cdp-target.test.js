'use strict';
// 注入链路护栏：CDP target 选择必须按 client-profiles 注册表只认 WorkBuddy 家族 4 客户端，
// 且不得把第三方页面 / 其他工具（Qoder、Trae）当成客户端注入面板。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const cp = require(path.join(ROOT, 'daemon', 'client-profiles.js'));
const { CdpChannel } = require(path.join(ROOT, 'daemon', 'channels', 'cdp.js'));

// 2026-12-31 本机只读实测形状（脱敏）
const QODER = {
  type: 'page',
  title: 'qoder-app://renderer/index.html?workbenchScope=primary&amp;navigationWindowId=4c45ccfc',
  url: 'qoder-app://renderer/index.html?workbenchScope=primary&navigationWindowId=4c45ccfc#/',
};
const WORKBUDDY = {
  type: 'page', title: 'WorkBuddy',
  url: 'file:///Applications/WorkBuddy.app/Contents/Resources/app.asar/renderer/index.html?locale=zh-CN',
};

async function probeWith(targets) {
  const orig = globalThis.fetch;
  globalThis.fetch = async () => ({ json: async () => targets });
  try { return await new CdpChannel({ port: 9229 }).probe(); }
  finally { globalThis.fetch = orig; }
}

test('注册表识别：WorkBuddy / CodeBuddy 的 CN / AI 四种形状', () => {
  assert.strictEqual(cp.targetProfile(WORKBUDDY.url, WORKBUDDY.title), 'workbuddy-cn');
  assert.strictEqual(cp.targetProfile('file:///Applications/WorkBuddy AI.app/Contents/renderer/index.html', ''), 'workbuddy-ai');
  assert.strictEqual(cp.targetProfile('file:///Applications/CodeBuddy.app/Contents/renderer/index.html', ''), 'codebuddy-cn');
  assert.ok(cp.isClientTarget('file:///Applications/CodeBuddy AI.app/Contents/renderer/index.html', ''));
  assert.ok(cp.isClientTarget('', 'WorkBuddy'));
  assert.ok(cp.isClientTarget('', 'CodeBuddy AI'));
});

test('护栏：其他工具 / 第三方网页 / 空 target / 工具自身 .app 均不识别', () => {
  assert.strictEqual(cp.isClientTarget(QODER.url, QODER.title), false, 'Qoder 不再纳管，不得注入');
  assert.strictEqual(cp.targetProfile(QODER.url, QODER.title), null);
  assert.strictEqual(cp.isClientTarget('trae-app://renderer/index.html#/', ''), false);
  assert.strictEqual(cp.isClientTarget('https://example.com/workbuddy-pricing', 'WorkBuddy 价格'), false);
  assert.strictEqual(cp.isClientTarget('http://127.0.0.1:50262/static-html/guest.html', 'markdown'), false);
  assert.strictEqual(cp.isClientTarget('', ''), false);
  assert.strictEqual(cp.isClientTarget('file:///Applications/WorkBuddy Tools.app/Contents/MacOS/launch', ''), false);
});

test('CdpChannel.probe 回归：WorkBuddy 主页面仍选中，iframe 不参与', async () => {
  const iframe = { type: 'iframe', title: 'http://127.0.0.1:50262/static-html/guest.html', url: 'http://127.0.0.1:50262/static-html/guest.html' };
  const t = await probeWith([iframe, WORKBUDDY]);
  assert.ok(t);
  assert.strictEqual(t.title, 'WorkBuddy');
});

test('CdpChannel.probe 拒绝 Qoder 与第三方混合列表', async () => {
  const t = await probeWith([
    QODER,
    { type: 'page', title: 'WorkBuddy 价格', url: 'https://example.com/workbuddy-pricing' },
    { type: 'page', title: '', url: '' },
  ]);
  assert.strictEqual(t, null);
});

test('接线护栏：cdp.js 走注册表判据，注入装配清单含系统页片段', () => {
  const src = fs.readFileSync(path.join(ROOT, 'daemon', 'channels', 'cdp.js'), 'utf8');
  assert.ok(/clientProfiles\.isClientTarget/.test(src), 'score() 必须调用注册表判据');
  assert.ok(!/WorkBuddy\(?: AI\)\?\|CodeBuddy/.test(src), '旧的品牌硬编码正则应已移除');
  const parts = require(path.join(ROOT, 'panel', 'panel.js')).PARTS;
  assert.ok(parts.includes('07-usage-system.js'), '系统页片段仍在注入装配清单内');
});
