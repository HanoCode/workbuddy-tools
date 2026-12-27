'use strict';
// daemon.js —— WorkDaddy Lite 守护进程入口
// 职责：本地 API（127.0.0.1:47832，token 鉴权）+ CDP 面板通道 + 账号池数据面。
// 安全：仅回环监听；响应不含任何凭据；日志不写令牌。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DATA_DIR, AUTH_FILE, ensureDirs, log, readJson, nowStr } = require('./core.js');
const pool = require('./pool.js');
const { CdpChannel } = require('./channels/cdp.js');
const oauth = require('./oauth.js');
const checkin = require('./checkin.js');
const convert = require('./convert.js');
const sessionCleanup = require('./session-cleanup.js');
const authstate = require('./authstate.js');
const sessionKeep = require('./session-keep.js');
const health = require('./health.js');
const growth = require('./growth.js');
const scheduler = require('./scheduler.js');
const family = require('./family.js');
const models = require('./models.js');
const transfer = require('./transfer.js');
const { createServer } = require('./server.js');

// 切换互斥锁：防止并发 /api/switch 交叉写登录文件（原版 assertAccountSwitchIdle 语义）
let switchInFlight = null;
async function switchAccountFlow(id) {
  if (switchInFlight) return { ok: false, error: '切换进行中，请稍候', busy: true };
  switchInFlight = (async () => {
    try { return await switchImpl(id); }
    finally { switchInFlight = null; }
  })();
  return switchInFlight;
}

async function switchImpl(id) {
  const before = pool.readCurrent();

    const r = pool.switchAccount(id);
    if (!r.ok) return r;
    if (!r.switched) return { ok: true, changed: false, reason: r.reason, uid: r.uid, nickname: (pool.readCurrent() || {}).nickname };
    // 会话保留：源账号 → 目标账号（失败不阻断切换）；结果落 keep-history.json 供面板/控制台
    let keep = null;
    if (before && before.uid) {
      try { keep = sessionKeep.preserveSessions(before.uid, r.uid); }
      catch (e) { keep = { copied: 0, skipped: 0, failed: 0, reason: e.message }; log('switch', `会话保留异常: ${e.message}`); }
      try {
        sessionKeep.historyAppend({
          from: before.uid, fromNickname: before.nickname,
          to: r.uid, toNickname: r.nickname,
          copied: keep.copied || 0, skipped: keep.skipped || 0, failed: keep.failed || 0,
          reason: keep.reason || null, trigger: 'switch',
        });
      } catch (_) {}
    }
    // 使目标凭据生效（5.14+ 双存储）：
    //   目标有应用级备份 → accountSnapshot 导航 → 校验 webapp 身份；不匹配 → 重启客户端（启动读登录文件）→ 注入 → 再校验
    //   目标无应用级备份 → credentials-only：写扩展层 + 提示「在客户端登录一次该账号以采集应用级凭据」
    const expectUid = r.uid;
    if (!r.hasAppAuth) {
      // 无应用级凭据 → 自动转换（解密扩展层令牌 → 按应用级信封重加密）
      const conv = convert.convertAndApply(r.uid, r.nickname);
      if (conv.ok) { r.hasAppAuth = true; log('switch', '已自动转换应用级凭据'); }
      else {
        return { ok: true, changed: true, uid: r.uid, nickname: r.nickname, keep, effect: 'credentials-only',
          note: '该账号缺少应用级凭据且自动转换失败（' + conv.reason + '）：请在客户端登录一次该账号后重试' };
      }
    }
    let effect = 'navigate';
    const targetMeta = pool.readBackupAccountBrief(r.uid);
    // 双信号校验：observation 文件（轻量，客户端接受新存储后自动更新）→ CDP JWT 抓包（兜底）
    const identityOk = async () => {
      try { if (await authstate.waitForUid(expectUid, 15000)) return true; } catch (_) {}
      try { return await cdp.verifyWebappUid(expectUid); } catch (_) { return false; }
    };
    try {
      await cdp.navigateToAccount(targetMeta || { uid: r.uid, nickname: r.nickname });
      if (await identityOk()) effect = 'navigate';
      else throw new Error('identity-mismatch');
    } catch (_) {
      effect = 'restart';
      try {
        const { restartClient } = require('./client.js');
        await restartClient({ appBin: process.env.WD_APP_BIN, cdpPort: CDP_PORT, log: (m) => log('switch', m) });
        cdp.forceReconnect();
        await cdp.waitInjected(60000);
        effect = (await identityOk()) ? 'restart-verified' : 'restart';
      } catch (e) {
        return { ok: true, changed: true, uid: r.uid, nickname: r.nickname, keep, effect: 'restart-failed', note: '已写入凭据；请手动重启 WorkBuddy 使其生效（' + e.message + '）' };
      }
    }
    return { ok: true, changed: true, uid: r.uid, nickname: r.nickname, keep, effect, previous: before ? { uid: before.uid, nickname: before.nickname } : null };
 
}

const VERSION = '0.1.0';
const PORT = Number(process.env.WBSWITCH_PORT || 47832);
const CDP_PORT = Number(process.env.WBSWITCH_CDP_PORT || 9222);

ensureDirs();
log('boot', `WorkDaddy Lite v${VERSION} 启动 · data=${DATA_DIR}`);

// ---- API Token（32 字节 hex，存 .api-token 0600；面板注入时下发） ----
function loadToken() {
  const file = path.join(DATA_DIR, '.api-token');
  try {
    const t = fs.readFileSync(file, 'utf8').trim();
    if (/^[0-9a-f]{64}$/.test(t)) return t;
  } catch (_) {}
  const t = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(file, t + '\n', { mode: 0o600 });
  log('boot', '已生成新的 API Token');
  return t;
}
const TOKEN = loadToken();

// ---- 供 cdp.js 注入占位替换 ----
globalThis.WD_PORT = PORT;
globalThis.WD_TOKEN = TOKEN;

// ---- 备份调度（防抖）+ 启动即备份 ----
let backupTimer = null;
function scheduleBackup(why) {
  if (backupTimer) return;
  backupTimer = setTimeout(() => { backupTimer = null; pool.backupCurrent(why); }, 1500);
}
pool.backupCurrent('boot');
pool.startWatching(scheduleBackup);

// ---- CDP 面板通道 ----
const cdp = new CdpChannel({ port: CDP_PORT, onBackup: scheduleBackup });
cdp.start();

// ---- HTTP API ----
const handlers = {
  async status() {
    const current = pool.readCurrent();
    return {
      ok: true,
      version: VERSION,
      now: Date.now(),
      cdp: { connected: cdp.connected, injected: cdp.injected, port: CDP_PORT, target: cdp.targetUrl.slice(0, 80) },
      current: current ? { uid: current.uid, nickname: current.nickname } : null,
      accounts: pool.listAccounts().length,
    };
  },
  async accounts() {
    const current = pool.readCurrent();
    const accounts = pool.listAccounts().map((a) => {
      const st = checkin.stateFor(a.uid);
      let healthStatus = 'ok';
      if (a.missing) healthStatus = 'no_backup';
      else if (st && !st.ok && /401|expired|令牌|token/i.test(st.reason || '')) healthStatus = 'auth_failed';
      else {
        const h = health.peekHealth(a.uid);
        if (h && (h.status === 'auth_failed' || h.expired)) healthStatus = 'auth_failed';
        else if (h && h.ok === false && h.status === 'error') healthStatus = 'unknown';
      }
      const h = health.peekHealth(a.uid);
      const credits = h && typeof h.credits === 'number' ? h.credits : null;
      return {
        ...a,
        checkedIn: !!(st && st.ok),
        checkinReward: st && st.reward != null ? st.reward : null,
        health: healthStatus,
        credits,
        creditUnlimited: h ? h.creditUnlimited === true : false,
        segments: h && h.segments ? h.segments : null,
        earliestExpiry: h ? h.earliestExpiry : null,
      };
    });
    // 积分不足切换建议（原版 credit-rotation 语义，阈值 50）：当前账号积分偏低 → 推荐余额最高的健康账号
    let suggestion = null;
    const curAcc = current ? accounts.find((a) => a.isCurrent) : null;
    if (curAcc && typeof curAcc.credits === 'number' && curAcc.credits < 50) {
      const best = accounts
        .filter((a) => !a.isCurrent && a.enabled && !a.missing && a.health !== 'auth_failed' && typeof a.credits === 'number' && a.credits > curAcc.credits)
        .sort((a, b) => b.credits - a.credits)[0];
      if (best) suggestion = { fromUid: curAcc.uid, toUid: best.uid, toNickname: best.nickname, toCredits: best.credits };
    }
    return { current, accounts, suggestion };
  },
  async backup() { return pool.backupCurrent('api'); },
  switch(id) { return switchAccountFlow(id); },

  async checkin(id) {
    const ids = id ? [id] : pool.listAccounts().filter((a) => a.enabled && !a.missing).map((a) => a.uid);
    const results = await checkin.checkinAll(ids);
    const ok = results.filter((r) => r.ok).length;
    return { ok: true, total: results.length, success: ok, results };
  },
  async checkinStatus() {
    return { ok: true, today: nowStr(), state: readJson(path.join(DATA_DIR, 'checkin-state.json'), {}) };
  },
  // 控制台只读汇总（/api/summary 公开）：不含任何令牌/凭据/手机号
  async summary() {
    const current = pool.readCurrent();
    const accounts = pool.listAccounts().map((a) => {
      const st = checkin.stateFor(a.uid);
      const h = health.peekHealth(a.uid);
      return {
        nickname: a.nickname,
        isCurrent: a.isCurrent,
        sticky: a.sticky === true,
        enabled: a.enabled !== false,
        missing: a.missing === true,
        checkedIn: !!(st && st.ok),
        checkinFailed: !!(st && !st.ok),
        credits: h && typeof h.credits === 'number' ? h.credits : null,
        creditUnlimited: h ? h.creditUnlimited === true : false,
        status: a.missing ? '缺失' : !h ? '待查' : (h.ok === false ? (h.status === 'auth_failed' ? '令牌失效' : '待查') : '健康'),
      };
    });
    const sch = scheduler.status();
    return {
      ok: true,
      version: VERSION,
      now: Date.now(),
      current: current ? current.nickname : null,
      totalCredits: accounts.reduce((n, a) => n + (a.creditUnlimited ? 0 : (a.credits || 0)), 0),
      accounts,
      scheduler: { enabled: sch.enabled, lastRun: sch.lastRun, todayOk: sch.today.ok, todayTotal: sch.today.total, tickMinutes: sch.tickMinutes },
      keep: { lineage: sessionKeep.lineageCount(), history: sessionKeep.historyRead().slice(0, 5) },
    };
  },
  flags(id, patch) { return pool.setAccountFlags(id, patch); },
  deleteAccount(id) { return pool.deleteAccount(id); },
  accountNote(id, note) { return pool.setAccountFlags(id, { note }); },
  async inject() { return cdp.inject('api'); },

  // ---- 健康巡检 / 积分 / 成长（0.1.0 后续里程碑） ----
  async health(id) {
    if (id) return { ok: true, ...(await health.checkUid(String(id))) };
    const uids = pool.listAccounts().filter((a) => a.enabled && !a.missing).map((a) => a.uid);
    return { ok: true, results: await health.checkAll(uids) };
  },
  // ---- 成长领奖（任务领取 / 档位兑换 / 补签卡） ----
  async growthClaim(patch) {
    const id = patch && patch.id, code = patch && patch.code;
    if (!id || !code) return { ok: false, error: '缺少账号或任务 code' };
    return growth.claimTask(String(id), String(code));
  },
  async growthRedeem(patch) {
    const id = patch && patch.id, tier = patch && patch.tier;
    if (!id || !tier) return { ok: false, error: '缺少账号或档位' };
    return growth.redeemTier(String(id), String(tier));
  },
  async growthSweep(patch) {
    const id = patch && patch.id;
    if (!id) return { ok: false, error: '缺少账号' };
    return growth.sweepAccount(String(id));
  },
  async growthMakeup(patch) {
    const id = patch && patch.id, date = patch && patch.date;
    if (!id || !date) return { ok: false, error: '缺少账号或日期' };
    return growth.useMakeupCard(String(id), String(date));
  },
  async growthAll(refresh) {
    const list = pool.listAccounts();
    const accounts = list.filter((a) => a.enabled && !a.missing);
    const out = [];
    for (const a of accounts) {
      const st = checkin.stateFor(a.uid);
      const g = await growth.fetchGrowth(a.uid, { refresh: refresh === true });
      // 积分：优先健康缓存（扁平 number）；无缓存时补拉一次（5 分钟内共享缓存）
      let credits = null;
      const h = health.peekHealth(a.uid);
      if (h && typeof h.credits === 'number') {
        credits = { credits: h.credits, creditUnlimited: h.creditUnlimited === true, segments: h.segments || [] };
      } else {
        try {
          const f = await health.fetchCredits(a.uid);
          credits = { credits: f.creditUnlimited ? null : f.credits, creditUnlimited: f.creditUnlimited === true, segments: f.segments || [] };
        } catch (_) {}
      }
      out.push({
        uid: a.uid, nickname: a.nickname, sticky: a.sticky === true,
        checkin: { ok: !!(st && st.ok), skipped: !!(st && st.skipped), reward: st && st.reward != null ? st.reward : null, reason: st && !st.ok ? (st.reason || '') : '' },
        streak: g.streak || null,
        tasks: g.tasks || null,
        credits,
      });
      await new Promise((r) => setTimeout(r, 150));
    }
    return { ok: true, accounts: out };
  },

  // ---- 自动签到调度器 ----
  schedulerStatus() { return scheduler.status(); },
  schedulerToggle(enabled) { scheduler.saveConfig({ autoCheckin: enabled === true }); return scheduler.status(); },
  async schedulerRun() { return scheduler.runOnce('manual'); },

  // ---- 配置（设置 Tab 数据面；白名单键） ----
  configGet() { return { ok: true, config: scheduler.loadConfig() }; },
  configSet(patch) {
    const allowed = ['autoCheckin', 'tickMinutes', 'keepLimit', 'checkinAfter', 'autoSwitch', 'autoSwitchCooldownSec', 'autoRewardsSweep'];
    const p = {};
    for (const k of allowed) if (patch && k in patch) p[k] = patch[k];
    return { ok: true, config: scheduler.saveConfig(p) };
  },

  // ---- WorkBuddy 家族（多实例管理 + 跨实例代理） ----
  async familyList() {
    const registry = family.registry();
    const selfId = (registry.find((e) => e.isSelf) || {}).id || null;
    const instances = [];
    for (const e of registry) instances.push({ ...(await family.statusOf(e)), id: e.id, label: e.label, installed: e.installed, isSelf: e.isSelf, apiPort: e.apiPort, cdpPort: e.cdpPort });
    return { ok: true, selfId, instances };
  },
  async familyStart(patch) {
    const e = family.byId(patch && patch.id);
    if (!e) return { ok: false, error: '未知实例' };
    return family.startInstance(e);
  },
  async familyStop(patch) {
    const e = family.byId(patch && patch.id);
    if (!e) return { ok: false, error: '未知实例' };
    if (e.isSelf) return { ok: false, error: '不能停止当前面板所在实例（用 scripts/stop.sh）' };
    return family.stopInstance(e);
  },
  async familyOpenClient(patch) {
    const e = family.byId(patch && patch.id);
    if (!e) return { ok: false, error: '未知实例' };
    return family.openClient(e);
  },
  async familyProxy(id, rest, method, body) {
    const e = family.byId(id);
    if (!e) return { ok: false, error: '未知实例' };
    return family.proxy(e, rest, method, body);
  },

  // ---- 会话保留（面板展示面 + 手动同步） ----
  keepInfo() {
    const counts = sessionKeep.sessionCounts();
    const names = Object.fromEntries(pool.listAccounts().map((a) => [a.uid, a.nickname]));
    return {
      ok: true,
      current: (pool.readCurrent() || {}).uid || null,
      lineage: sessionKeep.lineageCount(),
      counts: counts.map((c) => ({ ...c, nickname: names[c.uid] || String(c.uid).slice(0, 8) })),
      history: sessionKeep.historyRead().slice(0, 10),
      keepLimit: scheduler.loadConfig().keepLimit || 50,
    };
  },
  async keepRun(fromUid) {
    const current = pool.readCurrent();
    if (!current) return { ok: false, error: '当前无登录账号' };
    if (!fromUid || String(fromUid) === current.uid) return { ok: false, error: '源账号无效（不能是当前账号）' };
    const limit = scheduler.loadConfig().keepLimit || 50;
    const srcName = (pool.listAccounts().find((a) => a.uid === fromUid) || {}).nickname || String(fromUid).slice(0, 8);
    const r = sessionKeep.preserveSessions(String(fromUid), current.uid, limit);
    try {
      sessionKeep.historyAppend({ from: String(fromUid), fromNickname: srcName, to: current.uid, toNickname: current.nickname, copied: r.copied || 0, skipped: r.skipped || 0, failed: r.failed || 0, reason: r.reason || null, trigger: 'manual' });
    } catch (_) {}
    return { ok: true, from: String(fromUid), fromNickname: srcName, to: current.uid, ...r };
  },

  // ---- 外部模型（供应商模式） ----
  modelsList() { return models.list(); },
  modelsAdd(patch) { return models.addProvider(patch || {}); },
  modelsRemove(pid) { return models.removeProvider(String(pid || '')); },
  async modelsTest(patch) { return models.testProvider(patch || {}); },
  async modelsFetch(patch) { return models.fetchModels(patch || {}); },
  modelsCcSwitchScan() { return models.ccSwitchScan(); },
  modelsCcSwitchImport(patch) { return models.importCcSwitch((patch || {}).items); },
  // 重启客户端（用于当前账号令牌失效 → 回到登录页重新登录）
  async clientRestart() {
    const { restartClient } = require('./client.js');
    await restartClient({ appBin: process.env.WD_APP_BIN, cdpPort: CDP_PORT, log: (m) => log('client', m) });
    // 等待面板恢复注入
    for (let i = 0; i < 40; i++) { await new Promise((r) => setTimeout(r, 500)); if (cdp.connected && cdp.injected) break; }
    return { ok: true, note: '客户端已重启；若该账号令牌失效将出现登录页，完成登录后会自动备份入池' };
  },

  // ---- 号池加密导出/导入 ----
  exportPool(patch) { return transfer.exportPool((patch || {}).passphrase); },
  importPool(patch) { return transfer.importPool((patch || {}).passphrase, (patch || {}).envelope); },

  oauthStart() { return oauth.start(); },
  oauthPoll(loginId) { return oauth.poll(loginId); },
  keepCleanup(opts) { return sessionCleanup.cleanupCopies(opts || {}); },
  // 打开外部 URL（仅官方域名白名单；面板邀请页等）
  openUrl(url) {
    const u = String(url || '');
    if (!/^https:\/\/([a-z0-9-]+\.)*(workbuddy|codebuddy)\.(cn|ai)\//i.test(u)) return { ok: false, error: '仅允许打开官方域名链接' };
    if (process.platform === 'darwin') require('node:child_process').exec(`open '${u.replace(/'/g, '')}'`);
    else if (process.platform === 'win32') require('node:child_process').exec(`start "" "${u.replace(/"/g, '')}"`);
    else require('node:child_process').exec(`xdg-open '${u.replace(/'/g, '')}'`);
    return { ok: true };
  },
  openConsole() {
    // 用系统默认浏览器打开状态页（不在客户端内开窗）
    if (process.platform === 'darwin') require('node:child_process').exec(`open 'http://127.0.0.1:${PORT}/console'`);
    else if (process.platform === 'win32') require('node:child_process').exec(`start "" http://127.0.0.1:${PORT}/console`);
    else require('node:child_process').exec(`xdg-open 'http://127.0.0.1:${PORT}/console'`);
  },
};

const server = createServer({ port: PORT, token: TOKEN, handlers });
server.listen({ host: '127.0.0.1', port: PORT }, () => {
  log('boot', `API 就绪：http://127.0.0.1:${PORT}/api/status（/console 状态页可用）`);
});
server.on('error', (e) => { log('boot', `端口监听失败: ${e.message}`); process.exit(1); });

// ---- 自动签到调度器（每日自动；面板不设手动签到入口） ----
scheduler.start();
// 健康联动自动切号（默认关）：把完整切换链注册给调度器
scheduler.setAutoSwitcher(async (toUid) => {
  const r = await handlers.switch(toUid);
  log('autoswitch', `切到 ${(r && r.nickname) || toUid} · effect=${(r && r.effect) || '?'} ok=${r && r.ok}`);
  return r;
});

// ---- 信号处理 ----
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => { log('boot', `收到 ${sig}，退出`); cdp.stop(); process.exit(0); });
}
process.on('uncaughtException', (e) => log('error', `未捕获异常: ${e.message}\n${(e.stack || '').split('\n')[1] || ''}`));
process.on('unhandledRejection', (e) => log('error', `未处理拒绝: ${(e && e.message) || e}`));
