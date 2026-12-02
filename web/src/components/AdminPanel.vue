<!--
  AdminPanel.vue —— 管理员页签（RBAC）
  仅当 currentUser.role === 'admin' 时由 SidePanel 渲染这个页签。
  三块内容：用户列表（含每人用量）、全局用量、全局审计。
  注意：前端隐藏只是体验优化，真正的防线在服务端 requireAdmin 中间件——
  普通用户直接 curl /api/admin/* 会得到 403，改前端代码绕不过去。
-->
<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { MessagePlugin } from 'tdesign-vue-next'
import type { PrimaryTableCol } from 'tdesign-vue-next'
import { authHeaders, clearAuth, currentUser } from '../api/auth'
import { currentTenantId } from '../api/tenant'

// 统一请求封装（与 DocPanel/KeyPanel 同一套约定）
async function request<T>(url: string, options?: RequestInit): Promise<T> {
  const res = await fetch(url, { ...options, headers: { ...authHeaders(), ...(options?.headers as Record<string, string> | undefined) } })
  const data = await res.json().catch(() => ({}))
  if (res.status === 401) {
    clearAuth()
    throw new Error('登录已失效，请刷新页面重新登录')
  }
  if (!res.ok) throw new Error((data as { error?: string }).error || `请求失败（${res.status}）`)
  return data as T
}

/** 用户列表行：服务端 LEFT JOIN model_usage 聚合好的数据 */
interface AdminUserRow {
  id: string
  username: string
  role: string
  createdAt: number
  quotaDaily: number // 每日 token 配额（0 表示不限），仅展示，不改
  runs: number // 总轮次（没有用量的用户为 0，LEFT JOIN 保证不丢行）
  totalTokens: number
  disabled: boolean // 是否被停用：PATCH /status 改的就是这个字段
}

/** 全局审计行：比个人审计多 userId 字段（admin 视角要知道是谁） */
interface AdminAuditRow {
  id: number
  userId: string | null
  actor: string | null
  action: string
  target: string | null
  detail: string | null
  ip: string | null
  createdAt: number
}

const users = ref<AdminUserRow[]>([])
const usageTotals = ref<{ runs: number; inputTokens: number; outputTokens: number; totalTokens: number } | null>(null)
const usageByModel = ref<{ model: string; runs: number; inputTokens: number; outputTokens: number }[]>([])
const audits = ref<AdminAuditRow[]>([])
const loading = ref(false)

/** 裁剪降级 A/B 评测：点击即跑，纯离线毫秒级；口径是定向事故形态，不是泛化准确率 */
interface FallbackEvalReport {
  summary: { total: number; baselineRate: number; candidateRate: number; delta: number }
  metric: string
  dataset: { name: string; version: string; cases: number }
}
const fallbackLoading = ref(false)
const fallbackReport = ref<FallbackEvalReport | null>(null)

async function runFallbackEval() {
  fallbackLoading.value = true
  try {
    const data = await request<{ ok: boolean; report: FallbackEvalReport }>('/api/admin/eval/fallback')
    fallbackReport.value = data.report
    await MessagePlugin.success(`评测完成：${data.report.summary.total} 条用例`)
  } catch (err) {
    await MessagePlugin.error((err as Error).message)
  } finally {
    fallbackLoading.value = false
  }
}

/*
 * 全局审计分页：走服务端 ?page= 模式（COUNT + LIMIT/OFFSET），前端不自算 total。
 * 每页 10 条——这张表 max-height 260px，10 行刚好看满不出现内部滚动条。
 * 为什么不再拉「最近 30 条」：条数一多就没法往前翻，管理员要查上周的登录失败
 * 只能去命令行敲 sqlite，等于审计只有 30 条的视野。
 */
const AUDIT_PAGE_SIZE = 10
const auditPage = ref(1)
const auditTotal = ref(0)
const auditTotalPages = ref(0)
const auditHasMore = ref(false)
const auditLoading = ref(false)

/** 当前页只管当前租户的 users 表（分库方案），把范围明写出来，免得管理员以为自己在管全平台。 */
const tenantLabel = computed(() => currentTenantId() || 'default')

/** 服务端还有一道「不能降最后一个 admin」，前端先算出来把按钮禁掉：少一次注定 400 的往返。 */
const adminCount = computed(() => users.value.filter(u => u.role === 'admin').length)

/**
 * TDesign 的表格只认 columns 属性，没有 <t-column> 子组件（那是 Element Plus 的写法）。
 * 之前写成 <t-column> 时表头和单元格全都不渲染——数据拉回来了，页面却空白。
 * 自定义单元格用字符串插槽名（cell: 'xxxCell'），在模板里对应 <template #xxxCell>。
 * 侧栏只有 268px 宽，列宽总和超出后靠 scroll.x 横向滚动，按钮不会被挤没。
 */
const userColumns: PrimaryTableCol<AdminUserRow>[] = [
  { colKey: 'username', title: '用户名', width: 100, fixed: 'left' },
  // 面板宽 420px：把「角色 + 提权按钮」放前面，打开就能看到，不用横向滚动
  { colKey: 'role', title: '角色', width: 64, cell: 'roleCell' },
  { colKey: 'op', title: '操作', width: 100, cell: 'opCell' },
  { colKey: 'createdAt', title: '注册时间', width: 150, cell: 'createdAtCell' },
  { colKey: 'runs', title: '轮次', width: 70, align: 'right' },
  { colKey: 'totalTokens', title: 'token', width: 90, align: 'right' },
  { colKey: 'disabled', title: '状态', width: 72, cell: 'statusCell' }
]
const usageColumns: PrimaryTableCol[] = [
  { colKey: 'model', title: '模型', width: 180 },
  { colKey: 'runs', title: '轮次', width: 80, align: 'right' },
  { colKey: 'inputTokens', title: '输入', width: 110, align: 'right' },
  { colKey: 'outputTokens', title: '输出', width: 110, align: 'right' }
]
const auditColumns: PrimaryTableCol<AdminAuditRow>[] = [
  { colKey: 'createdAt', title: '时间', width: 150, cell: 'auditTimeCell' },
  { colKey: 'actor', title: '操作者', width: 90 },
  { colKey: 'action', title: '动作', width: 170 },
  { colKey: 'detail', title: '详情', width: 220, cell: 'detailCell' }
]

function fmt(ts: number): string {
  return new Date(ts).toLocaleString()
}

/** 审计 detail 是 JSON 字符串：能解析就格式化，不能就原样显示（脏数据不炸页面） */
function detailText(raw: string | null): string {
  if (!raw) return '—'
  try {
    const obj = JSON.parse(raw)
    return Object.keys(obj).length ? JSON.stringify(obj) : '(空)'
  } catch {
    return raw
  }
}

/**
 * 拉用户与用量两块。审计单独走 loadAudits（要能独立翻页），
 * 所以这里不再 Promise.all 三块——审计翻页失败不该把用户列表一起打成空白。
 */
async function load() {
  loading.value = true
  try {
    const [usersRes, usageRes] = await Promise.all([
      request<{ data: AdminUserRow[] }>('/api/admin/users'),
      request<{ totals: typeof usageTotals.value; byModel: typeof usageByModel.value }>('/api/admin/usage')
    ])
    users.value = usersRes.data ?? []
    usageTotals.value = usageRes.totals
    usageByModel.value = usageRes.byModel ?? []
  } catch (e: any) {
    MessagePlugin.error(e?.message || '加载管理数据失败')
  } finally {
    loading.value = false
  }
  // 审计与上面两块互不依赖：单独拉，失败只影响这一块
  await loadAudits(auditPage.value)
}

/**
 * 拉指定页的全局审计。
 * total/totalPages/hasMore 全部以服务端 COUNT 为准——前端拿当前页长度猜 total
 * 只在「最后一页」正确，一旦有并发写入就错。
 */
async function loadAudits(target: number) {
  const page = Math.max(1, Math.floor(target) || 1)
  auditLoading.value = true
  try {
    const res = await request<{ data: AdminAuditRow[]; page?: { page: number; total: number; totalPages: number; hasMore: boolean } }>(
      `/api/admin/audit?page=${page}&pageSize=${AUDIT_PAGE_SIZE}`
    )
    audits.value = res.data ?? []
    auditPage.value = res.page?.page ?? page
    auditTotal.value = res.page?.total ?? audits.value.length
    auditTotalPages.value = res.page?.totalPages ?? 1
    auditHasMore.value = Boolean(res.page?.hasMore)
    // 越界页（记录被删/数据变少）：回退到最后一页重拉，避免停在空白页
    if (!audits.value.length && auditTotal.value > 0 && page > 1) {
      await loadAudits(auditTotalPages.value)
    }
  } catch (e: any) {
    MessagePlugin.error(e?.message || '加载审计记录失败')
  } finally {
    auditLoading.value = false
  }
}

/**
 * 是否当前登录用户本人。服务端本来就拒绝「停用自己的账号」（返回 403），
 * 前端先用 currentUser.userId 把按钮禁掉：省掉一次注定失败的请求，更避免管理员手滑把自己锁在外面。
 */
function isSelf(row: AdminUserRow): boolean {
  return Boolean(currentUser.value && currentUser.value.userId === row.id)
}

/**
 * 停用 / 启用一个用户。确认环节由模板里的 t-popconfirm 承担（状态变更影响别人能否登录，先问一句）。
 * 成功后重拉整页：列表里的 disabled 状态以服务端为准，不靠本地改一个字段假装成功。
 */
async function toggleStatus(row: AdminUserRow) {
  if (isSelf(row)) return // 双保险：即便绕过禁用态也不对自己发 PATCH
  const disabled = !row.disabled // 当前停用 → 改成启用；当前正常 → 改成停用
  try {
    await request(`/api/admin/users/${encodeURIComponent(row.id)}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ disabled })
    })
    MessagePlugin.success(disabled ? '已停用该用户' : '已启用该用户')
    await load()
  } catch (e: any) {
    MessagePlugin.error(e?.message || '操作失败')
  }
}

/** 改角色前的前端拦截：不能改自己、不能把最后一个 admin 降权（与服务端三道防自锁对齐）。 */
function canChangeRole(row: AdminUserRow): boolean {
  if (isSelf(row)) return false
  return !(row.role === 'admin' && adminCount.value <= 1)
}

/** 提权 / 降权。真正的权限判断仍由服务端 requireAdmin + 白名单拦截，这里只做体验。 */
async function changeRole(row: AdminUserRow) {
  if (!canChangeRole(row)) return
  const role = row.role === 'admin' ? 'user' : 'admin'
  try {
    await request(`/api/admin/users/${encodeURIComponent(row.id)}/role`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role })
    })
    MessagePlugin.success(role === 'admin' ? '已提权为管理员' : '已降为普通用户')
    await load()
  } catch (e: any) {
    MessagePlugin.error(e?.message || '修改角色失败')
  }
}

onMounted(load)

defineExpose({ load })
</script>

<template>
  <div class="admin-panel">
    <!-- 块一：用户列表（含角色标签与用量）。分库方案下这里只显示当前租户的成员 -->
    <h4 class="admin-panel__title">用户（{{ users.length }}）</h4>
    <p class="admin-panel__scope">当前租户：{{ tenantLabel }} · 管理员 {{ adminCount }} 人</p>
    <t-table :data="users" :columns="userColumns" :loading="loading" row-key="id" size="small"
      :bordered="false" :scroll="{ x: 760 }">
      <template #roleCell="{ row }">
        <t-tag :theme="row.role === 'admin' ? 'danger' : 'default'" variant="light">
          {{ row.role === 'admin' ? '管理员' : '用户' }}
        </t-tag>
      </template>
      <template #createdAtCell="{ row }">{{ fmt(row.createdAt) }}</template>
      <!-- 状态列：一眼看出谁被停用了，避免只靠操作按钮的文字猜当前状态 -->
      <template #statusCell="{ row }">
        <t-tag :theme="row.disabled ? 'danger' : 'success'" variant="light">
          {{ row.disabled ? '已停用' : '正常' }}
        </t-tag>
      </template>
      <!-- 操作列：提权/降权、停用/启用都要二次确认；本人与最后一个 admin 的按钮禁用 -->
      <template #opCell="{ row }">
        <span class="admin-panel__ops">
          <t-popconfirm
            :content="row.role === 'admin' ? '确认把该用户降为普通用户？' : '确认把该用户提权为管理员？'"
            theme="warning"
            @confirm="changeRole(row)"
          >
            <t-link
              theme="primary"
              hover="color"
              :disabled="!canChangeRole(row)"
            >{{ isSelf(row) ? '本人' : !canChangeRole(row) ? '唯一管理员' : row.role === 'admin' ? '降权' : '提权' }}</t-link>
          </t-popconfirm>
          <t-popconfirm
            :content="row.disabled ? '确认启用该用户？' : '停用后该用户将无法登录和调用接口，确认停用？'"
            theme="danger"
            @confirm="toggleStatus(row)"
          >
            <t-link
              :theme="row.disabled ? 'primary' : 'danger'"
              hover="color"
              :disabled="isSelf(row)"
            >{{ isSelf(row) ? '本人' : row.disabled ? '启用' : '停用' }}</t-link>
          </t-popconfirm>
        </span>
      </template>
    </t-table>

    <!-- 块二：全局用量（总账 + 按模型拆分） -->
    <h4 class="admin-panel__title">全局用量</h4>
    <div v-if="usageTotals" class="admin-panel__stats">
      <div class="admin-panel__stat"><span class="admin-panel__num">{{ usageTotals.runs }}</span>轮</div>
      <div class="admin-panel__stat"><span class="admin-panel__num">{{ usageTotals.inputTokens.toLocaleString() }}</span>输入 token</div>
      <div class="admin-panel__stat"><span class="admin-panel__num">{{ usageTotals.outputTokens.toLocaleString() }}</span>输出 token</div>
    </div>
    <t-table :data="usageByModel" :columns="usageColumns" row-key="model" size="small" :bordered="false"
      :scroll="{ x: 480 }" />

    <!-- 块三：上下文裁剪降级评测（Phase 3）。口径写在界面上，避免被当成泛化准确率 -->
    <h4 class="admin-panel__title">裁剪降级评测</h4>
    <p class="admin-panel__scope">32 条行为 Golden Set · 定向事故形态（早期事实 + 低分 RAG），非泛化准确率</p>
    <t-button size="small" :loading="fallbackLoading" @click="runFallbackEval">运行 A/B 评测</t-button>
    <div v-if="fallbackReport" class="admin-panel__eval">
      <div>旧一级 shift：<b>{{ fallbackReport.summary.baselineRate }}%</b></div>
      <div>新四级优先级：<b>{{ fallbackReport.summary.candidateRate }}%</b></div>
      <div>提升：{{ fallbackReport.summary.delta >= 0 ? '+' : '' }}{{ fallbackReport.summary.delta }} 个百分点</div>
      <div class="admin-panel__eval-metric">指标：{{ fallbackReport.metric }}</div>
    </div>

    <!-- 块四：全局审计（服务端分页，含全部用户） -->
    <div class="admin-panel__head">
      <h4 class="admin-panel__title">全局审计（共 {{ auditTotal }} 条）</h4>
      <!-- 分页条：只有一页时整条不渲染，免得占位置又没东西点 -->
      <div v-if="auditTotalPages > 1" class="admin-panel__pager">
        <t-button variant="text" size="small" :disabled="auditPage <= 1 || auditLoading" @click="loadAudits(auditPage - 1)">上一页</t-button>
        <span class="admin-panel__pager-info">第 {{ auditPage }} / {{ auditTotalPages }} 页</span>
        <t-button variant="text" size="small" :disabled="!auditHasMore || auditLoading" @click="loadAudits(auditPage + 1)">下一页</t-button>
      </div>
    </div>
    <t-table :data="audits" :columns="auditColumns" :loading="auditLoading" row-key="id" size="small"
      :bordered="false" max-height="260" :scroll="{ x: 630 }">
      <template #auditTimeCell="{ row }">{{ fmt(row.createdAt) }}</template>
      <template #detailCell="{ row }">
        <span class="admin-panel__detail" :title="detailText(row.detail)">{{ detailText(row.detail) }}</span>
      </template>
    </t-table>
    <div v-if="auditTotalPages > 1" class="admin-panel__pager admin-panel__pager--foot">
      <t-button variant="text" size="small" :disabled="auditPage <= 1 || auditLoading" @click="loadAudits(auditPage - 1)">上一页</t-button>
      <span class="admin-panel__pager-info">第 {{ auditPage }} / {{ auditTotalPages }} 页 · 每页 {{ AUDIT_PAGE_SIZE }} 条</span>
      <t-button variant="text" size="small" :disabled="!auditHasMore || auditLoading" @click="loadAudits(auditPage + 1)">下一页</t-button>
    </div>
  </div>
</template>

<style scoped>
.admin-panel__title {
  margin: var(--td-comp-margin-l) 0 var(--td-comp-margin-s);
  font-size: var(--td-font-size-title-small);
  color: var(--td-text-color-primary);
}
.admin-panel__title:first-child {
  margin-top: 0;
}
.admin-panel__scope {
  margin: 0 0 var(--td-comp-margin-s);
  font-size: 12px;
  color: var(--td-text-color-secondary);
}
.admin-panel__eval {
  margin: var(--td-comp-margin-s) 0;
  padding: var(--td-comp-paddingTB-s) var(--td-comp-paddingLR-m);
  background: var(--td-bg-color-secondarycontainer);
  border-radius: var(--td-radius-medium);
  font-size: 12px;
  line-height: 1.9;
}
.admin-panel__eval-metric {
  color: var(--td-text-color-secondary);
}
.admin-panel__ops {
  display: inline-flex;
  align-items: center;
  gap: 12px;
}
.admin-panel__stats {
  display: flex;
  gap: var(--td-comp-margin-xl);
  margin-bottom: var(--td-comp-margin-s);
  padding: var(--td-comp-paddingTB-s) var(--td-comp-paddingLR-m);
  background: var(--td-bg-color-secondarycontainer);
  border-radius: var(--td-radius-medium);
}
.admin-panel__num {
  font-size: var(--td-font-size-title-medium);
  font-weight: 600;
  margin-right: 4px;
  color: var(--td-brand-color);
}
.admin-panel__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--td-comp-margin-m);
}
.admin-panel__pager {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
/* 底部那条与表格贴紧，标题旁那条跟标题同基线 */
.admin-panel__pager--foot {
  justify-content: flex-end;
  margin-top: var(--td-comp-margin-xs);
}
.admin-panel__pager-info {
  font-size: 12px;
  color: var(--td-text-color-secondary);
  white-space: nowrap;
}
.admin-panel__detail {
  display: inline-block;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
  color: var(--td-text-color-secondary);
}
</style>
