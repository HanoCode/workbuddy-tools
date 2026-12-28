'use strict';
// 模型注入扩展测试（node --test）：注入纪律（锁/备份/恒前缀 id/手改保留/reconcile 规则）、
// 注入开关、magpie 网关桥接、密钥不泄漏、厂商登录模块形状、本地网关鉴权路径。
// 全部在临时目录构造合成数据，不访问网络、不触碰真实客户端数据。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-models-ext-'));
const WB_DIR = path.join(TMP, 'wb');
process.env.WD_DATA_DIR = path.join(TMP, 'data');
process.env.WD_WB_ROOT = WB_DIR;
process.env.WD_MODELS_FILE = path.join(WB_DIR, 'models.json');
fs.mkdirSync(process.env.WD_DATA_DIR, { recursive: true });
fs.mkdirSync(WB_DIR, { recursive: true });

const models = require('../daemon/models.js');

const officialRead = () => {
  try { const j = JSON.parse(fs.readFileSync(process.env.WD_MODELS_FILE, 'utf8')); return Array.isArray(j) ? j : []; }
  catch (_) { return []; }
};
const officialWrite = (arr) => fs.writeFileSync(process.env.WD_MODELS_FILE, JSON.stringify(arr, null, 2));
const seedForeign = () => officialWrite([{ id: 'official/native-model', name: 'native-model', vendor: 'WorkBuddy', url: 'http://127.0.0.1:9/v1/chat/completions' }]);

test('addProvider: 恒前缀 id、外来条目保留、台账与官方文件一致', async () => {
  fs.rmSync(process.env.WD_MODELS_FILE, { force: true });
  fs.rmSync(path.join(process.env.WD_DATA_DIR, 'models-managed.json'), { force: true });
  seedForeign();
  const r = await models.addProvider({ name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', apiKey: 'sk-test', models: ['deepseek-chat', 'deepseek-reasoner'] });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.written.length, 2);
  assert.ok(r.written.every((id) => id.startsWith('deepseek/')), 'id 必须带供应商 slug 前缀');
  const official = officialRead();
  assert.strictEqual(official.length, 3, '2 条注入 + 1 条外来');
  assert.ok(official.some((m) => m.id === 'official/native-model'), '外来条目必须原样保留');
  const entry = official.find((m) => m.id === 'deepseek/deepseek-chat');
  assert.strictEqual(entry.vendor, 'DeepSeek');
  assert.strictEqual(entry.apiKey, 'sk-test');
  assert.ok(/\/chat\/completions$/.test(entry.url));
  assert.strictEqual(fs.existsSync(process.env.WD_MODELS_FILE + '.before-wd'), true, '首写必须产生快照');
  // 二次写入（不同供应商同名模型）→ id 不冲突
  const r2 = await models.addProvider({ name: 'Other', baseUrl: 'https://x.example/v1', apiKey: 'k2', models: ['deepseek-chat'] });
  assert.strictEqual(r2.written[0], 'other/deepseek-chat');
});

test('addProvider inject:false: 台账保留、不写官方文件、written 为空', async () => {
  const before = officialRead().length;
  const r = await models.addProvider({ name: 'NotInjected', baseUrl: 'https://n.example/v1', apiKey: 'k', models: ['m1'], inject: false });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.injected, false);
  assert.strictEqual(r.written.length, 0);
  assert.strictEqual(officialRead().length, before, 'inject:false 不得写官方文件');
  const list = models.list();
  const p = list.providers.find((x) => x.name === 'NotInjected');
  assert.strictEqual(p.inject, false);
});

test('setInject: 关闭回收条目、台账保留；重新打开恢复条目', async () => {
  const r1 = await models.addProvider({ name: 'ToggleMe', baseUrl: 'https://t.example/v1', apiKey: 'k', models: ['ma', 'mb'] });
  const pid = r1.pid;
  const off = await models.setInject(pid, false);
  assert.strictEqual(off.ok, true);
  assert.strictEqual(off.written.length, 0);
  assert.strictEqual(officialRead().some((m) => m.id.startsWith('toggleme/')), false, '关闭后官方文件不得残留');
  const ledged = models.list().providers.find((x) => x.pid === pid);
  assert.strictEqual(ledged.inject, false);
  assert.ok(ledged.models.length === 2, '台账模型列表必须保留');
  const on = await models.setInject(pid, true);
  assert.strictEqual(on.written.length, 2);
  assert.ok(officialRead().some((m) => m.id === 'toggleme/ma'));
});

test('编辑重写保留用户手改（disabled / defaultEffort）', async () => {
  const r = await models.addProvider({ name: 'KeepFlags', baseUrl: 'https://f.example/v1', apiKey: 'k', models: ['fm'] });
  const pid = r.pid;
  const official = officialRead();
  const e = official.find((m) => m.id === 'keepflags/fm');
  e.disabled = true;
  e.defaultEffort = 'high';
  officialWrite(official);
  const r2 = await models.addProvider({ pid, name: 'KeepFlags', baseUrl: 'https://f.example/v2', apiKey: '', models: ['fm', 'fm2'] });
  assert.strictEqual(r2.ok, true);
  const after = officialRead();
  const kept = after.find((m) => m.id === 'keepflags/fm');
  const fresh = after.find((m) => m.id === 'keepflags/fm2');
  assert.strictEqual(kept.disabled, true, '用户关闭的模型重写后必须保持关闭');
  assert.strictEqual(kept.defaultEffort, 'high');
  assert.strictEqual(kept.url, 'https://f.example/v2/chat/completions', 'baseUrl 更新生效');
  assert.strictEqual(fresh.disabled, undefined, '新条目不受旧 flags 影响');
});

test('reconcile: 全部丢失→整体恢复；部分丢失→跳过不回写；inject:false→忽略', async () => {
  const a = await models.addProvider({ name: 'RecAll', baseUrl: 'https://ra.example/v1', apiKey: 'k', models: ['r1', 'r2'] });
  const b = await models.addProvider({ name: 'RecPart', baseUrl: 'https://rp.example/v1', apiKey: 'k', models: ['p1', 'p2'] });
  const c = await models.addProvider({ name: 'RecOff', baseUrl: 'https://ro.example/v1', apiKey: 'k', models: ['o1'], inject: false });
  // 模拟官方文件被整体重写：只保留外来条目
  seedForeign();
  const r = await models.reconcile();
  assert.strictEqual(r.ok, true);
  assert.ok(r.restored.some((x) => x.pid === a.pid), '全部丢失的供应商必须整体恢复');
  const official = officialRead();
  assert.ok(official.some((m) => m.id === 'recall/r1'), '恢复后条目在官方文件');
  // 部分丢失：删掉 RecPart 的一条
  officialWrite(officialRead().filter((m) => m.id !== 'recpart/p1'));
  const r2 = await models.reconcile();
  assert.strictEqual(r2.restored.filter((x) => x.pid === b.pid).length, 0, '部分丢失=有意整理，不回写');
  assert.ok(r2.skipped.some((x) => x.pid === b.pid));
  assert.strictEqual(r2.restored.some((x) => x.pid === c.pid), false, 'inject:false 不参与 reconcile');
});

test('list(): 不泄漏 apiKey 与 OAuth 令牌', async () => {
  const r = await models.addProvider({
    name: 'SecTest', baseUrl: '', models: ['x1'],
    auth: { type: 'oauth', vendor: 'copilot', accessToken: 'gho-super-secret', account: 'octocat' },
    gateway: true,
  });
  assert.strictEqual(r.ok, true, '网关型供应商无需 baseUrl（自动指向本地网关）');
  const rp = await models.addProvider({
    name: 'SecPlain', baseUrl: 'https://s.example/v1', apiKey: 'sk-secret-value', models: ['y1'],
  });
  assert.strictEqual(rp.ok, true);
  const list = models.list();
  const j = JSON.stringify(list);
  assert.strictEqual(j.includes('sk-secret-value'), false, 'apiKey 不得出现在响应');
  assert.strictEqual(j.includes('gho-super-secret'), false, 'OAuth 令牌不得出现在响应');
  const gwKey = models.managedRead().providers[r.pid].apiKey;
  assert.ok(gwKey.startsWith('wdgw_'), '网关 key 自动生成');
  assert.strictEqual(j.includes(gwKey), false, '网关 key 同样不得出现在响应');
  const p = list.providers.find((x) => x.name === 'SecTest');
  assert.strictEqual(p.hasKey, true);
  assert.strictEqual(p.gateway, true);
  assert.strictEqual(p.auth.type, 'oauth');
  assert.strictEqual(p.auth.vendor, 'copilot');
  assert.strictEqual(p.auth.account, 'octocat');
  assert.strictEqual(p.auth.accessToken, undefined);
  assert.ok(p.baseUrl.startsWith('http://127.0.0.1:'), '网关型 baseUrl 指向本地 daemon');
  assert.ok(/\/wdgw\/.+\/v1$/.test(p.baseUrl), '网关型 baseUrl 形如 /wdgw/<pid>/v1');
  // 台账里是明文（0600 边界内）
  const ledged = models.managedRead().providers[rp.pid];
  assert.strictEqual(ledged.apiKey, 'sk-secret-value');
  assert.strictEqual(models.managedRead().providers[r.pid].auth.accessToken, 'gho-super-secret');
});

test('oauth-vendor: 定义表形状（copilot 网关型 / qwen 直连型）、未知厂商拒绝', async () => {
  const ov = require('../daemon/oauth-vendor.js');
  const defs = ov.publicDefs();
  assert.strictEqual(defs.length, 3);
  const cop = defs.find((d) => d.id === 'copilot');
  assert.strictEqual(cop.gateway, true);
  assert.strictEqual(cop.paste, true);
  const qwen = defs.find((d) => d.id === 'qwen');
  assert.strictEqual(qwen.gateway, false, 'qwen 直连，无网关');
  assert.strictEqual(qwen.paste, false);
  const claude = defs.find((d) => d.id === 'claude');
  assert.strictEqual(claude.gateway, true, 'claude 走 anthropic 网关');
  assert.strictEqual(claude.mode, 'authcode', 'claude 为授权码通道');
  assert.ok(!JSON.stringify(defs).includes('Iv1.'), 'copilot client_id 不出现在公开定义');
  assert.ok(!JSON.stringify(defs).includes('f022c'), 'qwen client_id 不出现在公开定义');
  assert.ok(!JSON.stringify(defs).includes('9d1c250a'), 'claude client_id 不出现在公开定义');
  const bad = await ov.start({ vendor: 'openai' });
  assert.strictEqual(bad.ok, false);
  const badPaste = await ov.paste({ vendor: 'nope', token: 'x' });
  assert.strictEqual(badPaste.ok, false);
  const badEx = await ov.exchange({ loginId: 'nope', code: 'x' });
  assert.strictEqual(badEx.ok, false, '未知登录会话的 exchange 必须拒绝');
  assert.strictEqual(ov.cancel('nonexistent').ok, true);
  const st = ov.status();
  assert.ok(Array.isArray(st.vendors) && Array.isArray(st.logins));
  // 不支持续期的厂商 refreshVendorTokens 必须拒绝（不出网）
  await assert.rejects(() => ov.refreshVendorTokens({ auth: { vendor: 'copilot', refreshToken: 'x' } }));
});

test('gateway: 未知 pid 404 / 错 key 401（鉴权在令牌交换之前，不出网）', async () => {
  const gw = require('../daemon/gateway.js');
  const server = http.createServer((req, res) => gw.handle(req, res, new URL(req.url, 'http://127.0.0.1')));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    const base = `http://127.0.0.1:${port}`;
    let r = await fetch(`${base}/wdgw/pNoSuch/v1/chat/completions`, { method: 'POST', body: '{}' });
    assert.strictEqual(r.status, 404);
    // 真实台账里存在 oauth 供应商（SecTest），但用错 key → 401，且不会触发外网令牌交换
    const pid = models.list().providers.find((x) => x.name === 'SecTest').pid;
    r = await fetch(`${base}/wdgw/${pid}/v1/chat/completions`, { method: 'POST', headers: { authorization: 'Bearer wrong-key' }, body: '{}' });
    assert.strictEqual(r.status, 401);
    r = await fetch(`${base}/wdgw/${pid}/v1/chat/completions`, { method: 'POST', body: '{}' });
    assert.strictEqual(r.status, 401, '无 Bearer 也必须 401');
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('refreshProviderToken: 台账 auth/apiKey 与官方条目 apiKey 同步更新', async () => {
  const r = await models.addProvider({
    name: 'RefreshMe', baseUrl: 'https://portal.example/v1', apiKey: 'old-token', models: ['m1'],
    auth: { type: 'oauth', vendor: 'qwen', accessToken: 'old-token', refreshToken: 'r1', account: '' },
  });
  assert.strictEqual(r.ok, true);
  const official = officialRead();
  const e = official.find((m) => m.id === 'refreshme/m1');
  assert.strictEqual(e.apiKey, 'old-token');
  const upd = await models.refreshProviderToken(r.pid, { accessToken: 'new-token', refreshToken: 'r2', expiresAt: Date.now() + 3600000 });
  assert.strictEqual(upd.ok, true);
  assert.strictEqual(upd.entries, 1, '官方条目 apiKey 必须同步');
  const ledged = models.managedRead().providers[r.pid];
  assert.strictEqual(ledged.apiKey, 'new-token');
  assert.strictEqual(ledged.auth.accessToken, 'new-token');
  assert.strictEqual(ledged.auth.refreshToken, 'r2');
  const e2 = officialRead().find((m) => m.id === 'refreshme/m1');
  assert.strictEqual(e2.apiKey, 'new-token');
  const bad = await models.refreshProviderToken('pNoSuch', { accessToken: 'x' });
  assert.strictEqual(bad.ok, false);
});

test('findVendorProvider: 同厂商同账号复用、不同账号并存、跨厂商隔离', async () => {
  const a = await models.addProvider({
    name: 'Qwen · alice', baseUrl: 'https://portal.example/v1', apiKey: 't1', models: ['m1'],
    auth: { type: 'oauth', vendor: 'qwen', accessToken: 't1', account: 'alice' },
  });
  const b = await models.addProvider({
    name: 'Qwen · bob', baseUrl: 'https://portal.example/v1', apiKey: 't2', models: ['m1'],
    auth: { type: 'oauth', vendor: 'qwen', accessToken: 't2', account: 'bob' },
  });
  const c = await models.addProvider({
    name: 'Copilot · alice', models: ['g1'],
    auth: { type: 'oauth', vendor: 'copilot', accessToken: 'gh1', account: 'alice' },
    gateway: true,
  });
  assert.strictEqual(models.findVendorProvider('qwen', 'alice').pid, a.pid, '同厂商同账号必须复用');
  assert.strictEqual(models.findVendorProvider('qwen', 'bob').pid, b.pid);
  assert.strictEqual(models.findVendorProvider('copilot', 'alice').pid, c.pid, '不同厂商互不串');
  assert.strictEqual(models.findVendorProvider('qwen', 'carol'), null, '未登录账号返回空');
  // 空 account（手贴通道无账号信息）= 单账号语义：同厂商的无账号供应商就是 upsert 目标（返回 RefreshMe 而非 null）
  const anon = models.findVendorProvider('qwen', '');
  assert.ok(anon && anon.name === 'RefreshMe', '空账号应命中同厂商的无账号供应商');
  assert.strictEqual(models.findVendorProvider('nosuchvendor', ''), null, '无该厂商供应商返回空');
});

test('令牌型网关供应商（协议转换）：台账 protocol/upstreamBase、条目指向网关、apiKey=网关 key', async () => {
  const r = await models.addProvider({
    name: 'Anthropic 转换', baseUrl: 'https://api.anthropic.com', models: ['claude-sonnet-4-5'],
    gateway: true, protocol: 'anthropic',
    auth: { type: 'token', vendor: 'anthropic', accessToken: 'sk-ant-test' },
  });
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  const p = models.list().providers.find((x) => x.pid === r.pid);
  assert.strictEqual(p.gateway, true);
  assert.strictEqual(p.protocol, 'anthropic');
  assert.strictEqual(p.hasKey, true);
  const ledged = models.managedRead().providers[r.pid];
  assert.strictEqual(ledged.upstreamBase, 'https://api.anthropic.com', '上游 base 落 upstreamBase');
  assert.strictEqual(ledged.protocol, 'anthropic');
  assert.ok(ledged.apiKey.startsWith('wdgw_'), '条目用随机网关 key');
  assert.strictEqual(ledged.auth.accessToken, 'sk-ant-test', '上游 key 在 auth.accessToken');
  assert.ok(ledged.baseUrl.startsWith('http://127.0.0.1:') && ledged.baseUrl.includes('/wdgw/'), 'baseUrl=网关 URL');
  const entry = officialRead().find((m) => m.id === 'anthropic-转换/claude-sonnet-4-5') || officialRead().find((m) => m.id.endsWith('/claude-sonnet-4-5') && String(m.vendor).includes('Anthropic'));
  assert.ok(entry, '官方文件有注入条目');
  assert.ok(String(entry.url).includes('/wdgw/'), '条目 url 指向本地网关');
});

test('gateway keepalive: 无注入中的 oauth 供应商时零操作（不出网）', async () => {
  const gw = require('../daemon/gateway.js');
  // 把台账里所有 oauth 供应商移出注入 → keepalive 无目标，纯零操作
  for (const p of models.list().providers.filter((x) => x.auth)) {
    await models.setInject(p.pid, false);
  }
  const r = await gw.keepalive();
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.checked, 0);
});
