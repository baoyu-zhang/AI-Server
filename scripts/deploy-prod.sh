#!/usr/bin/env bash
# ============================================================================
# deploy-prod.sh —— 自用服务器的一键部署演练（Phase 5 后半）
#
# ⚠️ 用途边界（别和客户交付混为一谈）
#   本脚本是「我自己的服务器上跑通生产流程」用的：git pull → npm ci →
#   migrate → test → pm2 reload → 健康检查。它会装 devDependencies（vitest
#   门禁需要），依赖公网 npm registry。
#   客户内网交付走的是另一条链路：一键安装脚本 + 离线镜像 + 本地 npm 缓存，
#   **不要把这个脚本塞进离线包**，否则客户机上 npm ci 必失败。
#
# 六步，任何一步失败立即停止（set -e）：
#   1. 前置检查（git 工作区干净、pm2 可用）
#   2. git pull --ff-only（拒绝自动变基，避免把本地改动卷进去）
#   3. npm ci（服务端 + 前端；前端可 --skip-web 跳过）
#   4. migrate：SQLite 形态由 db.js 启动时自动迁移；pg 形态须先实现 migrate-cli.js
#   5. test：npm test（老脚本 + vitest 62 条单测门禁）
#   6. pm2 reload + 配置日志轮转 30 天 + 等 /api/health ready
#
# 用法：
#   bash scripts/deploy-prod.sh
#   bash scripts/deploy-prod.sh --skip-web    # 只改后端时用
#   SKIP_TEST=1 bash scripts/deploy-prod.sh   # 紧急回滚才用，正常不要跳
# ============================================================================
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SERVER_DIR="$ROOT/server"
WEB_DIR="$ROOT/web"
PORT="${PORT:-3000}"
DEPLOY_MODE="${DEPLOY_MODE:-sqlite}"
SKIP_WEB=false
SKIP_TEST="${SKIP_TEST:-0}"
[ "${1:-}" = "--skip-web" ] && SKIP_WEB=true

step() { printf '\n\033[1;34m==> %s\033[0m\n' "$*"; }
fail() { printf '\033[1;31m✗ %s\033[0m\n' "$*" >&2; exit 1; }

step "0/6 前置检查"
command -v git >/dev/null 2>&1 || fail "未安装 git"
command -v pm2 >/dev/null 2>&1 || fail "未安装 pm2（npm install -g pm2）"
[ -f "$SERVER_DIR/package-lock.json" ] || fail "缺 server/package-lock.json，无法 npm ci"
if [ -n "$(git -C "$ROOT" status --porcelain)" ]; then
  # npm install 可能动过 lockfile。这里只警告不阻断：自用机允许带本地改动演练，
  # 但 git pull 会被 --ff-only 拒绝（下一步），所以必须让人先知道。
  printf '\033[1;33m⚠️  工作区有未提交改动，git pull --ff-only 可能失败：\033[0m\n'
  git -C "$ROOT" status --short | head -20
fi

step "1/6 拉取代码（--ff-only，不自动变基）"
git -C "$ROOT" pull --ff-only

step "2/6 安装依赖（npm ci，含 devDeps 以跑测试门禁）"
(cd "$SERVER_DIR" && npm ci --no-audit --no-fund)
if [ "$SKIP_WEB" = true ]; then
  echo "跳过前端依赖与构建（--skip-web）"
else
  (cd "$WEB_DIR" && npm ci --no-audit --no-fund && NODE_OPTIONS= npm run build)
fi

step "3/6 数据库迁移"
if [ "$DEPLOY_MODE" = "pg" ]; then
  # Phase 1 落地前明确拒绝：只改 DEPLOY_MODE 不装 db-pg.js 会静默跑在 SQLite 上，
  # 却让 pm2 开 cluster —— 多进程抢同一 SQLite 文件锁，是最难查的故障形态。
  [ -f "$SERVER_DIR/migrate-cli.js" ] || fail "DEPLOY_MODE=pg 但缺 migrate-cli.js：请先完成 Phase 1"
  (cd "$SERVER_DIR" && node migrate-cli.js)
else
  echo "SQLite 形态：db.js 在启动时按 PRAGMA user_version 自动迁移，无需单独步骤"
fi

step "4/6 测试门禁"
if [ "$SKIP_TEST" = "1" ]; then
  printf '\033[1;33m⚠️  跳过测试（SKIP_TEST=1），仅限紧急回滚\033[0m\n'
else
  (cd "$SERVER_DIR" && npm test)
fi

step "5/6 日志轮转（pm2-logrotate，保留 30 天）"
if pm2 list 2>/dev/null | grep -q 'pm2-logrotate'; then
  pm2 set pm2-logrotate:max_age 30D
  pm2 set pm2-logrotate:retain 30
  pm2 set pm2-logrotate:compress true
  echo "已配置：30 天 / 最多 30 份 / gzip 压缩"
else
  echo "⚠️  未安装 pm2-logrotate，跳过。需要时：pm2 install pm2-logrotate"
fi

step "6/6 pm2 reload + 健康检查"
(cd "$SERVER_DIR" && pm2 start ecosystem.config.cjs --update-env 2>/dev/null || pm2 reload ai-server --update-env)
echo "等待 /api/health ready（最多 120 秒，冷启动含 embedding 模型加载）"
for i in $(seq 1 120); do
  if curl -fsS -m 2 --noproxy '*' "http://127.0.0.1:$PORT/api/health" >/tmp/deploy-prod-health.json 2>/dev/null; then
    if node -e 'const d=require("/tmp/deploy-prod-health.json");process.exit(d.ready===true?0:1)' 2>/dev/null; then
      echo "✅ 服务已就绪（DEPLOY_MODE=$DEPLOY_MODE）：http://localhost:$PORT"
      pm2 status
      exit 0
    fi
  fi
  sleep 1
done

printf '\033[1;31m✗ 120 秒内未就绪，最近一次 health 响应：\033[0m\n'
cat /tmp/deploy-prod-health.json 2>/dev/null || echo '(无响应)'
echo "排查：pm2 logs ai-server --lines 100"
exit 1
