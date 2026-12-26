#!/usr/bin/env bash
# 将本包构建、自检并推送到 GitHub，同时打 tag 触发 Release 构建。
# 用法：
#   bash scripts/upload-to-github.sh <owner/repo> [--private] [--tag v1.0.0]
# 前置条件：gh auth login 且已安装 Node.js >= 22。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO="${1:-}"
PRIVATE=""
TAG=""

shift || true
while [ "$#" -gt 0 ]; do
  case "$1" in
    --private) PRIVATE="--private" ;;
    --tag) TAG="${2:-}"; shift ;;
    *) echo "未知参数: $1" >&2; exit 1 ;;
  esac
  shift || true
done

if [ -z "$REPO" ]; then
  echo "用法: bash scripts/upload-to-github.sh <owner/repo> [--private] [--tag v1.0.0]" >&2
  exit 1
fi

command -v node >/dev/null || { echo "需要 Node.js >= 22" >&2; exit 1; }
command -v gh >/dev/null || { echo "需要 GitHub CLI (gh)" >&2; exit 1; }
gh auth status >/dev/null || { echo "请先运行 gh auth login" >&2; exit 1; }

cd "$ROOT"
echo "==> 预构建 lib/（GitHub 直装免构建授权）"
node scripts/build.mjs

echo "==> 离线自检"
node --test tests/smoke.test.mjs

echo "==> 初始化 Git 仓库（如尚未初始化）"
if [ ! -d .git ]; then
  git init -b main
fi

echo "==> 创建 GitHub 仓库（如不存在）"
if ! gh repo view "$REPO" >/dev/null 2>&1; then
  gh repo create "$REPO" $PRIVATE --source=. --remote=origin
else
  git remote add origin "https://github.com/${REPO}.git" 2>/dev/null || \
    git remote set-url origin "https://github.com/${REPO}.git"
fi

echo "==> 提交并推送"
git add -A
if ! git diff --cached --quiet; then
  git commit -m "feat: DSH x OpenCode free model bridge v1.0.0"
fi
git push -u origin HEAD:main

if [ -n "$TAG" ]; then
  echo "==> 打 tag 并触发 Release 工作流"
  git tag -f "$TAG"
  git push -f origin "$TAG"
fi

echo "完成。安装命令："
echo "  dsh plugin --profile web add github:${REPO}"
echo "  dsh plugin --profile desktop add github:${REPO}"
echo "  DSH Go 插件市场搜索：OpenCode 免费模型"
