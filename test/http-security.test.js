'use strict';
// HTTP 层回归：Host 校验、token 鉴权、免 token 端点来源门、Pro 路径门、状态码语义、调度授权策略
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-http-'));
process.env.WD_DATA_DIR = path.join(TMP, 'data');
process.env.WD_WB_ROOT = path.join(TMP, 'wb');
fs.mkdirSync(process.env.WD_DATA_DIR, { recursive: true });

const serverMod = require('../daemon/server.js');
const license = require('../daemon/license.js');
const scheduler = require('../daemon/scheduler.js');
const core = require('../daemon/core.js');
const wdctl = require('../bin/wdctl.js');
const ROOT = path.join(__dirname, '..');
const TOKEN = 'a'.repeat(64);

function makeHandlers(overrides = {}) {
  return new Proxy({}, {
    get(_t, k) {
      if (Object.prototype.hasOwnProperty.call(overrides, k)) return overrides[k];
      if (k === 'switchRunning') return () => false;
      if (k === 'gatewayProxy') return async (req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"ok":true}'); };
      return async () => ({ ok: true });
    },
  });
}

function start(handlers) {
  return new Promise((resolve) => {
    const s = serverMod.createServer({ port: 0, token: TOKEN, handlers });
    s.listen(0, '127.0.0.1', () => resolve(s));
  });
}

function call(port, method, p, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let j = null; try { j = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (_) {}
        resolve({ status: res.statusCode, json: j, headers: res.headers });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

let srv, port;
test.before(async () => { srv = await start(makeHandlers()); port = srv.address().port; });
test.after(() => { try { srv.close(); } catch (_) {} });

test('Host 校验：非回环 Host 一律 403（防 DNS rebinding），回环 Host 正常', async () => {
  const bad = await call(port, 'GET', '/api/ping', { headers: { Host: 'evil.example' } });
  assert.strictEqual(bad.status, 403);
  const badRebind = await call(port, 'GET', '/api/ping', { headers: { Host: `evil.example:${port}` } });
  assert.strictEqual(badRebind.status, 403);
  const good = await call(port, 'GET', '/api/ping');
  assert.strictEqual(good.status, 200);
  assert.strictEqual(good.json.ok, true);
});

test('token 鉴权：受保护端点无 token → 401，带 token → 200', async () => {
  const no = await call(port, 'GET', '/api/accounts');
  assert.strictEqual(no.status, 401);
  const yes = await call(port, 'GET', '/api/accounts', { headers: { 'X-WorkDaddy-Token': TOKEN } });
  assert.strictEqual(yes.status, 200);
  const wrong = await call(port, 'GET', '/api/accounts', { headers: { 'X-WorkDaddy-Token': 'b'.repeat(64) } });
  assert.strictEqual(wrong.status, 401);
});

test('免 token 端点来源门：/api/summary 拒绝第三方 Origin / null / file:，仅回环或无 Origin 可读', async () => {
  for (const origin of ['null', 'https://evil.example', 'https://www.workbuddy.cn', 'file:///tmp/x.html']) {
    const r = await call(port, 'GET', '/api/summary', { headers: { Origin: origin } });
    assert.strictEqual(r.status, 403, origin + ' 应被拒绝');
  }
  const same = await call(port, 'GET', '/api/summary', { headers: { Origin: `http://127.0.0.1:${port}` } });
  assert.strictEqual(same.status, 200);
  const bare = await call(port, 'GET', '/api/summary');
  assert.strictEqual(bare.status, 200);
});

test('免 token 端点来源门：/api/client/relaunch 拒绝第三方与 null Origin，本机状态页 / 无 Origin 允许', async () => {
  for (const origin of ['null', 'https://evil.example', 'https://www.workbuddy.cn', 'file:///tmp/x.html']) {
    const r = await call(port, 'POST', '/api/client/relaunch', { headers: { Origin: origin }, body: '{}' });
    assert.strictEqual(r.status, 403, origin + ' 应被拒绝');
  }
  const local = await call(port, 'POST', '/api/client/relaunch', { headers: { Origin: `http://127.0.0.1:${port}` }, body: '{}' });
  assert.strictEqual(local.status, 200);
  const cli = await call(port, 'POST', '/api/client/relaunch', { body: '{}' });
  assert.strictEqual(cli.status, 200);
});

test('Pro 门：PRO_PATHS 全部路径在未激活时返回 403 LICENSE_REQUIRED', async () => {
  assert.strictEqual(license.isPro(), false, '测试环境无 license.json，应为未激活');
  for (const entry of license.PRO_PATHS) {
    const [method, p] = entry.split(' ');
    const r = await call(port, method, p, { headers: { 'X-WorkDaddy-Token': TOKEN }, body: method === 'POST' ? '{}' : undefined });
    assert.strictEqual(r.status, 403, `${entry} 应被 Pro 门拦截`);
    assert.strictEqual(r.json.code, 'LICENSE_REQUIRED', `${entry} 应返回 LICENSE_REQUIRED`);
  }
});

test('Pro 门一致性：PRO_PATHS 每项都对应真实路由；/api/scheduler/run 不在清单（手动仅签到免费）', () => {
  const src = require('./sources.js').readServer();
  for (const entry of license.PRO_PATHS) {
    const [method, p] = entry.split(' ');
    const inExt = serverMod.EXT_ROUTES.some((r) => r[0] === method && r[1] === p);
    const inline = src.includes(`p === '${p}'`);
    assert.ok(p.startsWith('/api/i/') || inExt || inline, `PRO_PATHS 条目 ${entry} 未对应任何路由`);
  }
  assert.ok(!license.PRO_PATHS.has('POST /api/scheduler/run'));
  assert.strictEqual(license.isProPath('POST', '/api/i/anything/api/status'), true, '/api/i/ 实例代理整体属 Pro');
});

test('调度授权策略：手动触发仅签到免费，其余自动化阶段仍需 Pro', () => {
  assert.deepStrictEqual(scheduler.stagePolicy('manual', false), { manual: true, checkin: true, pro: false });
  assert.deepStrictEqual(scheduler.stagePolicy('tick', false), { manual: false, checkin: false, pro: false });
  assert.deepStrictEqual(scheduler.stagePolicy('manual', true), { manual: true, checkin: true, pro: true });
  assert.deepStrictEqual(scheduler.stagePolicy('tick', true), { manual: false, checkin: true, pro: true });
  assert.deepStrictEqual(scheduler.stagePolicy('activation', false), { manual: true, checkin: true, pro: false });
});

test('状态码语义：/api/checkin 业务失败返回 400；超大请求体返回 413', async () => {
  const s2 = await start(makeHandlers({ checkin: async () => ({ ok: false, code: 'LICENSE_REQUIRED', error: '需激活' }) }));
  try {
    const p2 = s2.address().port;
    const fail = await call(p2, 'POST', '/api/checkin', { headers: { 'X-WorkDaddy-Token': TOKEN }, body: '{}' });
    assert.strictEqual(fail.status, 400);
    assert.strictEqual(fail.json.code, 'LICENSE_REQUIRED');
    const big = await call(p2, 'POST', '/api/accounts/note', {
      headers: { 'X-WorkDaddy-Token': TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'u1', note: 'x'.repeat(6000) }),
    });
    assert.strictEqual(big.status, 413);
    assert.strictEqual(big.json.error, '请求体过大');
  } finally { s2.close(); }
});

test('Node 版本门：nodeFlags / nodeVersionIssue 口径（22.5 起可用，低版本缺失模块前先提示）', () => {
  for (const fn of [core, wdctl]) {
    assert.deepStrictEqual(fn.nodeFlags('22.5.0'), ['--experimental-sqlite']);
    assert.deepStrictEqual(fn.nodeFlags('22.12.0'), ['--experimental-sqlite']);
    assert.deepStrictEqual(fn.nodeFlags('22.13.0'), []);
    assert.deepStrictEqual(fn.nodeFlags('23.0.0'), ['--experimental-sqlite']);
    assert.deepStrictEqual(fn.nodeFlags('23.4.0'), []);
    assert.deepStrictEqual(fn.nodeFlags('24.0.0'), []);
    assert.ok(fn.nodeVersionIssue('22.4.0').includes('22.5'));
    assert.strictEqual(fn.nodeVersionIssue('22.5.0'), '');
  }
  const daemonSrc = require('./sources.js').readDaemon();
  assert.ok(daemonSrc.includes('nodeVersionIssue()'), 'daemon 顶层必须在 sqlite 模块 require 前做版本检查');
});
