#!/usr/bin/env bash
# stop.sh —— 停止 WorkBuddy Tools daemon，并以普通模式重启 WorkBuddy（清掉注入面板与调试模式）
# PROFILE=ai 时对应 WorkBuddy AI（数据目录 WorkDaddy-AI-lite、端口 47836）；STOP_NO_CLIENT_RESTART=1 跳过客户端重启
# 定位顺序：daemon.lock（wdctl/daemon 唯一 PID 来源）→ 旧 workdaddy-lite.pid → 监听端口 → 进程路径兜底
set -uo pipefail
PROFILE="${PROFILE:-cn}"
if [ "$PROFILE" = "ai" ]; then
  APP_NAME="WorkBuddy AI"
  DATA_DIR="${WD_DATA_DIR:-$HOME/Library/Application Support/WorkDaddy-AI-lite}"
  PORT=47836
else
  APP_NAME="WorkBuddy"
  DATA_DIR="${WD_DATA_DIR:-$HOME/Library/Application Support/WorkDaddy}"
  PORT=47832
fi
APP_BIN="/Applications/$APP_NAME.app/Contents/MacOS/Electron"
# pgrep/pkill -f 用 ERE：APP_BIN 中的 '.' 必须转义，否则 .app 的点会匹配任意字符
APP_BIN_RE="${APP_BIN//./\\.}"

# 进程身份核验：pid 必须确实是本工具的 daemon（防 pidfile 陈旧 / pid 复用误杀）
is_daemon_pid() {
  ps -p "$1" -o command= 2>/dev/null | grep -q "daemon/daemon\.js"
}

PID=""
for f in "$DATA_DIR/daemon.lock" "$DATA_DIR/workdaddy-lite.pid"; do
  if [ -f "$f" ]; then
    p=$(grep -oE '[0-9]+' "$f" 2>/dev/null | head -1 || true)
    if [ -n "$p" ] && is_daemon_pid "$p"; then PID="$p"; break; fi
  fi
done
# 兜底 1：按端口找监听进程（daemon 必监听本机回环端口）
if [ -z "$PID" ]; then
  p=$(lsof -ti tcp:"$PORT" -sTCP:LISTEN 2>/dev/null | head -1 || true)
  if [ -n "$p" ] && is_daemon_pid "$p"; then PID="$p"; fi
fi

if [ -n "$PID" ]; then
  kill "$PID" && echo "✓ daemon 已停止（pid ${PID}，profile ${PROFILE}）"
else
  # 兜底 2：lock/端口都定位不到才按路径匹配——可能命中其它 profile 实例，先明示再执行
  pids=$(pgrep -f "daemon/daemon\.js" 2>/dev/null || true)
  if [ -n "$pids" ]; then
    echo "⚠ 未能从 ${DATA_DIR}/daemon.lock 或端口 ${PORT} 定位 daemon；按进程路径匹配到：$pids"
    echo "  （若同时运行多个 profile 实例将一并结束；如只想停指定实例请先设置 WD_DATA_DIR/PROFILE）"
    for p in $pids; do
      kill "$p" 2>/dev/null && echo "✓ 已停止 pid $p"
    done
  else
    echo "daemon 未在运行"
  fi
fi
rm -f "$DATA_DIR/workdaddy-lite.pid" 2>/dev/null || true

if [ "${STOP_NO_CLIENT_RESTART:-0}" = "1" ]; then
  echo "提示：WorkBuddy 仍以调试模式运行；下次直接双击打开 WorkBuddy 即恢复普通模式（无面板）。"
  exit 0
fi

if pgrep -f "$APP_BIN_RE" >/dev/null 2>&1; then
  osascript -e "quit app \"$APP_NAME\"" >/dev/null 2>&1 || true
  for i in $(seq 1 20); do
    pgrep -f "$APP_BIN_RE" >/dev/null 2>&1 || break
    sleep 0.5
  done
  pkill -f "$APP_BIN_RE" 2>/dev/null || true
  open -a "$APP_NAME"
  echo "✓ $APP_NAME 已以普通模式重启（注入面板已清除）"
else
  echo "$APP_NAME 未在运行，无需重启"
fi
