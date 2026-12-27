#!/usr/bin/env bash
# stop.sh —— 停止 WorkDaddy Lite（daemon 退出后面板不再注入；WorkBuddy 本体不受影响，可继续正常使用）
set -uo pipefail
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
echo "提示：WorkBuddy 仍以调试模式运行；下次直接双击打开 WorkBuddy 即恢复普通模式（无面板）。"
