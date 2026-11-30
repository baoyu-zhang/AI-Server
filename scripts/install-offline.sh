#!/usr/bin/env bash
# ============================================================================
# install-offline.sh —— 客户机「一键安装 + 自动验收」
# ============================================================================
# 本脚本由 build-offline-bundle.sh 打进离线包根目录（包名 install.sh）。
# 客户拿到包解压后只需运行一个命令 / 双击一个入口，其余全自动：
#   0) 环境自检：docker / daemon / CPU 架构 / 端口占用
#   1) 完整性校验：SHA256SUMS 逐文件核对（防止拷贝损坏或中途换包）
#   2) 镜像导入：docker load（已导入则跳过，可重复运行）
#   3) 现场生成配置：.env 从模板渲染，随机密钥本地生成，绝不随包分发密钥
#   4) 启动服务：docker compose up -d --no-build（离线包无源码，绝不能 build）
#   5) 自动验收：容器 healthy + /api/health + 前端 200 + 网关连通性
#   6) 写安装报告：INSTALL-REPORT.txt（脱敏，不含明文密码）
#
# ===== 为什么要有这一层 =====
# 原来客户要手抄 6 条命令，任何一步输错（尤其漏掉 --no-build、把模型名漏配一个）
# 都要来回沟通一轮。这里把「顺序、参数、判据」全部固化，客户只负责回答两个问题：
# 模型接哪里、管理员账号叫什么。密码由脚本生成，只在终端出现一次。
#
# ===== 安全边界（必须如实说明）=====
# * 本包不安装 Docker 本身：Docker 是前置条件（客户 IT 一般预装）。脚本检测到缺失
#   会给出可操作的中文指引并明确退出，绝不假装「一键安装成功」。
# * .env 含明文密码，权限 0600；已存在时默认不覆盖（重跑不会冲掉现场密钥）。
# * 许可强制（LICENSE_ENFORCE=1）不会由脚本擅自开启，必须由合同口径显式指定。
#
# ===== 用法 =====
#   ./install.sh                        # 交互安装（推荐，双击 一键安装.command 等价）
#   ./install.sh --check                # 只做验收，不改任何东西（安装后复核用）
#   ./install.sh --force                # 允许重新生成 .env / 重新导入镜像（先备份）
#   ./install.sh --non-interactive      # 不提问，用环境变量或默认值（批量交付）
#   ./install.sh --help
#
# 非交互可用环境变量：ADMIN_USERNAME / ADMIN_PASSWORD / DEEPSEEK_API_KEY /
# DEEPSEEK_BASE_URL / MODEL_FAST / MODEL_REASONING / MODEL_VISION / MODEL_JUDGE /
# SCENARIO / WEATHER_ENABLED / LICENSE_ENFORCE / LICENSE_SIGN_SECRET / LICENSE_FILE
# ============================================================================
set -Eeuo pipefail

BUNDLE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$BUNDLE_DIR"

COMPOSE_FILE="$BUNDLE_DIR/docker-compose.yml"
ENV_FILE="$BUNDLE_DIR/.env"
ENV_TEMPLATE="$BUNDLE_DIR/.env.example"
IMAGE_FILE="$BUNDLE_DIR/image.tar.gz"
SUMS_FILE="$BUNDLE_DIR/SHA256SUMS"
BUILD_INFO="$BUNDLE_DIR/BUILD-INFO.txt"
REPORT="$BUNDLE_DIR/INSTALL-REPORT.txt"
IMAGE="ai-server-offline:latest"

# compose 项目名固定：客户很可能把包放在「AI 安装包(1)」这类带空格/中文的目录，
# compose 默认拿目录名当项目名，卷名会变成不可预测的一串，后续运维命令抄都抄不对。
export COMPOSE_PROJECT_NAME="${COMPOSE_PROJECT_NAME:-ai-server-offline}"

NON_INTERACTIVE=0
FORCE=0
CHECK_ONLY=0
HEALTH_TIMEOUT="${HEALTH_TIMEOUT:-180}"
RESULT_FILE="$BUNDLE_DIR/.install-health.json.tmp"
GEN_PASSWORD=""
STEP_NAME="初始化"

step() { STEP_NAME="$1"; printf '\n\033[1;34m==> %s\033[0m\n' "$1"; }
info() { printf '    %s\n' "$*"; }
ok()   { printf '    ✅ %s\n' "$*"; }
warn() { printf '    ⚠️  %s\n' "$*" >&2; }
fail() { printf '    ❌ %s\n' "$*" >&2; }

# 非交互模式下 read 会因 stdin 关闭直接失败退出；提前识别 tty 比到处判断可靠。
[ -t 0 ] || NON_INTERACTIVE=1

ask() {
  # ask "提示" "默认值"；非交互模式直接回显默认值
  local prompt="$1" default="${2:-}"
  if [ "$NON_INTERACTIVE" = "1" ]; then
    # 提示走 stderr：调用处普遍用 $(ask ...) 捕获返回值，提示若混进 stdout
    # 会把「提示文字 + 默认值」一起当成变量值，属于最难查的那类静默错误。
    printf '    %s %s\n' "$prompt" "$default" >&2
    printf '%s' "$default"
    return
  fi
  local answer=""
  read -r -p "    $prompt" answer || true
  printf '%s' "${answer:-$default}"
}

random_hex() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 32
  else
    od -An -N32 -tx1 /dev/urandom | tr -d ' \n'
  fi
}

random_password() {
  local p=""
  if command -v openssl >/dev/null 2>&1; then
    p="$(openssl rand -base64 32 | tr -d '/+=' | cut -c1-32)"
  else
    p="$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n' | cut -c1-32)"
  fi
  # 极端小概率全是数字时补一个字母，避免被 security.js 的弱口令规则拦下
  case "$p" in
    *[!0-9]*) printf '%s' "$p" ;;
    *) printf 'A%s' "$p" ;;
  esac
}

# 失败报告：显式失败也要落盘，否则 --check 失败后 INSTALL-REPORT.txt 还停留在
# 上次的 SUCCESS，客户照着旧报告以为一切正常——比没有报告更危险。
write_failure_report() {
  {
    echo "AI-Server 离线包安装报告"
    echo "========================"
    echo "状态：FAILED"
    echo "时间：$(date '+%Y-%m-%d %H:%M:%S %z')"
    echo "包目录：$BUNDLE_DIR"
    echo "失败原因：$1"
    echo ""
    echo "最近 50 行容器日志："
    docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" logs --tail=50 app 2>&1 || true
  } > "$REPORT"
}

# 错误兜底：任何未显式处理的失败都要留下报告与排障命令，不能只扔一句英文退出。
on_error() {
  local line="$1"
  trap - ERR
  fail "第 ${line} 行执行失败（步骤：${STEP_NAME}），安装已中止。"
  write_failure_report "步骤 ${STEP_NAME} 执行失败（脚本第 ${line} 行）"
  echo "" >&2
  echo "   排障命令（在包目录执行）：" >&2
  echo "     docker compose -f docker-compose.yml --env-file .env logs --tail=100 app" >&2
  echo "     bash install.sh --check      # 重新验收" >&2
  echo "     bash install.sh --force      # 重新生成配置并重装" >&2
  echo "   完整失败报告：$REPORT" >&2
  exit 1
}
trap 'on_error $LINENO' ERR

usage() {
  cat <<'EOF'
用法：bash install.sh [选项]

  （无参数）          交互安装 + 安装后自动验收
  --check             只做验收，不修改任何配置/容器
  --force             重新生成 .env（旧文件自动备份）并重新导入镜像
  --non-interactive   不提问，缺失值用环境变量或默认值
  --help              显示本帮助

非交互模式支持的环境变量见脚本头部注释；常用：
  DEEPSEEK_BASE_URL=http://10.0.0.9:8000/v1   # 内网网关
  DEEPSEEK_API_KEY=sk-gateway-local
  MODEL_FAST=qwen2.5-14b-instruct MODEL_REASONING=deepseek-r1-distill-qwen-14b
  MODEL_VISION=qwen2.5-vl-7b-instruct MODEL_JUDGE=qwen2.5-14b-instruct
  ADMIN_USERNAME=admin ADMIN_PASSWORD=<自定义强密码>
EOF
}

for arg in "$@"; do
  case "$arg" in
    --check) CHECK_ONLY=1 ;;
    --force) FORCE=1 ;;
    --non-interactive) NON_INTERACTIVE=1 ;;
    -h|--help) usage; exit 0 ;;
    *) fail "未知参数：${arg}（--help 查看用法）"; exit 1 ;;
  esac
done

# ---------------------------------------------------------------- 工具函数
resolve_compose() {
  if docker compose version >/dev/null 2>&1; then COMPOSE_CMD=(docker compose)
  elif command -v docker-compose >/dev/null 2>&1; then COMPOSE_CMD=(docker-compose)
  else
    fail "未找到 docker compose（v2 插件或独立 docker-compose 都没有）。"
    info "请安装 Docker Compose v2 后重试。"
    exit 1
  fi
}

compose() {
  if [ -f "$ENV_FILE" ]; then
    "${COMPOSE_CMD[@]}" -f "$COMPOSE_FILE" --env-file "$ENV_FILE" "$@"
  else
    "${COMPOSE_CMD[@]}" -f "$COMPOSE_FILE" "$@"
  fi
}

# 从 compose 文件里读宿主端口：客户若把 3000 改成 8080，验收也跟着改，不写死。
host_port() {
  local p
  p="$(sed -n 's/^[[:space:]]*- "\([0-9][0-9]*\):3000".*/\1/p' "$COMPOSE_FILE" | head -1)"
  printf '%s' "${p:-3000}"
}

# 从 .env 读单个键（取最后一个生效值，避免注释与重复定义干扰）
env_value() {
  [ -f "$ENV_FILE" ] || return 0
  grep -E "^$1=" "$ENV_FILE" 2>/dev/null | tail -1 | cut -d= -f2- || true
}

# 用模板逐行替换写 .env：保留原模板的中文说明，新增变量也不至于被脚本弄丢。
# 注释行 `# KEY=...` 一起处理，避免同一 KEY 出现两次导致 dotenv 取值不确定。
set_env_value() {
  local key="$1" value="$2" file="$3"
  awk -v key="$key" -v value="$value" '
    $0 ~ "^" key "="        { print key "=" value; found=1; next }
    $0 ~ "^# " key "="      { print key "=" value; found=1; next }
    { print }
    END { if (!found) print key "=" value }
  ' "$file" > "${file}.tmp"
  mv "${file}.tmp" "$file"
}

# 给报告用的健康摘要：从 JSON 里摘几个字段，不做完整解析器（避免依赖 jq）。
json_field() {
  printf '%s' "$HEALTH_JSON" | tr -d '\n' \
    | sed -n "s/.*\"$1\"[[:space:]]*:[[:space:]]*\"\([^\"]*\)\".*/\1/p" | head -1
}

# ---------------------------------------------------------------- 0) 环境自检
check_prerequisites() {
  step "[0/6] 环境自检"
  if ! command -v docker >/dev/null 2>&1; then
    fail "未检测到 docker 命令。"
    info "本安装包不包含 Docker 本身，请先让客户 IT 安装 Docker Desktop（macOS/Windows）或 Docker Engine（Linux）。"
    info "安装后执行 'docker info' 确认 daemon 已启动，再重新运行本安装脚本。"
    exit 1
  fi
  if ! docker info >/dev/null 2>&1; then
    # macOS 上 Docker Desktop 常常只是没启动，自动拉起一次比让人手敲更省事
    if [ "$(uname -s)" = "Darwin" ] && [ -d /Applications/Docker.app ]; then
      info "docker daemon 未运行，尝试启动 Docker Desktop …"
      open -a Docker || true
      for _ in $(seq 1 60); do
        docker info >/dev/null 2>&1 && break
        sleep 2
      done
    fi
    if ! docker info >/dev/null 2>&1; then
      fail "docker daemon 仍未就绪（docker info 失败）。"
      info "macOS：手动打开 Docker Desktop 等状态栏鲸鱼图标变绿；Linux：sudo systemctl start docker。"
      exit 1
    fi
  fi
  ok "docker 可用：$(docker version --format '{{.Client.Version}}' 2>/dev/null || echo '?')"

  # 架构不匹配是离线交付最贵的错误：容器能起但一执行就 exec format error。
  local want="" got=""
  if [ -f "$BUILD_INFO" ]; then
    want="$(sed -n 's/^镜像架构[[:space:]]*:[[:space:]]*//p' "$BUILD_INFO" | head -1 | tr -d '\r')"
  fi
  got="$(docker info --format '{{.Architecture}}' 2>/dev/null || uname -m)"
  case "$got" in
    x86_64|amd64) got_n="x86_64" ;;
    aarch64|arm64) got_n="aarch64" ;;
    *) got_n="$got" ;;
  esac
  case "$want" in
    *amd64*) want_n="x86_64" ;;
    *arm64*) want_n="aarch64" ;;
    "") want_n="" ;;
    *) want_n="$want" ;;
  esac
  if [ -n "$want_n" ] && [ "$want_n" != "$got_n" ]; then
    fail "CPU 架构不匹配：本包为 ${want}（${want_n}），客户机是 ${got_n}。"
    info "镜像架构在构建时固化，改配置/compose 都无法绕过。"
    info "请向交付方索取 TARGET_PLATFORM=$( [ "$got_n" = aarch64 ] && echo linux/arm64 || echo linux/amd64 ) 重新打的包。"
    exit 1
  fi
  ok "架构匹配：包=${want:-未标注} / 客户机=${got}"

  resolve_compose
  ok "compose 可用：${COMPOSE_CMD[*]}"
  info "compose 项目名固定为 ${COMPOSE_PROJECT_NAME}（数据卷名不会因包放的位置而变化）"
}

# ---------------------------------------------------------------- 1) 完整性校验
verify_bundle() {
  step "[1/6] 离线包完整性校验"
  for f in "$COMPOSE_FILE" "$ENV_TEMPLATE" "$IMAGE_FILE" "$SUMS_FILE"; do
    if [ ! -f "$f" ]; then
      fail "包内缺少文件：$(basename "$f")。请重新完整拷贝离线包。"
      exit 1
    fi
  done
  # docker-compose.yml 是客户现场唯一允许改的文件（3000 端口被占用时要改左侧映射）。
  # 若把它也严格校验，客户改完端口后安装第一步就失败，且看不出原因。
  # 只从校验清单里排除这一项；镜像、安装脚本、手册、协议仍然逐字节校验。
  local sums_check="$BUNDLE_DIR/.sums-check.tmp"
  grep -v '  docker-compose\.yml$' "$SUMS_FILE" > "$sums_check"
  if command -v shasum >/dev/null 2>&1; then
    CHECK_OUT="$(cd "$BUNDLE_DIR" && shasum -a 256 -c "$(basename "$sums_check")" 2>&1)" || CHECK_BAD=1
  elif command -v sha256sum >/dev/null 2>&1; then
    CHECK_OUT="$(cd "$BUNDLE_DIR" && sha256sum -c "$(basename "$sums_check")" 2>&1)" || CHECK_BAD=1
  else
    rm -f "$sums_check"
    fail "找不到 shasum / sha256sum，无法校验包完整性。"
    exit 1
  fi
  rm -f "$sums_check"
  CHECK_BAD="${CHECK_BAD:-0}"
  if [ "$CHECK_BAD" != "0" ]; then
    printf '%s\n' "$CHECK_OUT" | grep -E 'FAILED|no properly formatted' >&2 || true
    fail "校验失败：包内文件与 SHA256SUMS 不一致，可能是拷贝不完整或被改动。"
    info "请不要继续使用这个包，向交付方重新索取并核对 SHA256SUMS。"
    exit 1
  fi
  local n
  n="$(printf '%s\n' "$CHECK_OUT" | grep -c ': OK$' || true)"
  [ "$n" -gt 0 ] || n="$(printf '%s\n' "$CHECK_OUT" | grep -c ': OK' || true)"
  ok "全部 ${n} 个文件校验通过（含镜像、脚本、手册与协议）"
}

# ---------------------------------------------------------------- 2) 导入镜像
import_image() {
  step "[2/6] 导入离线镜像"
  if docker image inspect "$IMAGE" >/dev/null 2>&1 && [ "$FORCE" != "1" ]; then
    ok "镜像已存在，跳过导入（重复安装不会覆盖现有数据卷）"
  else
    info "从 $(basename "$IMAGE_FILE") 导入镜像（约 700MB，请稍候）…"
    docker load -i "$IMAGE_FILE"
    ok "镜像导入完成"
  fi
  local arch
  arch="$(docker image inspect "$IMAGE" --format '{{.Architecture}}' 2>/dev/null || true)"
  if [ -z "$arch" ]; then
    fail "镜像 ${IMAGE} 不存在，docker load 未生效。"
    exit 1
  fi
  case "$arch" in
    amd64|x86_64) arch_n="x86_64" ;;
    arm64|aarch64) arch_n="aarch64" ;;
    *) arch_n="$arch" ;;
  esac
  local got
  got="$(docker info --format '{{.Architecture}}' 2>/dev/null || uname -m)"
  case "$got" in
    x86_64|amd64) got_n="x86_64" ;;
    aarch64|arm64) got_n="aarch64" ;;
    *) got_n="$got" ;;
  esac
  if [ "$arch_n" != "$got_n" ]; then
    fail "镜像架构 ${arch} 与客户机 ${got_n} 不一致，启动后会报 exec format error。"
    exit 1
  fi
  ok "镜像架构复核通过：${arch}"
}

# ---------------------------------------------------------------- 3) 生成配置
configure_env() {
  step "[3/6] 现场生成配置"
  if [ -f "$ENV_FILE" ] && [ "$FORCE" != "1" ]; then
    ok "保留现有 .env（不会覆盖现场密钥；需要重配请加 --force）"
    if [ ! -f "$REPORT" ]; then
      warn "这份 .env 不是本机安装生成的（找不到 INSTALL-REPORT.txt）。"
      warn "若它是随包拷来的上游残留，密钥就不属于本客户；请核对，必要时用 --force 重新生成。"
    fi
    return
  fi
  if [ -f "$ENV_FILE" ] && [ "$FORCE" = "1" ]; then
    local stamp
    stamp="$(date +%Y%m%d%H%M%S)"
    cp -p "$ENV_FILE" "${ENV_FILE}.bak-${stamp}"
    chmod 600 "${ENV_FILE}.bak-${stamp}"
    warn "旧配置已备份为 .env.bak-${stamp}（含明文密码，确认新配置可用后请删除）"
  fi

  if [ "$NON_INTERACTIVE" != "1" ]; then
    echo ""
    echo "    接下来问 4 个问题，直接回车用默认值。"
    echo "    模型接官方 API 还是客户内网网关？内网不出网必须选 2，并且四个模型名都要填齐。"
    echo ""
  fi

  local mode="${MODEL_MODE:-}"
  if [ -z "$mode" ]; then
    if [ -n "${DEEPSEEK_BASE_URL:-}" ]; then mode="2"; else
      mode="$(ask '模型接入 [1]官方 DeepSeek / [2]内网网关（默认 1）：' '1')"
    fi
  fi

  local base_url="${DEEPSEEK_BASE_URL:-}" api_key="${DEEPSEEK_API_KEY:-}"
  local mf="${MODEL_FAST:-}" mr="${MODEL_REASONING:-}" mv="${MODEL_VISION:-}" mj="${MODEL_JUDGE:-}"
  if [ "$mode" = "2" ]; then
    if [ -z "$base_url" ]; then
      base_url="$(ask '内网网关地址（例 http://10.0.0.9:8000/v1）：' '')"
    fi
    if [ -z "$base_url" ]; then
      fail "选择内网网关却没填地址，无法继续。"
      info "网关地址形如 http://10.0.0.9:8000/v1（OpenAI 兼容接口，末尾带 /v1）。"
      exit 1
    fi
    [ -n "$api_key" ] || api_key="$(ask '网关 API Key（无鉴权的网关回车用默认值）：' 'sk-gateway-local')"
    [ -n "$mf" ] || mf="$(ask '对话模型名 MODEL_FAST：' 'qwen2.5-14b-instruct')"
    [ -n "$mr" ] || mr="$(ask '推理模型名 MODEL_REASONING：' 'deepseek-r1-distill-qwen-14b')"
    [ -n "$mv" ] || mv="$(ask '视觉模型名 MODEL_VISION：' 'qwen2.5-vl-7b-instruct')"
    [ -n "$mj" ] || mj="$(ask 'judge 模型名 MODEL_JUDGE（记忆判断用，最容易漏）：' "$mf")"
    [ -n "$mj" ] || mj="$mf"
  else
    [ -n "$api_key" ] || api_key="$(ask 'DeepSeek API Key（必填）：' '')"
  fi

  # 生产模式 bootstrap.js 对空 Key 是 process.exit(1)，不是「能启动但聊天不可用」。
  # 必须在写 .env 之前拦住，否则会装出一个反复重启的容器，客户只看到 unhealthy。
  if [ -z "$api_key" ] && [ "$NON_INTERACTIVE" != "1" ]; then
    api_key="$(ask 'API Key 不能为空，请重新输入（网关无鉴权可填 sk-gateway-local）：' '')"
  fi
  if [ -z "$api_key" ]; then
    fail "DEEPSEEK_API_KEY 不能为空：生产模式启动自检会直接拒绝服务。"
    info "官方 API 请填真实 Key；内网网关请填网关 Key（无鉴权的网关可用 sk-gateway-local 占位）。"
    exit 1
  fi

  local username="${ADMIN_USERNAME:-}"
  [ -n "$username" ] || username="$(ask '管理员用户名：' 'admin')"
  local password="${ADMIN_PASSWORD:-}"
  if [ -z "$password" ]; then
    password="$(random_password)"
    GEN_PASSWORD="$password"
    info "已自动生成管理员密码（安装结束时会再显示一次，请立即保存）"
  fi
  if [ "${#password}" -lt 12 ]; then
    fail "管理员密码少于 12 位，生产模式 security.js 会拒绝启动。"
    exit 1
  fi
  local scenario="${SCENARIO:-}"
  [ -n "$scenario" ] || scenario="$(ask '业务场景 recruitment/contract/order：' 'recruitment')"
  local weather="${WEATHER_ENABLED:-}"
  if [ -z "$weather" ] && [ "$mode" = "2" ]; then
    weather="$(ask '内网无外网时关闭天气工具 [0/1]：' '0')"
  fi

  cp "$ENV_TEMPLATE" "$ENV_FILE"
  chmod 600 "$ENV_FILE"
  set_env_value DEEPSEEK_API_KEY "$api_key" "$ENV_FILE"
  set_env_value ADMIN_USERNAME "$username" "$ENV_FILE"
  set_env_value ADMIN_PASSWORD "$password" "$ENV_FILE"
  set_env_value IMAGE_SIGN_SECRET "$(random_hex)" "$ENV_FILE"
  if [ -n "$base_url" ]; then set_env_value DEEPSEEK_BASE_URL "$base_url" "$ENV_FILE"; fi
  if [ -n "$mf" ]; then set_env_value MODEL_FAST "$mf" "$ENV_FILE"; fi
  if [ -n "$mr" ]; then set_env_value MODEL_REASONING "$mr" "$ENV_FILE"; fi
  if [ -n "$mv" ]; then set_env_value MODEL_VISION "$mv" "$ENV_FILE"; fi
  if [ -n "$mj" ]; then set_env_value MODEL_JUDGE "$mj" "$ENV_FILE"; fi
  if [ -n "$scenario" ]; then set_env_value SCENARIO "$scenario" "$ENV_FILE"; fi
  if [ -n "$weather" ]; then set_env_value WEATHER_ENABLED "$weather" "$ENV_FILE"; fi
  # 许可强制绝不默认开启：没放许可文件就开会让所有人登不进来（合同口径显式指定才写）。
  if [ -n "${LICENSE_ENFORCE:-}" ]; then
    if [ "$LICENSE_ENFORCE" = "1" ] && [ -z "${LICENSE_SIGN_SECRET:-}" ]; then
      fail "LICENSE_ENFORCE=1 必须同时提供 LICENSE_SIGN_SECRET（签发许可文件用的同一把密钥）。"
      exit 1
    fi
    set_env_value LICENSE_ENFORCE "$LICENSE_ENFORCE" "$ENV_FILE"
    [ -z "${LICENSE_SIGN_SECRET:-}" ] || set_env_value LICENSE_SIGN_SECRET "$LICENSE_SIGN_SECRET" "$ENV_FILE"
    [ -z "${LICENSE_FILE:-}" ] || set_env_value LICENSE_FILE "$LICENSE_FILE" "$ENV_FILE"
  fi
  [ -z "${MCP_SERVERS:-}" ] || set_env_value MCP_SERVERS "$MCP_SERVERS" "$ENV_FILE"

  ok ".env 已生成（权限 0600，密钥仅存客户机本地）"
}

# ---------------------------------------------------------------- 4) 启动服务
start_services() {
  step "[4/6] 启动服务"
  # 端口占用预检：客户服务器上 3000 常被其它系统占用，compose 的英文报错
  # "port is already allocated" 对客户 IT 不够直白；但若是本系统自己已在跑，
  # 那就是幂等重跑，应该放行。
  local port
  port="$(host_port)"
  local probe=""
  probe="$(curl -sS -m 2 --noproxy '*' "http://127.0.0.1:${port}/api/health" 2>/dev/null || true)"
  if [ -n "$probe" ]; then
    if printf '%s' "$probe" | grep -Eq '"ok"[[:space:]]*:[[:space:]]*true'; then
      info "端口 ${port} 上已有本服务在运行，本次按幂等流程更新容器，数据卷不变。"
    else
      fail "端口 ${port} 已被其它服务占用。"
      info "请修改 docker-compose.yml 端口映射的左侧（如 8080:3000，右侧 3000 不要动）后重试。"
      exit 1
    fi
  fi
  # --no-build 是硬要求：离线包里没有源码，一旦触发 build 必然失败。
  compose up -d --no-build
  ok "容器已启动（compose 项目：${COMPOSE_PROJECT_NAME}）"
}

# ---------------------------------------------------------------- 5) 自动验收
verify_install() {
  step "[5/6] 安装后自动验收"
  local port
  port="$(host_port)"
  local cid="" state="" code="" i=0
  HEALTH_JSON="{}"
  while [ "$i" -lt "$HEALTH_TIMEOUT" ]; do
    cid="$(compose ps -q app 2>/dev/null | head -1)"
    if [ -n "$cid" ]; then
      # 先看容器进程状态：启动自检失败时容器会 exited/restarting，
      # 若只盯 healthcheck 就要白白等满 180 秒才报错。
      local cstate
      cstate="$(docker inspect -f '{{.State.Status}}' "$cid" 2>/dev/null || echo '')"
      case "$cstate" in
        exited|dead|restarting)
          fail "容器状态为 ${cstate}，进程已退出（常见原因：.env 校验不通过、端口冲突）。"
          write_failure_report "容器状态 ${cstate}，进程启动失败"
          exit 1
          ;;
      esac
      state="$(docker inspect -f '{{.State.Health.Status}}' "$cid" 2>/dev/null || echo starting)"
    else
      state="starting"
    fi
    # curl 连接失败时 -w 已输出 000，不能再补 echo 000（会拼成 000000 污染报告）
    code="$(curl -sS -m 3 --noproxy '*' -o "$RESULT_FILE" -w '%{http_code}' "http://127.0.0.1:${port}/api/health" 2>/dev/null || true)"
    if [ "$state" = "healthy" ] && [ "$code" = "200" ]; then break; fi
    if [ "$state" = "unhealthy" ]; then
      fail "容器健康检查已判为 unhealthy，服务未就绪。"
      write_failure_report "容器状态 unhealthy（${HEALTH_TIMEOUT}s 内未就绪）"
      exit 1
    fi
    i=$((i + 5))
    if [ $((i % 30)) -eq 0 ]; then
      info "已等待 ${i}s（容器=${state}，health HTTP=${code}；首次加载本地模型属正常）"
    fi
    sleep 5
  done

  VERIFY_CONTAINER="$state"
  VERIFY_HTTP="$code"
  if [ -f "$RESULT_FILE" ]; then HEALTH_JSON="$(cat "$RESULT_FILE")"; fi

  if ! printf '%s' "$HEALTH_JSON" | grep -Eq '"ok"[[:space:]]*:[[:space:]]*true'; then
    fail "/api/health 未返回 ok:true（HTTP=${code}，容器=${state}）"
    write_failure_report "/api/health 未返回 ok:true（HTTP=${code}，容器=${state}）"
    info "查看日志：docker compose -f docker-compose.yml --env-file .env logs --tail=100 app"
    exit 1
  fi
  if ! printf '%s' "$HEALTH_JSON" | grep -Eq '"ready"[[:space:]]*:[[:space:]]*true'; then
    fail "/api/health 返回 ready:false，服务仍在收尾或启动中。"
    write_failure_report "/api/health 返回 ready:false"
    exit 1
  fi
  ok "容器 healthy + /api/health ok:true ready:true"

  local front
  front="$(curl -sS -m 5 --noproxy '*' -o /dev/null -w '%{http_code}' "http://127.0.0.1:${port}/" 2>/dev/null || true)"
  VERIFY_FRONTEND="$front"
  if [ "$front" != "200" ]; then
    fail "前端首页返回 HTTP ${front}（期望 200）。"
    write_failure_report "前端首页 HTTP ${front}（期望 200）"
    exit 1
  fi
  ok "前端首页 HTTP 200：http://<服务器IP>:${port}"

  # 以下三项是「能启动但功能不对」的软告警，不阻断安装，但必须让客户看见。
  local mode
  mode="$(json_field retrievalMode)"
  VERIFY_RETRIEVAL="${mode:-未知}"
  if [ -n "$mode" ] && [ "$mode" != "vector" ]; then
    warn "retrievalMode=${mode}（本地模型未命中，RAG 已降级为关键词检索）。请核对包内模型缓存。"
  else
    ok "RAG 检索模式：${mode:-vector}"
  fi

  local endpoint base key gcode
  endpoint="$(printf '%s' "$HEALTH_JSON" | tr -d '\n' | sed -n 's/.*"modelEndpoint":{[^}]*"endpoint"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -1)"
  base="$(env_value DEEPSEEK_BASE_URL)"
  key="$(env_value DEEPSEEK_API_KEY)"
  VERIFY_ENDPOINT="${endpoint:-official}"
  VERIFY_GATEWAY="未配置"
  if [ -n "$base" ]; then
    gcode="$(curl -sS -m 5 --noproxy '*' -o /dev/null -w '%{http_code}' \
      -H "Authorization: Bearer ${key}" "${base%/}/models" 2>/dev/null || true)"
    VERIFY_GATEWAY="HTTP ${gcode}"
    if [ "$gcode" = "000" ] || [ "$gcode" = "404" ]; then
      warn "内网网关 ${base} 探测失败（${gcode}）：安装已完成，但 AI 对话要等网关通了才可用。"
    else
      ok "内网网关可达（${base}，探测 HTTP ${gcode}）"
    fi
    if [ -n "$endpoint" ] && [ "$endpoint" != "custom" ]; then
      warn "health 显示模型接入点=${endpoint}，与 .env 里的内网网关配置不一致，请检查模型名/环境变量是否生效。"
    fi
  fi
  rm -f "$RESULT_FILE"
}

# ---------------------------------------------------------------- 6) 报告与总结
write_report() {
  local port
  port="$(host_port)"
  local scenario
  scenario="$(printf '%s' "$HEALTH_JSON" | tr -d '\n' \
    | sed -n 's/.*"scenario"[[:space:]]*:[[:space:]]*{[[:space:]]*"id"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -1)"
  cat > "${REPORT}" <<EOF
AI-Server 离线包安装报告
========================
状态：SUCCESS
时间：$(date '+%Y-%m-%d %H:%M:%S %z')
包目录：${BUNDLE_DIR}
镜像：${IMAGE}（架构 $(docker image inspect "${IMAGE}" --format '{{.Architecture}}' 2>/dev/null || echo '?')）
compose 项目名：${COMPOSE_PROJECT_NAME}

验收结果
--------
[PASS] 包完整性：SHA256SUMS 全部通过（docker-compose.yml 为现场可改端口项，已跳过校验）
[PASS] 容器状态：${VERIFY_CONTAINER}
[PASS] /api/health：HTTP ${VERIFY_HTTP}，ok:true ready:true
[PASS] 前端首页：HTTP ${VERIFY_FRONTEND}
[INFO] 检索模式：${VERIFY_RETRIEVAL}
[INFO] 模型接入点：${VERIFY_ENDPOINT}
[INFO] 内网网关探测：${VERIFY_GATEWAY}
[INFO] 生效场景：${scenario}

访问与登录
----------
地址：http://<服务器IP>:${port}
账号：$(env_value ADMIN_USERNAME)
密码：由安装时生成/指定，仅在终端显示一次；本报告不记录明文密码。
说明：容器每次启动会把该账号密码重置成 .env 里的 ADMIN_PASSWORD。
      在管理后台改密码后，请同步修改 .env 并重启容器。

后续运维命令（在包目录执行）
----------------------------
export COMPOSE_PROJECT_NAME=${COMPOSE_PROJECT_NAME}
bash install.sh --check                       # 随时复核安装状态
docker compose -f docker-compose.yml --env-file .env ps
docker compose -f docker-compose.yml --env-file .env logs --tail=100 app
docker compose -f docker-compose.yml --env-file .env restart app
docker compose -f docker-compose.yml --env-file .env exec app node backup.js

边界与提醒
----------
* 本安装包不安装 Docker；Docker 是其前置条件。
* 包内不含 .env / 真实密钥；.env 由本机现场生成（权限 0600）。
* 许可强制默认关闭；是否开启按合同口径，开启前需先放好 license.json。
* 数据在数据卷 ${COMPOSE_PROJECT_NAME}_app-data 中，重装/升级镜像不会丢；
  删除该卷会永久丢失业务数据。
EOF
  ok "安装报告已写入 $(basename "$REPORT")"
}

print_summary() {
  local port
  port="$(host_port)"
  echo ""
  echo "======================================================================"
  echo "✅ 一键安装完成，全部验收项通过"
  echo "======================================================================"
  echo ""
  echo "   访问地址　：http://<服务器IP>:${port}"
  echo "   管理员账号：$(env_value ADMIN_USERNAME)"
  if [ -n "$GEN_PASSWORD" ]; then
    echo "   管理员密码：${GEN_PASSWORD}"
    echo "   ⚠️  请立即抄下来：这是唯一一次显示，报告里不会记录。"
  else
    echo "   管理员密码：使用你在安装时提供的值（见 .env），终端不再重复显示。"
  fi
  echo ""
  echo "   验收结果　：容器 ${VERIFY_CONTAINER} / health ${VERIFY_HTTP} / 前端 ${VERIFY_FRONTEND}"
  echo "   复核命令　：bash install.sh --check"
  echo "   安装报告　：${REPORT}"
  echo ""
  echo "   下一步：用上面的账号登录；若配了内网网关，先确认 AI 对话能正常回复。"
  echo "======================================================================"
}

main() {
  echo "=== AI-Server 离线包一键安装 ==="
  info "包目录：$BUNDLE_DIR"
  if [ "$CHECK_ONLY" = "1" ]; then
    # 复核模式也要先解析 compose 命令：COMPOSE_CMD 是在 check_prerequisites 里
    # 赋值的，直接跳过去会在 verify_install 里遇到未绑定变量（set -u 直接崩）。
    if ! command -v docker >/dev/null 2>&1; then
      fail "未检测到 docker 命令，无法复核安装状态。"
      exit 1
    fi
    resolve_compose
    if [ ! -f "$ENV_FILE" ]; then
      fail "尚未安装（找不到 .env），请先运行 ./install.sh 完成安装。"
      exit 1
    fi
    if [ -z "$(compose ps -q app 2>/dev/null | head -1)" ]; then
      fail "未找到运行中的容器，请先运行 ./install.sh 完成安装。"
      exit 1
    fi
    verify_bundle
    verify_install
    print_summary
    return
  fi

  check_prerequisites
  verify_bundle
  import_image
  configure_env
  start_services
  verify_install
  write_report
  print_summary
}

main "$@"
