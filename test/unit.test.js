'use strict';
// 单元测试（node --test）：不访问网络、不触碰真实客户端数据（全部在临时目录构造合成数据）
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const cp = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-test-'));
process.env.WD_DATA_DIR = path.join(TMP, 'data');
process.env.WD_WB_ROOT = path.join(TMP, 'wb');
process.env.WD_AUTH_FILE = path.join(TMP, 'auth.info');
fs.mkdirSync(process.env.WD_DATA_DIR, { recursive: true });
fs.mkdirSync(process.env.WD_WB_ROOT, { recursive: true });

const core = require('../daemon/core.js');
const adapter = require('../daemon/adapter.js');

test('withUidLock: 同 key 串行、不同 key 并行', async () => {
  const order = [];
  const p1 = core.withUidLock('u1', async () => { order.push('a1'); await core.sleep(40); order.push('a2'); });
  const p2 = core.withUidLock('u1', async () => { order.push('b'); });
  const p3 = core.withUidLock('u2', async () => { order.push('c'); });
  await Promise.all([p1, p2, p3]);
  assert.strictEqual(order[0], 'a1');
  assert.ok(order.indexOf('b') > order.indexOf('a2'), 'b 必须在 a 结束后执行');
  assert.ok(order.indexOf('c') < order.indexOf('a2'), 'c 不同 key 不应被阻塞');
});

test('单实例锁：同 DATA_DIR 第二实例返回 ok=false', () => {
  const held = core.acquireInstanceLock();
  assert.strictEqual(held.ok, true);
  try {
    const r = cp.spawnSync(process.execPath, ['-e', 'const c=require(process.argv[1]);process.stdout.write(JSON.stringify(c.acquireInstanceLock()))', path.join(ROOT, 'daemon/core.js')], { env: { ...process.env }, encoding: 'utf8' });
    const j = JSON.parse(r.stdout || '{}');
    assert.strictEqual(j.ok, false);
    assert.ok(j.pid > 0);
  } finally { core.releaseInstanceLock(); }
});

test('adapter: 端点双前缀兜底数组', () => {
  const e = adapter.endpointsFor('checkin');
  assert.strictEqual(e.length, 2);
  assert.ok(e.every((x) => x.startsWith('/')));
  const t = adapter.endpointsFor('taskClaim', { code: 'abc' });
  assert.ok(t.some((x) => x.includes('/abc/claim')));
});

test('updater: 下载 + apply + rollback + 语法预检 + 验签 + 路径校验', () => {
  const repo = path.join(TMP, 'repo1');
  fs.mkdirSync(repo, { recursive: true });
  fs.cpSync(path.join(ROOT, 'daemon'), path.join(repo, 'daemon'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(repo, 'package.json'));

  const stage = path.join(TMP, 'stage1');
  fs.mkdirSync(path.join(stage, 'daemon'), { recursive: true });
  fs.writeFileSync(path.join(stage, 'daemon', 'adapter.js'), fs.readFileSync(path.join(ROOT, 'daemon', 'adapter.js'), 'utf8') + '\n// STAGED-MARK\n');
  fs.writeFileSync(path.join(stage, 'daemon', 'staged-new.js'), 'module.exports = 1;\n');
  const archive = path.join(TMP, 'pkg1.tgz');
  // Windows Git Bash 的 tar 会把含盘符的 -czf 目标误当远程 shell，改用相对路径 + cwd
  cp.execFileSync('tar', ['-czf', 'pkg1.tgz', '-C', stage, 'daemon'], { cwd: TMP });
  const sha = crypto.createHash('sha256').update(fs.readFileSync(archive)).digest('hex');
  const manifest = {
    version: '9.9.9', url: 'https://example.test/updates/pkg.tgz', sha256: sha,
    files: ['daemon/adapter.js', 'daemon/staged-new.js'],
  };
  const manifestFile = path.join(TMP, 'manifest1.json');
  fs.writeFileSync(manifestFile, JSON.stringify(manifest));

  const childScript = `
const fs=require('fs'),crypto=require('crypto'),path=require('path');
const repo=process.env.TEST_REPO;
const u=require(path.join(repo,'daemon','updater.js'));
const archive=fs.readFileSync(process.env.TEST_ARCHIVE);
let manifest=JSON.parse(fs.readFileSync(process.env.TEST_MANIFEST,'utf8'));
const feed='https://example.test/updates/manifest.json';
const out={};
(async()=>{
  if (process.env.TEST_SIGN==='1') {
    const kp=crypto.generateKeyPairSync('ed25519');
    const payload=(m)=>m.version+'\\n'+m.url+'\\n'+m.sha256+'\\n'+m.files.join(',');
    manifest.sig=crypto.sign(null,Buffer.from(payload(manifest)),kp.privateKey).toString('base64');
    out.cfg=u.setConfig({feed,pubkey:kp.publicKey.export({type:'spki',format:'pem'})});
    if (process.env.TEST_TAMPER==='1') manifest.version='9.9.10';
  } else out.cfg=u.setConfig({feed});
  if (process.env.TEST_BADFILES==='1') manifest.files=['../evil'];
  globalThis.fetch=async (url)=>{
    if (String(url)===feed) return {ok:true,status:200,json:async()=>manifest,headers:{get:()=>null}};
    return {ok:true,status:200,headers:{get:()=>String(archive.length)},body:(async function*(){yield archive;})()};
  };
  out.check=await u.check({});
  if (process.env.TEST_STOP_AFTER_CHECK==='1') { process.stdout.write('JSON:'+JSON.stringify(out)); return; }
  out.dl=await u.download({});
  out.apply=u.apply();
  const adapter=path.join(repo,'daemon','adapter.js');
  out.markAfterApply=fs.readFileSync(adapter,'utf8').includes('STAGED-MARK');
  out.probeAfterApply=fs.existsSync(path.join(repo,'daemon','staged-new.js'));
  out.rb=u.rollback();
  out.markAfterRb=fs.readFileSync(adapter,'utf8').includes('STAGED-MARK');
  out.probeAfterRb=fs.existsSync(path.join(repo,'daemon','staged-new.js'));
  process.stdout.write('JSON:'+JSON.stringify(out));
})().catch(e=>process.stdout.write('JSON:'+JSON.stringify({fatal:e.message})));`;

  const runChild = (env) => {
    const r = cp.spawnSync(process.execPath, ['-e', childScript], {
      env: { ...process.env, TEST_REPO: repo, TEST_ARCHIVE: archive, TEST_MANIFEST: manifestFile, ...env }, encoding: 'utf8', timeout: 30000,
    });
    const line = (r.stdout || '').split('\n').find((l) => l.startsWith('JSON:'));
    assert.ok(line, '子进程无输出: ' + (r.stderr || '').slice(0, 300));
    return JSON.parse(line.slice(5));
  };

  // 1) 正常流程 + 验签
  const ok = runChild({ TEST_SIGN: '1' });
  assert.strictEqual(ok.cfg.ok, true);
  assert.strictEqual(ok.check.ok, true, JSON.stringify(ok.check));
  assert.strictEqual(ok.check.available, true);
  assert.strictEqual(ok.dl.ok, true, JSON.stringify(ok.dl));
  assert.strictEqual(ok.apply.ok, true, JSON.stringify(ok.apply));
  assert.strictEqual(ok.markAfterApply, true);
  assert.strictEqual(ok.probeAfterApply, true);
  assert.strictEqual(ok.rb.ok, true);
  assert.strictEqual(ok.markAfterRb, false);
  assert.strictEqual(ok.probeAfterRb, false);

  // 2) 清单签名不匹配（签名后篡改 version）→ 拒绝
  const tampered = runChild({ TEST_SIGN: '1', TEST_TAMPER: '1', TEST_STOP_AFTER_CHECK: '1' });
  assert.strictEqual(tampered.check.ok, false);
  assert.match(String(tampered.check.error), /签名/);

  // 3) 清单 files 含 .. → 拒绝
  const bad = runChild({ TEST_BADFILES: '1', TEST_STOP_AFTER_CHECK: '1' });
  assert.strictEqual(bad.check.ok, false);
  assert.match(String(bad.check.error), /非法路径/);

  // 4) 预检：暂存包中 JS 语法错误 → apply 拒绝且不覆盖
  const repo2 = path.join(TMP, 'repo2');
  fs.cpSync(repo, repo2, { recursive: true });
  const stage2 = path.join(TMP, 'stage2');
  fs.mkdirSync(path.join(stage2, 'daemon'), { recursive: true });
  fs.writeFileSync(path.join(stage2, 'daemon', 'adapter.js'), fs.readFileSync(path.join(ROOT, 'daemon', 'adapter.js'), 'utf8') + '\n// STAGED-MARK\n');
  fs.writeFileSync(path.join(stage2, 'daemon', 'staged-new.js'), 'function ( {');
  const archive2 = path.join(TMP, 'pkg2.tgz');
  cp.execFileSync('tar', ['-czf', 'pkg2.tgz', '-C', stage2, 'daemon'], { cwd: TMP });
  const sha2 = crypto.createHash('sha256').update(fs.readFileSync(archive2)).digest('hex');
  const mf2 = path.join(TMP, 'manifest2.json');
  fs.writeFileSync(mf2, JSON.stringify({ version: '9.9.9', url: 'https://example.test/updates/pkg.tgz', sha256: sha2, files: ['daemon/adapter.js', 'daemon/staged-new.js'] }));
  fs.mkdirSync(path.join(TMP, 'data2'), { recursive: true });
  const r2 = cp.spawnSync(process.execPath, ['-e', childScript], {
    env: { ...process.env, WD_DATA_DIR: path.join(TMP, 'data2'), TEST_REPO: repo2, TEST_ARCHIVE: archive2, TEST_MANIFEST: mf2 }, encoding: 'utf8', timeout: 30000,
  });
  const j2 = JSON.parse((r2.stdout || '').split('\n').find((l) => l.startsWith('JSON:')).slice(5));
  assert.strictEqual(j2.apply.ok, false);
  assert.match(String(j2.apply.error), /预检失败/, JSON.stringify({ dl: j2.dl, check: j2.check, apply: j2.apply }));
  assert.strictEqual(fs.readFileSync(path.join(repo2, 'daemon', 'adapter.js'), 'utf8').includes('STAGED-MARK'), false);
});

test('会话分支：锚点解析与切点（纯函数）', () => {
  const fork = require('../daemon/session-fork.js');
  const dir = path.join(process.env.WD_WB_ROOT, 'projects', 'p1');
  fs.mkdirSync(dir, { recursive: true });
  const sid = 'sess-aaaa-1111';
  const lines = [
    { type: 'message', role: 'user', timestamp: 1766800000000, content: [{ type: 'text', text: '<user_query>第一个问题</user_query>' }] },
    { type: 'message', role: 'assistant', timestamp: 1766800001000, content: [{ type: 'text', text: '第一个回答' }] },
    { type: 'message', role: 'user', timestamp: 1766800002000, content: [{ type: 'text', text: '<user_query>第二个问题</user_query>' }] },
    { type: 'message', role: 'assistant', timestamp: 1766800003000, content: [{ type: 'text', text: '第二个回答' }] },
  ].map((x) => JSON.stringify(x)).join('\n') + '\n';
  fs.writeFileSync(path.join(dir, sid + '.jsonl'), lines);

  const anchors = fork.listAnchors(sid);
  assert.strictEqual(anchors.ok, true);
  assert.strictEqual(anchors.anchors.length, 4);
  const p1 = fork.planFork(lines, '#1');
  assert.strictEqual(p1.ok, true);
  assert.strictEqual(p1.keep, 1);
  assert.strictEqual(p1.keptRecords, 1);
  const p2 = fork.planFork(lines, '#3');
  assert.strictEqual(p2.ok, true);
  assert.strictEqual(p2.keep, 3);
  assert.strictEqual(fork.planFork(lines, '#99').ok, false);
});

test('用量统计：跨副本去重与按模型聚合 + 解析缓存落盘', async () => {
  const usage = require('../daemon/usage.js');
  const pdir = path.join(process.env.WD_WB_ROOT, 'projects', 'p2');
  fs.mkdirSync(pdir, { recursive: true });
  const now = Date.now();
  const mk = (model, input, output) => JSON.stringify({ type: 'message', timestamp: now, model, message: { usage: { input_tokens: input, output_tokens: output } } });
  const srcId = 'sess-bbbb-2222';
  const lines = [mk('model-a', 100, 10), mk('model-b', 50, 5)].join('\n') + '\n';
  fs.writeFileSync(path.join(pdir, srcId + '.jsonl'), lines);
  // 副本会话（血缘 __copyOf）内容相同 → 应整体排除
  const copyId = 'sess-cccc-3333';
  fs.writeFileSync(path.join(pdir, copyId + '.jsonl'), lines);
  fs.writeFileSync(path.join(process.env.WD_DATA_DIR, 'session-keep.json'), JSON.stringify({ [copyId]: { __copyOf: srcId } }));

  const r = await usage.scanTokens({ days: 7 });
  assert.ok(r.total.input >= 150, '应计入源会话用量');
  assert.strictEqual(r.total.input, 150);
  assert.strictEqual(r.total.output, 15);
  const ma = r.byModel.find((m) => m.key === 'model-a');
  assert.ok(ma && ma.input === 100 && ma.output === 10);
  assert.ok(fs.existsSync(path.join(process.env.WD_DATA_DIR, 'usage-cache.json')), '解析缓存应落盘');
  // 再扫一次（走持久缓存）结果一致
  const r2 = await usage.scanTokens({ days: 7 });
  assert.strictEqual(r2.total.input, 150);
});

test('令牌刷新落盘保护：备份指纹变化时放弃写回', () => {
  const keyring = require('../daemon/keyring.js');
  const accounts = path.join(process.env.WD_DATA_DIR, 'accounts');
  fs.mkdirSync(accounts, { recursive: true });
  const f = path.join(accounts, 'u-test.info');
  fs.writeFileSync(f, JSON.stringify({ auth: {} }), { mode: 0o600 });
  const before = fs.readFileSync(f, 'utf8');
  const r = keyring.persistTokens('u-test', { accessToken: 'a', refreshToken: 'b', expiresIn: 3600, expectSig: 'stale-signature' });
  assert.strictEqual(r, false);
  assert.strictEqual(fs.readFileSync(f, 'utf8'), before);
  assert.strictEqual(keyring.authFileSig('u-test'), keyring.authFileSig('u-test'));
});

test('限时免费额度：活动目录解析、百分比换算、重置时间归一化与失效降噪', async () => {
  const fq = require('../daemon/free-quota.js');
  const cfg = {
    data: {
      models: [{ id: 'hy4.1-flash', name: 'Hy4.1 flash' }],
      modelPromotions: [
        { id: 'free-trial', enabled: true, kind: 'discount', badge: { label: '限时免费' },
          hover: { textZh: '每日赠送免费额度' },
          schedule: { validUntil: '2027-02-01T00:00:00+08:00' },
          matchers: [{ date_range: { start: '2026-12-01', end: '2027-01-31' } }],
          modelIds: ['hy4flash-free', 'hy4.1-flash'] },
        { id: 'paid-sale', enabled: true, badge: { label: '限时折扣' }, modelIds: ['paid-model'] },
      ],
      productFeaturesConfig: { ModelRateLimitCap: { lines: [
        { displayName: 'Hy4 flash', freeId: 'hy4flash-free', paidId: 'hy4flash' },
      ] } },
    },
  };
  const cat = fq.parseCatalog(cfg);
  assert.ok(cat && cat.source === 'official');
  assert.deepStrictEqual(cat.modelIds, ['hy4flash-free', 'hy4.1-flash']);
  assert.strictEqual(cat.promotions.length, 1);
  assert.strictEqual(cat.promotions[0].validUntil, '2027-02-01T00:00:00+08:00');
  assert.strictEqual(cat.nameById['hy4flash-free'], 'Hy4 flash');
  assert.strictEqual(cat.nameById['hy4.1-flash'], 'Hy4.1 flash');
  assert.strictEqual(fq.parseCatalog({ data: {} }), null);

  assert.strictEqual(fq.normalizeReset(1798444075), 1798444075000);
  assert.strictEqual(fq.normalizeReset(1798444075000), 1798444075000);
  assert.strictEqual(fq.normalizeReset(0), 0);
  assert.strictEqual(fq.normalizeReset('bad'), 0);

  const orig = adapter.officialJson;
  try {
    adapter.officialJson = async () => ({ ok: true, data: { models: [
      { model: 'hy4.1-flash', percent: 73, reset_at: 1798444075, status: 'normal' },
      { model: 'hy4flash-free', percent: 100, reset_at: 0, status: 'exhausted', shared_models: ['a', 'b'] },
    ] } });
    const r = await fq.queryUid('u-fq', cat.modelIds, cat);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.models.length, 2);
    assert.strictEqual(r.models[0].remaining, 27);
    assert.strictEqual(r.models[0].resetAt, 1798444075000);
    assert.strictEqual(r.models[0].promotion.id, 'free-trial');
    assert.strictEqual(r.models[1].remaining, 0);
    assert.deepStrictEqual(r.models[1].sharedModels, ['a', 'b']);
    assert.strictEqual(fq.summarize([{ ok: true, authFailed: false, models: r.models }]).exhausted, 1);

    adapter.officialJson = async () => ({ ok: false, authFailed: true, error: '令牌失效', code: 'auth_failed' });
    const bad = await fq.queryUid('u-fq', cat.modelIds, cat);
    assert.strictEqual(bad.ok, false);
    assert.strictEqual(bad.authFailed, true);
    assert.strictEqual(fq.summarize([bad]).authFailed, 1);
    assert.ok(!JSON.stringify(bad).includes('Bearer'), '结果不得包含令牌');
  } finally { adapter.officialJson = orig; }
});

test('会话保留：全量复制（limit=0）与血缘幂等', async () => {
  const { DatabaseSync } = require('node:sqlite');
  const keep = require('../daemon/session-keep.js');
  const db = new DatabaseSync(path.join(process.env.WD_WB_ROOT, 'workbuddy.db'));
  db.exec(`CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY, user_id TEXT, title TEXT,
    created_at INTEGER, updated_at INTEGER, last_activity_at INTEGER,
    deleted_at INTEGER, is_background_automation INTEGER,
    agent_dirty INTEGER, agent_dirty_at INTEGER, agent_last_synced INTEGER, verified_at INTEGER
  )`);
  const dir = path.join(process.env.WD_WB_ROOT, 'projects', 'keep-p');
  fs.mkdirSync(dir, { recursive: true });
  const N = 55; // 超过默认 50 条上限，验证全量模式
  for (let i = 0; i < N; i++) {
    const sid = 'keep-src-' + i;
    db.prepare(`INSERT INTO sessions (id,user_id,title,created_at,updated_at,last_activity_at,deleted_at,is_background_automation,agent_dirty)
      VALUES (?,?,?,?,?,?,NULL,0,0)`).run(sid, 'u-src', 't' + i, 1000 + i, 1000 + i, 1000 + i);
    fs.writeFileSync(path.join(dir, sid + '.jsonl'), JSON.stringify({ type: 'message', sessionId: sid, content: 'hi ' + i }) + '\n');
  }
  db.close();
  const r1 = await keep.preserveSessions('u-src', 'u-dst', 0);
  assert.strictEqual(r1.copied, N);
  assert.strictEqual(r1.failed, 0);
  const r2 = await keep.preserveSessions('u-src', 'u-dst', 0);
  assert.strictEqual(r2.copied, 0, '血缘幂等：重复同步不再复制');
  assert.strictEqual(r2.skipped, N);
});

test('记忆迁移：并入、幂等、源更新刷新、链式剥离', () => {
  const mk = require('../daemon/memory-keep.js');
  const memDir = path.join(process.env.WD_WB_ROOT, 'memory');
  fs.mkdirSync(memDir, { recursive: true });
  const uA = 'mem-a', uB = 'mem-b', uC = 'mem-c';
  const write = (uid, body, ver) => fs.writeFileSync(mk.memPath(uid),
    `# User Memory Profile\n> Last updated: 2026-01-01T00:00:00Z\n> Version: ${ver}\n\n## Memory Block\n${body}\n\n---\n\n` +
    `<!-- RAW_JSON_START\n${JSON.stringify({ uid, memoryBlock: body, updatedAt: '2026-01-01T00:00:00Z' }, null, 2)}\nRAW_JSON_END -->\n`);

  write(uA, 'A 的记忆内容', 1);
  write(uB, 'B 自己的记忆', 3);
  const r1 = mk.migrateMemory(uA, uB);
  assert.strictEqual(r1.migrated, 1);
  const after1 = fs.readFileSync(mk.memPath(uB), 'utf8');
  assert.ok(after1.includes('A 的记忆内容'), '源记忆已并入');
  assert.ok(after1.includes('B 自己的记忆'), '目标自身记忆保留');
  assert.ok(after1.includes('wdmem:start src=' + uA), '标记块存在');
  assert.ok(after1.includes('RAW_JSON_END'), 'RAW_JSON 尾部保留');

  const r2 = mk.migrateMemory(uA, uB);
  assert.strictEqual(r2.migrated, 0);
  assert.strictEqual(r2.reason, 'already-synced', '幂等：哈希一致跳过');

  write(uA, 'A 的记忆内容 v2', 2);
  const r3 = mk.migrateMemory(uA, uB);
  assert.strictEqual(r3.migrated, 1);
  assert.strictEqual(r3.updated, true, '源更新 → 原位刷新');
  const after3 = fs.readFileSync(mk.memPath(uB), 'utf8');
  assert.strictEqual(after3.split('A 的记忆内容 v2').length - 1, 2, '刷新：正文+RAW_JSON 镜像各一份，不重复追加');
  assert.ok(!after3.includes('A 的记忆内容\n'), '旧版内容已被原位替换');

  const r4 = mk.migrateMemory(uB, uC);
  assert.strictEqual(r4.migrated, 1);
  const cRaw = fs.readFileSync(mk.memPath(uC), 'utf8');
  assert.ok(cRaw.includes('B 自己的记忆'), 'C 拿到 B 自身记忆');
  assert.ok(cRaw.includes('wdmem:start src=' + uB), 'C 有 B 的标记块');
  assert.ok(!cRaw.includes('A 的记忆内容'), '链式迁移剥离源里的旧标记块，不携带 A 的内容');

  assert.strictEqual(mk.migrateMemory(uA, uA).reason, 'same-account');
  assert.strictEqual(mk.migrateMemory('mem-none', uA).reason, 'source-empty');
  // JSON 注入安全：记忆内容里含 $& 等替换模式串不得破坏重组
  write(uA, '包含 $& 特殊串的记忆', 4);
  const r5 = mk.migrateMemory(uA, uB);
  assert.strictEqual(r5.migrated, 1);
  const after5 = fs.readFileSync(mk.memPath(uB), 'utf8');
  assert.ok(after5.includes('包含 $& 特殊串的记忆'), '替换特殊字符不被解释');
});

test('号池导出：自定义目录与非法目录校验', () => {
  const transfer = require('../daemon/transfer.js');
  const pool = require('../daemon/pool.js');
  fs.mkdirSync(pool.ACCOUNTS_DIR, { recursive: true });
  fs.writeFileSync(path.join(pool.ACCOUNTS_DIR, 'u-export.info'), JSON.stringify({ account: { uid: 'u-export', nickname: 'T' } }), { mode: 0o600 });
  const custom = path.join(TMP, 'my-exports');
  fs.mkdirSync(custom, { recursive: true });
  const r = transfer.exportPool('pass123456', custom);
  assert.strictEqual(r.ok, true);
  assert.ok(r.file.startsWith(custom + path.sep), '应写入指定目录');
  assert.strictEqual(JSON.parse(fs.readFileSync(r.file, 'utf8')).format, 'workdaddy-pool');
  assert.strictEqual(fs.statSync(r.file).mode & 0o777, 0o600);
  assert.strictEqual(transfer.exportPool('pass123456', 'relative/dir').ok, false);
  assert.strictEqual(transfer.exportPool('pass123456', path.join(TMP, 'not-exist')).ok, false);
  const def = transfer.exportPool('pass123456');
  assert.strictEqual(def.ok, true);
  assert.ok(def.file.includes(path.join('data', 'exports') + path.sep), '留空应写默认 exports');
});

test.after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {} });

// ---- 启动引导（boot-client.js，原版 launcher 冷启动语义） ----
const bootClient = require('../daemon/boot-client.js');

test('boot-client: decideBootAction 三分支决策', () => {
  assert.strictEqual(bootClient.decideBootAction({ cdpUp: true, running: true, hasCdpArg: false }), 'cdp-ready');
  assert.strictEqual(bootClient.decideBootAction({ cdpUp: true, running: false, hasCdpArg: false }), 'cdp-ready');
  assert.strictEqual(bootClient.decideBootAction({ cdpUp: false, running: false, hasCdpArg: false }), 'launch');
  assert.strictEqual(bootClient.decideBootAction({ cdpUp: false, running: true, hasCdpArg: true }), 'waiting');
  assert.strictEqual(bootClient.decideBootAction({ cdpUp: false, running: true, hasCdpArg: false }), 'relaunch');
  assert.strictEqual(bootClient.decideBootAction({ cdpUp: false, running: true, hasCdpArg: false, inspectFailed: true }), 'waiting');
});

const BOOT_BASE = { cdpPort: 9222, platform: 'darwin', bin: '/x/WorkBuddy.app/Contents/MacOS/Electron', sleep: async () => {} };

test('boot-client: bootEnsureClient 编排（全分支，依赖注入）', async () => {
  // CDP 已就绪 → 不识别进程、不重启
  let r = await bootClient.bootEnsureClient({
    ...BOOT_BASE,
    probe: async () => true,
    inspect: async () => { throw new Error('不应识别进程'); },
    restart: async () => { throw new Error('不应重启'); },
  });
  assert.strictEqual(r.action, 'cdp-ready');

  let restarts = 0;
  const countRestart = async () => { restarts++; };

  // 未运行 → 直接带参拉起
  r = await bootClient.bootEnsureClient({
    ...BOOT_BASE,
    probe: async () => false,
    inspect: async () => ({ running: false, hasCdpArg: false }),
    restart: countRestart,
  });
  assert.strictEqual(r.action, 'launched');
  assert.strictEqual(restarts, 1);

  // 在运行但无调试参数 → 宽限后自动重启为调试模式（原版 launcher 语义）
  r = await bootClient.bootEnsureClient({
    ...BOOT_BASE,
    probe: async () => false,
    inspect: async () => ({ running: true, hasCdpArg: false }),
    restart: countRestart,
  });
  assert.strictEqual(r.action, 'relaunched');
  assert.strictEqual(restarts, 2);

  // 在运行且已带调试参数（冷启动中 / env-only 启动）→ 宽限复查后仍等待，不重启
  r = await bootClient.bootEnsureClient({
    ...BOOT_BASE,
    probe: async () => false,
    inspect: async () => ({ running: true, hasCdpArg: true }),
    restart: countRestart,
  });
  assert.strictEqual(r.action, 'waiting');
  assert.strictEqual(restarts, 2, '带参启动中的客户端不应被杀');

  // 宽限期间 CDP 上线（env-only 启动场景）→ cdp-ready，不重启
  let probes = 0;
  r = await bootClient.bootEnsureClient({
    ...BOOT_BASE,
    probe: async () => (++probes >= 3), // 首轮窗口 2 次全空，宽限后第 3 次就绪
    inspect: async () => ({ running: true, hasCdpArg: false }),
    restart: countRestart,
  });
  assert.strictEqual(r.action, 'cdp-ready');
  assert.strictEqual(restarts, 2);

  // 重启失败 → failed 且带错误信息（不抛出，daemon boot 不受影响）
  r = await bootClient.bootEnsureClient({
    ...BOOT_BASE,
    probe: async () => false,
    inspect: async () => ({ running: true, hasCdpArg: false }),
    restart: async () => { throw new Error('CDP 30s 未就绪'); },
  });
  assert.strictEqual(r.action, 'failed');
  assert.ok(/CDP 30s/.test(r.error));

  // WD_BOOT_CLIENT 开关关闭 → 跳过（不探测进程、不重启）
  r = await bootClient.bootEnsureClient({
    ...BOOT_BASE, enabled: 'off',
    probe: async () => false,
    inspect: async () => { throw new Error('不应识别进程'); },
    restart: async () => { throw new Error('不应重启'); },
  });
  assert.strictEqual(r.action, 'skipped');

  // Windows 已支持引导：未运行 → 拉起（跨平台路径落地）
  r = await bootClient.bootEnsureClient({
    ...BOOT_BASE, platform: 'win32',
    probe: async () => false,
    inspect: async () => ({ running: false, hasCdpArg: false }),
    restart: countRestart,
    client: { winLightRunning: () => false }, // 桩环境无 tasklist，显式声明客户端未运行
  });
  assert.strictEqual(r.action, 'launched');
  assert.strictEqual(restarts, 3);

  // 未知平台 → 不支持
  r = await bootClient.bootEnsureClient({
    ...BOOT_BASE, platform: 'freebsd',
    probe: async () => false,
    inspect: async () => { throw new Error('不应识别进程'); },
    restart: async () => { throw new Error('不应重启'); },
  });
  assert.strictEqual(r.action, 'unsupported');
});

test('boot-client: inspectClientProcess 对不存在路径返回未运行', async () => {
  const st = await bootClient.inspectClientProcess('/nonexistent-wd-test/Electron');
  assert.deepStrictEqual(st, { running: false, hasCdpArg: false });
});

test('boot-client: 拒绝引导工具自身启动器（防套娃重启）', async () => {
  const client = require('../daemon/client.js');
  assert.strictEqual(client.isToolOwnApp('/Applications/WorkBuddy Tools.app/Contents/MacOS/launch'), true);
  assert.strictEqual(client.isToolOwnApp('/Applications/WorkBuddy.app/Contents/MacOS/Electron'), false);
  let restarts = 0;
  const r = await bootClient.bootEnsureClient({
    ...BOOT_BASE,
    bin: '/Applications/WorkBuddy Tools.app/Contents/MacOS/launch',
    probe: async () => false,
    inspect: async () => ({ running: true, hasCdpArg: false }),
    restart: async () => { restarts++; },
  });
  assert.strictEqual(r.action, 'failed');
  assert.ok(/拒绝引导工具自身启动器/.test(r.error));
  assert.strictEqual(restarts, 0);
});

test('platform-paths: 三平台应用支持根 / 扩展数据根 / 登录凭据目录', () => {
  const pp = require('../daemon/platform-paths.js');
  const saved = {};
  const keys = ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME'];
  for (const k of keys) saved[k] = process.env[k];
  try {
    process.env.HOME = path.join(TMP, 'fakehome');
    process.env.USERPROFILE = path.join(TMP, 'fakehome', 'win');
    process.env.APPDATA = path.join(process.env.USERPROFILE, 'AppData', 'Roaming');
    process.env.LOCALAPPDATA = path.join(process.env.USERPROFILE, 'AppData', 'Local');
    process.env.XDG_CONFIG_HOME = path.join(process.env.HOME, '.config');
    process.env.XDG_DATA_HOME = path.join(process.env.HOME, '.local', 'share');
    assert.strictEqual(pp.appSupport('darwin'), path.join(process.env.HOME, 'Library', 'Application Support'));
    assert.strictEqual(pp.dataSupport('darwin'), pp.appSupport('darwin'));
    assert.strictEqual(pp.appSupport('win32'), process.env.APPDATA);
    assert.strictEqual(pp.dataSupport('win32'), process.env.LOCALAPPDATA);
    assert.strictEqual(pp.appSupport('linux'), process.env.XDG_CONFIG_HOME);
    assert.strictEqual(pp.dataSupport('linux'), process.env.XDG_DATA_HOME);
    const suffix = path.join('CodeBuddyExtension', 'Data', 'Public', 'auth');
    assert.strictEqual(pp.extensionAuth('win32'), path.join(process.env.LOCALAPPDATA, suffix));
    assert.strictEqual(pp.extensionAuth('linux'), path.join(process.env.XDG_DATA_HOME, suffix));
    assert.strictEqual(pp.extensionAuth('darwin'), path.join(pp.appSupport('darwin'), suffix));
  } finally {
    for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
});

test('wdctl: resolveConfig 的 profile / 端口 / 环境变量优先级', () => {
  const { resolveConfig, nodeFlags } = require('../bin/wdctl.js');
  const cn = resolveConfig({ env: {}, argv: [] });
  assert.strictEqual(cn.profile, 'cn');
  assert.strictEqual(cn.profileKey, 'workbuddy-cn');
  assert.strictEqual(cn.port, 47832);
  assert.strictEqual(cn.cdpPort, 9222);
  const ai = resolveConfig({ env: { PROFILE: 'ai' }, argv: [] });
  assert.strictEqual(ai.profile, 'ai');
  assert.strictEqual(ai.port, 47836);
  assert.strictEqual(ai.cdpPort, 9225);
  const override = resolveConfig({ env: { PROFILE: 'ai' }, argv: ['--profile=cn', 'status'] });
  assert.strictEqual(override.profile, 'cn');
  const custom = resolveConfig({ env: { WD_DATA_DIR: path.join(TMP, 'custom'), WD_AUTH_FILE: path.join(TMP, 'a.info'), WBSWITCH_PORT: '50000' }, argv: [] });
  assert.strictEqual(custom.dataDir, path.join(TMP, 'custom'));
  assert.strictEqual(custom.authFile, path.join(TMP, 'a.info'));
  assert.strictEqual(custom.port, 50000);
  assert.strictEqual(custom.lockFile, path.join(TMP, 'custom', 'daemon.lock'));
  assert.ok(Array.isArray(nodeFlags()));
});

// ---- 奖励巡收：官方英文业务性拒绝按跳过处理，不误报为错误（面板「巡收失败：HTTP 200」回归） ----
test('sweepAccount: 英文业务性拒绝（travel/limit 类）计为 skipped，ok=true', async () => {
  const growth = require('../daemon/growth.js');
  const adapter = require('../daemon/adapter.js');
  const keyring = require('../daemon/keyring.js');
  const origOfficial = adapter.officialJson;
  const origToken = keyring.validTokenForUid;
  keyring.validTokenForUid = async () => 'tok';
  adapter.officialJson = async ({ endpoint, method }) => {
    if (method === 'GET') {
      const data = {
        tasks: { tasks: [] },
        streak: {},
        travelStatus: {},
        travelConfig: { locations: [] },
        lotterySummary: { chances: 0 },
      }[endpoint];
      return { ok: true, data: data ?? {} };
    }
    // POST：官方英文业务性拒绝（实机 scheduler-state.json 观测到的原文）+ 中文既有样例
    const deny = {
      travelClaim: 'not arrived yet',
      travelDepart: 'daily limit reached',
      taskAccept: '已领取',
      buddyOpen: 'no unclaimed travel',
    };
    return { ok: false, error: deny[endpoint] || 'unexpected POST ' + endpoint };
  };
  try {
    const r = await growth.sweepAccount('sweeptest-en');
    assert.strictEqual(r.ok, true, 'errors=' + JSON.stringify(r.errors));
    assert.deepStrictEqual(r.errors, []);
    assert.ok((r.skipped || 0) >= 2, 'skipped=' + r.skipped);
    assert.strictEqual(r.claimed + r.redeemed + r.accepted + r.travel + r.drawn, 0);
  } finally {
    adapter.officialJson = origOfficial;
    keyring.validTokenForUid = origToken;
  }
});

test('sweepAccount: 令牌失效等真实故障仍计错误，ok=false（带 errors 明细）', async () => {
  const growth = require('../daemon/growth.js');
  const adapter = require('../daemon/adapter.js');
  const keyring = require('../daemon/keyring.js');
  const origOfficial = adapter.officialJson;
  const origToken = keyring.validTokenForUid;
  keyring.validTokenForUid = async () => 'tok';
  adapter.officialJson = async ({ endpoint, method }) => {
    if (method === 'GET') return { ok: true, data: endpoint === 'tasks' ? { tasks: [] } : {} };
    return { ok: false, error: '令牌失效' };
  };
  try {
    const r = await growth.sweepAccount('sweeptest-bad');
    assert.strictEqual(r.ok, false);
    assert.ok(r.errors.some((m) => m.includes('令牌失效')), 'errors=' + JSON.stringify(r.errors));
  } finally {
    adapter.officialJson = origOfficial;
    keyring.validTokenForUid = origToken;
  }
});

test('积分口径拆分：体验版包不计入 clientCredits，segments 带 trial 标记；旧字段名兜底', () => {
  const health = require('../daemon/health.js');
  // 真实结构：裂变/补偿包（bonus）计入客户端余额；体验版包（sp_tcaca_codebuddy_ide）不计入
  const r = health.parseCredits({ Response: { Data: { TotalCount: 3, TotalDosage: 872, Accounts: [
    { CapacityUnit: 'credits', PackageName: 'Buddy AI个人国内运营裂变包', PackageCode: 'TCACA_code_007_x', SubProductCode: 'sp_tcaca_codebuddyide_bonus_pack', CapacityRemain: 72, CapacitySize: 100, CapacityUsed: 28, Status: 0, DeductionEndTime: 1799597461000 },
    { CapacityUnit: 'credits', PackageName: 'Buddy AI个人运营补偿包', PackageCode: 'TCACA_code_007_y', SubProductCode: 'sp_tcaca_codebuddyide_bonus_pack', CapacityRemain: 300, CapacitySize: 500, CapacityUsed: 200, Status: 0, DeductionEndTime: 1798484707000 },
    { CapacityUnit: 'credits', PackageName: 'Buddy AI个人体验版', PackageCode: 'TCACA_code_008_z', SubProductCode: 'sp_tcaca_codebuddy_ide', CapacityRemain: 500, CapacitySize: 500, CapacityUsed: 0, Status: 0, DeductionEndTime: 2077884661000 },
  ] } } });
  assert.ok(r);
  assert.strictEqual(r.credits, 872);            // billing Σ 全口径（调度沿用）
  assert.strictEqual(r.trialCredits, 500);       // 体验版单列
  assert.strictEqual(r.clientCredits, 372);      // 客户端「积分余额」口径
  assert.strictEqual(r.segments.length, 3);
  assert.deepStrictEqual(r.segments.filter((s) => s.trial).map((s) => s.remaining), [500]);
  //PackageName 兜底匹配（SubProductCode 缺失时）
  const r2 = health.parseCredits({ Response: { Data: { Accounts: [
    { CapacityUnit: 'credits', PackageName: 'xx个人体验版', CapacityRemain: 10, CapacitySize: 10, Status: 0 },
    { CapacityUnit: 'credits', PackageName: '裂变包', CapacityRemain: 90, CapacitySize: 100, Status: 0 },
  ] } } });
  assert.strictEqual(r2.credits, 100);
  assert.strictEqual(r2.trialCredits, 10);
  assert.strictEqual(r2.clientCredits, 90);
  // 旧字段名兜底路径：无体验版概念，clientCredits 与 credits 同口径
  const legacy = health.parseCredits({ TotalCredits: 1234, creditSegments: [{ remaining: 234, total: 1000, expiresAt: 1799597461000, source: '包A' }] });
  assert.strictEqual(legacy.credits, 1234);
  assert.strictEqual(legacy.clientCredits, 1234);
  assert.strictEqual(legacy.trialCredits, 0);
  // 0 剩余的体验版包不影响口径
  const zero = health.parseCredits({ Response: { Data: { Accounts: [
    { CapacityUnit: 'credits', PackageName: '体验版', SubProductCode: 'sp_tcaca_codebuddy_ide', CapacityRemain: 0, CapacitySize: 500, Status: 3 },
  ] } } });
  assert.strictEqual(zero.credits, 0);
  assert.strictEqual(zero.clientCredits, 0);
  assert.strictEqual(zero.trialCredits, 0);
});

test('clientDebugState: 仅连续命中阈值且进程在跑才标记 needsDebugRelaunch，恢复即清零', () => {
  const dbg = require('../daemon/client-debug-state.js');
  const logs = [];
  const note = (m) => logs.push(m);
  dbg.reset();
  assert.strictEqual(dbg.CLIENT_DEBUG_MISS_THRESHOLD, 3);
  assert.strictEqual(dbg.update({ cdpConnected: false, cdpReachable: false, clientRunning: null }, note).needsDebugRelaunch, false);
  assert.strictEqual(dbg.snapshot().consecutiveMiss, 0, '探测结果未知时不计数');
  for (let i = 0; i < 2; i++) {
    assert.strictEqual(dbg.update({ cdpConnected: false, cdpReachable: false, clientRunning: true }, note).needsDebugRelaunch, false);
  }
  assert.strictEqual(dbg.update({ cdpConnected: false, cdpReachable: false, clientRunning: true }, note).needsDebugRelaunch, true);
  assert.ok(logs.some((m) => m.includes('一键恢复')));
  assert.strictEqual(dbg.update({ cdpConnected: true, cdpReachable: true, clientRunning: true }, note).needsDebugRelaunch, false);
  assert.strictEqual(dbg.snapshot().consecutiveMiss, 0);
  // CDP 端口可达但未匹配到 target：不误报为调试端口丢失
  for (let i = 0; i < 4; i++) dbg.update({ cdpConnected: false, cdpReachable: true, clientRunning: true }, note);
  assert.strictEqual(dbg.snapshot().needsDebugRelaunch, false);
  assert.strictEqual(dbg.snapshot().consecutiveMiss, 0);
  // 进程未运行：清零
  dbg.update({ cdpConnected: false, cdpReachable: false, clientRunning: true }, note);
  assert.strictEqual(dbg.update({ cdpConnected: false, cdpReachable: false, clientRunning: false }, note).consecutiveMiss, 0);
  dbg.reset();
});

test('运行期一键恢复已接线：/api/client/relaunch 免 token，状态与恢复横幅已暴露', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const root = path.join(__dirname, '..');
  const { readServer, readDaemon } = require('./sources.js');
  const server = readServer();
  const daemon = readDaemon();
  assert.ok(server.includes("['POST', '/api/client/relaunch', 'clientRelaunch']"));
  assert.ok(server.includes("p === '/api/client/relaunch'"));
  assert.ok(server.includes('id="wd-relaunch"'));
  assert.ok(daemon.includes('async clientRelaunch()'));
  assert.ok(daemon.includes('clientDebug.update('));
  assert.ok(daemon.includes('clientDebug: {'));
});

test('启动器版本替换：双击新版 .app 时强制替换旧守护，避免复用旧代码', () => {
  const wdctl = require('../bin/wdctl.js');
  assert.strictEqual(wdctl.shouldReplaceDaemon('0.4.0', '0.4.1'), true);
  assert.strictEqual(wdctl.shouldReplaceDaemon('0.4.1', '0.4.1'), false);
  assert.strictEqual(wdctl.shouldReplaceDaemon('', '0.4.1'), false);
  assert.strictEqual(wdctl.shouldReplaceDaemon('0.4.0', ''), false);
  assert.strictEqual(wdctl.localVersion({ root: path.join(__dirname, '..') }), require('../package.json').version);
});

test('macOS 进程探测：lsof 过滤 Electron 并放大缓冲，避免 ENOBUFS 误判客户端未运行', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const client = require('../daemon/client.js');
  const bin = '/Applications/WorkBuddy.app/Contents/MacOS/Electron';
  const out = [
    `Electron 66702 bws txt REG 1,17 205296 74353632 ${bin}`,
    'Electron 111 bws txt REG 1,17 1 2 /Applications/Other.app/Contents/MacOS/Electron',
    `Electron 66702 bws txt REG 1,17 205296 74353632 /Applications/WorkBuddy Tools.app/Contents/MacOS/launch`,
  ].join('\n');
  assert.deepStrictEqual(client.parseLsofPids(out, bin), [66702]);
  const src = fs.readFileSync(path.join(__dirname, '..', 'daemon', 'client.js'), 'utf8');
  assert.ok(src.includes("'-c', 'Electron'"));
  assert.ok(src.includes('maxBuffer: 32 * 1024 * 1024'));
});

test('boot-client: 进程探测受限时保守等待，不误杀带参冷启动客户端', async () => {
  let restarts = 0;
  const r = await bootClient.bootEnsureClient({
    ...BOOT_BASE,
    probe: async () => false,
    inspect: async () => ({ running: true, hasCdpArg: false, inspectFailed: true }),
    restart: async () => { restarts++; },
  });
  assert.strictEqual(r.action, 'waiting');
  assert.strictEqual(restarts, 0);
});

test('cdp 通道：stop/forceReconnect 递增代际且重连定时器去重', () => {
  const { CdpChannel } = require('../daemon/channels/cdp.js');
  const c = new CdpChannel({ port: 9222 });
  const e0 = c.epoch;
  c.scheduleReconnect(60000, e0);
  const firstTimer = c.reconnectTimer;
  c.scheduleReconnect(60000, e0);
  assert.notStrictEqual(c.reconnectTimer, firstTimer, '重复调度应清除旧定时器');
  c.stop();
  assert.ok(c.epoch > e0);
  assert.strictEqual(c.reconnectTimer, null);
});

test('令牌失效判定与官方 UA 版本对齐 health.js 收紧口径/动态客户端版本', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const root = path.join(__dirname, '..');
  const adapter = require('../daemon/adapter.js');
  assert.ok(/WorkBuddy\/\d+\.\d+\.\d+/.test(adapter.CLIENT_UA['User-Agent']));
  assert.ok(!adapter.CLIENT_UA['User-Agent'].includes('5.14.1'));
  const adapterSrc = fs.readFileSync(path.join(root, 'daemon', 'adapter.js'), 'utf8');
  const daemon = require('./sources.js').readDaemon();
  const health = fs.readFileSync(path.join(root, 'daemon', 'health.js'), 'utf8');
  const needle = '令牌(已)?(失效|过期|无效)';
  assert.ok(adapterSrc.includes(needle) && daemon.includes(needle) && health.includes(needle));
  const keyring = fs.readFileSync(path.join(root, 'daemon', 'keyring.js'), 'utf8');
  assert.ok(keyring.includes(needle), '刷新失效口径与巡检/适配器一致，避免误判粘连态');
  assert.ok(!/\/令牌\|token\.\*\(失效\|过期\|无效\)\|未登录\/i/.test(keyring), '不再使用过宽的裸令牌文案判定');
});

test('缓存时序：凭据字节未变不清健康缓存，巡检前不冒充健康', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const daemon = require('./sources.js').readDaemon();
  assert.ok(/if \(r && r\.uid && r\.changed\) \{ keyring\.invalidateMem/.test(daemon), '仅凭据真实变化才清缓存');
  assert.ok(/let healthStatus = h \? 'ok' : 'unknown';/.test(daemon), '巡检缓存未命中时显示待巡检而非健康');
});
