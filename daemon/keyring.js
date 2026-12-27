'use strict';
// keyring.js —— 官方登录文件 $wbEncrypted 信封的取钥与解密（移植自原版 WorkDaddy lib.js 的成熟实现）。
// 安全边界：密钥只经父子进程管道回传、内存缓存、绝不落盘/写日志；解密结果只进内存。
// 取钥方式：以 ELECTRON_RUN_AS_NODE=1 用官方自带 Electron 再执行本文件（--wd-key-print），
//   通过官方私有绑定 electron_browser_workbuddy_storage 读取 atRestSecretKey，派生 sha256(32B)。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { IS_MAC, log } = require('./core.js');

const CACHE = { key: null, failAt: 0, failReason: '' };
const RETRY_MS = 60000;

// ---- 被官方 Electron 以 ELECTRON_RUN_AS_NODE=1 再执行本文件时的取钥分支 ----
if (process.argv.includes('--wd-key-print')) {
  try {
    const binding = process._linkedBinding('electron_browser_workbuddy_storage');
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

// ---- 可执行候选：优先环境指定，其次官方安装位 ----
function exeCandidates() {
  const list = [];
  if (process.env.WD_APP_BIN) list.push(process.env.WD_APP_BIN);
  const home = require('node:os').homedir();
  if (IS_MAC) {
    for (const root of ['/Applications', path.join(home, 'Applications')]) {
      for (const name of ['WorkBuddy.app', 'WorkBuddy AI.app']) {
        list.push(path.join(root, name, 'Contents', 'MacOS', 'Electron'));
      }
    }
  } else if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || '';
    if (local) {
      for (const dir of ['Programs/WorkBuddy', 'Programs/WorkBuddyAI']) {
        list.push(path.join(local, dir, 'WorkBuddy.exe'));
        list.push(path.join(local, dir, 'WorkBuddyAI.exe'));
      }
    }
  } else {
    list.push('/opt/WorkBuddy/workbuddy', '/opt/WorkBuddy/workbuddy-ai');
  }
  return list;
}

let SELF_FILE = __filename;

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
      timeout: 15000, encoding: 'utf8',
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

// 读取某账号的解密凭据（accessToken/refreshToken/expiresAt…），只在内存使用
function credentialsForUid(uid) {
  const file = path.join(require('./pool.js').ACCOUNTS_DIR, `${uid}.info`);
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
    out.accessToken = d.accessToken; out.refreshToken = d.refreshToken;
  }
  return out.accessToken ? out : null;
}

// 令牌过期时静默刷新（成功只更新内存缓存；文件保持原样——下次文件刷新由官方回写捕获）
const memTokens = new Map(); // uid → {accessToken, refreshToken, expiresAt}
async function validTokenForUid(uid) {
  const file = path.join(require('./pool.js').ACCOUNTS_DIR, `${uid}.info`);
  let cached = memTokens.get(uid);
  if (!cached) {
    const c = credentialsForUid(uid);
    if (!c) return null;
    cached = { accessToken: c.accessToken, refreshToken: c.refreshToken, expiresAt: c.expiresAt };
    memTokens.set(uid, cached);
  }
  if (cached.expiresAt && cached.expiresAt - Date.now() > 60_000) return cached.accessToken;
  if (!cached.refreshToken) return cached.accessToken; // 无 refresh 只能硬用
  // 刷新：官方 /v2/plugin/auth/token/refresh（refresh 走 X-Refresh-Token 头）
  const host = jwtHost(cached.accessToken) || 'https://www.codebuddy.cn';
  try {
    const r = await fetch(`${host}/v2/plugin/auth/token/refresh`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cached.accessToken}`, 'X-Refresh-Token': cached.refreshToken },
      signal: AbortSignal.timeout(10000),
    });
    const j = await r.json();
    if (j && j.code === 0 && j.data && (j.data.accessToken || j.data.access_token)) {
      const d = j.data;
      cached.accessToken = d.accessToken || d.access_token;
      cached.refreshToken = d.refreshToken || d.refresh_token || cached.refreshToken;
      const expiresIn = Number(d.expiresIn || d.expires_in || 86400);
      cached.expiresAt = Date.now() + expiresIn * 1000;
      // 刷新结果落盘（原信封重加密；daemon 重启后仍用新令牌）
      try { persistTokens(uid, { accessToken: cached.accessToken, refreshToken: cached.refreshToken, expiresIn }); } catch (_) {}
      log('keyring', `令牌已静默刷新 uid=${uid.slice(0, 8)}…（已落盘）`);
      return cached.accessToken;
    }
  } catch (e) { log('keyring', `刷新失败 uid=${uid.slice(0, 8)}…: ${e.message}`); }
  return cached.accessToken;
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

// 刷新成功后调用：把新令牌写回备份（扩展层 + 应用级若存在）
function persistTokens(uid, { accessToken, refreshToken, expiresIn }) {
  try {
    const pool = poolLazy();
    const file = path.join(pool.ACCOUNTS_DIR, `${uid}.info`);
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
    fs.writeFileSync(file, JSON.stringify(json, null, 2), { mode: 0o600 });
    // 应用级副本（若存在则同步——信封模板用应用级文件自身的）
    const appFile = path.join(pool.APPAUTH_DIR, `${uid}.info`);
    if (fs.existsSync(appFile)) {
      const appJson = (() => { try { return JSON.parse(fs.readFileSync(appFile, 'utf8')); } catch (_) { return null; } })();
      if (appJson && appJson.auth && isEnvelope(appJson.auth.accessToken)) {
        try {
          sealInto(appJson, [['auth','accessToken'], ['auth','refreshToken']], {
            'auth.accessToken': accessToken,
            ...(refreshToken ? { 'auth.refreshToken': refreshToken } : {}),
          }, key);
          appJson.auth.lastRefreshTime = String(now);
          appJson.auth.expiresAt = String(now + expiresInSec * 1000);
          fs.writeFileSync(appFile, JSON.stringify(appJson, null, 2), { mode: 0o600 });
        } catch (_) { /* 应用级同步失败不影响扩展层落盘 */ }
      }
    }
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

module.exports = { staticKey, decryptAuthJson, credentialsForUid, validTokenForUid, jwtHost, sealValue, envelopeOf, isEnvelope, persistTokens };
