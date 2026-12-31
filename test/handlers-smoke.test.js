'use strict';
// 关键端点 handler 实调护栏：路由表 / 源码字符串断言无法发现「模块未 require」这类运行期 ReferenceError。
// 只调用只读 handler，不触发签到、定时任务安装、切换等有副作用的操作。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-handlers-'));
process.env.WD_DATA_DIR = path.join(TMP, 'data');
fs.mkdirSync(process.env.WD_DATA_DIR, { recursive: true });

const { createHandlers } = require('../daemon/handlers.js');
const { EXT_ROUTES } = require('../daemon/routes.js');

const h = createHandlers({
  cdp: { probe: async () => ({}) }, cdpPort: 9222, port: 47832,
  version: '0.6.0', switchFlow: {}, getBootClientState: () => ({}), exitForUpdate: () => {},
});

// handler 名 → 入参；均对应 GET 端点，无写盘 / 无出网副作用
const SMOKE = [
  ['capabilities', { refresh: true }],
  ['logRead', { lines: 10 }],
  ['networkStatus', {}],
  ['scheduledCheckinStatus', {}],
  ['cloudCheckinExport', {}],
];

test('新增端点 handler 实调：无 ReferenceError 且返回结构化结果', async () => {
  for (const [name, params] of SMOKE) {
    assert.strictEqual(typeof h[name], 'function', `${name} 未接线`);
    let r;
    try { r = await h[name](params); }
    catch (e) {
      assert.fail(`${name} 抛运行期异常：${e.message}（多为漏 require 模块）`);
    }
    assert.ok(r && typeof r === 'object', `${name} 应返回对象`);
    assert.strictEqual(typeof r.ok, 'boolean', `${name} 缺 ok 字段`);
    // 业务失败（如无登录令牌）允许；运行期接线错误不允许
    if (r.ok === false) assert.ok(!/is not defined|内部错误/.test(String(r.error || '')), `${name} 失败原因异常：${r.error}`);
  }
});

test('GET 新端点在 EXT_ROUTES 与 createHandlers 结果间一致', () => {
  const NEW = ['/api/logs', '/api/network/status', '/api/scheduled-checkin', '/api/cloud-checkin/export', '/api/capabilities'];
  for (const p of NEW) {
    const row = EXT_ROUTES.find((r) => r[0] === 'GET' && r[1] === p);
    assert.ok(row, `路由缺失 ${p}`);
    assert.strictEqual(typeof h[row[2]], 'function', `${p} → ${row[2]} 未接线`);
  }
});
