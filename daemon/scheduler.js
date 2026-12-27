'use strict';
// scheduler.js —— 自动签到调度器（daemon 常驻，D0 数据面）：
// 启动后 20s 跑首轮，之后每 15 分钟一拍；只对「启用且今天未签成功」的账号调 checkin，
// sticky 账号优先（调度语义与 pool meta 一致）。状态落 scheduler-state.json 供面板/控制台展示。
// 开关存 config.json（autoCheckin，默认开）。
const path = require('node:path');
const { DATA_DIR, atomicWrite, readJson, log } = require('./core.js');
const pool = require('./pool.js');
const checkin = require('./checkin.js');
const health = require('./health.js');
const growth = require('./growth.js');

const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const STATE_FILE = path.join(DATA_DIR, 'scheduler-state.json');
const TICK_MS = 15 * 60 * 1000;
const BOOT_DELAY_MS = 20 * 1000;

function loadConfig() { return { autoCheckin: true, keepLimit: 50, checkinAfter: '00:00', tickMinutes: 15, autoSwitch: false, autoSwitchCooldownSec: 300, autoRewardsSweep: true, ...readJson(CONFIG_FILE, {}) }; }
function saveConfig(patch) {
  patch = patch || {};
  if (patch.tickMinutes != null) { const t = Math.round(Number(patch.tickMinutes)); if (t >= 3 && t <= 120) patch.tickMinutes = t; else delete patch.tickMinutes; }
  if (patch.keepLimit != null) { const k = Math.round(Number(patch.keepLimit)); if (k >= 1 && k <= 500) patch.keepLimit = k; else delete patch.keepLimit; }
  const next = { ...loadConfig(), ...patch };
  atomicWrite(CONFIG_FILE, JSON.stringify(next, null, 2), 0o600);
  if (patch.tickMinutes != null && timer) armTimer(next.tickMinutes); // 运行中改节奏 → 立即按新间隔重排
  return next;
}
function stateRead() { return readJson(STATE_FILE, {}) || {}; }
function stateSave(state) { atomicWrite(STATE_FILE, JSON.stringify(state, null, 2), 0o600); }

let timer = null;
let running = false;
let autoSwitchFn = null; // daemon 注册的完整切换链（会话保留 → 写凭据 → 生效）

function setAutoSwitcher(fn) { autoSwitchFn = fn; }

// 一轮巡签：返回结果数组；同时落盘状态（面板/控制台读）
async function runOnce(trigger = 'tick') {
  if (running) return { ok: true, skipped: '上一轮仍在执行', running: true };
  running = true;
  const startedAt = Date.now();
  try {
    const cfg = loadConfig();
    if (!cfg.autoCheckin && trigger === 'tick') return { ok: true, skipped: '自动签到已关闭', running: false };
    // checkinAfter 门控：签到时间未到（当日）则本轮跳过（HH:MM，本地时区）
    if (trigger === 'tick' && cfg.checkinAfter && /^\d{1,2}:\d{2}$/.test(String(cfg.checkinAfter))) {
      const now = new Date();
      const parts = String(cfg.checkinAfter).split(':').map(Number);
      const gate = new Date(now); gate.setHours(parts[0] || 0, parts[1] || 0, 0, 0);
      if (now < gate) return { ok: true, skipped: `未到签到时间 ${cfg.checkinAfter}`, running: false };
    }
    const accounts = pool.listAccounts().filter((a) => a.enabled && !a.missing);
    // sticky 优先，其余按最近使用排序（与 listAccounts 默认序一致）
    accounts.sort((a, b) => (b.sticky === true) - (a.sticky === true));
    const results = [];
    for (const a of accounts) {
      results.push(await checkin.checkinUid(a.uid));
      await new Promise((r) => setTimeout(r, 400));
    }
    const state = {
      lastRun: startedAt,
      trigger,
      total: results.length,
      success: results.filter((r) => r.ok && !r.skipped).length,
      skippedAlready: results.filter((r) => r.ok && r.skipped).length,
      failed: results.filter((r) => !r.ok).length,
      results,
    };
    stateSave(state);
    log('scheduler', `巡签一轮（${trigger}）：成功 ${state.success} · 已签 ${state.skippedAlready} · 失败 ${state.failed}/${state.total}`);
    // 同拍积分巡检：填充 5 分钟共享缓存（面板/控制台的积分展示依赖），失败不阻断
    await health.checkAll(accounts.map((a) => a.uid)).catch(() => {});
    // 奖励巡收（默认开）：自动接取/领取/兑换/旅行/抽奖，全走官方任务体系自身动作
    if (cfg.autoRewardsSweep) {
      const sweepOut = [];
      for (const a of accounts) {
        try { sweepOut.push(await growth.sweepAccount(a.uid)); } catch (e) { sweepOut.push({ uid: a.uid, ok: false, error: e.message }); }
        await new Promise((r) => setTimeout(r, 300));
      }
      const tot = sweepOut.reduce((n, r) => ({ accepted: n.accepted + (r.accepted || 0), claimed: n.claimed + (r.claimed || 0), redeemed: n.redeemed + (r.redeemed || 0), travel: n.travel + (r.travel || 0), drawn: n.drawn + (r.drawn || 0) }), { accepted: 0, claimed: 0, redeemed: 0, travel: 0, drawn: 0 });
      const st3 = stateRead(); st3.lastSweepAt = Date.now(); st3.lastSweep = tot; stateSave(st3);
      if (tot.claimed + tot.redeemed + tot.accepted + tot.travel + tot.drawn > 0) log('scheduler', `奖励巡收：接取 ${tot.accepted} · 领取 ${tot.claimed} · 兑换 ${tot.redeemed} · 旅行 ${tot.travel} · 抽奖 ${tot.drawn}`);
    }
    // 健康联动自动切号（默认关）：当前账号失格（令牌失效/积分耗尽）且非 sticky → 切到最优健康账号
    if (cfg.autoSwitch && autoSwitchFn) evaluateAutoSwitch(accounts).catch((e) => log('autoswitch', `评估异常: ${e.message}`));
    return { ok: true, ...state };
  } finally {
    running = false;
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
  const withVal = pool.listAccounts()
    .filter((a) => a.enabled && !a.missing && a.uid !== current.uid)
    .map((a) => {
      const x = health.peekHealth(a.uid);
      const dead = x && (x.status === 'auth_failed' || x.expired === true);
      const credits = x ? (x.creditUnlimited ? 1e9 : (typeof x.credits === 'number' ? x.credits : -1)) : -1;
      return { uid: a.uid, nickname: a.nickname, sticky: a.sticky === true, dead, credits };
    })
    .filter((a) => !a.dead && (a.credits > 0 || a.credits === 1e9));
  if (!withVal.length) { log('scheduler', '自动切号：无健康候选账号，保持当前'); return; }
  withVal.sort((a, b) => ((b.sticky === true) - (a.sticky === true)) || (b.credits - a.credits));
  const target = withVal[0];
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

// 今日概览（不发起网络请求）：checkin-state + 上轮结果
function status() {
  const cfg = loadConfig();
  const accounts = pool.listAccounts().filter((a) => a.enabled && !a.missing);
  const today = accounts.map((a) => {
    const st = checkin.stateFor(a.uid);
    return { uid: a.uid, nickname: a.nickname, sticky: a.sticky === true, ok: !!(st && st.ok), skipped: !!(st && st.skipped), reward: st && st.reward != null ? st.reward : null, reason: st && !st.ok ? (st.reason || '') : '' };
  });
  const last = stateRead();
  return {
    ok: true,
    enabled: cfg.autoCheckin,
    checkinAfter: cfg.checkinAfter,
    keepLimit: cfg.keepLimit,
    tickMinutes: Number(cfg.tickMinutes) || 15,
    running,
    lastRun: last.lastRun || null,
    lastTrigger: last.trigger || null,
    today: {
      total: today.length,
      ok: today.filter((t) => t.ok).length,
      failed: today.filter((t) => !t.ok).length,
      accounts: today,
    },
  };
}

function armTimer(minutes) {
  if (timer) clearInterval(timer);
  timer = setInterval(() => { runOnce('tick').catch((e) => log('scheduler', `巡签异常: ${e.message}`)); }, minutes * 60 * 1000);
  timer.unref?.();
}

function start() {
  const cfg = loadConfig();
  armTimer(Number(cfg.tickMinutes) || 15);
  setTimeout(() => { runOnce('boot').catch((e) => log('scheduler', `首轮巡签异常: ${e.message}`)); }, BOOT_DELAY_MS).unref?.();
  log('scheduler', `已启动：每 ${Number(cfg.tickMinutes) || 15} 分钟一拍，启动后 ${BOOT_DELAY_MS / 1000}s 首轮`);
}

function stop() { if (timer) { clearInterval(timer); timer = null; } }

module.exports = { start, stop, runOnce, status, loadConfig, saveConfig, setAutoSwitcher };
