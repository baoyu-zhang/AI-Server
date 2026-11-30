#!/usr/bin/env bash
# ══════════════════════════════════════════════════════════════════
#  AI-Server 管理台 —— 所有日常操作的统一入口（客户机/本机通用）
#
#  双击即可使用（macOS 自动用 Terminal 打开），Linux 执行 bash 管理台.command。
#  设计原则：任何操作只从这里开始，不用记散落在包里的其他脚本。
#  内部自动完成：docker 探测（含 Lima VM 兜底）→ compose 解析 → 分场景调度。
# ══════════════════════════════════════════════════════════════════
set -uo pipefail
cd "$(dirname "$0")" || exit 1

# ---------- 颜色（仅在终端里启用，管道/日志不受影响） ----------
if [ -t 1 ]; then
  C_G='\033[32m'; C_R='\033[31m'; C_Y='\033[33m'; C_B='\033[36m'; C_DIM='\033[2m'; C_0='\033[0m'
else
  C_G=''; C_R=''; C_Y=''; C_B=''; C_DIM=''; C_0=''
fi
ok()   { printf "${C_G}✅ %s${C_0}\n" "$*"; }
err()  { printf "${C_R}❌ %s${C_0}\n" "$*"; }
warn() { printf "${C_Y}⚠️  %s${C_0}\n" "$*"; }
info() { printf "${C_B}%s${C_0}\n" "$*"; }

# ---------- docker / compose 探测（与 install.sh 同一套兜底逻辑） ----------
DOCKER_BIN="docker"
if ! docker info >/dev/null 2>&1; then
  LIMA_SOCK="/tmp/lima-home/docker-client2/sock/docker.sock"
  if [ -S "$LIMA_SOCK" ]; then
    export DOCKER_HOST="unix://$LIMA_SOCK"
    warn "本机未直接连上 docker，已自动指向 Lima VM"
    docker info >/dev/null 2>&1 || { err "docker daemon 不可用"; exit 1; }
  else
    err "docker 不可用：客户机请先安装并启动 Docker；本机演练请先跑「一键安装.command」自动适配。"
    exit 1
  fi
fi

# compose 命令：插件优先，退回独立二进制
if docker compose version >/dev/null 2>&1; then
  COMPOSE="docker compose"
elif command -v docker-compose >/dev/null 2>&1; then
  COMPOSE="docker-compose"
else
  err "找不到 docker compose（插件或独立 docker-compose 均未安装）"; exit 1
fi

# 项目名：与 install.sh 保持一致（.env 里有则以其为准）
PROJECT_NAME="$(grep -E '^COMPOSE_PROJECT_NAME=' .env 2>/dev/null | cut -d= -f2)"
PROJECT_NAME="${PROJECT_NAME:-ai-server-offline}"
export COMPOSE_PROJECT_NAME="$PROJECT_NAME"
APP_CONTAINER="${PROJECT_NAME}-app-1"
IMAGE_TAG="ai-server-offline:latest"
C() { $COMPOSE -f docker-compose.yml --env-file .env "$@"; }
pause() { echo; printf "${C_DIM}—— 回车返回菜单 ——${C_0}\n"; read -r; }
ask_yn() { # ask_yn "提示" → 0=继续
  local a; read -rp "$1 [回车=是 / n=否] " a; [ "${a:-}" != "n" ]
}

# ---------- 各操作 ----------
act_install() {
  info "开始安装（重复运行 = 覆盖重装，数据卷不受影响）…"
  bash ./install.sh "$@"
}

# 升级：覆盖新包 → 校验 → 备份 → 记录回滚点 → 导入 → 重建 → 验收
act_upgrade() {
  echo "── 升级流程 ──"
  echo "第 1 步：请先把【新版包】的文件覆盖到本目录。"
  warn "覆盖时必须保留这三个现场文件：.env、INSTALL-REPORT.txt、branding.json（如有）"
  read -rp "   已完成覆盖？（回车=已完成 / n=取消）" a
  [ "${a:-}" = "n" ] && { echo "已取消"; return; }
  if [ -f SHA256SUMS ]; then
    echo "第 2 步：校验新包完整性…"
    if shasum -a 256 -c SHA256SUMS >/tmp/mgr-check.log 2>&1; then
      ok "校验全部通过"
    else
      grep -v ': OK$' /tmp/mgr-check.log | head -5
      warn "docker-compose.yml 现场改过端口属正常现象，其余不一致请勿继续"
      ask_yn "   仍要继续升级？" || { echo "已取消"; return; }
    fi
  fi

  echo "第 3 步：记录回滚点（当前镜像 ID + 升级前数据）…"
  local old_img
  old_img="$(docker inspect "$APP_CONTAINER" --format '{{.Image}}' 2>/dev/null)"
  if [ -n "$old_img" ]; then
    { echo "IMAGE_ID=$old_img"; echo "IMAGE_TAG=$IMAGE_TAG"; } > .rollback-state
    ok "已记录当前镜像 $(echo "$old_img" | cut -c8-19)"
  else
    warn "读不到当前容器镜像，回滚点只记录数据备份"
    rm -f .rollback-state
  fi

  echo "第 4 步：升级前自动备份…"
  C exec app node backup.js || { err "备份失败，终止升级（数据安全优先）"; rm -f .rollback-state; return; }
  local newest
  newest="$(docker exec "$APP_CONTAINER" sh -c 'ls -t /app/data/backups/*.tar.gz 2>/dev/null | head -1' 2>/dev/null | xargs -r basename)"
  if [ -n "$newest" ] && [ -f .rollback-state ]; then
    echo "BACKUP=$newest" >> .rollback-state
    ok "回滚点已就绪：镜像 + 备份 $newest"
  fi

  echo "第 5 步：导入新镜像并重建容器（服务中断约 1 分钟）…"
  act_install || return
  ok "升级完成。万一异常，进管理台选【13 一键回滚】即可退回升级前状态。"
}

# 一键回滚：镜像退回升级前 + 数据恢复升级前备份 + 重建 + 验收
act_rollback() {
  echo "── 一键回滚 ──"
  if [ ! -f .rollback-state ]; then
    warn "没有回滚记录（只有通过本管理台第 2 项升级过才会生成）。"
    echo "   手动回退可参考 docs/操作手册.md：镜像用旧 image ID 重新打 tag，"
    echo "   数据用第 6 项从指定备份恢复。"
    return
  fi
  local img_id img_tag bkp
  img_id="$(grep -E '^IMAGE_ID=' .rollback-state | cut -d= -f2-)"
  img_tag="$(grep -E '^IMAGE_TAG=' .rollback-state | cut -d= -f2-)"
  bkp="$(grep -E '^BACKUP=' .rollback-state | cut -d= -f2-)"
  echo "将把服务恢复到升级前状态："
  echo "  · 镜像  → $img_tag（旧镜像 ${img_id:7:12}）"
  echo "  · 数据  → ${bkp:-（无备份记录，仅回滚镜像）}"
  warn "升级之后产生的新对话、新上传会全部丢失（它们只存在于被回退的版本里）。"
  printf "确认回滚？输入大写 YES 继续：" ; read -r c
  [ "${c:-}" = "YES" ] || { echo "已取消"; return; }

  echo "① 镜像退回旧版本…"
  if [ -n "$img_id" ] && docker inspect "$img_id" >/dev/null 2>&1; then
    docker tag "$img_id" "$img_tag" || { err "镜像回滚失败"; return; }
    ok "已把 $img_tag 指回旧镜像"
  else
    warn "旧镜像已不存在（可能被清理），只回滚数据"
  fi
  if [ -n "$bkp" ]; then
    echo "② 恢复升级前数据备份 $bkp …"
    C exec app node restore.js --restore "$bkp" --force || { err "数据恢复失败，请勿重启，检查备份"; return; }
  fi
  echo "③ 用旧镜像重建容器…"
  C up -d --force-recreate || { err "容器重建失败"; return; }
  sleep 8
  echo "④ 验收…"
  bash ./install.sh --check || warn "验收有失败项，请看上方输出定位问题"
  ok "回滚完成。确认服务正常后可删除 .rollback-state；新版包仍在本目录外可重新升级。"
}

act_backup()      { C exec app node backup.js; }
act_list_backup() { C exec app node restore.js --list; echo; read -rp "输入要校验的备份文件名（回车=跳过校验）：" f; [ -n "${f:-}" ] && C exec app node restore.js --verify "$f"; }
act_restore() {
  echo "── 恢复（只回数据，不动镜像） ──"
  warn "恢复会覆盖现有全部数据（数据库/上传文件/业务数据），原目录会自动改名留底。"
  C exec app node restore.js --list || return
  read -rp "输入要恢复的备份文件名：" f
  [ -z "${f:-}" ] && { echo "已取消"; return; }
  printf "确认恢复？输入大写 YES 继续：" ; read -r c
  [ "${c:-}" = "YES" ] || { echo "已取消"; return; }
  C exec app node restore.js --restore "$f" --force && C restart app && ok "恢复完成，服务已重启"
}
act_db()      { bash ./查数据库.command; }
act_status() {
  docker ps --filter "name=$APP_CONTAINER" --format "容器: {{.Names}}  状态: {{.Status}}" | sed 's/^/  /'
  echo -n "  健康检查: "
  curl -s -m 5 http://127.0.0.1:3000/api/health | head -c 200 || printf "(本机 127.0.0.1:3000 无响应——客户机请把地址换成服务器 IP)"
  echo
}
act_logs()    { read -rp "看最近多少行？（回车=100）" n; C logs --tail "${n:-100}" app; }
act_restart() { C restart app && sleep 8 && act_status; }
act_gateway() {
  echo "── 配置内网模型网关（只改网关相关字段，不动账号/密码/密钥/数据） ──"
  echo "地址示例：http://<网关机IP>:<端口>/v1   （客户机内网填网关实际 IP）"
  local base key mf mr mv mj
  askv() { local cur; cur="$(grep -E "^$1=" .env 2>/dev/null | head -1 | cut -d= -f2-)"; read -rp "$2 [当前: ${cur:-未配置，回车=取默认 $3}]: " v; REPLY_VAL="${v:-${cur:-$3}}"; }
  askv DEEPSEEK_BASE_URL "网关地址" "" ; base="$REPLY_VAL"
  [ -z "$base" ] && { err "网关地址不能为空"; return; }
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
  ok ".env 已更新（已自动备份旧值），重启容器生效…"
  C restart app && sleep 8 && act_status
  echo "请在前端发一条对话实测网关是否真的通（连不上时模型会报错，.env 备份可随时回退）。"
}
act_branding() {
  cat <<'BRAND'
换品牌 / 装许可（无需重建镜像，改完重启即生效）：
  1. cp templates/branding.example.json ./branding.json   然后编辑
  2. 许可文件放到 ./license.json（合同约定口径，详见操作手册第 5 节）
  3. 重启：本菜单第 10 项
  注意：改的是数据卷与包目录文件，不动镜像与 SHA256SUMS。
BRAND
}

# ---------- 双击友好的菜单界面 ----------
show_menu() {
  clear
  printf "${C_B}╔══════════════════════════════════════════════╗${C_0}\n"
  printf "${C_B}║        AI-Server  管  理  台                  ║${C_0}\n"
  printf "${C_B}║     部署 · 升级 · 数据 · 服务 · 配置          ║${C_0}\n"
  printf "${C_B}╚══════════════════════════════════════════════╝${C_0}\n"
  printf "\n"
  printf "${C_G}【部署】${C_0}\n"
  echo "  1) 初次部署 / 重新安装"
  echo "  2) 升级到新版本包（自动校验 → 备份 → 记录回滚点）"
  echo "  3) 验收复核（不动任何配置）"
  printf "${C_G}【数据】${C_0}\n"
  echo "  4) 立即备份（整卷快照，保留最近 7 组）"
  echo "  5) 查看备份列表 / 校验备份文件"
  echo "  6) 从备份恢复（危险，会覆盖现有数据）"
  printf "${C_R} 13) 一键回滚到升级前（版本+数据一起退回）${C_0}\n"
  echo "  7) 查看数据库（只读菜单：对话/账号/记忆/用量/审计）"
  printf "${C_G}【服务】${C_0}\n"
  echo "  8) 服务状态与健康检查"
  echo "  9) 查看最近日志"
  echo " 10) 重启服务"
  printf "${C_G}【配置】${C_0}\n"
  echo " 11) 配置内网模型网关（改 .env + 重启）"
  echo " 12) 换品牌 / 安装许可（操作摘要）"
  echo "  0) 退出"
}

# ---------- macOS 图形按钮界面（双击时优先弹出，点按钮选操作） ----------
GUI=0
if [ "$(uname)" = "Darwin" ] && command -v osascript >/dev/null 2>&1 && [ -t 0 ]; then
  if osascript -e 'return "ok"' >/dev/null 2>&1; then
    GUI=1
    info "检测到 macOS 桌面：将以图形按钮方式选择操作（取消按钮=退出）"
    sleep 1
  fi
fi
gui_pick() { # 弹出原生选择框，返回编号文本；取消返回空
  osascript <<'OSA' 2>/dev/null
set L to {"① 初次部署 / 重新安装", "② 升级到新版本包（自动校验→备份→回滚点）", "③ 验收复核", "④ 立即备份", "⑤ 查看备份列表 / 校验备份", "⑥ 从备份恢复（危险，会覆盖数据）", "⑦ 一键回滚到升级前（危险）", "⑧ 查看数据库（只读）", "⑨ 服务状态与健康检查", "⑩ 查看最近日志", "⑪ 重启服务", "⑫ 配置内网模型网关", "⑬ 换品牌 / 安装许可", "— 退出管理台 —"}
set R to choose from list L with title "AI-Server 管理台" with prompt "点选要执行的操作，再点「执 行」。执行结果会显示在后面的终端窗口里。" default items {"⑨ 服务状态与健康检查"} OK button name "执 行" cancel button name "退 出"
if R is false then return ""
set v to item 1 of R
repeat with i from 1 to count of L
  if v is item i of L then return i as text
end repeat
return ""
OSA
}

# ---------- 主循环 ----------
while true; do
  if [ "$GUI" = 1 ]; then
    ch="$(gui_pick)"
    [ -z "${ch:-}" ] && { printf "再见\n"; break; }
    echo
  else
    show_menu
    read -rp "请输入编号: " ch
    echo
  fi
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
    13) act_rollback ;;
    0|q|Q) printf "再见\n"; break ;;
    *) warn "无效选项" ;;
  esac
  pause
done
