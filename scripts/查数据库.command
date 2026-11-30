#!/usr/bin/env bash
# ============================================================================
# 查数据库.command —— 双击/直接运行，只读查看 AI-Server 的 SQLite 数据
# ============================================================================
# 用途：不进容器、不装工具，直接看对话记录 / 账号 / 长期记忆 / 模型用量 / 审计。
# 原理：容器里没装 sqlite3 CLI，但 Node 22 自带 node:sqlite 模块，用只读连接查。
# 安全：一律 readOnly 连接，本脚本没有任何写库路径；改数据请走应用本身或备份恢复。
# 环境：本机（Lima VM）与客户 Linux 服务器通用——自动探测 docker daemon；
#       客户机不用设 DOCKER_HOST，本机会自动落到 /tmp/lima-home 的 socket。
# ============================================================================
set -uo pipefail
export LANG="${LANG:-zh_CN.UTF-8}"

# ---- 1. 找到 docker daemon（本机 Lima 兜底，客户机原生 docker 直接通）----
if ! docker info >/dev/null 2>&1; then
  for sock in /tmp/lima-home/*/sock/docker.sock; do
    if [ -S "$sock" ] && DOCKER_HOST="unix://$sock" docker info >/dev/null 2>&1; then
      export DOCKER_HOST="unix://$sock"
      break
    fi
  done
fi
if ! docker info >/dev/null 2>&1; then
  echo "❌ 连不上 docker daemon。本机请先启动 Lima VM（limactl start），客户机请确认 docker 已启动。"
  exit 1
fi

# ---- 2. 找到运行中的 AI-Server 容器 ----
CONTAINER=$(docker ps --format '{{.Names}}' | grep -m1 'ai-server-offline' || true)
if [ -z "$CONTAINER" ]; then
  echo "❌ 没找到运行中的 ai-server-offline 容器：docker ps 看一下容器名。"
  exit 1
fi
echo "✅ 容器：${CONTAINER}"

# ---- 3. 选库：主库 or 租户库 ----
echo "可用的数据库文件："
docker exec "$CONTAINER" sh -c 'ls /app/data/app.db /app/data/tenants/*/app.db 2>/dev/null' | nl
read -rp "查哪个？回车=主库(1)，或输入序号：" PICK
DB_PATH=$(docker exec "$CONTAINER" sh -c 'ls /app/data/app.db /app/data/tenants/*/app.db 2>/dev/null' | sed -n "${PICK:-1}p")
[ -z "$DB_PATH" ] && DB_PATH=/app/data/app.db
echo "使用库：${DB_PATH}"

# ---- 4. 统一的只读查询入口：SQL 经参数传入（node - 用 stdin 读脚本，不能复用同一 stdin）----
q() {
  local sql
  sql=$(cat)
  docker exec -i "$CONTAINER" node --no-warnings - "$DB_PATH" "$sql" <<'NODE'
const { DatabaseSync } = require('node:sqlite')
const db = new DatabaseSync(process.argv[2], { readOnly: true })
const sql = process.argv[3]
try {
  const rows = db.prepare(sql.trim()).all()
  if (!rows.length) { console.log('(空)'); process.exit(0) }
  // 列宽自适应，长文本截断到 70 字符，避免刷屏
  const cols = Object.keys(rows[0])
  const cell = v => { const s = v == null ? '' : String(v); return s.length > 70 ? s.slice(0, 67) + '...' : s.replace(/\n/g, ' | ') }
  const w = {}; for (const c of cols) w[c] = Math.min(Math.max(c.length, ...rows.map(r => String(cell(r[c])).length)), 28)
  console.log(cols.map(c => cell(c).padEnd(w[c])).join('  '))
  console.log(cols.map(c => '-'.repeat(w[c])).join('  '))
  for (const r of rows) console.log(cols.map(c => cell(r[c]).padEnd(w[c])).join('  '))
  console.log(`(${rows.length} 行)`)
} catch (e) { console.error('SQL 错误：' + e.message) }
NODE
}

# ---- 5. 菜单 ----
while true; do
  echo ""
  echo "================ ${CONTAINER} · ${DB_PATH} ================"
  echo "  1) 表清单 + 行数"
  echo "  2) 最近对话（每轮最后一条消息）"
  echo "  3) 看某一轮对话的完整消息（输入 thread_id 关键字）"
  echo "  4) 账号列表"
  echo "  5) 最近 10 条长期记忆"
  echo "  6) 模型用量统计（按模型汇总 token）"
  echo "  7) 审计日志最近 10 条"
  echo "  8) 自定义只读 SQL"
  echo "  9) 拷贝库到 /tmp/look.db（给 Navicat / 本机 sqlite3 用）"
  echo "  0) 退出"
  read -rp "选一个：" OPT
  case "$OPT" in
    1) docker exec -i "$CONTAINER" node --no-warnings - "$DB_PATH" <<'NODE'
const { DatabaseSync } = require('node:sqlite')
const db = new DatabaseSync(process.argv[2], { readOnly: true })
const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
console.log('表清单与行数：')
for (const { name } of tables) {
  try { console.log('  ', name.padEnd(20), db.prepare(`SELECT COUNT(*) c FROM "${name}"`).get().c, '行') }
  catch (e) { console.log('  ', name.padEnd(20), '(读取失败: ' + e.message + ')') }
}
NODE
       ;;
    2) docker exec -i "$CONTAINER" node --no-warnings - "$DB_PATH" <<'NODE'
const { DatabaseSync } = require('node:sqlite')
const db = new DatabaseSync(process.argv[2], { readOnly: true })
const rows = db.prepare('SELECT thread_id, created_at, messages FROM thread_runs ORDER BY created_at DESC LIMIT 10').all()
for (const r of rows) {
  const msgs = JSON.parse(r.messages)
  const last = msgs[msgs.length - 1] || {}
  const c = typeof last.content === 'string' ? last.content : JSON.stringify(last.content)
  const t = new Date(r.created_at)
  const fmt = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`
  console.log(fmt(t), '|', last.role, '|', String(c).slice(0, 80).replace(/\n/g, ' | '))
}
console.log(`(${rows.length} 条)`)
NODE
       ;;
    3) read -rp "输入 thread_id 关键字（回车=最近一轮）：" KW
       KW_SQL="SELECT created_at, messages FROM thread_runs ORDER BY created_at DESC"
       docker exec -i "$CONTAINER" node --no-warnings - "$DB_PATH" "$KW" <<'NODE'
const { DatabaseSync } = require('node:sqlite')
const db = new DatabaseSync(process.argv[2], { readOnly: true })
const kw = process.argv[3] || ''
const rows = db.prepare('SELECT thread_id, created_at, messages FROM thread_runs ORDER BY created_at DESC').all()
const hit = kw ? rows.filter(r => r.thread_id.includes(kw)) : rows
const row = hit[0]
if (!row) { console.log('(没找到匹配的会话)'); process.exit(0) }
console.log('会话:', row.thread_id, '|', new Date(row.created_at).toLocaleString('zh-CN', { hour12: false }))
const msgs = JSON.parse(row.messages)
msgs.forEach((m, i) => {
  const c = typeof m.content === 'string' ? m.content : JSON.stringify(m.content)
  const tag = m.role + (m.toolCallId ? '(tool结果)' : m.toolCalls ? '(带工具调用)' : '')
  console.log(`  ${i + 1}. [${tag}] ${c.slice(0, 200).replace(/\n/g, ' | ')}`)
})
console.log(`共 ${msgs.length} 条消息；该会话共 ${hit.length} 次记录`)
NODE
       ;;
    4) q <<'SQL'
SELECT username, role, datetime(created_at/1000,'unixepoch','localtime') AS 创建时间 FROM users;
SQL
       ;;
    5) q <<'SQL'
SELECT substr(content,1,60) AS 记忆内容, importance AS 重要度,
       datetime(created_at/1000,'unixepoch','localtime') AS 写入时间
FROM user_memory ORDER BY created_at DESC LIMIT 10;
SQL
       ;;
    6) q <<'SQL'
SELECT model, COUNT(*) AS 调用次数, SUM(total_tokens) AS 总token
FROM model_usage GROUP BY model ORDER BY 总token DESC;
SQL
       ;;
    7) q <<'SQL'
SELECT datetime(created_at/1000,'unixepoch','localtime') AS 时间,
       actor AS 操作者, action AS 动作, substr(target,1,24) AS 对象, ip AS 来源IP
FROM audit_log ORDER BY created_at DESC LIMIT 10;
SQL
       ;;
    8) read -rp "输入 SELECT 语句：" USQL; q <<< "$USQL" ;;
    9) docker cp "$CONTAINER:$DB_PATH" /tmp/look.db && \
       docker cp "$CONTAINER:$DB_PATH-wal" /tmp/look.db-wal 2>/dev/null; \
       docker cp "$CONTAINER:$DB_PATH-shm" /tmp/look.db-shm 2>/dev/null; \
       echo "✅ 已拷到 /tmp/look.db（含 -wal/-shm）。Navicat 选 SQLite 打开它，或命令行 sqlite3 /tmp/look.db" ;;
    0) exit 0 ;;
    *) echo "无效选项" ;;
  esac
done
