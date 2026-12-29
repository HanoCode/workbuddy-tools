'use strict';
// growth.js —— 成长数据查询 / 领奖 / 奖励巡收（D0 数据面，全部走 adapter 官方 HTTP，零注入）。
// 覆盖：连续活跃、成长任务（接取/领奖）、档位兑换、补签卡、Buddy 解锁/盲盒、旅行（状态/派出/领奖）、抽奖。
// 安全边界：只读查询 + 官方任务体系自身动作（不伪造活跃）；不返回令牌。
const crypto = require('node:crypto');
const { log, withUidLock } = require('./core.js');
const adapter = require('./adapter.js');
const keyring = require('./keyring.js');

const TTL_MS = 5 * 60 * 1000;
const cache = new Map(); // uid → { streak, tasks, at }
function cacheSet(uid, val) { // 写入时顺手清掉其它账号的过期项，缓存不随账号数无限累积
  const now = Date.now();
  for (const [k, v] of cache) if (now - v.at >= TTL_MS) cache.delete(k);
  cache.set(uid, val);
}
function peek(uid) { const c = cache.get(uid); return c && Date.now() - c.at < TTL_MS ? c : null; }
function num(v) { return typeof v === 'number' && Number.isFinite(v) ? v : null; }
function uuid() { return crypto.randomUUID(); }

async function call(uid, name, { method = 'GET', body, vars, timeoutMs } = {}) {
  try { return await adapter.officialJson({ uid, endpoint: name, method, body, vars, timeoutMs }); }
  catch (e) { return { ok: false, error: e.message, code: 'error' }; }
}

async function getData(uid, name, vars) {
  const r = await call(uid, name, { vars });
  if (r.ok) return { ok: true, data: r.data ?? {} };
  return { ok: false, error: r.error || '查询失败', code: r.code, authFailed: !!r.authFailed };
}
async function postData(uid, name, body, vars) {
  const r = await call(uid, name, { method: 'POST', body: body ?? {}, vars });
  if (r.ok) return { ok: true, data: r.data ?? {} };
  return { ok: false, error: r.error || '请求失败', code: r.code, authFailed: !!r.authFailed };
}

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

// 单账号成长数据（带缓存）
async function fetchGrowth(uid, { refresh = false } = {}) {
  if (!refresh) { const c = peek(uid); if (c) return { streak: c.streak, tasks: c.tasks, cached: true }; }
  const token = await keyring.validTokenForUid(uid);
  if (!token) return { streak: { error: '无可用令牌' }, tasks: { error: '无可用令牌' } };
  const out = {};
  const st = await getData(uid, 'streak');
  out.streak = st.ok ? (parseStreak(st.data) || { error: '响应缺连续字段' }) : { error: st.error };
  const tk = await getData(uid, 'tasks');
  out.tasks = tk.ok ? (parseTasks(tk.data) || { error: '响应缺任务列表' }) : { error: tk.error };
  // 半边失败不缓存：否则接下来 5 分钟每次 peek 都把错误半边当最新数据返回
  if (!out.streak.error && !out.tasks.error) cacheSet(uid, { ...out, at: Date.now() });
  return { ...out, cached: false };
}

// ---- 写操作 ----
async function claimTask(uid, taskCode) {
  const code = String(taskCode || '');
  if (!/^[A-Za-z0-9_.-]{1,96}$/.test(code)) return { uid, ok: false, error: '任务码无效' };
  const r = await postData(uid, 'taskClaim', {}, { code });
  if (!r.ok) return { uid, ...r };
  const v = await require('./verify.js').verifyTaskClaim(uid, code);
  return { uid, ...r, verify: v, status: v.status, verified: v.verified };
}
async function redeemTier(uid, tier) {
  const r = await postData(uid, 'redeem', { tier: String(tier), client_token: uuid() });
  if (!r.ok) return { uid, ...r };
  const v = await require('./verify.js').verifyTierRedeem(uid, tier);
  return { uid, ...r, verify: v, status: v.status, verified: v.verified };
}
function useMakeupCard(uid, targetDate) {
  return postData(uid, 'makeup', { target_date: String(targetDate) }).then((r) => ({ uid, ...r }));
}
function claimFirstBuddy(uid) { return postData(uid, 'buddyFirst', {}).then((r) => ({ uid, ...r })); }
function openBlindBox(uid, count = 1) {
  const n = Math.max(1, Math.min(10, Number(count) || 1));
  return postData(uid, 'buddyOpen', { count: n }).then((r) => ({ uid, ...r }));
}
async function departTravel(uid) {
  const cfg = await getData(uid, 'travelConfig');
  if (!cfg.ok) return { uid, ok: false, error: cfg.error };
  const locations = Array.isArray(cfg.data.locations) ? cfg.data.locations : [];
  const loc = locations.find((l) => l && (typeof l.id === 'string' || typeof l.id === 'number'));
  if (!loc) return { uid, ok: false, error: '暂无可用旅行地点' };
  return postData(uid, 'travelDepart', { location_id: loc.id }).then((r) => ({ uid, ...r }));
}
function travelStatus(uid) { return getData(uid, 'travelStatus').then((r) => ({ uid, ...r })); }

// ---- 奖励巡收：任务接取/领奖 → 档位兑换 → 旅行派出/领奖 → 盲盒 → 抽奖 ----
async function sweepAccountInner(uid, { log: verbose, taskFilter } = {}) {
  const token = await keyring.validTokenForUid(uid);
  if (!token) return { uid, ok: false, error: '无可用令牌' };
  const allow = typeof taskFilter === 'function' ? taskFilter : () => true;
  const out = { uid, accepted: 0, claimed: 0, verifiedClaims: 0, redeemed: 0, verifiedRedeems: 0, travel: 0, travelDeparted: 0, blindBox: 0, drawn: 0, skippedByFilter: 0, errors: [] };
  // 官方业务性拒绝（连续登录不足、本月已兑换等）属正常状态，不计入错误；只记录令牌失效/网络等真实故障
  // 官方对部分接口返回英文文案（travel: not arrived yet / already traveling / no unclaimed travel、抽奖/旅行: daily limit reached 等），同属业务性拒绝
  const BENIGN = /连续登录天数不足|本月已兑换|已兑换|次数不足|已领取|已过期|未达到|条件不足|不在活动期|暂无(?![^]*令牌)|无可领取|没有可领|暂无奖励|not arrived yet|already traveling|no unclaimed travel|limit reached|already claimed|already accepted|already redeemed|not eligible/i;
  const addErr = (where, e) => {
    const msg = (e && (e.error || e.message)) || String(e);
    if (BENIGN.test(String(msg))) { out.skipped = (out.skipped || 0) + 1; return; }
    out.errors.push(where + ': ' + String(msg).slice(0, 70));
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // 1) 任务：接取未接取的 → 领取可领的
  try {
    const t1 = await getData(uid, 'tasks');
    if (t1.ok) {
      const list = (t1.data && (t1.data.tasks || t1.data.list)) || (Array.isArray(t1.data) ? t1.data : []);
      const toAccept = list
        .filter((t) => !t.locked && String(t.accept_status || '') === 'not_accepted')
        .map((t) => String(t.task_code || t.code || t.id || '')).filter((c) => /^[A-Za-z0-9_.-]{1,96}$/.test(c)).filter((c) => allow(c, 'task')).slice(0, 20);
      out.skippedByFilter += list.filter((t) => String(t.accept_status || '') === 'not_accepted').length - toAccept.length;
      if (toAccept.length) {
        const ra = await postData(uid, 'taskAccept', { task_codes: toAccept });
        if (ra.ok) out.accepted += toAccept.length; else addErr('接取', ra);
      }
      const t2 = await getData(uid, 'tasks');
      const list2 = t2.ok ? ((t2.data && (t2.data.tasks || t2.data.list)) || (Array.isArray(t2.data) ? t2.data : [])) : [];
      // 任务快照落盘：供 doctor/todo 离线提示未覆盖/待领任务
      if (t2.ok && Array.isArray(list2)) {
        const codeOf = (t) => String(t.task_code || t.code || t.id || '');
        out.taskSnapshot = {
          total: list2.length,
          completed: list2.filter((t) => String(t.accept_status || '') === 'completed' || String(t.accept_status || '') === 'claimed').length,
          claimable: list2.filter((t) => allow(codeOf(t), 'task') && t.has_reward === true && (t.claimed_button_style === 'green' || String(t.accept_status || '') === 'completed')).length,
          unclaimedCodes: list2.filter((t) => !t.locked && !t.claimed_at && String(t.accept_status || '') !== 'claimed' && allow(codeOf(t), 'task')).slice(0, 20).map(codeOf),
        };
      }
      const claimable = list2.filter((t) => allow(t.task_code || t.code || '', 'task') && t.has_reward === true && (t.claimed_button_style === 'green' || String(t.accept_status || '') === 'completed'));
      for (const t of claimable.slice(0, 20)) {
        const rc = await claimTask(uid, t.task_code || t.code || '');
        if (rc.ok) { out.claimed++; if (rc.verified) out.verifiedClaims++; } else addErr('领取', rc);
        await sleep(250);
      }
    } else addErr('任务', t1);
  } catch (e) { addErr('任务', e); }

  // 2) 档位兑换
  try {
    if (!allow('redeem', 'redeem')) { out.skippedByFilter++; }
    else {
      const st = await getData(uid, 'streak');
      const tiers = (st.ok && st.data && st.data.redemption_status && st.data.redemption_status.tiers) || [];
      for (const t of tiers) {
        if (!t.tier || t.status === 'locked' || t.status === 'claimed') continue;
        const rr = await redeemTier(uid, t.tier);
        if (rr.ok) { out.redeemed++; if (rr.verified) out.verifiedRedeems++; } else addErr('兑换 ' + t.tier, rr);
        await sleep(250);
      }
    }
  } catch (e) { addErr('档位', e); }

  // 3) Buddy 旅行：有可领奖励 → 领取；无进行中行程 → 派出
  try {
    if (!allow('travel', 'travel')) { out.skippedByFilter++; }
    else {
    const ts = await getData(uid, 'travelStatus');
    const d = ts.ok ? (ts.data || {}) : {};
    const traveling = d.traveling === true || d.in_travel === true || (d.travel && (d.travel.status === 'traveling' || d.travel.state === 'traveling')) || d.status === 'traveling';
    const rewardReady = d.can_claim === true || d.claimable === true || d.has_reward === true || (d.travel && d.travel.can_claim === true);
    if (rewardReady || !traveling) {
      const rc = await postData(uid, 'travelClaim', {});
      if (rc.ok) out.travel++; else addErr('旅行领奖', rc);
    }
    if (!traveling) {
      const dep = await departTravel(uid);
      if (dep.ok) out.travelDeparted++; else addErr('旅行派出', dep);
    }
    }
  } catch (e) { addErr('旅行', e); }

  // 4) 盲盒：尝试开启 1 个（无可用次数时官方拒绝，忽略）
  try {
    if (!allow('blindbox', 'blindbox')) out.skippedByFilter++;
    else {
      const rb = await openBlindBox(uid, 1);
      if (rb.ok) out.blindBox++;
    }
  } catch (_) {}

  // 5) 抽奖：chances > 0 时连抽（上限 5）
  try {
    if (!allow('lottery', 'lottery')) { out.skippedByFilter++; }
    else {
    let n = 0;
    const sm = await getData(uid, 'lotterySummary');
    if (sm.ok) { const d = sm.data || {}; n = Number(d.chances ?? d.remaining_chances ?? (d.data && d.data.chances)) || 0; }
    if (!n) {
      const ch = await getData(uid, 'lotteryChances');
      if (ch.ok) { const d = ch.data || {}; n = Number(d.chances ?? d.remaining_chances ?? d.count ?? 0) || 0; }
    }
    for (let i = 0; i < Math.min(n, 5); i++) {
      const rd = await postData(uid, 'lotteryDraw', { client_token: uuid() });
      if (rd.ok) out.drawn++; else { addErr('抽奖', rd); break; }
      await sleep(400);
    }
    }
  } catch (e) { addErr('抽奖', e); }

  out.ok = out.errors.length === 0 || (out.claimed + out.redeemed + out.accepted + out.travel + out.travelDeparted + out.blindBox + out.drawn) > 0;
  if (verbose) log('growth', `巡收 uid=${uid.slice(0, 8)}… c=${out.claimed} r=${out.redeemed} a=${out.accepted} t=${out.travel} b=${out.blindBox} d=${out.drawn}`);
  return out;
}

function sweepAccount(uid, opts) { return withUidLock(uid, () => sweepAccountInner(uid, opts || {})); }

module.exports = { fetchGrowth, claimTask, redeemTier, useMakeupCard, sweepAccount, claimFirstBuddy, openBlindBox, departTravel, travelStatus };
