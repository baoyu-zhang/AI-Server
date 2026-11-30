#!/usr/bin/env bash
# ============================================================================
# 重新打包.command —— 改完代码后一条命令完成「测试→打包→校验→同步→热升级」
# ============================================================================
# 用法：
#   bash scripts/重新打包.command                 # 交互式（默认全做，关键处询问）
#   bash scripts/重新打包.command --yes           # 全自动，不询问
#   bash scripts/重新打包.command --skip-test     # 跳过 npm test（赶时间时）
#   bash scripts/重新打包.command --skip-web      # 跳过前端本地构建检查
#   bash scripts/重新打包.command --no-sync       # 只打包，不同步到桌面安装目录
#   bash scripts/重新打包.command --restart       # 同步后直接 docker load + 重启容器
#   TARGET_PLATFORM=linux/amd64 bash ...          # 给 x86_64 客户机打包时指定
#
# 对应 docs/开发与打包指南.md 第三节的「六步」，本脚本把它们串起来并加了防呆。
# ============================================================================
set -euo pipefail
export LANG="${LANG:-zh_CN.UTF-8}"

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

# ---- 参数解析 ----
ASSUME_YES=0; SKIP_TEST=0; SKIP_WEB=0; NO_SYNC=0; RESTART=0
for arg in "$@"; do
  case "$arg" in
    --yes) ASSUME_YES=1 ;;
    --skip-test) SKIP_TEST=1 ;;
    --skip-web) SKIP_WEB=1 ;;
    --no-sync) NO_SYNC=1 ;;
    --restart) RESTART=1 ;;
    *) echo "未知参数：$arg（可用：--yes --skip-test --skip-web --no-sync --restart）"; exit 1 ;;
  esac
done
ask() { # ask "问题" → 0=是
  [ "$ASSUME_YES" = 1 ] && return 0
  [ -t 0 ] || return 0   # 非交互环境（如 CI 管道）默认继续
  read -rp "$1 [回车=是 / n=否] " a; [ "${a:-}" != "n" ]
}
step() { echo ""; echo "━━━ $1 ━━━"; }

# ---- docker daemon 就绪检查（本机 Lima VM 自动适配，客户机构原生 docker 直接过）----
if ! docker info >/dev/null 2>&1; then
  for sock in /tmp/lima-home/*/sock/docker.sock; do
    if [ -S "$sock" ] && DOCKER_HOST="unix://$sock" docker info >/dev/null 2>&1; then
      export DOCKER_HOST="unix://$sock"
      break
    fi
  done
fi
if ! docker info >/dev/null 2>&1; then
  echo "❌ docker daemon 未就绪。本机请先启动 Lima VM（limactl start），或启动 Docker Desktop。"
  exit 1
fi

# ---- 0) 平台检测：不指定就按本机 CPU 决定 ----
case "${TARGET_PLATFORM:-auto}" in
  auto|linux/auto)
    case "$(uname -m)" in
      arm64|aarch64) TARGET_PLATFORM=linux/arm64 ;;
      x86_64|amd64)  TARGET_PLATFORM=linux/amd64 ;;
      *) echo "❌ 未知架构 $(uname -m)，请显式指定 TARGET_PLATFORM=linux/arm64 或 linux/amd64"; exit 1 ;;
    esac ;;
esac
echo "目标平台：${TARGET_PLATFORM}（给客户机打包前先确认对方 CPU：uname -m）"

# ---- 1) git 状态提醒（不阻断，但要知道自己在打包什么）----
step "[1/6] 检查 git 状态"
if [ -n "$(git status --porcelain)" ]; then
  echo "⚠️ 有未提交的改动，打包会把工作区当前内容打进镜像（不是 git 里已提交的版本）："
  git status --short | head -10
  ask "继续打包？"
else
  echo "工作区干净，打包内容 = 最新提交 $(git log --oneline -1)"
fi

# ---- 2) 后端全量测试 ----
if [ "$SKIP_TEST" = 1 ]; then
  step "[2/6] 跳过 npm test（--skip-test）"
else
  step "[2/6] 后端全量测试（npm test，13 个测试文件）"
  ( cd server && npm test )
fi

# ---- 3) 前端本地构建（提前暴露 TS 报错；docker build 里还会再构建一次）----
if [ "$SKIP_WEB" = 1 ]; then
  step "[3/6] 跳过前端本地构建（--skip-web）"
else
  step "[3/6] 前端本地构建检查（vue-tsc + vite build）"
  ( cd web && npm run build )
fi

# ---- 4) 重打包（build 脚本内部：模型缓存→docker build→导出压缩→清现场文件→SHA256SUMS）----
step "[4/6] 重打包（docker build 有层缓存，通常几分钟）"
TARGET_PLATFORM="$TARGET_PLATFORM" bash scripts/build-offline-bundle.sh | tail -25

BUNDLE_DIR="$(ls -td "$ROOT"/output/offline-bundle-* | head -1)"
echo "产物目录：${BUNDLE_DIR}"

# ---- 5) 校验产物完整性 ----
step "[5/6] 校验产物 SHA256"
( cd "$BUNDLE_DIR" && shasum -a 256 -c SHA256SUMS | grep -c ': OK' )
( cd "$BUNDLE_DIR" && if shasum -a 256 -c SHA256SUMS | grep -qv ': OK'; then
    echo "❌ 校验和存在失败项，打包产物异常，停止。"; exit 1
  fi
  # 现场文件泄漏检查：包里绝不允许出现 .env / INSTALL-REPORT
  if [ -e "$BUNDLE_DIR/.env" ] || [ -e "$BUNDLE_DIR/INSTALL-REPORT.txt" ]; then
    echo "❌ 包里出现了现场文件（.env / INSTALL-REPORT.txt），先清理再重新校验！"; exit 1
  fi
  echo "✅ 产物校验通过，无现场文件泄漏" )

# ---- 6) 同步到桌面安装目录（保留现场 .env 与报告）----
DESKTOP_DIR="${DESKTOP_DIR:-$(ls -td "$HOME"/Desktop/offline-bundle-* 2>/dev/null | head -1 || true)}"
if [ "$NO_SYNC" = 1 ] || [ -z "$DESKTOP_DIR" ]; then
  step "[6/6] 跳过同步（--no-sync 或未找到桌面安装目录）"
else
  step "[6/6] 同步到桌面安装目录：${DESKTOP_DIR}"
  echo "   （.env / INSTALL-REPORT.txt 现场文件保留不动）"
  ask "执行同步？"
  rsync -a --delete \
    --exclude '.env' --exclude 'INSTALL-REPORT.txt' --exclude '.env.bak-*' \
    "$BUNDLE_DIR/" "$DESKTOP_DIR/"
  ( cd "$DESKTOP_DIR" && shasum -a 256 -c SHA256SUMS | grep -c ': OK' )
  echo "✅ 同步完成"
fi

# ---- 7)（可选）热升级本机容器 ----
if [ "$RESTART" = 1 ] || { [ "$NO_SYNC" = 0 ] && [ -n "$DESKTOP_DIR" ] && ask "顺便热升级本机容器（docker load + 重启）？"; }; then
  step "[7] 热升级本机容器"
  if ! docker info >/dev/null 2>&1; then
    for sock in /tmp/lima-home/*/sock/docker.sock; do
      [ -S "$sock" ] && DOCKER_HOST="unix://$sock" docker info >/dev/null 2>&1 && export DOCKER_HOST="unix://$sock" && break
    done
  fi
  docker info >/dev/null 2>&1 || { echo "❌ docker 不可用，跳过热升级（不影响打包产物）"; exit 0; }
  docker load -i "$DESKTOP_DIR/image.tar.gz"
  ( cd "$DESKTOP_DIR" \
    && COMPOSE_PROJECT_NAME=ai-server-offline docker-compose -f docker-compose.yml --env-file .env up -d --force-recreate 2>/dev/null \
    || COMPOSE_PROJECT_NAME=ai-server-offline docker compose -f docker-compose.yml --env-file .env up -d --force-recreate )
  sleep 15
  curl -sf http://127.0.0.1:3000/api/health | grep -o '"commit":"[^"]*"' || true
  bash "$DESKTOP_DIR/install.sh" --check
fi

echo ""
echo "✅ 全部完成。产物：${BUNDLE_DIR}"
echo "   给 x86_64 客户机的包要换到 x86 构建机上打：TARGET_PLATFORM=linux/amd64 bash scripts/重新打包.command"
