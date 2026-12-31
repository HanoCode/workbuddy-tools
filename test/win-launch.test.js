'use strict';
// Windows 安装图标 / 启动反馈 / 冷启动探测优化契约测试
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');

test('Windows: 安装器与快捷方式使用项目 logo 图标而非 wscript 默认图标', () => {
  const ico = fs.readFileSync(path.join(ROOT, 'scripts/assets/app-icon.ico'));
  assert.strictEqual(ico.readUInt16LE(0), 0, 'ICO reserved=0');
  assert.strictEqual(ico.readUInt16LE(2), 1, 'ICO type=1');
  const count = ico.readUInt16LE(4);
  assert.ok(count >= 4, '应包含多尺寸图标');
  const sizes = [];
  for (let i = 0; i < count; i++) {
    const off = 6 + i * 16;
    sizes.push(ico[off] || 256);
  }
  for (const s of [16, 32, 48, 256]) assert.ok(sizes.includes(s), `ICO 应含 ${s}px`);

  const iss = read('scripts', 'build-win-installer.iss');
  assert.ok(iss.includes('SetupIconFile={{ICON}}'), '安装程序图标应指向 app-icon.ico');
  assert.ok(iss.includes('UninstallDisplayIcon={app}\\app-icon.ico'), '卸载图标应指向 app-icon.ico');
  const iconLines = iss.split('\n').filter((l) =>
    l.startsWith('Name: "{group}\\') || l.startsWith('Name: "{userdesktop}\\'));
  assert.ok(iconLines.length >= 2, '应存在开始菜单与桌面快捷方式');
  for (const l of iconLines) assert.ok(l.includes('IconFilename: "{app}\\app-icon.ico"'), `快捷方式缺图标: ${l}`);

  const pack = read('sbin', 'pack.sh');
  assert.ok(pack.includes("(dst / 'app-icon.ico').write_bytes((src / 'assets' / 'app-icon.ico').read_bytes())"), 'win64 根目录应拷贝 app-icon.ico');
  assert.ok(!pack.includes(".replace(dst / 'app-icon.ico')"), '不得移动仓库源 ico（会删除源文件并破坏后续平台打包）');
  assert.ok(pack.includes("('{{ICON}}', win_stage + '\\\\app-icon.ico')"), 'pack.sh 应替换 {{ICON}} 占位');
});

test('Windows: 点击后立即托盘提示且启动器不阻塞 30s', () => {
  const vbs = read('scripts', 'Start-WorkBuddy-Tools-Hidden.vbs');
  assert.ok(vbs.includes('If act = "start" Then'), '仅 start 分支异步返回');
  assert.ok(vbs.includes('sh.Run(cmd, 0, False)'), 'start 必须异步拉起 wdctl，点击立即返回');
  assert.ok(vbs.includes('win-notify.ps1') && vbs.includes('sh.Run ps, 0, False'), 'start 必须隐藏拉起托盘提示脚本');
  assert.ok(vbs.includes('sh.Run(cmd, 0, True)'), 'stop/status 仍同步等待');

  const notify = fs.readFileSync(path.join(ROOT, 'scripts/win-notify.ps1'));
  assert.ok(notify[0] === 0xef && notify[1] === 0xbb && notify[2] === 0xbf, 'PowerShell 5.1 中文提示需 UTF-8 BOM');
  const txt = notify.toString('utf8');
  assert.ok(txt.includes('ShowBalloonTip') && txt.includes('正在启动'), '点击后立刻弹启动中气泡');
  assert.ok(txt.includes('/api/status') && txt.includes('"injected"'), '轮询注入结果后弹就绪/超时气泡');
  assert.ok(txt.includes('$wc.Proxy = $null'), '回环状态轮询须绕开系统代理');
});

test('Windows: 冷启动跳过重复 PowerShell CIM 全量进程扫描', async () => {
  const boot = require(path.join(ROOT, 'daemon/boot-client.js'));
  // 轻量探测明确未运行 → 直接返回，不触发 CIM
  const st = await boot.inspectClientProcess('C:\\Program Files\\WorkBuddy\\WorkBuddy.exe', {
    winLightRunning: () => false,
  });
  assert.deepStrictEqual(st, { running: false, hasCdpArg: false });

  let inspects = 0;
  let restarts = 0;
  const r = await boot.bootEnsureClient({
    cdpPort: 9222, platform: 'win32', bin: 'C:\\Program Files\\WorkBuddy\\WorkBuddy.exe',
    probe: async () => false,
    inspect: async () => { inspects++; return { running: false, hasCdpArg: false }; },
    restart: async () => { restarts++; },
    sleep: async () => {},
    client: { winLightRunning: () => false },
  });
  assert.strictEqual(r.action, 'launched');
  assert.strictEqual(inspects, 1, '宽限前后不得重复执行 CIM 探测');
  assert.strictEqual(restarts, 1);

  const client = read('daemon', 'client.js');
  assert.ok(client.includes('if (!winLightRunning(bin)) return true;'), 'quitClient 冷启动应跳过 CIM');

  const bootFile = read('daemon', 'boot-client.js');
  assert.ok(bootFile.includes('if (!ok) return { running: true, hasCdpArg: false, inspectFailed: true };'),
    'CIM 查询失败须保守等待，不得误判客户端未运行');
  assert.strictEqual(boot.decideBootAction({ cdpUp: false, running: true, hasCdpArg: false, inspectFailed: true }), 'waiting');
});

test('Windows: 宽限期内客户端刚启动则等待而非重启', async () => {
  const boot = require(path.join(ROOT, 'daemon/boot-client.js'));
  let restarts = 0, inspects = 0;
  const r = await boot.bootEnsureClient({
    cdpPort: 9222, platform: 'win32', bin: 'C:\\Program Files\\WorkBuddy\\WorkBuddy.exe',
    probe: async () => false,
    inspect: async () => { inspects++; return { running: false, hasCdpArg: false }; },
    restart: async () => { restarts++; },
    sleep: async () => {},
    client: { winLightRunning: () => true },
  });
  assert.strictEqual(r.action, 'waiting');
  assert.strictEqual(restarts, 0, '不得重启宽限期内刚启动的客户端');
  assert.strictEqual(inspects, 1, '轻量复核不得触发第二次 CIM 探测');
});
