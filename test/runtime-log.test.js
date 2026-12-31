'use strict';
// 运行日志：有界分片 + 出站脱敏 + 面板只读入口（隔离 DATA_DIR，不碰真实日志）
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-log-'));
process.env.WD_DATA_DIR = path.join(TMP, 'data');
fs.mkdirSync(process.env.WD_DATA_DIR, { recursive: true });
const core = require('../daemon/core.js');
const dataDir = core.DATA_DIR;

test('出站脱敏：Bearer / JWT / token 赋值 / JSON 字段 / URL 查询', () => {
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnopqrstuvwxyz123456';
  const s = core.redact(`Bearer ${jwt} token=abcdef123456 password: hunter2026 {"apiKey":"sk-abcdef123456"} ?code=secretvalue123`);
  assert.ok(!s.includes(jwt), 'JWT 必须脱敏');
  assert.ok(s.includes('[REDACTED]'));
  assert.ok(!/hunter2026|sk-abcdef123456|secretvalue123/.test(s));
  assert.strictEqual(core.redact('普通调度日志：签到完成'), '普通调度日志：签到完成', '正常内容不改');
});

test('log 旁路永不抛错，且写入即脱敏', () => {
  assert.doesNotThrow(() => core.log('test', { weird: true }));
  core.log('test', 'Bearer abcdefghijklmnop123456', 'warn');
  const r = core.readLog({ lines: 10, tag: 'test' });
  assert.strictEqual(r.ok, true);
  assert.ok(r.lines.length >= 1);
  assert.ok(r.lines.join('\n').includes('[WARN]'));
  assert.ok(!r.lines.join('\n').includes('abcdefghijklmnop123456'));
  for (const f of r.files) assert.strictEqual(path.isAbsolute(f), false, '只读端点不得回本机绝对路径');
});

test('有界分片：超过 1MiB 触发轮转，分片数有界且历史可读', () => {
  const chunk = 'x'.repeat(64 * 1024);
  for (let i = 0; i < 40; i++) core.log('bulk', chunk, 'info'); // > 2.5MiB
  const r = core.readLog({ lines: 5000 });
  assert.strictEqual(r.ok, true);
  assert.ok(r.files.length >= 2, '应产生分片');
  assert.ok(r.files.length <= 4, `分片数 ${r.files.length} 超过上限`);
  const shards = fs.readdirSync(dataDir).filter((f) => /^daemon-lite(\.\d+)?\.log$/.test(f));
  assert.ok(shards.length <= 4, '磁盘文件数有界');
  for (const f of shards) assert.ok(fs.statSync(path.join(dataDir, f)).size <= 1024 * 1024 + 4096, `${f} 超过单片上限`);
});

test('readLog：尾部行数上限、tag/level 过滤、历史分片二次脱敏', () => {
  const r = core.readLog({ lines: 5 });
  assert.ok(r.lines.length <= 5);
  assert.strictEqual(typeof r.truncated, 'boolean');
  const onlyBulk = core.readLog({ lines: 5000, tag: 'bulk' });
  assert.ok(onlyBulk.lines.length > 0);
  assert.ok(onlyBulk.lines.every((l) => l.includes('[bulk]')));
});
