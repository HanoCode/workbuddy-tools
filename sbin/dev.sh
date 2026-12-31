#!/usr/bin/env bash
# dev.sh —— 开发运行：前台 daemon（文件变更自动重启）+ 可选拉起客户端
# 用法:
#   sbin/dev.sh                 # CN profile（默认端口 47832/9222）
#   PROFILE=ai sbin/dev.sh      # AI profile（47836/9225）
#   sbin/dev.sh --no-client     # 只跑 daemon，不动客户端
set -uo pipefail
DIR="$(cd "$(dirname "$0")/.." && pwd)"
PROFILE="${PROFILE:-cn}"; NO_CLIENT="${1:-}"

if [ "$PROFILE" = "ai" ]; then
  export WD_CLIENT_PROFILE="workbuddy-ai"
  export WD_DATA_DIR="$HOME/Library/Application Support/WorkDaddy-AI-lite"
  export WD_AUTH_FILE="$HOME/Library/Application Support/CodeBuddyExtension/Data/Public/auth/workbuddy-desktop-ai.info"
  export WD_WB_ROOT="$HOME/.workbuddy-ai"
  export WD_APP_AUTH_DIR="$WD_WB_ROOT/auth"
  export WD_MODELS_FILE="$WD_WB_ROOT/models.json"
  export WBSWITCH_PORT=47836 WBSWITCH_CDP_PORT=9225
  APP_BIN="/Applications/WorkBuddy AI.app/Contents/MacOS/Electron"
else
  export WD_CLIENT_PROFILE="workbuddy-cn"
  export WD_DATA_DIR="$HOME/Library/Application Support/WorkDaddy"
  export WD_AUTH_FILE="$HOME/Library/Application Support/CodeBuddyExtension/Data/Public/auth/workbuddy-desktop.info"
  export WD_WB_ROOT="$HOME/.workbuddy"
  export WD_APP_AUTH_DIR="$WD_WB_ROOT/auth"
  export WD_MODELS_FILE="$WD_WB_ROOT/models.json"
  export WBSWITCH_PORT=47832 WBSWITCH_CDP_PORT=9222
  APP_BIN="/Applications/WorkBuddy.app/Contents/MacOS/Electron"
fi

# pgrep/pkill -f 用 ERE：APP_BIN 中的 '.' 必须转义，否则 .app 的点会匹配任意字符
APP_BIN_RE="${APP_BIN//./\\.}"
# node:sqlite 在 Node 22.5~22.12 需显式 flag（与 bin/wdctl.js nodeFlags 一致）
NODE_FLAG=""
case "$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 22)" in
  2[0-2]) NODE_FLAG="--experimental-sqlite" ;;
esac

echo "[dev] profile=$PROFILE api=$WBSWITCH_PORT cdp=$WBSWITCH_CDP_PORT data=$WD_DATA_DIR"

if [ "$NO_CLIENT" != "--no-client" ] && ! curl --noproxy '*' -sf --max-time 1 "http://127.0.0.1:$WBSWITCH_CDP_PORT/json/version" >/dev/null 2>&1; then
  echo "[dev] 拉起客户端（调试端口 $WBSWITCH_CDP_PORT）…"
  # 杀掉残留的旧客户端（按可执行文件路径精确匹配）
  pkill -f "$APP_BIN_RE" 2>/dev/null || true
  sleep 1
  # 对齐原版 launcher：LaunchServices 持有目标 app 身份，仅传 --remote-debugging-port
  TARGET_APP_BUNDLE="${APP_BIN%/Contents/MacOS/*}"
  /usr/bin/open -a "$TARGET_APP_BUNDLE" --args "--remote-debugging-port=$WBSWITCH_CDP_PORT"
fi

echo "[dev] daemon 前台运行（node --watch，改动 daemon/panel 自动重启；Ctrl+C 退出并重启 WorkBuddy 普通模式）"

cleanup() {
  trap - INT TERM
  kill "$WATCH_PID" 2>/dev/null || true
  wait "$WATCH_PID" 2>/dev/null || true
  PROFILE="$PROFILE" bash "$DIR/scripts/stop.sh"
  exit 0
}
trap cleanup INT TERM

node $NODE_FLAG --watch "$DIR/daemon/daemon.js" &
WATCH_PID=$!
wait "$WATCH_PID"
