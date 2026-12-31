'use strict';
// keyring.js —— 官方登录文件 $wbEncrypted 信封的取钥与解密（移植自原版 WorkDaddy lib.js 的成熟实现）。
// 安全边界：密钥只经父子进程管道回传、内存缓存、绝不落盘/写日志；解密结果只进内存。
// 取钥方式：以 ELECTRON_RUN_AS_NODE=1 用官方自带 Electron 再执行本文件（--wd-key-print），
//   通过官方私有绑定 electron_browser_workbuddy_storage 读取 atRestSecretKey，派生 sha256(32B)。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { IS_MAC, log, atomicWrite } = require('./core.js');

const CACHE = { key: null, failAt: 0, failReason: '' };
const RETRY_MS = 60000;

// ---- 被官方 Electron 以 ELECTRON_RUN_AS_NODE=1 再执行本文件时的取钥分支 ----
if (process.argv.includes('--wd-key-print')) {
  try {
    const binding = process._linkedBinding(require('./adapter.js').BINDING.module);
    const payload = JSON.parse(binding.loggerGet());
    if (payload && payload.version === 1 && typeof payload.atRestSecretKey === 'string') {
      const key = crypto.createHash('sha256').update(payload.atRestSecretKey, 'utf8').digest();
      process.stdout.write(`WD_KEY ${key.toString('base64')}\n`);
      key.fill(0);
      process.exit(0);
    }
    process.stderr.write('payload schema mismatch');
    process.exit(4);
  } catch (e) { process.stderr.write(String(e.message || e).slice(0, 200)); process.exit(3); }
}

// ---- 可执行候选：环境指定 → 手工锁定 target → 全盘扫描（见 appdiscover.js） ----
function exeCandidates() {
  return require('./appdiscover.js').allBins();
}

let SELF_FILE = __filename;

// 后台预热（异步，不阻塞事件循环）：daemon 启动时调用，避免首个请求落到同步 spawnSync 兜底
let prewarming = false;
function prewarm() {
  if (CACHE.key || prewarming) return;
  if (CACHE.failAt && Date.now() - CACHE.failAt < RETRY_MS) return;
  prewarming = true;
  (async () => {
    for (const exe of exeCandidates()) {
      if (!fs.existsSync(exe)) continue;
      const out = await new Promise((resolve) => {
        try {
          require('node:child_process').execFile(exe, [SELF_FILE, '--wd-key-print'], {
            env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
            timeout: 8000, encoding: 'utf8', maxBuffer: 64 * 1024, windowsHide: true,
          }, (err, stdout) => resolve(stdout || ''));
        } catch (_) { resolve(''); }
      });
      const m = out && out.match(/WD_KEY ([A-Za-z0-9+/=]+)/);
      if (m) {
        CACHE.key = Buffer.from(m[1], 'base64');
        CACHE.failAt = 0; CACHE.failReason = '';
        log('keyring', `取钥成功（预热 · ${path.basename(exe)}）`);
        return;
      }
    }
  })().catch(() => {}).finally(() => { prewarming = false; });
}

// 取静态密钥（缓存 → 失败 60s 内不再尝试）
function staticKey() {
  if (CACHE.key) return CACHE.key;
  if (CACHE.failAt && Date.now() - CACHE.failAt < RETRY_MS) {
    throw new Error(CACHE.failReason || '取钥暂不可用');
  }
  let lastErr = '未找到 WorkBuddy 可执行文件';
  for (const exe of exeCandidates()) {
    if (!fs.existsSync(exe)) continue;
    const r = require('node:child_process').spawnSync(exe, [SELF_FILE, '--wd-key-print'], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      timeout: 8000, encoding: 'utf8', // 同步兜底：仅当请求早于预热完成；daemon 启动即 prewarm()，正常不走到这里
    });
    const m = r.stdout && r.stdout.match(/WD_KEY ([A-Za-z0-9+/=]+)/);
    if (m) {
      CACHE.key = Buffer.from(m[1], 'base64');
      CACHE.failAt = 0; CACHE.failReason = '';
      log('keyring', `取钥成功（${path.basename(exe)}）`);
      return CACHE.key;
    }
    lastErr = (r.stderr && String(r.stderr).trim().slice(0, 120)) || `exit=${r.status}`;
  }
  CACHE.failAt = Date.now();
  CACHE.failReason = lastErr;
  log('keyring', `取钥失败（60s 后重试）: ${lastErr}`);
  throw new Error(lastErr);
}

// ---- 信封 AAD（与官方帧格式逐字节一致） ----
function envelopeAAD(env) {
  const FRAMING_FIELD = 2, FMT_FIELD = 'WBEV1', AAD_DOMAIN = Buffer.from('WB-AAD\0', 'ascii');
  const lp = (s) => { const b = Buffer.from(s, 'utf8'); const l = Buffer.alloc(4); l.writeUInt32BE(b.length); return Buffer.concat([l, b]); };
  const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
  return Buffer.concat([
    AAD_DOMAIN, Buffer.from([1]), lp(FMT_FIELD), lp('sym-v1'), u32(env.suite || 1),
    lp(env.keyId || ''), Buffer.from([FRAMING_FIELD]), Buffer.from([0]), Buffer.from([0]),
  ]);
}

function openEnvelope(env, key) {
  const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(env.nonce, 'base64'), { authTagLength: 16 });
  d.setAAD(envelopeAAD(env));
  d.setAuthTag(Buffer.from(env.authTag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(env.ciphertext, 'base64')), d.final()]).toString('utf8');
}

function isEnvelope(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v) && v.$wbEncrypted === 1 && typeof v.envelope === 'string';
}

// 只解密单个 $wbEncrypted 信封（如 account.nickname），不触碰令牌字段；失败返回 null
function decryptEnvelope(v) {
  if (!isEnvelope(v)) return null;
  try {
    const env = JSON.parse(Buffer.from(v.envelope, 'base64').toString('utf8'));
    return openEnvelope(env, staticKey());
  } catch (_) { return null; }
}

// 原地解密 JSON 全部 $wbEncrypted 字段；失败字段保留原值
function decryptAuthJson(json) {
  if (!json || typeof json !== 'object') return json;
  const key = staticKey();
  const walk = (node) => {
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (!node || typeof node !== 'object') return;
    for (const k of Object.keys(node)) {
      const v = node[k];
      if (isEnvelope(v)) {
        try {
          const env = JSON.parse(Buffer.from(v.envelope, 'base64').toString('utf8'));
          node[k] = openEnvelope(env, key);
        } catch (_) { /* 保留原值 */ }
      } else if (v && typeof v === 'object') walk(v);
    }
  };
  walk(json);
  return json;
}

// 凭据文件选择：5.14+ 官方 UI 登录真源在应用级存储（appauth/），
// 扩展层备份（accounts/）可能是旧令牌域或根本不存在；优先应用级，回退扩展层。
function credentialFile(uid) {
  const pool = require('./pool.js');
  const app = path.join(pool.APPAUTH_DIR, `${uid}.info`);
  return fs.existsSync(app) ? app : path.join(pool.ACCOUNTS_DIR, `${uid}.info`);
}

// 读取某账号的解密凭据（accessToken/refreshToken/expiresAt…），只在内存使用
function credentialsForUid(uid) {
  const file = credentialFile(uid);
  let raw; try { raw = fs.readFileSync(file, 'utf8'); } catch (_) { return null; }
  let json; try { json = JSON.parse(raw); } catch (_) { return null; }
  const auth = json.auth || {};
  const out = {
    accessToken: typeof auth.accessToken === 'string' ? auth.accessToken : null,
    refreshToken: typeof auth.refreshToken === 'string' ? auth.refreshToken : null,
    expiresAt: Number(auth.expiresAt || 0),
    refreshExpiresAt: Number(auth.refreshExpiresAt || 0),
    domain: auth.domain || '',
  };
  if (isEnvelope(auth.accessToken)) {
    const d = decryptAuthJson({ accessToken: auth.accessToken, refreshToken: auth.refreshToken });
    // 解密失败时 decryptAuthJson 保留信封对象：必须判类型，否则下游 Bearer 会拼出 [object Object]
    out.accessToken = typeof d.accessToken === 'string' ? d.accessToken : null;
    out.refreshToken = typeof d.refreshToken === 'string' ? d.refreshToken : null;
  } else if (isEnvelope(auth.refreshToken)) {
    // accessToken 已是明文（旧格式/官方回写）而 refreshToken 仍是信封：单独解密，避免误报「无 refresh token」
    const d = decryptAuthJson({ refreshToken: auth.refreshToken });
    if (typeof d.refreshToken === 'string') out.refreshToken = d.refreshToken;
  }
  return out.accessToken ? out : null;
}

// 令牌过期时静默刷新（成功只更新内存缓存；文件保持原样——下次文件刷新由官方回写捕获）
const memTokens = new Map(); // uid → {accessToken, refreshToken, expiresAt, sig}
const refreshThrottle = new Map(); // uid → {at, authFailed}：按需刷新失败节流，杜绝无退避重试风暴
const ON_DEMAND_RETRY_MS = 60 * 1000;        // 普通失败 60s 后可重试
const ON_DEMAND_AUTHFAILED_MS = 5 * 60 * 1000; // 判定失效（401/吊销）5 分钟内不重复提交

// 凭据文件被登录监听/刷新更新后，内存旧令牌必须立即失效，否则重登仍拿旧令牌
function loadMemToken(uid) {
  const c = credentialsForUid(uid);
  if (!c) { memTokens.delete(uid); return null; }
  const cached = { accessToken: c.accessToken, refreshToken: c.refreshToken, expiresAt: c.expiresAt, sig: authFileSig(uid) };
  memTokens.set(uid, cached);
  return cached;
}
function invalidateMem(uid) {
  if (uid) { memTokens.delete(String(uid)); refreshThrottle.delete(String(uid)); }
  else { memTokens.clear(); refreshThrottle.clear(); }
}

async function validTokenForUid(uid) {
  let cached = memTokens.get(uid);
  if (!cached || (cached.sig && cached.sig !== authFileSig(uid))) {
    cached = loadMemToken(uid);
    if (!cached) return null;
    refreshThrottle.delete(uid);
  }
  if (cached.expiresAt && cached.expiresAt - Date.now() > 60_000) return cached.accessToken;
  if (!cached.refreshToken) return cached.accessToken; // 无 refresh 只能硬用
  const th = refreshThrottle.get(uid);
  if (th && Date.now() - th.at < (th.authFailed ? ON_DEMAND_AUTHFAILED_MS : ON_DEMAND_RETRY_MS)) return cached.accessToken;
  const r = await refreshUid(uid, { reason: 'on-demand' });
  refreshThrottle.set(uid, { at: Date.now(), authFailed: r.authFailed === true });
  return r.ok ? r.accessToken : cached.accessToken;
}

// 主动刷新令牌（原版 token-refresh 主动保活；供 token-keepalive 与按需刷新共用）。
// 成功后：内存缓存更新 + 原信封重加密落盘（persistTokens）。绝不降级明文。
// 并发去重：同 uid 的并发刷新共享同一次请求（refresh token rotation 下重复提交会互相作废）
const inflightRefresh = new Map();
function refreshUid(uid, opts = {}) {
  const key = String(uid);
  if (inflightRefresh.has(key)) return inflightRefresh.get(key);
  const p = refreshUidInner(key, opts).finally(() => inflightRefresh.delete(key));
  inflightRefresh.set(key, p);
  return p;
}

async function refreshUidInner(uid, { reason = 'manual' } = {}) {
  uid = String(uid);
  const expectSig = authFileSig(uid); // 刷新期间登录监听可能刚备份入池新令牌 → 落盘前比对
  let cached = memTokens.get(uid);
  if (!cached || (cached.sig && cached.sig !== expectSig)) {
    cached = loadMemToken(uid);
    if (!cached) return { uid, ok: false, error: '无备份凭据' };
  }
  if (!cached.refreshToken) return { uid, ok: false, error: '无 refresh token' };
  const tokenModule = require('./adapter.js');
  const host = jwtHost(cached.accessToken) || 'https://www.codebuddy.cn';
  let last = '';
  for (const ep of tokenModule.endpointsFor('tokenRefresh')) {
    try {
      const r = await fetch(host + ep, {
        method: 'POST',
        headers: { Authorization: `Bearer ${cached.accessToken}`, 'X-Refresh-Token': cached.refreshToken, 'Content-Type': 'application/json' },
        body: '{}',
        signal: AbortSignal.timeout(12000),
      });
      if (r.status === 404 || r.status === 405) { last = `HTTP ${r.status}`; continue; }
      let j = null; try { j = await r.json(); } catch (_) {}
      if (r.ok && j && j.code === 0 && j.data && (j.data.accessToken || j.data.access_token)) {
        const d = j.data;
        cached.accessToken = d.accessToken || d.access_token;
        cached.refreshToken = d.refreshToken || d.refresh_token || cached.refreshToken;
        const expiresIn = Number(d.expiresIn || d.expires_in || 86400) || 86400;
        cached.expiresAt = Date.now() + expiresIn * 1000;
        let persisted = false;
        try { persisted = persistTokens(uid, { accessToken: cached.accessToken, refreshToken: cached.refreshToken, expiresIn, expectSig }) === true; } catch (_) {}
        log('keyring', `令牌已刷新 uid=${uid.slice(0, 8)}…（${reason}${persisted ? '，已落盘' : '，仅内存'}）`);
        return { uid, ok: true, accessToken: cached.accessToken, expiresAt: cached.expiresAt, expiresIn, persisted };
      }
      const msg = j && (j.msg || j.message);
      // 与 health.js / adapter.js 收紧口径对齐：裸「令牌/token」的普通服务报错不再判 authFailed 粘连态
      if (r.status === 401 || (j && Number(j.code) === 401) || /令牌(已)?(失效|过期|无效)|token.*(失效|过期|无效|invalid|expired|revoked)|未登录|not\s*logged\s*in/i.test(String(msg || ''))) {
        return { uid, ok: false, error: '刷新令牌失效（需重新登录）', authFailed: true };
      }
      last = msg ? String(msg) : `HTTP ${r.status} code=${j && j.code}`;
    } catch (e) { last = e.message; }
  }
  return { uid, ok: false, error: last || '刷新失败' };
}

// 当前内存令牌状态（不返回令牌内容，只给有效期）
function tokenStatus(uid) {
  let c = memTokens.get(uid);
  if (!c || (c.sig && c.sig !== authFileSig(uid))) c = loadMemToken(uid);
  if (!c) return null;
  return { hasRefresh: !!c.refreshToken, expiresAt: Number(c.expiresAt) || null, expired: !!c.expiresAt && c.expiresAt <= Date.now() };
}

// 凭据体检（只回传 JWT 元数据，绝不回传令牌内容）：typ / 签发域 / refresh / 过期
function tokenDiagnostics(uid) {
  const c = memTokens.get(uid);
  if (!c || (c.sig && c.sig !== authFileSig(uid))) loadMemToken(uid);
  const st = tokenStatus(uid);
  if (!st) return null;
  let typ = null;
  let issHost = null;
  try {
    const payload = JSON.parse(Buffer.from(String(c.accessToken || '').split('.')[1] || '', 'base64').toString('utf8'));
    typ = payload && payload.typ ? String(payload.typ).slice(0, 40) : null;
    const iss = String((payload && payload.iss) || '');
    const m = iss.match(/(workbuddy|codebuddy)\.(ai|cn)/i);
    issHost = m ? m[0].toLowerCase() : null;
  } catch (_) {}
  const domain = String((credentialsForUid(uid) || {}).domain || '').toLowerCase();
  return { ...st, typ, issHost, domain, offline: typ === 'Offline', hostMismatch: !!(issHost && domain && !domain.includes(issHost)) };
}

// ---- 令牌刷新落盘（原版 persistRefreshedAccount 语义）----
// 把刷新后的令牌按原备份的信封模板重加密写回；密钥或模板不可用 → 拒绝写入（绝不降级明文）。
// 应用级存储（若该 uid 有应用级备份）同样以自身信封模板重加密同步。
const poolLazy = () => require('./pool.js');

function sealInto(json, fieldPaths, values, key) {
  // fieldPaths: [['auth','accessToken'], ...]；values: {path: plaintext}
  const get = (o, p) => p.reduce((n, k) => (n && typeof n === 'object' ? n[k] : undefined), o);
  const setTmpl = (o, p) => { let n = o; for (let i = 0; i < p.length - 1; i++) n = n[p[i]]; return n[p[p.length - 1]]; };
  for (const p of fieldPaths) {
    const plain = values[p.join('.')];
    if (plain === undefined) continue;
    const tmpl = get(json, p);
    if (isEnvelope(tmpl)) {
      const env = envelopeOf(tmpl);
      setTmpl(json, p).$wbEncrypted = 1;
      const sealed = sealValue(plain, env, key);
      // 就地替换信封内容（保持对象引用语义）
      const target = setTmpl(json, p);
      target.envelope = sealed.envelope;
    } else if (typeof tmpl === 'string') {
      // 明文字段（旧格式备份）——绝不降级明文：跳过并保留原值
      continue;
    }
  }
}

// 备份文件指纹（mtime+size）：用于检测刷新期间是否被外部更新（如登录监听写入新凭据）
function authFileSig(uid) {
  try {
    const st = fs.statSync(credentialFile(String(uid)));
    return `${st.mtimeMs}:${st.size}`;
  } catch (_) { return null; }
}

// 刷新成功后调用：把新令牌写回当前生效的备份（应用级优先，不跨令牌域混写）
// expectSig：刷新开始时的文件指纹；不一致说明备份已被更新（如刚保存新登录），放弃写回避免覆盖
function persistTokens(uid, { accessToken, refreshToken, expiresIn, expectSig }) {
  try {
    const file = credentialFile(uid);
    if (expectSig !== undefined) {
      const curSig = authFileSig(uid);
      if (curSig !== expectSig) {
        log('keyring', `备份已被更新（令牌刷新结果不落盘，防覆盖）uid=${String(uid).slice(0, 8)}…`);
        return false;
      }
    }
    const json = (() => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return null; } })();
    if (!json || !json.auth) return false;
    const key = staticKey();
    const now = Date.now();
    const expiresInSec = expiresIn || 86400;
    sealInto(json, [['auth','accessToken'], ['auth','refreshToken']], {
      'auth.accessToken': accessToken,
      ...(refreshToken ? { 'auth.refreshToken': refreshToken } : {}),
    }, key);
    json.auth.lastRefreshTime = String(now);
    json.auth.expiresAt = String(now + expiresInSec * 1000);
    json.auth.expiresIn = String(expiresInSec);
    // 落盘前指纹复检（TOCTOU）+ 原子写：凭据备份是账号唯一凭据副本，截断写 = 账号变死
    if (expectSig !== undefined && authFileSig(uid) !== expectSig) {
      log('keyring', `备份已被更新（落盘前复检，放弃写入）uid=${String(uid).slice(0, 8)}…`);
      return false;
    }
    atomicWrite(file, JSON.stringify(json, null, 2), 0o600);
    return true;
  } catch (e) {
    log('keyring', `刷新落盘失败 uid=${String(uid).slice(0, 8)}…: ${e.message}`);
    return false;
  }
}

// JWT iss → 官方 API host（checkin-result 的 ISSUER_HOST_MAP 语义）
function jwtHost(jwt) {
  try {
    const payload = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64').toString('utf8'));
    const iss = String(payload.iss || '');
    const m = iss.match(/(workbuddy|codebuddy)\.(ai|cn)/i);
    return m ? `https://www.${m[1]}.${m[2]}`.toLowerCase() : null;
  } catch (_) { return null; }
}

// ---- 加密（重信封）：按模板信封的 suite/keyId 加密明文值（用于扩展层 → 应用级凭据转换） ----
function sealValue(value, templateEnv, key) {
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 });
  cipher.setAAD(envelopeAAD(templateEnv));
  const ciphertext = Buffer.concat([cipher.update(String(value), 'utf8'), cipher.final()]);
  return { $wbEncrypted: 1, envelope: Buffer.from(JSON.stringify({
    suite: templateEnv.suite || 1, keyId: templateEnv.keyId || '',
    nonce: nonce.toString('base64'), authTag: cipher.getAuthTag().toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  })).toString('base64') };
}

function envelopeOf(v) { return JSON.parse(Buffer.from(v.envelope, 'base64').toString('utf8')); }

module.exports = { staticKey, prewarm, decryptAuthJson, decryptEnvelope, credentialFile, credentialsForUid, validTokenForUid, invalidateMem, refreshUid, tokenStatus, tokenDiagnostics, jwtHost, sealValue, envelopeOf, isEnvelope, persistTokens, authFileSig };
