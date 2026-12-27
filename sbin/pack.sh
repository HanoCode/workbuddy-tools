#!/usr/bin/env bash
# pack.sh —— 打包发布产物
# 用法: sbin/pack.sh [版本号]   （缺省读 package.json 的 version）
# 产物: dist/WorkBuddy-Tools-<v>-darwin.zip + SHA-256
set -euo pipefail
DIR="$(cd "$(dirname "$0")/.." && pwd)"
VERSION="${1:-$(node -p "require('$DIR/package.json').version")}"
OUT="$DIR/dist"
NAME="WorkBuddy-Tools-$VERSION-darwin"
STAGE="$OUT/$NAME"

echo "→ 打包 $NAME"
rm -rf "$STAGE" "$OUT/$NAME.zip"
mkdir -p "$STAGE"

# 运行时文件（零依赖，纯 Node 源码）
cp -R "$DIR/daemon" "$STAGE/daemon"
cp -R "$DIR/panel" "$STAGE/panel"
cp -R "$DIR/scripts" "$STAGE/scripts"
cp "$DIR/package.json" "$DIR/README.md" "$DIR/LICENSE" "$STAGE/"
# 清理开发产物与系统垃圾
find "$STAGE" -name "*.log" -o -name ".DS_Store" -o -name "*.pid" | xargs rm -f 2>/dev/null || true

# 校验 daemon 版本号与包版本一致（支持字面量或从 package.json 单一来源读取）
DAEMON_V=$(node -e "
const fs=require('fs');
const s=fs.readFileSync(process.argv[1],'utf8');
const m=s.match(/const VERSION\s*=\s*'([^']+)'/);
process.stdout.write(m ? m[1] : require(process.argv[2]).version);
" "$STAGE/daemon/daemon.js" "$STAGE/package.json")
[ "$DAEMON_V" = "$VERSION" ] || { echo "✗ 版本不一致: daemon=$DAEMON_V package=$VERSION"; exit 1; }

mkdir -p "$OUT"
(cd "$OUT" && zip -qr "$NAME.zip" "$NAME")
SHA=$(shasum -a 256 "$OUT/$NAME.zip" | awk '{print $1}')
echo "$SHA  $NAME.zip" > "$OUT/$NAME.zip.sha256"
echo "✓ $OUT/$NAME.zip"
echo "  SHA-256: $SHA"
