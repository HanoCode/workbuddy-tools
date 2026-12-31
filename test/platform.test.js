'use strict';
// 跨平台矩阵测试（node --test）：在子进程注入 process.platform 与平台环境变量，
// 实测 win32 / linux / darwin 三个分支的路径解析、应用发现、自启、客户端进程判定与统一入口配置。
// 边界：Node 的 path 模块实现由真实内核决定，注入 platform 不改变分隔符；
// 因此 Windows 断言按「语义片段 + path.win32 规范化」校验，不要求字面反斜杠路径。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-platform-'));

// 在独立 Node 进程中伪造平台；body 内可用 ROOT / ENV / 已注入的 platform
function probe(platform, env, body) {
  const code = `Object.defineProperty(process, 'platform', { value: process.argv[1] });
const ROOT = process.argv[2];
const ENV = JSON.parse(process.argv[3]);
(async () => { ${body} })().then((v) => { process.stdout.write('__WD__' + JSON.stringify(v)); }, (e) => { console.error(e); process.exit(1); });`;
  const r = cp.spawnSync(process.execPath, ['-e', code, platform, ROOT, JSON.stringify(env)], {
    encoding: 'utf8', cwd: ROOT,
    env: { PATH: process.env.PATH, HOME: path.join(TMP, 'fakehome'), ...env },
    timeout: 20000,
  });
  assert.strictEqual(r.status, 0, `probe(${platform}) 失败: ${r.stderr}`);
  const hit = r.stdout.lastIndexOf('__WD__');
  assert.ok(hit >= 0, `probe(${platform}) 无输出: ${r.stdout} ${r.stderr}`);
  return JSON.parse(r.stdout.slice(hit + 6));
}

function winEnv() {
  const home = path.join(TMP, 'winhome');
  return {
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    WD_DATA_DIR: path.join(TMP, 'win-data'),
    WD_WB_ROOT: path.join(home, '.workbuddy'),
  };
}
function linuxEnv() {
  const home = path.join(TMP, 'linuxhome');
  return {
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    WD_DATA_DIR: path.join(TMP, 'linux-data'),
    WD_WB_ROOT: path.join(home, '.workbuddy'),
  };
}

test('Windows: 路径根、凭据目录、客户端候选与 wdctl 配置', () => {
  const env = winEnv();
  const r = probe('win32', env, `
    const pp = require(path.join(ROOT, 'daemon/platform-paths.js'));
    const core = require(path.join(ROOT, 'daemon/core.js'));
    const { resolveConfig } = require(path.join(ROOT, 'bin/wdctl.js'));
    const bins = pp.appBinCandidates('workbuddy-cn');
    const cfg = resolveConfig({ env: process.env, argv: [] });
    const bare = { ...process.env }; delete bare.WD_DATA_DIR;
    const def = resolveConfig({ env: bare, argv: [] });
    return {
      win: pp.IS_WIN, mac: pp.IS_MAC, linux: pp.IS_LINUX,
      home: pp.homeDir(), app: pp.appSupport(), data: pp.dataSupport(),
      ext: pp.extensionAuth(), appAuth: pp.appAuthDir(),
      dataDir: core.DATA_DIR, authFile: core.AUTH_FILE,
      bins, cfg: { dataDir: cfg.dataDir, authFile: cfg.authFile, lockFile: cfg.lockFile },
      def: { dataDir: def.dataDir },
    };`);
  assert.deepStrictEqual([r.win, r.mac, r.linux], [true, false, false]);
  assert.strictEqual(r.home, env.USERPROFILE);
  assert.strictEqual(r.app, env.APPDATA, '应用支持根应为 %APPDATA%');
  assert.strictEqual(r.data, env.LOCALAPPDATA, '扩展数据根应为 %LOCALAPPDATA%');
  assert.ok(r.ext.startsWith(env.LOCALAPPDATA) && r.ext.endsWith(path.join('CodeBuddyExtension', 'Data', 'Public', 'auth')));
  assert.strictEqual(r.appAuth, path.join(env.WD_WB_ROOT, 'auth'), '应用级凭据不得落到 /.workbuddy/auth');
  assert.strictEqual(r.dataDir, env.WD_DATA_DIR);
  assert.ok(r.authFile.includes('CodeBuddyExtension'), '登录凭据应取扩展层');
  assert.ok(r.bins.length >= 3 && r.bins.every((b) => b.endsWith('WorkBuddy.exe')), JSON.stringify(r.bins));
  assert.ok(r.bins.some((b) => b.includes('Programs')) && r.bins.some((b) => b.includes('Program Files')));
  assert.strictEqual(r.cfg.dataDir, env.WD_DATA_DIR, 'WD_DATA_DIR 应优先覆盖');
  assert.strictEqual(r.def.dataDir, path.join(env.APPDATA, 'WorkDaddy'), '无覆盖时应落在 %APPDATA%/WorkDaddy');
  assert.strictEqual(r.cfg.lockFile, path.join(r.cfg.dataDir, 'daemon.lock'));
});

test('Linux: 路径根、凭据目录、客户端候选与 wdctl 配置', () => {
  const env = linuxEnv();
  const r = probe('linux', env, `
    const pp = require(path.join(ROOT, 'daemon/platform-paths.js'));
    const core = require(path.join(ROOT, 'daemon/core.js'));
    const { resolveConfig } = require(path.join(ROOT, 'bin/wdctl.js'));
    const bins = pp.appBinCandidates('workbuddy-ai');
    const cfg = resolveConfig({ env: process.env, argv: [] });
    const bare = { ...process.env }; delete bare.WD_DATA_DIR;
    const def = resolveConfig({ env: bare, argv: [] });
    return {
      linux: pp.IS_LINUX, win: pp.IS_WIN,
      home: pp.homeDir(), app: pp.appSupport(), data: pp.dataSupport(),
      ext: pp.extensionAuth(), appAuth: pp.appAuthDir(),
      dataDir: core.DATA_DIR, authFile: core.AUTH_FILE,
      bins, cfg: { dataDir: cfg.dataDir, authFile: cfg.authFile },
      def: { dataDir: def.dataDir },
    };`);
  assert.strictEqual(r.linux, true);
  assert.strictEqual(r.win, false);
  assert.strictEqual(r.home, env.HOME);
  assert.strictEqual(r.app, env.XDG_CONFIG_HOME);
  assert.strictEqual(r.data, env.XDG_DATA_HOME);
  assert.strictEqual(r.ext, path.join(env.XDG_DATA_HOME, 'CodeBuddyExtension', 'Data', 'Public', 'auth'));
  assert.strictEqual(r.appAuth, path.join(env.WD_WB_ROOT, 'auth'));
  assert.strictEqual(r.dataDir, env.WD_DATA_DIR);
  assert.ok(r.authFile.includes('CodeBuddyExtension'));
  assert.ok(r.bins.some((b) => b.startsWith('/opt/')) && r.bins.some((b) => b.includes('workbuddy-ai')));
  assert.ok(r.bins.includes('/opt/WorkBuddyAI/workbuddy') && r.bins.includes('/usr/bin/workbuddy-ai'),
    'Linux AI 候选应对齐原版 platform.js: ' + JSON.stringify(r.bins));
  assert.strictEqual(r.cfg.dataDir, env.WD_DATA_DIR, 'WD_DATA_DIR 应优先覆盖');
  assert.strictEqual(r.def.dataDir, path.join(env.XDG_CONFIG_HOME, 'WorkDaddy'));
});

test('Windows: 应用发现扫描 %LOCALAPPDATA%/Programs 并正确归 profile', () => {
  const env = winEnv();
  const dir = path.join(env.LOCALAPPDATA, 'Programs', 'WorkBuddy');
  fs.mkdirSync(dir, { recursive: true });
  const exe = path.join(dir, 'WorkBuddy.exe');
  fs.writeFileSync(exe, '');
  const aiDir = path.join(env.LOCALAPPDATA, 'Programs', 'WorkBuddy AI');
  fs.mkdirSync(aiDir, { recursive: true });
  fs.writeFileSync(path.join(aiDir, 'WorkBuddyAI.exe'), '');
  const r = probe('win32', { ...env, WD_WIN_NO_PROCESS: '1', WD_WIN_NO_REGISTRY: '1', WD_WIN_SCAN_ROOTS: path.join(env.LOCALAPPDATA, 'Programs') }, `
    const d = require(path.join(ROOT, 'daemon/appdiscover.js'));
    const apps = d.discoverApps();
    return { apps, cn: d.resolveAppBin({ profile: 'workbuddy-cn' }), ai: d.resolveAppBin({ profile: 'workbuddy-ai' }) };`);
  assert.ok(r.apps.length >= 2, JSON.stringify(r.apps));
  assert.ok(r.apps.some((a) => a.profile === 'workbuddy-cn' && a.bin === exe));
  assert.ok(r.apps.some((a) => a.profile === 'workbuddy-ai'));
  assert.strictEqual(r.cn, exe);
  assert.ok(String(r.ai).endsWith('WorkBuddyAI.exe'));
});

test('Linux: 应用发现扫描 ~/.local/share 且仅收可执行文件', () => {
  const env = linuxEnv();
  const dir = path.join(env.XDG_DATA_HOME, 'workbuddy');
  fs.mkdirSync(dir, { recursive: true });
  const bin = path.join(dir, 'workbuddy');
  fs.writeFileSync(bin, '#!/bin/sh\n');
  fs.chmodSync(bin, 0o755);
  fs.writeFileSync(path.join(dir, 'readme-workbuddy.txt'), '');
  const r = probe('linux', env, `
    const d = require(path.join(ROOT, 'daemon/appdiscover.js'));
    return { apps: d.discoverApps(), cn: d.resolveAppBin({ profile: 'workbuddy-cn' }) };`);
  assert.ok(r.apps.some((a) => a.bin === bin), JSON.stringify(r.apps));
  assert.ok(!r.apps.some((a) => a.bin.endsWith('.txt')));
  assert.strictEqual(r.cn, bin);
});

test('自启分支: Windows 走 schtasks、Linux 走 systemd user unit', async () => {
  const win = probe('win32', winEnv(), `
    const a = require(path.join(ROOT, 'daemon/autostart.js'));
    return a.status();`);
  assert.strictEqual(win.platform, 'schtasks');
  assert.strictEqual(win.supported, true);
  assert.ok(win.task.includes('wscript.exe') && win.task.includes('autostart-watchdog.vbs') && win.task.includes('autostart-env.txt'),
    'Windows 自启必须经无窗 VBS + env 文件拉起 watchdog: ' + win.task);
  assert.ok(win.task.length <= 262, 'schtasks /TR 不得超过 262 字符: ' + win.task.length);
  assert.ok(!win.task.includes('cmd.exe /c'), 'schtasks /TR 不得直接跑可见 cmd.exe');
  assert.ok(win.label.startsWith('WorkDaddyLite-'));

  const lin = probe('linux', linuxEnv(), `
    const a = require(path.join(ROOT, 'daemon/autostart.js'));
    return a.status();`);
  assert.strictEqual(lin.platform, 'systemd');
  assert.strictEqual(lin.supported, true);
  assert.ok(lin.label.endsWith('.service'));
  assert.ok(lin.content.includes('[Unit]') && lin.content.includes('ExecStart=') && lin.content.includes('WantedBy=default.target'));
  assert.ok(lin.content.includes('watchdog.js'));
});

test('Windows: client.running 与 boot-client 进程探测走 powershell 精确匹配', () => {
  const r = probe('win32', { ...winEnv(), bin: 'C:\\Program Files\\WorkBuddy\\WorkBuddy.exe' }, `
    const child = require('node:child_process');
    const seen = [];
    let fakeOut = '';
    const realSync = child.execFileSync;
    const realExec = child.execFile;
    child.execFileSync = (cmd, args) => { seen.push({ fn: 'sync', cmd, args }); return fakeOut; };
    child.execFile = (cmd, args, opt, cb) => { seen.push({ fn: 'exec', cmd, args }); cb(null, fakeOut, ''); return { on() {} }; };
    delete require.cache[require.resolve(path.join(ROOT, 'daemon/client.js'))];
    delete require.cache[require.resolve(path.join(ROOT, 'daemon/boot-client.js'))];
    const client = require(path.join(ROOT, 'daemon/client.js'));
    const boot = require(path.join(ROOT, 'daemon/boot-client.js'));
    const bin = ENV.bin;
    const out = { empty: client.running(bin), withPid: null };
    fakeOut = ' 4321 ';
    out.withPid = client.running(bin);
    return new Promise((resolve) => {
      boot.inspectClientProcess(bin).then((st) => { out.boot = st; out.seen = seen; resolve(out); });
    });`);
  assert.strictEqual(r.empty, false, 'powershell 输出为空时不得误判为在运行');
  assert.strictEqual(r.withPid, true, '输出含 PID 应判为在运行');
  assert.ok(r.seen.every((x) => x.cmd === 'powershell.exe'), 'Windows 分支必须调用 powershell.exe');
  assert.ok(r.seen.every((x) => x.args.join(' ').includes('ExecutablePath -eq')), '必须按可执行路径精确匹配');
  assert.ok(r.seen.some((x) => x.args.join(' ').includes('CommandLine')), 'boot-client 应读取命令行判断是否带调试参数');
  assert.strictEqual(r.boot.running, true);
  assert.strictEqual(r.boot.hasCdpArg, false);
});

test('三平台入口脚本契约: .cmd 纯 CRLF/ASCII、.sh 通过 sh -n', () => {
  const cmds = ['Start', 'Stop', 'Status'].map((n) => path.join(ROOT, 'scripts', `${n}-WorkBuddy-Tools.cmd`));
  for (const f of cmds) {
    const b = fs.readFileSync(f);
    assert.ok(b.every((x) => x < 128), `${f} 应为纯 ASCII`);
    const s = b.toString('ascii');
    assert.ok(s.includes('\r\n'), `${f} 应为 CRLF`);
    assert.strictEqual(s.replace(/\r\n/g, '').includes('\n'), false, `${f} 不得含裸 LF`);
    assert.ok(s.startsWith('@echo off\r\n'), `${f} 首行`);
    assert.ok(s.includes('cd /d "%~dp0.."'), `${f} 应切到包根`);
    assert.ok(s.includes('bin\\wdctl.js'), `${f} 应调用统一入口`);
    assert.ok(s.includes('runtime\\node\\node.exe') && s.includes('.workbuddy\\binaries\\node\\versions'), `${f} 应优先找托管 Node`);
  }
  const shs = ['scripts/wdctl.sh', 'scripts/relaunch-with-cdp.sh', 'sbin/pack.sh', 'sbin/release.sh', 'sbin/dev.sh', 'sbin/watchdog.sh'];
  for (const f of shs) {
    const r = cp.spawnSync('sh', ['-n', path.join(ROOT, f)], { encoding: 'utf8' });
    assert.strictEqual(r.status, 0, `${f} POSIX sh 语法: ${r.stderr}`);
  }
});

test('Windows: 自定义盘符版本目录深度扫描 + 排除 stub/更新器/工具自身', () => {
  const env = winEnv();
  const install = path.join(TMP, 'custom-drive', 'WorkBuddy', 'versions');
  const good = path.join(install, '5.13.2', 'WorkBuddy-app.exe');
  const old = path.join(install, '5.13.1', 'WorkBuddy-app.exe');
  const stub = path.join(install, '.5.14.1.stub', 'WorkBuddy.exe');
  const updater = path.join(install, '5.13.2', 'WorkBuddyUpdateService.exe');
  const own = path.join(TMP, 'custom-drive', 'WorkBuddy Tools', 'WorkBuddy Tools.exe');
  for (const f of [good, old, stub, updater, own]) {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, '');
  }
  const r = probe('win32', {
    ...env, WD_WIN_NO_PROCESS: '1', WD_WIN_NO_REGISTRY: '1',
    WD_WIN_SCAN_ROOTS: path.join(TMP, 'custom-drive'),
  }, `
    const d = require(path.join(ROOT, 'daemon/appdiscover.js'));
    return { apps: d.discoverApps(), cn: d.resolveAppBin({ profile: 'workbuddy-cn' }) };`);
  const bins = r.apps.map((a) => a.bin);
  assert.strictEqual(r.cn, good, '应优先选择最高版本的真实主程序');
  assert.ok(bins.includes(old));
  assert.ok(!bins.some((b) => b.includes('.5.14.1.stub')), '不得把 .stub 占位程序当客户端');
  assert.ok(!bins.some((b) => /UpdateService|Tools/i.test(b)), '不得选更新服务或工具自身启动器');
});

test('Windows: 进程 ExecutablePath 与注册表 InstallLocation 解析', () => {
  const d = require(path.join(ROOT, 'daemon/appdiscover.js'));
  const exe = path.join(TMP, 'probe', 'WorkBuddy-app.exe');
  fs.mkdirSync(path.dirname(exe), { recursive: true });
  fs.writeFileSync(exe, '');
  const out = [
    exe,
    'D:\\WorkBuddy\\versions\\.5.14.1.stub\\WorkBuddy.exe',
    'D:\\WorkBuddy\\versions\\5.13.2\\WorkBuddyUpdateService.exe',
    'C:\\Program Files\\WorkBuddy Tools\\WorkBuddy Tools.exe',
    '',
  ].join('\r\n');
  assert.deepStrictEqual(d.parseWinExecutablePaths(out, (p) => p === exe), [exe]);
  assert.deepStrictEqual(
    d.parseWinRegInstallLocations('    InstallLocation    REG_SZ    D:\\WorkBuddy\r\n    InstallLocation    REG_SZ    C:\\Program Files\\WorkBuddy Tools\r\n'),
    ['D:\\WorkBuddy']
  );
  assert.ok(d.isWinClientExe('D:\\WorkBuddy\\versions\\5.13.2\\WorkBuddy-app.exe'));
  assert.ok(!d.isWinClientExe('D:\\WorkBuddy\\Uninstall WorkBuddy.exe'));
  assert.ok(d.winAppScore({ bin: exe, fromProcess: true }) > d.winAppScore({ bin: exe, fromProcess: false }));
});

test('Windows: 启动器单实例锁与隐藏窗口接线', () => {
  const { acquireLauncherLock } = require(path.join(ROOT, 'bin/wdctl.js'));
  const dir = path.join(TMP, 'launcher-lock');
  const cfg = { dataDir: dir, launcherLock: path.join(dir, 'launcher.lock') };
  const first = acquireLauncherLock(cfg);
  assert.strictEqual(first.ok, true);
  const second = acquireLauncherLock(cfg);
  assert.strictEqual(second.ok, false, '并发启动应被单实例锁拦下');
  assert.strictEqual(second.pid, process.pid);
  first.release();
  assert.strictEqual(acquireLauncherLock(cfg).ok, true, '释放后应可再次启动');
  first.release();

  const watchdog = fs.readFileSync(path.join(ROOT, 'daemon', 'watchdog.js'), 'utf8');
  const client = fs.readFileSync(path.join(ROOT, 'daemon', 'client.js'), 'utf8');
  assert.ok(watchdog.includes('windowsHide: true'), 'watchdog spawn daemon 必须隐藏窗口');
  assert.ok(client.includes('windowsHide: true'), 'client 重启客户端必须隐藏窗口');
  const vbs = fs.readFileSync(path.join(ROOT, 'scripts', 'Start-WorkBuddy-Tools-Hidden.vbs'), 'utf8');
  const autostartVbs = fs.readFileSync(path.join(ROOT, 'scripts', 'autostart-watchdog.vbs'), 'utf8');
  assert.ok(vbs.includes('sh.Run(cmd, 0, True)') && !vbs.includes('pause'), 'VBS 启动器必须无窗且无 pause');
  // 自启 VBS 直接向 PROCESS 环境注入变量并隐藏拉起 node，不经 cmd.exe（避免 %VAR% 展开与控制台弹窗）
  assert.ok(autostartVbs.includes('sh.Environment("PROCESS")') && autostartVbs.includes('sh.Run cmd, 0, False')
    && !autostartVbs.includes('cmd.exe /c'), '自启 VBS 必须无 cmd.exe 中间层且隐藏控制台');
});

test('VBS 启动器零参数安全: 不得在 And/Or 同一行索引 WScript.Arguments', () => {
  // VBScript 的 And/Or 不做短路求值，If a.Count >= 1 And Len(a(0)) > 0 会在零参数时抛 800A0009。
  for (const f of ['Start-WorkBuddy-Tools-Hidden.vbs', 'autostart-watchdog.vbs']) {
    const src = fs.readFileSync(path.join(ROOT, 'scripts', f), 'utf8');
    for (const line of src.split(/\r?\n/)) {
      const code = line.replace(/'.*$/, '').trim();
      if (!code || !/\b(And|Or)\b/i.test(code)) continue;
      assert.strictEqual(/\ba\s*\(/i.test(code), false, `${f} 不得在 And/Or 行索引参数: ${line.trim()}`);
    }
  }
  const vbs = fs.readFileSync(path.join(ROOT, 'scripts', 'Start-WorkBuddy-Tools-Hidden.vbs'), 'utf8');
  assert.ok(vbs.includes('If a.Count >= 1 Then') && vbs.includes('If a.Count >= 3 Then'), '参数计数必须分层判断');
});

test('Windows: 所有子进程隐藏控制台，杜绝周期性 powershell/reg 弹窗', () => {
  const files = [
    'daemon/client.js', 'daemon/boot-client.js', 'daemon/appdiscover.js', 'daemon/autostart.js',
    'daemon/watchdog.js', 'daemon/family.js', 'daemon/platform-paths.js', 'daemon/updater.js',
    'daemon/release-updater.js', 'daemon/sleep.js', 'bin/wdctl.js',
  ];
  for (const f of files) {
    const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
    const lines = src.split('\n');
    // 原生 spawn/execFile(Sync) 调用（含 Windows 系统命令或 spawn 进程）必须带 windowsHide: true
    for (let i = 0; i < lines.length; i++) {
      if (!/\b(?:spawn|execFileSync|execFile)\s*\(/.test(lines[i])) continue;
      if (/const run = execFn \|\|/.test(lines[i])) continue; // opts 由调用方传入（已带 windowsHide）
      const block = lines.slice(i, i + (/spawn\(/.test(lines[i]) ? 14 : 6)).join('\n');
      if (!/powershell\.exe|reg\.exe|schtasks\.exe|wscript\.exe|cscript\.exe|rundll32\.exe|cmd\.exe|process\.execPath/.test(block)) continue;
      if (block.includes('windowsHide: false')) continue; // GUI 客户端启动必须显式 false（见下方契约）
      assert.ok(block.includes('windowsHide: true'), `${f}:${i + 1} 缺少 windowsHide: true: ${lines[i].trim()}`);
    }
    // client.js 经本地 run() 辅助函数调用 powershell.exe，辅助函数本身必须隐藏窗口
    if (f === 'daemon/client.js') {
      assert.ok(/function run\([^)]*\)\s*\{[\s\S]*?windowsHide: true/.test(src), `${f} 的 run() 必须隐藏窗口`);
    }
  }
});

test('Windows: 重启后 dev/非 dev 凭据域一致且不覆盖有效登录', () => {
  const wa = require(path.join(ROOT, 'daemon', 'win-auth.js'));
  const dir = path.join(TMP, 'win-auth');
  fs.mkdirSync(dir, { recursive: true });
  const normal = path.join(dir, wa.NORMAL);
  const dev = path.join(dir, wa.DEV);
  const login = JSON.stringify({ account: { uid: 'uid-1' }, auth: { accessToken: 'x' } });
  fs.writeFileSync(normal, login);
  assert.strictEqual(wa.ensureDevFromNormal(dir).inherited, true, 'dev 缺失时应继承普通模式登录');
  assert.strictEqual(fs.readFileSync(dev, 'utf8'), login);
  assert.strictEqual(wa.ensureDevFromNormal(dir).inherited, false, 'dev 已有效时不得覆盖');
  const switched = JSON.stringify({ account: { uid: 'uid-2' }, auth: { accessToken: 'y' } });
  fs.writeFileSync(dev, switched);
  assert.strictEqual(wa.ensureDevFromNormal(dir).inherited, false, 'dev 已切换登录时不得回退');
  fs.unlinkSync(normal);
  assert.strictEqual(wa.ensureNormalFromDev(dir).inherited, true, '普通模式缺失时应从 dev 继承');
  assert.strictEqual(fs.readFileSync(normal, 'utf8'), switched);
  // 空壳/无效 dev 文件也应被补齐
  fs.writeFileSync(dev, '{}');
  fs.unlinkSync(normal);
  fs.writeFileSync(normal, login);
  assert.strictEqual(wa.ensureDevFromNormal(dir).inherited, true, 'dev 无 uid 时也应补齐');
  assert.strictEqual(fs.readFileSync(dev, 'utf8'), login);

  const watchdog = fs.readFileSync(path.join(ROOT, 'daemon', 'watchdog.js'), 'utf8');
  assert.ok(watchdog.includes("process.platform === 'win32' || process.platform === 'linux'")
    && watchdog.includes("{ ...process.env, NODE_ENV: 'development' }"),
    '自启 watchdog 拉起 Windows/Linux daemon 必须注入与客户端一致的 NODE_ENV');
  const client = fs.readFileSync(path.join(ROOT, 'daemon', 'client.js'), 'utf8');
  assert.ok(client.indexOf('CloseMainWindow()') < client.indexOf('Stop-Process -Id ${pid} -Force'),
    'Windows 退出客户端必须先优雅关窗，再强杀兜底');
});

test('Windows: GUI 客户端启动不得隐藏主窗口（原版 #468 契约）', () => {
  const client = fs.readFileSync(path.join(ROOT, 'daemon', 'client.js'), 'utf8');
  const wdctl = fs.readFileSync(path.join(ROOT, 'bin', 'wdctl.js'), 'utf8');
  for (const [name, src] of [['client.js', client], ['wdctl.js', wdctl]]) {
    const idx = src.indexOf('windowsHide: false');
    assert.ok(idx > 0, `${name} 的 GUI 客户端 spawn 必须显式 windowsHide: false`);
    const around = src.slice(Math.max(0, idx - 300), idx + 40);
    assert.ok(/spawn\(/.test(around), `${name} 的 windowsHide: false 应位于 GUI spawn 选项`);
  }
});

test('Windows: 客户端启动环境隔离 TEMP/TMP、更新源与配置根，并清除大小写别名', () => {
  const r = probe('win32', {
    ...winEnv(),
    WD_DATA_DIR: path.join(TMP, 'win-iso-data'),
    WD_WB_ROOT: path.join(TMP, 'win-iso-wb'),
    temp: 'C:\\OLD-TEMP',
    Temp: 'C:\\OLD-TEMP2',
    WORKBUDDY_CONFIG_DIR: 'C:\\Sibling\\WorkBuddy',
  }, `
    const c = require(path.join(ROOT, 'daemon', 'client.js'));
    const env = c.winLaunchEnv(9222);
    return { env, tempDir: path.join(ENV.WD_DATA_DIR, 'client-tmp', 'workbuddy-cn') };`);
  assert.strictEqual(r.env.TEMP, r.tempDir);
  assert.strictEqual(r.env.TMP, r.tempDir);
  assert.strictEqual(r.env.temp, undefined, 'Windows 环境变量大小写别名必须清除');
  assert.strictEqual(r.env.Temp, undefined);
  assert.strictEqual(r.env.WORKBUDDY_CONFIG_DIR, path.join(TMP, 'win-iso-wb'));
  assert.strictEqual(r.env.WORKBUDDY_UPDATE_URL, 'https://www.workbuddy.cn');
  assert.strictEqual(r.env.WORKBUDDY_DATA_FOLDER_NAME, 'win-iso-wb');
  assert.strictEqual(r.env.WORKBUDDY_REMOTE_DEBUGGING_PORT, '9222');
  assert.strictEqual(r.env.NODE_ENV, 'development');
});

test('Windows: 状态探测用 tasklist 轻量查询，避免每 15s 阻塞 PowerShell CIM', () => {
  const r = probe('win32', winEnv(), `
    const child = require('node:child_process');
    const seen = [];
    child.execFileSync = (cmd, args, opts) => { seen.push({ cmd, args, opts }); return '"WorkBuddy.exe","1234"'; };
    delete require.cache[require.resolve(path.join(ROOT, 'daemon/client.js'))];
    const c = require(path.join(ROOT, 'daemon/client.js'));
    return { running: c.winLightRunning('C:\\\\Program Files\\\\WorkBuddy\\\\WorkBuddy.exe'), seen };`);
  assert.strictEqual(r.running, true);
  assert.strictEqual(r.seen.length, 1);
  assert.strictEqual(r.seen[0].cmd, 'tasklist');
  assert.strictEqual(r.seen[0].opts.windowsHide, true);
});

test('Linux: /proc argv0 精确匹配，不按子串误杀无关进程', () => {
  const procRoot = path.join(TMP, 'proc');
  const bin = path.join(TMP, 'opt', 'WorkBuddy', 'workbuddy');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, '#!/bin/sh\n');
  fs.mkdirSync(path.join(procRoot, '101'), { recursive: true });
  fs.writeFileSync(path.join(procRoot, '101', 'cmdline'), bin + '\0--remote-debugging-port=9222\0');
  fs.mkdirSync(path.join(procRoot, '102'), { recursive: true });
  fs.writeFileSync(path.join(procRoot, '102', 'cmdline'), '/bin/sh\0-c\0echo ' + bin + '\0');
  const client = require(path.join(ROOT, 'daemon', 'client.js'));
  assert.deepStrictEqual(client.linuxPids(bin, procRoot), [101], '只匹配 argv0 精确进程，不匹配命令行里含路径的 shell');
});

test('Linux: 候选覆盖 /opt/WorkBuddy/workbuddy、/usr/lib、/usr/bin 与 XDG 数据目录副本', () => {
  const env = linuxEnv();
  const aiCopy = path.join(env.XDG_DATA_HOME, 'workbuddy-ai', 'app', 'workbuddy');
  fs.mkdirSync(path.dirname(aiCopy), { recursive: true });
  fs.writeFileSync(aiCopy, '#!/bin/sh\n');
  fs.chmodSync(aiCopy, 0o755);
  const cnDir = path.join(TMP, 'linux-opt', 'WorkBuddy');
  fs.mkdirSync(cnDir, { recursive: true });
  fs.writeFileSync(path.join(cnDir, 'workbuddy'), '#!/bin/sh\n');
  fs.chmodSync(path.join(cnDir, 'workbuddy'), 0o755);
  const r = probe('linux', env, `
    const pp = require(path.join(ROOT, 'daemon', 'platform-paths.js'));
    return { cn: pp.appBinCandidates('workbuddy-cn'), ai: pp.appBinCandidates('workbuddy-ai') };`);
  assert.ok(r.cn.includes('/opt/WorkBuddy/workbuddy'), JSON.stringify(r.cn));
  assert.ok(r.cn.includes('/usr/bin/workbuddy'));
  assert.ok(r.ai.includes(aiCopy), JSON.stringify(r.ai));
});

test('Linux: systemd-inhibit 独立进程组，停止时不遗留 sleep 子进程', () => {
  const src = fs.readFileSync(path.join(ROOT, 'daemon', 'sleep.js'), 'utf8');
  assert.ok(/systemd-inhibit'.*detached: true/.test(src), 'systemd-inhibit 必须 detached 以独占进程组');
  assert.ok(/process\.kill\(-c\.pid, 'SIGTERM'\)/.test(src), '停止时必须结束整个进程组');
  assert.ok(src.includes('--mode=block'));
});

test('AI profile: daemon 环境隔离数据根/应用级凭据/模型配置，且退出时使用 AI 客户端', () => {
  const { resolveConfig, daemonEnv } = require(path.join(ROOT, 'bin', 'wdctl.js'));
  const cfg = resolveConfig({ env: {}, argv: ['--profile=ai'] });
  const aiEnv = daemonEnv(cfg);
  assert.strictEqual(aiEnv.WD_CLIENT_PROFILE, 'workbuddy-ai');
  assert.ok(aiEnv.WD_WB_ROOT.endsWith(path.join('.workbuddy-ai')), 'AI daemon 必须使用独立数据根');
  assert.strictEqual(aiEnv.WD_APP_AUTH_DIR, path.join(aiEnv.WD_WB_ROOT, 'auth'));
  assert.strictEqual(aiEnv.WD_MODELS_FILE, path.join(aiEnv.WD_WB_ROOT, 'models.json'));
  const aiHome = require(path.join(ROOT, 'daemon', 'platform-paths.js')).homeDir();
  const probeEnv = {
    ...process.env,
    WD_DATA_DIR: cfg.dataDir,
    WD_AUTH_FILE: cfg.authFile,
    WD_CLIENT_PROFILE: cfg.profileKey,
    WD_WB_ROOT: path.join(aiHome, '.workbuddy-ai'),
    WD_APP_AUTH_DIR: path.join(aiHome, '.workbuddy-ai', 'auth'),
    WD_MODELS_FILE: path.join(aiHome, '.workbuddy-ai', 'models.json'),
  };
  const r = probe('darwin', { ...probeEnv, WD_WB_ROOT: path.join(TMP, 'ai-wb'), WD_APP_AUTH_DIR: path.join(TMP, 'ai-wb', 'auth'), WD_MODELS_FILE: path.join(TMP, 'ai-wb', 'models.json') }, `
    const c = require(path.join(ROOT, 'daemon', 'core.js'));
    const pp = require(path.join(ROOT, 'daemon', 'platform-paths.js'));
    const client = require(path.join(ROOT, 'daemon', 'client.js'));
    return { profile: client.clientProfile(), wbRoot: pp.wbRoot(), appAuth: pp.appAuthDir(), models: pp.modelsFile(), dbFile: pp.dbFile() };`);
  assert.strictEqual(r.profile, 'workbuddy-ai');
  assert.strictEqual(r.wbRoot, path.join(TMP, 'ai-wb'));
  assert.strictEqual(r.appAuth, path.join(TMP, 'ai-wb', 'auth'));
  assert.strictEqual(r.models, path.join(TMP, 'ai-wb', 'models.json'));
  assert.strictEqual(r.dbFile, path.join(TMP, 'ai-wb', 'workbuddy.db'));
});

test('macOS .app 启动器 curl 绕过系统代理检查回环状态页', () => {
  const pack = fs.readFileSync(path.join(ROOT, 'sbin', 'pack.sh'), 'utf8');
  assert.ok(pack.includes("curl --noproxy '*' -fsS -m 1 \"http://127.0.0.1:47832/api/status\""),
    '回环状态检查必须绕开 http_proxy，防代理劫持');
});

test('Windows: apply-update.vbs 引号拼接合法（VBScript 不支持反斜杠转义）', () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts', 'apply-update.vbs'), 'utf8');
  assert.ok(!src.includes('\\""'), '不得用 \\" 转义引号，VBScript 会直接语法错误');
  assert.ok(src.includes('Function Q(s)') && src.includes('Chr(34) & Replace'));
  assert.ok(/^[\x00-\x7F\r\n]*$/.test(src), 'VBS 应纯 ASCII，避免 Windows ANSI 解码乱码');
});

test('Windows: 立即休眠不经 cmd.exe，GUI 客户端带 cwd，watchdog 清陈旧 daemon.lock', () => {
  const sleepSrc = fs.readFileSync(path.join(ROOT, 'daemon', 'sleep.js'), 'utf8');
  assert.ok(!/\bexec\s*\(/.test(sleepSrc), 'sleep.js 不得用 exec（Windows 经 cmd.exe 弹窗）');
  assert.ok(sleepSrc.includes("execFile('rundll32.exe', ['powrprof.dll,SetSuspendState', '0,1,0'], { windowsHide: true }"));
  const clientSrc = fs.readFileSync(path.join(ROOT, 'daemon', 'client.js'), 'utf8');
  const wdctlSrc = fs.readFileSync(path.join(ROOT, 'bin', 'wdctl.js'), 'utf8');
  assert.ok(/cwd: path\.dirname\(bin\), env, detached: true, stdio: 'ignore', windowsHide: false/.test(clientSrc));
  assert.ok(/cwd: path\.dirname\(bin\), env, detached: true, stdio: 'ignore', windowsHide: false/.test(wdctlSrc));
  const watchdogSrc = fs.readFileSync(path.join(ROOT, 'daemon', 'watchdog.js'), 'utf8');
  assert.ok(/daemonLockPid\(\); if \(p && !alive\(p\)\) fs\.unlinkSync\(DAEMON_LOCK\)/.test(watchdogSrc),
    'watchdog 停止时必须清理 PID 已死的陈旧 daemon.lock');
});

test('Linux: 进程探测受限时保守等待，且按 /proc 精确 PID 读 argv', () => {
  const r = probe('linux', linuxEnv(), `
    const cp = require('node:child_process');
    cp.execFile = (cmd, args, opts, cb) => { cb(new Error('EACCES')); return { on() {} }; };
    delete require.cache[require.resolve(path.join(ROOT, 'daemon', 'boot-client.js'))];
    const bc = require(path.join(ROOT, 'daemon', 'boot-client.js'));
    const st = await bc.inspectClientProcess('/opt/WorkBuddy/workbuddy', { linuxPids: () => [101] });
    return { st, decision: bc.decideBootAction({ cdpUp: false, ...st }) };`);
  assert.strictEqual(r.st.running, true);
  assert.strictEqual(r.st.inspectFailed, true, 'ps 被拒绝必须标记 inspectFailed，不能误判未运行');
  assert.strictEqual(r.decision, 'waiting', '探测受限时保守等待而非重启客户端');
});

test('Linux: 凭据候选覆盖 Electron 默认 userData（含大小写产品名）', () => {
  const env = linuxEnv();
  const r = probe('linux', env, `
    const pp = require(path.join(ROOT, 'daemon', 'platform-paths.js'));
    return { cn: pp.authCandidates('workbuddy-cn'), ai: pp.authCandidates('workbuddy-ai') };`);
  assert.ok(r.cn.includes(path.join(env.XDG_CONFIG_HOME, 'workbuddy', 'auth', 'workbuddy-desktop.info')));
  assert.ok(r.cn.includes(path.join(env.XDG_CONFIG_HOME, 'WorkBuddy', 'auth', 'workbuddy-desktop-dev.info')));
  assert.ok(r.ai.includes(path.join(env.XDG_CONFIG_HOME, 'workbuddy-ai', 'auth', 'workbuddy-desktop-ai.info')));
});

test('macOS: pkill -f 模式转义路径正则元字符，shell 启动器绕代理并转义路径', () => {
  const c = require(path.join(ROOT, 'daemon', 'client.js'));
  const escaped = c.escapePkillPattern('/Applications/WorkBuddy 5.14.2.app/Contents/MacOS/Electron');
  assert.strictEqual(escaped, '/Applications/WorkBuddy 5\\.14\\.2\\.app/Contents/MacOS/Electron');
  assert.ok(c.quitClient.toString().includes('escapePkillPattern(base)'));
  const relaunch = fs.readFileSync(path.join(ROOT, 'scripts', 'relaunch-with-cdp.sh'), 'utf8');
  const stop = fs.readFileSync(path.join(ROOT, 'scripts', 'stop.sh'), 'utf8');
  assert.ok(relaunch.includes("curl_local() { curl --noproxy '*' \"$@\"; }"));
  assert.ok(!/\bcurl\s+-(?:s|f)/.test(relaunch), 'relaunch-with-cdp.sh 的 curl 必须全部走 curl_local');
  assert.ok(relaunch.includes('APP_BIN_RE="${APP_BIN//./\\\\.}"') && relaunch.includes('pkill -f "$APP_BIN_RE"'));
  assert.ok(stop.includes('APP_BIN_RE="${APP_BIN//./\\\\.}"') && stop.includes('pgrep -f "$APP_BIN_RE"'));
});

test('daemon 拉起统一带 nodeFlags，Linux 自启与客户端同域', () => {
  const core = require(path.join(ROOT, 'daemon', 'core.js'));
  assert.deepStrictEqual(core.nodeFlags('22.5.0'), ['--experimental-sqlite'], '22.5 需 sqlite flag');
  assert.deepStrictEqual(core.nodeFlags('22.13.0'), [], '22.13+ 不再需要 flag');
  assert.deepStrictEqual(core.nodeFlags('23.0.0'), ['--experimental-sqlite'], '23.0–23.3 仍需 flag');
  assert.deepStrictEqual(core.nodeFlags('24.0.0'), [], '24+ 不需要 flag');
  assert.deepStrictEqual(core.nodeFlags(), core.nodeFlags(process.versions.node));
  assert.ok(core.nodeVersionIssue('22.4.0'), '22.4 应提示版本过低');
  assert.strictEqual(core.nodeVersionIssue('22.5.0'), '', '22.5 可用');
  const wd = fs.readFileSync(path.join(ROOT, 'daemon', 'watchdog.js'), 'utf8');
  assert.ok(wd.includes('spawn(process.execPath, [...nodeFlags(), DAEMON]'), 'watchdog 拉起 daemon 必须带 sqlite flag');
  assert.ok(wd.includes("process.platform === 'win32' || process.platform === 'linux'"), 'Linux 自启 daemon 也需 NODE_ENV=development');
  const fam = fs.readFileSync(path.join(ROOT, 'daemon', 'family.js'), 'utf8');
  assert.ok(fam.includes('spawn(process.execPath, [...nodeFlags(), DAEMON_FILE]'), 'family 拉起 daemon 必须带 sqlite flag');
});

test('family: AI 实例环境隔离数据根，Windows 停止前核验 PID 归属', () => {
  const r = probe('linux', linuxEnv(), `
    const fam = require(path.join(ROOT, 'daemon', 'family.js'));
    const env = fam.instanceEnv({ id: 'workbuddy-ai', dataDir: '/tmp/d', authFile: '/tmp/a', appBin: '/tmp/b', apiPort: 47836, cdpPort: 9225 });
    const pp = require(path.join(ROOT, 'daemon', 'platform-paths.js'));
    return { wb: env.WD_WB_ROOT, auth: env.WD_APP_AUTH_DIR, models: env.WD_MODELS_FILE, profile: env.WD_CLIENT_PROFILE, node: env.NODE_ENV, wbFor: pp.wbRootFor('workbuddy-ai'), wbCn: pp.wbRootFor('workbuddy-cn') };`);
  assert.strictEqual(r.profile, 'workbuddy-ai');
  assert.ok(r.wb.endsWith('.workbuddy-ai'));
  assert.strictEqual(r.auth, path.join(r.wb, 'auth'));
  assert.strictEqual(r.models, path.join(r.wb, 'models.json'));
  assert.strictEqual(r.node, 'development');
  assert.strictEqual(r.wbFor, r.wb);
  assert.ok(r.wbCn.endsWith('.workbuddy'));
  const fam = fs.readFileSync(path.join(ROOT, 'daemon', 'family.js'), 'utf8');
  assert.ok(fam.includes('Get-CimInstance Win32_Process -Filter "ProcessId='), 'Windows stopInstance 必须核验 PID 命令行归属');
});

test('Windows: 自启任务命令不超 schtasks /TR 262 字符上限，env 写入 UTF-16LE 文件', () => {
  const env = { ...winEnv(), WD_DATA_DIR: path.join(TMP, 'win-auto-data'), WD_CLIENT_PROFILE: 'workbuddy-cn', WD_WB_ROOT: path.join(TMP, 'wb') };
  const r = probe('win32', env, `
    const a = require(path.join(ROOT, 'daemon', 'autostart.js'));
    const task = a.winTaskRun();
    const file = a.writeWinEnvFile();
    return { task, file, b64: fs.readFileSync(file).toString('base64') };`);
  assert.ok(r.task.length <= 262, 'schtasks /TR 不得超过 262 字符，当前 ' + r.task.length);
  assert.ok(r.task.includes('autostart-watchdog.vbs') && r.task.includes('autostart-env.txt'));
  assert.ok(!r.task.includes('WD_WB_ROOT'), '环境变量不得拼进 /TR');
  const text = Buffer.from(r.b64, 'base64').toString('utf16le');
  const lines = text.split('\r\n').filter(Boolean);
  assert.ok(lines[1].endsWith('watchdog.js'), 'env 文件第二行应为 watchdog 路径');
  assert.ok(lines.includes('WD_CLIENT_PROFILE=workbuddy-cn'));
  const vbs = fs.readFileSync(path.join(ROOT, 'scripts', 'autostart-watchdog.vbs'), 'utf8');
  assert.ok(vbs.includes('OpenTextFile') && vbs.includes(', -1)') && vbs.includes('sh.Environment("PROCESS")'));
  assert.ok(!/cmd\.exe\s*\/c/i.test(vbs), 'VBS 不得经 cmd.exe /c 启动');
});

test('macOS 开发/守护脚本：绕代理、路径正则转义、AI 数据根隔离与 sqlite flag', () => {
  const dev = fs.readFileSync(path.join(ROOT, 'sbin', 'dev.sh'), 'utf8');
  const wd = fs.readFileSync(path.join(ROOT, 'sbin', 'watchdog.sh'), 'utf8');
  assert.ok(dev.includes("curl --noproxy '*'") && !/\bcurl -sf/.test(dev), 'dev.sh 回环 curl 必须绕代理');
  assert.ok(dev.includes('APP_BIN_RE="${APP_BIN//./\\\\.}"') && dev.includes('pkill -f "$APP_BIN_RE"'));
  assert.ok(dev.includes('WD_WB_ROOT="$HOME/.workbuddy-ai"') && dev.includes('WD_CLIENT_PROFILE="workbuddy-ai"'));
  assert.ok(dev.includes('--experimental-sqlite'));
  assert.ok(wd.includes('WD_WB_ROOT="$HOME/.workbuddy-ai"') && wd.includes('WD_APP_AUTH_DIR="$WD_WB_ROOT/auth"'));
});
