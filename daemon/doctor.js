'use strict';
// doctor.js —— 一键自检 + 待办概览（脱敏、只读、默认离线不联网）。
// 所有输出只含状态与计数，绝不返回令牌、凭据、手机号或完整 uid。
const fs = require('node:fs');
const path = require('node:path');
const pp = require('./platform-paths.js');
const { DATA_DIR, readJson, atomicWrite } = require('./core.js');

function sanitize(s, max = 140) {
  return String(s == null ? '' : s)
    .replace(/[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, '<jwt>')
    .replace(/1[3-9]\d{9}/g, '<phone>')
    .replace(/\b[a-f0-9]{32,}\b/gi, '<hash>')
    .slice(0, max);
}
function item(id, label, level, detail, hint) { return { id, label, level, detail: sanitize(detail), hint: hint ? sanitize(hint, 200) : '' }; }
function shortUid(uid) { return String(uid || '').slice(0, 8); }

async function run({ network = false, cdp = null } = {}) {
  const items = [];
  const add = (...a) => items.push(item(...a));

  // 1) 数据目录与权限
  try {
    fs.accessSync(DATA_DIR, fs.constants.R_OK | fs.constants.W_OK);
    const st = fs.statSync(DATA_DIR);
    const mode = (st.mode & 0o777).toString(8);
    add('dataDir', '数据目录', mode === '700' ? 'ok' : 'warn', `${DATA_DIR} · 权限 ${mode}`, mode === '700' ? '' : '建议 chmod 700 保护账号备份');
  } catch (e) { add('dataDir', '数据目录', 'error', e.message, '检查目录是否存在及读写权限'); }

  // 2) 账号备份完整性（只看文件数与权限，不读内容）
  const pool = require('./pool.js');
  const accounts = pool.listAccounts();
  let badPerm = 0;
  try {
    for (const f of fs.readdirSync(pool.ACCOUNTS_DIR).filter((x) => x.endsWith('.info'))) {
      try { if ((fs.statSync(path.join(pool.ACCOUNTS_DIR, f)).mode & 0o777) !== 0o600) badPerm++; } catch (_) {}
    }
  } catch (_) {}
  add('accounts', '账号备份', accounts.length ? (badPerm ? 'warn' : 'ok') : 'warn',
    `共 ${accounts.length} 个账号 · 含应用级 ${accounts.filter((a) => a.hasAppAuth).length} · 权限异常 ${badPerm}`,
    badPerm ? '将 accounts/*.info 权限设为 0600' : (accounts.length ? '' : '先在官方客户端登录一次以自动备份'));

  // 3) 官方 SQLite / projects
  try {
    if (!fs.existsSync(pp.dbFile())) add('sqlite', '官方会话库', 'error', 'workbuddy.db 不存在', '检查官方客户端安装与登录');
    else {
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(pp.dbFile(), { readOnly: true });
      try {
        const cols = db.prepare('PRAGMA table_info(sessions)').all().map((c) => c.name);
        const need = ['id', 'user_id', 'title', 'updated_at', 'deleted_at'];
        const miss = need.filter((c) => !cols.includes(c));
        add('sqlite', '官方会话库', miss.length ? 'warn' : 'ok', `sessions ${cols.length} 列 · 缺列 ${miss.length}`, miss.length ? miss.join(',') : '');
      } finally { try { db.close(); } catch (_) {} }
    }
  } catch (e) { add('sqlite', '官方会话库', 'error', e.message, '官方客户端可能正在写入，稍后重试'); }
  add('projects', '会话文件目录', fs.existsSync(pp.projectsDir()) ? 'ok' : 'warn', pp.projectsDir(), '');

  // 4) models.json 合法性
  try {
    const mf = pp.modelsFile();
    if (fs.existsSync(mf)) {
      const j = JSON.parse(fs.readFileSync(mf, 'utf8'));
      add('models', '官方模型配置', 'ok', `models.json 合法 · ${Array.isArray(j.models) ? j.models.length : (j.models ? Object.keys(j.models).length : 0)} 条`, '');
    } else add('models', '官方模型配置', 'warn', 'models.json 尚不存在（首次添加供应商时创建）', '');
  } catch (e) { add('models', '官方模型配置', 'error', 'JSON 解析失败: ' + e.message, '备份后修复 models.json'); }

  // 5) 跨平台路径与客户端发现
  const candidateBins = pp.appBinCandidates('workbuddy-cn');
  const foundBins = candidateBins.filter((p) => fs.existsSync(p));
  let apps = [];
  try { apps = require('./appdiscover.js').discoverApps(); } catch (_) {}
  add('platform', '平台路径', foundBins.length || apps.length ? 'ok' : 'warn',
    `${process.platform} · 应用级 ${pp.appAuthDir()} · 候选命中 ${foundBins.length} · 发现 ${apps.length}`,
    foundBins.length || apps.length ? '' : '可在系统页手工锁定客户端路径');
  add('authFiles', '登录文件目录', fs.existsSync(pp.extensionAuth()) ? 'ok' : 'warn', pp.extensionAuth(), '');

  // 6) CDP / watchdog / 单实例锁
  if (cdp) add('cdp', 'CDP 面板通道', cdp.connected ? (cdp.injected ? 'ok' : 'warn') : 'warn',
    cdp.connected ? (cdp.injected ? '已注入' : '已连接未注入') : '未开放（数据面照常，可用 /console）',
    cdp.connected ? '' : '部分版本会剥离调试参数，保持注入模式需使用支持 CDP 的客户端版本');
  try {
    const pid = Number(fs.readFileSync(path.join(DATA_DIR, 'watchdog.pid'), 'utf8').trim());
    let alive = false;
    try { process.kill(pid, 0); alive = true; } catch (_) {}
    add('watchdog', '守护进程', alive ? 'ok' : 'warn', alive ? `watchdog pid=${pid}` : '未运行（daemon 异常退出不会自动拉起）', alive ? '' : '执行 sbin/watchdog.sh start');
  } catch (_) { add('watchdog', '守护进程', 'warn', '无 watchdog.pid', '执行 sbin/watchdog.sh start'); }
  try {
    const lockPid = Number(fs.readFileSync(path.join(DATA_DIR, 'daemon.lock'), 'utf8').trim());
    add('lock', '单实例锁', lockPid === process.pid ? 'ok' : 'warn', `锁 pid=${lockPid} · 当前 ${process.pid}`, '');
  } catch (_) { add('lock', '单实例锁', 'warn', '锁文件缺失', ''); }

  // 6b) 凭据体检（只读元数据，不输出令牌）：Offline 令牌、签发域与备份 domain 不一致、缺 refresh、失效粘连
  try {
    const keyring = require('./keyring.js');
    const tk = require('./token-keepalive.js');
    const list = accounts.filter((a) => !a.missing).map((a) => ({ uid: a.uid, nickname: a.nickname, d: keyring.tokenDiagnostics(a.uid) })).filter((x) => x.d);
    const offline = list.filter((x) => x.d.offline).length;
    const mismatch = list.filter((x) => x.d.hostMismatch).length;
    const noRefresh = list.filter((x) => !x.d.hasRefresh).length;
    const expired = list.filter((x) => x.d.expired).length;
    const stuck = list.filter((x) => tk.authFailedCached(x.uid)).length;
    const bad = offline + mismatch + noRefresh + stuck;
    add('credentials', '凭据体检', bad ? 'warn' : 'ok',
      `可读 ${list.length} · Offline 令牌 ${offline} · 域不一致 ${mismatch} · 无 refresh ${noRefresh} · 已过期 ${expired} · 失效粘连 ${stuck}`,
      bad ? '对异常账号重新登录并更新备份（Offline/域不一致需确认登录态来源）' : '');
  } catch (e) { add('credentials', '凭据体检', 'warn', e.message, ''); }

  // 7) 分组与回收站完整性
  try {
    const g = require('./groups.js').read();
    const orphan = accounts.filter((a) => a.group && !g.groups[a.group]).length;
    add('groups', '分组完整性', orphan ? 'warn' : 'ok', `分组 ${Object.keys(g.groups).length} · 失效归属 ${orphan}`, orphan ? '重新分配或清除失效分组' : '');
  } catch (e) { add('groups', '分组完整性', 'warn', e.message, ''); }
  try {
    const t = require('./trash.js').list();
    add('trash', '回收站', 'ok', `${t.items.length} 项 · ${(t.items.reduce((n, i) => n + i.bytes, 0) / 1048576).toFixed(1)} MB`, '');
  } catch (_) {}

  // 8) 联网检查（可选）
  if (network) {
    const checkin = require('./checkin.js');
    const health = require('./health.js');
    const uids = accounts.filter((a) => a.enabled && !a.missing).map((a) => a.uid);
    const hs = await health.checkAll(uids);
    const ok = hs.filter((x) => x.ok).length;
    const bad = hs.filter((x) => x.status === 'auth_failed');
    add('network', '令牌与积分连通性', bad.length ? 'warn' : (ok === uids.length ? 'ok' : 'warn'),
      `可用 ${ok}/${uids.length} · 令牌失效 ${bad.length} · 失效账号 ${bad.map((x) => shortUid(x.uid)).join(',')}`,
      bad.length ? '对失效账号执行重新登录' : '');
    const checkins = uids.map((u) => checkin.stateFor(u)).filter(Boolean);
    add('checkin', '今日签到回读', checkins.length ? 'ok' : 'warn',
      `已记录 ${checkins.length} · 回读确认 ${checkins.filter((c) => c.verified).length} · 待确认 ${checkins.filter((c) => c.status === 'PENDING').length}`, '');
  }

  const summary = { ok: items.filter((i) => i.level === 'ok').length, warn: items.filter((i) => i.level === 'warn').length, error: items.filter((i) => i.level === 'error').length, network };
  return { ok: true, at: Date.now(), platform: process.platform, version: require('../package.json').version, items, summary };
}

async function exportBundle(opts = {}) {
  const report = await run(opts);
  const dir = path.join(DATA_DIR, 'diagnostics');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `doctor-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  atomicWrite(file, JSON.stringify(report, null, 2), 0o600);
  return { ok: true, path: file, summary: report.summary };
}

// 待办概览：只列结论与可执行动作，不自动改动任何状态
function todo() {
  const items = [];
  const push = (id, severity, title, detail, action, uid) => items.push({ id, severity, title, detail: sanitize(detail, 160), action, uid: uid ? shortUid(uid) : '' });
  const pool = require('./pool.js');
  const checkin = require('./checkin.js');
  const health = require('./health.js');
  const ratelimit = require('./ratelimit.js');
  const scheduler = require('./scheduler.js');
  const ps = require('./pool-select.js');
  const accounts = pool.listAccounts();
  const cfg = scheduler.loadConfig();

  for (const a of accounts) {
    const h = health.peekHealth(a.uid);
    const st = checkin.stateFor(a.uid);
    if (a.missing) push(`missing:${a.uid}`, 'high', `${a.nickname} 备份缺失`, '仅剩元数据，无法切换', '重新登录并备份', a.uid);
    else if (h && (h.status === 'auth_failed' || h.expired)) push(`auth:${a.uid}`, 'high', `${a.nickname} 令牌失效`, '需重新登录', '重新登录', a.uid);
    if (st && !st.ok && st.status !== 'INACTIVE' && st.status !== 'PENDING') push(`checkin:${a.uid}`, 'medium', `${a.nickname} 今日签到失败`, st.reason || '', '重试签到', a.uid);
    if (st && st.status === 'PENDING') push(`pending:${a.uid}`, 'low', `${a.nickname} 签到待回读`, '已提交但服务端未确认，下轮自动重试', '稍后复查', a.uid);
    if (h && typeof h.credits === 'number' && h.credits < ps.settings().creditFloor) push(`low:${a.uid}`, 'low', `${a.nickname} 积分低于保底`, `剩余 ${h.credits} < ${ps.settings().creditFloor}`, '检查额度', a.uid);
  }
  // 积分到期：按到期日聚合（区分月包清零 / 活动赠送）
  try {
    const exp = require('./expiry.js').fromCache(accounts, { days: 7 });
    for (const b of exp.buckets) {
      const when = `${new Date(b.expiresAt).toLocaleDateString('zh-CN')}（${Math.max(0, Math.ceil((b.expiresAt - Date.now()) / 86400000))} 天内）`;
      const parts = [];
      if (b.monthly) parts.push(`月包清零 ${b.monthly}`);
      if (b.campaign) parts.push(`活动到期 ${b.campaign}`);
      push(`expiry:${b.date}`, 'medium', `积分到期 ${when}`,
        `合计 ${b.remaining} 分 · ${parts.join(' / ')} · 涉及 ${b.accounts.length} 个账号`, '优先使用或切换', b.accounts[0] && b.accounts[0].uid);
    }
  } catch (_) {}
  // 任务快照：未覆盖/待领任务（来自上一轮巡收落盘，零网络）
  try {
    const sst = readJson(path.join(DATA_DIR, 'scheduler-state.json'), {});
    const snap = sst.lastTaskSnapshot || {};
    for (const [uid, row] of Object.entries(snap)) {
      if (!row || !(row.claimable > 0)) continue;
      const a = accounts.find((x) => x.uid === uid);
      push(`tasks:${uid}`, 'low', `${a ? a.nickname : uid.slice(0, 8)} 有可领任务`,
        `待领 ${row.claimable} 项 · 已完成 ${row.completed || 0}/${row.total || 0}`, '查看成长页或执行巡收', uid);
    }
  } catch (_) {}
  // 官方端点哨兵：结构变化 / 端点失效
  try {
    const w = require('./upstream-watch.js').status();
    if (w.changed || w.failing) {
      const bad = (w.items || []).filter((i) => i.changed || i.failing).map((i) => `${i.name}${i.changed ? ' 结构变化' : ''}${i.failing ? ' 失败' : ''}`);
      push('upstream-watch', 'medium', '官方端点发生变化', bad.join('、').slice(0, 140), '查看端点哨兵状态，核对 adapter.js');
    }
  } catch (_) {}
  try {
    const rl = ratelimit.list({ activeOnly: true });
    for (const r of (rl.items || rl.records || []).slice(0, 8)) {
      push(`limit:${r.uid || 'global'}:${r.modelId || ''}`, 'medium', `限流中 ${r.modelName || r.modelId || ''}`,
        r.resetAt ? `预计 ${new Date(r.resetAt).toLocaleTimeString('zh-CN')} 恢复` : '等待解封', '查看限流台账', r.uid);
    }
  } catch (_) {}
  try {
    const st = readJson(path.join(DATA_DIR, 'switch-task.json'), null);
    if (st && st.status === 'running') push('switch', 'high', '切换任务未结束', `发起于 ${new Date(st.startedAt || Date.now()).toLocaleTimeString('zh-CN')}`, '查看切换进度', st.dstUid);
  } catch (_) {}
  try {
    const g = require('./groups.js').read();
    if (g.activeGroup && !g.groups[g.activeGroup]) push('group', 'low', '活跃分组已失效', '需重新选择分组', '检查分组');
  } catch (_) {}
  try {
    const upd = readJson(path.join(DATA_DIR, 'scheduler-state.json'), {});
    if (upd.lastUpdateCheck && upd.lastUpdateCheck.available) push('update', 'low', '有新版本可用', `v${upd.lastUpdateCheck.latest}`, '检查更新');
  } catch (_) {}
  const rank = { high: 0, medium: 1, low: 2 };
  items.sort((a, b) => rank[a.severity] - rank[b.severity]);
  return { ok: true, at: Date.now(), summary: { total: items.length, high: items.filter((i) => i.severity === 'high').length, medium: items.filter((i) => i.severity === 'medium').length, low: items.filter((i) => i.severity === 'low').length }, items };
}

module.exports = { sanitize, run, exportBundle, todo };
