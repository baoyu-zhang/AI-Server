#!/usr/bin/env bash
# ============================================================================
# 配置网关.command —— 双击配置「模型走内网网关」并现场验证对话（演练/本机用）
# ============================================================================
# 用途：装好之后，把模型从官方 API 切到内网网关，或改网关地址/模型名。
# 做四件事：
#   1) 本机环境准备（docker 指向 Lima VM + 3000 端口转发）—— 和本机安装入口一致
#   2) 交互式填写网关地址、Key、四个模型名（可用环境变量预填，便于自动化）
#   3) 只改 .env 的网关字段（不动账号/密码/密钥/数据），重启容器让新配置生效
#   4) 验收：health 接入点=custom + 发一条真实 AG-UI 对话，确认网关真的通
#
# 本机特有的关键点：容器跑在 Lima VM 里，网关若跑在 Mac 上，
#   网关地址要填 http://192.168.5.2:<端口>/v1（VM 的 default 路由=Mac），
#   不能填 127.0.0.1（那是容器自己）。真实客户机上填客户内网网关的实际 IP。
# ============================================================================
set -uo pipefail
cd "$(dirname "$0")"

LIMA_HOME_DIR="${LIMA_HOME_DIR:-/tmp/lima-home}"
VM_NAME="${VM_NAME:-docker-client2}"
export LIMA_HOME="$LIMA_HOME_DIR"
LIMACTL="$(command -v limactl || true)"
DOCKER_BIN="$(command -v docker || echo "$HOME/.local/bin/docker")"
SOCK="$LIMA_HOME_DIR/$VM_NAME/sock/docker.sock"
CFG="$LIMA_HOME_DIR/$VM_NAME/ssh.config"
ENV_FILE="$PWD/.env"
COMPOSE_FILE="$PWD/docker-compose.yml"
export COMPOSE_PROJECT_NAME="${COMPOSE_PROJECT_NAME:-ai-server-offline}"

step() { printf '\n\033[1;34m==> %s\033[0m\n' "$1"; }
info() { printf '    %s\n' "$*"; }
ok()   { printf '    ✅ %s\n' "$*"; }
warn() { printf '    ⚠️  %s\n' "$*" >&2; }
fail() { printf '    ❌ %s\n' "$*" >&2; }
die()  { fail "$*"; exit 1; }

# compose 命令兼容：本机 CLI 可能是没有 compose 插件的老版本，
# 要退回独立 docker-compose（安装脚本也是这么选的）。
if docker compose version >/dev/null 2>&1; then
  COMPOSE=(docker compose)
elif command -v docker-compose >/dev/null 2>&1; then
  COMPOSE=(docker-compose)
else
  die "未找到 docker compose（v2 插件或独立 docker-compose 都没有）。"
fi
compose() { "${COMPOSE[@]}" -f "$COMPOSE_FILE" --env-file "$ENV_FILE" "$@"; }

# 交互探测：没 tty 时用环境变量/默认值，不卡住
NON_INTERACTIVE=0
[ -t 0 ] || NON_INTERACTIVE=1
ask() {
  local prompt="$1" default="${2:-}" ans
  if [ "$NON_INTERACTIVE" = "1" ]; then printf '%s\n' "$default"; return; fi
  printf '    %s' "$prompt" >&2
  IFS= read -r ans || true
  printf '%s\n' "${ans:-$default}"
}

# ---------- 0) 前置检查 ----------
step "[1/5] 本机环境准备"
[ -f "$ENV_FILE" ] || die "找不到 .env，请先双击「本机一键安装.command」完成安装。"
[ -f "$COMPOSE_FILE" ] || die "找不到 docker-compose.yml，请在离线包目录运行本脚本。"
[ -n "$LIMACTL" ] || die "未找到 limactl，无法连接客户机 VM。"
STATUS="$($LIMACTL list "$VM_NAME" --format '{{.Status}}' 2>/dev/null || true)"
STATUS_LOWER="$(printf '%s' "$STATUS" | tr '[:upper:]' '[:lower:]')"
[ "$STATUS_LOWER" = "running" ] || die "客户机 VM 未运行（${STATUS:-不存在}）。先执行：LIMA_HOME=$LIMA_HOME_DIR limactl start $VM_NAME"

export DOCKER_HOST="unix://$SOCK"
if ! "$DOCKER_BIN" info >/dev/null 2>&1; then
  $LIMACTL shell "$VM_NAME" sudo bash -c 'mkdir -p /run/user/501; ln -sf /var/run/docker.sock /run/user/501/docker.sock' >/dev/null 2>&1 || true
  sleep 1
fi
"$DOCKER_BIN" info >/dev/null 2>&1 || die "无法连接 VM 的 Docker daemon。"
ok "Docker daemon 已就绪"

# 端口转发：Mac 3000 -> VM 3000（验收和浏览器访问都要用）
if ! lsof -nP -iTCP:3000 -sTCP:LISTEN >/dev/null 2>&1; then
  [ -S "$CFG" ] || warn "ssh.config 不存在，若验收连不上请检查端口转发。"
  ssh -F "$CFG" -N -L 3000:127.0.0.1:3000 -o ExitOnForwardFailure=yes "lima-$VM_NAME" \
    >"$LIMA_HOME_DIR/$VM_NAME/portforward-3000.log" 2>&1 &
  for i in 1 2 3 4 5 6 7 8; do
    lsof -nP -iTCP:3000 -sTCP:LISTEN >/dev/null 2>&1 && break
    sleep 1
  done
  lsof -nP -iTCP:3000 -sTCP:LISTEN >/dev/null 2>&1 || die "端口转发建立失败，详见 $LIMA_HOME_DIR/$VM_NAME/portforward-3000.log"
fi
ok "端口转发就绪（Mac 3000 → VM 3000）"

# ---------- 1) 收集网关参数 ----------
step "[2/5] 填写网关配置"
echo ""
echo "    本机演练：网关跑在这台 Mac 上，地址填 http://192.168.5.2:9999/v1"
echo "    真实客户机：填客户内网网关实际 IP，例 http://10.0.0.9:8000/v1"
echo "    ⚠️ 容器里不能填 127.0.0.1（那是容器自己，不是 Mac）"
echo ""

base_url="${DEEPSEEK_BASE_URL:-${GW_URL:-}}"
[ -n "$base_url" ] || base_url="$(ask '网关地址（默认本机 192.168.5.2）：' 'http://192.168.5.2:9999/v1')"
api_key="${DEEPSEEK_API_KEY:-${GW_KEY:-}}"
[ -n "$api_key" ] || api_key="$(ask '网关 API Key（无鉴权回车用默认）：' 'sk-gateway-local')"
mf="${MODEL_FAST:-${GW_MODEL_FAST:-}}"
[ -n "$mf" ] || mf="$(ask '对话模型名 MODEL_FAST：' 'qwen2.5-14b-instruct')"
mr="${MODEL_REASONING:-${GW_MODEL_REASONING:-}}"
[ -n "$mr" ] || mr="$(ask '推理模型名 MODEL_REASONING：' 'deepseek-r1-distill-qwen-14b')"
mv="${MODEL_VISION:-${GW_MODEL_VISION:-}}"
[ -n "$mv" ] || mv="$(ask '视觉模型名 MODEL_VISION：' 'qwen2.5-vl-7b-instruct')"
mj="${MODEL_JUDGE:-${GW_MODEL_JUDGE:-}}"
[ -n "$mj" ] || mj="$(ask 'judge 模型名 MODEL_JUDGE（记忆判断用，最易漏）：' "$mf")"
[ -n "$mj" ] || mj="$mf"

case "$base_url" in
  http://*|https://*) ;;
  *) die "网关地址必须以 http:// 或 https:// 开头（末尾带 /v1）。" ;;
esac
[ -n "$api_key" ] || die "API Key 不能为空（生产模式空 Key 会拒绝启动）。"

# ---------- 2) 只改 .env 网关字段 ----------
step "[3/5] 更新配置并重启容器"
python3 - "$ENV_FILE" "$base_url" "$api_key" "$mf" "$mr" "$mv" "$mj" <<'PY'
import sys, re
p, base, key, mf, mr, mv, mj = sys.argv[1:8]
lines = open(p, encoding='utf-8').read().splitlines()
vals = {
    'DEEPSEEK_BASE_URL': base, 'DEEPSEEK_API_KEY': key,
    'MODEL_FAST': mf, 'MODEL_REASONING': mr, 'MODEL_VISION': mv, 'MODEL_JUDGE': mj,
    'WEATHER_ENABLED': '0',  # 内网网关场景默认关天气工具（公网接口在内网必超时）
}
seen = set()
out = []
for line in lines:
    m = re.match(r'^([A-Z][A-Z0-9_]*)=(.*)$', line)
    if m and m.group(1) in vals:
        out.append(f'{m.group(1)}={vals[m.group(1)]}')
        seen.add(m.group(1))
    else:
        out.append(line)
for k, v in vals.items():
    if k not in seen:
        out.append(f'{k}={v}')
open(p, 'w', encoding='utf-8').write('\n'.join(out) + '\n')
print('    .env 网关字段已更新（账号/密码/签名密钥/数据均未改动）')
PY
[ $? -eq 0 ] || die "写 .env 失败。"
chmod 600 "$ENV_FILE"
ok "配置已更新（权限 0600）"

compose up -d --no-build 2>&1 | tail -5
ok "容器已用新配置重启"

# 等 healthy
step "[4/5] 等待服务就绪"
HEALTHY=0
for i in $(seq 1 60); do
  st="$("$DOCKER_BIN" inspect -f '{{.State.Health.Status}}' ai-server-offline-app-1 2>/dev/null || echo starting)"
  [ "$st" = "healthy" ] && { HEALTHY=1; ok "healthy（${i}s）"; break; }
  case "$st" in unhealthy|exited|restarting) warn "容器状态 $st"; compose logs --tail=20 app 2>&1 | tail -20; die "容器未能就绪，请看上面的日志。" ;; esac
  sleep 2
done
[ "$HEALTHY" = "1" ] || die "90 秒内未就绪，请检查网关配置。"

# ---------- 3) 验证接入点 + 真实对话 ----------
step "[5/5] 验证网关对话"
HEALTH_JSON="$(curl -sS -m 5 --noproxy '*' http://127.0.0.1:3000/api/health 2>/dev/null || echo '{}')"
printf '%s' "$HEALTH_JSON" | python3 -c "import sys,json; d=json.load(sys.stdin); e=d.get('modelEndpoint',{}); print('    接入点:',e.get('endpoint'),'| baseURL:',e.get('baseURL'))" 2>/dev/null || true
printf '%s' "$HEALTH_JSON" | grep -q '"endpoint"[[:space:]]*:[[:space:]]*"custom"' || warn "接入点不是 custom，配置可能没生效。"

# 从 .env 读管理员账号密码登录
ADMIN_U="$(grep -E '^ADMIN_USERNAME=' "$ENV_FILE" | head -1 | cut -d= -f2-)"
ADMIN_P="$(grep -E '^ADMIN_PASSWORD=' "$ENV_FILE" | head -1 | cut -d= -f2-)"
TOKEN="$(curl -sS -m 5 --noproxy '*' -X POST http://127.0.0.1:3000/api/auth/login \
  -H 'Content-Type: application/json' \
  -d "{\"username\":\"$ADMIN_U\",\"password\":\"$ADMIN_P\"}" 2>/dev/null \
  | python3 -c 'import sys,json; print(json.load(sys.stdin).get("token",""))' 2>/dev/null || true)"
[ -n "$TOKEN" ] || die "登录失败，无法验证对话。请核对 .env 里的 ADMIN_USERNAME/ADMIN_PASSWORD。"

REPLY="$(curl -sS -N -m 40 --noproxy '*' -X POST http://127.0.0.1:3000/agui \
  -H 'Content-Type: application/json' -H 'Accept: text/event-stream' \
  -H "Authorization: Bearer $TOKEN" \
  -d '{"threadId":"gw-check-1","runId":"run-gw-check-1","state":{},"messages":[{"id":"m1","role":"user","content":"只回复四个字：网关已通"}]}' 2>/dev/null \
  | python3 -c '
import sys, json
texts=[]
for line in sys.stdin:
    if line.startswith("data:"):
        try:
            d=json.loads(line[5:].strip())
            if d.get("type")=="TEXT_MESSAGE_CONTENT": texts.append(d.get("delta",""))
            if d.get("type")=="RUN_ERROR": print("[RUN_ERROR]", d.get("error") or d); break
        except Exception: pass
print("".join(texts))
' 2>/dev/null || true)"

echo ""
if [ -n "$REPLY" ] && ! printf '%s' "$REPLY" | grep -q '^\[RUN_ERROR\]'; then
  ok "网关对话成功，回复：${REPLY}"
  echo ""
  echo "  ✅ 配置完成。浏览器打开 http://127.0.0.1:3000 即可使用（AI 对话已走内网网关）。"
else
  warn "对话未拿到回复（${REPLY:-空}）。常见原因：网关没启动 / 模型名在网关里不存在 / 地址填错。"
  echo "  排查：curl -s http://127.0.0.1:3000/api/health | python3 -m json.tool"
fi
