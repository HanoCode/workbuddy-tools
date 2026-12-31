'use strict';
// 系统级定时签到：配置校验与三平台任务内容（不真的安装/卸载系统任务，不出网）
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-schedcheckin-'));
process.env.WD_DATA_DIR = path.join(TMP, 'data');
fs.mkdirSync(process.env.WD_DATA_DIR, { recursive: true });
const s = require('../daemon/scheduled-checkin.js');
const ROOT = path.join(__dirname, '..');

test('默认配置与时间校验（默认开启 09:05，等待首次决策）', () => {
  const c = s.readConfig();
  assert.strictEqual(c.enabled, true);
  assert.strictEqual(c.decided, false);
  assert.strictEqual(c.hour, 9);
  assert.strictEqual(c.minute, 5);
  assert.strictEqual(s.hhmm(c), '09:05');
  assert.deepStrictEqual(s.validate({ hour: 23, minute: 59 }), { enabled: true, hour: 23, minute: 59 });
  assert.throws(() => s.validate({ hour: 24 }), /时间非法/);
  assert.throws(() => s.validate({ minute: -1 }), /时间非法/);
  assert.throws(() => s.validate({ minute: 'x' }), /时间非法/);
});

test('macOS plist：按点触发、指向一次性签到入口、环境变量注入', () => {
  const p = s.plistContent({ hour: 8, minute: 30, enabled: true });
  assert.ok(p.includes('<key>StartCalendarInterval</key>'));
  assert.ok(p.includes('<key>Hour</key><integer>8</integer>'));
  assert.ok(p.includes('<key>Minute</key><integer>30</integer>'));
  assert.ok(p.includes('checkin-once.js'));
  assert.ok(p.includes('<key>RunAtLoad</key><false/>'), '不应登录即签到');
  assert.ok(p.includes(process.execPath));
});

test('Linux systemd timer：OnCalendar 按点、Persistent、指向 oneshot service', () => {
  const t = s.timerContent({ hour: 8, minute: 30 });
  assert.ok(t.includes('OnCalendar=*-*-* 08:30:00'));
  assert.ok(t.includes('Persistent=true'));
  assert.ok(t.includes('Unit=' + s.unitName('service')));
  const svc = s.serviceContent();
  assert.ok(svc.includes('Type=oneshot'));
  assert.ok(svc.includes('checkin-once.js'));
  assert.ok(svc.includes(process.execPath));
});

test('Windows 任务：复用隐藏 vbs，命令行只有两个路径（避开 262 字符上限）', () => {
  const cmd = s.winTaskRun();
  assert.ok(cmd.includes('autostart-watchdog.vbs'));
  assert.ok(cmd.includes('scheduled-checkin-env.txt'));
  assert.ok(cmd.length < 262, `命令行过长 ${cmd.length}`);
  assert.ok(s.winTaskName().startsWith('WorkDaddyLite-Checkin-'));
  const f = s.writeWinEnvFile();
  const text = Buffer.from(fs.readFileSync(f)).toString('utf16le');
  const lines = text.split('\r\n').filter(Boolean);
  assert.strictEqual(lines[0], process.execPath);
  assert.ok(lines[1].endsWith('checkin-once.js'));
});

test('一次性签到入口存在且为纯 Node 脚本', () => {
  const f = path.join(ROOT, 'bin', 'checkin-once.js');
  assert.ok(fs.existsSync(f));
  const src = fs.readFileSync(f, 'utf8');
  assert.ok(src.includes('scheduled-checkin.js') && src.includes('runOnce'));
  const requires = [...src.matchAll(/require\('([^']+)'\)/g)].map((m) => m[1]);
  assert.ok(requires.every((r) => r.startsWith('node:') || r.startsWith('./') || r.startsWith('../')), '仅允许内置模块与本地文件');
});
