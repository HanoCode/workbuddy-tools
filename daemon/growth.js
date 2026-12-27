'use strict';
// growth.js —— 成长数据查询（D0 数据面）：连续活跃天数 + 成长任务进度。
// 端点（双写兜底，官方已断过一次路径，见 REFACTOR_ANALYSIS H4）：
//   连续 /v2/activity/growth/streak（回退 /activity/growth/streak）
//   任务 /v2/activity/growth/tasks（回退 /activity/growth/tasks）
// 只查询不领奖（领奖端点未在逆向文档中确证，随奖励模块版本开放）。
// 安全边界：只读查询；不返回令牌。
const { log } = require('./core.js');
const keyring = require('./keyring.js');

const STREAK_ENDPOINTS = ['/v2/activity/growth/streak', '/activity/growth/streak'];
const TASKS_ENDPOINTS = ['/v2/activity/growth/tasks', '/activity/growth/tasks'];
// 领奖端点（2026-12-27 从官方 growth SPA bundle 反查 + 活体验证；任务领奖为路径参数式）
const CLAIM_ENDPOINTS = ['/activity/growth/tasks/${code}/claim', '/v2/activity/growth/tasks/${code}/claim'];
const REDEEM_ENDPOINTS = ['/activity/growth/redeem', '/v2/activity/growth/redeem'];
const MAKEUP_ENDPOINTS = ['/activity/growth/makeup-cards/use', '/v2/activity/growth/makeup-cards/use'];
const TTL_MS = 5 * 60 * 1000;

const cache = new Map(); // uid → { streak, tasks, at }

function peek(uid) {
  const c = cache.get(uid);
  return c && Date.now() - c.at < TTL_MS ? c : null;
}

async function officialGet(token, host, endpoints) {
  let last = '';
  for (const endpoint of endpoints) {
    try {
      const r = await fetch(host + endpoint, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(12000),
      });
      if (r.status === 404 || r.status === 405) { last = `${r.status} ${endpoint}`; continue; }
      let j = null; try { j = await r.json(); } catch (_) {}
      const code = j && j.code;
      if (r.ok && code === 0) return j.data ?? {};
      if (r.status === 401 || code === 401) { const e = new Error('令牌失效'); e.code = 'auth_failed'; throw e; }
      last = `${r.status} ${code ?? ''}`;
    } catch (e) {
      if (e.code === 'auth_failed') throw e;
      last = e.message;
    }
  }
  const err = new Error(last || '查询失败'); err.code = 'query_failed'; throw err;
}

function num(v) { return typeof v === 'number' && Number.isFinite(v) ? v : null; }

function parseStreak(data) {
  if (!data || typeof data !== 'object') return null;
  const s = data.streak || {};
  const red = data.redemption_status || {};
  const cards = data.makeup_cards || {};
  const tiers = (Array.isArray(red.tiers) ? red.tiers : []).map((t) => ({
    tier: String(t.tier || ''),
    days: num(t.days) ?? null,
    credit: num(t.credit) ?? null,
    energy: num(t.energy) ?? null,
    status: String(red[`tier_${num(t.days)}d_status`] || red[`tier_${t.tier}_status`] || ''),
    count: num(red[`tier_${num(t.days)}d_count`]) ?? null,
  }));
  return {
    days: num(s.days) ?? null,
    monthTotal: num(s.month_total_days) ?? null,
    monthConsumed: num(s.month_consumed_days) ?? null,
    nextTier: String(s.next_tier || ''),
    nextTierRemaining: num(s.next_tier_remaining) ?? null,
    makeupCards: num(cards.balance) ?? null,
    tiers,
  };
}

function parseTasks(data) {
  const list = Array.isArray(data) ? data : (data && (data.tasks || data.list || data.records));
  if (!Array.isArray(list)) return null;
  const accept = (t) => String(t.accept_status || t.status || '');
  const items = list.map((t) => ({
    code: String(t.task_code || t.code || t.id || ''),
    name: String(t.title || t.name || ''),
    accept: accept(t),
    completed: accept(t) === 'completed' || accept(t) === 'claimed',
    // 可领奖：有奖励且官方按钮为可领取态（claimed_button_style green）或已完成未领
    claimable: t.has_reward === true && (t.claimed_button_style === 'green' || accept(t) === 'completed'),
    rewardCredit: num(t.reward_credit) ?? null,
    locked: t.locked === true,
  }));
  return {
    total: items.length,
    completed: items.filter((t) => t.completed).length,
    claimable: items.filter((t) => t.claimable).length,
    creditSum: items.reduce((n, t) => n + (t.rewardCredit || 0), 0),
    items: items.slice(0, 8),
  };
}

// 单账号成长数据（带缓存）。返回 {streak, tasks}；失效/查询失败时字段为 {error}。
async function fetchGrowth(uid, { refresh = false } = {}) {
  if (!refresh) {
    const c = peek(uid);
    if (c) return { streak: c.streak, tasks: c.tasks, cached: true };
  }
  const token = await keyring.validTokenForUid(uid);
  if (!token) return { streak: { error: '无可用令牌' }, tasks: { error: '无可用令牌' } };
  const host = keyring.jwtHost(token) || 'https://www.codebuddy.cn';
  const out = {};
  try {
    out.streak = parseStreak(await officialGet(token, host, STREAK_ENDPOINTS)) || { error: '响应缺连续字段' };
  } catch (e) { out.streak = { error: e.message }; }
  try {
    out.tasks = parseTasks(await officialGet(token, host, TASKS_ENDPOINTS)) || { error: '响应缺任务列表' };
  } catch (e) { out.tasks = { error: e.message }; }
  if (!out.streak.error || !out.tasks.error) cache.set(uid, { ...out, at: Date.now() });
  return { ...out, cached: false };
}

// 写操作辅助（领奖/兑换/补签）：双前缀兜底，返回首个 code===0 的结果
async function officialPost(token, host, endpoints, body) {
  let last = '';
  for (const endpoint of endpoints) {
    try {
      const r = await fetch(host + endpoint, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body || {}),
        signal: AbortSignal.timeout(15000),
      });
      let j = null; try { j = await r.json(); } catch (_) {}
      if (r.ok && j && j.code === 0) return { ok: true, data: j.data ?? null };
      if (r.status === 401) { const e = new Error('令牌失效'); e.code = 'auth_failed'; throw e; }
      last = (j && (j.msg || j.message)) ? String(j.msg || j.message) : `HTTP ${r.status}`;
      // 业务性拒绝（如「task not completed」）说明端点正确，无需再试下一前缀
      if (j && j.code !== undefined && j.code !== 0) return { ok: false, error: last };
    } catch (e) {
      if (e.code === 'auth_failed') throw e;
      last = e.message;
    }
  }
  return { ok: false, error: last || '请求失败' };
}

async function growthWrite(uid, endpointsBuilder, bodyBuilder) {
  const token = await keyring.validTokenForUid(uid);
  if (!token) return { uid, ok: false, error: '无可用令牌' };
  const host = keyring.jwtHost(token) || 'https://www.codebuddy.cn';
  try {
    const r = await officialPost(token, host, endpointsBuilder(), bodyBuilder());
    return { uid, ...r };
  } catch (e) {
    return { uid, ok: false, error: e.message };
  }
}

// 任务领奖：POST /activity/growth/tasks/{code}/claim
function claimTask(uid, taskCode) {
  const code = encodeURIComponent(String(taskCode || ''));
  return growthWrite(uid, () => CLAIM_ENDPOINTS.map((e) => e.replace('${code}', code)), () => ({}));
}

// 连续活跃档位兑换：POST /activity/growth/redeem {tier, client_token}（client_token 幂等键）
function redeemTier(uid, tier) {
  const clientToken = require('node:crypto').randomUUID();
  return growthWrite(uid, () => REDEEM_ENDPOINTS, () => ({ tier: String(tier), client_token: clientToken }));
}

// 补签卡使用：POST /activity/growth/makeup-cards/use {target_date}
function useMakeupCard(uid, targetDate) {
  return growthWrite(uid, () => MAKEUP_ENDPOINTS, () => ({ target_date: String(targetDate) }));
}

// ---- 奖励巡收（奖励巡收：自动接取 → 领取 → 档位兑换 → 旅行领取 → 抽奖） ----
// 全部走官方任务体系自身的动作（接取/领取自己账号的奖励），不做任何伪造活跃。
const SWEEP_ENDPOINTS = {
  tasksGet: ['/v2/activity/growth/tasks', '/activity/growth/tasks'],
  tasksAccept: ['/activity/growth/tasks/accept', '/v2/activity/growth/tasks/accept'],
  streakGet: ['/activity/growth/streak', '/v2/activity/growth/streak'],
  travelClaim: ['/activity/growth/buddy/travel/claim', '/v2/activity/growth/buddy/travel/claim'],
  redeem: ['/activity/growth/redeem', '/v2/activity/growth/redeem'],
  lotterySummary: ['/activity/growth/lottery/summary', '/v2/activity/growth/lottery/summary'],
  lotteryDraw: ['/activity/growth/lottery/draw', '/v2/activity/growth/lottery/draw'],
};

async function sweepAccount(uid) {
  const token = await keyring.validTokenForUid(uid);
  if (!token) return { uid, ok: false, error: '无可用令牌' };
  const host = keyring.jwtHost(token) || 'https://www.codebuddy.cn';
  const uuid = () => require('node:crypto').randomUUID();
  const out = { uid, accepted: 0, claimed: 0, redeemed: 0, travel: 0, drawn: 0, errors: [] };
  const addErr = (where, e) => { const msg = e && e.error ? e.error : (e && e.message) || String(e); out.errors.push(where + ': ' + String(msg).slice(0, 60)); };

  // 1) 任务：接取未接取的 → 领取可领的
  try {
    const tasks = await officialGet(token, host, SWEEP_ENDPOINTS.tasksGet);
    const list = (tasks && (tasks.tasks || tasks.list)) || (Array.isArray(tasks) ? tasks : []);
    const toAccept = list
      .filter((t) => !t.locked && String(t.accept_status || '') === 'not_accepted')
      .map((t) => String(t.task_code || t.code || t.id)).filter(Boolean).slice(0, 20);
    if (toAccept.length) {
      const r = await officialPost(token, host, SWEEP_ENDPOINTS.tasksAccept, { task_codes: toAccept });
      if (r.ok) out.accepted += toAccept.length; else addErr('接取', r);
    }
    // 重新拉取状态后领取可领项
    const tasks2 = await officialGet(token, host, SWEEP_ENDPOINTS.tasksGet);
    const list2 = (tasks2 && (tasks2.tasks || tasks2.list)) || (Array.isArray(tasks2) ? tasks2 : []);
    const claimable = list2.filter((t) => t.has_reward === true && (t.claimed_button_style === 'green' || String(t.accept_status || '') === 'completed'));
    for (const t of claimable.slice(0, 20)) {
      const code = encodeURIComponent(String(t.task_code || t.code || ''));
      if (!code) continue;
      const r = await officialPost(token, host, ['/activity/growth/tasks/' + code + '/claim', '/v2/activity/growth/tasks/' + code + '/claim'], {});
      if (r.ok) out.claimed++; else addErr('领取 ' + code.slice(0, 16), r);
      await new Promise((r2) => setTimeout(r2, 250));
    }
  } catch (e) { addErr('任务', e); }

  // 2) 档位兑换：状态非 locked/claimed 的档位
  try {
    const streak = await officialGet(token, host, SWEEP_ENDPOINTS.streakGet);
    const tiers = (streak && streak.redemption_status && streak.redemption_status.tiers) || [];
    for (const t of tiers) {
      if (!t.tier) continue;
      if (t.status === 'locked' || t.status === 'claimed') continue;
      const r = await officialPost(token, host, SWEEP_ENDPOINTS.redeem, { tier: String(t.tier), client_token: uuid() });
      if (r.ok) out.redeemed++; else addErr('兑换 ' + t.tier, r);
      await new Promise((r2) => setTimeout(r2, 250));
    }
  } catch (e) { addErr('档位', e); }

  // 3) Buddy 旅行领取（行程结束的奖励）
  try {
    const r = await officialPost(token, host, SWEEP_ENDPOINTS.travelClaim, {});
    if (r.ok) out.travel++; else if (!/没有|not|no .*travel|无/i.test(String(r.error))) addErr('旅行', r);
  } catch (e) { addErr('旅行', e); }

  // 4) 抽奖：chances > 0 时连抽（上限 5 次）
  try {
    const summary = await officialGet(token, host, SWEEP_ENDPOINTS.lotterySummary);
    const chances = summary && (summary.chances ?? summary.data?.chances ?? summary.remaining_chances);
    let n = Number(chances) || 0;
    if (!n && summary && summary.data && typeof summary.data === 'object') n = Number(summary.data.chances) || 0;
    for (let i = 0; i < Math.min(n, 5); i++) {
      const r = await officialPost(token, host, SWEEP_ENDPOINTS.lotteryDraw, { client_token: uuid() });
      if (r.ok) out.drawn++; else { addErr('抽奖', r); break; }
      await new Promise((r2) => setTimeout(r2, 400));
    }
  } catch (e) { addErr('抽奖', e); }

  out.ok = out.errors.length === 0 || (out.claimed + out.redeemed + out.accepted + out.travel + out.drawn) > 0;
  return out;
}

module.exports = { fetchGrowth, claimTask, redeemTier, useMakeupCard, sweepAccount };
