#!/usr/bin/env bash
# stop.sh —— 停止 WorkBuddy Tools，并以普通模式重启 WorkBuddy（清掉注入面板与调试模式）
# PROFILE=ai 时对应 WorkBuddy AI；STOP_NO_CLIENT_RESTART=1 可跳过客户端重启
set -uo pipefail
PROFILE="${PROFILE:-cn}"
if [ "$PROFILE" = "ai" ]; then APP_NAME="WorkBuddy AI"; else APP_NAME="WorkBuddy"; fi
APP_BIN="/Applications/$APP_NAME.app/Contents/MacOS/Electron"
DATA_DIR="$HOME/Library/Application Support/WorkDaddy"
PID_FILE="$DATA_DIR/workdaddy-lite.pid"

if [ -f "$PID_FILE" ]; then
  PID=$(cat "$PID_FILE" 2>/dev/null || true)
  if [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null; then
    kill "$PID" && echo "✓ daemon 已停止（pid ${PID}）"
  fi
  rm -f "$PID_FILE"
else
  pkill -f "workbuddy-tools/daemon/daemon.js" 2>/dev/null && echo "✓ daemon 已停止" || echo "daemon 未在运行"
fi

if [ "${STOP_NO_CLIENT_RESTART:-0}" = "1" ]; then
  echo "提示：WorkBuddy 仍以调试模式运行；下次直接双击打开 WorkBuddy 即恢复普通模式（无面板）。"
  exit 0
fi

if pgrep -f "$APP_BIN" >/dev/null 2>&1; then
  osascript -e "quit app \"$APP_NAME\"" >/dev/null 2>&1 || true
  for i in $(seq 1 20); do
    pgrep -f "$APP_BIN" >/dev/null 2>&1 || break
    sleep 0.5
  done
  pkill -f "$APP_BIN" 2>/dev/null || true
  open -a "$APP_NAME"
  echo "✓ $APP_NAME 已以普通模式重启（注入面板已清除）"
else
  echo "$APP_NAME 未在运行，无需重启"
fi
