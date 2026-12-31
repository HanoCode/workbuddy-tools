'use strict';
// updater.js —— 【已弃用的兼容通道】自定义 feed 更新（ed25519 验签 + journal 回滚）。
// 默认更新路径已统一为 release-updater.js（GitHub Releases，/api/release/*）；本模块仅为配置了
// 自定义 feed 的老用户保留，不再新增能力。新增更新需求请只改 release-updater.js。
// updater.js —— 静默自动更新参考实现（清单校验 + SHA-256 + 暂存 + journal 回滚）。
// 流程：check（拉清单）→ download（下载归档，SHA-256 必须匹配）→ 解包暂存（防路径穿越）→ apply（备份旧文件 + 落 journal + 覆盖）→ 重启 daemon → 启动时 finalize 确认新版本；失败可 rollback。
// 清单格式（HTTPS JSON）：
//   { "version":"0.2.0", "url":"https://.../workbuddy-tools-0.2.0.tar.gz", "sha256":"<64hex>", "notes":"...", "files":["daemon","panel","scripts","sbin","package.json"] }
// 安全边界：仅 https（回环地址允许 http 便于本地测试）；无 sha256 拒绝；拒绝绝对路径/.. 条目；默认关闭（autoUpdate=false）。
// 增强：清单/下载必须与 feed 同源（同主机）；配置 ed25519 公钥(pubkey)后清单必须携带 sig 验签；apply 前对暂存 JS 做 node --check 预检。
// 生效条件：更新的是代码文件，需重启 daemon（scripts/stop.sh + 重新启动）；运行中进程内存代码不会被热替换。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { DATA_DIR, atomicWrite, readJson, log } = require('./core.js');

const REPO = path.resolve(__dirname, '..');
const UPDATES_DIR = path.join(DATA_DIR, 'updates');
const CONFIG_FILE = path.join(DATA_DIR, 'updater.json');
const JOURNAL = path.join(UPDATES_DIR, 'journal.json');
const STAGED = path.join(UPDATES_DIR, 'staged.json');
const DEFAULT_FILES = ['daemon', 'panel', 'scripts', 'sbin', 'package.json', 'README.md'];
const MAX_ARCHIVE_BYTES = 100 * 1024 * 1024;

function config() { return { feed: '', autoUpdate: false, pubkey: '', ...(readJson(CONFIG_FILE, {}) || {}) }; }
function setConfig(patch) {
  const next = { ...config(), ...(patch || {}) };
  next.feed = next.feed == null ? '' : String(next.feed); // feed:null 不再抛 TypeError（next.feed.length）
  if (next.feed && !/^https:\/\//i.test(next.feed)) return { ok: false, error: '更新清单必须是 HTTPS 地址' };
  if (next.feed.length > 500) return { ok: false, error: 'feed 过长' };
  if (next.pubkey) {
    try {
      const k = crypto.createPublicKey(String(next.pubkey));
      if (k.asymmetricKeyType !== 'ed25519') return { ok: false, error: 'pubkey 必须是 ed25519 公钥（PEM）' };
    } catch (e) { return { ok: false, error: 'pubkey 无效：' + e.message }; }
  }
  next.autoUpdate = next.autoUpdate === true;
  next.pubkey = String(next.pubkey || '');
  atomicWrite(CONFIG_FILE, JSON.stringify(next, null, 2), 0o600);
  return { ok: true, config: next };
}
function sameHost(a, b) { try { return new URL(a).host.toLowerCase() === new URL(b).host.toLowerCase(); } catch (_) { return false; } }
function manifestPayload(m) { return `${m.version}\n${m.url}\n${m.sha256}\n${(m.files || []).join(',')}`; }
function verifyManifestSig(m, sig, pubkey) {
  try {
    const key = crypto.createPublicKey(String(pubkey));
    const ok = crypto.verify(null, Buffer.from(manifestPayload(m), 'utf8'), key, Buffer.from(String(sig), 'base64'));
    return ok === true;
  } catch (_) { return false; }
}

function currentVersion() {
  try { return require('../package.json').version || '0.0.0'; } catch (_) { return '0.0.0'; }
}
function cmpSemver(a, b) {
  const split = (s) => {
    const m = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+]([0-9A-Za-z.-]+))?$/.exec(String(s || '').trim());
    return m ? [Number(m[1]), Number(m[2]), Number(m[3]), m[4] || null] : [0, 0, 0, null];
  };
  const pa = split(a), pb = split(b);
  for (let i = 0; i < 3; i++) { if (pa[i] !== pb[i]) return pa[i] - pb[i]; }
  // 预发布（1.0.0-beta）小于同号正式版（1.0.0），不再视为相等
  if (pa[3] === pb[3]) return 0;
  if (pa[3] === null) return 1;
  if (pb[3] === null) return -1;
  return String(pa[3]).localeCompare(String(pb[3]));
}

async function fetchManifest(feed) {
  feed = String(feed || config().feed || '');
  if (!/^https:\/\//i.test(feed)) throw new Error('未配置 HTTPS 更新清单地址');
  const r = await fetch(feed, { headers: { Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error('拉取更新清单失败: HTTP ' + r.status);
  const j = await r.json();
  if (!j || typeof j.version !== 'string' || !/^[0-9]+(\.[0-9]+){1,3}([-+][0-9A-Za-z.-]+)?$/.test(j.version)) throw new Error('清单 version 无效');
  if (!/^https:\/\//i.test(String(j.url || ''))) throw new Error('清单 url 必须为 HTTPS');
  if (!/^[0-9a-f]{64}$/i.test(String(j.sha256 || ''))) throw new Error('清单缺少有效 sha256');
  const files = Array.isArray(j.files) && j.files.length ? j.files : DEFAULT_FILES;
  for (const f of files) if (!/^[A-Za-z0-9._\/-]+$/.test(f) || f.startsWith('/') || f.includes('..')) throw new Error('清单 files 含非法路径');
  // 下载地址必须与清单同源（禁跨域，防清单被替换后指向第三方主机）
  if (!sameHost(feed, j.url)) throw new Error('清单 url 必须与 feed 同源（' + new URL(feed).host + '）');
  const m = { version: j.version, url: j.url, sha256: String(j.sha256).toLowerCase(), notes: String(j.notes || '').slice(0, 500), files };
  const pk = config().pubkey;
  if (pk) {
    if (!j.sig) throw new Error('已配置更新验签公钥，但清单缺少 sig');
    if (!verifyManifestSig(m, j.sig, pk)) throw new Error('清单签名校验失败（拒绝）');
  }
  return m;
}

async function check({ feed } = {}) {
  try {
    const m = await fetchManifest(feed);
    const cur = currentVersion();
    return { ok: true, current: cur, latest: m.version, available: cmpSemver(m.version, cur) > 0, manifest: m, staged: readJson(STAGED, null) };
  } catch (e) { return { ok: false, error: e.message, current: currentVersion() }; }
}

function sha256File(file) {
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try { const buf = Buffer.alloc(1024 * 1024); let n; while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n)); }
  finally { fs.closeSync(fd); }
  return h.digest('hex');
}

async function download({ feed } = {}) {
  let m;
  try { m = await fetchManifest(feed); } catch (e) { return { ok: false, error: e.message }; }
  if (cmpSemver(m.version, currentVersion()) <= 0) return { ok: false, error: '已是最新版本' };
  const dir = path.join(UPDATES_DIR, m.version);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const archive = path.join(dir, path.basename(new URL(m.url).pathname) || 'pkg.tgz');
  try {
    const r = await fetch(m.url, { redirect: 'error', signal: AbortSignal.timeout(120000) });
    if (!r.ok) return { ok: false, error: '下载失败: HTTP ' + r.status };
    const len = Number(r.headers.get('content-length') || 0);
    if (len > MAX_ARCHIVE_BYTES) return { ok: false, error: '归档过大' };
    const chunks = []; let size = 0;
    for await (const chunk of r.body) { size += chunk.length; if (size > MAX_ARCHIVE_BYTES) return { ok: false, error: '归档超过上限' }; chunks.push(chunk); }
    fs.writeFileSync(archive, Buffer.concat(chunks), { mode: 0o600 });
    const actual = sha256File(archive);
    if (actual !== m.sha256) { try { fs.unlinkSync(archive); } catch (_) {} return { ok: false, error: 'SHA-256 校验失败（拒绝安装）' }; }
    const stageDir = path.join(dir, 'stage');
    fs.rmSync(stageDir, { recursive: true, force: true }); fs.mkdirSync(stageDir, { recursive: true, mode: 0o700 });
    // 防路径穿越检查 + 解包
    // Windows Git Bash 的 tar 会把含盘符的归档路径误判为远程 shell，改用 cwd + 相对文件名
    const archiveDir = path.dirname(archive);
    const archiveBase = path.basename(archive);
    const entries = execFileSync('tar', ['-tzf', archiveBase], { cwd: archiveDir, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, windowsHide: true }).split('\n').filter(Boolean);
    for (const e of entries) if (e.startsWith('/') || e.split('/').includes('..')) return { ok: false, error: '归档含非法路径: ' + e.slice(0, 60) };
    execFileSync('tar', ['-xzf', archiveBase, '-C', stageDir], { cwd: archiveDir, timeout: 60000, windowsHide: true });
    // 允许归档顶层多包一层目录
    let root = stageDir;
    const top = fs.readdirSync(stageDir);
    if (top.length === 1 && fs.statSync(path.join(stageDir, top[0])).isDirectory() && fs.existsSync(path.join(stageDir, top[0], 'package.json'))) root = path.join(stageDir, top[0]);
    for (const f of m.files) { if (!fs.existsSync(path.join(root, f))) return { ok: false, error: '归档缺少文件: ' + f }; }
    const staged = { version: m.version, sha256: m.sha256, files: m.files, stageRoot: root, dir, at: Date.now() };
    atomicWrite(STAGED, JSON.stringify(staged, null, 2), 0o600);
    log('updater', `更新已下载并校验（v${m.version}）`);
    return { ok: true, staged };
  } catch (e) { return { ok: false, error: e.message }; }
}

function copyRecursive(src, dest) {
  const st = fs.lstatSync(src);
  if (st.isSymbolicLink()) throw new Error('拒绝下发符号链接: ' + path.basename(src));
  if (st.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const name of fs.readdirSync(src)) copyRecursive(path.join(src, name), path.join(dest, name));
  } else if (st.isFile()) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
    try { fs.chmodSync(dest, st.mode & 0o777); } catch (_) {} // 保留可执行位（sbin/*.sh 以裸路径调用）
  }
}

// 应用暂存更新：先备份旧文件 → 写 journal → 覆盖。调用方随后重启 daemon。
function apply() {
  const staged = readJson(STAGED, null);
  if (!staged || !staged.stageRoot || !fs.existsSync(staged.stageRoot)) return { ok: false, error: '没有已下载并校验的更新' };
  const verDir = path.join(UPDATES_DIR, staged.version);
  const backupDir = path.join(verDir, 'backup');
  const journalFile = JOURNAL;
  try {
    // 预检：暂存的 JS 必须通过语法检查，坏包不覆盖现有代码。
    // 清单条目多为目录（daemon/panel/...）：递归收集其中全部 .js/.cjs 逐个 --check
    // （原实现只匹配带 .js 后缀的清单条目本身，默认清单下一份 JS 都检查不到）
    const jsFiles = [];
    const collect = (p) => {
      const st = fs.lstatSync(p);
      if (st.isSymbolicLink()) return;
      if (st.isDirectory()) { for (const n of fs.readdirSync(p)) collect(path.join(p, n)); }
      else if (st.isFile() && /\.(c?js)$/i.test(p)) jsFiles.push(p);
    };
    for (const f of staged.files) {
      const src = path.join(staged.stageRoot, f);
      if (!fs.existsSync(src)) continue;
      collect(src);
    }
    for (const src of jsFiles) {
      try { execFileSync(process.execPath, ['--check', src], { stdio: 'pipe', timeout: 15000, windowsHide: true }); }
      catch (e) { return { ok: false, error: `预检失败（${path.relative(staged.stageRoot, src)} 语法错误）: ${String((e.stderr || e.message || '')).slice(0, 160)}` }; }
    }
    fs.rmSync(backupDir, { recursive: true, force: true }); fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    const journal = { from: currentVersion(), to: staged.version, at: Date.now(), files: staged.files, backupDir, stageRoot: staged.stageRoot, backuped: [], applied: [] };
    atomicWrite(journalFile, JSON.stringify(journal, null, 2), 0o600);
    for (const f of staged.files) {
      const cur = path.join(REPO, f);
      if (fs.existsSync(cur)) { copyRecursive(cur, path.join(backupDir, f)); journal.backuped.push(f); atomicWrite(journalFile, JSON.stringify(journal, null, 2), 0o600); }
    }
    for (const f of staged.files) {
      copyRecursive(path.join(staged.stageRoot, f), path.join(REPO, f));
      journal.applied.push(f); atomicWrite(journalFile, JSON.stringify(journal, null, 2), 0o600);
    }
    try { fs.unlinkSync(STAGED); } catch (_) {}
    log('updater', `更新已应用到 v${staged.version}，重启 daemon 后生效`);
    return { ok: true, version: staged.version, restartRequired: true, note: '请重启 daemon（scripts/stop.sh 后重新启动）以加载新版本' };
  } catch (e) {
    log('updater', `应用失败，自动回滚: ${e.message}`);
    const r = rollback();
    return { ok: false, error: e.message, rolledBack: r.ok };
  }
}

function rollback() {
  const j = readJson(JOURNAL, null);
  if (!j) return { ok: false, error: '没有可回滚的更新记录' };
  try {
    for (const f of j.backuped || []) copyRecursive(path.join(j.backupDir, f), path.join(REPO, f));
    // 新版本新增、旧版本不存在的文件：删除本次应用的、在备份里不存在的条目
    for (const f of j.applied || []) {
      if ((j.backuped || []).includes(f)) continue;
      const p = path.join(REPO, f);
      try { fs.rmSync(p, { recursive: true, force: true }); } catch (_) {}
    }
    fs.unlinkSync(JOURNAL);
    log('updater', `已回滚到 v${j.from}`);
    return { ok: true, restored: j.from };
  } catch (e) { return { ok: false, error: e.message }; }
}

// 启动时调用：新版本进程跑起来了 → journal 标记成功并清理
function finalizeOnBoot() {
  const j = readJson(JOURNAL, null);
  if (!j) return null;
  if (String(j.to) === String(currentVersion())) {
    try { fs.unlinkSync(JOURNAL); } catch (_) {}
    log('updater', `更新确认成功 v${j.from} → v${j.to}`);
    return { confirmed: true, from: j.from, to: j.to };
  }
  return { pending: true, from: j.from, to: j.to };
}

function status() {
  const c = config();
  return {
    ok: true, current: currentVersion(), feed: c.feed || null, autoUpdate: c.autoUpdate === true,
    staged: readJson(STAGED, null), journal: readJson(JOURNAL, null),
    versions: (() => { try { return fs.readdirSync(UPDATES_DIR).filter((x) => /^\d/.test(x)); } catch (_) { return []; } })(),
  };
}

module.exports = { status, check, download, apply, rollback, finalizeOnBoot, config, setConfig, currentVersion };
