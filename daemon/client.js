'use strict';
// client.js —— WorkBuddy 客户端进程管理（macOS 优先）：精确身份退出 + 调试模式重启。
// 安全：只按官方安装路径匹配进程，绝不按镜像名批量杀。
const { exec } = require('node:child_process');
const { IS_MAC, log } = require('./core.js');


function appBinFor({ appBin } = {}) {
  // 路径自动发现：显式参数 → WD_APP_BIN → workbuddy-target.json → 扫描 /Applications 等（见 appdiscover.js）
  return appBin || require('./appdiscover.js').resolveAppBin({ profile: 'workbuddy-cn' }) || '/Applications/WorkBuddy.app/Contents/MacOS/Electron';
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

// 优雅退出官方客户端（osascript quit → 兜底精确 pkill 安装路径）
async function quitClient(appBin) {
  const bin = appBin || appBinFor();
  const base = String(bin || '');
  const appName = /WorkBuddy\s*AI\.app/i.test(base) ? 'WorkBuddy AI' : /CodeBuddy/.test(base) ? 'CodeBuddy' : 'WorkBuddy';
  await new Promise((r) => { exec(`osascript -e 'quit app "${appName}"'`, () => r()); });
  for (let i = 0; i < 20; i++) {
    await sleep(500);
    if (!running(bin)) return true;
  }
  try { require('node:child_process').execSync(`pkill -f "${bin.replace(/\//g, '\\/')}"`, { timeout: 5000 }); } catch (_) {}
  for (let i = 0; i < 10; i++) { await sleep(500); if (!running(bin)) return true; }
  return false;
}

function running(bin) {
  try {
    require('node:child_process').execSync(`pgrep -f "${bin.replace(/\//g, '\\/')}"`, { timeout: 5000, stdio: 'ignore' });
    return true;
  } catch (_) { return false; }
}

// 重启客户端：quit → 以 NODE_ENV=development + 调试端口拉起 → 等待 CDP 就绪。
// NODE_ENV=development 必须带上：5.14+ 只在此模式保留调试参数（见分析文档 3.1）。
async function restartClient({ appBin, cdpPort = 9222, log: writeLog = () => {} } = {}) {
  const bin = appBinFor({ appBin });
  writeLog(`重启客户端（${path0(bin)}）…`);
  await quitClient(bin);
  const env = {
    ...process.env,
    NODE_ENV: 'development',
    WORKBUDDY_REMOTE_DEBUGGING_PORT: String(cdpPort),
  };
  const child = require('node:child_process').spawn(bin, [`--remote-debugging-port=${cdpPort}`], {
    env, detached: true, stdio: 'ignore',
  });
  child.unref();
  // 等 CDP 就绪（最多 30s）
  for (let i = 0; i < 60; i++) {
    await sleep(500);
    try {
      const r = await fetch(`http://127.0.0.1:${cdpPort}/json/version`, { signal: AbortSignal.timeout(1000) });
      if (r.ok) { writeLog('客户端已就绪（CDP 开放）'); return true; }
    } catch (_) {}
  }
  throw new Error('CDP 30s 未就绪');
}

function path0(p) { return String(p || '').slice(0, 60); }

module.exports = { restartClient, quitClient, appBinFor };
