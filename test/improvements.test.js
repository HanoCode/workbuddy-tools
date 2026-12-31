'use strict';
// 新增能力离线单元测试：到期分桶、任务过滤、签到软重试、调度预算配置、端点指纹、积分总账、待办聚合、令牌限流等待
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-improve-'));
process.env.WD_DATA_DIR = path.join(TMP, 'data');
fs.mkdirSync(process.env.WD_DATA_DIR, { recursive: true });

const core = require('../daemon/core.js');
const expiry = require('../daemon/expiry.js');
const taskFilter = require('../daemon/task-filter.js');
const checkin = require('../daemon/checkin.js');
const scheduler = require('../daemon/scheduler.js');
const watch = require('../daemon/upstream-watch.js');
const ledger = require('../daemon/credit-ledger.js');
const doctor = require('../daemon/doctor.js');
const health = require('../daemon/health.js');
const ratelimit = require('../daemon/ratelimit.js');
const keyring = require('../daemon/keyring.js');
const tokenKeepalive = require('../daemon/token-keepalive.js');

test('A 到期分桶：按到期日聚合、区分月包与活动赠送、过滤已过期与远期', () => {
  const now = Date.parse('2026-12-29T00:00:00Z');
  const day = 86400 * 1000;
  const fakeHealth = {
    peekHealth(uid) {
      if (uid === 'u1') return { segments: [
        { remaining: 120, expiresAt: now + 2 * day, packageCode: 'sp_monthly_pro', source: '月度套餐' },
        { remaining: 30, expiresAt: now + 30 * day, source: '活动赠送' },
        { remaining: 5, expiresAt: now - day, source: '已过期' },
      ] };
      if (uid === 'u2') return { segments: [
        { remaining: 80, expiresAt: now + 2 * day, source: '邀请奖励' },
        { remaining: 50, expiresAt: now + 5 * day, packageCode: 'monthly_v2', source: '月包' },
      ] };
      return null;
    },
  };
  const r = expiry.buckets([{ uid: 'u1', nickname: 'A' }, { uid: 'u2', nickname: 'B' }, { uid: 'u3', nickname: 'C', missing: true }], { days: 7, now, health: fakeHealth });
  assert.strictEqual(r.buckets.length, 2);
  assert.strictEqual(r.accountCount, 2);
  const first = r.buckets[0];
  assert.strictEqual(first.remaining, 200);
  assert.strictEqual(first.monthly, 120);
  assert.strictEqual(first.campaign, 80);
  assert.strictEqual(first.accounts.length, 2);
  assert.strictEqual(r.buckets[1].remaining, 50);
  assert.strictEqual(r.buckets[1].monthly, 50);
  assert.strictEqual(r.total, 250);
  assert.strictEqual(expiry.classifySegment({ source: '开学季奖励' }), 'campaign');
});

test('D 任务过滤：账号级 skipTasks、白名单、黑名单与分类', () => {
  assert.strictEqual(taskFilter.build({ account: { skipTasks: true } })('task_x'), false);
  const all = taskFilter.build({});
  assert.strictEqual(all('task_x'), true);
  assert.strictEqual(all('redeem', 'redeem'), true);

  const only = taskFilter.build({ cfg: { allowTasks: ['wb_checkin_extra', 'lottery'] } });
  assert.strictEqual(only('wb_checkin_extra', 'task'), true);
  assert.strictEqual(only('wb_other', 'task'), false);
  assert.strictEqual(only('lottery', 'lottery'), true);
  assert.strictEqual(only('redeem', 'redeem'), false);

  const denied = taskFilter.build({ cfg: { allowTasks: ['wb_a'], skipTasks: ['wb_a', 'travel'] } });
  assert.strictEqual(denied('wb_a', 'task'), false, '黑名单优先于白名单');
  assert.strictEqual(denied('travel', 'travel'), false);
});

test('G 签到分类：429 / 500+稍后重试判软重试，不作为实质失败', () => {
  const r429 = checkin.classify({ httpOk: false, http: 429, code: 429, message: '请求处理中' });
  assert.strictEqual(r429.softRetry, true);
  assert.strictEqual(r429.ok, false);
  const retry500 = checkin.classify({ httpOk: false, http: 500, code: 500, message: '签到请求处理中，请稍后重试' });
  assert.strictEqual(retry500.softRetry, true);
  const already = checkin.classify({ httpOk: true, http: 200, code: 10001, message: '今日已签到' });
  assert.strictEqual(already.already, true);
  assert.strictEqual(already.softRetry, false);
  const fail = checkin.classify({ httpOk: false, http: 500, code: 500, message: '内部错误' });
  assert.strictEqual(fail.softRetry, false);
});

test('E 调度预算与任务过滤配置：范围校验、非法值保留旧值', () => {
  assert.strictEqual(scheduler.loadConfig().roundBudgetSec, 480);
  scheduler.saveConfig({ roundBudgetSec: 120, allowTasks: ['a', 'b'], skipTasks: ['lottery'] });
  assert.strictEqual(scheduler.loadConfig().roundBudgetSec, 120);
  assert.deepStrictEqual(scheduler.loadConfig().allowTasks, ['a', 'b']);
  scheduler.saveConfig({ roundBudgetSec: 99999, allowTasks: 'bad' });
  assert.strictEqual(scheduler.loadConfig().roundBudgetSec, 120);
  assert.deepStrictEqual(scheduler.loadConfig().allowTasks, ['a', 'b']);
});

test('B 端点指纹：只依赖字段名与类型，不依赖值或键顺序', () => {
  assert.strictEqual(watch.fingerprint({ a: 1, b: { x: 2 } }), watch.fingerprint({ b: { x: 9 }, a: 100 }));
  assert.notStrictEqual(watch.fingerprint({ a: 1, b: { x: 2 } }), watch.fingerprint({ a: 1, b: { y: 2 } }));
  assert.strictEqual(watch.status().due, true);
});

test('C 积分总账：首次建基线、余额变化记 delta、无变化不记、不归因', async () => {
  let balance = 100;
  const fakeHealth = { async fetchCredits() { return { credits: balance, creditUnlimited: false }; } };
  const r1 = await ledger.record(['u1'], { reason: 'tick', health: fakeHealth });
  assert.strictEqual(r1.added, 1);
  const r2 = await ledger.record(['u1'], { reason: 'tick', health: fakeHealth });
  assert.strictEqual(r2.added, 0);
  balance = 130;
  const r3 = await ledger.record(['u1'], { reason: 'sweep', health: fakeHealth });
  assert.strictEqual(r3.added, 1);
  const rep = ledger.report({ uid: 'u1' });
  assert.strictEqual(rep.summary.count, 2);
  assert.strictEqual(rep.summary.totalDelta, 30);
  assert.strictEqual(rep.entries[0].delta, 30);
  assert.strictEqual(rep.entries[0].reason, 'sweep');
});

test('A/D/B 待办聚合：到期分桶、任务快照、端点哨兵均可离线呈现', () => {
  const now = Date.now();
  const pool = require('../daemon/pool.js');
  fs.mkdirSync(pool.ACCOUNTS_DIR, { recursive: true });
  fs.writeFileSync(path.join(pool.ACCOUNTS_DIR, 'u1.info'), JSON.stringify({ account: { uid: 'u1', uin: '13800000000' } }), { mode: 0o600 });
  const fakeHealth = {
    peekHealth(uid) {
      if (uid === 'u1') return { segments: [{ remaining: 40, expiresAt: now + 2 * 86400000, source: '活动赠送' }], credits: 500 };
      return null;
    },
  };
  const orig = health.peekHealth;
  health.peekHealth = fakeHealth.peekHealth;
  try {
    core.atomicWrite(path.join(core.DATA_DIR, 'scheduler-state.json'), JSON.stringify({
      lastTaskSnapshot: { u1: { total: 20, completed: 10, claimable: 3, at: now } },
    }), 0o600);
    core.atomicWrite(path.join(core.DATA_DIR, 'upstream-watch-state.json'), JSON.stringify({
      at: now, checked: 6, changed: 1, failing: 0,
      items: [{ name: 'tasks', ok: true, changed: true, failing: false }],
    }), 0o600);
    const t = doctor.todo();
    assert.ok(t.items.some((i) => i.id.startsWith('expiry:') && /合计 40 分/.test(i.detail)), '应含到期分桶聚合');
    assert.ok(t.items.some((i) => i.id === 'tasks:u1' && /待领 3 项/.test(i.detail)), '应含任务快照待领提示');
    assert.ok(t.items.some((i) => i.id === 'upstream-watch' && /结构变化/.test(i.detail)), '应含端点变化待办');
  } finally { health.peekHealth = orig; }
});

test('D 配置包：新增调度预算与 skipTasks 可无凭据往返', () => {
  const cp = require('../daemon/config-pack.js');
  const pool = require('../daemon/pool.js');
  scheduler.saveConfig({ roundBudgetSec: 300, allowTasks: ['wb_a'] });
  pool.setAccountFlags('u1', { skipTasks: true });
  const pack = cp.exportPack().pack;
  assert.strictEqual(pack.settings.roundBudgetSec, 300);
  assert.deepStrictEqual(pack.settings.allowTasks, ['wb_a']);
  assert.strictEqual(pack.accountMeta.u1.skipTasks, true);
  assert.ok(!JSON.stringify(pack).includes('accessToken'));
});

test('F 令牌保活：限流截止前不刷新，且自适应续期窗口生效', async () => {
  const now = Date.now();
  const origStatus = keyring.tokenStatus;
  const origRl = ratelimit.list;
  try {
    keyring.tokenStatus = () => ({ hasRefresh: true, expiresAt: now + 3600 * 1000, expired: false });
    ratelimit.list = () => ({ items: [{ uid: 'u1', resetAt: now + 600000 }], active: 1 });
    const r = await tokenKeepalive.ensureUid('u1', { minIntervalMs: 0 });
    assert.strictEqual(r.action, 'rate-limited');
    assert.ok(r.resetAt > now);

    // 清除限流：上次刷新距今 1h、令牌还有 7h → 自适应窗口 = 7h/5=84min > 60min，判 fresh（避免固定 12h 提前刷）
    ratelimit.list = () => ({ items: [], active: 0 });
    core.atomicWrite(path.join(core.DATA_DIR, 'token-keepalive-state.json'), JSON.stringify({
      accounts: { u1: { uid: 'u1', lastRefreshAt: now - 3600 * 1000, lastAttemptAt: now - 3600 * 1000, ok: true } },
    }), 0o600);
    const r2 = await tokenKeepalive.ensureUid('u1', { thresholdMs: 12 * 3600 * 1000, minIntervalMs: 0 });
    assert.strictEqual(r2.action, 'fresh');
  } finally { keyring.tokenStatus = origStatus; ratelimit.list = origRl; }
});

test('G 额度与积分刷新：health 支持 force 跳过 5 分钟缓存，面板含刷新按钮与打开自动刷新', async () => {
  const origValid = keyring.validTokenForUid;
  const origFetch = global.fetch;
  let calls = 0;
  keyring.validTokenForUid = async () => 'tok';
  global.fetch = async () => {
    calls++;
    return {
      ok: true, status: 200,
      json: async () => ({ code: 0, data: { Response: { Data: { Accounts: [{ CapacityRemain: 500, CapacitySize: 500, CapacityUnit: 'credits', PackageName: 'pkg' }] } } } }),
    };
  };
  try {
    const a = await health.fetchCredits('uForceTest', false);
    const b = await health.fetchCredits('uForceTest', false);
    assert.strictEqual(calls, 1, '第二次命中缓存');
    assert.strictEqual(a.credits, 500);
    assert.ok(b.cached === true);
    const c = await health.fetchCredits('uForceTest', true);
    assert.strictEqual(calls, 2, 'force 跳过缓存回源');
    assert.ok(!c.cached);
  } finally {
    keyring.validTokenForUid = origValid;
    global.fetch = origFetch;
    health.invalidate('uForceTest');
  }
  const root = path.join(__dirname, '..');
  const panel = fs.readFileSync(path.join(root, 'panel', 'panel.js'), 'utf8');
  assert.ok(panel.includes('id="wd-refresh"'));
  assert.ok(panel.includes('forceRefresh({ manual:true })'));
  assert.ok(panel.includes('if (Date.now() - (state.lastForceAt || 0) > 60000) forceRefresh();'));
  assert.ok(panel.includes("api('/api/health?refresh=1')"));
  assert.ok(panel.includes('loadFreeQuota(true)'));
  const serverSrc = fs.readFileSync(path.join(root, 'daemon', 'server.js'), 'utf8');
  assert.ok(serverSrc.includes("url.searchParams.get('refresh') === '1'"));
});

test('限免额度提示：限宽换行短列表并标出暂无额度数据的活动模型', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'panel', 'panel.js'), 'utf8');
  assert.match(src, /\.wdtip\{[^}]*white-space:pre-line[^}]*max-width:260px/, 'tooltip 必须限宽并支持换行');
  const m = src.match(/function freeQuotaTip\(fq, low\)\{[\s\S]*?\n\}/);
  assert.ok(m, '缺少 freeQuotaTip');
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const state = { freeQuota: { catalog: {
    promotions: [
      { modelIds: ['hy4.1-flash'] },
      { modelIds: ['deepseek-v4.1-flash'] },
      { modelIds: ['glm-5.3-flash'] },
    ],
    caps: [
      { displayName: 'Hy4.1 flash', freeId: 'hy4.1-flash' },
      { displayName: 'Deepseek-V4.1-Flash', freeId: 'deepseek-v4.1-flash' },
      { displayName: 'GLM-5.3-Flash', freeId: 'glm-5.3-flash' },
    ],
  } } };
  const fn = new Function('state', 'esc', m[0] + '; return freeQuotaTip;')(state, esc);
  const tip = fn({ models: [
    { model: 'hy4.1-flash', name: 'Hy4.1 flash', remaining: 61 },
    { model: 'deepseek-v4.1-flash', name: 'Deepseek-V4.1-Flash', remaining: 99 },
  ] }, 61).replace(/&#10;/g, '\n');
  assert.deepStrictEqual(tip.split('\n'), [
    '限免额度 · 最低 61%（2/3 项有数据）',
    'Hy4.1 flash  61%',
    'Deepseek-V4.1-Flash  99%',
    'GLM-5.3-Flash  暂无额度数据',
  ]);
  assert.ok(!tip.includes('重置'), '重置时间由 resetTag 单独承担，不重复');
});
