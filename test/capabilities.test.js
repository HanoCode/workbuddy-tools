'use strict';
// 能力矩阵 ↔ 路由 / 面板一致性护栏（借鉴 NextAgentX capability.rs 的跨层护栏测试思路）。
// 与 http-security.test.js 的 PRO_PATHS ↔ 真实路由断言并列：漂移在 CI 暴露，而不是等 UI 隐藏。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-caps-'));
process.env.WD_DATA_DIR = path.join(TMP, 'data');
fs.mkdirSync(process.env.WD_DATA_DIR, { recursive: true });

const adapter = require('../daemon/adapter.js');
const { EXT_ROUTES } = require('../daemon/routes.js');
const sources = require('./sources.js');
const ROOT = sources.ROOT;

const ADAPTER_SRC = sources.read('daemon', 'adapter.js');
// 实现枚举 = probeCapabilities 里所有 add('id', ...) 的首参
const IMPL_CAPS = new Set([...ADAPTER_SRC.matchAll(/\badd\('([a-z0-9_-]+)'/g)].map((m) => m[1]));

test('能力矩阵：probeCapabilities 每个 id 都在实现枚举内，状态与汇总自洽', () => {
  const out = adapter.probeCapabilities({});
  assert.ok(Array.isArray(out.items) && out.items.length > 0, '能力自检应产出条目');
  for (const i of out.items) {
    assert.ok(IMPL_CAPS.has(i.id), `未登记能力 ${i.id}`);
    assert.ok(['ok', 'degraded', 'down'].includes(i.status), `非法状态 ${i.status}`);
    assert.ok(typeof i.label === 'string' && i.label, `能力 ${i.id} 缺标签`);
    assert.ok(typeof i.detail === 'string', `能力 ${i.id} 缺说明`);
  }
  assert.strictEqual(out.summary.ok + out.summary.degraded + out.summary.down, out.items.length);
  assert.strictEqual(typeof out.checkedAt, 'number');
});

test('能力矩阵：只读自检、失败降级不锁死（能力枚举与用户偏好正交）', () => {
  assert.ok(IMPL_CAPS.size >= 5, '能力枚举过少，可能漏登记');
  assert.ok(IMPL_CAPS.has('keyring') && IMPL_CAPS.has('sqlite') && IMPL_CAPS.has('cdp'));
  // 每组探测都包在 try/catch 中：任一能力失效只降级该项
  const probe = ADAPTER_SRC.slice(ADAPTER_SRC.indexOf('function probeCapabilities'));
  const tries = (probe.match(/\btry\s*\{/g) || []).length;
  assert.ok(tries >= 4, `探测分组 ${tries} 少于预期，降级可能被吞掉`);
  assert.ok(!/process\.exit|throw\s+new\s+Error/.test(probe), '能力自检不得抛错终止 daemon');
});

test('路由表 ↔ handlers：EXT_ROUTES 每项都有处理器实现', () => {
  const hsrc = sources.read('daemon', 'handlers.js');
  const methods = new Set(EXT_ROUTES.map((r) => r[0]));
  assert.ok(methods.has('GET') && methods.has('POST'));
  for (const [method, p, handler] of EXT_ROUTES) {
    // 方法定义、或 switchFlow 解构后的简写属性（switchStart / switchPoll）
    const defined = new RegExp(`(^|\\n)\\s*(async\\s+)?${handler}\\s*\\(`).test(hsrc)
      || new RegExp(`(^|\\n)\\s*${handler}\\s*[,}]`).test(hsrc);
    assert.ok(defined, `${method} ${p} 的处理器 ${handler} 未实现`);
  }
});

test('面板系统页 ↔ 路由：SYS_PATHS 引用的每个端点都真实存在', () => {
  const psrc = sources.read('panel', 'src', '07-usage-system.js');
  const serverSrc = sources.readServer();
  // 只看 SYS_PATHS 常量区块，避免把 sysAction 里的 URL 拼接片段当成端点
  const sysBlock = psrc.slice(psrc.indexOf('var SYS_PATHS'), psrc.indexOf('function loadSystem'));
  const paths = [...sysBlock.matchAll(/'(\/api\/[a-zA-Z0-9/_-]+)(\?[^']*)?'/g)].map((m) => m[1]);
  assert.ok(paths.length >= 10, '系统页端点清单过少');
  const extPaths = new Set(EXT_ROUTES.map((r) => r[1]));
  for (const p of paths) {
    assert.ok(extPaths.has(p) || serverSrc.includes(`p === '${p}'`), `面板引用了不存在的端点 ${p}`);
  }
});

test('面板启停未激活走激活引导而非 403，且不扩大 PRO_PATHS', () => {
  const psrc = sources.read('panel', 'src', '07-usage-system.js');
  const famBlock = psrc.slice(psrc.indexOf('var famArr'));
  assert.ok(/licLocked\(\)/.test(famBlock), '纳管行应有未激活视觉降级');
  assert.ok(/act, dim\)/.test(famBlock), '未激活时启停按钮应灰显');
  const actBlock = psrc.slice(psrc.indexOf("act.indexOf('启动:')"), psrc.indexOf("act === '回收备份'"));
  assert.ok(/if \(licLocked\(\)\) return licNudge\(/.test(actBlock), '启停点击应先走激活引导，不触发 403');
  const lsrc = sources.read('daemon', 'license.js');
  for (const p of ['/api/logs', '/api/network/status', '/api/scheduled-checkin', '/api/ratelimit/scan', '/api/cloud-checkin/export']) {
    assert.ok(!lsrc.includes(' ' + p), `不应把新增端点纳入 Pro 门: ${p}`);
  }
});

test('云端凭据导出端点：注册但不进系统页自动拉取清单', () => {
  const psrc = sources.read('panel', 'src', '07-usage-system.js');
  const sysBlock = psrc.slice(psrc.indexOf('var SYS_PATHS'), psrc.indexOf('function loadSystem'));
  assert.ok(EXT_ROUTES.some((r) => r[0] === 'GET' && r[1] === '/api/cloud-checkin/export'), '导出端点未注册');
  assert.ok(!sysBlock.includes('/api/cloud-checkin/export'), '含明文凭据的端点不得随系统页自动拉取');
  assert.ok(psrc.includes("act === '使用说明'"), '云端签到行缺少使用说明入口');
  assert.ok(psrc.includes('function showCloudGuide') && psrc.includes('id="wd-cloud-copy"'), '说明弹窗内缺少复制按钮');
  assert.ok(psrc.includes("api('/api/cloud-checkin/export')"), '弹窗复制未接导出端点');
  assert.ok(!sysBlock.includes('/api/cloud-checkin/export'), '含明文凭据的端点仍不得随系统页自动拉取');
  const hsrc = sources.read('daemon', 'handlers.js');
  assert.ok(/cloudCheckinExport\(params\)/.test(hsrc), '处理器缺失');
});
