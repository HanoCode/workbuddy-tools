#!/usr/bin/env node
'use strict';
// checkin-once.js —— 系统定时任务的一次性签到入口（纯 Node、零依赖、不依赖 daemon 在线）。
// 由 scheduled-checkin.js 安装的 launchd / systemd timer / schtasks 按点调用；
// 复用 daemon 的 checkin.js 数据面，凭据只在本机使用，不出网到任何第三方。
const core = require('../daemon/core.js');
const flags = core.nodeFlags();
if (flags.length && !process.execArgv.includes(flags[0])) {
  const { spawnSync } = require('node:child_process');
  const r = spawnSync(process.execPath, [...flags, __filename, ...process.argv.slice(2)], { stdio: 'inherit', env: process.env });
  process.exit(r.status == null ? 1 : r.status);
}

(async () => {
  const s = require('../daemon/scheduled-checkin.js');
  const r = await s.runOnce();
  const ok = (r.results || []).filter((x) => x.ok).length;
  console.log(JSON.stringify({ at: r.at, total: (r.results || []).length, ok }));
  process.exit((r.results || []).some((x) => x.ok === false && !x.skipped) ? 1 : 0);
})().catch((e) => { console.error('scheduled checkin failed: ' + e.message); process.exit(1); });
