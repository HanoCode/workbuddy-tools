#!/usr/bin/env bash
# pack.sh —— 打包三平台发布产物（macOS / Windows / Linux；纯 Node 源码，内容一致、入口按平台）
# 用法: sbin/pack.sh [版本号]   （缺省读 package.json 的 version）
# 产物: dist/WorkBuddy-Tools-<v>-{darwin,win64,linux}.zip + 各自 SHA-256
set -euo pipefail
DIR="$(cd "$(dirname "$0")/.." && pwd)"
VERSION="${1:-$(node -p "require('$DIR/package.json').version")}"
OUT="$DIR/dist"
PLATFORMS="darwin win64 linux"
mkdir -p "$OUT"
STAGE_ROOT="$(mktemp -d)"
trap 'rm -rf "$STAGE_ROOT"' EXIT

echo "→ 打包 v${VERSION}（${PLATFORMS}）"
for PLATFORM in $PLATFORMS; do
  NAME="WorkBuddy-Tools-$VERSION-$PLATFORM"
  STAGE="$STAGE_ROOT/$NAME"
  mkdir -p "$STAGE"

  # 运行时文件（零依赖，纯 Node 源码）+ CLI + 平台入口脚本
  cp -R "$DIR/daemon" "$STAGE/daemon"
  cp -R "$DIR/panel" "$STAGE/panel"
  cp -R "$DIR/bin" "$STAGE/bin"
  cp -R "$DIR/scripts" "$STAGE/scripts"
  cp "$DIR/package.json" "$DIR/README.md" "$DIR/README.en.md" "$DIR/LICENSE" "$STAGE/"
  find "$STAGE" \( -name "*.log" -o -name ".DS_Store" -o -name "*.pid" \) -delete 2>/dev/null || true

  # 平台根入口：Windows 用 .cmd；macOS/Linux 用 POSIX sh 包装
  if [ "$PLATFORM" = "win64" ]; then
    # 根目录入口：把 scripts/ 下入口的 cd 基准从 %~dp0.. 改为 %~dp0（脚本位置上移一级）
    python3 - "$DIR/scripts" "$STAGE" <<'PY'
import sys
from pathlib import Path
src, dst = Path(sys.argv[1]), Path(sys.argv[2])
for name in ('Start', 'Stop', 'Status'):
    f = f'{name}-WorkBuddy-Tools.cmd'
    text = (src / f).read_bytes().decode('utf-8-sig').replace('\r\n', '\n')
    text = text.replace('cd /d "%~dp0.."', 'cd /d "%~dp0"', 1)
    (dst / f).write_bytes(text.replace('\n', '\r\n').encode('utf-8'))
PY
  else
    for c in start stop status; do
      cat > "$STAGE/$c.sh" <<EOF
#!/usr/bin/env sh
exec "\$(dirname "\$0")/scripts/wdctl.sh" $c "\$@"
EOF
      chmod +x "$STAGE/$c.sh"
    done
  fi

  # 校验：daemon 运行时从 package.json 读版本（b3ea230 语义），包内 package.json 必须与发布版本一致
  # （原正则永远匹配不到 daemon.js 的 IIFE 写法、回落读同一 package.json 自比，校验形同虚设）
  PKG_V=$(node -p "require(process.argv[1]).version" "$STAGE/package.json")
  [ "$PKG_V" = "$VERSION" ] || { echo "✗ 版本不一致: package.json=$PKG_V 发布=$VERSION（daemon 运行时按 package.json 上报版本，请对齐后重打包）"; exit 1; }
done

# Windows .cmd 必须纯 CRLF（裸 LF 会让 cmd.exe 解析括号块失败）
python3 - "$STAGE_ROOT" <<'PY'
import sys
from pathlib import Path
for p in Path(sys.argv[1]).rglob('*.cmd'):
    text = p.read_bytes().decode('utf-8-sig').replace('\r\n', '\n').replace('\r', '\n')
    p.write_bytes(text.replace('\n', '\r\n').encode('utf-8'))
PY

# 用 Python zipfile 打包：条目编码稳定，避免 macOS zip 写入本地代码页文件名
python3 - "$STAGE_ROOT" "$OUT" "$VERSION" <<'PY'
import sys, zipfile
from pathlib import Path
stage, out, version = Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3]
for platform in ('darwin', 'win64', 'linux'):
    name = f'WorkBuddy-Tools-{version}-{platform}'
    with zipfile.ZipFile(out / f'{name}.zip', 'w', compression=zipfile.ZIP_DEFLATED) as z:
        for src in sorted((stage / name).rglob('*')):
            z.write(src, str(src.relative_to(stage)).replace('\\', '/'))
PY

for PLATFORM in $PLATFORMS; do
  NAME="WorkBuddy-Tools-$VERSION-$PLATFORM"
  SHA=$(shasum -a 256 "$OUT/$NAME.zip" | awk '{print $1}')
  echo "$SHA  $NAME.zip" > "$OUT/$NAME.zip.sha256"
  echo "✓ $OUT/$NAME.zip  ($(du -h "$OUT/$NAME.zip" | awk '{print $1}'))"
  echo "  SHA-256: $SHA"
done

# ---- macOS .app 安装包（拖入应用程序形态，参考原版 WorkDaddy build-mac-dmg.sh 范式）----
# dmg 内容：WorkBuddy Tools.app（双击=启动守护进程并打开状态页）+ Applications 符号链接。
# zip 保持便携形态不变。hdiutil/iconutil 仅 macOS 可用；缺失时不阻断，只少这一形态。
DMG="$OUT/WorkBuddy-Tools-$VERSION-darwin.dmg"
if [ "$(uname)" = "Darwin" ] && command -v hdiutil >/dev/null 2>&1; then
  APP_NAME="WorkBuddy Tools.app"
  APP_STAGE="$STAGE_ROOT/dmg/$APP_NAME"
  mkdir -p "$APP_STAGE/Contents/MacOS" "$APP_STAGE/Contents/Resources/app" "$STAGE_ROOT/dmg"

  # 运行时文件 = 与 zip 完全一致的内容，收进 Resources/app
  cp -R "$STAGE_ROOT/WorkBuddy-Tools-$VERSION-darwin/" "$APP_STAGE/Contents/Resources/app/"

  # 启动器：定位 Node（WorkBuddy 自带运行时 → 常见安装位 → PATH）→ 启动守护 → 打开状态页
  cat > "$APP_STAGE/Contents/MacOS/launch" <<'LAUNCH'
#!/usr/bin/env bash
# WorkBuddy Tools.app 启动器：双击 = 启动守护进程并打开状态页
set -u
APP_DIR="$(cd "$(dirname "$0")/.." && pwd)"
APP_RES="$APP_DIR/Contents/Resources/app"
LOG="$HOME/Library/Logs/WorkBuddy-Tools-launch.log"
exec >> "$LOG" 2>&1
echo "[$(date '+%F %T')] launch: 启动中"
NODE_BIN=""
for c in "$HOME/.workbuddy/binaries/node/versions/"*/bin/node /opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node; do
  [ -x "$c" ] && NODE_BIN="$c" && break
done
[ -z "$NODE_BIN" ] && NODE_BIN="$(command -v node || true)"
if [ -z "$NODE_BIN" ]; then
  echo "✗ 未找到 Node.js（需 ≥22）。请安装后重试。"
  /usr/bin/osascript -e 'display notification "未找到 Node.js（需 ≥22），请安装后重试" with title "WorkBuddy Tools"' >/dev/null 2>&1 || true
  exit 1
fi
export PATH="$(dirname "$NODE_BIN"):$PATH"
echo "node: $NODE_BIN ($("$NODE_BIN" -v))"
cd "$APP_RES"
# dmg 拷贝可能丢可执行位（原版 1.0.4 同类坑）：入口脚本自检恢复
chmod +x scripts/*.sh bin/*.js 2>/dev/null || true
sh scripts/wdctl.sh start || echo "wdctl start 退出码 $?"
if [ -z "${WORKBUDDY_TOOLS_NO_OPEN:-}" ]; then
  sleep 2
  open "http://127.0.0.1:47832/console"
fi
echo "[$(date '+%F %T')] launch 完成"
LAUNCH
  chmod 755 "$APP_STAGE/Contents/MacOS/launch"

  # Info.plist（版本注入）
  python3 - "$APP_STAGE" "$VERSION" <<'PY'
import sys
from pathlib import Path
app, version = Path(sys.argv[1]), sys.argv[2]
plist = f'''<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>WorkBuddy Tools</string>
  <key>CFBundleDisplayName</key><string>WorkBuddy Tools</string>
  <key>CFBundleIdentifier</key><string>com.hano.workbuddytools</string>
  <key>CFBundleVersion</key><string>{version}</string>
  <key>CFBundleShortVersionString</key><string>{version}</string>
  <key>CFBundleExecutable</key><string>launch</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>LSMinimumSystemVersion</key><string>11.0</string>
  <key>LSUIElement</key><true/>
  <key>NSHighResolutionCapable</key><true/>
</dict></plist>'''
(app / 'Contents' / 'Info.plist').write_text(plist, encoding='utf-8')
PY

  # 图标：仓库 SVG → qlmanage 渲染 → iconset → icns（任一步失败都不阻断，落回系统默认图标）
  ICON_OUT="$APP_STAGE/Contents/Resources/AppIcon.icns"
  ICONSET="$STAGE_ROOT/AppIcon.iconset"
  SVG_SRC="$DIR/scripts/assets/app-icon.svg"
  if [ -f "$SVG_SRC" ] && command -v qlmanage >/dev/null 2>&1 && command -v iconutil >/dev/null 2>&1; then
    PNG="$STAGE_ROOT/app-icon-1024.png"
    rm -f "$STAGE_ROOT/app-icon.svg.png"
    qlmanage -t -s 1024 -o "$STAGE_ROOT" "$SVG_SRC" >/dev/null 2>&1 || true
    [ -f "$STAGE_ROOT/app-icon.svg.png" ] && mv "$STAGE_ROOT/app-icon.svg.png" "$PNG" || true
    if [ -f "$PNG" ]; then
      mkdir -p "$ICONSET"
      for sz in 16 32 64 128 256 512; do
        sips -z "$sz" "$sz" "$PNG" --out "$ICONSET/icon_${sz}x${sz}.png" >/dev/null 2>&1 || true
        dbl=$((sz * 2))
        [ "$dbl" -le 1024 ] && sips -z "$dbl" "$dbl" "$PNG" --out "$ICONSET/icon_${sz}x${sz}@2x.png" >/dev/null 2>&1 || true
      done
      iconutil -c icns "$ICONSET" -o "$ICON_OUT" >/dev/null 2>&1 || true
      [ -f "$ICON_OUT" ] && echo "==> 图标已生成 AppIcon.icns"
    fi
  fi

  # Applications 符号链接（拖入即装）+ dmg
  ln -sfn /Applications "$STAGE_ROOT/dmg/Applications"
  rm -f "$DMG"
  hdiutil create -volname "WorkBuddy-Tools-$VERSION" -srcfolder "$STAGE_ROOT/dmg" -ov -format UDZO "$DMG" >/dev/null
  SHA=$(shasum -a 256 "$DMG" | awk '{print $1}')
  echo "$SHA  ${DMG##*/}" > "$DMG.sha256"
  echo "✓ $DMG  ($(du -h "$DMG" | awk '{print $1}'))"
  echo "  SHA-256: $SHA"
fi
