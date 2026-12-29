'use strict';
// authstate.js —— 应用级活跃身份探测（轻量校验信号）。
// 客户端在接受新的登录存储后会更新 observation 文件：
//   ~/.workbuddy/auth/workbuddy-desktop[-dev].info.<suffix>.observation.json
//   {version, identity:{userId, accountType}, sessionId, active, updatedAt}
// 切换写入凭据 → 客户端启动/重读 → observation.identity.userId 变为目标 uid。
// 供切换流程校验「身份是否已翻转」（比 CDP 抓 JWT 轻量且不受窗口失焦影响）。
const fs = require('node:fs');
const path = require('node:path');
const { APP_AUTH_DIR, APP_AUTH_FILE } = require('./pool.js');
const { sleep } = require('./core.js');

// 读当前活跃身份 uid（优先与客户端实际读取的登录文件变体对应的 active observation，
// 避免 dev / 非 dev 两个变体身份漂移时旧 observation 压过当前身份；其次取全局 mtime 最新的 active）
function readActiveUid() {
  const prefix = path.basename(APP_AUTH_FILE) + '.';
  let bestActive = null, bestActiveM = -1;
  let bestPreferred = null, bestPreferredM = -1;
  let bestAny = null, bestAnyM = -1;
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
      // active 与否分开记录：切号后旧账号 observation 被改写（active:false + 新 mtime），
      // 若与 inactive 混在一条判定里，旧 uid 可能压过 active 的目标 uid
      if (active && m > bestActiveM) { bestActive = uid; bestActiveM = m; }
      if (active && f.startsWith(prefix) && m > bestPreferredM) { bestPreferred = uid; bestPreferredM = m; }
      if (m > bestAnyM) { bestAny = uid; bestAnyM = m; }
    } catch (_) {}
  }
  return bestPreferred || bestActive || bestAny;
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
