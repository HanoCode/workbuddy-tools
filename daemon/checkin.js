'use strict';
// checkin.js —— 每日签到（daemon 直调官方 API，D0 数据面）
// 端点：POST {host}/v2/billing/meter/daily-checkin（回退 /billing/meter/daily-checkin），
// host 由账号令牌 JWT iss 决定。成功判定与原版一致：code 0 且 HTTP ok，或 code 10001 且消息含「已签到」。
// 幂等：per-uid 每日一次（本地状态文件），跳过今日已签。
const fs = require('node:fs');
const path = require('node:path');
const { DATA_DIR, log, atomicWrite, readJson, nowStr, withUidLock } = require('./core.js');
const keyring = require('./keyring.js');

const STATE_FILE = path.join(DATA_DIR, 'checkin-state.json');
// 判定正则与语义移植自原版 classifyCheckinResult（网关假 200 / 重复签到 / 活动未开启全覆盖）
const INACTIVE_MESSAGE = /未开启|未开始|未开放|已过期|无.*活动|活动.*(?:结束|关闭|暂停)/i;
const ALREADY_MESSAGE = /已签到|已领取|已经.*(?:签到|领取)|重复签到|already\s*(?:checked[- ]?in|claimed)|already/i;

function classify({ httpOk, code, message, http }) {
  const normalizedCode = Number.isFinite(Number(code)) && code !== '' && code !== null ? Number(code) : null;
  const text = String(message || '');
  const inactive = INACTIVE_MESSAGE.test(text);
  const already = normalizedCode === 10001 && !inactive && ALREADY_MESSAGE.test(text);
  const ok = !inactive && ((normalizedCode === 0 && !!httpOk) || already);
  // 瞬时软失败：HTTP 429 / code 429 / 500+「稍后重试」——不记入实质失败，下轮自动补签
  const softRetry = normalizedCode === 429 || http === 429 || (normalizedCode === 500 && /稍后重试|稍后再试|请稍后|try again later/i.test(text));
  return { ok, already, inactive, softRetry, code: normalizedCode, message: text };
}

function stateRead() { return readJson(STATE_FILE, {}) || {}; }
function todayKey() { const d = new Date(); const p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; }

function stateFor(uid) {
  const s = stateRead();
  return (s[uid] && s[uid].date === todayKey()) ? s[uid] : null;
}

function stateSave(uid, entry) {
  const s = stateRead();
  s[uid] = Object.assign({ date: todayKey(), at: nowStr() }, entry);
  atomicWrite(STATE_FILE, JSON.stringify(s, null, 2), 0o600);
}
// 新凭据入池（OAuth 重登 / 官方客户端重登）后清掉当天失败记录：
// /api/accounts 会优先用 checkin 的 401 失败判「令牌失效」，残留会盖过新令牌的健康态。
// 已成功（ok:true）的记录保留，避免重复签到。
function invalidate(uid) {
  if (!uid) return;
  const s = stateRead();
  const e = s[uid];
  if (e && e.date === todayKey() && !e.ok) {
    delete s[uid];
    atomicWrite(STATE_FILE, JSON.stringify(s, null, 2), 0o600);
  }
}

async function checkinUidInner(uid) {
  const done = stateFor(uid);
  if (done && done.ok) return { uid, ok: true, skipped: true, reason: '今日已签到' };
  // INACTIVE（活动未开启/已结束）当日不再每拍重试：上次尝试 1 小时内直接跳过，
  // 仍保留整点级重试以覆盖「活动当天稍后开启」的场景
  if (done && done.status === 'INACTIVE' && done.at) {
    const at = Date.parse(String(done.at).replace(' ', 'T'));
    if (Number.isFinite(at) && Date.now() - at < 3600 * 1000) {
      return { uid, ok: false, skipped: true, status: 'INACTIVE', reason: '签到活动未开启（1 小时内不重试）' };
    }
  }
  const cred = keyring.credentialsForUid(uid);
  let token = await keyring.validTokenForUid(uid);
  if (!token) return { uid, ok: false, reason: '无可用令牌（备份缺失或取钥失败）' };
  let host = keyring.jwtHost(token) || 'https://www.codebuddy.cn';
  const xDomain = (cred && cred.domain) || '';

  let last = null;
  let refreshed = false;
  for (const endpoint of require('./adapter.js').endpointsFor('checkin')) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const origin = host;
      let r;
      try {
        // 与原版 dailyCheckin 对齐：补齐浏览器来源/平台/用户域请求头，避免网关按来源或域拒绝
        r = await fetch(host + endpoint, {
          method: 'POST',
          headers: {
            accept: 'application/json, text/plain, */*',
            'content-type': 'application/json',
            'x-client-platform': 'web',
            origin,
            referer: origin + '/profile/plans-usage',
            authorization: `Bearer ${token}`,
            'x-user-id': String(uid),
            'x-domain': xDomain,
            'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36',
          },
          body: '{}',
          signal: AbortSignal.timeout(12000),
        });
      } catch (e) { last = e.message; break; }
      // 401 常见原因是备份令牌已轮换但本地 expiresAt 仍未来：强制刷新一次再重试，
      // 避免「自动签到失败」反复出现到下次重登
      if (r.status === 401 && attempt === 0 && !refreshed) {
        try {
          const rf = await keyring.refreshUid(uid, { reason: 'checkin-401' });
          if (rf.ok && rf.accessToken) {
            refreshed = true;
            token = rf.accessToken;
            host = keyring.jwtHost(token) || host;
            log('checkin', `签到遇 401，已刷新令牌重试 uid=${uid.slice(0, 8)}…`);
            continue;
          }
        } catch (_) {}
      }
      let j = null; try { j = await r.json(); } catch (_) {}
      const code = j && j.code;
      const msg = String((j && j.msg) || (j && j.message) || '');
      const cls = classify({ httpOk: r.ok, code, message: msg, http: r.status });
      if (cls.softRetry) {
        // 429「请求处理中」先回查签到状态，避免把已到账的签到误判为失败
        const v = await require('./verify.js').verifyCheckinAfterClaim(uid);
        if (v.status === 'CLAIMED' || v.status === 'ALREADY') {
          stateSave(uid, { ok: true, verified: true, status: v.status, evidence: v.evidence });
          return { uid, ok: true, verified: true, status: v.status, reason: '软重试回读已签到' };
        }
        const reason = `签到请求处理中（${r.status} ${cls.code ?? ''} ${msg}），下轮补签`.slice(0, 160);
        stateSave(uid, { ok: false, verified: false, status: 'PENDING', pending: true, reason });
        log('checkin', `签到待补签 uid=${uid.slice(0, 8)}… ${reason}`);
        return { uid, ok: false, pending: true, status: 'PENDING', reason };
      }
      if (cls.ok && !cls.already) {
        const reward = j.data && (j.data.credit ?? j.data.reward ?? j.data.increaseCredit);
        // 服务端回读只作佐证：code 0 已明确成功，不因回读端点限流/延迟而把成功翻成「签到失败」
        const v = await require('./verify.js').verifyCheckinAfterClaim(uid);
        const status = v.status;
        if (status !== 'AUTH_EXPIRED' && status !== 'INACTIVE' && status !== 'FAILED') {
          stateSave(uid, { ok: true, reward: reward ?? null, verified: v.verified === true, status, evidence: v.evidence });
          log('checkin', `签到成功${v.verified ? '（回读确认）' : ''} uid=${uid.slice(0, 8)}…${reward != null ? ` +${reward}` : ''}`);
          return { uid, ok: true, reward: reward ?? null, verified: v.verified === true, status };
        }
        const reason = v.evidence && (v.evidence.error || v.evidence.reason) || '签到回读判定失败';
        stateSave(uid, { ok: false, reward: reward ?? null, verified: false, status, reason });
        log('checkin', `签到回读失败 uid=${uid.slice(0, 8)}… status=${status} ${reason}`);
        return { uid, ok: false, verified: false, status, reason };
      }
      if (cls.already) {
        stateSave(uid, { ok: true, skipped: true, verified: true, status: 'ALREADY' });
        return { uid, ok: true, skipped: true, verified: true, status: 'ALREADY', reason: '今日已签到' };
      }
      if (cls.inactive) {
        stateSave(uid, { ok: false, status: 'INACTIVE', reason: '签到活动未开启' });
        return { uid, ok: false, status: 'INACTIVE', reason: '签到活动未开启' };
      }
      last = `${r.status} ${cls.code ?? ''} ${msg}`.trim();
      break; // 业务拒绝：不再试同组下一个前缀
    }
  }
  stateSave(uid, { ok: false, verified: false, status: 'FAILED', reason: last });
  log('checkin', `签到失败 uid=${uid.slice(0, 8)}…: ${last}`);
  return { uid, ok: false, verified: false, status: 'FAILED', reason: last };
}

// per-uid 互斥：同一账号的签到与手动触发/调度器串行执行
function checkinUid(uid) { return withUidLock(uid, () => checkinUidInner(uid)); }

async function checkinAll(ids) {
  const out = [];
  for (const uid of ids) {
    out.push(await checkinUid(uid));
    await new Promise((r) => setTimeout(r, 400)); // 轻微间隔，降低请求特征
  }
  return out;
}

module.exports = { checkinUid, checkinAll, stateFor, invalidate, classify };
