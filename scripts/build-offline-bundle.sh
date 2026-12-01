#!/usr/bin/env bash
set -euo pipefail
# ============================================================================
# build-offline-bundle.sh —— 产出可搬运到客户内网的「离线安装包」
# ============================================================================
# 产物目录：output/offline-bundle-<YYYYMMDD>/
#   ├── 一键安装.command    macOS 双击入口（自动 cd 到包目录后调用 install.sh）
#   ├── 验收检查.command    安装后随时双击复核（install.sh --check）
#   ├── install.sh          一键安装主脚本：环境自检→校验→导入→配置→启动→自动验收
#   ├── 使用说明.txt        给客户看的三行入口说明
#   ├── image.tar.gz        docker save | gzip 出来的完整镜像（含 web/dist + server + 模型缓存）
#   ├── docker-compose.yml  交付用编排文件（从 deploy/ 复制，路径与镜像名已对齐）
#   ├── .env.example        环境变量模板（客户机据此生成 .env，绝不随包分发真实密钥）
#   ├── BUILD-INFO.txt      镜像架构 / 构建机架构 / 构建时间，现场排 exec format error 用
#   ├── LICENSE             仓版权属声明（商业许可，不是开源许可）
#   ├── CHANGELOG.md        本版本变更与已知限制
#   ├── docs/操作手册.md     内网私有化部署手册：交付清单、部署步骤、验收清单、故障速查
#   ├── docs/legal/         协议四件套 + 法务待确认清单（模板草案，需法务审核）
#   ├── templates/          branding / license / mcp 三份配置示例（改成客户自己的值）
#   └── SHA256SUMS          除自身外所有文件的校验和，客户机校验完整性用
#
# 为什么把文档也打进包：Docker 镜像里只 COPY 了 server/ 与 web/dist，docs/ 不在镜像内。
# 客户机房通常没外网，拿不到仓库，协议、操作手册、品牌模板必须随包一起搬运，
# 否则「能签」这一步缺件。SHA256SUMS 用 find 动态枚举，新增文件不会漏校验。
#
# ===== 为什么要把镜像 save 成 tar.gz =====
# 客户现场不能出网，也就没法 docker pull。把「已经装好模型」的镜像导出成一个文件，
# 用硬盘/内网拷过去再 docker load，才算真正的离线交付。
#
# ===== 为什么先跑 prefetch 再 build =====
# Dockerfile.offline 会 COPY model-cache/ 进镜像。顺序反了（先 build）会直接报目录不存在；
# 更隐蔽的是目录存在但不完整，镜像能构建出来、离线启动才失败。所以这里显式先跑一次
# prefetch，并用 set -e 保证它失败就整体退出、绝不继续打出一个「看起来成功」的包。
#
# ===== 为什么必须检测 docker =====
# 开发机通常没有 docker，而打包必须在装有 docker 且 daemon 已启动的构建机上做。
# 若不检测，docker build 只报一句英文 "command not found"，脚本还会在 set -e 下中途退出、
# 留下一个空目录，很容易被误当成「包打好了」。这里给出可操作的中文提示后明确退出。
#
# ===== 为什么同时打两个镜像 tag =====
# 带日期的 tag 便于区分批次；ai-server-offline:latest 则与 deploy/docker-compose.yml
# 里的 image 名一致——客户机 docker load 后 compose 直接命中现成镜像、不会触发重新 build
# （离线包里没有源码，一旦触发 build 必然失败）。docker save 会把两个 tag 一起导出。
# ============================================================================

# 以脚本自身位置反推仓库根：无论从哪个 cwd 调用，COPY 上下文与所有路径都正确。
# 项目路径含中文，所有路径变量一律加引号。
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$ROOT"

# ---------- 前置检查：docker 必须存在且 daemon 可用 ----------
if ! command -v docker >/dev/null 2>&1; then
  echo "❌ 未检测到 docker 命令，无法构建离线镜像包。" >&2
  echo "" >&2
  echo "   离线安装包必须在【已安装 docker 且 daemon 正在运行】的构建机上生成，本脚本不会假装成功。" >&2
  echo "   请按以下步骤处理后重试：" >&2
  echo "     1) 安装 Docker Desktop（macOS/Windows）或 docker engine（Linux）；" >&2
  echo "     2) 启动 docker，确认 'docker version' 能同时看到 Client 与 Server；" >&2
  echo "     3) 确认 'docker info' 无报错（daemon 已就绪）；" >&2
  echo "     4) 重新执行：bash scripts/build-offline-bundle.sh" >&2
  echo "" >&2
  exit 1
fi

if ! docker info >/dev/null 2>&1; then
  echo "❌ 已找到 docker 命令，但 docker daemon 未就绪（'docker info' 失败）。" >&2
  echo "   请先启动 Docker Desktop / docker 服务，确认 'docker info' 正常后再重试。" >&2
  exit 1
fi

# ---------- 变量 ----------
DATE="$(date +%Y%m%d)"                       # 8 位日期，同一天重跑覆盖同一目录
TAG="ai-server-offline:${DATE}"              # 批次 tag
LATEST="ai-server-offline:latest"            # 与 compose 的 image 对齐
BUNDLE_DIR="$ROOT/output/offline-bundle-${DATE}"
IMAGE_FILE="image.tar.gz"

# ===== 目标 CPU 架构：这是离线交付最容易翻车的一处 =====
# 默认 linux/amd64：客户机房 / 政企内网服务器绝大多数是 x86_64。
# 若开发机是 Apple Silicon（arm64，本项目当前开发机就是），不显式指定 --platform 的话，
# docker build 会按【构建机】架构产出 arm64 镜像；客户机 docker load 后能导入、compose
# 也能起容器，但一执行就报 "exec /usr/local/bin/node: exec format error"，现场极难定位。
# 镜像架构是构建时固化的，docker load / docker run 都改不了，只能在 build 这一步决定。
#
# 覆盖方式（客户机是 ARM 服务器时才需要）：
#   TARGET_PLATFORM=linux/arm64 npm run bundle:offline
# 客户机怎么查：uname -m → x86_64 选 linux/amd64，aarch64/arm64 选 linux/arm64。
TARGET_PLATFORM="${TARGET_PLATFORM:-linux/amd64}"

# 构建机 daemon 的真实架构（Docker Desktop / Colima 是 Linux VM，不能只看 macOS 的 uname）。
# 只用于打印提示，取不到就退回收主机架构，绝不让脚本因为这一句失败。
HOST_ARCH="$(docker info --format '{{.Architecture}}' 2>/dev/null || uname -m)"
case "$TARGET_PLATFORM" in
  linux/amd64) WANT_ARCH="x86_64" ;;
  linux/arm64) WANT_ARCH="aarch64" ;;
  *) WANT_ARCH="$TARGET_PLATFORM" ;;
esac
# 不同 docker 版本 / 发行版对同一架构的写法不一样（x86_64 / amd64、aarch64 / arm64），
# 先归一化再比较，否则明明同架构也会误报「交叉构建」警告。
case "$HOST_ARCH" in
  x86_64|amd64)   HOST_ARCH_NORM="x86_64" ;;
  aarch64|arm64)  HOST_ARCH_NORM="aarch64" ;;
  *)              HOST_ARCH_NORM="$HOST_ARCH" ;;
esac

echo "=== 开始构建离线安装包 ==="
echo "   仓库根　：$ROOT"
echo "   产物目录：$BUNDLE_DIR"
echo "   镜像标签：$TAG / $LATEST"
echo "   目标架构：${TARGET_PLATFORM}（构建机：${HOST_ARCH}）"
echo ""

# 交叉构建提醒：目标架构与构建机不一致时要靠 QEMU 指令模拟执行 RUN 指令。
# 功能上可行（Docker Desktop 自带 binfmt_misc/QEMU），但 npm ci、apt-get、前端构建
# 都会慢数倍，且原生依赖偶尔会在模拟环境下安装失败。这里如实警告而不是假装没问题：
# 要交付给客户的生产镜像，优先在【同架构的 x86_64 Linux 构建机】上打包。
if [ "$HOST_ARCH_NORM" != "$WANT_ARCH" ]; then
  echo "⚠️  正在交叉构建：$HOST_ARCH 的机器打 $TARGET_PLATFORM 镜像。"
  echo "    将走 QEMU 模拟，首次构建可能要 15–30 分钟；若 npm ci / 原生模块报错，"
  echo "    请换一台 x86_64 Linux 构建机重跑本脚本（不要靠改客户机配置绕过）。"
  echo ""
fi

mkdir -p "$BUNDLE_DIR"

# ---------- 1) 预下载 embedding 模型 ----------
# 必须在有网的构建机上跑；失败时 set -e 终止，不会留下不完整的包。
echo "[1/5] 预下载 embedding 模型到 model-cache/ …"
node scripts/prefetch-model.mjs
echo ""

# ---------- 2) 构建离线镜像 ----------
# -f 指向根目录的 Dockerfile.offline，构建上下文是仓库根（.），
# 这样 web/、server/、model-cache/ 三处都能被 COPY 到。
# --platform 决定镜像架构（必须匹配客户机 CPU，见上方变量区的说明）；
# node:22-bookworm-slim 是多架构 manifest，会自动解析到对应架构的基础镜像。
# 构建期固化版本标识：客户镜像里没有 .git（Dockerfile.offline 不 COPY），
# 运行时 build-info.js 只能读这个文件。「1.0.0」对不上是哪一份包，带上 commit 和时间才能做台账。
# 用 python3 写 JSON 避免 shell 拼接转义问题；构建完由 trap/末尾清理，不留在工作区。
PYTHON_BIN="${PYTHON_BIN:-python3}"
if command -v "$PYTHON_BIN" >/dev/null 2>&1; then
  "$PYTHON_BIN" - "$ROOT" "$DATE" <<'PY'
import json, os, subprocess, sys, datetime
root, date = sys.argv[1], sys.argv[2]
try:
    version = json.load(open(os.path.join(root, 'package.json'))).get('version', 'unknown')
except Exception:
    version = 'unknown'
try:
    commit = subprocess.check_output(
        ['git', '-C', root, 'rev-parse', '--short=12', 'HEAD'],
        stderr=subprocess.DEVNULL, text=True).strip()
except Exception:
    commit = None
payload = {
    'version': version,
    'commit': commit,
    'builtAt': datetime.datetime.now().astimezone().isoformat(timespec='seconds'),
    'batch': date,
}
with open(os.path.join(root, 'server', 'VERSION.json'), 'w', encoding='utf-8') as f:
    json.dump(payload, f, ensure_ascii=False, indent=2)
    f.write('\n')
print(f"  版本标识：{version}@{commit or 'no-git'}（{payload['builtAt']}）")
PY
else
  echo "  ⚠️ 未找到 python3，跳过 VERSION.json（health 将回落 package.json 版本）" >&2
fi

echo "[2/5] 构建离线镜像（Dockerfile.offline，目标架构 ${TARGET_PLATFORM}）…"
docker build --platform "$TARGET_PLATFORM" -f Dockerfile.offline -t "$TAG" -t "$LATEST" .
echo ""

# ---------- 3) 导出镜像并 gzip ----------
# pipefail 保证 docker save 失败时整条管道非 0、脚本退出，
# 不会把半截文件当成成功产物留到下一步算校验和。
echo "[3/5] 导出镜像并压缩为 ${IMAGE_FILE} …"
docker save "$TAG" "$LATEST" | gzip -c > "${BUNDLE_DIR}/${IMAGE_FILE}"
echo ""

# ---------- 4) 复制交付配置、协议与文档 ----------
# 只带模板不带真实 .env：密钥必须由客户机现场生成，绝不随包分发。
# 同日重跑时先清掉旧的两个文档子目录，避免上一轮残留文件混进 SHA256SUMS。
echo "[4/5] 复制交付配置、协议与文档 …"
rm -rf "$BUNDLE_DIR/docs" "$BUNDLE_DIR/templates"
# ⚠️ 同日重跑必须清掉「客户机现场才会生成」的文件：演练时有人在包目录里生成过
# 带真实密钥的 .env，若不清理，重打包会把它算进 SHA256SUMS 一起交给下一个客户，
# 而且校验全部 OK —— 这是最危险的一类泄漏（看起来完全正常）。
rm -f "$BUNDLE_DIR"/.env "$BUNDLE_DIR"/.env.bak-* \
      "$BUNDLE_DIR/INSTALL-REPORT.txt" "$BUNDLE_DIR/.install-health.json.tmp"
mkdir -p "$BUNDLE_DIR/docs/legal" "$BUNDLE_DIR/templates"
cp "$ROOT/deploy/docker-compose.yml"      "$BUNDLE_DIR/docker-compose.yml"
cp "$ROOT/deploy/.env.example"            "$BUNDLE_DIR/.env.example"
cp "$ROOT/deploy/branding.example.json"   "$BUNDLE_DIR/templates/branding.example.json"
cp "$ROOT/deploy/license.example.json"    "$BUNDLE_DIR/templates/license.example.json"
cp "$ROOT/deploy/mcp.example.json"        "$BUNDLE_DIR/templates/mcp.example.json"
cp "$ROOT/LICENSE"                        "$BUNDLE_DIR/LICENSE"
cp "$ROOT/CHANGELOG.md"                   "$BUNDLE_DIR/CHANGELOG.md"
cp "$ROOT/docs/操作手册.md"                "$BUNDLE_DIR/docs/操作手册.md"
cp "$ROOT/docs/离线包演练记录.md"          "$BUNDLE_DIR/docs/离线包演练记录.md"
cp "$ROOT/docs/开发与打包指南.md"          "$BUNDLE_DIR/docs/开发与打包指南.md"
cp "$ROOT/docs/legal/"*.md                "$BUNDLE_DIR/docs/legal/"
# 岗位 JD 样例：客户拿到包就能直接上传试评分，覆盖前端/Node/React/AI 应用四类方向
mkdir -p "$BUNDLE_DIR/samples"
cp "$ROOT/server/samples/"*.md             "$BUNDLE_DIR/samples/"
echo ""

# 一键安装入口放在第 5 步 SHA256SUMS 之前：校验和必须覆盖脚本与双击入口，
# 否则客户拿到一个被换过的 install.sh 也能通过完整性检查，等于白做校验。
echo "[4.5/5] 打入一键安装脚本与双击入口 …"
cp "$ROOT/scripts/install-offline.sh" "$BUNDLE_DIR/install.sh"
cat > "$BUNDLE_DIR/一键安装.command" <<'EOF'
#!/usr/bin/env bash
# 双击入口：Finder 双击时 cwd 可能是用户主目录，必须先回到包目录。
cd "$(dirname "$0")" || exit 1

# ---------------------------------------------------------------------------
# 本机（Mac + Lima VM）自动适配：
# 真实客户机装了 Docker，docker info 直接通过 → 整段跳过，行为与以前完全一致。
# 这台 Mac 没装 Docker Desktop、daemon 在 Lima VM 里 → docker info 失败，
# 此时自动做三件事再装：① docker 指向 VM daemon ② 重建 VM 内 socket 软链
# ③ 建 3000 端口转发（install.sh 的验收 curl 127.0.0.1:3000 要靠它）。
# 这样客户和本机都双击同一个「一键安装.command」，不用记点哪个。
# ---------------------------------------------------------------------------
if ! docker info >/dev/null 2>&1; then
  LIMA_HOME_DIR="${LIMA_HOME_DIR:-/tmp/lima-home}"
  VM_NAME="${VM_NAME:-docker-client2}"
  export LIMA_HOME="$LIMA_HOME_DIR"
  LIMACTL="$(command -v limactl || true)"

  if [ -n "$LIMACTL" ] && [ -d "$LIMA_HOME_DIR/$VM_NAME" ]; then
    echo "==> 检测到本机 Lima 演练环境，自动适配 Docker …"

    # VM 没起就后台拉起（limactl start 会卡在 rootless 探针，放后台，等 socket 出现即可）
    STATUS="$($LIMACTL list "$VM_NAME" --format '{{.Status}}' 2>/dev/null || true)"
    if ! printf '%s' "$STATUS" | grep -qi running; then
      echo "    VM 未运行，正在启动 …"
      ( LIMA_HOME="$LIMA_HOME_DIR" "$LIMACTL" start "$VM_NAME" >/dev/null 2>&1 & )
    fi
    SOCK="$LIMA_HOME_DIR/$VM_NAME/sock/docker.sock"
    CFG="$LIMA_HOME_DIR/$VM_NAME/ssh.config"
    for i in $(seq 1 60); do
      STATUS="$($LIMACTL list "$VM_NAME" --format '{{.Status}}' 2>/dev/null || true)"
      printf '%s' "$STATUS" | grep -qi running && [ -S "$SOCK" ] && break
      sleep 2
    done

    DOCKER_BIN="$(command -v docker || echo "$HOME/.local/bin/docker")"
    export DOCKER_HOST="unix://$SOCK"
    # VM 重启后 /run/user/501/docker.sock 软链会丢，重建
    if ! "$DOCKER_BIN" info >/dev/null 2>&1; then
      $LIMACTL shell "$VM_NAME" sudo bash -c 'mkdir -p /run/user/501; ln -sf /var/run/docker.sock /run/user/501/docker.sock' >/dev/null 2>&1 || true
      sleep 1
    fi
    if ! "$DOCKER_BIN" info >/dev/null 2>&1; then
      echo ""
      echo "❌ 本机 Lima VM 的 Docker daemon 仍无法连接。"
      echo "   请在终端执行：LIMA_HOME=$LIMA_HOME_DIR limactl shell $VM_NAME sudo systemctl restart docker"
      exit 1
    fi
    echo "    ✅ Docker daemon 已就绪"

    # 端口转发 Mac 3000 → VM 3000
    if ! lsof -nP -iTCP:3000 -sTCP:LISTEN >/dev/null 2>&1; then
      if [ -f "$CFG" ]; then
        ssh -F "$CFG" -N -L 3000:127.0.0.1:3000 -o ExitOnForwardFailure=yes "lima-$VM_NAME" \
          >"$LIMA_HOME_DIR/$VM_NAME/portforward-3000.log" 2>&1 &
        for i in 1 2 3 4 5 6 7 8; do
          lsof -nP -iTCP:3000 -sTCP:LISTEN >/dev/null 2>&1 && break
          sleep 1
        done
      fi
      lsof -nP -iTCP:3000 -sTCP:LISTEN >/dev/null 2>&1 || {
        echo "❌ 端口转发建立失败，详见 $LIMA_HOME_DIR/$VM_NAME/portforward-3000.log"
        exit 1
      }
    fi
    echo "    ✅ 端口转发就绪（Mac 3000 → VM 3000）"
  fi
fi

exec bash ./install.sh "$@"
EOF
cat > "$BUNDLE_DIR/验收检查.command" <<'EOF'
#!/usr/bin/env bash
# 双击入口：只做验收，不改配置、不动容器。
cd "$(dirname "$0")" || exit 1
exec bash ./install.sh --check "$@"
EOF
# 查数据库工具：容器里没装 sqlite3 CLI，这个脚本用 Node 内置模块只读查库。
# 管理台：所有日常操作的统一入口（安装/升级/备份/恢复/查库/网关/日志）。
# 本机（Lima）与客户 Linux 通用；只读无写路径，给客户运维看数据用。
cp "$ROOT/scripts/查数据库.command" "$BUNDLE_DIR/查数据库.command"
cp "$ROOT/scripts/管理台.command"  "$BUNDLE_DIR/管理台.command"
cat > "$BUNDLE_DIR/使用说明.txt" <<'EOF'
AI-Server 离线安装包 · 使用说明
================================

★ 一切日常操作都从「管理台.command」开始（双击或 bash 管理台.command）★
macOS 双击会弹出图形按钮选择框，点选操作即执行；Linux/SSH 下为文字菜单。
它把安装、升级、回滚、备份、恢复、查库、网关、日志、重启全部收进一个菜单，
内部自动完成 docker 探测与环境适配，不需要记其他脚本的用法。

场景 → 入口速查（括号内是文字菜单编号；macOS 图形弹窗按操作名称点选即可，不用记编号）
──────────────────────────────────────────────
初次部署    管理台 → 1（或直接双击「一键安装.command」，效果相同）
升级新版本  先把新包文件覆盖到本目录（保留 .env / INSTALL-REPORT.txt），
            然后管理台 → 2（自动校验→自动备份→导入镜像→重建→自动验收）
一键回滚    管理台 → 13（版本+数据一起退回升级前，需输入 YES 确认）
验收复核    管理台 → 3（或双击「验收检查.command」）
日常备份    管理台 → 4（整卷快照，保留最近 7 组；请定期外送异地保存）
恢复数据    管理台 → 6（覆盖现有数据，需输入 YES 确认）
看数据      管理台 → 7（只读菜单；也可把库拷出来用 Navicat）
改模型网关  管理台 → 11（改 .env + 自动重启，旧值自动备份）
换品牌/许可 管理台 → 12（无需重建镜像）
服务状态    管理台 → 8    日志：→ 9    重启：→ 10
──────────────────────────────────────────────

前置条件：客户机已安装 Docker 且 daemon 正在运行。本包不包含 Docker 安装程序。
★ 部署前请先看 docs/操作手册.md 第 0.2 节「客户方需要做什么、准备什么」★
  （CPU 架构告知、Docker、模型网关参数、品牌/合同/业务样张、法务审核）
samples/ 里有 5 份岗位 JD 样例（前端通用 / 前端 AI 方向 / Node / React / AI 应用），
  可在页面「上传文档 → JD → 填 jobId」直接上传试评分，换成自己的 JD 即可。
详细手册见 docs/操作手册.md；开发与打包见 docs/开发与打包指南.md；
安装结果见安装后生成的 INSTALL-REPORT.txt。
EOF
chmod +x "$BUNDLE_DIR/install.sh" "$BUNDLE_DIR/一键安装.command" "$BUNDLE_DIR/验收检查.command" "$BUNDLE_DIR/查数据库.command" "$BUNDLE_DIR/管理台.command"
echo ""

# ---------- 5) 写构建信息 + 生成 SHA256SUMS ----------
# BUILD-INFO.txt 记录镜像架构与构建机架构：客户现场一旦报 exec format error，
# 第一件事就是核对「这包是给哪种 CPU 打的」，把答案直接放进包里能省掉一轮来回。
# 校验和在产物目录内用相对文件名计算，客户机可直接 shasum -a 256 -c SHA256SUMS；
# 校验和文件本身不参与计算，避免自引用。macOS 自带 shasum，Linux 上退回 sha256sum。
echo "[5/5] 写构建信息并生成 SHA256SUMS …"
cat > "$BUNDLE_DIR/BUILD-INFO.txt" <<EOF
AI-Server 离线镜像构建信息
--------------------------
镜像架构    : ${TARGET_PLATFORM}
构建机架构  : ${HOST_ARCH}
构建时间    : $(date '+%Y-%m-%d %H:%M:%S %z')
镜像标签    : ${TAG} / ${LATEST}

一键安装    : macOS 双击「一键安装.command」，Linux 执行 bash install.sh
              脚本会自动校验本文件的架构声明，不匹配时直接拒绝安装。
客户机自检  : uname -m
  x86_64        -> 本包可用（linux/amd64）
  aarch64/arm64 -> 本包不可用，请索取 TARGET_PLATFORM=linux/arm64 重新打的包
不匹配症状  : 容器反复重启，日志报 "exec format error"
导入后复核  : docker image inspect ${LATEST} --format '{{.Architecture}}'
EOF
(
  cd "$BUNDLE_DIR"
  # 单个文件的哈希工具：macOS 自带 shasum，Linux 用 sha256sum，输出格式一致
  hash_one() {
    if command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1"
    else sha256sum "$1"; fi
  }
  # 动态枚举而不是手列文件名：以后往包里加一份协议/手册，不会漏掉校验和。
  # 排除 SHA256SUMS 自身避免自引用；排序保证同一批产物在任何构建机上顺序一致。
  # 文件名含中文（操作手册、协议），所以整条链路按行传递、不用 xargs 拆词。
  find . -type f ! -name 'SHA256SUMS' -print \
    | sed 's|^\./||' \
    | LC_ALL=C sort \
    | while IFS= read -r f; do hash_one "$f"; done > SHA256SUMS
)
echo ""

# 只有前面全部成功才会走到这里（set -e 保证），所以这里可以如实打印「完成」。
echo "✅ 离线安装包已生成：$BUNDLE_DIR"
echo ""
echo "   文件清单："
ls -lah "$BUNDLE_DIR"
echo ""
echo "   客户机一键安装（前置：已安装 docker 且 daemon 已启动）："
echo "     macOS：双击「一键安装.command」；Linux：bash install.sh"
echo "     脚本自动完成：架构核对 → SHA256 校验 → 镜像导入 → 现场生成 .env →"
echo "     compose 启动 → 容器/health/前端/网关自动验收 → 写 INSTALL-REPORT.txt。"
echo "     复核：bash install.sh --check（或双击「验收检查.command」）"
echo ""
echo "   手工备用流程（一键脚本不可用时才用，顺序不可颠倒）："
echo "     0) 核对架构　：uname -m；本包为 ${TARGET_PLATFORM}，字段详见 BUILD-INFO.txt"
echo "     1) 校验完整性：cd $(basename "$BUNDLE_DIR") && shasum -a 256 -c SHA256SUMS"
echo "     2) 导入镜像　：docker load -i image.tar.gz"
echo "     3) 生成配置　：参考包内 .env.example 在同目录生成 .env，填入真实密钥"
echo "     4) 启动服务　：docker compose -f docker-compose.yml --env-file .env up -d --no-build"
echo "        （镜像已导入，切勿加 --build：离线包内没有源码，重新构建必然失败）"
echo "     5) 浏览器访问：http://<服务器IP>:3000"
echo "     6) 可选换品牌：把 templates/branding.example.json 改成 branding.json 放进数据卷，重启即生效"
echo ""
echo "   随包文档：docs/操作手册.md（内网私有化部署手册：交付清单、部署、验收清单、故障速查）、"
echo "             docs/离线包演练记录.md（本包的验证证据链与 Docker 层演练清单）、"
echo "             docs/legal/（协议草案，需法务审核）、"
echo "             CHANGELOG.md（本版本已知限制）、LICENSE（商业权属声明）"
echo ""
echo "   ⚠️ 提醒 1：离线包内不含 .env / branding.json / license.json，也不含任何真实密钥；"
echo "             这些必须由客户机现场生成并妥善保管。"
echo "   ⚠️ 提醒 2：镜像架构在构建时固化，客户机 CPU 不匹配只能重新打包，改 compose 无效。"
echo "   ⚠️ 提醒 3：docs/legal/ 均为模板草案，正式签署前必须由法务结合实际情况审核修订。"

# VERSION.json 已固化进镜像，工作区里的那份是构建期临时产物，清掉避免污染 git 状态。
rm -f "$ROOT/server/VERSION.json"
