'use strict';
// 官方响应契约回归测试（脱敏合成 fixture；零依赖、不出网、不碰真实 DATA_DIR）。
// 借鉴 ithtelab/workbuddy-manager dev/verify_credit_contract.py 的正例 + 负例组织方式：
// 正例断言字段归属与数值口径，负例断言未知形状 / 重复组 / 畸形时间不被静默吞掉。
// 与 upstream-watch 的形状指纹哨兵互补：哨兵负责「发现变化」，本文件负责「变化后解析仍正确」。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-contract-'));
process.env.WD_DATA_DIR = path.join(TMP, 'data');
fs.mkdirSync(process.env.WD_DATA_DIR, { recursive: true });

const health = require('../daemon/health.js');
const expiry = require('../daemon/expiry.js');
const verify = require('../daemon/verify.js');
const freeQuota = require('../daemon/free-quota.js');
const watch = require('../daemon/upstream-watch.js');

const FX = (name) => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8'));
const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `期望 ${b}，实际 ${a}`);

test('契约 A：Accounts 形状 —— 字段归属、体验版口径、按到期升序', () => {
  const f = FX('official-credits-accounts.json');
  const r = health.parseCreditsContract(f.payload);
  assert.strictEqual(r.shape, 'accounts');
  assert.deepStrictEqual(r.unknownKinds, []);
  assert.deepStrictEqual(r.duplicated, []);
  assert.deepStrictEqual(r.malformed, []);
  near(r.parsed.credits, f.expect.credits);
  near(r.parsed.clientCredits, f.expect.clientCredits);
  near(r.parsed.trialCredits, f.expect.trialCredits);
  assert.strictEqual(r.parsed.segments.length, f.expect.segments);
  assert.strictEqual(r.parsed.segmentTotal, f.expect.segments);
  assert.ok(r.parsed.segments[0].expiresAt <= r.parsed.segments[1].expiresAt, '先到期先用');
  assert.strictEqual(r.parsed.segments.find((s) => s.trial).packageCode, 'trial');
  near(health.parseCredits(f.payload).credits, f.expect.credits);
});

test('契约 B：CreditGroups 形状 —— segments 不再静默为空、Kind 语义与到期分桶可用', () => {
  const f = FX('official-credits-groups.json');
  const r = health.parseCreditsContract(f.payload);
  assert.strictEqual(r.shape, 'groups');
  near(r.parsed.credits, f.expect.credits);
  assert.strictEqual(r.parsed.segments.length, f.expect.segments, '到期分桶不再静默失效');
  assert.strictEqual(expiry.classifySegment({ packageCode: f.expect.monthly }), 'monthly');
  assert.strictEqual(expiry.classifySegment({ packageCode: f.expect.campaign }), 'campaign');
  const now = Date.parse('2026-12-31T00:00:00Z');
  const fakeHealth = { peekHealth: () => ({ segments: r.parsed.segments }) };
  const b = expiry.buckets([{ uid: 'u1', nickname: 'A' }], { days: 30, now, health: fakeHealth });
  assert.ok(b.buckets.length >= 1, '应产生到期分桶');
  assert.ok(b.total > 0);
  assert.notStrictEqual(
    watch.fingerprint(FX('official-credits-accounts.json').payload),
    watch.fingerprint(f.payload),
    '哨兵应能区分两形状');
});

test('契约负例：未知形状 / 重复组 / 畸形时间 / 负数额均被诊断', () => {
  for (const c of FX('official-credits-negative.json').cases) {
    const r = health.parseCreditsContract(c.payload);
    if (c.expectUnknownKinds) assert.deepStrictEqual(r.unknownKinds, c.expectUnknownKinds, c.name);
    if (c.expectDuplicated) assert.deepStrictEqual(r.duplicated, c.expectDuplicated, c.name);
    if (c.expectMalformed) assert.strictEqual(r.malformed.length, c.expectMalformed, c.name);
    if (c.expectNegative) assert.ok(r.negative.length >= c.expectNegative, c.name);
    if (c.expectShape) assert.strictEqual(r.shape, c.expectShape, c.name);
  }
});

test('契约：签到活动状态解析（布尔 / 字符串 / 状态词 / 未知形状）', () => {
  for (const c of FX('official-checkin-status.json').cases) {
    const p = verify.parseCheckinStatus(c.payload);
    assert.strictEqual(p.recognized, c.expect.recognized, c.name);
    assert.strictEqual(p.isSigned, c.expect.isSigned, c.name);
    if (c.expect.streakDays != null) assert.strictEqual(p.streakDays, c.expect.streakDays, c.name);
    if (c.expect.credits != null) assert.strictEqual(p.credits, c.expect.credits, c.name);
  }
});

test('契约：限免重置时间归一化与活动目录解析', () => {
  assert.strictEqual(freeQuota.normalizeReset(0), 0);
  assert.strictEqual(freeQuota.normalizeReset('1798761600'), 1798761600000);
  assert.strictEqual(freeQuota.normalizeReset(1798761600000), 1798761600000);
  assert.strictEqual(freeQuota.normalizeReset('2027-01-01T00:00:00Z'), 1798761600000);
  const c = freeQuota.parseCatalog({
    models: [{ id: 'm1', name: 'M1' }],
    modelPromotions: [{ id: 'p1', enabled: true, badge: { label: '限时免费' }, modelIds: ['m1'] }],
  });
  assert.ok(c && c.modelIds.includes('m1'));
  assert.strictEqual(c.source, 'official');
});
