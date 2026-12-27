#!/usr/bin/env sh
# wdctl.sh —— 跨平台统一入口的 POSIX 包装（macOS / Linux）
# 用法: sh scripts/wdctl.sh start|stop|status|dev|watchdog [--profile=cn|ai]
exec node "$(dirname "$0")/../bin/wdctl.js" "$@"
