'use strict';
// persona.js —— 账号个性化（IDENTITY / USER / SOUL / MEMORY / workspace-state）跟随切换。
// 背景：旧版客户端所有账号共用 ~/.workbuddy 根下的同一套个性化文件；切号后人格/记忆串号。
// 做法（纯文件，零注入）：
//   - 跟随模式（默认关）：切换前把「离开账号」当前个性化文件快照到 DATA_DIR/persona/<uid>/；
//                        切换后把「目标账号」快照写回其个性化目录（无快照则保留现状不动）。
//   - 新版客户端已按账号隔离目录（~/.workbuddy/user-<uid>-personal）时无需复制，自动跳过。
// 安全边界：拒绝符号链接与超大文件；写入前整份备份（DATA_DIR/persona-backups）；接口只回文件名/大小，不回内容。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DATA_DIR, WB_ROOT_FALLBACK, atomicWrite, readJson, log } = require('./core.js');

// 解析可信根（容忍 /tmp → /private/tmp 这类系统级链接；只校验根以内的路径分量）
function realRoot(root) {
  let cur = path.resolve(root);
  const missing = [];
  for (;;) {
    try { return path.join(fs.realpathSync(cur), ...missing); }
    catch (e) { const parent = path.dirname(cur); if (e.code !== 'ENOENT' || parent === cur) return path.resolve(root); missing.unshift(path.basename(cur)); cur = parent; }
  }
}
const WB_ROOT = realRoot(process.env.WD_WB_ROOT || WB_ROOT_FALLBACK);
const PERSONA_FILES = ['IDENTITY.md', 'USER.md', 'SOUL.md', 'MEMORY.md', 'BOOTSTRAP.md', 'workspace-state.json'];
const MAX_FILE_SIZE = 20 * 1024 * 1024;
const STORE_DIR = path.join(DATA_DIR, 'persona');
const BACKUP_DIR = path.join(DATA_DIR, 'persona-backups');
const SETTINGS_FILE = path.join(DATA_DIR, 'persona.json');

function settingsRead() { return { follow: false, activeUid: null, ...(readJson(SETTINGS_FILE, {}) || {}) }; }
function settingsWrite(patch) { const next = { ...settingsRead(), ...patch }; atomicWrite(SETTINGS_FILE, JSON.stringify(next, null, 2), 0o600); return next; }
function validUid(uid) { return typeof uid === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(uid); }

// 布局：新客户端按账号隔离（user-<uid>-personal）；旧布局为账号共用根目录
function layout() {
  try {
    const marker = path.join(WB_ROOT, 'storage', 'device', 'global', 'user-data-migration.json');
    if (fs.existsSync(marker)) {
      const j = JSON.parse(fs.readFileSync(marker, 'utf8'));
      if (j && j.migrationItems && j.migrationItems.persona) return 'scoped';
    }
  } catch (_) {}
  try {
    if (fs.readdirSync(WB_ROOT).some((n) => /^user-[A-Za-z0-9_-]{1,128}-personal$/.test(n) && fs.lstatSync(path.join(WB_ROOT, n)).isDirectory())) return 'scoped';
  } catch (_) {}
  return 'legacy';
}

// 只检查 WB_ROOT 以内的分量（根之外的系统链接如 /tmp 不视为风险）
function rejectSymlinkChain(file) {
  const resolved = path.resolve(file);
  if (resolved !== WB_ROOT && !resolved.startsWith(WB_ROOT + path.sep)) throw new Error('个性化路径越出根目录');
  let cursor = resolved;
  for (;;) {
    try { if (fs.lstatSync(cursor).isSymbolicLink()) throw new Error('个性化路径包含符号链接'); }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (cursor === WB_ROOT) break;
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
}

function personaDir(uid) {
  if (!validUid(uid)) throw new Error('账号格式无效');
  return layout() === 'scoped' ? path.join(WB_ROOT, `user-${uid}-personal`) : WB_ROOT;
}

// 读取某目录下的个性化文件（只读存在的普通文件）
function snapshot(dir) {
  rejectSymlinkChain(dir);
  const files = {};
  for (const name of PERSONA_FILES) {
    const file = path.join(dir, name);
    rejectSymlinkChain(file);
    try {
      const st = fs.lstatSync(file);
      if (!st.isFile()) throw new Error('个性化文件必须是普通文件: ' + name);
      if (st.size > MAX_FILE_SIZE) throw new Error('个性化文件过大: ' + name);
      files[name] = { text: fs.readFileSync(file, 'utf8'), mode: st.mode & 0o777, mtimeMs: st.mtimeMs };
    } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
  return files;
}

function hashFiles(files) {
  return crypto.createHash('sha256').update(JSON.stringify(Object.keys(files).sort().map((k) => [k, files[k].text]))).digest('hex');
}

// 把当前账号的个性化文件快照到自有存储
function capture(uid) {
  if (!validUid(uid)) return { ok: false, error: '账号格式无效' };
  try {
    const dir = personaDir(uid);
    const files = snapshot(dir);
    const names = Object.keys(files);
    if (!names.length) return { ok: false, error: '该账号当前没有个性化文件可保存' };
    const store = path.join(STORE_DIR, uid);
    fs.mkdirSync(store, { recursive: true, mode: 0o700 });
    for (const name of names) atomicWrite(path.join(store, name), files[name].text, 0o600);
    const meta = { uid, capturedAt: Date.now(), dir, layout: layout(), files: names.map((n) => ({ name: n, size: Buffer.byteLength(files[n].text), mtimeMs: files[n].mtimeMs || null })), hash: hashFiles(files) };
    atomicWrite(path.join(store, 'meta.json'), JSON.stringify(meta, null, 2), 0o600);
    log('persona', `个性化快照 uid=${uid.slice(0, 8)}… ${names.length} 个文件`);
    return { ok: true, uid, files: names, hash: meta.hash };
  } catch (e) { return { ok: false, error: e.message }; }
}

function storedSnapshot(uid) {
  if (!validUid(uid)) return null;
  const store = path.join(STORE_DIR, uid);
  const meta = readJson(path.join(store, 'meta.json'), null);
  if (!meta) return null;
  const files = {};
  for (const f of meta.files || []) {
    try { files[f.name] = fs.readFileSync(path.join(store, f.name), 'utf8'); } catch (_) {}
  }
  return { meta, files };
}

// 把台账里的快照写回该账号的个性化目录（写前先备份目标现状）
function apply(uid, { onlyIfEmpty = false } = {}) {
  if (!validUid(uid)) return { ok: false, error: '账号格式无效' };
  const snap = storedSnapshot(uid);
  if (!snap) return { ok: false, error: '该账号没有已保存的个性化快照' };
  try {
    const dir = personaDir(uid);
    rejectSymlinkChain(dir);
    const current = snapshot(dir);
    const curNames = Object.keys(current);
    // onlyIfEmpty：目标已有初始化完成的人格时不覆盖（避免覆盖用户在该账号里的新进度）
    const initialized = !!current['workspace-state.json'] && /onboardingCompletedAt/.test(current['workspace-state.json'].text);
    if (onlyIfEmpty && (initialized || curNames.some((n) => n !== 'workspace-state.json' && current[n].text.trim()))) {
      return { ok: true, skipped: true, reason: '目标账号已有自己的个性化内容' };
    }
    // 备份现状
    if (curNames.length) {
      const bdir = path.join(BACKUP_DIR, uid, String(Date.now()));
      fs.mkdirSync(bdir, { recursive: true, mode: 0o700 });
      for (const n of curNames) fs.writeFileSync(path.join(bdir, n), current[n].text, { mode: 0o600 });
    }
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const applied = [];
    for (const [name, text] of Object.entries(snap.files)) {
      if (!PERSONA_FILES.includes(name)) continue;
      const file = path.join(dir, name);
      rejectSymlinkChain(file);
      atomicWrite(file, text, 0o600);
      applied.push(name);
    }
    log('persona', `个性化写回 uid=${uid.slice(0, 8)}… ${applied.length} 个文件`);
    return { ok: true, uid, applied };
  } catch (e) { return { ok: false, error: e.message }; }
}

// 切换钩子：离开账号 capture → 目标账号 apply（仅跟随模式 + 旧布局）
function onSwitch(fromUid, toUid) {
  const st = settingsRead();
  if (!st.follow) return { ok: true, skipped: true, reason: '未开启跟随' };
  if (layout() === 'scoped') return { ok: true, skipped: true, reason: '客户端已按账号隔离个性化目录' };
  const out = { ok: true, captured: null, applied: null };
  if (fromUid && validUid(fromUid)) {
    // 离开前根目录是离开账号的内容 → 保存
    out.captured = capture(fromUid);
  }
  if (toUid && validUid(toUid)) {
    const has = storedSnapshot(toUid);
    if (has) out.applied = apply(toUid);
    else out.applied = { ok: true, skipped: true, reason: '目标账号暂无快照（首次使用保持现状）' };
    settingsWrite({ activeUid: toUid });
  }
  return out;
}

// 概览（不暴露文件内容）
function info() {
  const st = settingsRead();
  let dirs = [];
  try {
    dirs = fs.existsSync(STORE_DIR) ? fs.readdirSync(STORE_DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name) : [];
  } catch (_) {}
  const snapshots = [];
  for (const uid of dirs) {
    const snap = storedSnapshot(uid);
    if (!snap) continue;
    snapshots.push({ uid, capturedAt: snap.meta.capturedAt, layout: snap.meta.layout, files: (snap.meta.files || []).map((f) => ({ name: f.name, size: f.size })) });
  }
  const backups = [];
  try {
    for (const uid of fs.existsSync(BACKUP_DIR) ? fs.readdirSync(BACKUP_DIR) : []) {
      for (const ts of fs.readdirSync(path.join(BACKUP_DIR, uid))) backups.push({ uid, at: Number(ts) || null });
    }
  } catch (_) {}
  backups.sort((a, b) => (b.at || 0) - (a.at || 0));
  return { layout: layout(), follow: st.follow === true, activeUid: st.activeUid || null, snapshots, backups: backups.slice(0, 20) };
}

module.exports = { PERSONA_FILES, layout, personaDir, capture, apply, onSwitch, info, settingsRead, settingsWrite };
