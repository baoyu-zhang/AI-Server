#!/bin/bash
# test-backup-secret.sh —— 备份/恢复闭环测试：根文件（tenants.json + .tenant-secret）
#
# 覆盖：
#   1. 有租户自带 Key 时，整卷归档同时包含 tenants.json 与 .tenant-secret（配套）；
#   2. verify 报告根文件清单；
#   3. 删掉两个根文件后 force 恢复，两者都被还原、内容一致；
#   4. 恢复收尾校验：注册表里的加密 Key 能被还原的 secret 解开；
#   5. secret 换成别的（不配套）时，恢复收尾校验能报出失败（不静默）。
#
# 全程在临时 APP_DATA_DIR 里跑，绝不碰正式数据。无需起服务。
set -e
DIR=$(mktemp -d /tmp/aisrv-backup-test-XXXXXX)
export APP_DATA_DIR="$DIR"
SERVER_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SERVER_DIR"

pass=0; fail=0
check() { if [ "$2" = "0" ]; then pass=$((pass+1)); echo "  ✅ $1"; else fail=$((fail+1)); echo "  ❌ $1"; fi }

# 造数据：一个租户 + 一把自带 Key（触发 .tenant-secret 生成与加密落盘）
node -e "
const tenant = require('./tenant')
tenant.createTenant({ id: 'bk-test', name: '备份测试', status: 'active', inviteCode: 'code-12345678' })
tenant.setTenantProviderKey('bk-test', 'sk-backup-test-key')
const got = tenant.getTenantProviderKey('bk-test')
process.exit(got === 'sk-backup-test-key' ? 0 : 1)
" >/dev/null 2>&1
check "造数：租户自带 Key 加密往返" $?

# 1) 备份并检查归档内容
node backup.js >/dev/null 2>&1
ARCHIVE=$(ls -t "$DIR/backups/"app-*.tar.gz | head -1)
TAR_LIST=$(tar -tzf "$ARCHIVE")
echo "$TAR_LIST" | grep -q 'tenants.json';   check "归档包含 tenants.json" $?
echo "$TAR_LIST" | grep -q '\.tenant-secret'; check "归档包含 .tenant-secret" $?

# 2) verify 报告根文件
VERIFY_OUT=$(node restore.js --verify "$(basename "$ARCHIVE")" 2>&1)
echo "$VERIFY_OUT" | grep -q '根文件：tenants.json/.tenant-secret'; check "verify 报告根文件清单" $?

# 3) 删掉根文件，模拟"上次恢复只还原了目录"的残局，再 force 恢复
rm "$DIR/tenants.json" "$DIR/.tenant-secret"
RESTORE_OUT=$(node restore.js --restore "$(basename "$ARCHIVE")" --force 2>&1)
echo "$RESTORE_OUT" | grep -q '恢复成功'; check "force 恢复执行成功" $?
[ -f "$DIR/tenants.json" ];    check "注册表被还原" $?
[ -f "$DIR/.tenant-secret" ];  check "解密密钥被还原" $?
echo "$RESTORE_OUT" | grep -q 'tenants.json'; check "恢复输出列出根文件还原" $?

# 4) 恢复后的 Key 仍能解开（配套校验 + 业务验证）
node -e "
const tenant = require('./tenant')
const v = tenant.validateRegistryKeys()
const got = tenant.getTenantProviderKey('bk-test')
if (v.total !== 1 || v.ok !== 1 || v.failed.length) process.exit(1)
if (got !== 'sk-backup-test-key') process.exit(2)
" >/dev/null 2>&1
check "恢复后注册表 Key 解密校验通过（validateRegistryKeys）" $?

# 5) 旧版归档（里面没有 .tenant-secret）：恢复后 secret 缺失/不配套，收尾校验必须报失败。
#    这正是本次修复针对的真实场景——历史备份只有注册表没有 secret，恢复时若磁盘上
#    又没有配套 secret，所有 BYOK Key 解不开。注意 restore 会用归档自带的 secret 覆盖
#    磁盘，所以必须在「归档里就没有 secret」的前提下测，而不是先放坏 secret。
mv "$DIR/.tenant-secret" /tmp/tenant-secret-stash
node backup.js >/dev/null 2>&1
LEGACY_ARCHIVE=$(ls -t "$DIR/backups/"app-*.tar.gz | head -1)
tar -tzf "$LEGACY_ARCHIVE" | grep -q '\.tenant-secret' && { echo "  ❌ 造旧版归档失败（不应含 secret）"; fail=$((fail+1)); }
mv /tmp/tenant-secret-stash "$DIR/.tenant-secret"
# 磁盘上放一把随机 secret（模拟"这台机器的 secret 和归档不配套"）
rm "$DIR/.tenant-secret"
node -e "require('fs').writeFileSync(process.env.APP_DATA_DIR + '/.tenant-secret', require('crypto').randomBytes(32).toString('hex') + '\n')"
# 旧版归档恢复时不覆盖 secret（归档里没有），校验必须报出解密失败
RESTORE2_OUT=$(node restore.js --restore "$(basename "$LEGACY_ARCHIVE")" --force 2>&1 || true)
echo "$RESTORE2_OUT" | grep -q 'tenant-keys'; check "旧版归档（无 secret）恢复被校验报出（不静默）" $?
echo "$RESTORE2_OUT" | grep -q '解密失败'; check "校验失败信息指明是 Key 解密问题" $?
# 收尾：把配套 secret 恢复回来，让被测环境自洽
node restore.js --restore "$(basename "$ARCHIVE")" --force >/dev/null 2>&1 || true

# 清理
rm -rf "$DIR"
echo ""
echo "通过 $pass / 失败 $fail"
[ "$fail" = "0" ]
