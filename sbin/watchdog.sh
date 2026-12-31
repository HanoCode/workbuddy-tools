#!/usr/bin/env bash
# watchdog.sh —— 守护进程启停（watchdog 拉起 daemon，异常退出指数退避重启）
# 用法:
#   sbin/watchdog.sh start     # 后台启动 watchdog（日志: <DATA_DIR>/watchdog.log）
#   sbin/watchdog.sh stop      # 优雅停止（touch watchdog.stop，连同 daemon 一起退出）
#   sbin/watchdog.sh status    # 查看状态
# PROFILE=ai 对应 WorkBuddy AI 实例（数据目录/端口与 dev.sh 一致）；WD_DATA_DIR 已设置时优先生效
set -uo pipefail
DIR="$(cd "$(dirname "$0")/.." && pwd)"
PROFILE="${PROFILE:-cn}"
# AI/CN 官方数据根彼此独立（原版 profiles.js）：不隔离会让 AI 实例读 CN 的会话库/凭据/模型配置
if [ "$PROFILE" = "ai" ]; then
  export WD_CLIENT_PROFILE="workbuddy-ai"
  export WD_WB_ROOT="$HOME/.workbuddy-ai"
  export WD_AUTH_FILE="${WD_AUTH_FILE:-$HOME/Library/Application Support/CodeBuddyExtension/Data/Public/auth/workbuddy-desktop-ai.info}"
  export WBSWITCH_PORT="${WBSWITCH_PORT:-47836}" WBSWITCH_CDP_PORT="${WBSWITCH_CDP_PORT:-9225}"
  WD_DATA_DIR="${WD_DATA_DIR:-$HOME/Library/Application Support/WorkDaddy-AI-lite}"
else
  export WD_CLIENT_PROFILE="workbuddy-cn"
  export WD_WB_ROOT="${WD_WB_ROOT:-$HOME/.workbuddy}"
  export WD_AUTH_FILE="${WD_AUTH_FILE:-$HOME/Library/Application Support/CodeBuddyExtension/Data/Public/auth/workbuddy-desktop.info}"
  WD_DATA_DIR="${WD_DATA_DIR:-$HOME/Library/Application Support/WorkDaddy}"
fi
export WD_APP_AUTH_DIR="$WD_WB_ROOT/auth"
export WD_MODELS_FILE="$WD_WB_ROOT/models.json"
export WD_DATA_DIR
DATA_DIR="$WD_DATA_DIR"
PID_FILE="$DATA_DIR/watchdog.pid"
STOP_FILE="$DATA_DIR/watchdog.stop"

wd_pid() { cat "$PID_FILE" 2>/dev/null || true; }
wd_alive() { [ -f "$PID_FILE" ] && kill -0 "$(wd_pid)" 2>/dev/null; }

case "${1:-status}" in
  start)
    if wd_alive; then
      echo "watchdog 已在运行（pid $(wd_pid)）"; exit 0
    fi
    nohup node "$DIR/daemon/watchdog.js" >/dev/null 2>&1 &
    sleep 1
    # 单例竞争可能让刚拉起的 watchdog 立即退出：确认存活的 pid 再报成功
    if wd_alive; then
      echo "✓ watchdog 已启动（pid $(wd_pid)）"
    else
      echo "✗ watchdog 启动失败（单例竞争或立即退出；日志: $DATA_DIR/watchdog.log）"
      exit 1
    fi
    ;;
  stop)
    if wd_alive; then
      touch "$STOP_FILE"
      ok=0
      for _ in 1 2 3 4 5 6 7 8 9 10; do
        kill -0 "$(wd_pid)" 2>/dev/null || { ok=1; break; }
        sleep 0.5
      done
      if [ "$ok" = "1" ]; then
        echo "✓ watchdog 已停止"
      else
        echo "✗ watchdog 停止超时（仍在运行，可检查 $STOP_FILE 或手动 kill $(wd_pid)）"
        exit 1
      fi
    else
      echo "watchdog 未在运行"
    fi
    ;;
  status)
    if wd_alive; then
      echo "watchdog 运行中（pid $(wd_pid)）"
    else
      echo "watchdog 未运行"
    fi
    ;;
  *) echo "用法: $0 {start|stop|status}"; exit 1 ;;
esac
