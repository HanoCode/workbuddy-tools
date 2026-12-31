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
# macOS dmg 磁盘镜像（pack.sh 在 macOS 上生成；缺失不阻断）
DMG_ASSET="$DIR/dist/WorkBuddy-Tools-$VERSION-darwin.dmg"
if [ -f "$DMG_ASSET" ] && [ -f "$DMG_ASSET.sha256" ]; then
  ASSETS+=("$DMG_ASSET" "$DMG_ASSET.sha256")
fi
# Windows .exe 安装程序（pack.sh 在检测到 Inno Setup 时生成；缺失不阻断）
WIN_SETUP="$DIR/dist/WorkBuddy-Tools-$VERSION-win64-setup.exe"
if [ -f "$WIN_SETUP" ] && [ -f "$WIN_SETUP.sha256" ]; then
  ASSETS+=("$WIN_SETUP" "$WIN_SETUP.sha256")
fi

# Tag：已存在且指向不同提交时报错（tag -f 强移 + 普通 push 会静默失败、远端仍指旧版）
if git -C "$DIR" rev-parse -q --verify "refs/tags/$TAG" >/dev/null 2>&1; then
  HEAD_SHA=$(git -C "$DIR" rev-parse HEAD)
  TAG_SHA=$(git -C "$DIR" rev-parse "$TAG")
  if [ "$HEAD_SHA" != "$TAG_SHA" ]; then
    echo "✗ tag $TAG 已存在且指向 $TAG_SHA（HEAD=$HEAD_SHA）。确认覆盖请手动执行：git tag -f $TAG && git push -f origin $TAG"
    exit 1
  fi
  echo "tag $TAG 已指向当前 HEAD，复用"
else
  git -C "$DIR" tag "$TAG"
fi
git -C "$DIR" push origin "$TAG" 2>/dev/null || echo "（未配置远端，跳过 push；发布仍可继续）"

# GitHub Release
# Release 说明：更新内容取上个 tag 之后的提交标题（发布提交写清楚改了什么），下载表放在最后，
# 面板更新弹窗优先展示更新内容。
NOTES="$DIR/dist/RELEASE-NOTES-$VERSION.md"
PREV_TAG="$(git -C "$DIR" describe --tags --abbrev=0 "${TAG}^" 2>/dev/null || true)"
CHANGES="$(git -C "$DIR" log "${PREV_TAG:+$PREV_TAG..}HEAD" --no-merges --pretty=format:'- %s' \
  | sed -E 's/^- release: v?[0-9]+(\.[0-9]+)*[[:space:]]*/- /' | awk 'NF')"
[ -n "$CHANGES" ] || CHANGES="- 维护与修复"
{
  echo "## WorkBuddy Tools v$VERSION"
  echo
  echo "### 更新内容"
  echo
  echo "$CHANGES"
  echo
  echo "### 下载安装"
  echo
  echo "三平台发布包（纯 Node ≥ 22 零依赖；SHA-256 见同名 .sha256）："
  echo
  echo "| 平台 | 产物 | 启动 | 停止 |"
  echo "|---|---|---|---|"
  echo "| macOS（zip） | \`WorkBuddy-Tools-$VERSION-darwin.zip\` | \`sh start.sh\` | \`sh stop.sh\` |"
  echo "| macOS（dmg 磁盘镜像） | \`WorkBuddy-Tools-$VERSION-darwin.dmg\` | 挂载后复制目录，\`sh start.sh\` | \`sh stop.sh\` |"
  echo "| Windows（安装程序） | \`WorkBuddy-Tools-$VERSION-win64-setup.exe\` | 安装后开始菜单启动（静默无窗、单实例） | 系统设置卸载 |"
  echo "| Windows（便携 zip） | \`WorkBuddy-Tools-$VERSION-win64.zip\` | 双击 \`Start-WorkBuddy-Tools.cmd\` 或 \`Start-WorkBuddy-Tools.vbs\` | 双击 \`Stop-WorkBuddy-Tools.cmd\` |"
  echo "| Linux | \`WorkBuddy-Tools-$VERSION-linux.zip\` | \`sh start.sh\` | \`sh stop.sh\` |"
  echo
  echo "Windows 需 Node ≥ 22：优先使用 WorkBuddy 自带运行时，其次 PATH；客户端路径自动发现（运行进程/各盘符/注册表），无需手工配置。"
  echo "状态页 \`http://127.0.0.1:47832/console\`；CLI \`node bin/wd.js --help\`。"
  echo
  echo "AGPL-3.0 · 与 WorkBuddy/CodeBuddy 官方无隶属 · 不提供批量注册"
} > "$NOTES"
if command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1; then
  # bash 3.2 + set -u 下空数组展开会 unbound variable（1c750ec 同类隐患）：展开加存在性守卫
  gh release create "$TAG" ${ASSETS[@]+"${ASSETS[@]}"} --title "$TAG" --notes-file "$NOTES"
  echo "✓ Release 已发布: ${TAG}（${#ASSETS[@]} 个资产）"
else
  echo "（未检测到 gh CLI 或未登录）手动发布："
  echo "  git push origin $TAG"
  echo "  gh release create $TAG ${ASSETS[*]} --title $TAG --notes-file $NOTES"
fi
