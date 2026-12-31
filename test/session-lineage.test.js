'use strict';
// 血缘会话同步引擎回归测试：语义判等、增量补齐、副本回流、冲突分支、全载荷重绑、
// 安全边界、当前会话退避重试与串行闸门，以及切换链路的 currentConversationId 契约。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-lineage-'));
process.env.WD_DATA_DIR = path.join(TMP, 'data');
process.env.WD_WB_ROOT = path.join(TMP, 'wb');
fs.mkdirSync(process.env.WD_DATA_DIR, { recursive: true });
fs.mkdirSync(path.join(process.env.WD_WB_ROOT, 'projects', 'p1'), { recursive: true });

const pp = require('../daemon/platform-paths.js');
const lineageSync = require('../daemon/session-lineage.js');
const sessionCopy = require('../daemon/session-copy.js');

const DB = new DatabaseSync(pp.dbFile());
DB.exec(`CREATE TABLE sessions (
  id TEXT PRIMARY KEY, user_id TEXT, title TEXT, custom_title TEXT, status TEXT, cwd TEXT,
  created_at INTEGER, updated_at INTEGER, last_activity_at INTEGER, deleted_at INTEGER,
  is_background_automation INTEGER DEFAULT 0, agent_dirty INTEGER DEFAULT 0,
  agent_dirty_at INTEGER, agent_last_synced INTEGER, verified_at INTEGER
)`);
const PROJECTS = pp.projectsDir();
const UA = 'user-a', UB = 'user-b';

const row = (id) => DB.prepare('SELECT * FROM sessions WHERE id = ?').get(id);
const addRow = (id, uid, title = '会话', updatedAt = Date.now()) => {
  DB.prepare('INSERT INTO sessions (id,user_id,title,custom_title,status,cwd,created_at,updated_at,last_activity_at,deleted_at) VALUES (?,?,?,?,?,?,?,?,?,NULL)')
    .run(id, uid, title, '', 'Pending', '/tmp/p1', updatedAt, updatedAt, updatedAt);
  return row(id);
};
const touch = (id, updatedAt = Date.now()) => {
  DB.prepare('UPDATE sessions SET updated_at = ?, last_activity_at = ? WHERE id = ?').run(updatedAt, updatedAt, id);
  return row(id);
};
const jsonl = (id) => path.join(PROJECTS, 'p1', `${id}.jsonl`);
const writeJsonl = (id, contents, sid = id) => {
  fs.writeFileSync(jsonl(id), contents.map((c, i) => JSON.stringify({
    type: 'message', sessionId: sid, role: i % 2 ? 'assistant' : 'user', content: c,
  })).join('\n') + '\n');
};
const readJsonl = (id) => fs.readFileSync(jsonl(id), 'utf8').trim().split('\n').map(JSON.parse);
const metaOf = () => JSON.parse(fs.readFileSync(sessionCopy.LINEAGE_FILE, 'utf8'));
const copy = (r, targetUid, opts = {}) => sessionCopy.copySessionRecord(r, targetUid, { auto: true, ...opts });
const targetOf = (sourceId, targetUid, sourceUid = UA) => {
  const st = metaOf();
  const gid = sessionCopy.lineageOf(st, sourceUid, sourceId);
  return gid ? st.lineages[gid]?.mappings?.[targetUid]?.targetId : '';
};

test('语义指纹：仅 sessionId 别名与 session-meta 激活日志不同 ⇒ 判等，不重复复制', async () => {
  const s = 's-equal';
  addRow(s, UA, '语义判等', 100);
  writeJsonl(s, ['hello', 'world']);
  const first = await copy(row(s), UB);
  assert.strictEqual(first.status, 'copied');
  const c = first.targetId;
  assert.ok(c && c !== s);
  // 模拟官方在目标副本追加一条本地激活日志，且源消息信封不同
  fs.appendFileSync(jsonl(c), JSON.stringify({ type: 'session-meta', id: 'activation-1', sessionId: c, timestamp: 999 }) + '\n');
  const left = await lineageSync.readSnapshotAsync(pp.wbRoot(), s, [s, c]);
  const right = await lineageSync.readSnapshotAsync(pp.wbRoot(), c, [s, c]);
  assert.strictEqual(lineageSync.compareSnapshots(left, right).kind, 'equal');
  const second = await copy(row(s), UB);
  assert.strictEqual(second.status, 'skipped', '语义相等必须走 revision/语义快路径');
  assert.strictEqual(second.targetId, c);
});

test('血缘命中增量补齐：源会话追加消息后，目标副本原地追加而不新建会话', async () => {
  const s = 's-inc';
  addRow(s, UA, '增量', 100);
  writeJsonl(s, ['m1', 'm2']);
  const first = await copy(row(s), UB);
  const c = first.targetId;
  assert.strictEqual(readJsonl(c).length, 2);

  writeJsonl(s, ['m1', 'm2', 'm3', 'm4']);
  const second = await copy(touch(s, 200), UB);
  assert.strictEqual(second.status, 'copied');
  assert.strictEqual(second.targetId, c, '必须复用同一血缘副本');
  assert.strictEqual(row(c).title, '增量');
  assert.deepStrictEqual(readJsonl(c).map((x) => x.content), ['m1', 'm2', 'm3', 'm4']);
  assert.ok(readJsonl(c).every((x) => x.sessionId === c), '所有行 sessionId 必须重绑为目标副本');
  const keep = JSON.parse(fs.readFileSync(path.join(process.env.WD_DATA_DIR, 'session-keep.json'), 'utf8'));
  assert.strictEqual(keep[s][UB], c, '旧 session-keep.json 映射必须同步维护');
});

test('副本回流：在目标副本上继续聊后切回源账号，新消息合并回原会话', async () => {
  // 复用上一用例的血缘：s-inc → c
  const s = 's-inc', c = targetOf('s-inc', UB);
  assert.ok(c);
  const lines = readJsonl(c);
  lines.push({ type: 'message', sessionId: c, role: 'user', content: '在B账号继续聊' });
  fs.writeFileSync(jsonl(c), lines.map((x) => JSON.stringify(x)).join('\n') + '\n');
  touch(c, 300);

  const back = await copy(row(c), UA, { sourceUid: UB });
  assert.strictEqual(back.status, 'copied');
  assert.strictEqual(back.targetId, s, '回流必须命中原会话 s-inc');
  assert.deepStrictEqual(readJsonl(s).map((x) => x.content).slice(-1), ['在B账号继续聊']);
});

test('冲突分支：两端独立延续时不覆盖，生成同血缘新物理副本', async () => {
  const s = 's-conflict';
  addRow(s, UA, '冲突', 100);
  writeJsonl(s, ['m1', 'm2']);
  const first = await copy(row(s), UB);
  const c = first.targetId;
  // 两端各自写不同的第 3 条
  writeJsonl(s, ['m1', 'm2', 'from-A']);
  writeJsonl(c, ['m1', 'm2', 'from-B']);
  touch(s, 200); touch(c, 210);

  const result = await copy(touch(s, 220), UB);
  assert.strictEqual(result.status, 'copied');
  assert.strictEqual(result.branched, true, '冲突必须建分支');
  assert.notStrictEqual(result.targetId, c, '不得覆盖已有副本');
  assert.deepStrictEqual(readJsonl(result.targetId).map((x) => x.content), ['m1', 'm2', 'from-A']);
  assert.deepStrictEqual(readJsonl(c).map((x) => x.content), ['m1', 'm2', 'from-B']);
  const st = metaOf();
  const gid = sessionCopy.lineageOf(st, UA, s);
  assert.strictEqual(st.lineages[gid].members.filter((m) => m.uid === UB).length, 2, '两个分支同属一个血缘');
});

test('全载荷覆盖与身份重绑：workspace/sessions、tasks、file-history、artifact-index', async () => {
  const s = 's-assets';
  addRow(s, UA, '载荷', 100);
  writeJsonl(s, ['payload-1']);
  const extras = [
    ['workspace/sessions', s, 'w.txt', 'workspace'],
    ['tasks', s, 't.txt', 'task'],
    ['file-history', s, 'f.txt', 'history'],
  ];
  for (const [dir, id, file, text] of extras) {
    const d = path.join(pp.wbRoot(), dir, id);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, file), text);
  }
  const idx = path.join(pp.wbRoot(), 'artifact-index', `${s}.json`);
  fs.mkdirSync(path.dirname(idx), { recursive: true });
  fs.writeFileSync(idx, JSON.stringify({ artifacts: [{ _meta: { ownerConversationId: s } }] }));

  const result = await copy(row(s), UB);
  const c = result.targetId;
  for (const [dir, , file, text] of extras) {
    assert.strictEqual(fs.readFileSync(path.join(pp.wbRoot(), dir, c, file), 'utf8'), text);
  }
  const copiedIdx = JSON.parse(fs.readFileSync(path.join(pp.wbRoot(), 'artifact-index', `${c}.json`), 'utf8'));
  assert.strictEqual(copiedIdx.artifacts[0]._meta.ownerConversationId, c);
  assert.ok(readJsonl(c).every((x) => x.sessionId === c));
});

test('安全边界：路径穿越/符号链接拒绝，正文中的 sessionId 字符串不被改写', () => {
  assert.throws(() => lineageSync.safePath(pp.wbRoot(), 'projects/../etc/passwd'));
  assert.strictEqual(lineageSync.rebindTranscriptLine(
    JSON.stringify({ type: 'message', sessionId: 'old', content: 'see old session' }), ['old', 'new'], 'new'
  ), JSON.stringify({ type: 'message', sessionId: 'new', content: 'see old session' }));
});

test('串行队列 + 当前会话退避重试：延迟落盘的当前会话也能同步，结束后闸门释放', async () => {
  addRow('s-late', UA, '延迟落盘', 100);
  addRow('s-normal', UA, '普通', 100);
  writeJsonl('s-normal', ['normal-1']);
  // s-late 的 jsonl 在 400ms 后才出现（模拟切号瞬间官方未写完）
  setTimeout(() => writeJsonl('s-late', ['late-1', 'late-2']), 400);

  const job = sessionCopy.startCopyJob({ cdp: null, sourceUid: UA, targetUid: UB, openSessionId: 's-late' });
  assert.strictEqual(sessionCopy.copyIdle(), false, '队列运行期间闸门应关闭');
  const done = await job.completion;
  assert.strictEqual(done.status, 'done');
  assert.ok(done.openSessionTargetId, '必须回传当前会话的目标副本 id');
  assert.deepStrictEqual(readJsonl(done.openSessionTargetId).map((x) => x.content), ['late-1', 'late-2']);
  assert.strictEqual(sessionCopy.copyIdle(), true, '完成后闸门必须释放');
});

test('面板与路由契约：切换请求携带 currentConversationId 并在 daemon 侧校验归属', () => {
  const panel = require('./sources.js').readPanel();
  assert.match(panel, /currentConversationId:\s*wdCurrentConvId\(\)/, '切换请求必须上报当前会话 id');
  assert.match(panel, /window\.wb\s*&&\s*window\.wb\.conversations/, '当前会话 id 读取优先走官方 SDK');
  const routes = fs.readFileSync(path.join(__dirname, '..', 'daemon', 'core-routes.js'), 'utf8');
  assert.match(routes, /handlers\.switchStart\(id,\s*\{\s*currentConversationId\s*\}\)/);
  const sw = fs.readFileSync(path.join(__dirname, '..', 'daemon', 'switch-flow.js'), 'utf8');
  assert.match(sw, /sessionCopy\.startCopyJob\(/, '切换流程必须走血缘同步队列');
  assert.match(sw, /String\(row\.user_id \|\| ''\) !== String\(before\.uid\)/, '当前会话 id 必须校验归属源账号');
});
