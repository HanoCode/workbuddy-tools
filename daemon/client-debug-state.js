'use strict';
// client-debug-state.js —— 运行期「客户端在跑但调试端口丢失」检测（纯函数状态机，可单测）。
// 背景：WorkBuddy 官方自动更新后自重启，新进程不带 --remote-debugging-port，
// daemon 表现为「进程在跑但 CDP 永远连不上」。这里只做检测与状态暴露，不静默杀进程；
// 恢复由用户在状态页一键触发（POST /api/client/relaunch），与原版 WorkDaddy 语义一致。
const CLIENT_DEBUG_MISS_THRESHOLD = 3;
const state = { consecutiveMiss: 0, needsDebugRelaunch: false, updatedAt: 0 };

function snapshot() { return { ...state }; }

function reset(writeLog = () => {}) {
  state.consecutiveMiss = 0;
  if (state.needsDebugRelaunch) {
    state.needsDebugRelaunch = false;
    state.updatedAt = Date.now();
    writeLog('客户端调试端口已恢复，清除 needsDebugRelaunch');
  }
  return snapshot();
}

// clientRunning: true=进程在跑 / false=没跑 / null=未知（探测失败时不计数，避免误报）
function update({ cdpConnected, cdpReachable, clientRunning }, writeLog = () => {}) {
  if (cdpConnected || cdpReachable || clientRunning === false) return reset(writeLog);
  if (clientRunning !== true) return snapshot();
  state.consecutiveMiss += 1;
  if (state.consecutiveMiss >= CLIENT_DEBUG_MISS_THRESHOLD && !state.needsDebugRelaunch) {
    state.needsDebugRelaunch = true;
    state.updatedAt = Date.now();
    writeLog('检测到 WorkBuddy 正在运行但调试端口不可达（疑似官方自动更新后重启），请在状态页一键恢复');
  }
  return snapshot();
}

module.exports = { CLIENT_DEBUG_MISS_THRESHOLD, update, reset, snapshot };
