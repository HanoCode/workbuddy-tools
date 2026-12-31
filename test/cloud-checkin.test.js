'use strict';
// 可选云端签到：配置解析、官方端点回退、状态分类、脱敏输出（mock fetch，不出网）
const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'cloud-checkin.js');
const cloud = require(SCRIPT);
const token = [' eyJhbGciOiJub25lIn0', Buffer.from(JSON.stringify({ iss: 'codebuddy.cn' })).toString('base64'), 'x'].join('.');

test('未显式配置凭据时跳过，退出 0（默认数据面不受影响）', () => {
  const r = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8', env: { ...process.env, WD_CLOUD_ACCOUNTS: '' } });
  assert.strictEqual(r.status, 0);
  assert.ok(r.stdout.includes('跳过云端签到'));
  assert.ok(!r.stdout.includes('CLAIMED'));
});

test('配置解析：JSON 与 base64，过滤缺 token/uid 的元素', () => {
  assert.deepStrictEqual(cloud.parseAccounts(''), []);
  assert.strictEqual(cloud.parseAccounts(JSON.stringify([{ uid: 'u1', token }])).length, 1);
  const b64 = Buffer.from(JSON.stringify([{ uid: 'u2', token }])).toString('base64');
  assert.strictEqual(cloud.parseAccounts(b64)[0].uid, 'u2');
  assert.strictEqual(cloud.parseAccounts('[{ "uid": "u3" }]').length, 0);
});

test('host 由 JWT iss 决定；状态分类覆盖成功/已签/未开启/软重试', () => {
  assert.strictEqual(cloud.hostForToken(token), 'https://www.codebuddy.cn');
  assert.strictEqual(cloud.hostForToken('bad'), 'https://www.codebuddy.cn');
  assert.strictEqual(cloud.classify(0, '', true), 'CLAIMED');
  assert.strictEqual(cloud.classify(10001, '今日已签到', true), 'ALREADY');
  assert.strictEqual(cloud.classify(0, '活动未开启', true), 'INACTIVE');
  assert.strictEqual(cloud.classify(429, '请稍后重试', false), 'RETRY');
  assert.strictEqual(cloud.classify(500, '内部错误', false), 'FAILED');
});

test('checkinOne：主端点 404 自动回退；输出不含完整 token', async () => {
  const orig = global.fetch;
  const urls = [];
  global.fetch = async (url) => {
    urls.push(String(url));
    if (String(url).includes('/v2/billing/meter/daily-checkin')) return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ code: 0, data: {} }) };
  };
  try {
    const r = await cloud.checkinOne({ uid: 'abcdefgh1234', token, domain: '' });
    assert.strictEqual(r.status, 'CLAIMED');
    assert.strictEqual(r.uid, 'abcdefgh', 'uid 脱敏取前 8 位');
    assert.strictEqual(urls.length, 2);
    assert.ok(!JSON.stringify(r).includes(token));
  } finally { global.fetch = orig; }
});

test('工作流仅在显式配置 Secret 时执行，脚本零第三方依赖', () => {
  const fs = require('node:fs');
  const wf = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'scheduled-checkin.yml'), 'utf8');
  assert.ok(wf.includes('secrets.WD_CLOUD_ACCOUNTS'));
  assert.ok(wf.includes("cron:"));
  const src = fs.readFileSync(SCRIPT, 'utf8');
  const requires = [...src.matchAll(/require\('([^']+)'\)/g)].map((m) => m[1]);
  assert.ok(requires.length === 0, '云端脚本应完全自包含（仅用内置 fetch）');
});
