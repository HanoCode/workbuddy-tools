'use strict';
// convert.js —— 扩展层凭据 → 应用级凭据转换（5.14+ 切号前置步骤）。
// 原理：解密扩展层备份的 access/refresh 明文 → 以当前应用级文件为「信封模板」重加密
// （suite/keyId 取自模板信封，密钥同一套官方绑定），domain 置为 workbuddy.cn 域，
// account 字段按应用级结构重组（nickname 同样走信封）。
// 失败语义：任何一步失败返回 {ok:false, reason}，绝不写半成品。
const fs = require('node:fs');
const path = require('node:path');
const { log, atomicWrite } = require('./core.js');
const pp = require('./platform-paths.js');
const pool = require('./pool.js');
const keyring = require('./keyring.js');

// 应用级凭据路径统一由 platform-paths 解析（Windows 无 HOME，旧写法会落到 /.workbuddy/auth）
const APP_AUTH_DIR = pp.appAuthDir();
const APP_AUTH_NAME = pp.appAuthName();
const APP_AUTH_FILE = pp.appAuthFile();

function isEnv(v) { return !!v && typeof v === 'object' && v.$wbEncrypted === 1 && typeof v.envelope === 'string'; }

// 令牌域必须与 JWT iss 一致（扩展层多为 codebuddy.cn，应用级原生登录多为 workbuddy.cn），
// 硬编码 workbuddy.cn 会让转换账号的 x-domain 与签发域漂移，签到/健康接口易被拒
function domainFromJwt(token) {
  try {
    const p = JSON.parse(Buffer.from(String(token || '').split('.')[1] || '', 'base64').toString('utf8'));
    const m = String(p.iss || '').match(/(workbuddy|codebuddy)\.(ai|cn)/i);
    if (m) return `www.${m[1]}.${m[2]}`.toLowerCase();
  } catch (_) {}
  return '';
}

function convert({ uid, nickname, extJson, appTemplate }) {
  if (!isEnv(appTemplate.auth && appTemplate.auth.accessToken)) return { ok: false, reason: '应用级模板缺少信封（先让客户端正常登录一次）' };
  // 取钥/信封解析都可能抛（客户端未运行、信封损坏）——契约是「任何一步失败返回 {ok:false}」，不外抛
  let key, tmplAccess, tmplNick, tmplRefresh;
  try {
    key = keyring.staticKey();
    tmplAccess = keyring.envelopeOf(appTemplate.auth.accessToken);
    // nick 信赖卡：优先 account.nickname 信封，否则用 accessToken 信封
    tmplNick = isEnv(appTemplate.account && appTemplate.account.nickname) ? keyring.envelopeOf(appTemplate.account.nickname) : tmplAccess;
    tmplRefresh = isEnv(appTemplate.auth.refreshToken) ? keyring.envelopeOf(appTemplate.auth.refreshToken) : tmplAccess;
  } catch (e) { return { ok: false, reason: `取钥或信封解析失败: ${e.message}` }; }
  const extAuth = extJson.auth || {};
  const get = (v) => (typeof v === 'string' ? v : null);
  const access = get(extAuth.accessToken);
  const refresh = get(extAuth.refreshToken);
  if (!access) return { ok: false, reason: '扩展层备份无明文 accessToken（未解密）' };

  const now = Date.now();
  const expiresIn = Number(extAuth.expiresAt || 0) ? Math.max(1, Math.round((Number(extAuth.expiresAt) - now) / 1000)) : Number(extAuth.expiresIn || 86400);
  const refreshExpiresIn = Number(extAuth.refreshExpiresAt || 0) ? Math.max(1, Math.round((Number(extAuth.refreshExpiresAt) - now) / 1000)) : Number(extAuth.refreshExpiresIn || 0);

  const acc = extJson.account || {};
  const appAccount = Object.assign({}, appTemplate.account || {}, {
    uid,
    nickname: keyring.sealValue(nickname, tmplNick, key),
    uin: acc.uin || '',
    type: acc.type || 'personal',
    lastLogin: 'True',
    avatarUrl: (appTemplate.account && appTemplate.account.avatarUrl) || '',
  });
  const appAuth = {
    accessToken: keyring.sealValue(access, tmplAccess, key),
    expiresIn: String(expiresIn),
    refreshExpiresIn: String(refreshExpiresIn || 0),
    refreshToken: refresh ? keyring.sealValue(refresh, tmplRefresh, key) : undefined,
    tokenType: 'Bearer',
    sessionState: (extAuth.sessionState || appTemplate.auth && appTemplate.auth.sessionState || ''),
    domain: domainFromJwt(access) || extAuth.domain || (appTemplate.auth && appTemplate.auth.domain) || 'www.workbuddy.cn',
    lastRefreshTime: String(now),
    expiresAt: String(now + expiresIn * 1000),
    refreshExpiresAt: refreshExpiresIn ? String(now + refreshExpiresIn * 1000) : undefined,
  };
  const out = {
    auth: appAuth,
    account: appAccount,
    accounts: [appAccount],
    allAccounts: [appAccount],
  };
  // 清理 undefined 字段（JSON.stringify 会丢，但显式清理更稳）
  Object.keys(appAuth).forEach((k) => { if (appAuth[k] === undefined) delete appAuth[k]; });
  return { ok: true, envelope: out };
}

// 对外：把扩展层备份转换为应用级备份并落池（appauth/<uid>.info）
function convertAndStore(uid, nickname) {
  const extFile = path.join(pool.ACCOUNTS_DIR, `${uid}.info`);
  let extJson; try { extJson = JSON.parse(fs.readFileSync(extFile, 'utf8')); } catch (_) { return { ok: false, reason: '扩展层备份缺失' }; }
  try { keyring.decryptAuthJson(extJson); } catch (e) { return { ok: false, reason: `凭据解密失败: ${e.message}` }; } // 信封 → 明文（密钥来自官方 Electron 绑定）
  let appTemplate; try { appTemplate = JSON.parse(fs.readFileSync(APP_AUTH_FILE, 'utf8')); } catch (_) { return { ok: false, reason: '应用级模板不可读（客户端未登录过？）' }; }
  const r = convert({ uid, nickname: nickname || pool.displayName(uid, null), extJson, appTemplate });
  if (!r.ok) { log('convert', `转换失败 uid=${String(uid).slice(0, 8)}…: ${r.reason}`); return r; }
  const dst = path.join(pool.APPAUTH_DIR, `${uid}.info`);
  atomicWrite(dst, Buffer.from(JSON.stringify(r.envelope, null, 2), 'utf8'), 0o600);
  log('convert', `应用级凭据已生成 uid=${String(uid).slice(0, 8)}…`);
  return { ok: true };
}

// 转换并直接写入应用级存储：同时写 dev 与非 dev 两个变体
// （客户端可能以任一模式启动：调试模式读写 -dev、普通模式读写非 dev，两个变体均需可用）。
function convertAndApply(uid, nickname) {
  const r = convertAndStore(uid, nickname);
  if (!r.ok) return r;
  try {
    const raw = fs.readFileSync(path.join(pool.APPAUTH_DIR, `${uid}.info`));
    for (const name of ['workbuddy-desktop-dev.info', 'workbuddy-desktop.info']) {
      atomicWrite(path.join(APP_AUTH_DIR, name), raw, 0o600);
    }
    return { ok: true };
  } catch (e) { return { ok: false, reason: `写入应用级存储失败: ${e.message}` }; }
}

module.exports = { convertAndStore, convertAndApply };
