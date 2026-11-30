#!/usr/bin/env bash
# ══════════════════════════════════════════════════════════════════
#  AI-Server 管理台 —— 所有日常操作的统一入口（客户机/本机通用）
#
#  设计原则：任何操作只从这里开始，不用记散落在包里的其他脚本。
#  内部自动完成：docker 探测（含 Lima VM 兜底）→ compose 解析 → 分场景调度。
# ══════════════════════════════════════════════════════════════════
set -uo pipefail
cd "$(dirname "$0")" || exit 1

# ---------- docker / compose 探测（与 install.sh 同一套兜底逻辑） ----------
DOCKER_BIN="docker"
if ! docker info >/dev/null 2>&1; then
  LIMA_SOCK="/tmp/lima-home/docker-client2/sock/docker.sock"
  if [ -S "$LIMA_SOCK" ]; then
    export DOCKER_HOST="unix://$LIMA_SOCK"
    echo "（本机未直接连上 docker，已自动指向 Lima VM）"
    docker info >/dev/null 2>&1 || { echo "❌ docker daemon 不可用"; exit 1; }
  else
    echo "❌ docker 不可用：客户机请先安装并启动 Docker；本机演练请先跑「一键安装.command」自动适配。"
    exit 1
  fi
fi

# compose 命令：插件优先，退回独立二进制
if docker compose version >/dev/null 2>&1; then
  COMPOSE="docker compose"
elif command -v docker-compose >/dev/null 2>&1; then
  COMPOSE="docker-compose"
else
  echo "❌ 找不到 docker compose（插件或独立 docker-compose 均未安装）"; exit 1
fi

# 项目名：与 install.sh 保持一致（.env 里有则以其为准）
PROJECT_NAME="$(grep -E '^COMPOSE_PROJECT_NAME=' .env 2>/dev/null | cut -d= -f2)"
PROJECT_NAME="${PROJECT_NAME:-ai-server-offline}"
export COMPOSE_PROJECT_NAME="$PROJECT_NAME"
APP_CONTAINER="${PROJECT_NAME}-app-1"
C() { $COMPOSE -f docker-compose.yml --env-file .env "$@"; }

# ---------- 菜单 ----------
show_menu() {
  cat <<'MENU'

═══════════════ AI-Server 管理台 ═══════════════
【部署】
  1) 初次部署 / 重新安装
  2) 升级到新版本包（自动先备份）
  3) 验收复核（不动任何配置）
【数据】
  4) 立即备份（整卷快照，保留最近 7 组）
  5) 查看备份列表 / 校验备份文件
  6) 从备份恢复（危险，会覆盖现有数据）
  7) 查看数据库（只读菜单：对话/账号/记忆/用量/审计）
【服务】
  8) 服务状态与健康检查
  9) 查看最近日志
 10) 重启服务
【配置】
 11) 配置内网模型网关（改 .env + 重启 + 实测对话）
 12) 换品牌 / 安装许可（打印操作摘要）
  0) 退出
MENU
}

# ---------- 各操作 ----------
act_install()    { echo "开始安装（重复运行 = 覆盖重装，数据卷不受影响）…"; bash ./install.sh "$@"; }
act_upgrade() {
  echo "── 升级流程 ──"
  echo "第 1 步：请先把【新版包】的文件覆盖到本目录。"
  echo "  ⚠️  覆盖时必须保留这三个现场文件：.env、INSTALL-REPORT.txt、branding.json（如有）"
  read -rp "   已完成覆盖？（回车=已完成 / n=取消）" a
  [ "${a:-}" = "n" ] && { echo "已取消"; return; }
  if [ -f SHA256SUMS ]; then
    echo "第 2 步：校验新包完整性…"
    if shasum -a 256 -c SHA256SUMS >/tmp/mgr-check.log 2>&1; then
      echo "   校验全部通过"
    else
      grep -v ': OK$' /tmp/mgr-check.log | head -5
      echo "   ⚠️  docker-compose.yml 现场改过端口属正常现象，其余不一致请勿继续"
      read -rp "   仍要继续升级？（回车=继续 / n=取消）" a
      [ "${a:-}" = "n" ] && { echo "已取消"; return; }
    fi
  fi
  echo "第 3 步：升级前自动备份…"
  C exec app node backup.js || { echo "❌ 备份失败，终止升级（数据安全优先）"; return; }
  echo "第 4 步：导入新镜像并重建容器（服务中断约 1 分钟）…"
  act_install || return
  echo "✅ 升级完成。若需回退：用第 6 项恢复刚才的备份，再用旧包的 install.sh 重跑。"
}
act_backup()     { C exec app node backup.js; }
act_list_backup(){ C exec app node restore.js --list; echo; read -rp "输入要校验的备份文件名（回车=跳过校验）：" f; [ -n "${f:-}" ] && C exec app node restore.js --verify "$f"; }
act_restore() {
  echo "⚠️  恢复会覆盖现有全部数据（数据库/上传文件/业务数据），原目录会自动改名留底。"
  C exec app node restore.js --list || return
  read -rp "输入要恢复的备份文件名：" f
  [ -z "${f:-}" ] && { echo "已取消"; return; }
  read -rp "确认恢复？输入大写 YES 继续：" c; [ "$c" = "YES" ] || { echo "已取消"; return; }
  C exec app node restore.js --restore "$f" --force && C restart app && echo "✅ 恢复完成，服务已重启"
}
act_db()         { bash ./查数据库.command; }
act_status() {
  docker ps --filter "name=$APP_CONTAINER" --format '容器: {{.Names}}  状态: {{.Status}}'
  echo -n "健康检查: "
  curl -s -m 5 http://127.0.0.1:3000/api/health | head -c 200 || echo "（本机 127.0.0.1:3000 无响应——客户机请把地址换成服务器 IP）"
  echo
}
act_logs()       { read -rp "看最近多少行？（回车=100）" n; C logs --tail "${n:-100}" app; }
act_restart()    { C restart app && sleep 8 && act_status; }
act_gateway() {
  echo "── 配置内网模型网关（只改网关相关字段，不动账号/密码/密钥/数据） ──"
  echo "地址示例：http://<网关机IP>:<端口>/v1   （客户机内网填网关实际 IP）"
  askv() { # askv 字段名 说明 默认值 → 写回全局变量 REPLY_VAL
    local cur; cur="$(grep -E "^$1=" .env 2>/dev/null | head -1 | cut -d= -f2-)"
    read -rp "$2 [当前: ${cur:-未配置，回车=取默认 $3}]: " v
    REPLY_VAL="${v:-${cur:-$3}}"
  }
  local base key mf mr mv mj
  askv DEEPSEEK_BASE_URL "网关地址" "" ; base="$REPLY_VAL"
  [ -z "$base" ] && { echo "❌ 网关地址不能为空"; return; }
  askv DEEPSEEK_API_KEY "网关 API Key" "sk-gateway-local" ; key="$REPLY_VAL"
  askv MODEL_FAST        "快速模型"   "" ; mf="$REPLY_VAL"
  askv MODEL_REASONING   "推理模型"   "" ; mr="$REPLY_VAL"
  askv MODEL_VISION      "视觉模型"   "" ; mv="$REPLY_VAL"
  askv MODEL_JUDGE       "判定模型"   "" ; mj="$REPLY_VAL"
  cp .env ".env.bak-gw-$(date +%Y%m%d-%H%M%S)"
  for kv in "DEEPSEEK_BASE_URL=$base" "DEEPSEEK_API_KEY=$key" "MODEL_FAST=$mf" \
            "MODEL_REASONING=$mr" "MODEL_VISION=$mv" "MODEL_JUDGE=$mj"; do
    local k="${kv%%=*}" v="${kv#*=}"
    if grep -qE "^$k=" .env; then
      sed -i '' "s|^$k=.*|$k=$v|" .env 2>/dev/null || sed -i "s|^$k=.*|$k=$v|" .env
    else
      printf '%s=%s\n' "$k" "$v" >> .env
    fi
  done
  echo "✅ .env 已更新（已自动备份旧值），重启容器生效…"
  C restart app && sleep 8 && act_status
  echo "请在前端发一条对话实测网关是否真的通（连不上时模型会报错，.env 备份可随时回退）。"
}
act_branding() {
  cat <<'BRAND'
换品牌 / 装许可（无需重建镜像，改完重启即生效）：
  1. cp templates/branding.example.json ./branding.json   然后编辑
  2. 许可文件放到 ./license.json（合同约定口径，详见操作手册第 5 节）
  3. 重启：本菜单第 10 项，或  $COMPOSE restart app
  注意：改的是数据卷与包目录文件，不动镜像与 SHA256SUMS。
BRAND
}

# ---------- 主循环 ----------
while true; do
  show_menu
  read -rp "请选择: " ch
  echo
  case "${ch:-}" in
    1) act_install ;;
    2) act_upgrade ;;
    3) bash ./install.sh --check ;;
    4) act_backup ;;
    5) act_list_backup ;;
    6) act_restore ;;
    7) act_db ;;
    8) act_status ;;
    9) act_logs ;;
    10) act_restart ;;
    11) act_gateway ;;
    12) act_branding ;;
    0|q|Q) echo "再见"; break ;;
    *) echo "无效选项" ;;
  esac
  echo
  read -rp "—— 回车返回菜单 ——" _x
done
