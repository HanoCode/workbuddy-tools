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

const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const STATE_FILE = path.join(DATA_DIR, 'scheduler-state.json');
const TICK_MS = 15 * 60 * 1000;
const BOOT_DELAY_MS = 20 * 1000;

function loadConfig() { return { autoCheckin: true, keepLimit: 50, checkinAfter: '00:00', tickMinutes: 15, ...readJson(CONFIG_FILE, {}) }; }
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
    health.checkAll(accounts.map((a) => a.uid)).catch(() => {});
    return { ok: true, ...state };
  } finally {
    running = false;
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

module.exports = { start, stop, runOnce, status, loadConfig, saveConfig };
