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

function classify({ httpOk, code, message }) {
  const normalizedCode = Number.isFinite(Number(code)) && code !== '' && code !== null ? Number(code) : null;
  const text = String(message || '');
  const inactive = INACTIVE_MESSAGE.test(text);
  const already = normalizedCode === 10001 && !inactive && ALREADY_MESSAGE.test(text);
  const ok = !inactive && ((normalizedCode === 0 && !!httpOk) || already);
  return { ok, already, inactive, code: normalizedCode, message: text };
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
  const token = await keyring.validTokenForUid(uid);
  if (!token) return { uid, ok: false, reason: '无可用令牌（备份缺失或取钥失败）' };
  const host = keyring.jwtHost(token) || 'https://www.codebuddy.cn';

  let last = null;
  for (const endpoint of require('./adapter.js').endpointsFor('checkin')) {
    try {
      const r = await fetch(host + endpoint, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: '{}',
        signal: AbortSignal.timeout(12000),
      });
      let j = null; try { j = await r.json(); } catch (_) {}
      const code = j && j.code;
      const msg = String((j && j.msg) || (j && j.message) || '');
      const cls = classify({ httpOk: r.ok, code, message: msg });
      if (cls.ok && !cls.already) {
        const reward = j.data && (j.data.credit ?? j.data.reward ?? j.data.increaseCredit);
        // 服务端回读确认：不把 HTTP 200 直接当签到到账
        const v = await require('./verify.js').verifyCheckinAfterClaim(uid);
        const status = v.status;
        if (status === 'CLAIMED') {
          stateSave(uid, { ok: true, reward: reward ?? null, verified: true, status, evidence: v.evidence });
          log('checkin', `签到成功（回读确认）uid=${uid.slice(0, 8)}…${reward != null ? ` +${reward}` : ''}`);
          return { uid, ok: true, reward: reward ?? null, verified: true, status };
        }
        if (status === 'UNVERIFIED') {
          stateSave(uid, { ok: true, reward: reward ?? null, verified: false, status });
          log('checkin', `签到提交成功但回读端点不可用 uid=${uid.slice(0, 8)}…（沿用响应判定）`);
          return { uid, ok: true, reward: reward ?? null, verified: false, status };
        }
        const reason = v.evidence && (v.evidence.error || v.evidence.reason) || '签到提交后未回读确认，下轮重试';
        stateSave(uid, { ok: false, reward: reward ?? null, verified: false, status, reason });
        log('checkin', `签到未确认 uid=${uid.slice(0, 8)}… status=${status} ${reason}`);
        return { uid, ok: false, pending: status === 'PENDING', verified: false, status, reason };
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
    } catch (e) { last = e.message; }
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

module.exports = { checkinUid, checkinAll, stateFor };
