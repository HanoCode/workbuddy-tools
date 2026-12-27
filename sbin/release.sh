#!/usr/bin/env bash
# release.sh —— 发布：打包 → git tag vX.Y.Z → GitHub Release（gh CLI）
# 用法: sbin/release.sh [版本号]
# 前置: git 工作区干净；gh 已登录（gh auth status）；产物由 pack.sh 生成并校验
set -euo pipefail
DIR="$(cd "$(dirname "$0")/.." && pwd)"
VERSION="${1:-$(node -p "require('$DIR/package.json').version")}"
TAG="v$VERSION"

# 工作区必须干净（发布内容 = 已提交内容）
[ -z "$(git -C "$DIR" status --porcelain)" ] || { echo "✗ 工作区有未提交改动，先提交再发布"; exit 1; }

# 打包 + 校验
bash "$DIR/sbin/pack.sh" "$VERSION"
ASSET="$DIR/dist/WorkBuddy-Tools-$VERSION-darwin.zip"
[ -f "$ASSET" ] || { echo "✗ 产物缺失: $ASSET"; exit 1; }

# Tag（指向已提交内容）
git -C "$DIR" tag -f "$TAG"
git -C "$DIR" push origin "$TAG" 2>/dev/null || echo "（未配置远端，跳过 push；发布仍可继续）"

# GitHub Release
if command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1; then
  NOTES="$DIR/dist/RELEASE-NOTES-$VERSION.md"
  {
    echo "## WorkBuddy Tools $VERSION"
    echo
    echo "- macOS（darwin arm64/x86_64）zip：内置 daemon + 面板 + 启动脚本，纯 Node ≥22 零依赖"
    echo "- SHA-256 见同目录 .sha256 文件；安装：解压后 \`bash scripts/relaunch-with-cdp.sh\`"
    echo
    echo "AGPL-3.0 · 与 WorkBuddy/CodeBuddy 官方无隶属 · 不提供批量注册"
  } > "$NOTES"
  gh release create "$TAG" "$ASSET" "$ASSET.sha256" --title "$TAG" --notes-file "$NOTES"
  echo "✓ Release 已发布: $TAG"
else
  echo "（未检测到 gh CLI 或未登录）手动发布："
  echo "  git push origin $TAG"
  echo "  gh release create $TAG $ASSET $ASSET.sha256 --title $TAG --notes <notes>"
fi
