#!/usr/bin/env bash
# release.sh —— 发布：打包三平台 → git tag vX.Y.Z → GitHub Release（gh CLI）
# 用法: sbin/release.sh [版本号]
# 前置: git 工作区干净；gh 已登录（gh auth status）；产物由 pack.sh 生成并校验
set -euo pipefail
DIR="$(cd "$(dirname "$0")/.." && pwd)"
VERSION="${1:-$(node -p "require('$DIR/package.json').version")}"
TAG="v$VERSION"
PLATFORMS="darwin win64 linux"

# 工作区必须干净（发布内容 = 已提交内容）
[ -z "$(git -C "$DIR" status --porcelain)" ] || { echo "✗ 工作区有未提交改动，先提交再发布"; exit 1; }

# 打包 + 校验
bash "$DIR/sbin/pack.sh" "$VERSION"
ASSETS=()
for PLATFORM in $PLATFORMS; do
  ASSET="$DIR/dist/WorkBuddy-Tools-$VERSION-$PLATFORM.zip"
  [ -f "$ASSET" ] && [ -f "$ASSET.sha256" ] || { echo "✗ 产物缺失: $ASSET"; exit 1; }
  ASSETS+=("$ASSET" "$ASSET.sha256")
done

# Tag（指向已提交内容）
git -C "$DIR" tag -f "$TAG"
git -C "$DIR" push origin "$TAG" 2>/dev/null || echo "（未配置远端，跳过 push；发布仍可继续）"

# GitHub Release
NOTES="$DIR/dist/RELEASE-NOTES-$VERSION.md"
{
  echo "## WorkBuddy Tools $VERSION"
  echo
  echo "三平台便携包（纯 Node ≥ 22 零依赖，解压即用；SHA-256 见同名 .sha256）："
  echo
  echo "| 平台 | 产物 | 启动 | 停止 |"
  echo "|---|---|---|---|"
  echo "| macOS | \`WorkBuddy-Tools-$VERSION-darwin.zip\` | \`sh start.sh\` | \`sh stop.sh\` |"
  echo "| Windows | \`WorkBuddy-Tools-$VERSION-win64.zip\` | 双击 \`Start-WorkBuddy-Tools.cmd\` | 双击 \`Stop-WorkBuddy-Tools.cmd\` |"
  echo "| Linux | \`WorkBuddy-Tools-$VERSION-linux.zip\` | \`sh start.sh\` | \`sh stop.sh\` |"
  echo
  echo "Windows 需 Node ≥ 22：优先使用 WorkBuddy 自带运行时，其次 PATH；缺失会给出明确提示。"
  echo "状态页 \`http://127.0.0.1:47832/console\`；CLI \`node bin/wd.js --help\`。"
  echo
  echo "AGPL-3.0 · 与 WorkBuddy/CodeBuddy 官方无隶属 · 不提供批量注册"
} > "$NOTES"
if command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1; then
  gh release create "$TAG" "${ASSETS[@]}" --title "$TAG" --notes-file "$NOTES"
  echo "✓ Release 已发布: ${TAG}（${#ASSETS[@]} 个资产）"
else
  echo "（未检测到 gh CLI 或未登录）手动发布："
  echo "  git push origin $TAG"
  echo "  gh release create $TAG ${ASSETS[*]} --title $TAG --notes-file $NOTES"
fi
