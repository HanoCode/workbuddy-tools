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

# 回环探测必须绕开系统 http_proxy，避免代理劫持 127.0.0.1（对齐原版 curl_local）
curl_local() { curl --noproxy '*' "$@"; }
# pkill -f 用 ERE：APP_BIN 中的 '.' 必须转义，否则 .app 的点会匹配任意字符
APP_BIN_RE="${APP_BIN//./\\.}"

daemon_running() { curl_local -sf --max-time 1 "http://127.0.0.1:$UI_PORT/api/status" >/dev/null 2>&1; }

cdp_open() {
  local body
  body="$(curl_local -fsS --max-time 1 "http://127.0.0.1:$CDP_PORT/json/version" 2>/dev/null)" || return 1
  printf '%s' "$body" | grep -qiE 'WorkBuddy|CodeBuddy'
}

# 按官方安装路径精确取 PID（受限终端下 pgrep -f / ps 看不到 Electron 主进程，
# lsof -nP -c Electron -a -d txt 与 daemon/client.js 同口径过滤；行尾精确匹配，不误伤其他 Electron 应用）
app_pids() {
  lsof -nP -c Electron -a -d txt 2>/dev/null | awk -v bin="$APP_BIN" '
    substr($0, length($0) - length(bin) + 1) == bin { print $2 }' | sort -u
}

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
  osascript -e "quit app \"$APP_NAME\"" >/dev/null 2>&1 || true
  for i in $(seq 1 20); do [ -z "$(app_pids)" ] && break; sleep 0.5; done
  # 对齐原版：按官方安装路径精确 pkill -f（不按镜像名批量杀，不误伤其他 Electron 应用）
  pkill -f "$APP_BIN_RE" >/dev/null 2>&1 || true
  sleep 2
  if [ -n "$(app_pids)" ]; then pkill -9 -f "$APP_BIN_RE" >/dev/null 2>&1 || true; sleep 2; fi
  # 对齐原版 launcher（build-mac-dmg.sh）：LaunchServices 持有目标 app 身份，
  # 仅传 --remote-debugging-port，不注入 NODE_ENV / WORKBUDDY_REMOTE_DEBUGGING_PORT。
  TARGET_APP_BUNDLE="${APP_BIN%/Contents/MacOS/*}"
  /usr/bin/open -a "$TARGET_APP_BUNDLE" --args "--remote-debugging-port=$CDP_PORT" || {
    say "✗ open -a 启动失败：$TARGET_APP_BUNDLE"; exit 1;
  }
  for i in $(seq 1 120); do cdp_open && break; sleep 0.5; done
  cdp_open && say "✓ WorkBuddy 已就绪（CDP 开放）" || { say "✗ CDP 未开放，日志与排查见 README"; exit 1; }
}

wait_injected() {
  say "→ 等待面板注入…"
  local token="" ok
  [ -f "$DATA_DIR/.api-token" ] && token="$(cat "$DATA_DIR/.api-token")"
  for i in $(seq 1 45); do
    # 取首个 injected 字段（原贪婪 sed 会命中 JSON 里最后一次出现，多实例状态时可能取错）
    ok=$(curl_local -sf --max-time 1 "http://127.0.0.1:$UI_PORT/api/status" | grep -o '"injected":[a-z]*' | head -1 | cut -d: -f2)
    [ "$ok" = "true" ] && { say "✓ 面板已注入 ${APP_NAME}（右下角蓝色机器人按钮）"; return 0; }
    # 对齐原版 launcher：CDP 就绪后主动触发一次手动注入，避免并发竞态漏挂
    if [ -n "$token" ] && { [ "$i" -eq 3 ] || [ "$i" -eq 12 ]; }; then
      curl_local -sf --max-time 3 -X POST -H "x-workdaddy-token: $token" -H 'Content-Type: application/json' \
        -d '{}' "http://127.0.0.1:$UI_PORT/api/inject" >/dev/null 2>&1 || true
    fi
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
