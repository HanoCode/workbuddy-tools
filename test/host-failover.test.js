'use strict';
// 主机级网络容错：主备入口 + 按入口熔断 + officialJson 集成（隔离 DATA_DIR、mock fetch、不出网）
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-failover-'));
process.env.WD_DATA_DIR = path.join(TMP, 'data');
fs.mkdirSync(process.env.WD_DATA_DIR, { recursive: true });
const hf = require('../daemon/host-failover.js');
const adapter = require('../daemon/adapter.js');

test('候入口：仅国内可信域启用，顺序为主 → 备选前门 → 备用；国际/自定义不启用', () => {
  assert.deepStrictEqual(hf.candidates('https://www.workbuddy.cn'), [
    'https://www.workbuddy.cn', 'https://copilot.tencent.com', 'https://wb.tencentbuddy.com',
  ]);
  assert.deepStrictEqual(hf.candidates('https://www.codebuddy.cn').length, 3);
  assert.deepStrictEqual(hf.candidates('https://www.workbuddy.ai'), ['https://www.workbuddy.ai']);
  assert.deepStrictEqual(hf.candidates('http://127.0.0.1:8080'), ['http://127.0.0.1:8080']);
  assert.deepStrictEqual(hf.candidates('https://www.workbuddy.cn', false), ['https://www.workbuddy.cn']);
  assert.strictEqual(hf.isTrusted('www.workbuddy.cn'), true);
  assert.strictEqual(hf.isTrusted('www.workbuddy.ai'), false);
});

test('熔断：60s 窗口 3 次基础设施失败打开 15s，退避递增，一次成功清零', () => {
  hf._reset();
  let t = 1000000;
  hf._setNow(() => t);
  const h = 'https://www.workbuddy.cn';
  assert.strictEqual(hf.isOpen(h), false);
  hf.noteFailure(h); hf.noteFailure(h);
  assert.strictEqual(hf.isOpen(h), false);
  assert.strictEqual(hf.noteFailure(h).open, true);
  assert.strictEqual(hf.isOpen(h), true);
  assert.strictEqual(hf.candidates(h).length, 3, '主入口熔断不影响候选列表本身（由调用方按入口判定）');
  t += 16000;
  assert.strictEqual(hf.isOpen(h), false, '15s 后自动半开');
  hf.noteSuccess(h);
  assert.deepStrictEqual(hf.status().breakers.find((b) => b.host === 'www.workbuddy.cn').failures, 0);
  hf._reset();
});

test('officialJson：主入口传输错误切官方备用入口并成功', async () => {
  hf._reset();
  const orig = global.fetch;
  const urls = [];
  global.fetch = async (url) => {
    urls.push(url);
    if (String(url).includes('www.codebuddy.cn')) throw new Error('ECONNRESET');
    return { ok: true, status: 200, json: async () => ({ code: 0, data: { ok: 1 } }) };
  };
  try {
    const r = await adapter.officialJson({ token: 'x', endpoint: 'checkin', method: 'POST' });
    assert.strictEqual(r.ok, true);
    assert.ok(urls.length >= 2, '应至少尝试主入口与备用入口');
    assert.ok(urls.some((u) => String(u).includes('copilot.tencent.com')), '应切到备选前门');
    assert.strictEqual(r.data.ok, 1);
  } finally { global.fetch = orig; hf._reset(); }
});

test('officialJson：业务拒绝不切主机；failover:false 时完全不切', async () => {
  hf._reset();
  const orig = global.fetch;
  const urls = [];
  global.fetch = async (url) => {
    urls.push(url);
    return { ok: true, status: 200, json: async () => ({ code: 12345, msg: '业务拒绝' }) };
  };
  try {
    const r = await adapter.officialJson({ token: 'x', endpoint: 'checkin', method: 'POST' });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.code, 12345);
    assert.ok(urls.every((u) => String(u).includes('www.codebuddy.cn')), '业务拒绝不得换入口');
  } finally { global.fetch = orig; hf._reset(); }

  const orig2 = global.fetch;
  const urls2 = [];
  global.fetch = async (url) => { urls2.push(url); throw new Error('ECONNRESET'); };
  try {
    const r = await adapter.officialJson({ token: 'x', endpoint: 'checkin', method: 'POST', failover: false });
    assert.strictEqual(r.ok, false);
    assert.ok(urls2.every((u) => String(u).includes('www.codebuddy.cn')), 'failover:false 只走主入口');
  } finally { global.fetch = orig2; hf._reset(); }
});

test('officialJson：408/502/503/504 属基础设施失败，触发切入口', async () => {
  hf._reset();
  const orig = global.fetch;
  const seen = [];
  global.fetch = async (url) => {
    seen.push(String(url));
    if (String(url).includes('www.codebuddy.cn')) return { ok: false, status: 502, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ code: 0, data: { ok: 2 } }) };
  };
  try {
    const r = await adapter.officialJson({ token: 'x', endpoint: 'checkin', method: 'POST' });
    assert.strictEqual(r.ok, true);
    assert.ok(seen.some((u) => u.includes('copilot.tencent.com')));
  } finally { global.fetch = orig; hf._reset(); }
});
