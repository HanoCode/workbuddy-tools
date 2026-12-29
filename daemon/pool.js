'use strict';
// pool.js —— 账号池数据面：读取当前登录、字节级备份、账号列表、切换写入。
// 安全边界：从不读取/返回任何令牌字段（$wbEncrypted 信封原样保留在备份字节中）；
// 仅按需解密 account.nickname 用于展示名，解密结果缓存进 meta.json（原版 WorkDaddy 元数据兼容）。
const fs = require('node:fs');
const path = require('node:path');
const { DATA_DIR, AUTH_FILE, extensionAuth, atomicWrite, readJson, log, sha8 } = require('./core.js');
const pp = require('./platform-paths.js');

const ACCOUNTS_DIR = path.join(DATA_DIR, 'accounts');
const APPAUTH_DIR = path.join(DATA_DIR, 'appauth');
const META_FILE = path.join(DATA_DIR, 'meta.json');
const LOGOUT_SUFFIX = '.logout-origin.json'; // 官方登出标记相关文件（原版语义）

// 应用级登录存储（5.14+ 应用把 UI 登录迁到了 ~/.workbuddy/auth/）：
//   NODE_ENV=development 时应用读写 -dev 文件，普通模式读写非 dev 文件。
// 切换 UI 身份必须写这里；扩展层登录文件（extensionAuth）继续同步写以兼容插件身份。
const APP_AUTH_DIR = pp.appAuthDir();
const APP_AUTH_NAME = pp.appAuthName();
const APP_AUTH_FILE = pp.appAuthFile();
const APP_AUTH_VARIANTS = pp.appAuthVariants();

function metaRead() { return readJson(META_FILE, { accounts: {} }) || { accounts: {} }; }
function metaWrite(meta) { atomicWrite(META_FILE, JSON.stringify(meta, null, 2), 0o600); }

// 解析登录文件 JSON（失败返回 null；绝不抛出内容）
function parseAuth(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return null; }
}

// 展示名：meta.nickname → meta.phone → uid 前 8 位
function displayName(uid, meta) {
  const m = meta && meta.accounts && meta.accounts[uid];
  if (m && m.nickname) return m.nickname;
  if (m && m.phone) return `账号 ${m.phone}`;
  return `账号 ${String(uid || '').slice(0, 8) || '未知'}`;
}

// 真实昵称：meta 缓存 → 登录文件明文昵称 → 解密 account.nickname 信封并缓存进 meta → 回落展示名。
// 5.14+ 应用级登录文件的 account.nickname 是 $wbEncrypted 信封，只解该字段，绝不触碰令牌。
function nicknameFrom(d, uid, meta, cache = true) {
  const m = meta && meta.accounts && meta.accounts[uid];
  if (m && m.nickname) return m.nickname;
  const raw = d && d.account && d.account.nickname;
  if (typeof raw === 'string' && raw) {
    if (cache) touchMeta(uid, { nickname: raw });
    return raw;
  }
  if (raw && require('./keyring.js').isEnvelope(raw)) {
    const name = require('./keyring.js').decryptEnvelope(raw);
    if (typeof name === 'string' && name) {
      if (cache) touchMeta(uid, { nickname: name });
      return name;
    }
  }
  return displayName(uid, meta);
}

// 当前登录账号：优先应用级存储（5.14+ UI 身份真源），回退扩展层文件。不返回任何令牌。
function readCurrent() {
  let d = parseAuth(APP_AUTH_FILE);
  if (!d || !d.account || !d.account.uid) d = parseAuth(AUTH_FILE);
  if (!d || !d.account || !d.account.uid) return null;
  const meta = metaRead();
  return {
    uid: String(d.account.uid),
    nickname: nicknameFrom(d, String(d.account.uid), meta),
    uin: d.account.uin || '',
    domain: (d.auth && d.auth.domain) || '',
    store: (parseAuth(APP_AUTH_FILE) && (parseAuth(APP_AUTH_FILE).account || {}).uid) ? 'app' : 'extension',
  };
}

// 备份当前登录（字节级 copy → tmp → chmod → rename；信封不解密）。
// 双存储：扩展层文件 → accounts/<uid>.info；应用级文件 → appauth/<uid>.info（存在才备）。
// 应用级信封与扩展层信封是不同令牌域（workbuddy.cn vs codebuddy.cn），分别保存、切换时分别写回。
function backupCurrent(reason = 'manual') {
  let raw, uid = null, extChanged = false;
  try {
    raw = fs.readFileSync(AUTH_FILE);
    const d = parseAuth(AUTH_FILE);
    uid = d && d.account && d.account.uid;
    if (uid) {
      nicknameFrom(d, String(uid), metaRead());
      const file = path.join(ACCOUNTS_DIR, `${uid}.info`);
      const prev = (() => { try { return fs.readFileSync(file); } catch (_) { return null; } })();
      const prevMtime = (() => { try { return fs.statSync(file).mtimeMs; } catch (_) { return 0; } })();
      const srcMtime = (() => { try { return fs.statSync(AUTH_FILE).mtimeMs; } catch (_) { return 0; } })();
      // 已有备份比扩展层登录文件更新（如 OAuth 无感登录刚写入新令牌）→ 不用旧登录文件回写覆盖
      if (prev && !prev.equals(raw) && prevMtime > srcMtime) {
        log('pool', `扩展层备份比登录文件更新，跳过回写 uid=${uid.slice(0, 8)}…`);
        touchMeta(uid, { lastSeen: Date.now() });
      } else if (prev && prev.equals(raw)) { touchMeta(uid, { lastSeen: Date.now() }); }
      else {
        atomicWrite(file, raw, 0o600);
        touchMeta(uid, { firstSeen: (metaRead().accounts[uid] || {}).firstSeen || Date.now(), lastSeen: Date.now() });
        log('pool', `备份完成（${reason}）uid=${uid.slice(0, 8)}… ext ${raw.length}B`);
        extChanged = true;
      }
    }
  } catch (e) { /* 扩展层登录文件可能不存在（5.14+ 仅应用级登录），继续处理应用级 */ }
  // 应用级存储备份（5.14+ UI 身份真源；即使扩展层缺失也照常执行）
  let appSaved = false, appUid = null;
  try {
    const appRaw = fs.readFileSync(APP_AUTH_FILE);
    const appD = parseAuth(APP_AUTH_FILE);
    if (appD && appD.account && appD.account.uid) {
      appUid = String(appD.account.uid);
      nicknameFrom(appD, appUid, metaRead());
      const appFile = path.join(APPAUTH_DIR, `${appUid}.info`);
      const appPrev = (() => { try { return fs.readFileSync(appFile); } catch (_) { return null; } })();
      const appPrevMtime = (() => { try { return fs.statSync(appFile).mtimeMs; } catch (_) { return 0; } })();
      const appSrcMtime = (() => { try { return fs.statSync(APP_AUTH_FILE).mtimeMs; } catch (_) { return 0; } })();
      if (appPrev && !appPrev.equals(appRaw) && appPrevMtime > appSrcMtime) {
        log('pool', `应用级备份比登录文件更新，跳过回写 uid=${appUid.slice(0, 8)}…`);
      } else if (!appPrev || !appPrev.equals(appRaw)) {
        atomicWrite(appFile, appRaw, 0o600);
        log('pool', `应用级备份 uid=${appUid.slice(0, 8)}… ${appRaw.length}B`);
        appSaved = true;
      }
      touchMeta(appUid, { hasAppAuth: true, lastAppSeen: Date.now() });
    }
  } catch (e) { log('pool', `应用级备份失败: ${e.message}`); }
  if (!uid && !appUid) { log('pool', `备份跳过：登录文件无明文 uid（${reason}）`); return null; }
  return { uid: uid || appUid, changed: extChanged || appSaved, appSaved };
}

function touchMeta(uid, patch) {
  const meta = metaRead();
  meta.accounts = meta.accounts || {};
  const cur = meta.accounts[uid] || { uid, rawUid: uid };
  meta.accounts[uid] = Object.assign({}, cur, patch);
  metaWrite(meta);
}

// 账号列表（基于备份目录 + meta；current 标记）
function listAccounts() {
  const meta = metaRead();
  const current = readCurrent();
  const out = [];
  // 号池 = 扩展层备份（accounts/）∪ 应用级备份（appauth/）：5.14+ 官方 UI 登录迁到 ~/.workbuddy/auth，
  // 只有应用级备份的账号也必须可见、可切换（两个令牌域分别保存，不混写）。
  const uids = new Set();
  for (const dir of [ACCOUNTS_DIR, APPAUTH_DIR]) {
    let files = [];
    try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.info')); } catch (_) {}
    for (const f of files) uids.add(f.slice(0, -5));
  }
  for (const uid of uids) {
    const extPath = path.join(ACCOUNTS_DIR, `${uid}.info`);
    const appPath = path.join(APPAUTH_DIR, `${uid}.info`);
    const hasExtAuth = fs.existsSync(extPath);
    const hasAppAuth = fs.existsSync(appPath);
    const d = parseAuth(hasAppAuth ? appPath : extPath);
    const m = (meta.accounts || {})[uid] || {};
    out.push({
      id: uid,
      uid,
      nickname: nicknameFrom(d, uid, meta),
      uin: (d && d.account && d.account.uin) || m.uin || '',
      note: typeof m.note === 'string' ? m.note : '',
      firstSeen: m.firstSeen || null,
      lastSeen: m.lastSeen || null,
      isCurrent: !!(current && current.uid === uid),
      enabled: m.disabled !== true,
      sticky: m.sticky === true,
      skipTasks: m.skipTasks === true,
      group: typeof m.group === 'string' ? m.group : '',
      hasExtAuth,
      hasAppAuth,
    });
  }
  // meta 里有而文件缺失的账号标记 missing（旧数据异常时不隐藏）
  for (const [uid, m] of Object.entries(meta.accounts || {})) {
    if (out.some((a) => a.uid === uid)) continue;
    out.push({ id: uid, uid, nickname: displayName(uid, meta), uin: m.uin || '', note: typeof m.note === 'string' ? m.note : '', firstSeen: m.firstSeen || null, lastSeen: m.lastSeen || null, isCurrent: !!(current && current.uid === uid), missing: true, enabled: m.disabled !== true, sticky: m.sticky === true, skipTasks: m.skipTasks === true, group: typeof m.group === 'string' ? m.group : '' });
  }
  out.sort((a, b) => (b.isCurrent - a.isCurrent) || (b.lastSeen || 0) - (a.lastSeen || 0));
  return out;
}

// 切换：把目标备份原字节写回官方登录位；清理登出标记；随后由调用方刷新页面使生效。
// 防误写：目标备份必须有明文 uid 且与文件名一致（同原版 switchTo 的 identity 校验）。
function switchAccount(id) {
  if (!/^[A-Za-z0-9_.-]{1,128}$/.test(String(id || ''))) return { ok: false, error: '账号 id 无效' };
  const file = path.join(ACCOUNTS_DIR, `${String(id)}.info`);
  const appSrc = path.join(APPAUTH_DIR, `${String(id)}.info`);
  const raw = (() => { try { return fs.readFileSync(file); } catch (_) { return null; } })();
  const appRaw = (() => { try { return fs.readFileSync(appSrc); } catch (_) { return null; } })();
  if (!raw && !appRaw) return { ok: false, error: '该账号没有本地备份' };
  const d = parseAuth(raw ? file : appSrc);
  const uid = d && d.account && d.account.uid;
  if (!uid || uid !== id) return { ok: false, error: '备份身份校验失败，拒绝写入' };
  const current = readCurrent();
  if (current && current.uid === uid) return { ok: true, switched: false, reason: 'already-current', uid };

  const stale = [];
  for (const suffix of ['.logout-origin.json']) {
    const p = AUTH_FILE + suffix;
    try { fs.unlinkSync(p); stale.push(path.basename(p)); } catch (_) {}
  }
  // 先备份当前（保证可切回），再原子写入目标（仅写目标实际拥有的令牌域，避免跨账号混写）
  backupCurrent('switch-before');
  if (raw) atomicWrite(AUTH_FILE, raw, 0o600);
  // 应用级存储：目标有应用级备份才写（5.14+ UI 身份真源）；没有则标记 credentials-only。
  // 同时写 dev 与非 dev 两个变体（客户端可能以任一模式启动：本工具拉起的是 dev 模式）。
  let hasAppAuth = false;
  if (appRaw) {
    for (const target of APP_AUTH_VARIANTS) {
      atomicWrite(target, appRaw, 0o600);
    }
    hasAppAuth = true;
  }
  touchMeta(uid, { lastSwitchAt: Date.now() });
  log('pool', `切换写入完成 uid=${uid.slice(0, 8)}…${hasAppAuth ? (raw ? '（含应用级）' : '（仅应用级）') : '（仅扩展层）'}${stale.length ? `（清理 ${stale.join(',')}）` : ''}`);
  return { ok: true, switched: true, uid, nickname: displayName(uid, metaRead()), hasAppAuth, hasExtAuth: !!raw };
}

// 账号池字段持久化（enabled/sticky 面板开关）
function setAccountFlags(uid, patch) {
  const cur = metaRead().accounts[uid] || {};
  touchMeta(uid, patch);
  return { ok: true, uid, ...patch };
}

// 目标账号的简要快照（供 accountSnapshot 导航；只取明文字段，不含任何令牌）
function readBackupAccountBrief(uid) {
  let d = parseAuth(path.join(ACCOUNTS_DIR, `${String(uid)}.info`));
  if (!d || !d.account) d = parseAuth(path.join(APPAUTH_DIR, `${String(uid)}.info`));
  if (!d || !d.account) return null;
  const a = d.account;
  return {
    uid: a.uid,
    nickname: nicknameFrom(d, uid, metaRead()),
    uin: a.uin || '',
    type: a.type || 'personal',
    editionType: a.editionType || 'free',
    isPro: a.isPro === true || a.isPro === 'True',
    isAdmin: a.isAdmin === true || a.isAdmin === 'True',
    enterpriseId: a.enterpriseId || '',
  };
}

// 已有应用级备份（appauth/）的账号：OAuth 新令牌同步写回，保留其自身模板/域名，
// 仅以应用级信封重加密 accessToken/refreshToken（keyring 优先读 appauth，否则重登后仍用旧令牌）。
// 备份字段非信封（明文/旧格式）时，回退用同域的应用级信封模板重加密，绝不明文降级；
// 无模板可用时明确告警，避免「扩展层已更新、应用级仍是旧令牌」导致每轮巡检 401。
function syncAppAuthTokens(uid, tokens) {
  const appFile = path.join(APPAUTH_DIR, `${String(uid)}.info`);
  if (!fs.existsSync(appFile)) return false;
  const k = require('./keyring.js');
  let json; try { json = JSON.parse(fs.readFileSync(appFile, 'utf8')); } catch (_) { return false; }
  if (!json || !json.auth) return false;
  const fail = (reason) => {
    log('pool', `应用级凭据同步失败 uid=${String(uid).slice(0, 8)}…: ${reason}（需在该账号客户端重新登录）`);
    return false;
  };
  const key = k.staticKey();
  const ownEnv = (field) => {
    const v = json.auth[field];
    return k.isEnvelope(v) ? k.envelopeOf(v) : null;
  };
  let officialEnv = null;
  for (const file of [APP_AUTH_FILE, ...pp.appAuthVariants()]) {
    try {
      const t = JSON.parse(fs.readFileSync(file, 'utf8'));
      const a = t && t.auth;
      officialEnv = k.isEnvelope(a && a.accessToken) ? k.envelopeOf(a.accessToken)
        : k.isEnvelope(a && a.refreshToken) ? k.envelopeOf(a.refreshToken) : null;
      if (officialEnv) break;
    } catch (_) {}
  }
  const templateFor = (field) => ownEnv(field) || ownEnv(field === 'accessToken' ? 'refreshToken' : 'accessToken') || officialEnv;
  const sealIntoField = (field, plain) => {
    if (!plain) return false;
    const tmpl = templateFor(field);
    if (!tmpl) return false; // 绝不明文降级
    const sealed = k.sealValue(plain, tmpl, key);
    const cur = json.auth[field];
    if (k.isEnvelope(cur)) cur.envelope = sealed.envelope;
    else json.auth[field] = sealed;
    return true;
  };
  if (!sealIntoField('accessToken', tokens.accessToken)) return fail('应用级备份与官方登录文件均无信封模板');
  if (tokens.refreshToken && !sealIntoField('refreshToken', tokens.refreshToken)) return fail('refreshToken 无信封模板');
  if (tokens.lastRefreshTime) json.auth.lastRefreshTime = String(tokens.lastRefreshTime);
  if (tokens.expiresAt) json.auth.expiresAt = String(tokens.expiresAt);
  if (tokens.refreshExpiresAt) json.auth.refreshExpiresAt = String(tokens.refreshExpiresAt);
  atomicWrite(appFile, JSON.stringify(json, null, 2), 0o600);
  log('pool', `应用级凭据已同步 uid=${String(uid).slice(0, 8)}…`);
  return true;
}

// 外部来源账号落池（OAuth 无感登录）：uid + 展示名 + 完整信封字节 → accounts/<uid>.info
// tokens（可选）：明文令牌与过期时间，用于同步更新该账号已有的应用级备份
function saveExternalAccount(uid, nickname, raw, tokens) {
  try {
    const file = path.join(ACCOUNTS_DIR, `${String(uid)}.info`);
    const prev = (() => { try { return fs.readFileSync(file); } catch (_) { return null; } })();
    if (!prev || !prev.equals(raw)) atomicWrite(file, raw, 0o600);
    if (tokens && tokens.accessToken) {
      try { syncAppAuthTokens(uid, tokens); } catch (e) { log('pool', `应用级凭据同步失败: ${e.message}`); }
    }
    touchMeta(uid, { nickname: nickname || undefined, firstSeen: (metaRead().accounts[uid] || {}).firstSeen || Date.now(), lastSeen: Date.now(), source: 'oauth' });
    log('pool', `外部账号入池 uid=${String(uid).slice(0, 8)}… ${raw.length}B`);
    return true;
  } catch (e) { log('pool', `外部账号入池失败: ${e.message}`); return false; }
}

// 监听官方登录目录变化 → 触发备份（登录/切号/令牌刷新都会落文件）
function startWatching(scheduleBackup) {
  let timer = null;
  const schedule = (why) => {
    if (timer) return;
    timer = setTimeout(() => { timer = null; scheduleBackup(why); }, 1500);
  };
    // 同时监听扩展层目录与应用级登录目录（~/.workbuddy/auth）：5.14+ UI 登录迁到后者，
    // 只监听扩展层会导致应用级新账号永不入池。
    for (const dir of [extensionAuth, APP_AUTH_DIR]) {
      try {
        fs.watch(dir, { persistent: true }, (_ev, file) => {
          // 覆盖全部 profile 的登录文件变体（workbuddy-desktop.info / -ai / codebuddy-desktop 等）
          if (file && /\.info/.test(String(file))) schedule('auth-watch');
        });
      } catch (e) { log('pool', `fs.watch 失败（${path.basename(dir)}）：${e.message}（已降级为轮询）`); }
    }
  // 兜底轮询（watch 丢失事件时仍能捕获）
  setInterval(() => schedule('poll'), 60_000);
  return schedule;
}

// 删除账号（防复活语义）：拒绝删除当前账号；默认进回收站（可恢复），toTrash:false 才永久删除。
// 保留血缘中已复制副本的记录——副本属目标账号。
function deleteAccount(id, { toTrash = true } = {}) {
  if (!/^[A-Za-z0-9_.-]{1,128}$/.test(String(id || ''))) return { ok: false, error: '账号 id 无效' };
  const current = readCurrent();
  if (current && current.uid === id) return { ok: false, error: '不能删除当前登录账号（请先切换到其他账号）' };
  const meta = metaRead();
  const entry = meta.accounts && meta.accounts[id] ? meta.accounts[id] : null;
  const files = [path.join(ACCOUNTS_DIR, `${id}.info`), path.join(APPAUTH_DIR, `${id}.info`)].filter((f) => fs.existsSync(f));
  if (!files.length && !entry) return { ok: false, error: '账号不存在或已删除' };
  if (toTrash && files.length) {
    const r = require('./trash.js').put('account', files, { label: displayName(id, meta), metaEntries: entry ? { [id]: entry } : null });
    if (!r.ok) return r;
    if (entry) { delete meta.accounts[id]; metaWrite(meta); }
    log('pool', `账号已移入回收站 uid=${String(id).slice(0, 8)}…（${r.id}）`);
    return { ok: true, trashed: r.id, removed: files.length };
  }
  const removed = [];
  for (const f of files) { try { fs.unlinkSync(f); removed.push(path.basename(f)); } catch (_) {} }
  if (entry) { delete meta.accounts[id]; metaWrite(meta); }
  log('pool', `账号已永久删除 uid=${String(id).slice(0, 8)}…（${removed.length} 个文件）`);
  return { ok: true, removed };
}

module.exports = { ACCOUNTS_DIR, APPAUTH_DIR, APP_AUTH_DIR, APP_AUTH_NAME, APP_AUTH_FILE, readCurrent, backupCurrent, listAccounts, switchAccount, deleteAccount, readBackupAccountBrief, saveExternalAccount, syncAppAuthTokens, setAccountFlags, startWatching, displayName, nicknameFrom, metaRead, metaWrite };
