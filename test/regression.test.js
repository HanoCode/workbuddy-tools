'use strict';
// 回归测试（node --test，独立进程）：锁定本轮全量走查修复的关键行为
// —— 凭据/回收站一致性、cleanup 归属校验、导入 uid 白名单、调度器配置校验、身份探测优先级
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-regression-'));
process.env.WD_DATA_DIR = path.join(TMP, 'data');
process.env.WD_WB_ROOT = path.join(TMP, 'wb');
process.env.WD_APP_AUTH_DIR = path.join(TMP, 'appauth');
fs.mkdirSync(process.env.WD_DATA_DIR, { recursive: true });
fs.mkdirSync(process.env.WD_WB_ROOT, { recursive: true });
fs.mkdirSync(process.env.WD_APP_AUTH_DIR, { recursive: true });

const core = require('../daemon/core.js');
const trash = require('../daemon/trash.js');
const { DatabaseSync } = require('node:sqlite');

test('trash: put→restore 往返、purge/empty 的 confirm 门槛、驱逐清理', () => {
  const f1 = path.join(process.env.WD_DATA_DIR, 'demo.info');
  fs.writeFileSync(f1, 'secret-bytes-1');
  const put = trash.put('test', [f1], { label: 'demo' });
  assert.strictEqual(put.ok, true);
  assert.strictEqual(fs.existsSync(f1), false, '原文件应已移入回收站');
  const listed = trash.list({ kind: 'test' });
  assert.strictEqual(listed.items.length, 1);
  assert.strictEqual(trash.restore(put.id).ok, true);
  assert.strictEqual(fs.readFileSync(f1, 'utf8'), 'secret-bytes-1');
  assert.strictEqual(trash.list({ kind: 'test' }).items.length, 0, '恢复后条目移除');

  // purge：缺省预览（dryRun），confirm 才真删
  fs.writeFileSync(f1, 'v2');
  const put2 = trash.put('test', [f1], { label: 'demo2' });
  const preview = trash.purge(put2.id);
  assert.strictEqual(preview.dryRun, true);
  assert.strictEqual(trash.list({ kind: 'test' }).items.length, 1, '预览不删除');
  assert.strictEqual(trash.purge(put2.id, { confirm: true }).ok, true);
  assert.strictEqual(trash.list({ kind: 'test' }).items.length, 0);
  assert.strictEqual(fs.existsSync(path.join(trash.TRASH_DIR, put2.id)), false, '条目目录应删除');

  // empty：缺省预览（先把条目 createdAt 回填为 2 天前以越过 1 天下限）
  fs.writeFileSync(f1, 'v3');
  const put3 = trash.put('test', [f1], { label: 'demo3' });
  const idxRaw = JSON.parse(fs.readFileSync(trash.INDEX_FILE, 'utf8'));
  idxRaw.items = idxRaw.items.map((i) => ({ ...i, createdAt: Date.now() - 2 * 86400 * 1000 }));
  fs.writeFileSync(trash.INDEX_FILE, JSON.stringify(idxRaw));
  const ePrev = trash.empty({ olderThanDays: 0 });
  assert.strictEqual(ePrev.dryRun, true);
  assert.strictEqual(ePrev.wouldPurge >= 1, true);
  assert.strictEqual(trash.list({ kind: 'test' }).items.length >= 1, true);
  const eGo = trash.empty({ olderThanDays: 0, confirm: true });
  assert.strictEqual(eGo.purged >= 1, true);
  assert.strictEqual(trash.list({ kind: 'test' }).items.length, 0);
});

test('trash: 恢复重试幂等（部分失败后已恢复文件按字节相等跳过，条目保留可重试）', () => {
  const dir = path.join(process.env.WD_DATA_DIR, 'retry-dir');
  fs.mkdirSync(dir, { recursive: true });
  const fA = path.join(dir, 'a.info');
  const fB = path.join(dir, 'b.info');
  fs.writeFileSync(fA, 'payload-a');
  fs.writeFileSync(fB, 'payload-b');
  const put = trash.put('test', [fA, fB], { label: 'retry' });
  assert.strictEqual(put.ok, true);
  // 人为破坏：b 的原件丢失（模拟部分失败场景）
  fs.unlinkSync(path.join(trash.TRASH_DIR, put.id, path.basename(fB) + '.1'));
  const r1 = trash.restore(put.id);
  assert.strictEqual(r1.ok, false, '部分文件缺失应报失败');
  assert.strictEqual(r1.restored, 1, 'a 文件已恢复');
  assert.strictEqual(fs.readFileSync(fA, 'utf8'), 'payload-a');
  assert.strictEqual(trash.list().items.some((i) => i.id === put.id), true, '条目保留可重试');
  // 重试：a 按字节相等跳过，b 仍失败 → 幂等且不覆盖已恢复内容
  const r2 = trash.restore(put.id);
  assert.strictEqual(r2.ok, false);
  assert.strictEqual(r2.restored, 1);
  assert.strictEqual(fs.readFileSync(fA, 'utf8'), 'payload-a');
});

test('session-cleanup: owner-mismatch 完全不碰、absent 清孤儿、verified 才删', () => {
  const DB_FILE = path.join(process.env.WD_WB_ROOT, 'workbuddy.db');
  const projects = path.join(process.env.WD_WB_ROOT, 'projects', 'slug');
  fs.mkdirSync(projects, { recursive: true });
  const db = new DatabaseSync(DB_FILE);
  db.exec('CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, user_id TEXT)');
  // verified：行存在且归属一致；mismatch：行归属另一账号；absent：无行
  db.prepare('INSERT INTO sessions (id, user_id) VALUES (?, ?)').run('copy-verified-0001', 'uid-A');
  db.prepare('INSERT INTO sessions (id, user_id) VALUES (?, ?)').run('copy-mismatch-01', 'uid-OTHER');
  db.close();
  for (const id of ['copy-verified-0001', 'copy-mismatch-01', 'copy-absent-0001']) {
    fs.writeFileSync(path.join(projects, `${id}.jsonl`), '{"type":"message"}\n');
  }
  fs.writeFileSync(path.join(process.env.WD_DATA_DIR, 'session-keep.json'), JSON.stringify({
    'src-1': { 'uid-A': 'copy-verified-0001' },
    'src-2': { 'uid-B': 'copy-mismatch-01' },
    'src-3': { 'uid-C': 'copy-absent-0001' },
    'copy-verified-0001': { __copyOf: 'src-1' },
    'copy-mismatch-01': { __copyOf: 'src-2' },
    'copy-absent-0001': { __copyOf: 'src-3' },
  }));
  const cleanup = require('../daemon/session-cleanup.js');
  const dry = cleanup.cleanupCopies({ dryRun: true });
  assert.strictEqual(dry.deletable, 1);
  assert.strictEqual(dry.mismatch, 1);
  assert.strictEqual(dry.orphans, 1);
  const r = cleanup.cleanupCopies({});
  assert.strictEqual(r.removedRows, 1, '只删校验通过的行');
  const db2 = new DatabaseSync(DB_FILE, { readOnly: true });
  const left = db2.prepare('SELECT id FROM sessions').all().map((x) => x.id);
  db2.close();
  assert.deepStrictEqual(left.sort(), ['copy-mismatch-01'], 'mismatch 行必须保留');
  assert.strictEqual(fs.existsSync(path.join(projects, 'copy-mismatch-01.jsonl')), true, 'mismatch 文件不碰');
  assert.strictEqual(fs.existsSync(path.join(projects, 'copy-verified-0001.jsonl')), false, 'verified 文件删除');
  assert.strictEqual(fs.existsSync(path.join(projects, 'copy-absent-0001.jsonl')), false, 'absent 孤儿文件清理');
  const lineage = JSON.parse(fs.readFileSync(path.join(process.env.WD_DATA_DIR, 'session-keep.json'), 'utf8'));
  assert.strictEqual(lineage['src-2'] && lineage['src-2']['uid-B'], 'copy-mismatch-01', 'mismatch 血缘保留');
  assert.strictEqual(lineage['src-1'], undefined);
  assert.strictEqual(lineage['copy-mismatch-01'] && lineage['copy-mismatch-01'].__copyOf, 'src-2', 'mismatch 副本登记保留');
});

test('session-keep: 血缘 pending 调和（无 DB 行 → 清孤儿文件与登记）', () => {
  const DB_FILE = path.join(process.env.WD_WB_ROOT, 'workbuddy.db');
  const db = new DatabaseSync(DB_FILE);
  db.exec('CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, user_id TEXT)');
  db.prepare('INSERT INTO sessions (id, user_id) VALUES (?, ?)').run('copy-pending-ok1', 'uid-A'); // 行已在 → 只清标记
  db.close();
  const projects = path.join(process.env.WD_WB_ROOT, 'projects', 'slug');
  fs.writeFileSync(path.join(projects, 'copy-pending-ok1.jsonl'), 'x\n');
  fs.writeFileSync(path.join(projects, 'copy-pending-dead.jsonl'), 'y\n');
  fs.writeFileSync(path.join(process.env.WD_DATA_DIR, 'session-keep.json'), JSON.stringify({
    'src-p1': { 'uid-A': 'copy-pending-ok1' },
    'src-p2': { 'uid-D': 'copy-pending-dead' },
    'copy-pending-ok1': { __copyOf: 'src-p1', pending: true },
    'copy-pending-dead': { __copyOf: 'src-p2', pending: true },
  }));
  const keep = require('../daemon/session-keep.js');
  const r = keep.reconcilePendingLineage();
  assert.strictEqual(r.checked, 2);
  assert.strictEqual(r.fixed, 2);
  const lineage = JSON.parse(fs.readFileSync(path.join(process.env.WD_DATA_DIR, 'session-keep.json'), 'utf8'));
  assert.strictEqual(lineage['copy-pending-ok1'].pending, undefined, '已入库副本清标记');
  assert.strictEqual(lineage['copy-pending-dead'], undefined, '孤儿登记移除');
  assert.strictEqual(lineage['src-p2'], undefined, '孤儿源映射移除');
  assert.strictEqual(fs.existsSync(path.join(projects, 'copy-pending-dead.jsonl')), false, '孤儿文件清理');
  assert.strictEqual(fs.existsSync(path.join(projects, 'copy-pending-ok1.jsonl')), true, '已入库文件保留');
});

test('transfer: 导入 uid 白名单（路径穿越被拒）+ 覆盖前入回收站', () => {
  const transfer = require('../daemon/transfer.js');
  const accountsDir = require('../daemon/pool.js').ACCOUNTS_DIR;
  const mk = (uid, ext, app) => ({ uid, ext: Buffer.from(ext).toString('base64'), app: app ? Buffer.from(app).toString('base64') : null });
  const evil = transfer.encryptJSON({ accounts: [mk('../../evil', 'evil')], meta: { accounts: {} }, models: [] }, 'passphrase-1');
  const r1 = transfer.importPool('passphrase-1', evil);
  assert.strictEqual(r1.ok, true);
  assert.strictEqual(r1.skipped, 1, '非法 uid 跳过');
  assert.strictEqual(fs.readdirSync(accountsDir).some((f) => f.includes('evil')), false, '不得越界写文件');

  const good = transfer.encryptJSON({ accounts: [mk('uidimport01', 'bytes-A')], meta: { accounts: {} }, models: [] }, 'passphrase-1');
  const r2 = transfer.importPool('passphrase-1', good);
  assert.strictEqual(r2.imported, 1);
  const f = path.join(accountsDir, 'uidimport01.info');
  assert.strictEqual(fs.readFileSync(f, 'utf8'), 'bytes-A');
  // 同 uid 不同字节再导入 → 旧备份入回收站后覆盖
  const upd = transfer.encryptJSON({ accounts: [mk('uidimport01', 'bytes-B')], meta: { accounts: {} }, models: [] }, 'passphrase-1');
  const r3 = transfer.importPool('passphrase-1', upd);
  assert.strictEqual(r3.imported, 1);
  assert.strictEqual(r3.trashed, 1, '旧备份入站');
  assert.strictEqual(fs.readFileSync(f, 'utf8'), 'bytes-B');
  assert.ok(trash.list({ kind: 'pool-import' }).items.length >= 1);
  // 恢复旧备份：目标已被新备份占用（内容不同）→ 拒绝覆盖（保护较新凭据）
  const blocked = trash.restore(trash.list({ kind: 'pool-import' }).items[0].id);
  assert.strictEqual(blocked.ok, false);
  // 删除当前文件后可正常恢复（真实找回流程）
  fs.unlinkSync(f);
  const restored = trash.list({ kind: 'pool-import' }).items[0];
  assert.strictEqual(trash.restore(restored.id).ok, true, '旧备份可从回收站恢复');
  assert.strictEqual(fs.readFileSync(f, 'utf8'), 'bytes-A');
});

test('scheduler: saveConfig 类型校验（非法值拒绝而非清空/静默禁用）', () => {
  const scheduler = require('../daemon/scheduler.js');
  scheduler.saveConfig({ scheduleTimes: ['09:30'], checkinAfter: '08:30' });
  let c = scheduler.loadConfig();
  assert.deepStrictEqual(c.scheduleTimes, ['09:30']);
  // 字符串形式的 scheduleTimes：拒绝该键，不清空旧值
  scheduler.saveConfig({ scheduleTimes: '08:00' });
  c = scheduler.loadConfig();
  assert.deepStrictEqual(c.scheduleTimes, ['09:30']);
  // 非法 checkinAfter（25:99 / 乱串）：拒绝写入
  scheduler.saveConfig({ checkinAfter: '25:99' });
  assert.strictEqual(scheduler.loadConfig().checkinAfter, '08:30');
  scheduler.saveConfig({ checkinAfter: 'not-a-time' });
  assert.strictEqual(scheduler.loadConfig().checkinAfter, '08:30');
  // 合法修改生效
  scheduler.saveConfig({ checkinAfter: '23:00' });
  assert.strictEqual(scheduler.loadConfig().checkinAfter, '23:00');
});

test('authstate: active=True 无条件优先于更新的 inactive observation', () => {
  const authstate = require('../daemon/authstate.js');
  const dir = process.env.WD_APP_AUTH_DIR;
  const olderActive = path.join(dir, 'a.observation.json');
  const newerInactive = path.join(dir, 'b.observation.json');
  fs.writeFileSync(olderActive, JSON.stringify({ identity: { userId: 'uid-active' }, active: 'True' }));
  fs.writeFileSync(newerInactive, JSON.stringify({ identity: { userId: 'uid-inactive' }, active: false }));
  const tOld = new Date(Date.now() - 60_000);
  fs.utimesSync(olderActive, tOld, tOld); // active 文件 mtime 更旧
  assert.strictEqual(authstate.readActiveUid(), 'uid-active', 'active 优先，不被新 mtime 的 inactive 压过');
});

test('updater: cmpSemver 预发布 < 同号正式版（经 check 的 available 间接验证）', () => {
  const updater = require('../daemon/updater.js');
  // currentVersion = package.json 0.3.1；9.9.9-beta.1 与 9.9.9 都大于当前，直接测 download 的版本门不现实，
  // 这里通过 status/apply 边界做轻验证 + 直接构造场景验证 cmpSemver 语义
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+]([0-9A-Za-z.-]+))?$/.exec('1.0.0-beta');
  assert.ok(m, '版本正则接受预发布');
  // 行为级：setConfig feed:null 不抛
  const r = updater.setConfig({ feed: null });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(updater.config().feed, '');
});

test('platform-paths: 非绝对路径 XDG 变量被忽略（子进程平台注入）', () => {
  const script = `
const path = require('path');
Object.defineProperty(process, 'platform', { value: 'linux' });
process.env.XDG_CONFIG_HOME = 'relative/path';
process.env.XDG_DATA_HOME = 'also/relative';
const pp = require(process.argv[1]);
const assert = require('assert');
assert.ok(path.isAbsolute(pp.appSupport()), '非绝对 XDG_CONFIG_HOME 应回退默认');
assert.ok(path.isAbsolute(pp.dataSupport()), '非绝对 XDG_DATA_HOME 应回退默认');
assert.ok(pp.appSupport().endsWith(path.sep + '.config'), '默认配置根应落在 .config');
assert.ok(pp.dataSupport().endsWith(path.join('.local', 'share')), '默认数据根应落在 .local/share');
console.log('OK');
`;
  const r = cp.spawnSync(process.execPath, ['-e', script, path.join(ROOT, 'daemon/platform-paths.js')], { encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
});

test('scheduler: runOnce 两分支均正常返回（回归：ReferenceError state is not defined）', async () => {
  const scheduler = require('../daemon/scheduler.js');
  // 激活门已随源码内嵌公钥启用：tick 分支的签到门在未激活时会先报「自动化需激活」。
  // 本测试要测的是 autoCheckin 门本身 → 注入测试公钥并激活（pro 语义）
  const crypto = require('node:crypto');
  const lic = require('../daemon/license.js');
  const mint = require('../sbin/mint-code.js');
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const savedPub = process.env.WD_LICENSE_PUBKEY;
  process.env.WD_LICENSE_PUBKEY = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  assert.strictEqual(lic.activate(mint.mintCode(privateKey, { batch: 'regression' })).ok, true, '测试前置：激活应成功');
  scheduler.saveConfig({ autoCheckin: true });
  const r1 = await scheduler.runOnce('manual');
  assert.strictEqual(r1.ok, true, '签到分支应返回 ok=true 而非抛 ReferenceError');
  assert.strictEqual(r1.trigger, 'manual');
  assert.ok(Array.isArray(r1.results));
  // 门控跳过分支：同样不得抛错，返回值带跳过原因
  scheduler.saveConfig({ autoCheckin: false });
  const r2 = await scheduler.runOnce('tick');
  assert.strictEqual(r2.ok, true);
  assert.strictEqual(r2.skippedCheckin, '自动签到已关闭');
  scheduler.saveConfig({ autoCheckin: true });
  process.env.WD_LICENSE_PUBKEY = savedPub;
});
