'use strict';
// release-update.test.js —— GitHub Releases 在线更新的纯函数与接线断言
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const repo = path.resolve(__dirname, '..');
const ru = require(path.join(repo, 'daemon', 'release-updater.js'));

test('release-updater: cmpSemver 比较正式版与预发布', () => {
  assert.ok(ru.cmpSemver('0.5.0', '0.4.10') > 0, '0.5.0 > 0.4.10（按段比较而非字符串）');
  assert.strictEqual(ru.cmpSemver('0.4.10', '0.4.10'), 0);
  assert.ok(ru.cmpSemver('0.4.10', '0.4.9') > 0);
  assert.ok(ru.cmpSemver('1.0.0', '1.0.0-beta.1') > 0, '正式版大于同号预发布');
  assert.ok(ru.cmpSemver('1.0.0-beta.1', '1.0.0') < 0);
  assert.strictEqual(ru.cmpSemver('v0.5.0', '0.5.0'), 0, '忽略 v 前缀');
});

test('release-updater: releaseAvailable 按当前版本判定（同版本不算更新）', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8'));
  assert.strictEqual(ru.releaseAvailable(pkg.version), false, 'latest 等于当前版本时不得提示有更新');
  assert.strictEqual(ru.releaseAvailable(null), false);
  assert.strictEqual(ru.releaseAvailable('999.0.0'), true);
  const src = fs.readFileSync(path.join(repo, 'daemon', 'release-updater.js'), 'utf8');
  assert.ok(!/available:\s*prev\.available === true/.test(src), '缓存分支不得直接沿用旧 available');
  assert.ok(!/available:\s*st\.available === true/.test(src), 'status 不得直接沿用旧 available');
});

test('release-updater: normalizeRelease 解析 tag/notes/assets 并过滤非 https 资产', () => {
  const rel = ru.normalizeRelease({
    tag_name: 'v0.5.1', body: 'fix notes', published_at: '2026-12-29T00:00:00Z',
    assets: [
      { name: 'WorkBuddy-Tools-0.5.1-darwin.dmg', size: 100, browser_download_url: 'https://github.com/x/y/releases/download/v0.5.1/a.dmg', digest: 'sha256:' + 'a'.repeat(64) },
      { name: 'bad-insecure', size: 1, browser_download_url: 'http://insecure.example/x.zip' },
    ],
  });
  assert.strictEqual(rel.version, '0.5.1');
  assert.strictEqual(rel.notes, 'fix notes');
  assert.strictEqual(rel.assets.length, 1);
  assert.strictEqual(rel.assets[0].digest, 'sha256:' + 'a'.repeat(64));
  assert.throws(() => ru.normalizeRelease({ tag_name: 'nightly' }), /标签无效/);
});

test('release-updater: pickAsset 按平台与形态选包（伴生 .sha256 不参与匹配）', () => {
  const assets = [
    { name: 'WorkBuddy-Tools-0.5.0-darwin.dmg', url: 'https://x/dmg' },
    { name: 'WorkBuddy-Tools-0.5.0-darwin.zip', url: 'https://x/darwin.zip' },
    { name: 'WorkBuddy-Tools-0.5.0-win64.zip', url: 'https://x/win.zip' },
    { name: 'WorkBuddy-Tools-0.5.0-win64-setup.exe', url: 'https://x/win.exe' },
    { name: 'WorkBuddy-Tools-0.5.0-linux.zip', url: 'https://x/linux.zip' },
    { name: 'WorkBuddy-Tools-0.5.0-darwin.dmg.sha256', url: 'https://x/sha' },
  ];
  const r = { assets };
  assert.strictEqual(ru.pickAsset(r, { platform: 'darwin', form: 'app' }).name, 'WorkBuddy-Tools-0.5.0-darwin.dmg');
  assert.strictEqual(ru.pickAsset(r, { platform: 'darwin', form: 'dir' }).name, 'WorkBuddy-Tools-0.5.0-darwin.zip');
  assert.strictEqual(ru.pickAsset(r, { platform: 'win32', form: 'dir' }).name, 'WorkBuddy-Tools-0.5.0-win64.zip');
  assert.strictEqual(ru.pickAsset(r, { platform: 'win32', form: 'setup' }).name, 'WorkBuddy-Tools-0.5.0-win64-setup.exe');
  assert.strictEqual(ru.pickAsset(r, { platform: 'linux', form: 'dir' }).name, 'WorkBuddy-Tools-0.5.0-linux.zip');
  assert.strictEqual(ru.pickAsset({ assets: [assets[2]] }, { platform: 'linux', form: 'dir' }), null);
  // mac .app 形态优先 dmg，无 dmg 时回落 zip（可解包 dir 方式不支持 app，但选择函数保持确定性）
  assert.strictEqual(ru.pickAsset({ assets: [assets[1]] }, { platform: 'darwin', form: 'app' }).name, 'WorkBuddy-Tools-0.5.0-darwin.zip');
});

test('release-updater: 校验值解析与加速源 URL 拼接', () => {
  const h = 'b'.repeat(64);
  assert.strictEqual(ru.sha256FromText(h + '  WorkBuddy-Tools-0.5.0-darwin.dmg\n'), h, '解析 .sha256 伴生文件内容');
  assert.strictEqual(ru.sha256FromText('garbage'), null);
  assert.strictEqual(ru.digestToSha('sha256:' + 'C'.repeat(64)), 'c'.repeat(64), '解析 asset.digest 并小写');
  assert.strictEqual(ru.digestToSha('md5:abc'), null);
  assert.strictEqual(ru.withMirror('https://gh-proxy.com/', 'https://github.com/a/b.zip'), 'https://gh-proxy.com/https://github.com/a/b.zip');
});

test('release-updater: status 结构（当前版本/形态/阶段）', () => {
  const s = ru.status();
  const pkg = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8'));
  assert.strictEqual(s.ok, true);
  assert.strictEqual(s.current, pkg.version);
  assert.strictEqual(s.phase, 'idle');
  assert.ok(['app', 'dir'].includes(s.form));
  assert.strictEqual(typeof s.canApply, 'boolean');
  if (ru.isDevRepo()) assert.strictEqual(s.canApply, false, '含 .git 的开发仓库拒绝自更新');
});

test('release-updater: server/daemon/panel 接线与更新入口', () => {
  const { readServer, readDaemon, readPanel } = require('./sources.js');
  const server = readServer();
  const daemon = readDaemon();
  const panel = readPanel();
  for (const s of ["'/api/release/status', 'releaseStatus'", "'/api/release/check', 'releaseCheck'", "'/api/release/apply', 'releaseApply'"]) {
    assert.ok(server.includes(s), 'server 缺少路由: ' + s);
  }
  for (const s of ['releaseUpdater.start()', 'releaseUpdater.apply()', 'releaseUpdater.check({ force: true })', 'releaseUpdater.status()']) {
    assert.ok(daemon.includes(s), 'daemon 缺少: ' + s);
  }
  for (const s of ['id="wd-update"', 'ICONS.update', 'onUpdateClick', 'has-upd', 'loadUpdateState', '/api/release/status', '/api/release/check', '/api/release/apply', 'openUpdateModal', 'startUpdateApply', '立即更新', 'wd-update-dot', 'id="wd-about-update"', 'aboutUpd', 'esc(st.version || ru.current || VERSION)',
    'renderNotes(notes)', 'notifyUpdate(d)', 'updatePollTimer', 'visibilitychange', 'wd-fab',
    'id="wd-ver"', '最小化', 'startUpdateApply()', 'syncUpdateTask', 'updateRunning()', 'wd-update-txt', '有更新 v']) {
    assert.ok(panel.includes(s), 'panel 缺少: ' + s);
  }
  // 更新说明由 Markdown 渲染（不能把 ## 标题和表格原样当纯文本塞进弹窗）
  assert.ok(!panel.includes("'<div class=\"upd-notes\">' + esc(notes)"), '更新说明不得纯文本直出');
});

test('release-updater: Release 说明包含更新内容（来自上个 tag 后的提交）', () => {
  const sh = fs.readFileSync(path.join(repo, 'sbin', 'release.sh'), 'utf8');
  for (const s of ['### 更新内容', '### 下载安装', 'describe --tags --abbrev=0', 'git -C "$DIR" log']) {
    assert.ok(sh.includes(s), 'release.sh 缺少: ' + s);
  }
  // 更新内容段落必须排在下载表之前（弹窗先显示改了什么）
  assert.ok(sh.indexOf('### 更新内容') < sh.indexOf('### 下载安装'));
});

test('面板：不再提供打开完整控制台入口', () => {
  const panel = require('./sources.js').readPanel();
  const routes = fs.readFileSync(path.join(repo, 'daemon', 'core-routes.js'), 'utf8');
  const handlers = fs.readFileSync(path.join(repo, 'daemon', 'handlers.js'), 'utf8');
  assert.ok(!panel.includes('wd-open-console') && !panel.includes('打开完整控制台'), '面板图标已移除');
  assert.ok(!routes.includes('/api/open-console') && !handlers.includes('openConsole()'), '后端入口已移除');
});

test('release-updater: 更新失败可见（pending 记录 / Windows VBS 落结果 / 面板读 lastApply 与超时）', () => {
  const upd = fs.readFileSync(path.join(repo, 'daemon', 'release-updater.js'), 'utf8');
  const vbs = fs.readFileSync(path.join(repo, 'scripts', 'apply-update.vbs'), 'utf8');
  const panel = require('./sources.js').readPanel();
  assert.ok(upd.includes("status: 'running'"), 'apply 启动前写 pending 记录');
  assert.ok(upd.includes('applyError'), 'status 暴露 applyError');
  assert.ok(vbs.includes('WScript.Shell') && vbs.includes('True'), 'VBS 同步等待 PowerShell');
  assert.ok(vbs.includes('CreateTextFile(resultFile'), 'VBS 非零退出时写 last-apply.json');
  assert.ok(panel.includes('applyResultOf') && panel.includes('lastApply'), '面板消费 lastApply 判定成功/失败');
  assert.ok(panel.includes('120000') && panel.includes('apply.log'), '轮询超时给出明确日志位置');
  assert.ok(panel.includes('Broker|execution attempt'), '通道中断不直接误报更新失败');
});

test('release-updater: 三平台更新脚本存在且关键步骤齐全', () => {
  const sh = fs.readFileSync(path.join(repo, 'scripts', 'apply-update.sh'), 'utf8');
  const ps1 = fs.readFileSync(path.join(repo, 'scripts', 'apply-update.ps1'), 'utf8');
  const vbs = fs.readFileSync(path.join(repo, 'scripts', 'apply-update.vbs'), 'utf8');
  for (const s of ['hdiutil attach', 'ditto', 'mv "$TARGET" "$BACKUP"', 'rollback', 'api/status', 'wdctl.sh', 'last-apply.json', 'NEW_VER']) {
    assert.ok(sh.includes(s), 'apply-update.sh 缺少: ' + s);
  }
  for (const s of ['ZipFile]::ExtractToDirectory', 'Move-Item', 'Copy-Item', 'Start-WorkBuddy-Tools.cmd', 'api/status', 'last-apply.json', 'Rollback', 'newVer']) {
    assert.ok(ps1.includes(s), 'apply-update.ps1 缺少: ' + s);
  }
  assert.ok(vbs.includes('powershell.exe') && vbs.includes('WScript.Arguments'));
});
