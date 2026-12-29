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

# macOS 额外提供 dmg 磁盘镜像（内容与 darwin.zip 完全一致，mac 用户惯例形态）。
# hdiutil 仅 macOS 可用；其他构建机缺失时不阻断，只少这一形态。
DMG="$OUT/WorkBuddy-Tools-$VERSION-darwin.dmg"
if command -v hdiutil >/dev/null 2>&1; then
  rm -f "$DMG"
  hdiutil create -volname "WorkBuddy-Tools-$VERSION" -srcfolder "$STAGE_ROOT/WorkBuddy-Tools-$VERSION-darwin" -ov -format UDZO "$DMG" >/dev/null
  SHA=$(shasum -a 256 "$DMG" | awk '{print $1}')
  echo "$SHA  ${DMG##*/}" > "$DMG.sha256"
  echo "✓ $DMG  ($(du -h "$DMG" | awk '{print $1}'))"
  echo "  SHA-256: $SHA"
fi
