'use strict';
// 切换体验四项修复的回归测试：确认弹窗持久化 / 会话保留批量与血缘复核 / 单次生效路径 / 签到请求头与容错
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-switchux-'));
process.env.WD_DATA_DIR = path.join(TMP, 'data');
process.env.WD_WB_ROOT = path.join(TMP, 'wb');
fs.mkdirSync(process.env.WD_DATA_DIR, { recursive: true });
fs.mkdirSync(path.join(process.env.WD_WB_ROOT, 'projects', 'p1'), { recursive: true });

const checkin = require('../daemon/checkin.js');
const keyring = require('../daemon/keyring.js');
const verify = require('../daemon/verify.js');
const { CdpChannel } = require('../daemon/channels/cdp.js');
const sessionKeep = require('../daemon/session-keep.js');

test('切换确认弹窗：checkbox 可持久化并在设置页可恢复（面板契约）', () => {
  const src = require('./sources.js').readPanel();
  assert.match(src, /id="wd-sw-skip"/, 'checkbox 必须有 id');
  assert.match(src, /m\.querySelector\('#wd-sw-skip'\)\.addEventListener\('change'/, '必须监听勾选变化');
  assert.match(src, /swSkipConfirmSet\(this\.checked\)/, '必须写入 localStorage');
  assert.match(src, /if \(swSkipConfirm\(\)\)[\s\S]*?runSwitch\(id, opts, hidden\)/, '勾选后必须跳过确认直接切换');
  assert.match(src, /wd-s-reset-hints[\s\S]*?removeItem\(SW_SKIP_CONFIRM_KEY\)/, '设置页必须可重置提示');
  assert.doesNotMatch(src, /<input type="checkbox" checked> 下次不再提示/, '不允许再出现无 id 的装饰 checkbox');
});

test('会话保留：血缘命中时复核目标 DB/文件，官方删掉副本后自动重补', async () => {
  const dbFile = path.join(process.env.WD_WB_ROOT, 'workbuddy.db');
  const db = new DatabaseSync(dbFile);
  db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT, title TEXT, updated_at INTEGER, deleted_at INTEGER, cwd TEXT, is_background_automation INTEGER DEFAULT 0)');
  const srcUid = 'src-user', dstUid = 'dst-user';
  const srcId = 'session-src-1';
  db.prepare('INSERT INTO sessions (id, user_id, title, updated_at, deleted_at, cwd) VALUES (?,?,?,?,?,?)').run(srcId, srcUid, '会话一', 100, null, '/tmp/p1');
  const projects = path.join(process.env.WD_WB_ROOT, 'projects', 'p1');
  const jsonl = [{ type: 'message', sessionId: srcId, content: 'hello' }, { type: 'meta', sessionId: srcId }]
    .map((x) => JSON.stringify(x)).join('\n') + '\n';
  fs.writeFileSync(path.join(projects, `${srcId}.jsonl`), jsonl);

  // 预置失效血缘：目标 DB 行与 jsonl 均不存在 → 必须重新复制
  const keepFile = path.join(process.env.WD_DATA_DIR, 'session-keep.json');
  fs.writeFileSync(keepFile, JSON.stringify({
    [srcId]: { [dstUid]: 'ghost-copy-id' },
    'ghost-copy-id': { __copyOf: srcId },
  }));
  const r = await sessionKeep.preserveSessions(srcUid, dstUid, 0);
  db.close();
  assert.strictEqual(r.copied, 1, '失效血缘应触发重补');
  assert.strictEqual(r.failed, 0);
  const lineage = JSON.parse(fs.readFileSync(keepFile, 'utf8'));
  const newId = lineage[srcId][dstUid];
  assert.ok(newId && newId !== 'ghost-copy-id');
  assert.strictEqual(lineage[newId].pending, undefined, '成功后 pending 标记必须清除');
  const lines = fs.readFileSync(path.join(projects, `${newId}.jsonl`), 'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(lines.every((l) => l.sessionId === newId), 'jsonl 顶层 sessionId 必须重绑');
});

test('CDP：waitForProfileUid 匹配官方 profile，inject 串行去重且不因陈旧代际整页 reload', async () => {
  const cdp = new CdpChannel({ port: 0 });
  cdp.connected = true;
  let calls = 0;
  let reloads = 0;
  cdp.send = async (method, params = {}) => {
    if (method === 'Runtime.evaluate') {
      calls++;
      if (/globalThis\.wb&&globalThis\.wb\.account/.test(params.expression)) {
        return { result: { value: { uid: 'target-uid', nickname: '目标', type: 'personal' } } };
      }
      if (/querySelectorAll\('#wd-root'\)/.test(params.expression)) return { result: { value: true } };
      return { result: { value: 1 } };
    }
    if (method === 'Page.reload') { reloads++; return {}; }
    if (method === 'Page.navigate') return {};
    return {};
  };
  const profile = await cdp.waitForProfileUid('target-uid', 1000);
  assert.strictEqual(profile.uid, 'target-uid');
  const a = cdp.inject('connect');
  const b = cdp.inject('page-load');
  assert.strictEqual(await a, true);
  assert.strictEqual(await b, true);
  assert.strictEqual(reloads, 0, '面板注入不得触发整页 reload');
  assert.ok(calls >= 2);
});

test('签到：补齐浏览器请求头，code 0 不因回读延迟误判失败', async () => {
  const uid = 'checkin-uid-1';
  const origFetch = globalThis.fetch;
  const origValid = keyring.validTokenForUid;
  const origCred = keyring.credentialsForUid;
  const origVerify = verify.verifyCheckinAfterClaim;
  let seenHeaders = null;
  try {
    keyring.validTokenForUid = async () => 'dummy.jwt.token';
    keyring.credentialsForUid = () => ({ domain: 'www.codebuddy.cn' });
    verify.verifyCheckinAfterClaim = async () => ({ status: 'PENDING', verified: false, evidence: { reason: '服务端仍显示今日未签' } });
    globalThis.fetch = async (_url, opts) => {
      seenHeaders = opts.headers;
      return { ok: true, status: 200, json: async () => ({ code: 0, msg: 'ok', data: { credit: 10 } }) };
    };
    const r = await checkin.checkinUid(uid);
    assert.strictEqual(r.ok, true, '签到提交 code 0 应判成功');
    assert.strictEqual(r.verified, false, '回读未确认时 verified 应为 false');
    assert.strictEqual(seenHeaders.origin, 'https://www.codebuddy.cn');
    assert.strictEqual(seenHeaders.referer, 'https://www.codebuddy.cn/profile/plans-usage');
    assert.strictEqual(seenHeaders['x-user-id'], uid);
    assert.strictEqual(seenHeaders['x-domain'], 'www.codebuddy.cn');
    assert.match(seenHeaders['user-agent'], /^Mozilla\/5\.0/);
    assert.strictEqual(seenHeaders.authorization, 'Bearer dummy.jwt.token');
  } finally {
    globalThis.fetch = origFetch;
    keyring.validTokenForUid = origValid;
    keyring.credentialsForUid = origCred;
    verify.verifyCheckinAfterClaim = origVerify;
  }
});

test('切换事务：switchImpl 接收 opts，openSessionId 从 switchStart 透传到会话同步', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'daemon', 'switch-flow.js'), 'utf8');
  assert.match(src, /async function switchImpl\(id, taskId = null, opts = \{\}\)/, 'switchImpl 必须声明 opts 形参');
  assert.match(src, /switchImpl\(id, taskId, opts\)/, 'switchAccountFlow 必须传入第三参');
  assert.match(src, /switchAccountFlow\(id, taskId, \{ openSessionId: switchTask\.openSessionId \}\)/, 'switchStart 必须传 openSessionId');
  assert.match(src, /let openSessionId = String\(\(opts && opts\.openSessionId\)/, 'switchImpl 必须读 opts.openSessionId');
  const panel = require('./sources.js').readPanel();
  assert.match(panel, /if \(e && e\.body\) return reject\(e\)/, '业务错误不得被当成网络瞬断重试');
});

test('切换链路：自动切号带上当前会话 ID、失败步骤按 phase 标记、宽限期复核不重启', () => {
  const read = (...p) => fs.readFileSync(path.join(__dirname, '..', ...p), 'utf8');
  const cdp = read('daemon', 'channels', 'cdp.js');
  assert.match(cdp, /async currentConversationId\(\)/, 'CDP 需提供当前会话 ID 读取');
  const handlers = read('daemon', 'handlers.js');
  assert.match(handlers, /switchAccountFlow\(id, null, \{ openSessionId \}\)/, '自动切号须透传 openSessionId');
  const flow = read('daemon', 'switch-flow.js');
  assert.match(flow, /status: 'error', error: t\.error, phase: t\.phase/, '轮询错误须带 phase');
  const panel = require('./sources.js').readPanel();
  assert.match(panel, /e\.phase = p\.phase/, '面板须接收 phase');
  assert.match(panel, /phase === 'written' \? 2/, '失败步骤须按 phase 定位');
  const boot = read('daemon', 'boot-client.js');
  assert.match(boot, /function lightClientRunning\(/, '宽限期须做轻量存在性复核');
});

test('签到：401 时强制刷新令牌并重试一次', async () => {
  const uid = 'checkin-uid-2';
  const origFetch = globalThis.fetch;
  const origValid = keyring.validTokenForUid;
  const origCred = keyring.credentialsForUid;
  const origRefresh = keyring.refreshUid;
  const origVerify = verify.verifyCheckinAfterClaim;
  let count = 0;
  let refreshed = false;
  try {
    keyring.validTokenForUid = async () => 'old-token';
    keyring.credentialsForUid = () => ({ domain: 'www.codebuddy.cn' });
    keyring.refreshUid = async () => { refreshed = true; return { ok: true, accessToken: 'new-token' }; };
    verify.verifyCheckinAfterClaim = async () => ({ status: 'CLAIMED', verified: true });
    globalThis.fetch = async (_url, opts) => {
      count++;
      if (opts.headers.authorization.includes('old-token')) return { ok: false, status: 401, json: async () => ({ code: 401, msg: 'unauthorized' }) };
      return { ok: true, status: 200, json: async () => ({ code: 0, msg: 'ok' }) };
    };
    const r = await checkin.checkinUid(uid);
    assert.strictEqual(refreshed, true, '401 应触发强制刷新');
    assert.strictEqual(count, 2, '刷新后应重试一次');
    assert.strictEqual(r.ok, true);
  } finally {
    globalThis.fetch = origFetch;
    keyring.validTokenForUid = origValid;
    keyring.credentialsForUid = origCred;
    keyring.refreshUid = origRefresh;
    verify.verifyCheckinAfterClaim = origVerify;
  }
});
