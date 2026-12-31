'use strict';
// verify.js —— 服务端回读确认（诚实报告：不以单个 HTTP 200 冒充任务完成）。
// 状态语义：CLAIMED（本轮确认到账）/ ALREADY（运行前已确认）/ PENDING（已提交未回读确认）
//           INACTIVE（活动未开启）/ AUTH_EXPIRED / FAILED / UNVERIFIED（回读端点不支持）。
const adapter = require('./adapter.js');

const STATUSES = new Set(['CLAIMED', 'ALREADY', 'PENDING', 'INACTIVE', 'AUTH_EXPIRED', 'FAILED', 'UNVERIFIED']);

function result(status, evidence = {}) {
  return {
    status: STATUSES.has(status) ? status : 'PENDING',
    verified: status === 'CLAIMED' || status === 'ALREADY',
    evidence,
  };
}

function todayStr(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function flatten(data) {
  if (!data || typeof data !== 'object') return {};
  const inner = data.Response && data.Response.Data ? data.Response.Data : data;
  return { ...data, ...(inner && typeof inner === 'object' ? inner : {}), ...(inner && inner.data && typeof inner.data === 'object' ? inner.data : {}) };
}

function parseCheckinStatus(data) {
  const d = flatten(data);
  const signedField = ['checked_in', 'is_checked_in', 'signed_today', 'is_signed', 'today_signed', 'checkined']
    .find((k) => d[k] !== undefined);
  // signedField 是键名，取值后判布尔/字符串；此前误把键名当值比较，导致 isSigned 恒 false
  const signed = signedField !== undefined ? d[signedField] : undefined;
  const statusField = String(d.checkin_status || d.status || '').toLowerCase();
  const statusSigned = /^(signed|checked|claimed|already|done)$/.test(statusField);
  const recognized = signedField !== undefined || statusSigned;
  const isSigned = signedField !== undefined ? (signed === true || signed === 1 || signed === 'true' || signed === '1')
    : statusSigned;
  const streak = d.streak_days ?? (d.streak && d.streak.days) ?? d.continuous_days ?? null;
  const credits = d.today_credit ?? d.credit ?? d.reward ?? d.total_credits ?? null;
  return { recognized, isSigned: !!isSigned, streakDays: streak != null ? Number(streak) : null, credits: credits != null ? Number(credits) || null : null };
}

// 签到提交后回读签到活动状态
async function verifyCheckinAfterClaim(uid) {
  try {
    const r = await adapter.officialJson({ uid, endpoint: 'checkinStatus' });
    if (r.authFailed) return result('AUTH_EXPIRED', { error: r.error });
    if (r.code === 'not_found' || (r.error && !r.ok && /HTTP 404|HTTP 405/.test(r.error))) {
      return result('UNVERIFIED', { reason: '回读端点不可用，沿用签到响应判定', error: r.error });
    }
    if (!r.ok) return result('PENDING', { error: r.error, code: r.code });
    const p = parseCheckinStatus(r.data);
    if (!p.recognized) return result('UNVERIFIED', { reason: '响应缺少签到状态字段', keys: Object.keys(flatten(r.data)).slice(0, 12) });
    return p.isSigned ? result('CLAIMED', { streakDays: p.streakDays, credits: p.credits, endpoint: r.endpoint })
      : result('PENDING', { reason: '服务端仍显示今日未签', streakDays: p.streakDays, endpoint: r.endpoint });
  } catch (e) { return result('PENDING', { error: e.message }); }
}

// 成长任务领奖后回读 claimed_at / accept_status
async function verifyTaskClaim(uid, code) {
  try {
    const r = await adapter.officialJson({ uid, endpoint: 'tasks' });
    if (r.authFailed) return result('AUTH_EXPIRED', { code });
    if (!r.ok) return result('PENDING', { code, error: r.error });
    const d = r.data || {};
    const list = Array.isArray(d) ? d : (d.tasks || d.list || d.records || []);
    const t = list.find((x) => String(x && (x.task_code || x.code || x.id)) === String(code));
    if (!t) return result('UNVERIFIED', { code, reason: '回读列表未包含该任务' });
    const claimed = !!t.claimed_at || String(t.accept_status || t.status || '') === 'claimed'
      || (t.has_reward === false && String(t.accept_status || t.status || '') === 'completed');
    return claimed ? result('CLAIMED', { code, claimedAt: t.claimed_at || null, acceptStatus: t.accept_status || t.status || '' })
      : result('PENDING', { code, acceptStatus: t.accept_status || t.status || '', reason: '服务端未回读到领取标记' });
  } catch (e) { return result('PENDING', { code, error: e.message }); }
}

// 档位兑换后回读 redemption_status
async function verifyTierRedeem(uid, tier) {
  try {
    const r = await adapter.officialJson({ uid, endpoint: 'streak' });
    if (r.authFailed) return result('AUTH_EXPIRED', { tier });
    if (!r.ok) return result('PENDING', { tier, error: r.error });
    const red = (r.data && r.data.redemption_status) || {};
    const tiers = Array.isArray(red.tiers) ? red.tiers : [];
    const t = tiers.find((x) => String(x && x.tier) === String(tier));
    const key = t && t.days != null ? `tier_${t.days}d_status` : `tier_${tier}_status`;
    const st = String(t && (t.status || '') || red[key] || '').toLowerCase();
    if (st === 'claimed' || st === 'redeemed') return result('CLAIMED', { tier, status: st });
    return result('PENDING', { tier, status: st || 'unknown', reason: '档位未回读到已兑换状态' });
  } catch (e) { return result('PENDING', { tier, error: e.message }); }
}

// 活跃热力图今日 score>0 确认
async function verifyHeatmapToday(uid, date = todayStr()) {
  try {
    const r = await adapter.officialJson({ uid, endpoint: 'heatmap' });
    if (r.authFailed) return result('AUTH_EXPIRED', { date });
    if (!r.ok) return result('PENDING', { date, error: r.error });
    const d = r.data || {};
    const list = Array.isArray(d) ? d : (d.days || d.items || d.records || d.heatmap || []);
    const hit = (Array.isArray(list) ? list : []).find((x) => x && String(x.date || x.day || '').slice(0, 10) === date);
    const score = hit ? Number(hit.score ?? hit.value ?? hit.count ?? 0) : 0;
    return score > 0 ? result('CLAIMED', { date, score }) : result('PENDING', { date, score: 0, reason: '今日活跃尚未计分' });
  } catch (e) { return result('PENDING', { date, error: e.message }); }
}

// 积分前后差值回读（主动 invalidate 缓存再查询）
async function verifyCreditsDelta(uid, before) {
  const health = require('./health.js');
  try {
    health.invalidate(uid);
    const f = await health.fetchCredits(uid);
    const after = f.creditUnlimited ? null : f.credits;
    const delta = (typeof before === 'number' && typeof after === 'number') ? Math.round((after - before) * 100) / 100 : null;
    return { ok: true, before, after, delta, verified: delta !== null && delta > 0 };
  } catch (e) { return { ok: false, error: e.message, delta: null, verified: false }; }
}

module.exports = { STATUSES, result, todayStr, parseCheckinStatus, verifyCheckinAfterClaim, verifyTaskClaim, verifyTierRedeem, verifyHeatmapToday, verifyCreditsDelta };
