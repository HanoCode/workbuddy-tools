'use strict';
// 限流台账「反证优先」与只读扫描回归（隔离 DATA_DIR、合成 jsonl、不出网）。
// 对应实测 A：resetAt 未过但限流后已有成功模型活动时，不应再判「仍受限」。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-evidence-'));
process.env.WD_DATA_DIR = path.join(TMP, 'data');
fs.mkdirSync(process.env.WD_DATA_DIR, { recursive: true });

const ratelimit = require('../daemon/ratelimit.js');
const scan = require('../daemon/ratelimit-scan.js');

test('反证优先：有成功模型活动后 active=false / recovered=true，无反证则仍受限', () => {
  ratelimit.clear({});
  const now = Date.now();
  ratelimit.record({ uid: 'u1', modelId: 'sonnet-4-5', reasonCode: 6004, resetAt: now + 2 * 3600e3, source: 'verify' });
  let l = ratelimit.list({});
  assert.strictEqual(l.items.length, 1);
  assert.strictEqual(l.items[0].active, true);
  assert.strictEqual(l.items[0].recovered, false);
  assert.strictEqual(l.items[0].remainingMin, 120);

  const marked = ratelimit.markEvidence([{ uid: 'u1', modelId: 'sonnet-4-5', at: Date.now() + 60000 }]);
  assert.strictEqual(marked.updated, 1);
  l = ratelimit.list({});
  assert.strictEqual(l.items.length, 0, '反证优先：默认只列仍受限，恢复实证后不再出现');
  assert.strictEqual(l.active, 0);
  const all = ratelimit.list({ activeOnly: false });
  assert.strictEqual(all.items.length, 1, '记录保留，只改判定口径');
  assert.strictEqual(all.items[0].active, false);
  assert.strictEqual(all.items[0].recovered, true);
  assert.ok(all.items[0].evidenceAt > all.items[0].observedAt);
  assert.strictEqual(all.byUid.u1[0].recovered, true);
});

test('反证时序：早于 observedAt 的活动不算反证；跨账号/跨模型不误匹配', () => {
  ratelimit.clear({});
  const now = Date.now();
  ratelimit.record({ uid: 'u1', modelId: 'm1', reasonCode: 6000, resetAt: now + 3600e3 });
  const r0 = ratelimit.list({ activeOnly: false }).items[0];
  assert.strictEqual(ratelimit.markEvidence([
    { uid: 'u1', modelId: 'm1', at: r0.observedAt - 1000 },
    { uid: 'u2', modelId: 'm1', at: now + 1000 },
    { uid: 'u1', modelId: 'm2', at: now + 1000 },
  ]).updated, 0);
  assert.strictEqual(ratelimit.list({}).items[0].active, true);
});

test('模型全局判定：已有恢复实证的记录不再计入 global', () => {
  ratelimit.clear({});
  const now = Date.now();
  const resetAt = now + 3600e3;
  ratelimit.record({ uid: 'u1', modelId: 'm1', reasonCode: 6004, resetAt });
  ratelimit.record({ uid: 'u2', modelId: 'm1', reasonCode: 6004, resetAt });
  assert.strictEqual(ratelimit.list({ activeOnly: false }).items[0].global, true);
  ratelimit.markEvidence([{ uid: 'u2', modelId: 'm1', at: Date.now() + 5000 }]);
  const items = ratelimit.list({ activeOnly: false }).items;
  assert.strictEqual(items.find((x) => x.uid === 'u1').global, false, 'u2 已恢复，u1 不再判模型全局');
  assert.strictEqual(items.find((x) => x.uid === 'u2').global, true, 'u1 仍受限，u2 侧仍可见他号在限');
});

test('只读扫描识别：结构化官方报错 / 成功产出 / 正文引用不当限流', () => {
  const ts = Date.parse('2026-12-31T09:00:00Z');
  const limit = scan.classify({ timestamp: ts, model: 'm1', error: { code: 6004, message: 'will reset at 2027-01-01 09:04 UTC+8' } });
  assert.strictEqual(limit.kind, 'limit');
  assert.strictEqual(limit.reasonCode, 6004);
  assert.strictEqual(limit.resetAt, Date.parse('2027-01-01T09:04:00+08:00'));
  const ok = scan.classify({ timestamp: ts, model: 'm1', message: { usage: { input_tokens: 10, output_tokens: 5 } } });
  assert.strictEqual(ok.kind, 'success');
  // 正文里引用过这句话的回复不应被当成真限流
  assert.strictEqual(scan.classify({ timestamp: ts, model: 'm1', message: { role: 'assistant', content: 'will reset at 2027-01-01 09:04 UTC+8' } }), null);
  assert.strictEqual(scan.parseReset('', { resetAt: 1798761600 }), 1798761600000);
});

test('尾部有界读取：只取末尾完整行，不读全文', () => {
  const f = path.join(TMP, 'session.jsonl');
  const lines = [];
  for (let i = 0; i < 500; i++) lines.push(JSON.stringify({ timestamp: Date.now(), model: 'm1', message: { usage: { input_tokens: i + 1 } } }));
  fs.writeFileSync(f, lines.join('\n') + '\n');
  const tail = scan.tailLines(f);
  assert.ok(tail.length >= 1 && tail.length < 500, `尾部行数 ${tail.length} 应远小于全文`);
  const last = JSON.parse(tail[tail.length - 1]);
  assert.strictEqual(last.message.usage.input_tokens, 500);
});

test('scan() 只读：不写官方文件，产出摘要且可重复调用', () => {
  const f = path.join(TMP, 'another.jsonl');
  const ts = Date.now();
  fs.writeFileSync(f, [
    JSON.stringify({ timestamp: ts, model: 'm1', message: { usage: { input_tokens: 1 } } }),
    JSON.stringify({ timestamp: ts + 1000, model: 'm1', error: { code: 6004, message: 'will reset at 2027-01-01 09:04 UTC+8' } }),
  ].join('\n') + '\n');
  const before = fs.statSync(f).mtimeMs;
  const r = scan.scan({ maxMs: 2000, maxFiles: 50 });
  return r.then((out) => {
    assert.strictEqual(out.ok, true);
    assert.ok(out.scanned >= 1);
    assert.strictEqual(fs.statSync(f).mtimeMs, before, '官方/jsonl 文件不得被写入');
  });
});
