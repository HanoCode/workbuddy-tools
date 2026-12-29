#!/usr/bin/env bash
# apply-update.sh —— WorkBuddy Tools 独立更新执行器（macOS / Linux）。
# 由 daemon 在下载并 SHA-256 校验完安装包后 detached 启动；daemon 随后退出。
# 职责：等旧 daemon 退出 → 停 watchdog → 解包校验版本 → 备份旧包 → 替换 → 启动新版本 → 轮询确认；
#       任一步失败：回滚旧包并重新启动旧版本，结果写入 <data>/updates/release/last-apply.json。
# 用法: apply-update.sh --archive <file> --kind dmg|zip --mode app|dir --target <path>
#                      --version <新版本> --from <旧版本> --data <DATA_DIR> --port <PORT> [--node <node 路径>]
set -u

ARCHIVE=""; KIND=""; MODE=""; TARGET=""; VERSION=""; FROM=""; DATA=""; PORT=""; NODE_BIN=""
while [ $# -gt 0 ]; do
  case "$1" in
    --archive) ARCHIVE="${2:-}"; shift 2;;
    --kind) KIND="${2:-}"; shift 2;;
    --mode) MODE="${2:-}"; shift 2;;
    --target) TARGET="${2:-}"; shift 2;;
    --version) VERSION="${2:-}"; shift 2;;
    --from) FROM="${2:-}"; shift 2;;
    --data) DATA="${2:-}"; shift 2;;
    --port) PORT="${2:-}"; shift 2;;
    --node) NODE_BIN="${2:-}"; shift 2;;
    *) shift;;
  esac
done

RELEASE_DIR="${DATA}/updates/release"
LOG="${RELEASE_DIR}/apply.log"
RESULT="${RELEASE_DIR}/last-apply.json"
mkdir -p "$RELEASE_DIR" "${RELEASE_DIR}/tmp" 2>/dev/null || true
exec >>"$LOG" 2>&1

WORK=""; MOUNTED=""; BACKUP_PATH=""; NEW_INSTALLED=0; WD_WAS=0; WD_PID=""

log() { printf '[apply] %s %s\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" "$*"; }
json_escape() {
  local s="${1:-}"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  s="${s//$'\n'/ }"
  s="${s//$'\r'/ }"
  printf '%s' "$s"
}
# 纯 bash 读取 package.json 的 version（不依赖 sed/grep 等外部命令）
read_pkg_version() {
  local f="$1" line
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      *'"version"'*)
        line="${line#*\"version\"}"
        line="${line#*:}"
        line="${line#*\"}"
        printf '%s' "${line%%\"*}"
        return 0;;
    esac
  done < "$f"
  return 1
}
# 从 /api/status JSON 字符串提取 version
extract_json_version() {
  local s="$1"
  case "$s" in
    *'"version"'*) s="${s#*\"version\"}"; s="${s#*:}"; s="${s#*\"}"; printf '%s' "${s%%\"*}";;
    *) printf '';;
  esac
}
write_result() {
  printf '{"ok":%s,"from":"%s","to":"%s","at":%s,"error":"%s"}\n' \
    "$1" "$(json_escape "$FROM")" "$(json_escape "$VERSION")" "$(date +%s)000" "$(json_escape "${2:-}")" \
    > "$RESULT" 2>/dev/null || true
}
cleanup() {
  if [ -n "$MOUNTED" ]; then hdiutil detach "$MOUNTED" >/dev/null 2>&1 || true; MOUNTED=""; fi
  if [ -n "$WORK" ] && [ -d "$WORK" ]; then rm -rf "$WORK" 2>/dev/null || true; fi
}
trap cleanup EXIT

# 路径安全：拒绝空值 / 根目录 / 穿透，防止 rm -rf 误伤
safe_target() {
  case "$1" in
    ""|"/"|"."|"..") return 1;;
  esac
  return 0
}

start_new() {
  if [ "$MODE" = "app" ]; then
    open -a "$TARGET" >/dev/null 2>&1 || open "$TARGET" >/dev/null 2>&1 || true
  else
    ( cd "$TARGET" 2>/dev/null && WD_DATA_DIR="$DATA" WBSWITCH_PORT="$PORT" nohup /bin/sh "$TARGET/scripts/wdctl.sh" start >/dev/null 2>&1 & ) || true
  fi
}

start_old() {
  if [ ! -d "$TARGET" ]; then return 0; fi
  if [ "$MODE" = "app" ]; then
    open -a "$TARGET" >/dev/null 2>&1 || open "$TARGET" >/dev/null 2>&1 || true
  else
    ( cd "$TARGET" 2>/dev/null && WD_DATA_DIR="$DATA" WBSWITCH_PORT="$PORT" nohup /bin/sh "$TARGET/scripts/wdctl.sh" start >/dev/null 2>&1 & ) || true
  fi
}

restart_watchdog() {
  [ "$WD_WAS" = "1" ] || return 0
  local nb="${NODE_BIN:-}"
  [ -n "$nb" ] && [ -x "$nb" ] || nb="$(command -v node 2>/dev/null || true)"
  [ -n "$nb" ] && [ -x "$nb" ] || { log "watchdog 未重启：未找到 node"; return 0; }
  local ctl="$TARGET/bin/wdctl.js"
  [ -f "$ctl" ] || return 0
  WD_DATA_DIR="$DATA" WBSWITCH_PORT="$PORT" nohup "$nb" "$ctl" watchdog start >/dev/null 2>&1 &
  log "watchdog 已重新启动"
}

rollback() {
  if [ "$NEW_INSTALLED" = "1" ] && [ -n "$BACKUP_PATH" ] && [ -d "$BACKUP_PATH" ]; then
    if safe_target "$TARGET"; then
      rm -rf "$TARGET" 2>/dev/null || true
      mv "$BACKUP_PATH" "$TARGET" 2>/dev/null && log "已回滚旧版本: $BACKUP_PATH → $TARGET" || log "回滚失败：$BACKUP_PATH 仍保留"
      BACKUP_PATH=""; NEW_INSTALLED=0
    fi
  fi
  start_old
  restart_watchdog
}
fail() {
  log "FAILED: $1"
  write_result false "$1"
  rollback
  exit 1
}

# ---- 前置校验 ----
[ -f "$ARCHIVE" ] || fail "安装包不存在: $ARCHIVE"
[ -n "$VERSION" ] && [ -n "$TARGET" ] && [ -n "$DATA" ] || fail "参数不完整"
safe_target "$TARGET" || fail "目标路径非法: $TARGET"
[ -n "$PORT" ] || PORT="47832"
log "start from=$FROM to=$VERSION kind=$KIND mode=$MODE target=$TARGET archive=$ARCHIVE"

# ---- 1) 停 watchdog（避免替换窗口内被拉起半替换代码）----
if [ -f "${DATA}/watchdog.pid" ]; then
  WD_PID="$(tr -dc '0-9' < "${DATA}/watchdog.pid" 2>/dev/null || true)"
  if [ -n "$WD_PID" ] && kill -0 "$WD_PID" 2>/dev/null; then
    WD_WAS=1
    log "停止 watchdog pid=$WD_PID"
    touch "${DATA}/watchdog.stop" 2>/dev/null || true
    kill -TERM "$WD_PID" 2>/dev/null || true
    sleep 1
    kill -KILL "$WD_PID" 2>/dev/null || true
    rm -f "${DATA}/watchdog.stop" 2>/dev/null || true
  fi
fi

# ---- 2) 等旧 daemon 退出（daemon 在接口返回后自行退出；最多 25s，超时强杀）----
LOCK="${DATA}/daemon.lock"
pid_of_lock() { local p=""; [ -f "$LOCK" ] && p="$(< "$LOCK" 2>/dev/null)"; p="${p//[!0-9]/}"; printf '%s' "$p"; }
i=0
while [ $i -lt 25 ]; do
  p="$(pid_of_lock)"
  [ -z "$p" ] && break
  kill -0 "$p" 2>/dev/null || break
  i=$((i + 1)); sleep 1
done
p="$(pid_of_lock)"
if [ -n "$p" ] && kill -0 "$p" 2>/dev/null; then
  log "旧 daemon 未在 25s 内退出，发送 TERM/KILL pid=$p"
  kill -TERM "$p" 2>/dev/null || true
  sleep 2
  kill -0 "$p" 2>/dev/null && kill -KILL "$p" 2>/dev/null || true
  sleep 1
fi
rm -f "$LOCK" 2>/dev/null || true
# 端口仍被占用（旧 daemon 尚在收尾 / 回滚拉起的旧进程）→ 先停掉占用进程，避免新版本抢不到端口
if command -v lsof >/dev/null 2>&1; then
  for op in $(lsof -ti tcp:"$PORT" -sTCP:LISTEN 2>/dev/null || true); do
    [ "$op" = "$$" ] && continue
    log "端口 ${PORT} 仍被 pid=${op} 占用，发送 TERM"
    kill -TERM "$op" 2>/dev/null || true
  done
  sleep 1
  for op in $(lsof -ti tcp:"$PORT" -sTCP:LISTEN 2>/dev/null || true); do
    log "端口 ${PORT} 仍被 pid=${op} 占用，发送 KILL"
    kill -KILL "$op" 2>/dev/null || true
  done
fi
log "旧 daemon 已停止"

# ---- 3) 解包到临时目录并校验版本 ----
WORK="$(mktemp -d "${RELEASE_DIR}/tmp.XXXXXX")" || fail "创建临时目录失败"
SRC_DIR=""; NEW_APP=""; NEW_PKG=""
if [ "$KIND" = "dmg" ]; then
  [ "$(uname)" = "Darwin" ] || fail "dmg 仅支持 macOS"
  MOUNT_DIR="$WORK/mnt"; mkdir -p "$MOUNT_DIR"
  hdiutil attach -nobrowse -readonly -mountpoint "$MOUNT_DIR" "$ARCHIVE" >/dev/null 2>&1 || fail "挂载 dmg 失败"
  MOUNTED="$MOUNT_DIR"
  SRC_APP=""
  for cand in "$MOUNT_DIR"/*.app; do [ -d "$cand" ] && SRC_APP="$cand" && break; done
  [ -n "$SRC_APP" ] && [ -f "$SRC_APP/Contents/MacOS/launch" ] || fail "dmg 内未找到 .app"
  ditto "$SRC_APP" "$WORK/New.app" || fail "复制 dmg 内的 .app 失败"
  hdiutil detach "$MOUNT_DIR" >/dev/null 2>&1 || true; MOUNTED=""
  NEW_APP="$WORK/New.app"
  NEW_PKG="$NEW_APP/Contents/Resources/app/package.json"
else
  mkdir -p "$WORK/x"
  if command -v ditto >/dev/null 2>&1; then
    ditto -x -k "$ARCHIVE" "$WORK/x" || fail "解压安装包失败"
  elif command -v unzip >/dev/null 2>&1; then
    unzip -q "$ARCHIVE" -d "$WORK/x" || fail "解压安装包失败"
  else
    python3 -c 'import sys,zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])' "$ARCHIVE" "$WORK/x" || fail "解压安装包失败"
  fi
  SRC_DIR=""
  for cand in "$WORK/x" "$WORK"/x/*; do
    if [ -f "$cand/package.json" ]; then SRC_DIR="$cand"; break; fi
  done
  [ -n "$SRC_DIR" ] || fail "压缩包内未找到 package.json"
  NEW_PKG="$SRC_DIR/package.json"
fi
[ -f "$NEW_PKG" ] || fail "新包缺少 package.json"
NEW_VER="$(read_pkg_version "$NEW_PKG" || true)"
[ "$NEW_VER" = "$VERSION" ] || fail "新包版本($NEW_VER)与目标版本($VERSION)不一致"
log "安装包校验通过: 版本 v$NEW_VER"

# ---- 4) 备份并替换 ----
BACKUP="${TARGET}.wd-update-backup"
rm -rf "$BACKUP" 2>/dev/null || true
if [ "$MODE" = "app" ]; then
  [ -d "$TARGET" ] || fail "目标 app 不存在: $TARGET"
  [ -n "$NEW_APP" ] || fail "app 模式需要 dmg 安装包"
  mv "$TARGET" "$BACKUP" || fail "备份旧 .app 失败"
  BACKUP_PATH="$BACKUP"
  if ! ditto "$NEW_APP" "$TARGET"; then fail "写入新 .app 失败"; fi
  NEW_INSTALLED=1
  xattr -dr com.apple.quarantine "$TARGET" >/dev/null 2>&1 || true
  chmod +x "$TARGET/Contents/MacOS/launch" >/dev/null 2>&1 || true
else
  [ -d "$TARGET" ] || fail "目标目录不存在: $TARGET"
  [ -n "$SRC_DIR" ] || fail "目录模式需要 zip 安装包"
  mv "$TARGET" "$BACKUP" || fail "备份旧目录失败（目录可能不可写）"
  BACKUP_PATH="$BACKUP"
  if ! cp -R "$SRC_DIR" "$TARGET"; then fail "写入新目录失败"; fi
  NEW_INSTALLED=1
  chmod +x "$TARGET"/*.sh "$TARGET"/scripts/*.sh "$TARGET"/bin/* 2>/dev/null || true
fi
log "已替换为目标版本目录: $TARGET"

# ---- 5) 启动新版本并轮询确认 ----
start_new
ok=0; i=0
while [ $i -lt 40 ]; do
  v="$(extract_json_version "$(curl -fsS -m 2 "http://127.0.0.1:${PORT}/api/status" 2>/dev/null || true)")"
  if [ "$v" = "$VERSION" ]; then ok=1; break; fi
  i=$((i + 1)); sleep 1
done
if [ "$ok" != "1" ]; then
  fail "新版本 v${VERSION} 未在 40s 内就绪（端口 ${PORT}）"
fi
rm -rf "$BACKUP" 2>/dev/null || true
BACKUP_PATH=""; NEW_INSTALLED=0
restart_watchdog
write_result true
log "更新成功: v$FROM → v${VERSION}（端口 $PORT 已就绪）"
exit 0
