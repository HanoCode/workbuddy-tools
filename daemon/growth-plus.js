'use strict';
// growth-plus.js —— 成长覆盖补缺：活跃事件回读、活动页达标领奖、断签补签、夜猫子窗口。
// 全部走 adapter 官方端点（来源于社区实证的端点形态），写后回读确认；默认关闭高消耗项。
const adapter = require('./adapter.js');
const verify = require('./verify.js');
const growth = require('./growth.js');
const { log, withUidLock, readJson, atomicWrite } = require('./core.js');
const path = require('node:path');
const { DATA_DIR } = require('./core.js');

const STATE_FILE = path.join(DATA_DIR, 'growth-plus-state.json');
const BENIGN = /已领取|已兑换|已过期|未达到|条件不足|不在活动期|次数不足|无需补签|不可补签|连续登录天数不足|already claimed|already redeemed|already accepted|limit reached|not eligible|not in activity/i;

function readState() { return readJson(STATE_FILE, {}) || {}; }
function writeState(s) { atomicWrite(STATE_FILE, JSON.stringify(s, null, 2), 0o600); }
function beijingNow(now = Date.now()) { return new Date(now + 8 * 3600 * 1000); }
function inNightOwlWindow(now = Date.now()) {
  const b = beijingNow(now);
  const h = b.getUTCHours();
  return h >= 23 || h < 8;
}

function parseActivityTasks(data) {
  const d = data || {};
  const list = Array.isArray(d) ? d : (d.tasks || d.list || d.records || d.data || []);
  if (!Array.isArray(list)) return [];
  return list.map((t) => ({
    code: String(t.task_code || t.code || t.id || ''),
    activityCode: String(t.activity_code || t.activityCode || ''),
    title: String(t.title || t.name || ''),
    claimable: !t.claimed_at && (t.can_claim === true || t.claimable === true || t.has_reward === true || t.status === 'completed'),
    claimedAt: t.claimed_at || null,
  })).filter((t) => t.code);
}

// 活跃事件上报 + 热力图回读（score>0 才算真正计分）
async function reportActivity(uid) {
  const r = await adapter.officialJson({
    uid, endpoint: 'activityReport', method: 'POST',
    body: [{ event: 'chat_request_send', userId: uid, conversationId: `wd-${Date.now()}` }],
  });
  if (r.authFailed) return { uid, ok: false, status: 'AUTH_EXPIRED', error: r.error };
  if (r.code === 'not_found') return { uid, ok: false, status: 'UNVERIFIED', error: '活跃上报端点不可用' };
  const v = await verify.verifyHeatmapToday(uid);
  return { uid, ok: r.ok && v.verified, status: v.status, submitted: r.ok, verified: v.verified, evidence: v.evidence, error: r.ok ? undefined : r.error };
}

// 活动页达标任务扫描 + 领取 + claimed_at 回读
async function sweepActivityTasks(uid, { campaignCodes = [], limit = 20, taskFilter } = {}) {
  const out = { uid, scanned: 0, claimed: 0, verified: 0, errors: [] };
  const allow = typeof taskFilter === 'function' ? taskFilter : () => true;
  const r = await adapter.officialJson({ uid, endpoint: 'activityTasks' });
  if (r.authFailed) return { ...out, ok: false, status: 'AUTH_EXPIRED', error: r.error };
  if (!r.ok) return { ...out, ok: false, status: 'UNVERIFIED', error: r.error };
  const items = parseActivityTasks(r.data);
  out.scanned = items.length;
  const codes = Array.isArray(campaignCodes) ? campaignCodes.filter((c) => /^[A-Za-z0-9_-]{1,64}$/.test(String(c))).map(String) : [];
  const todo = items.filter((t) => t.claimable && (!codes.length || codes.includes(t.activityCode)) && allow(t.code, 'activity')).slice(0, limit);
  for (const t of todo) {
    const c = await adapter.officialJson({
      uid, endpoint: 'activityTaskClaim', method: 'POST', body: {},
      vars: { code: t.code, activity: t.activityCode || '' },
    });
    if (c.authFailed) { out.errors.push(`领取 ${t.code}: 令牌失效`); break; }
    if (!c.ok) {
      const msg = String(c.error || '');
      if (!BENIGN.test(msg)) out.errors.push(`领取 ${t.code}: ${msg.slice(0, 60)}`);
      continue;
    }
    out.claimed++;
    // 回读 claimed_at
    const v = await adapter.officialJson({ uid, endpoint: 'activityTasks' });
    const after = v.ok ? parseActivityTasks(v.data).find((x) => x.code === t.code) : null;
    if (after && after.claimedAt) out.verified++;
  }
  out.ok = out.errors.length === 0;
  return out;
}

// 断签补签：有补签卡且今日 streak=0 时补昨天（最多一天）
async function makeupIfNeeded(uid, { taskFilter } = {}) {
  if (typeof taskFilter === 'function' && !taskFilter('makeup', 'makeup')) return { uid, ok: true, skipped: true, reason: '已被任务策略排除' };
  const st = await adapter.officialJson({ uid, endpoint: 'streak' });
  if (!st.ok) return { uid, ok: false, status: st.authFailed ? 'AUTH_EXPIRED' : 'UNVERIFIED', error: st.error };
  const d = st.data || {};
  const cards = Number((d.makeup_cards || {}).balance ?? 0) || 0;
  const days = Number((d.streak || {}).days ?? 0) || 0;
  if (cards <= 0 || days > 0) return { uid, ok: true, skipped: true, reason: days > 0 ? '今日连续天数正常' : '无补签卡' };
  const y = new Date(Date.now() - 86400 * 1000);
  const p = (n) => String(n).padStart(2, '0');
  const target = `${y.getFullYear()}-${p(y.getMonth() + 1)}-${p(y.getDate())}`;
  const r = await growth.useMakeupCard(uid, target);
  if (!r.ok && BENIGN.test(String(r.error || ''))) return { uid, ok: true, skipped: true, reason: r.error };
  return { uid, ok: !!r.ok, target, status: r.ok ? 'CLAIMED' : 'PENDING', error: r.error };
}

// 夜猫子窗口任务：23:00–08:00（北京时间），仅未达标时走 ACP 云端会话激活并回读热力图
async function nightOwl(uid, { force = false, model } = {}) {
  if (!force && !inNightOwlWindow()) return { uid, ok: true, skipped: true, reason: '不在夜猫子窗口（北京时间 23:00–08:00）' };
  // 专用锁串行化「去重检查 → 激活 → 记账」全程；键名区别于 uid 锁，避免与 growth-keepalive.runOnce 的 uid 锁重入死锁
  return withUidLock('#nightowl-state', async () => {
    const st = readState();
    const today = verify.todayStr(beijingNow());
    const key = `${uid}:${today}`;
    if (!force && st.lastNightOwl && st.lastNightOwl[key]) return { uid, ok: true, skipped: true, reason: '今日已执行' };
    const tk = await adapter.officialJson({ uid, endpoint: 'tasks' });
    if (tk.ok) {
      const list = Array.isArray(tk.data) ? tk.data : (tk.data.tasks || tk.data.list || []);
      const night = list.find((t) => /night|owl|夜猫/i.test(String(t.task_code || t.code || t.title || '')));
      if (night && (night.accept_status === 'completed' || night.accept_status === 'claimed' || night.claimed_at)) {
        return { uid, ok: true, skipped: true, reason: '夜猫子任务已达标' };
      }
    }
    const ka = await require('./growth-keepalive.js').runOnce([uid], { force: true, model });
    const v = await verify.verifyHeatmapToday(uid);
    const detail = (ka.results || []).find((x) => x.uid === uid) || {};
    // 单键记账并重读最新状态：整体覆盖会清掉其他账号的当日记录，导致反复真实激活
    const st2 = readState();
    if (!st2.lastNightOwl || typeof st2.lastNightOwl !== 'object') st2.lastNightOwl = {};
    st2.lastNightOwl[key] = Date.now();
    writeState(st2);
    return { uid, ok: !!(detail.ok || v.verified), status: v.status, verified: v.verified, activated: !!detail.activated, error: detail.error };
  });
}

// 组合补缺巡收（供调度器可选启用；默认仅活动任务与补签，不含高消耗活跃/夜猫子）
async function sweepAll(uid, { activityTasks = true, makeup = true, activityReport = false, night = false, campaignCodes = [], taskFilter } = {}) {
  const out = await withUidLock(uid, async () => {
    const o = { uid, ok: true, steps: {} };
    if (activityTasks) o.steps.activityTasks = await sweepActivityTasks(uid, { campaignCodes, taskFilter });
    if (makeup) o.steps.makeup = await makeupIfNeeded(uid, { taskFilter });
    if (activityReport) o.steps.activityReport = await reportActivity(uid);
    return o;
  });
  // night 阶段在 uid 锁外执行：nightOwl 自带独立锁，且内部 runOnce 会取同一 uid 锁，锁内调用会同键死锁
  if (night) { try { out.steps.nightOwl = await nightOwl(uid); } catch (e) { out.steps.nightOwl = { uid, ok: false, error: e.message }; } }
  out.ok = Object.values(out.steps).every((s) => s && s.ok !== false && s.status !== 'AUTH_EXPIRED');
  log('growth-plus', `补缺巡收 uid=${String(uid).slice(0, 8)}… ok=${out.ok}`);
  return out;
}

module.exports = { STATE_FILE, beijingNow, inNightOwlWindow, parseActivityTasks, reportActivity, sweepActivityTasks, makeupIfNeeded, nightOwl, sweepAll };
