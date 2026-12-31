'use strict';
// cloud-export.js —— 为「可选云端定时签到」生成 WD_CLOUD_ACCOUNTS（纯 Node、零依赖、只读本机登录文件）。
// 边界：登录文件的 accounts/allAccounts 只有账号元数据，令牌只存在单一 auth.accessToken 里，
// 因此只导出当前登录账号，绝不虚造其它账号的凭据；不写盘、不记日志明文、不出网。
// 产出格式与 scripts/cloud-checkin.js 的 parseAccounts 对齐：[{ uid, token, domain? }]。
const fs = require('node:fs');
const pp = require('./platform-paths.js');

const DEFAULT_PROFILE = 'workbuddy-cn';

function looksJwt(t) { return /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(String(t || '')); }
function jwtPayload(token) {
  try { return JSON.parse(Buffer.from(String(token).split('.')[1] || '', 'base64').toString('utf8')); }
  catch (_) { return null; }
}
function jwtUid(token) {
  const p = jwtPayload(token);
  return p ? String(p.uid || p.user_id || p.userId || p.sub || '') || null : null;
}

function readAuthFile(profile, env) {
  const file = pp.authFileFor(profile || DEFAULT_PROFILE, env || process.env);
  let raw;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return { file, raw: null }; }
  return { file, raw };
}

// 从登录文件形状构造账号列表；无有效令牌时返回空数组（不猜测、不补齐）
function buildAccounts(raw) {
  if (!raw || typeof raw !== 'object') return [];
  const auth = (raw.auth && typeof raw.auth === 'object') ? raw.auth : {};
  const token = String(auth.accessToken || '');
  if (!looksJwt(token)) return [];
  const meta = Array.isArray(raw.accounts) ? raw.accounts : (Array.isArray(raw.allAccounts) ? raw.allAccounts : []);
  const cur = (raw.account && typeof raw.account === 'object') ? raw.account : (meta[0] || {});
  const uid = String(cur.uid || cur.uin || jwtUid(token) || '').trim();
  if (!uid) return [];
  const domain = String(auth.domain || (cur.sso && cur.sso.domain) || '').trim();
  const a = { uid, token };
  if (domain) a.domain = domain;
  return [a];
}

function formatSecret(accounts, base64) {
  const json = JSON.stringify(accounts || []);
  return base64 ? Buffer.from(json, 'utf8').toString('base64') : json;
}

// 脱敏摘要：uid 只留前 8 位，令牌只留形状与过期信息，绝不返回明文
function summary(accounts, raw) {
  const auth = (raw && raw.auth && typeof raw.auth === 'object') ? raw.auth : {};
  return (accounts || []).map((a) => {
    const p = jwtPayload(a.token) || {};
    const exp = Number(p.exp) || null;
    const stated = auth.expiresAt ? Date.parse(String(auth.expiresAt)) : NaN;
    const expiresAt = Number.isFinite(stated) ? stated : (exp ? exp * 1000 : null);
    return {
      uid: String(a.uid).slice(0, 8),
      domain: a.domain || '',
      issuer: String(p.iss || ''),
      expiresAt,
      expired: expiresAt ? expiresAt <= Date.now() : false,
    };
  });
}

function exportSecret({ profile, base64, env } = {}) {
  const id = String(profile || DEFAULT_PROFILE);
  const { raw } = readAuthFile(id, env);
  const accounts = buildAccounts(raw);
  if (!accounts.length) {
    return { ok: false, error: `未找到 ${id} 的有效登录令牌（auth.accessToken），请先在客户端登录后再导出`, profile: id, count: 0, items: [] };
  }
  return {
    ok: true,
    profile: id,
    count: accounts.length,
    secret: formatSecret(accounts, base64 === true),
    format: base64 === true ? 'base64' : 'json',
    items: summary(accounts, raw),
  };
}

module.exports = { DEFAULT_PROFILE, looksJwt, jwtUid, jwtPayload, readAuthFile, buildAccounts, formatSecret, summary, exportSecret };
