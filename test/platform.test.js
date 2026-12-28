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
  const r = probe('win32', env, `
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
  assert.ok(win.task.includes('cmd.exe /c') && win.task.includes('watchdog.js'));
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
