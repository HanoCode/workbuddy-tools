#!/usr/bin/env bash
# relaunch-with-cdp.sh —— 一键启动 WorkBuddy Tools（macOS）
# 行为：确保 daemon 运行 → 以调试端口拉起 WorkBuddy → 面板自动注入。
# 说明：面板注入是纯 UI 挂载，不修改官方任何文件；关闭工具时用 scripts/stop.sh。
set -uo pipefail

DIR="$(cd "$(dirname "$0")/.." && pwd)"
PROFILE="${PROFILE:-cn}"
if [ "$PROFILE" = "ai" ]; then
  APP_BIN="/Applications/WorkBuddy AI.app/Contents/MacOS/Electron"
  APP_NAME="WorkBuddy AI"
  CDP_PORT="${WBSWITCH_CDP_PORT:-9225}"
  UI_PORT="${WBSWITCH_PORT:-47836}"
  DATA_DIR="$HOME/Library/Application Support/WorkDaddy-AI-lite"
  AUTH_FILE="$HOME/Library/Application Support/CodeBuddyExtension/Data/Public/auth/workbuddy-desktop-ai.info"
  export WD_APP_BIN="$APP_BIN"
else
  APP_BIN="/Applications/WorkBuddy.app/Contents/MacOS/Electron"
  APP_NAME="WorkBuddy"
  CDP_PORT="${WBSWITCH_CDP_PORT:-9222}"
  UI_PORT="${WBSWITCH_PORT:-47832}"
  DATA_DIR="$HOME/Library/Application Support/WorkDaddy"
  AUTH_FILE="$HOME/Library/Application Support/CodeBuddyExtension/Data/Public/auth/workbuddy-desktop.info"
  export WD_APP_BIN="$APP_BIN"
fi
LOG="$DATA_DIR/daemon-lite.log"
PID_FILE="$DATA_DIR/workdaddy-lite.pid"

[ -x "$APP_BIN" ] || { echo "未找到 WorkBuddy：$APP_BIN"; exit 1; }

say() { printf '%s\n' "$*"; }

daemon_running() { curl -sf --max-time 1 "http://127.0.0.1:$UI_PORT/api/status" >/dev/null 2>&1; }

cdp_open() { curl -sf --max-time 1 "http://127.0.0.1:$CDP_PORT/json/version" >/dev/null 2>&1; }

start_daemon() {
  # 清杀占用 UI 端口的旧 daemon 实例（避免旧代码僵尸占端口、新实例 EADDRINUSE 退出）
  for p in $(lsof -nP -iTCP:"$UI_PORT" -sTCP:LISTEN -t 2>/dev/null); do
    kill "$p" 2>/dev/null || true
  done
  sleep 1
  if daemon_running; then say "✓ daemon 已在运行"; return 0; fi
  say "→ 启动 daemon（端口 ${UI_PORT}）…"
  # NODE_ENV=development 与客户端启动模式对齐：daemon 的应用级存储指针指向 -dev 文件
  NODE_ENV=development WD_DATA_DIR="$DATA_DIR" WD_AUTH_FILE="$AUTH_FILE" WD_APP_BIN="$APP_BIN" \
    WBSWITCH_PORT="$UI_PORT" WBSWITCH_CDP_PORT="$CDP_PORT" \
    nohup node "$DIR/daemon/daemon.js" >>"$LOG" 2>&1 &
  echo $! > "$PID_FILE"
  for i in $(seq 1 20); do daemon_running && break; sleep 0.5; done
  daemon_running && say "✓ daemon 就绪" || { say "✗ daemon 启动失败，日志：$LOG"; tail -20 "$LOG"; exit 1; }
}

relaunch_client() {
  if cdp_open; then say "✓ WorkBuddy 已带调试端口运行"; return 0; fi
  say "→ 重启 WorkBuddy（带调试端口 ${CDP_PORT}）…"
  osascript -e 'quit app "WorkBuddy"' >/dev/null 2>&1 || true
  for i in $(seq 1 20); do pgrep -f "WorkBuddy.app/Contents/MacOS/Electron" >/dev/null 2>&1 || break; sleep 0.5; done
  # 兜底精确杀进程（仅匹配官方安装路径，不误伤其他 Electron 应用）
  pgrep -f "WorkBuddy.app/Contents/MacOS/Electron" >/dev/null 2>&1 && pkill -f "WorkBuddy.app/Contents/MacOS/Electron" 2>/dev/null
  sleep 1
  # WorkBuddy 5.14+ 启动早期会剥离 CLI 调试参数，除非应用内 dev-tools 开关打开。
  # 官方开关：NODE_ENV=development（workbuddy-product-config isDevToolsEnabled），
  # 打开后：剥离跳过 + 应用自行 appendSwitch(remote-debugging-port=WORKBUDDY_REMOTE_DEBUGGING_PORT)。
  # CLI flag 一并保留（Chromium 原生解析，双保险）。
  NODE_ENV=development WORKBUDDY_REMOTE_DEBUGGING_PORT="$CDP_PORT" \
    nohup "$APP_BIN" "--remote-debugging-port=$CDP_PORT" >/dev/null 2>&1 &
  for i in $(seq 1 60); do cdp_open && break; sleep 0.5; done
  cdp_open && say "✓ WorkBuddy 已就绪（CDP 开放）" || { say "✗ CDP 未开放，日志与排查见 README"; exit 1; }
}

wait_injected() {
  say "→ 等待面板注入…"
  for i in $(seq 1 30); do
    # 取首个 injected 字段（原贪婪 sed 会命中 JSON 里最后一次出现，多实例状态时可能取错）
    ok=$(curl -sf --max-time 1 "http://127.0.0.1:$UI_PORT/api/status" | grep -o '"injected":[a-z]*' | head -1 | cut -d: -f2)
    [ "$ok" = "true" ] && { say "✓ 面板已注入 ${APP_NAME}（右下角蓝色机器人按钮）"; return 0; }
    sleep 1
  done
  say "… 尚未确认注入。查看 http://127.0.0.1:$UI_PORT/console 与 $LOG"
  exit 0
}

mkdir -p "$DATA_DIR"
start_daemon
relaunch_client
wait_injected
say "完成。面板收起/展开：点右下角机器人按钮；停止工具：bash scripts/stop.sh"
