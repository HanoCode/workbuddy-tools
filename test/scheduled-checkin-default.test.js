'use strict';
// daemon 首次启动默认开启系统定时签到：只测决策纯函数与启动接线，不真的安装系统任务/不出网
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-scheddefault-'));
process.env.WD_DATA_DIR = path.join(TMP, 'data');
fs.mkdirSync(process.env.WD_DATA_DIR, { recursive: true });
const s = require('../daemon/scheduled-checkin.js');

test('shouldAutoEnable：仅未决策 + 平台支持 + 未安装时自动开启', () => {
  assert.strictEqual(s.shouldAutoEnable({ decided: false }, { supported: true, enabled: false }), true);
  assert.strictEqual(s.shouldAutoEnable({ decided: true }, { supported: true, enabled: false }), false, '用户已决策（含显式关闭）不得再次拉起');
  assert.strictEqual(s.shouldAutoEnable({ decided: false }, { supported: true, enabled: true }), false, '已安装不重复安装');
  assert.strictEqual(s.shouldAutoEnable({ decided: false }, { supported: false, enabled: false }), false, '不支持平台跳过');
  assert.strictEqual(s.shouldAutoEnable(null, { supported: true, enabled: false }), false);
  assert.strictEqual(s.shouldAutoEnable({ decided: false }, null), false);
});

test('默认配置：开启态 + 09:05 + 未决策，install/uninstall 都会写 decided', () => {
  const c = s.readConfig();
  assert.strictEqual(c.enabled, true);
  assert.strictEqual(c.hour, 9);
  assert.strictEqual(c.minute, 5);
  assert.strictEqual(c.decided, false);
  const src = fs.readFileSync(path.join(ROOT, 'daemon', 'scheduled-checkin.js'), 'utf8');
  assert.ok(/writeConfig\(\{ \.\.\.c, decided: true \}\)/.test(src), 'install/uninstall 未写 decided');
  assert.ok(src.includes('function ensureDefault()') && src.includes('function shouldAutoEnable('));
  assert.ok(src.includes('r.ok === false') && src.includes('decided: false'), '安装失败须撤销决策，否则默认开启被永久锁死');
});

test('daemon 启动接线与导出：首次启动调用 ensureDefault，异常不阻断', () => {
  assert.strictEqual(typeof s.ensureDefault, 'function');
  assert.strictEqual(typeof s.shouldAutoEnable, 'function');
  const d = fs.readFileSync(path.join(ROOT, 'daemon', 'daemon.js'), 'utf8');
  assert.ok(d.includes("require('./scheduled-checkin.js').ensureDefault()"), 'daemon 未接入默认开启');
  assert.ok(/\.catch\(\(e\) => log\('schedcheckin'/.test(d), '默认开启失败须记日志而非抛错');
});
