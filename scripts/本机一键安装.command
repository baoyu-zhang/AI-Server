#!/usr/bin/env bash
# ============================================================================
# 本机一键安装.command —— 在这台 Mac 上双击安装（本机无 Docker Desktop 时用）
# ============================================================================
# 背景：这台 Mac 没装 Docker Desktop，Docker daemon 跑在 Lima 客户机 VM 里。
# 本入口在调用离线包自带 install.sh 之前，先把三件事做好：
#   1) 把 docker 命令指向 VM 的 daemon（DOCKER_HOST）
#   2) 重建 VM 内的 docker socket 软链（VM 重启后会丢）
#   3) 建一条 SSH 端口转发，把 Mac 的 3000 映射到 VM 的 3000
#      —— 这样 install.sh 里的 curl 127.0.0.1:3000 才能验收通过
# 这些只对「当前这台 Mac 的演练环境」生效，不改离线包本身、不改系统全局配置。
# ============================================================================
set -euo pipefail
cd "$(dirname "$0")"

LIMA_HOME_DIR="/tmp/lima-home"
VM_NAME="docker-client2"
export LIMA_HOME="$LIMA_HOME_DIR"
LIMACTL="$(command -v limactl || true)"
DOCKER_BIN="$(command -v docker || echo "$HOME/.local/bin/docker")"

die() { printf '\n❌ %s\n' "$*" >&2; exit 1; }

# ---------- 0) 前置：limactl / VM ----------
[ -n "$LIMACTL" ] || die "未找到 limactl，无法连接客户机 VM。请确认已安装 Lima。"
STATUS="$($LIMACTL list "$VM_NAME" --format '{{.Status}}' 2>/dev/null || true)"
STATUS_LOWER="$(printf '%s' "$STATUS" | tr '[:upper:]' '[:lower:]')"
[ "$STATUS_LOWER" = "running" ] || die "客户机 VM 未运行（当前状态：${STATUS:-不存在}）。请先执行：LIMA_HOME=$LIMA_HOME_DIR limactl start $VM_NAME"

CFG="$LIMA_HOME_DIR/$VM_NAME/ssh.config"
SOCK="$LIMA_HOME_DIR/$VM_NAME/sock/docker.sock"
[ -S "$SOCK" ] || die "VM 的 docker socket 不存在（$SOCK）。"

echo "==> [本机准备 1/3] 指向客户机 VM 的 Docker daemon"
export DOCKER_HOST="unix://$SOCK"
if ! "$DOCKER_BIN" info >/dev/null 2>&1; then
  # VM 重启后 /run/user/501/docker.sock 软链会丢，重建它
  $LIMACTL shell "$VM_NAME" sudo bash -c 'mkdir -p /run/user/501; ln -sf /var/run/docker.sock /run/user/501/docker.sock' >/dev/null 2>&1 || true
  sleep 1
fi
"$DOCKER_BIN" info >/dev/null 2>&1 || die "仍无法连接 VM 的 Docker daemon。请执行：LIMA_HOME=$LIMA_HOME_DIR limactl shell $VM_NAME sudo systemctl restart docker"
echo "    ✅ Docker daemon 已就绪（$($DOCKER_BIN info --format '{{.OSType}}/{{.Architecture}}' 2>/dev/null)）"

# ---------- 2) SSH 端口转发：Mac 3000 -> VM 3000 ----------
echo "==> [本机准备 2/3] 建立端口转发（Mac 3000 → VM 3000）"
FWD_PID_FILE="$LIMA_HOME_DIR/$VM_NAME/portforward-3000.pid"
need_forward=1
# 3000 已被任何进程监听就认为转发已存在（含此前脚本起过的、或手工起的 ssh -L），
# 不看 pid 文件——ssh 会同时绑 IPv4/IPv6 且进程可能换 PID，只看端口最可靠。
if lsof -nP -iTCP:3000 -sTCP:LISTEN >/dev/null 2>&1; then
  need_forward=0
  echo "    ✅ 3000 端口转发已在运行"
fi
if [ "$need_forward" = "1" ]; then
  rm -f "$FWD_PID_FILE"
  ssh -F "$CFG" -N -L 3000:127.0.0.1:3000 -o ExitOnForwardFailure=yes "lima-$VM_NAME" \
    >"$LIMA_HOME_DIR/$VM_NAME/portforward-3000.log" 2>&1 &
  echo $! > "$FWD_PID_FILE"
  # 等端口真正起来（最多 8 秒），而不是只等固定 2 秒
  for i in 1 2 3 4 5 6 7 8; do
    lsof -nP -iTCP:3000 -sTCP:LISTEN >/dev/null 2>&1 && break
    sleep 1
  done
  lsof -nP -iTCP:3000 -sTCP:LISTEN >/dev/null 2>&1 || die "端口转发启动失败，详见 $LIMA_HOME_DIR/$VM_NAME/portforward-3000.log"
  echo "    ✅ 端口转发已建立（PID $(cat "$FWD_PID_FILE")）"
fi
trap 'echo "    端口转发保持运行，方便浏览器访问 http://127.0.0.1:3000"' EXIT

# ---------- 3) 调用离线包自带的一键安装 ----------
echo "==> [本机准备 3/3] 调用离线包安装脚本"
echo ""
exec bash ./install.sh "$@"
