'use strict';
// autostart.js —— 开机自启（登录后自动拉起 watchdog → daemon）。
// macOS：~/Library/LaunchAgents/com.workdaddy.lite.<profile>.plist（RunAtLoad；KeepAlive 交给 watchdog）
// Linux：~/.config/systemd/user/workdaddy-lite-<profile>.service
// Windows：schtasks 计划任务（ONLOGON，cmd /c 注入环境变量后启动 watchdog；不写注册表）。
// 安全边界：只写用户级自启项；plist 用绝对路径调用仓库内 watchdog.js；禁用即卸载并删文件。
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { log } = require('./core.js');

const REPO = path.resolve(__dirname, '..');
const WATCHDOG = path.join(__dirname, 'watchdog.js');

function profileKey() {
  if (process.env.WD_PROFILE) return String(process.env.WD_PROFILE).replace(/[^a-z0-9-]/gi, '');
  const port = Number(process.env.WBSWITCH_PORT || 47832);
  return port === 47832 ? 'cn' : `p${port}`;
}
function label() { return `com.workdaddy.lite.${profileKey()}`; }
function plistPath() { return path.join(os.homedir(), 'Library', 'LaunchAgents', label() + '.plist'); }
function unitName() { return `workdaddy-lite-${profileKey()}.service`; }
function unitPath() { return path.join(os.homedir(), '.config', 'systemd', 'user', unitName()); }
function winTaskName() { return `WorkDaddyLite-${profileKey()}`; }
function winTaskRun() {
  // 用 cmd /c 注入与当前实例一致的环境变量后启动 watchdog（任务计划不继承 shell 环境）
  const envs = envPairs();
  const sets = Object.entries(envs).filter(([k]) => k !== 'PATH').map(([k, v]) => `set "${k}=${v}"`).join(' && ');
  return `cmd.exe /c ${sets ? sets + ' && ' : ''}"${process.execPath}" "${WATCHDOG}"`;
}

function envPairs() {
  const keys = ['WD_DATA_DIR', 'WD_AUTH_FILE', 'WD_APP_BIN', 'WD_WB_ROOT', 'WBSWITCH_PORT', 'WBSWITCH_CDP_PORT', 'WD_BOOT_CLIENT'];
  const out = {};
  for (const k of keys) if (process.env[k]) out[k] = process.env[k];
  return out;
}
function xmlEscape(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }

function plistContent() {
  const envXml = Object.entries(envPairs()).map(([k, v]) => `    <key>${xmlEscape(k)}</key>\n    <string>${xmlEscape(v)}</string>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xmlEscape(label())}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(process.execPath)}</string>
    <string>${xmlEscape(WATCHDOG)}</string>
  </array>
  <key>WorkingDirectory</key><string>${xmlEscape(REPO)}</string>
  <key>EnvironmentVariables</key>
  <dict>
${envXml}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key>
  <dict>
    <!-- 非 0 退出（含被 kill -9）由 launchd 重新拉起；优雅退出（watchdog.stop / SIGTERM）不重启 -->
    <key>SuccessfulExit</key><false/>
  </dict>
  <key>ProcessType</key><string>Interactive</string>
  <key>StandardOutPath</key><string>${xmlEscape(path.join(os.tmpdir(), 'workdaddy-lite.out.log'))}</string>
  <key>StandardErrorPath</key><string>${xmlEscape(path.join(os.tmpdir(), 'workdaddy-lite.err.log'))}</string>
</dict>
</plist>
`;
}

function unitContent() {
  // 全部加引号：repo / 数据目录路径含空格时 systemd 的无引号值会被按空白拆分
  const envs = Object.entries(envPairs()).map(([k, v]) => `Environment="${k}=${v}"`).join('\n');
  return `[Unit]
Description=WorkBuddy Tools watchdog (${profileKey()})
After=graphical-session.target

[Service]
Type=simple
WorkingDirectory="${REPO}"
ExecStart="${process.execPath}" "${WATCHDOG}"
Restart=on-failure
RestartSec=3
${envs}

[Install]
WantedBy=default.target
`;
}

function run(cmd, args) {
  return new Promise((resolve) => execFile(cmd, args, { timeout: 15000 }, (err, stdout, stderr) => resolve({ ok: !err, out: String(stdout || '').trim(), err: err ? String(stderr || err.message).slice(0, 300) : '' })));
}

async function status() {
  if (process.platform === 'darwin') {
    const file = plistPath();
    const exists = fs.existsSync(file);
    let loaded = false;
    if (exists) { const r = await run('launchctl', ['print', `gui/${process.getuid()}/${label()}`]); loaded = r.ok; }
    return { ok: true, supported: true, platform: 'launchd', enabled: exists, loaded, label: label(), file, content: exists ? fs.readFileSync(file, 'utf8') : plistContent() };
  }
  if (process.platform === 'linux') {
    const file = unitPath();
    const exists = fs.existsSync(file);
    let enabled = false;
    if (exists) { const r = await run('systemctl', ['--user', 'is-enabled', unitName()]); enabled = r.ok; }
    return { ok: true, supported: true, platform: 'systemd', enabled, loaded: enabled, label: unitName(), file, content: exists ? fs.readFileSync(file, 'utf8') : unitContent() };
  }
  if (process.platform === 'win32') {
    const name = winTaskName();
    const r = await run('schtasks', ['/Query', '/TN', name]);
    return { ok: true, supported: true, platform: 'schtasks', enabled: r.ok, loaded: r.ok, label: name, task: winTaskRun(), note: '登录后以当前用户权限运行 watchdog' };
  }
  return { ok: true, supported: false, platform: process.platform, enabled: false, label: label(), note: '当前平台不支持自动设置' };
}

async function setEnabled(enabled) {
  if (process.platform === 'darwin') {
    const file = plistPath();
    if (enabled) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, plistContent(), { mode: 0o644 });
      await run('launchctl', ['bootout', `gui/${process.getuid()}/${label()}`]);
      const r = await run('launchctl', ['bootstrap', `gui/${process.getuid()}`, file]);
      if (!r.ok) return { ok: false, error: 'launchctl bootstrap 失败: ' + r.err, file };
      log('autostart', `开机自启已开启（${label()}）`);
      return { ok: true, enabled: true, file };
    }
    await run('launchctl', ['bootout', `gui/${process.getuid()}/${label()}`]);
    try { fs.unlinkSync(file); } catch (_) {}
    log('autostart', '开机自启已关闭');
    return { ok: true, enabled: false, file };
  }
  if (process.platform === 'linux') {
    const file = unitPath();
    if (enabled) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, unitContent(), { mode: 0o644 });
      await run('systemctl', ['--user', 'daemon-reload']);
      const r = await run('systemctl', ['--user', 'enable', '--now', unitName()]);
      return r.ok ? { ok: true, enabled: true, file } : { ok: false, error: r.err, file };
    }
    await run('systemctl', ['--user', 'disable', '--now', unitName()]);
    try { fs.unlinkSync(file); } catch (_) {}
    await run('systemctl', ['--user', 'daemon-reload']);
    return { ok: true, enabled: false, file };
  }
  if (process.platform === 'win32') {
    const name = winTaskName();
    if (enabled) {
      const r = await run('schtasks', ['/Create', '/F', '/SC', 'ONLOGON', '/TN', name, '/TR', winTaskRun()]);
      if (!r.ok) return { ok: false, error: 'schtasks 创建失败: ' + r.err };
      log('autostart', `开机自启已开启（${name}）`);
      return { ok: true, enabled: true, task: name };
    }
    const r = await run('schtasks', ['/Delete', '/F', '/TN', name]);
    log('autostart', '开机自启已关闭');
    return { ok: true, enabled: false, removed: r.ok };
  }
  return { ok: false, error: '当前平台暂不支持自动设置' };
}

module.exports = { status, setEnabled, plistPath, label };
