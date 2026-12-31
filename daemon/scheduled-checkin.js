'use strict';
// scheduled-checkin.js —— 三平台系统级定时签到（daemon 挂掉仍可按点补签）。
// macOS：LaunchAgents plist（StartCalendarInterval）/ Linux：systemd user timer / Windows：schtasks DAILY。
// 复用现有 daemon 数据面（checkin.js / pool.js / keyring.js），凭据不出本机；
// 与 scheduler.js 常驻调度互补：系统任务只做「按点唤醒一次性签到」，不做自动化宏。
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFile } = require('node:child_process');
const core = require('./core.js');

const REPO = path.resolve(__dirname, '..');
const ONCE = path.join(REPO, 'bin', 'checkin-once.js');
const VBS = path.join(REPO, 'scripts', 'autostart-watchdog.vbs');
const CFG_FILE = path.join(core.DATA_DIR, 'scheduled-checkin.json');
// decided：用户是否已显式决策过（install/uninstall 都会置 true）。daemon 仅在未决策时自动开启，
// 避免用户手动关闭后又被启动流程拉起。
const DEFAULT = { enabled: true, hour: 9, minute: 5, decided: false };
const ENV_KEYS = ['WD_CLIENT_PROFILE', 'WD_DATA_DIR', 'WD_AUTH_FILE', 'WD_APP_BIN', 'WD_WB_ROOT', 'WD_APP_AUTH_DIR', 'WD_MODELS_FILE', 'WBSWITCH_PORT', 'WBSWITCH_CDP_PORT', 'WD_BOOT_CLIENT'];

function profileKey() {
  if (process.env.WD_PROFILE) return String(process.env.WD_PROFILE).replace(/[^a-z0-9-]/gi, '');
  const port = Number(process.env.WBSWITCH_PORT || 47832);
  return port === 47832 ? 'cn' : `p${port}`;
}
function label() { return `com.workdaddy.lite.checkin.${profileKey()}`; }
function plistPath() { return path.join(os.homedir(), 'Library', 'LaunchAgents', label() + '.plist'); }
function unitName(kind) { return `workdaddy-lite-checkin-${profileKey()}.${kind}`; }
function unitPath(kind) { return path.join(os.homedir(), '.config', 'systemd', 'user', unitName(kind)); }
function winTaskName() { return `WorkDaddyLite-Checkin-${profileKey()}`; }
function winEnvFile() { return path.join(core.DATA_DIR, 'scheduled-checkin-env.txt'); }
function winTaskRun() { return `wscript.exe //B //Nologo "${VBS}" "${winEnvFile()}"`; }
function hhmm(c) { return `${String(c.hour).padStart(2, '0')}:${String(c.minute).padStart(2, '0')}`; }
function xmlEscape(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }

function envPairs() {
  const out = {};
  for (const k of ENV_KEYS) if (process.env[k]) out[k] = process.env[k];
  return out;
}
function readConfig() { return { ...DEFAULT, ...(core.readJson(CFG_FILE, {}) || {}) }; }
function validate(patch) {
  const c = { ...readConfig(), ...(patch || {}) };
  const hour = Number(c.hour), minute = Number(c.minute);
  if (!Number.isInteger(hour) || hour < 0 || hour > 23 || !Number.isInteger(minute) || minute < 0 || minute > 59) {
    throw new Error('签到时间非法（hour 0-23 / minute 0-59）');
  }
  return { enabled: c.enabled === true, hour, minute };
}
function writeConfig(c) { core.atomicWrite(CFG_FILE, JSON.stringify(c, null, 2), 0o600); }

function plistContent(c) {
  const envXml = Object.entries(envPairs()).map(([k, v]) => `    <key>${xmlEscape(k)}</key>\n    <string>${xmlEscape(v)}</string>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xmlEscape(label())}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(process.execPath)}</string>
    <string>${xmlEscape(ONCE)}</string>
  </array>
  <key>WorkingDirectory</key><string>${xmlEscape(REPO)}</string>
  <key>EnvironmentVariables</key>
  <dict>
${envXml}
  </dict>
  <key>StartCalendarInterval</key>
  <dict>
    <key>Hour</key><integer>${c.hour}</integer>
    <key>Minute</key><integer>${c.minute}</integer>
  </dict>
  <key>RunAtLoad</key><false/>
  <key>StandardOutPath</key><string>${xmlEscape(path.join(os.tmpdir(), 'workdaddy-lite-checkin.out.log'))}</string>
  <key>StandardErrorPath</key><string>${xmlEscape(path.join(os.tmpdir(), 'workdaddy-lite-checkin.err.log'))}</string>
</dict>
</plist>
`;
}
function serviceContent() {
  const envs = Object.entries(envPairs()).map(([k, v]) => `Environment="${k}=${v}"`).join('\n');
  return `[Unit]
Description=WorkBuddy Tools scheduled checkin (${profileKey()})

[Service]
Type=oneshot
WorkingDirectory="${REPO}"
ExecStart="${process.execPath}" "${ONCE}"
${envs}
`;
}
function timerContent(c) {
  return `[Unit]
Description=WorkBuddy Tools scheduled checkin timer (${profileKey()})

[Timer]
OnCalendar=*-*-* ${hhmm(c)}:00
Persistent=true
Unit=${unitName('service')}

[Install]
WantedBy=timers.target
`;
}
// 复用 autostart-watchdog.vbs 的隐藏启动机制：第 1 行 node、第 2 行入口脚本、其余 KEY=VALUE
function writeWinEnvFile() {
  const file = winEnvFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lines = [process.execPath, ONCE, ...Object.entries(envPairs()).filter(([k]) => k !== 'PATH').map(([k, v]) => `${k}=${v}`)];
  fs.writeFileSync(file, Buffer.from(lines.join('\r\n') + '\r\n', 'utf16le'), { mode: 0o600 });
  return file;
}

function run(cmd, args) {
  return new Promise((resolve) => {
    try {
      const child = execFile(cmd, args, { timeout: 15000, windowsHide: true }, (err, stdout, stderr) =>
        resolve({ ok: !err, out: String(stdout || '').trim(), err: err ? String(stderr || err.message).slice(0, 300) : '' }));
      child.on?.('error', (e) => resolve({ ok: false, out: '', err: String(e && e.message || 'spawn error').slice(0, 300) }));
    } catch (e) { resolve({ ok: false, out: '', err: String(e && e.message || 'spawn error').slice(0, 300) }); }
  });
}

async function status() {
  const c = readConfig();
  const base = { ok: true, config: c, at: hhmm(c), platform: process.platform, task: '' };
  if (process.platform === 'darwin') {
    const file = plistPath(), exists = fs.existsSync(file);
    const loaded = exists ? (await run('launchctl', ['print', `gui/${process.getuid()}/${label()}`])).ok : false;
    return { ...base, supported: true, platformKind: 'launchd', enabled: exists, loaded, task: label(), file, content: exists ? fs.readFileSync(file, 'utf8') : plistContent(c) };
  }
  if (process.platform === 'linux') {
    const tf = unitPath('timer'), exists = fs.existsSync(tf);
    const enabled = exists ? (await run('systemctl', ['--user', 'is-enabled', unitName('timer')])).ok : false;
    return { ...base, supported: true, platformKind: 'systemd', enabled, loaded: enabled, task: unitName('timer'), file: tf,
      content: timerContent(c), serviceContent: serviceContent() };
  }
  if (process.platform === 'win32') {
    const name = winTaskName();
    const enabled = (await run('schtasks', ['/Query', '/TN', name])).ok;
    return { ...base, supported: true, platformKind: 'schtasks', enabled, loaded: enabled, task: name, content: winTaskRun() };
  }
  return { ...base, supported: false, enabled: false, note: '当前平台不支持自动设置' };
}

async function install(patch = {}) {
  const c = validate({ ...patch, enabled: true });
  writeConfig({ ...c, decided: true });
  if (process.platform === 'darwin') {
    const file = plistPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, plistContent(c), { mode: 0o644 });
    await run('launchctl', ['bootout', `gui/${process.getuid()}/${label()}`]);
    const r = await run('launchctl', ['bootstrap', `gui/${process.getuid()}`, file]);
    if (!r.ok) return { ok: false, error: 'launchctl bootstrap 失败: ' + r.err, config: c };
    core.log('schedcheckin', `系统定时签到已开启（${label()} @ ${hhmm(c)}）`);
    return { ok: true, enabled: true, config: c, file };
  }
  if (process.platform === 'linux') {
    const sf = unitPath('service'), tf = unitPath('timer');
    fs.mkdirSync(path.dirname(tf), { recursive: true });
    fs.writeFileSync(sf, serviceContent(), { mode: 0o644 });
    fs.writeFileSync(tf, timerContent(c), { mode: 0o644 });
    await run('systemctl', ['--user', 'daemon-reload']);
    const r = await run('systemctl', ['--user', 'enable', '--now', unitName('timer')]);
    if (!r.ok) return { ok: false, error: r.err, config: c };
    core.log('schedcheckin', `系统定时签到已开启（${unitName('timer')} @ ${hhmm(c)}）`);
    return { ok: true, enabled: true, config: c, file: tf };
  }
  if (process.platform === 'win32') {
    const name = winTaskName();
    const envFile = writeWinEnvFile();
    const r = await run('schtasks', ['/Create', '/F', '/SC', 'DAILY', '/ST', hhmm(c), '/TN', name, '/TR', winTaskRun()]);
    if (!r.ok) { try { fs.unlinkSync(envFile); } catch (_) {} return { ok: false, error: 'schtasks 创建失败: ' + r.err, config: c }; }
    core.log('schedcheckin', `系统定时签到已开启（${name} @ ${hhmm(c)}）`);
    return { ok: true, enabled: true, config: c, task: name };
  }
  return { ok: false, error: '当前平台暂不支持自动设置' };
}

async function uninstall() {
  const c = { ...readConfig(), enabled: false };
  if (process.platform === 'darwin') {
    await run('launchctl', ['bootout', `gui/${process.getuid()}/${label()}`]);
    try { fs.unlinkSync(plistPath()); } catch (_) {}
  } else if (process.platform === 'linux') {
    await run('systemctl', ['--user', 'disable', '--now', unitName('timer')]);
    for (const k of ['service', 'timer']) { try { fs.unlinkSync(unitPath(k)); } catch (_) {} }
    await run('systemctl', ['--user', 'daemon-reload']);
  } else if (process.platform === 'win32') {
    await run('schtasks', ['/Delete', '/F', '/TN', winTaskName()]);
    try { fs.unlinkSync(winEnvFile()); } catch (_) {}
  }
  writeConfig({ ...c, decided: true });
  core.log('schedcheckin', '系统定时签到已关闭');
  return { ok: true, enabled: false, config: { ...c, decided: true } };
}

// daemon 首次启动默认开启：仅在「从未决策过」且系统任务未安装、平台支持时自动 install。
// 用户显式关闭（uninstall 写 decided:true）后不再拉起；已存在任务只补记决策，不重复安装。
function shouldAutoEnable(c, st) {
  if (!c || c.decided === true) return false;
  if (!st || st.supported !== true || st.enabled === true) return false;
  return true;
}
async function ensureDefault() {
  const c = readConfig();
  const st = await status();
  if (!shouldAutoEnable(c, st)) {
    if (c.decided !== true && st.enabled === true) writeConfig({ ...c, decided: true });
    return { ok: true, enabled: st.enabled, skipped: c.decided === true ? 'decided' : (st.enabled ? 'already-installed' : 'unsupported') };
  }
  const r = await install({ hour: c.hour, minute: c.minute });
  // 安装失败（如 launchd domain 不可用）时撤销决策，下次启动可重试；否则 decided:true 会永久锁死自动开启
  if (r && r.ok === false) writeConfig({ ...readConfig(), decided: false });
  return r;
}

// 一次性签到：复用 daemon 数据面，不依赖 HTTP 回环（daemon 挂掉时系统任务仍可执行）
async function runOnce() {
  const pool = require('./pool.js');
  const checkin = require('./checkin.js');
  const uids = pool.listAccounts().filter((a) => !a.missing && a.enabled !== false).map((a) => a.uid);
  const results = await checkin.checkinAll(uids);
  core.log('schedcheckin', `按点签到完成 ${results.filter((r) => r.ok).length}/${results.length}`);
  return { ok: true, at: Date.now(), results };
}

module.exports = { status, install, uninstall, runOnce, ensureDefault, shouldAutoEnable, readConfig, validate, plistContent, serviceContent, timerContent, hhmm, winTaskRun, label, winTaskName, plistPath, unitPath, unitName, writeWinEnvFile, CFG_FILE };
