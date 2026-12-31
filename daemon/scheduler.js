'use strict';
// scheduler.js —— 自动签到调度器（daemon 常驻，D0 数据面）：
// 启动后 5s 跑首轮，之后每 15 分钟一拍；只对「启用且今天未签成功」的账号调 checkin，
// sticky 账号优先（调度语义与 pool meta 一致）。状态落 scheduler-state.json 供面板/控制台展示。
// 开关存 config.json（autoCheckin，默认开）。
const path = require('node:path');
const { DATA_DIR, atomicWrite, readJson, log } = require('./core.js');
const pool = require('./pool.js');
const checkin = require('./checkin.js');
const health = require('./health.js');
const tokenKeepalive = require('./token-keepalive.js');
const growth = require('./growth.js');
const sleep = require('./sleep.js');
const license = require('./license.js');

const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const STATE_FILE = path.join(DATA_DIR, 'scheduler-state.json');
const TICK_MS = 15 * 60 * 1000;
const BOOT_DELAY_MS = 5 * 1000;

function loadConfig() { return { autoCheckin: true, keepLimit: 50, checkinAfter: '00:00', tickMinutes: 15, autoSwitch: false, autoSwitchCooldownSec: 300, autoRewardsSweep: true, autoTokenRefresh: true, tokenRefreshHours: 12, autoKeepalive: false, repairDirs: false, autoGrowthPlus: true, autoNightOwl: false, campaignCodes: [], autoVendorKeepalive: false, roundBudgetSec: 480, allowTasks: [], skipTasks: [], ...readJson(CONFIG_FILE, {}) }; }
// 数组型配置统一校验：非字符串数组一律丢弃（保留旧值），避免手改 config.json / 错误 patch 静默清空
function normStrArray(v) { return Array.isArray(v) && v.every((x) => typeof x === 'string') ? v.map(String) : null; }
function saveConfig(patch) {
  patch = patch || {};
  if (patch.tickMinutes != null) { const t = Math.round(Number(patch.tickMinutes)); if (t >= 3 && t <= 120) patch.tickMinutes = t; else delete patch.tickMinutes; }
  if (patch.keepLimit != null) { const k = Math.round(Number(patch.keepLimit)); if (k >= 1 && k <= 500) patch.keepLimit = k; else delete patch.keepLimit; }
  if (patch.roundBudgetSec != null) { const b = Math.round(Number(patch.roundBudgetSec)); if (b >= 30 && b <= 3600) patch.roundBudgetSec = b; else delete patch.roundBudgetSec; }
  if (patch.checkinAfter != null) { const s = String(patch.checkinAfter); if (/^(\d{1,2}):(\d{2})$/.test(s) && Number(s.split(':')[0]) <= 23 && Number(s.split(':')[1]) <= 59) patch.checkinAfter = s; else delete patch.checkinAfter; }
  for (const k of ['scheduleTimes', 'scheduleJitterMin', 'campaignCodes', 'allowTasks', 'skipTasks']) {
    if (patch[k] != null) { const arr = normStrArray(patch[k]); if (arr) patch[k] = arr; else delete patch[k]; }
  }
  const next = { ...loadConfig(), ...patch };
  atomicWrite(CONFIG_FILE, JSON.stringify(next, null, 2), 0o600);
  // 运行中改节奏/时点/抖动 → 立即按新配置重排（否则旧触发点最长滞后 24h）
  const shapeChanged = ['tickMinutes', 'scheduleTimes', 'scheduleJitterMin'].some((k) => patch[k] != null);
  if (shapeChanged && timer) armTimer();
  return next;
}
function stateRead() { return readJson(STATE_FILE, {}) || {}; }
function stateSave(state) { atomicWrite(STATE_FILE, JSON.stringify(state, null, 2), 0o600); }

let timer = null;
let running = false;
let autoSwitchFn = null; // daemon 注册的完整切换链（会话保留 → 写凭据 → 生效）
let restartFn = null;    // daemon 注册的重启回调（自动更新应用后退出，由 watchdog 拉起新版）
let updateTimer = null;
let updateBusy = false;

function setAutoSwitcher(fn) { autoSwitchFn = fn; }
function setRestartFn(fn) { restartFn = fn; }

// 一轮巡签：返回结果数组；同时落盘状态（面板/控制台读）
// 授权策略（单点，纯函数便于单测）：
//   · manual/activation 触发：仅豁免「签到阶段」的 Pro 门与时间门（面板「立即执行」签到免费）；
//   · 巡收 / 成长补缺 / 夜猫子 / 令牌保活 / 活跃保活 / 自动切号等自动化阶段始终要求有效授权。
function stagePolicy(trigger, licensed) {
  const manual = trigger === 'manual' || trigger === 'activation';
  return { manual, checkin: manual || licensed === true, pro: licensed === true };
}

async function runOnce(trigger = 'tick') {
  if (running) return { ok: true, skipped: '上一轮仍在执行', running: true };
  running = true;
  const startedAt = Date.now();
  sleep.beginTask(); // until-done 模式：任务期间阻止休眠，结束自动恢复
  const pol = stagePolicy(trigger, license.isPro());
  const pro = pol.pro;
  try {
    const cfg = loadConfig();
    // 单轮时间预算：超预算的账号标 DEFERRED（不计失败，留下一轮），避免账号多时某一拍拖到下一拍
    const budgetMs = Math.max(30, Math.min(3600, Number(cfg.roundBudgetSec) || 480)) * 1000;
    const budgetLeft = () => Date.now() - startedAt < budgetMs;
    const deferred = [];
    const deferredKeys = new Set();
    const deferAccount = (a, stage) => {
      const k = `${a.uid}:${stage}`;
      if (deferredKeys.has(k)) return;
      deferredKeys.add(k);
      deferred.push({ uid: a.uid, nickname: a.nickname, stage, deferred: true, reason: '本轮预算耗尽，留待下一轮' });
    };
    // 签到门控（autoCheckin 开关 + checkinAfter 时间窗）：约束签到阶段本身，boot/tick 一视同仁；
    // manual（面板「立即执行」）视为用户显式动作，不受两者约束。
    const gate = (function checkinGate() {
      if (pol.manual) return { ok: true };
      if (!pro) return { ok: false, why: '自动化需激活（免费版可单账号手动：wd checkin <uid>）' };
      if (cfg.autoCheckin !== true) return { ok: false, why: '自动签到已关闭' };
      const after = String(cfg.checkinAfter || '');
      const m = /^(\d{1,2}):(\d{2})$/.exec(after);
      if (m && Number(m[1]) <= 23 && Number(m[2]) <= 59) {
        const now = new Date();
        const gateDate = new Date(now); gateDate.setHours(Number(m[1]), Number(m[2]), 0, 0);
        if (now < gateDate) return { ok: false, why: `未到签到时间 ${after}` };
      } else if (after && after !== '00:00') {
        log('scheduler', `checkinAfter 配置非法（${after}），忽略时间门控`);
      }
      return { ok: true };
    })();
    const accounts = require('./pool-select.js').taskAccounts(pool.listAccounts());
    // 令牌主动保活（默认开）：到期前静默刷新，减少"令牌失效 → 重新登录"（后台自动属 Pro；手动 /api/token/keepalive/run 恒免费）
    if (pro && cfg.autoTokenRefresh) {
      try { await require('./token-keepalive.js').runOnce({ thresholdHours: cfg.tokenRefreshHours }); } catch (e) { log('scheduler', `令牌保活异常: ${e.message}`); }
    }
    // 厂商令牌保活（默认关）：厂商登录供应商（gateway 型）的短时 API 令牌临期预刷新 + 失效标记
    if (pro && cfg.autoVendorKeepalive) {
      try {
        const vk = await require('./gateway.js').keepalive();
        if (vk && vk.checked) log('scheduler', `厂商令牌保活：${vk.checked} 个（失效 ${vk.lapsed || 0}）`);
      } catch (e) { log('scheduler', `厂商令牌保活异常: ${e.message}`); }
    }
    // 会话工作目录修复（默认关）：重建被删的 sessions.cwd 目录
    if (pro && cfg.repairDirs) {
      try { await require('./session-maint.js').repairMissingWorkspaceDirs({}); } catch (e) { log('scheduler', `工作目录修复异常: ${e.message}`); }
    }
    // sticky 优先，其余按最近使用排序（巡收/补缺同样按此序）
    accounts.sort((a, b) => (b.sticky === true) - (a.sticky === true));
    let round; // 本轮签到阶段状态（落盘并作为 runOnce 返回值；门控跳过时为跳过原因摘要）
    if (gate.ok) {
      const results = [];
      for (const a of accounts) {
        if (!budgetLeft()) { deferAccount(a, 'checkin'); results.push({ uid: a.uid, ok: true, deferred: true, reason: '本轮预算耗尽' }); continue; }
        results.push(await checkin.checkinUid(a.uid));
        await new Promise((r) => setTimeout(r, 400));
      }
      round = {
        lastRun: startedAt,
        trigger,
        total: results.length,
        success: results.filter((r) => r.ok && !r.skipped && !r.deferred).length,
        skippedAlready: results.filter((r) => r.ok && r.skipped).length,
        pending: results.filter((r) => r.pending).length,
        failed: results.filter((r) => !r.ok && !r.pending).length,
        deferred: deferred.length,
        results,
      };
      stateSave(round);
      log('scheduler', `巡签一轮（${trigger}）：成功 ${round.success} · 已签 ${round.skippedAlready} · 失败 ${round.failed}/${round.total}`);
    } else {
      // 门控跳过只影响签到阶段：落盘原因供面板展示，其余巡收照常
      const st = stateRead();
      st.lastRun = startedAt; st.trigger = trigger; st.skippedCheckin = gate.why;
      stateSave(st);
      round = { lastRun: startedAt, trigger, skippedCheckin: gate.why };
      log('scheduler', `签到跳过（${trigger}）：${gate.why}`);
    }
    // 同拍积分巡检：填充 5 分钟共享缓存（面板/控制台的积分展示依赖），失败不阻断
    await health.checkAll(accounts.map((a) => a.uid)).catch(() => {});
    // 积分收支总账（复用上面缓存，零额外请求；只记余额差，不归因）
    if (pro) {
      try { await require('./credit-ledger.js').record(accounts.map((a) => a.uid), { reason: trigger }); }
      catch (e) { log('ledger', `总账记录异常: ${e.message}`); }
    }
    // 限流恢复实证只读巡检（30min 低频；不依赖 CDP 注入，扫描本地会话日志，绝不写官方库）
    try { await require('./ratelimit-scan.js').tick(); } catch (e) { log('ratelimit-scan', `巡检异常: ${e.message}`); }
    // 官方只读端点指纹哨兵（低频 6h，结构变化/端点失效落状态，不推送）
    if (pro) {
      try {
        const watch = require('./upstream-watch.js');
        const ws = watch.status();
        if (ws.due) {
          const wr = await watch.probe();
          const stw = stateRead(); stw.lastWatchAt = wr.at || Date.now(); stw.lastWatchSummary = { checked: wr.checked, changed: wr.changed, failing: wr.failing, rateLimited: !!wr.rateLimited }; stateSave(stw);
        }
      } catch (e) { log('watch', `端点哨兵异常: ${e.message}`); }
    }
    // 奖励巡收（默认开）：自动接取/领取/兑换/旅行/抽奖，全走官方任务体系自身动作
    if (pro && cfg.autoRewardsSweep) {
      const sweepOut = [];
      let sweepSkipped = 0;
      const taskFilter = require('./task-filter.js');
      for (const a of accounts) {
        if (!budgetLeft()) { deferAccount(a, 'sweep'); sweepOut.push({ uid: a.uid, ok: true, deferred: true, reason: '本轮预算耗尽' }); continue; }
        // 令牌失效账号前置跳过（health 缓存 + token-keepalive 粘连态双来源）：跑了也是每任务一轮 401 空跑
        const h = health.peekHealth(a.uid);
        const authDead = (h && h.status === 'auth_failed') || tokenKeepalive.authFailedCached(a.uid);
        if (authDead) { sweepSkipped++; sweepOut.push({ uid: a.uid, ok: true, skipped: true, error: '已跳过：令牌失效（请在账号页重新登录）' }); continue; } // ok:true=有意跳过不计入异常
        try { sweepOut.push(await growth.sweepAccount(a.uid, { taskFilter: taskFilter.build({ account: a, cfg }) })); }
        catch (e) { sweepOut.push({ uid: a.uid, ok: false, error: e.message, errors: [e.message] }); }
        await new Promise((r) => setTimeout(r, 300));
      }
      const tot = sweepOut.reduce((n, r) => ({ accepted: n.accepted + (r.accepted || 0), claimed: n.claimed + (r.claimed || 0), redeemed: n.redeemed + (r.redeemed || 0), travel: n.travel + (r.travel || 0), drawn: n.drawn + (r.drawn || 0) }), { accepted: 0, claimed: 0, redeemed: 0, travel: 0, drawn: 0 });
      // 每账号明细（含每步错误）落状态，供面板/控制台展示；关键错误同时写日志，不再静默
      const detail = sweepOut.map((r) => ({
        uid: r.uid, ok: r.ok !== false, accepted: r.accepted || 0, claimed: r.claimed || 0,
        verifiedClaims: r.verifiedClaims || 0, redeemed: r.redeemed || 0, verifiedRedeems: r.verifiedRedeems || 0,
        travel: r.travel || 0, drawn: r.drawn || 0,
        errors: r.errors && r.errors.length ? r.errors : (r.error ? [r.error] : []),
      }));
      const bad = detail.filter((d) => !d.ok || d.errors.length);
      const st3 = stateRead(); st3.lastSweepAt = Date.now(); st3.lastSweep = tot; st3.lastSweepDetail = detail;
      // 任务快照落盘（供 doctor/todo 离线检测未覆盖/待领任务）
      st3.lastTaskSnapshot = st3.lastTaskSnapshot || {};
      for (const r of sweepOut) {
        if (r.taskSnapshot) st3.lastTaskSnapshot[r.uid] = { ...r.taskSnapshot, at: Date.now() };
        else if (r.skipped || r.deferred) delete st3.lastTaskSnapshot[r.uid];
      }
      stateSave(st3);
      if (tot.claimed + tot.redeemed + tot.accepted + tot.travel + tot.drawn > 0) log('scheduler', `奖励巡收：接取 ${tot.accepted} · 领取 ${tot.claimed} · 兑换 ${tot.redeemed} · 旅行 ${tot.travel} · 抽奖 ${tot.drawn}`);
      if (sweepSkipped) log('scheduler', `奖励巡收跳过 ${sweepSkipped} 个令牌失效账号（重新登录后自动恢复）`);
      if (bad.length) log('scheduler', `奖励巡收异常（${bad.length}/${detail.length} 账号）：` + bad.slice(0, 3).map((d) => `${String(d.uid).slice(0, 8)}… ${d.errors.join(' | ').slice(0, 120)}`).join('；'));
    }
    // 成长补缺（默认开，低消耗）：活动页达标领奖（claimed_at 回读）+ 断签补签
    if (pro && cfg.autoGrowthPlus !== false) {
      const gp = require('./growth-plus.js');
      const details = [];
      let gpSkipped = 0;
      for (const a of accounts) {
        if (!budgetLeft()) { deferAccount(a, 'growthPlus'); continue; }
        const h = health.peekHealth(a.uid);
        if ((h && h.status === 'auth_failed') || tokenKeepalive.authFailedCached(a.uid)) { gpSkipped++; continue; } // 令牌失效：补缺也跳过
        try { details.push(await gp.sweepAll(a.uid, { campaignCodes: cfg.campaignCodes || [], taskFilter: require('./task-filter.js').build({ account: a, cfg }) })); }
        catch (e) { details.push({ uid: a.uid, ok: false, error: e.message }); }
        await new Promise((r) => setTimeout(r, 250));
      }
      if (gpSkipped) log('scheduler', `成长补缺跳过 ${gpSkipped} 个令牌失效账号`);
      const stg = stateRead();
      stg.lastGrowthPlusAt = Date.now();
      stg.lastGrowthPlus = {
        accounts: details.length,
        activityClaimed: details.reduce((n, d) => n + ((d.steps && d.steps.activityTasks && d.steps.activityTasks.claimed) || 0), 0),
        activityVerified: details.reduce((n, d) => n + ((d.steps && d.steps.activityTasks && d.steps.activityTasks.verified) || 0), 0),
        makeup: details.filter((d) => d.steps && d.steps.makeup && d.steps.makeup.ok && !d.steps.makeup.skipped).length,
        errors: details.filter((d) => d.ok === false).map((d) => ({ uid: d.uid, error: d.error || '' })).slice(0, 5),
      };
      stateSave(stg);
    }
    // 夜猫子窗口（默认关，消耗真实对话）：北京时间 23:00–08:00，每号每日一次
    if (pro && cfg.autoNightOwl === true && budgetLeft() && require('./growth-plus.js').inNightOwlWindow()) {
      for (const a of accounts) {
        if (!budgetLeft()) { deferAccount(a, 'nightOwl'); break; }
        try { await require('./growth-plus.js').nightOwl(a.uid); } catch (_) {}
        await new Promise((r) => setTimeout(r, 400));
      }
    }
    // 活跃保活（默认关，消耗一次模型调用）：云端会话激活刷当日活跃
    if (pro && cfg.autoKeepalive && budgetLeft()) {
      try {
        const ka = await require('./growth-keepalive.js').runOnce(accounts.map((a) => a.uid), {});
        const st4 = stateRead(); st4.lastKeepalive = { at: Date.now(), active: (ka.results || []).filter((r) => r.activeAfter === true).length, total: (ka.results || []).length };
        stateSave(st4);
      } catch (e) { log('scheduler', `活跃保活异常: ${e.message}`); }
    }
    // 状态文件日清理（每日一次）：限流台账/活跃保活按日状态/令牌保活/脏索引与置顶队列
    try {
      const stc = stateRead();
      if (!stc.lastCleanupAt || Date.now() - stc.lastCleanupAt > 24 * 3600 * 1000) {
        const cleaned = {
          ratelimit: require('./ratelimit.js').pruneState(),
          keepalive: require('./growth-keepalive.js').pruneState(),
          tokenKeepalive: require('./token-keepalive.js').pruneState(),
          sessionMaint: require('./session-maint.js').pruneState(),
          poolSelect: require('./pool-select.js').pruneState(),
          usage: require('./usage.js').pruneOld(90),
          sessionSyncBak: require('./session-sync.js').pruneBackups(7),
          sessionLineageBak: require('./session-copy.js').pruneSyncBackups(30),
        };
        const st2 = stateRead(); st2.lastCleanupAt = Date.now(); st2.lastCleanup = cleaned; stateSave(st2);
        if (Object.values(cleaned).some((n) => n > 0)) log('scheduler', `状态清理：限流 ${cleaned.ratelimit} · 活跃 ${cleaned.keepalive} · 令牌 ${cleaned.tokenKeepalive} · 会话维护 ${cleaned.sessionMaint} · 用量 ${cleaned.usage} · 同步备份 ${cleaned.sessionSyncBak}`);
      }
    } catch (e) { log('scheduler', `状态清理异常: ${e.message}`); }
    if (deferred.length) {
      const st5 = stateRead(); st5.lastDeferred = { at: Date.now(), count: deferred.length, accounts: deferred.map((d) => ({ uid: d.uid, stage: d.stage })) }; stateSave(st5);
      log('scheduler', `本轮预算耗尽：${deferred.length} 个账号顺延至下一轮`);
    }
    // 健康联动自动切号（默认关）：当前账号失格（令牌失效/积分耗尽）且非 sticky → 切到最优健康账号
    if (pro && cfg.autoSwitch && autoSwitchFn) evaluateAutoSwitch(accounts).catch((e) => log('autoswitch', `评估异常: ${e.message}`));
    return { ok: true, ...round, deferredCount: deferred.length };
  } finally {
    running = false;
    sleep.endTask();
  }
}

// 健康联动自动切号评估：sticky 常驻语义 + 冷却防抖（默认 300s）+ 健康候选择优
async function evaluateAutoSwitch(accounts) {
  const current = pool.readCurrent();
  if (!current) return;
  const curMeta = accounts.find((a) => a.uid === current.uid) || (pool.listAccounts().find((a) => a.isCurrent) || {});
  if (curMeta.sticky) return; // sticky：用户指定的常驻账号，自动调度不替换
  const h = health.peekHealth(current.uid);
  const bad = h && (h.status === 'auth_failed' || h.expired === true || (typeof h.credits === 'number' && h.credits <= 0 && !h.creditUnlimited));
  if (!bad) return;
  const cfg = loadConfig();
  const cooldown = (Number(cfg.autoSwitchCooldownSec) || 300) * 1000;
  const st = stateRead();
  if (st.lastAutoSwitchAt && Date.now() - st.lastAutoSwitchAt < cooldown) {
    log('scheduler', `自动切号：冷却中（距上次 ${Math.round((Date.now() - st.lastAutoSwitchAt) / 1000)}s），跳过`);
    return;
  }
  const ps = require('./pool-select.js');
  const withVal = ps.rank(pool.listAccounts())
    .filter((x) => !x.excluded && x.uid !== current.uid)
    .filter((x) => {
      const h = health.peekHealth(x.uid);
      if (h && (h.status === 'auth_failed' || h.expired === true)) return false;
      return x.unlimited || (typeof x.credits === 'number' && x.credits >= ps.settings().creditFloor);
    });
  if (!withVal.length) { log('scheduler', '自动切号：无健康候选账号，保持当前'); return; }
  const target = { uid: withVal[0].uid, nickname: withVal[0].nickname, credits: withVal[0].unlimited ? 1e9 : withVal[0].credits, score: withVal[0].score };
  const st2 = stateRead();
  st2.lastAutoSwitchAt = Date.now();
  st2.lastAutoSwitchTo = target.uid;
  stateSave(st2);
  log('scheduler', `自动切号触发：${current.nickname} 失格（${h ? h.status : '?'}）→ 切到 ${target.nickname}（${target.credits === 1e9 ? '∞' : target.credits} 分）`);
  if (!autoSwitchFn) { log('scheduler', '自动切号：切换链未注册，跳过'); return; }
  try {
    const r = await autoSwitchFn(target.uid);
    log('scheduler', `自动切号完成：${target.nickname} · effect=${r && r.effect || '?'}${r && r.ok === false ? '（失败）' : ''}`);
  } catch (e) {
    log('scheduler', `自动切号失败: ${e.message}`);
  }
}

// ---- 自动更新巡检：有 feed 且到达间隔 → check；autoUpdate 开启且可用 → download+apply → 重启 ----
const UPDATE_INTERVAL_MS = 6 * 3600 * 1000;
function watchdogRunning() {
  try {
    const pid = Number(require('node:fs').readFileSync(path.join(DATA_DIR, 'watchdog.pid'), 'utf8').trim());
    if (!pid || pid === process.pid) return false;
    process.kill(pid, 0);
    return true;
  } catch (_) { return false; }
}
async function autoUpdateTick(trigger = 'tick') {
  if (updateBusy) return { ok: true, skipped: '更新检查进行中' };
  updateBusy = true;
  try {
    const updater = require('./updater.js');
    const uc = updater.config();
    if (!uc.feed) return { ok: true, skipped: '未配置更新源' };
    const chk = await updater.check({});
    const st = stateRead();
    st.lastUpdateCheckAt = Date.now();
    st.lastUpdateCheck = { ok: !!chk.ok, current: chk.current || null, latest: chk.latest || null, available: chk.available === true, error: chk.error || null };
    stateSave(st);
    if (!chk.ok) { log('updater', `更新检查失败：${chk.error || '未知错误'}`); return { ok: false, error: chk.error }; }
    if (!chk.available) return { ok: true, available: false, latest: chk.latest, current: chk.current, trigger };
    log('updater', `发现新版本 v${chk.latest}（当前 v${chk.current}）`);
    if (!uc.autoUpdate) return { ok: true, available: true, latest: chk.latest, note: 'autoUpdate 未开启，仅提示' };
    const dl = await updater.download({});
    if (!dl.ok) { log('updater', `自动下载失败：${dl.error}`); return { ok: false, error: dl.error }; }
    const ap = updater.apply();
    if (!ap.ok) { log('updater', `自动应用失败：${ap.error}`); return { ok: false, error: ap.error }; }
    const st2 = stateRead();
    st2.lastUpdateApplied = { at: Date.now(), version: ap.version };
    stateSave(st2);
    if (watchdogRunning() && restartFn) {
      log('updater', `已应用 v${ap.version}，请求重启（watchdog 将拉起新版本）`);
      setTimeout(() => { try { restartFn(); } catch (_) {} }, 500);
    } else {
      log('updater', `已应用 v${ap.version}，未检测到 watchdog，请手动重启 daemon 生效`);
    }
    return { ok: true, available: true, applied: true, version: ap.version, restarting: watchdogRunning() && !!restartFn };
  } catch (e) {
    log('scheduler', `自动更新异常: ${e.message}`);
    return { ok: false, error: e.message };
  } finally { updateBusy = false; }
}

// 今日概览（不发起网络请求）：checkin-state + 上轮结果
function status() {
  const cfg = loadConfig();
  const accounts = pool.listAccounts().filter((a) => a.enabled && !a.missing);
  const today = accounts.map((a) => {
    const st = checkin.stateFor(a.uid);
    return { uid: a.uid, nickname: a.nickname, sticky: a.sticky === true, ok: !!(st && st.ok), skipped: !!(st && st.skipped), reward: st && st.reward != null ? st.reward : null, verified: !!(st && st.verified), status: (st && st.status) || (st && st.ok ? 'LEGACY' : null), reason: st && !st.ok ? (st.reason || '') : '' };
  });
  const last = stateRead();
  return {
    ok: true,
    pro: license.isPro(),
    enabled: cfg.autoCheckin,
    autoRewardsSweep: cfg.autoRewardsSweep === true,
    lastSweepAt: last.lastSweepAt || null,
    lastSweep: last.lastSweep || null,
    lastSweepDetail: last.lastSweepDetail || [],
    checkinAfter: cfg.checkinAfter,
    keepLimit: cfg.keepLimit,
    tickMinutes: Number(cfg.tickMinutes) || 15,
    roundBudgetSec: Number(cfg.roundBudgetSec) || 480,
    allowTasks: cfg.allowTasks || [],
    skipTasks: cfg.skipTasks || [],
    lastDeferred: last.lastDeferred || null,
    running,
    lastRun: last.lastRun || null,
    lastTrigger: last.trigger || null,
    skippedCheckin: last.skippedCheckin || null,
    today: {
      total: today.length,
      ok: today.filter((t) => t.ok).length,
      failed: today.filter((t) => !t.ok).length,
      accounts: today,
    },
  };
}

// 动态下一拍：支持分钟级多时点（scheduleTimes）+ 随机抖动（scheduleJitterMin），否则回退 tickMinutes
function armTimer() {
  if (timer) clearTimeout(timer);
  const delay = require('./pool-select.js').nextTickDelayMs(loadConfig());
  timer = setTimeout(() => {
    timer = null;
    runOnce('tick').catch((e) => log('scheduler', `巡签异常: ${e.message}`)).finally(() => armTimer());
  }, delay);
  timer.unref?.();
}

function start() {
  const cfg = loadConfig();
  armTimer();
  setTimeout(() => { runOnce('boot').catch((e) => log('scheduler', `首轮巡签异常: ${e.message}`)); }, BOOT_DELAY_MS).unref?.();
  // 自动更新巡检：启动 90s 后首查，之后每 6 小时
  setTimeout(() => { autoUpdateTick('boot').catch(() => {}); }, 90 * 1000).unref?.();
  updateTimer = setInterval(() => { autoUpdateTick('tick').catch(() => {}); }, UPDATE_INTERVAL_MS);
  updateTimer.unref?.();
  log('scheduler', `已启动：${cfg.scheduleTimes && cfg.scheduleTimes.length ? '时点 ' + cfg.scheduleTimes.join(',') : '每 ' + (Number(cfg.tickMinutes) || 15) + ' 分钟一拍'}，启动后 ${BOOT_DELAY_MS / 1000}s 首轮；更新检查每 ${UPDATE_INTERVAL_MS / 3600000}h`);
}

function stop() {
  if (timer) { clearTimeout(timer); timer = null; }
  if (updateTimer) { clearInterval(updateTimer); updateTimer = null; }
}

module.exports = { start, stop, runOnce, status, loadConfig, saveConfig, setAutoSwitcher, setRestartFn, autoUpdateTick, stagePolicy };
