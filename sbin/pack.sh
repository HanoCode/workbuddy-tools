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
# 某些 Windows 沙箱会拦截 rm -rf 临时目录；清理失败不阻断产物生成
trap 'rm -rf "$STAGE_ROOT" 2>/dev/null || true' EXIT

# 跨平台 SHA-256（Git Bash 无 shasum，优先 sha256sum）
sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}';
  elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | awk '{print $1}';
  else python3 -c 'import hashlib,sys; print(hashlib.sha256(open(sys.argv[1],"rb").read()).hexdigest())' "$1"; fi
}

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
  # 云端签到使用说明随包分发（README 与 CLI 均指向它；其余 docs 不进包）
  mkdir -p "$STAGE/docs"
  cp "$DIR/docs/CLOUD_CHECKIN.md" "$STAGE/docs/"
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
# 根目录静默无窗入口（供双击与安装器快捷方式使用；scripts/ 内同名 VBS 保留）
(dst / 'Start-WorkBuddy-Tools.vbs').write_bytes((src / 'Start-WorkBuddy-Tools-Hidden.vbs').read_bytes())
# 由 scripts/assets/app-icon.svg 生成的 Windows 多尺寸图标（SetupIconFile / 快捷方式 / 托盘气泡共用）
# 必须拷贝：Path.replace 是移动，会删掉仓库源 ico 并让后续平台（linux）的 cp -R scripts 漏掉它
(dst / 'app-icon.ico').write_bytes((src / 'assets' / 'app-icon.ico').read_bytes())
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
  SHA=$(sha256_file "$OUT/$NAME.zip")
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
  mkdir -p "$APP_STAGE/Contents/MacOS" "$APP_STAGE/Contents/Resources" "$STAGE_ROOT/dmg"

  # 运行时文件 = 与 zip 完全一致的内容，收进 Resources/app（目标目录不存在，cp -R 直接生成扁平结构）
  cp -R "$STAGE_ROOT/WorkBuddy-Tools-$VERSION-darwin" "$APP_STAGE/Contents/Resources/app"

  # 启动器：定位 Node（WorkBuddy 自带运行时 → 常见安装位 → PATH）→ 启动守护 → 就绪后打开状态页
  # 目录基准沿用原版 WorkDaddy launcher：$(dirname "$0")/.. = Contents，Resources 不再叠一层 Contents
  cat > "$APP_STAGE/Contents/MacOS/launch" <<'LAUNCH'
#!/usr/bin/env bash
# WorkBuddy Tools.app 启动器：双击 = 启动守护进程并把面板注入 WorkBuddy（对齐原版 WorkDaddy launcher）
set -u
APP_DIR="$(cd "$(dirname "$0")/.." && pwd)"
APP_RES="$APP_DIR/Resources/app"
LOG="$HOME/Library/Logs/WorkBuddy-Tools-launch.log"
exec >> "$LOG" 2>&1
notify() {
  /usr/bin/osascript -e "display notification \"$1\" with title \"WorkBuddy Tools\"" >/dev/null 2>&1 || true
}
activate_target_app() {
  # 对齐原版：本工具只负责启动/注入；前台归属应回到用户实际使用的 WorkBuddy。
  /usr/bin/osascript -e 'tell application "WorkBuddy" to activate' >/dev/null 2>&1 || true
}
echo "[$(date '+%F %T')] launch: 启动中"
notify "正在启动守护进程并注入面板…"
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
cd "$APP_RES" || { echo "✗ 资源目录不存在: $APP_RES"; exit 1; }
# dmg 拷贝可能丢可执行位（原版 1.0.4 同类坑）：入口脚本自检恢复
chmod +x scripts/*.sh bin/*.js 2>/dev/null || true
# 原版做法：守护未起才拉起并轮询 /api/status 确认就绪；启动失败不外开来不及服务的状态页
sh scripts/wdctl.sh start
RC=$?
if [ "$RC" -ne 0 ]; then
  echo "✗ wdctl start 失败（退出码 $RC）"
  /usr/bin/osascript -e 'display notification "守护进程启动失败，详见 ~/Library/Logs/WorkBuddy-Tools-launch.log" with title "WorkBuddy Tools"' >/dev/null 2>&1 || true
  exit "$RC"
fi
# 对齐原版：工作入口是 WorkBuddy 右下角的注入面板，不主动打开浏览器状态页。
# wdctl.sh start 已等待注入并主动补注；这里只在仍未注入时给出诊断提示（/console 仅作排障入口）。
if [ -z "${WORKBUDDY_TOOLS_NO_OPEN:-}" ]; then
  if ! curl --noproxy '*' -fsS -m 1 "http://127.0.0.1:47832/api/status" 2>/dev/null | grep -q '"injected":true'; then
    echo "✗ 面板尚未注入 WorkBuddy；排障见 http://127.0.0.1:47832/console 与 $LOG"
    /usr/bin/osascript -e 'display notification "面板未注入 WorkBuddy，详见状态页排障" with title "WorkBuddy Tools"' >/dev/null 2>&1 || true
    activate_target_app
  else
    notify "面板已注入 · 见 WorkBuddy 右下角机器人按钮"
    activate_target_app
  fi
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
  <key>CFBundleIconName</key><string>AppIcon</string>
  <key>LSMinimumSystemVersion</key><string>11.0</string>
  <key>LSUIElement</key><true/>
  <key>NSHighResolutionCapable</key><true/>
</dict></plist>'''
(app / 'Contents' / 'Info.plist').write_text(plist, encoding='utf-8')
PY

  # 图标：仓库 SVG → sips 渲染（原版 build-mac-dmg.sh 范式，qlmanage 在无 GUI 会话下会静默失败）→ iconset → icns
  ICON_OUT="$APP_STAGE/Contents/Resources/AppIcon.icns"
  ICONSET="$STAGE_ROOT/AppIcon.iconset"
  SVG_SRC="$DIR/scripts/assets/app-icon.svg"
  if [ -f "$SVG_SRC" ] && command -v sips >/dev/null 2>&1 && command -v iconutil >/dev/null 2>&1; then
    PNG="$STAGE_ROOT/app-icon-1024.png"
    sips -s format png "$SVG_SRC" --out "$STAGE_ROOT/app-icon-src.png" >/dev/null 2>&1 || true
    [ -f "$STAGE_ROOT/app-icon-src.png" ] && sips -z 1024 1024 "$STAGE_ROOT/app-icon-src.png" --out "$PNG" >/dev/null 2>&1 || true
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

  # 产物自检：静默失败会产出「双击无反应 / 灰图标 / 启动失败通知」的坏包，直接阻断
  [ -x "$APP_STAGE/Contents/MacOS/launch" ] || { echo "✗ .app 启动器无可执行位"; exit 1; }
  [ -f "$APP_STAGE/Contents/Resources/app/scripts/wdctl.sh" ] || { echo "✗ .app 资源目录结构错误（scripts/wdctl.sh 缺失）"; exit 1; }
  [ -f "$ICON_OUT" ] || { echo "✗ AppIcon.icns 未生成"; exit 1; }

  # Applications 符号链接（拖入即装）+ dmg
  ln -sfn /Applications "$STAGE_ROOT/dmg/Applications"
  rm -f "$DMG"
  hdiutil create -volname "WorkBuddy-Tools-$VERSION" -srcfolder "$STAGE_ROOT/dmg" -ov -format UDZO "$DMG" >/dev/null
  SHA=$(sha256_file "$DMG")
  echo "$SHA  ${DMG##*/}" > "$DMG.sha256"
  echo "✓ $DMG  ($(du -h "$DMG" | awk '{print $1}'))"
  echo "  SHA-256: $SHA"
fi

# ---- Windows .exe 安装程序（Inno Setup 6；无编译器则不阻断便携 zip）----
EXE="$OUT/WorkBuddy-Tools-$VERSION-win64-setup.exe"
ISCC=""
if command -v iscc >/dev/null 2>&1; then
  ISCC="$(command -v iscc)"
else
  for c in "/c/Program Files (x86)/Inno Setup 6/ISCC.exe" "/c/Program Files/Inno Setup 6/ISCC.exe" "${LOCALAPPDATA:-}/Programs/Inno Setup 6/ISCC.exe"; do
    if [ -f "$c" ]; then ISCC="$c"; break; fi
  done
fi
if [ -n "$ISCC" ] && [ -f "$DIR/scripts/build-win-installer.iss" ]; then
  WIN_STAGE="$STAGE_ROOT/WorkBuddy-Tools-$VERSION-win64"
  if command -v cygpath >/dev/null 2>&1; then
    WIN_STAGE="$(cygpath -w "$WIN_STAGE")"
    WIN_OUT="$(cygpath -w "$OUT")"
  else
    WIN_OUT="$OUT"
  fi
  ISS="$STAGE_ROOT/WorkBuddy-Tools-$VERSION-win64-setup.iss"
  python3 - "$DIR/scripts/build-win-installer.iss" "$ISS" "$VERSION" "$WIN_STAGE" "$WIN_OUT" <<'PY'
import sys
from pathlib import Path
src, dst, version, stage, out = sys.argv[1:6]
win_stage = stage.replace('/', '\\')
text = Path(src).read_text(encoding='utf-8')
for k, v in (('{{VERSION}}', version), ('{{STAGE}}', win_stage), ('{{OUT}}', out.replace('/', '\\')), ('{{ICON}}', win_stage + '\\app-icon.ico')):
    text = text.replace(k, v)
Path(dst).write_bytes(text.replace('\n', '\r\n').encode('utf-8'))
PY
  rm -f "$EXE"
  if "$ISCC" "$ISS" >/dev/null; then
    SHA=$(sha256_file "$EXE")
    echo "$SHA  ${EXE##*/}" > "$EXE.sha256"
    echo "✓ $EXE  ($(du -h "$EXE" | awk '{print $1}'))"
    echo "  SHA-256: $SHA"
  else
    echo "（Inno Setup 编译失败，跳过 .exe；便携 zip 仍可用）"
  fi
elif command -v makensis >/dev/null 2>&1 && [ -f "$DIR/scripts/build-win-installer.nsi" ]; then
  # NSIS 3 可在 macOS/Linux 上交叉编译 Windows .exe（无 Wine / Inno Setup 时使用）
  WIN_STAGE="$STAGE_ROOT/WorkBuddy-Tools-$VERSION-win64"
  NSI="$STAGE_ROOT/WorkBuddy-Tools-$VERSION-win64-setup.nsi"
  if command -v cygpath >/dev/null 2>&1; then
    NSI_STAGE="$(cygpath -w "$WIN_STAGE")"
    NSI_OUT="$(cygpath -w "$OUT")"
  else
    NSI_STAGE="$WIN_STAGE"
    NSI_OUT="$OUT"
  fi
  python3 - "$DIR/scripts/build-win-installer.nsi" "$NSI" "$VERSION" "$NSI_STAGE" "$NSI_OUT" <<'PY'
import sys
from pathlib import Path
src, dst, version, stage, out = sys.argv[1:6]
sep = '\\' if ':\\' in stage else '/'
stage = stage.replace('/', sep) if sep == '\\' else stage
out = out.replace('/', sep) if sep == '\\' else out
text = Path(src).read_text(encoding='utf-8')
for k, v in (('{{VERSION}}', version), ('{{STAGE}}/', stage + sep), ('{{OUT}}/', out + sep), ('{{ICON}}', stage + sep + 'app-icon.ico')):
    text = text.replace(k, v)
Path(dst).write_bytes(text.encode('utf-8'))
PY
  rm -f "$EXE"
  if makensis "$NSI" >/dev/null; then
    SHA=$(sha256_file "$EXE")
    echo "$SHA  ${EXE##*/}" > "$EXE.sha256"
    echo "✓ $EXE  ($(du -h "$EXE" | awk '{print $1}'))"
    echo "  SHA-256: $SHA"
  else
    echo "（NSIS 编译失败，跳过 .exe；便携 zip 仍可用）"
  fi
fi
