'use strict';
// release-updater.js —— GitHub Releases 在线更新（整包：macOS .app/dmg、Windows/Linux zip）。
// 检测：GET /repos/<slug>/releases/latest（直连失败时经白名单加速源），30 分钟缓存，daemon 定时 30 分钟复查。
// 应用：下载当前平台资产 → SHA-256 校验（同名 .sha256 伴生资产 → asset.digest，缺失即拒绝）→
//       把 scripts/apply-update.{sh,ps1,vbs} 复制到 <DATA_DIR>/updates/release/run/ 并 detached 启动 →
//       daemon 退出；外部脚本负责等停、备份、替换、重启与失败回滚。
// 安全边界：版本号与资产 URL 只取自官方 API；加速源只做传输，不改校验口径（SHA-256 仍按 GitHub 提供值比对）；
//          校验失败拒绝替换；含 .git 的开发仓库目录拒绝自更新。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { DATA_DIR, atomicWrite, readJson, log } = require('./core.js');

const REPO_DIR = path.resolve(__dirname, '..');
const DIR = path.join(DATA_DIR, 'updates', 'release');
const STATE_FILE = path.join(DIR, 'state.json');
const LAST_APPLY = path.join(DIR, 'last-apply.json');
const RUN_DIR = path.join(DIR, 'run');
const DL_DIR = path.join(DIR, 'download');
const CHECK_TTL_MS = 30 * 60 * 1000;
const CHECK_INTERVAL_MS = 30 * 60 * 1000;
const MAX_ASSET_BYTES = 200 * 1024 * 1024;
const DEFAULT_REPO = 'HanoCode/workbuddy-tools';
const DEFAULT_MIRRORS = ['https://gh-proxy.com'];

const phase = { name: 'idle', latest: null, progress: null, error: '' };
let applying = false;
let timer = null;
let bootTimer = null;

function repoSlug() { return String(process.env.WD_UPDATE_REPO || DEFAULT_REPO).trim() || DEFAULT_REPO; }
function mirrors() {
  const raw = process.env.WD_UPDATE_MIRRORS;
  const list = raw == null ? DEFAULT_MIRRORS : String(raw).split(',');
  return list.map((s) => String(s || '').trim().replace(/\/+$/, '')).filter(Boolean);
}
function withMirror(mirror, url) { return String(mirror || '').replace(/\/+$/, '') + '/' + String(url); }
function currentVersion() {
  try { return require('../package.json').version || '0.0.0'; } catch (_) { return '0.0.0'; }
}
function ua() { return 'WorkBuddy-Tools-Updater/' + currentVersion(); }

// semver 比较：返回 <0 / 0 / >0；预发布小于同号正式版
function cmpSemver(a, b) {
  const split = (s) => {
    const m = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+]([0-9A-Za-z.-]+))?$/.exec(String(s || '').trim());
    return m ? [Number(m[1]), Number(m[2]), Number(m[3]), m[4] || null] : [0, 0, 0, null];
  };
  const pa = split(a), pb = split(b);
  for (let i = 0; i < 3; i++) { if (pa[i] !== pb[i]) return pa[i] - pb[i]; }
  if (pa[3] === pb[3]) return 0;
  if (pa[3] === null) return 1;
  if (pb[3] === null) return -1;
  return String(pa[3]).localeCompare(String(pb[3]));
}

function normalizeRelease(j) {
  const tag = String((j && (j.tag_name || j.name)) || '').trim();
  const m = /^v?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)$/.exec(tag);
  if (!m) throw new Error('release 标签无效: ' + tag.slice(0, 40));
  const assets = (Array.isArray(j.assets) ? j.assets : []).map((a) => ({
    name: String((a && a.name) || ''),
    size: Number((a && a.size) || 0) || 0,
    url: String((a && a.browser_download_url) || ''),
    digest: String((a && a.digest) || ''),
  })).filter((a) => a.name && /^https:\/\//i.test(a.url));
  return {
    version: m[1],
    tag,
    notes: String((j && j.body) || '').slice(0, 4000),
    publishedAt: (j && j.published_at) || null,
    htmlUrl: String((j && j.html_url) || ''),
    assets,
  };
}

// 按平台/形态挑资产：mac 在 .app 内用 dmg（整包），其余用 zip；
// win 常规目录自更新固定 -win64.zip（解压替换），form='setup' 时选 -win64-setup.exe 安装程序；linux 固定 -linux.zip
function pickAsset(release, opts) {
  const platform = (opts && opts.platform) || process.platform;
  const form = (opts && opts.form) || 'dir';
  const suffixes = platform === 'darwin'
    ? (form === 'app' ? ['.dmg', '.zip'] : ['.zip', '.dmg'])
    : (platform === 'win32' ? (form === 'setup' ? ['-win64-setup.exe'] : ['-win64.zip']) : ['-linux.zip']);
  const assets = (release && Array.isArray(release.assets)) ? release.assets : [];
  for (const sfx of suffixes) {
    const hit = assets.find((a) => a && typeof a.name === 'string' &&
      a.name.startsWith('WorkBuddy-Tools-') && a.name.endsWith(sfx) && !a.name.endsWith('.sha256'));
    if (hit) return hit;
  }
  return null;
}

function sha256FromText(text) {
  const m = /(?:^|\s)([0-9a-f]{64})(?:\s|$)/i.exec(String(text || ''));
  return m ? m[1].toLowerCase() : null;
}
function digestToSha(digest) {
  const m = /^sha256:([0-9a-f]{64})$/i.exec(String(digest || '').trim());
  return m ? m[1].toLowerCase() : null;
}

// 运行形态：.app/Contents/Resources/app → app（整包替换 .app）；其余 → dir（目录替换）
function targetInfo() {
  const fwd = REPO_DIR.split(path.sep).join('/');
  const m = /^(.*?\.app)\/Contents\/Resources\/app$/i.exec(fwd);
  if (m && process.platform === 'darwin') return { form: 'app', path: m[1].split('/').join(path.sep), repo: REPO_DIR };
  return { form: 'dir', path: REPO_DIR, repo: REPO_DIR };
}
function isDevRepo() {
  try { return fs.existsSync(path.join(REPO_DIR, '.git')); } catch (_) { return false; }
}

async function fetchJson(url, timeoutMs) {
  const r = await fetch(url, {
    headers: { 'User-Agent': ua(), 'Accept': 'application/vnd.github+json' },
    signal: AbortSignal.timeout(timeoutMs || 12000),
    redirect: 'follow',
  });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}

function releaseAvailable(latest) {
  return !!latest && cmpSemver(latest, currentVersion()) > 0;
}
async function check(opts) {
  const force = !!(opts && opts.force);
  const prev = readJson(STATE_FILE, {}) || {};
  if (!force && prev.checkedAt && Date.now() - Number(prev.checkedAt) < CHECK_TTL_MS) {
    const cur = currentVersion();
    return {
      ok: true, current: cur, latest: prev.latest || null,
      // 缓存里记录的 available 可能来自升级前的旧版本：按当前实际版本重新判定，避免同版本仍提示有更新
      available: releaseAvailable(prev.latest), notes: prev.notes || '', publishedAt: prev.publishedAt || null,
      checkedAt: prev.checkedAt, assets: prev.assets || [], cached: true,
    };
  }
  const apiUrl = `https://api.github.com/repos/${repoSlug()}/releases/latest`;
  let lastErr = '';
  const sources = ['', ...mirrors()];
  for (const m of sources) {
    const url = m ? withMirror(m, apiUrl) : apiUrl;
    try {
      const j = await fetchJson(url, 12000);
      const rel = normalizeRelease(j);
      const cur = currentVersion();
      const available = releaseAvailable(rel.version);
      const next = {
        latest: rel.version, available, notes: rel.notes, publishedAt: rel.publishedAt,
        assets: rel.assets, checkedAt: Date.now(), error: '',
      };
      try { fs.mkdirSync(DIR, { recursive: true, mode: 0o700 }); atomicWrite(STATE_FILE, JSON.stringify(next, null, 2), 0o600); } catch (_) {}
      return { ok: true, current: cur, latest: rel.version, available, notes: rel.notes, publishedAt: rel.publishedAt, checkedAt: next.checkedAt, assets: rel.assets };
    } catch (e) { lastErr = (e && e.message) || 'network error'; }
  }
  try {
    atomicWrite(STATE_FILE, JSON.stringify({ ...prev, error: lastErr, errorAt: Date.now(), checkedAt: prev.checkedAt || 0 }, null, 2), 0o600);
  } catch (_) {}
  return { ok: false, error: '检查更新失败：' + lastErr, current: currentVersion(), latest: prev.latest || null, available: releaseAvailable(prev.latest), checkedAt: prev.checkedAt || 0 };
}

async function expectedSha(asset, assets) {
  const sidecar = (assets || []).find((a) => a.name === asset.name + '.sha256');
  if (sidecar) {
    for (const m of ['', ...mirrors()]) {
      const url = m ? withMirror(m, sidecar.url) : sidecar.url;
      try {
        const r = await fetch(url, { headers: { 'User-Agent': ua() }, signal: AbortSignal.timeout(10000), redirect: 'follow' });
        if (!r.ok) continue;
        const sha = sha256FromText(await r.text());
        if (sha) return sha;
      } catch (_) {}
    }
  }
  return digestToSha(asset.digest);
}

async function downloadToFile(asset, dest) {
  const part = dest + '.part';
  let lastErr = '';
  for (const m of ['', ...mirrors()]) {
    const url = m ? withMirror(m, asset.url) : asset.url;
    try {
      const r = await fetch(url, {
        headers: { 'User-Agent': ua(), 'Accept': 'application/octet-stream' },
        signal: AbortSignal.timeout(180000),
        redirect: 'follow',
      });
      if (!r.ok || !r.body) { lastErr = 'HTTP ' + r.status; continue; }
      const total = Number(r.headers.get('content-length') || 0) || Number(asset.size) || 0;
      const hash = crypto.createHash('sha256');
      let done = 0;
      let over = false;
      const ws = fs.createWriteStream(part, { mode: 0o600 });
      for await (const chunk of r.body) {
        done += chunk.length;
        if (done > MAX_ASSET_BYTES) { over = true; break; }
        hash.update(chunk);
        if (!ws.write(chunk)) await new Promise((res) => ws.once('drain', res));
        if (phase.progress) {
          phase.progress.done = done;
          phase.progress.total = total;
          phase.progress.percent = total ? Math.min(99, Math.round((done / total) * 100)) : 0;
        }
      }
      await new Promise((res) => ws.end(res));
      if (over) { try { fs.unlinkSync(part); } catch (_) {} lastErr = '安装包超过大小上限'; continue; }
      fs.renameSync(part, dest);
      return { ok: true, sha256: hash.digest('hex'), source: m || 'direct', size: done };
    } catch (e) {
      try { fs.unlinkSync(part); } catch (_) {}
      lastErr = (e && e.message) || 'network error';
    }
  }
  return { ok: false, error: lastErr || 'network error' };
}

function prepareScripts() {
  fs.mkdirSync(RUN_DIR, { recursive: true, mode: 0o700 });
  const srcDir = path.join(REPO_DIR, 'scripts');
  if (process.platform === 'win32') {
    const ps1Src = path.join(srcDir, 'apply-update.ps1');
    const vbsSrc = path.join(srcDir, 'apply-update.vbs');
    const ps1 = path.join(RUN_DIR, 'apply-update.ps1');
    const vbs = path.join(RUN_DIR, 'apply-update.vbs');
    // PowerShell 5.1 按 BOM 判定 UTF-8：写入时补 BOM 防止中文日志乱码
    fs.writeFileSync(ps1, '\ufeff' + fs.readFileSync(ps1Src, 'utf8'), { mode: 0o600 });
    fs.copyFileSync(vbsSrc, vbs);
    return { ps1, vbs };
  }
  const shSrc = path.join(srcDir, 'apply-update.sh');
  const sh = path.join(RUN_DIR, 'apply-update.sh');
  fs.copyFileSync(shSrc, sh);
  try { fs.chmodSync(sh, 0o755); } catch (_) {}
  return { sh };
}

function spawnApply(asset, ctx) {
  const port = Number(process.env.WBSWITCH_PORT || 47832);
  if (process.platform === 'win32') {
    const { ps1, vbs } = prepareScripts();
    const args = ['//B', '//Nologo', vbs, LAST_APPLY, ctx.from, ctx.version, ps1, '-Archive', ctx.archive, '-Target', ctx.target, '-Version', ctx.version, '-From', ctx.from, '-Data', DATA_DIR, '-Port', String(port), '-Node', process.execPath];
    const child = spawn('wscript.exe', args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
    return child.pid;
  }
  const { sh } = prepareScripts();
  const args = [sh, '--archive', ctx.archive, '--kind', ctx.kind, '--mode', ctx.form, '--target', ctx.target, '--version', ctx.version, '--from', ctx.from, '--data', DATA_DIR, '--port', String(port), '--node', process.execPath];
  const child = spawn('/bin/bash', args, { detached: true, stdio: 'ignore' });
  child.unref();
  return child.pid;
}

async function apply() {
  if (applying) return { ok: false, busy: true, error: '更新正在进行，请稍候' };
  const t = targetInfo();
  if (t.form === 'dir' && isDevRepo()) return { ok: false, error: '当前是开发仓库目录（含 .git），不支持自更新；请安装发布包后使用' };
  applying = true;
  phase.name = 'checking'; phase.error = ''; phase.progress = null; phase.latest = null;
  try {
    const chk = await check({ force: true });
    if (!chk.ok) { phase.name = 'idle'; return { ok: false, error: chk.error || '检查更新失败' }; }
    if (!chk.available) { phase.name = 'idle'; return { ok: false, error: '已是最新版本 v' + currentVersion() }; }
    phase.latest = chk.latest;
    const asset = pickAsset({ assets: chk.assets || [] }, { platform: process.platform, form: t.form });
    if (!asset) { phase.name = 'idle'; return { ok: false, error: 'v' + chk.latest + ' 没有适配当前平台的安装包' }; }
    if (/\.exe$/i.test(asset.name)) { phase.name = 'idle'; return { ok: false, error: '目录自更新仅支持 zip 资产，请运行 .exe 安装程序升级' }; }
    const sha = await expectedSha(asset, chk.assets || []);
    if (!sha) { phase.name = 'idle'; return { ok: false, error: '发布资产缺少 SHA-256 校验值，已拒绝更新' }; }
    const verDir = path.join(DL_DIR, chk.latest);
    fs.mkdirSync(verDir, { recursive: true, mode: 0o700 });
    const dest = path.join(verDir, path.basename(asset.name));
    phase.name = 'downloading';
    phase.progress = { version: chk.latest, asset: asset.name, done: 0, total: Number(asset.size) || 0, percent: 0 };
    const dl = await downloadToFile(asset, dest);
    if (!dl.ok) { phase.name = 'idle'; return { ok: false, error: '下载安装包失败：' + dl.error }; }
    if (dl.sha256 !== sha) {
      try { fs.unlinkSync(dest); } catch (_) {}
      phase.name = 'idle';
      return { ok: false, error: 'SHA-256 校验失败（安装包损坏或被篡改），已拒绝更新' };
    }
    phase.progress.percent = 100;
    phase.name = 'applying';
    // 先落一条 running 结果：外部脚本（尤其 Windows VBS→PowerShell）若启动失败，面板可据此判定而非无限「正在重启」
    try {
      fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
      atomicWrite(LAST_APPLY, JSON.stringify({ ok: false, status: 'running', from: chk.current, to: chk.latest, at: Date.now(), error: '' }, null, 2), 0o600);
    } catch (_) {}
    const kind = asset.name.endsWith('.dmg') ? 'dmg' : 'zip';
    const pid = spawnApply(asset, { archive: dest, kind, form: t.form, target: t.path, version: chk.latest, from: chk.current });
    log('updater', `已下载并校验 v${chk.latest}（${asset.name}），启动更新脚本 pid=${pid}`);
    return { ok: true, applying: true, version: chk.latest, asset: asset.name, sha256: dl.sha256 };
  } catch (e) {
    phase.name = 'idle';
    return { ok: false, error: (e && e.message) || '更新失败' };
  } finally {
    applying = false;
  }
}

function status() {
  const st = readJson(STATE_FILE, {}) || {};
  const t = targetInfo();
  const dev = t.form === 'dir' && isDevRepo();
  const lastApply = readJson(LAST_APPLY, null);
  const applyError = lastApply && lastApply.ok === false && lastApply.error && lastApply.status !== 'running' ? String(lastApply.error) : '';
  return {
    ok: true, current: currentVersion(), platform: process.platform, form: t.form,
    canApply: !dev, applyBlock: dev ? '当前在开发仓库目录（含 .git），不支持自更新；请安装发布包后使用。' : '',
    latest: st.latest || null, available: releaseAvailable(st.latest),
    notes: String(st.notes || '').slice(0, 4000), publishedAt: st.publishedAt || null,
    checkedAt: Number(st.checkedAt) || 0, checkError: st.error || '',
    phase: phase.name, targetVersion: phase.latest || null, progress: phase.progress || null, error: phase.error || '',
    lastApply, applyError,
  };
}

function start() {
  if (timer) return;
  bootTimer = setTimeout(() => {
    check({}).then((r) => { if (r && r.ok && r.available) log('updater', `发现新版本 v${r.latest}（当前 v${r.current}）`); }).catch(() => {});
  }, 20 * 1000);
  bootTimer.unref?.();
  timer = setInterval(() => { if (phase.name === 'idle') check({}).catch(() => {}); }, CHECK_INTERVAL_MS);
  timer.unref?.();
}
function stop() {
  if (timer) { clearInterval(timer); timer = null; }
  if (bootTimer) { clearTimeout(bootTimer); bootTimer = null; }
}

module.exports = {
  start, stop, status, check, apply, currentVersion, releaseAvailable,
  cmpSemver, normalizeRelease, pickAsset, sha256FromText, digestToSha, withMirror, targetInfo, isDevRepo,
};
