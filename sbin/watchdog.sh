#!/usr/bin/env bash
# watchdog.sh —— 守护进程启停（watchdog 拉起 daemon，异常退出指数退避重启）
# 用法:
#   sbin/watchdog.sh start     # 后台启动 watchdog（日志: <DATA_DIR>/watchdog.log）
#   sbin/watchdog.sh stop      # 优雅停止（touch watchdog.stop，连同 daemon 一起退出）
#   sbin/watchdog.sh status    # 查看状态
set -uo pipefail
DIR="$(cd "$(dirname "$0")/.." && pwd)"
DATA_DIR="${WD_DATA_DIR:-$HOME/Library/Application Support/WorkDaddy}"
PID_FILE="$DATA_DIR/watchdog.pid"
STOP_FILE="$DATA_DIR/watchdog.stop"

case "${1:-status}" in
  start)
    if [ -f "$PID_FILE" ] && kill -0 "$(cat "$PID_FILE")" 2>/dev/null; then
      echo "watchdog 已在运行（pid $(cat "$PID_FILE")）"; exit 0
    fi
    nohup node "$DIR/daemon/watchdog.js" >/dev/null 2>&1 &
    echo "✓ watchdog 已启动（pid $!）"
    ;;
  stop)
    if [ -f "$PID_FILE" ] && kill -0 "$(cat "$PID_FILE")" 2>/dev/null; then
      touch "$STOP_FILE"
      for _ in 1 2 3 4 5 6 7 8 9 10; do
        kill -0 "$(cat "$PID_FILE" 2>/dev/null)" 2>/dev/null || break
        sleep 0.5
      done
      echo "✓ watchdog 已停止"
    else
      echo "watchdog 未在运行"
    fi
    ;;
  status)
    if [ -f "$PID_FILE" ] && kill -0 "$(cat "$PID_FILE")" 2>/dev/null; then
      echo "watchdog 运行中（pid $(cat "$PID_FILE")）"
    else
      echo "watchdog 未运行"
    fi
    ;;
  *) echo "用法: $0 {start|stop|status}"; exit 1 ;;
esac
