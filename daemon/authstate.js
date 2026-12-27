'use strict';
// authstate.js —— 应用级活跃身份探测（轻量校验信号）。
// 客户端在接受新的登录存储后会更新 observation 文件：
//   ~/.workbuddy/auth/workbuddy-desktop[-dev].info.<suffix>.observation.json
//   {version, identity:{userId, accountType}, sessionId, active, updatedAt}
// 切换写入凭据 → 客户端启动/重读 → observation.identity.userId 变为目标 uid。
// 供切换流程校验「身份是否已翻转」（比 CDP 抓 JWT 轻量且不受窗口失焦影响）。
const fs = require('node:fs');
const path = require('node:path');
const { APP_AUTH_DIR } = require('./pool.js');
const { sleep } = require('./core.js');

// 读当前活跃身份 uid（取 mtime 最新的 observation；active=True 优先）
function readActiveUid() {
  let best = null;
  let bestM = -1;
  let files = [];
  try { files = fs.readdirSync(APP_AUTH_DIR).filter((f) => f.endsWith('.observation.json')); } catch (_) { return null; }
  for (const f of files) {
    const full = path.join(APP_AUTH_DIR, f);
    try {
      const d = JSON.parse(fs.readFileSync(full, 'utf8'));
      const uid = d && d.identity && d.identity.userId;
      if (!uid) continue;
      const m = fs.statSync(full).mtimeMs;
      const active = d.active === 'True' || d.active === true;
      if (active && m > bestM) { best = uid; bestM = m; }
      else if (!best && m > bestM) { best = uid; bestM = m; }
    } catch (_) {}
  }
  return best;
}

// 等待活跃身份变为期望 uid（切换后 observation 更新有延迟）
async function waitForUid(expectedUid, timeoutMs = 20000) {
  const want = String(expectedUid || '');
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const uid = readActiveUid();
    if (uid === want) return true;
    if (Date.now() > deadline) return readActiveUid() === want;
    await sleep(500);
  }
}

module.exports = { readActiveUid, waitForUid };
