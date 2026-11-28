<template>
  <div class="tenant-panel">
    <div class="tenant-panel__header">
      <div>
        <h3 class="tenant-panel__title">平台租户管理</h3>
        <p class="tenant-panel__desc">
          这里管的是<b>全部租户</b>（开通 / 停用 / 套餐限额），不是当前租户自己的成员——
          成员管理在左侧「成员管理」。只有默认租户的 admin 能进本页。
        </p>
      </div>
      <div class="tenant-panel__actions">
        <t-button theme="default" @click="openUsageOverview">用量报表</t-button>
        <t-button theme="primary" @click="openCreate">开通租户</t-button>
      </div>
    </div>

    <t-table
      :data="tenants"
      :columns="columns"
      :loading="loading"
      row-key="id"
      size="small"
      :bordered="false"
    >
      <template #empty><span class="tenant-panel__empty">还没有租户，点右上角「开通租户」</span></template>
      <template #statusCell="{ row }">
        <t-tag :theme="row.status === 'active' ? 'success' : 'danger'" variant="light">
          {{ row.status === 'active' ? '启用' : '已停用' }}
        </t-tag>
      </template>
      <template #inviteCell="{ row }">
        <t-tag v-if="row.hasInvite" theme="warning" variant="light">邀请码</t-tag>
        <t-tag v-else theme="default" variant="light">开放注册</t-tag>
      </template>
      <template #limitCell="{ row }">
        {{ row.limits?.dailyTokens ? row.limits.dailyTokens.toLocaleString() + ' / 日' : '不限' }}
      </template>
      <template #keyCell="{ row }">
        <t-tag v-if="row.hasProviderKey" theme="success" variant="light">自带 Key</t-tag>
        <t-tag v-else theme="default" variant="light">平台 Key</t-tag>
      </template>
      <template #createdCell="{ row }">{{ fmt(row.createdAt) }}</template>
      <template #opCell="{ row }">
        <span class="tenant-panel__ops">
          <t-popconfirm
            :content="row.status === 'active' ? '停用后该租户所有用户无法登录和调用，确认？' : '确认恢复该租户？'"
            :theme="row.status === 'active' ? 'danger' : 'warning'"
            @confirm="toggleStatus(row)"
          >
            <t-link :theme="row.status === 'active' ? 'danger' : 'primary'" hover="color">
              {{ row.status === 'active' ? '停用' : '启用' }}
            </t-link>
          </t-popconfirm>
          <t-link theme="primary" hover="color" @click="openInvite(row)">邀请码</t-link>
          <t-link theme="primary" hover="color" @click="openLimits(row)">限额</t-link>
          <t-link theme="primary" hover="color" @click="openModels(row)">模型</t-link>
          <t-link theme="primary" hover="color" @click="openKey(row)">Key</t-link>
          <t-dropdown :options="rowMenu(row)" @click="(item: any) => onRowMenu(item, row)">
            <t-link theme="default" hover="color">更多</t-link>
          </t-dropdown>
        </span>
      </template>
    </t-table>

    <!-- 开通租户：邀请码留空则开放注册（本地开发够用）；生产建议必填 -->
    <t-dialog v-model:visible="createVisible" header="开通租户" :confirm-btn="{ content: '开通', loading: saving }" @confirm="submitCreate">
      <div class="tenant-panel__form">
        <t-form label-align="top">
          <t-form-item label="租户 ID（小写字母/数字/中划线，将用作子域名）">
            <t-input v-model="form.id" placeholder="例如 acme" />
          </t-form-item>
          <t-form-item label="租户名称">
            <t-input v-model="form.name" placeholder="例如 Acme 公司" />
          </t-form-item>
          <t-form-item label="邀请码（留空 = 开放注册；生产建议必填防抢注）">
            <t-input v-model="form.inviteCode" placeholder="至少 8 位，只显示一次" />
          </t-form-item>
        </t-form>
      </div>
    </t-dialog>

    <!-- 一次性明文展示：注册表里存的是 scrypt 哈希，关掉就再也看不到 -->
    <t-dialog v-model:visible="codeVisible" header="邀请码已生效（仅显示一次）" :footer="false">
      <p class="tenant-panel__code">{{ shownCode }}</p>
      <p class="tenant-panel__hint">请立即复制并交付客户。丢失只能重新轮换，旧码随之失效。</p>
    </t-dialog>

    <!-- 轮换 / 清除邀请码 -->
    <t-dialog
      v-model:visible="inviteVisible"
      header="轮换邀请码"
      :confirm-btn="{ content: '保存', loading: saving }"
      @confirm="submitInvite"
    >
      <t-form label-align="top">
        <t-form-item label="新邀请码（留空 = 清除，恢复开放注册）">
          <t-input v-model="inviteCode" placeholder="至少 8 位" />
        </t-form-item>
        <t-form-item>
          <t-button variant="text" @click="inviteCode = randomCode()">随机生成</t-button>
        </t-form-item>
      </t-form>
    </t-dialog>

    <!-- 租户级每日 Token 限额（套餐层） -->
    <t-dialog
      v-model:visible="limitVisible"
      header="每日 Token 限额（租户总额）"
      :confirm-btn="{ content: '保存', loading: saving }"
      @confirm="submitLimits"
    >
      <t-form label-align="top">
        <t-form-item label="该租户全体用户共享的每日 token 上限">
          <t-input-number v-model="limitValue" :min="0" :step="10000" style="width: 220px" />
        </t-form-item>
        <p class="tenant-panel__hint">0 = 不限制。超限后该租户所有用户的对话请求返回 429，次日 0 点恢复。</p>
      </t-form>
    </t-dialog>

    <!-- 全租户用量总览（平台报表） -->
    <t-dialog v-model:visible="usageOverviewVisible" header="租户用量报表" :footer="false" width="860px">
      <div class="tenant-panel__report">
        <p class="tenant-panel__hint">
          统计各租户库 model_usage 的真实用量（服务端口径）。分库后账本天然隔离，平台侧逐库聚合，账永远对得上。
        </p>
        <t-table
          :data="usageRows"
          :columns="usageColumns"
          :loading="usageLoading"
          row-key="tenantId"
          size="small"
          :bordered="false"
        >
          <template #opsUsageCell="{ row }">
            <t-link theme="primary" hover="color" @click="openUsageDetail(row.tenantId)">明细</t-link>
            <t-link v-if="row.tenantId !== 'default'" theme="primary" hover="color" style="margin-left: 12px" @click="exportTenant(row.tenantId)">导出</t-link>
          </template>
          <template #empty><span class="tenant-panel__empty">暂无数据</span></template>
        </t-table>
      </div>
    </t-dialog>

    <!-- 单租户用量明细：按模型 / 按天 -->
    <t-dialog v-model:visible="usageDetailVisible" :header="`用量明细 — ${usageDetailTenant}`" :footer="false" width="640px">
      <t-loading :loading="usageLoading">
        <h4 class="tenant-panel__sub">按模型</h4>
        <t-table :data="usageDetail.byModel" :columns="detailColumns" row-key="model" size="small" :bordered="false" />
        <h4 class="tenant-panel__sub">按天</h4>
        <t-table :data="usageDetail.byDay" :columns="dayColumns" row-key="day" size="small" :bordered="false" />
      </t-loading>
    </t-dialog>

    <!-- 模型白名单（套餐）：留空 = 全部可选 -->
    <t-dialog
      v-model:visible="modelsVisible"
      header="模型白名单（套餐）"
      :confirm-btn="{ content: '保存', loading: saving }"
      @confirm="submitModels"
    >
      <t-form label-align="top">
        <t-form-item label="勾选该租户可用的模型；全部不勾 = 不限制">
          <t-checkbox-group v-model="modelsSelected">
            <t-checkbox v-for="m in allModels" :key="m.id" :value="m.id" :label="`${m.label}（${m.id}）`" />
          </t-checkbox-group>
        </t-form-item>
        <p class="tenant-panel__hint">白名单在服务端 /agui、/v1 入口强制校验，前端下拉只是同步隐藏未开通的选项。</p>
      </t-form>
    </t-dialog>

    <!-- 自带 LLM Key（BYOK）：加密存储，只写不读 -->
    <t-dialog
      v-model:visible="keyVisible"
      header="自带模型 Key（BYOK）"
      :confirm-btn="{ content: '保存', loading: saving }"
      @confirm="submitKey"
    >
      <t-form label-align="top">
        <t-form-item :label="keyTarget?.hasProviderKey ? '已配置客户自己的 Key。输入新值覆盖，留空清除' : '客户的 DeepSeek API Key（sk- 开头），留空 = 用平台自己的 Key 计费'">
          <t-input v-model="keyValue" type="password" placeholder="sk-..." />
        </t-form-item>
        <p class="tenant-panel__hint">Key 用 AES-256-GCM 加密后落注册表，接口和列表只回「是否已配置」，永远不回 Key 本身。</p>
      </t-form>
    </t-dialog>

    <!-- 删除租户：输入租户 ID 逐字确认 -->
    <t-dialog
      v-model:visible="deleteVisible"
      header="删除租户（高危）"
      :confirm-btn="{ content: '确认删除', loading: saving, disabled: deleteConfirm !== deleteTarget?.id }"
      theme="danger"
      @confirm="submitDelete"
    >
      <p class="tenant-panel__hint" style="margin-bottom: 12px">
        删除后该租户<b>所有用户立即无法登录</b>，注册表记录移除，库文件归档为 .deleted- 目录（不立即物理删除）。
        归档目录由运维定期清理。此操作不可撤销，请先「导出」留底。
      </p>
      <t-form label-align="top">
        <t-form-item :label="`请输入租户 ID「${deleteTarget?.id}」逐字确认`">
          <t-input v-model="deleteConfirm" :placeholder="deleteTarget?.id" />
        </t-form-item>
      </t-form>
    </t-dialog>
  </div>
</template>

<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { MessagePlugin } from 'tdesign-vue-next'
import type { PrimaryTableCol } from 'tdesign-vue-next'
import { authHeaders, clearAuth } from '../api/auth'

// 统一请求封装（与 AdminPanel 同一套约定）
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

interface TenantRecord {
  id: string
  name: string
  status: 'active' | 'disabled'
  createdAt: number
  hasInvite: boolean
  hasProviderKey?: boolean
  limits?: { dailyTokens?: number }
  allowedModels?: string[]
}

interface ModelItem { id: string; label: string; description?: string }
interface UsageRow {
  tenantId: string; name?: string; status?: string; error?: string
  tokens: number; runs: number; todayTokens: number
  byModel: { model: string; runs: number; tokens: number }[]
  byDay: { day: string; tokens: number; runs: number }[]
}

const tenants = ref<TenantRecord[]>([])
const loading = ref(false)
const saving = ref(false)

const columns: PrimaryTableCol<TenantRecord>[] = [
  { colKey: 'id', title: '租户 ID', width: 150, fixed: 'left' },
  { colKey: 'name', title: '名称', width: 130 },
  { colKey: 'status', title: '状态', width: 80, cell: 'statusCell' },
  { colKey: 'hasInvite', title: '注册门槛', width: 96, cell: 'inviteCell' },
  { colKey: 'limits', title: '每日 token 限额', width: 130, cell: 'limitCell' },
  { colKey: 'hasProviderKey', title: '计费方式', width: 96, cell: 'keyCell' },
  { colKey: 'createdAt', title: '开通时间', width: 160, cell: 'createdCell' },
  { colKey: 'op', title: '操作', width: 300, cell: 'opCell' }
]

function fmt(ts: number): string {
  return new Date(ts).toLocaleString()
}

function randomCode(): string {
  const bytes = new Uint8Array(9)
  crypto.getRandomValues(bytes)
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

async function load() {
  loading.value = true
  try {
    const data = await request<{ data: TenantRecord[] }>('/api/admin/tenants')
    tenants.value = data.data
  } catch (e) {
    MessagePlugin.error(e instanceof Error ? e.message : '加载租户列表失败')
  } finally {
    loading.value = false
  }
}

// ===== 开通租户 =====
const createVisible = ref(false)
const form = ref({ id: '', name: '', inviteCode: '' })
const codeVisible = ref(false)
const shownCode = ref('')

function openCreate() {
  form.value = { id: '', name: '', inviteCode: '' }
  createVisible.value = true
}

async function submitCreate() {
  if (!form.value.id.trim()) {
    MessagePlugin.warning('租户 ID 不能为空')
    return
  }
  saving.value = true
  try {
    const data = await request<{ ok: boolean; tenant: TenantRecord; inviteCode: string | null; note?: string }>(
      '/api/admin/tenants',
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(form.value) }
    )
    createVisible.value = false
    await load()
    if (data.inviteCode) {
      shownCode.value = data.inviteCode
      codeVisible.value = true
    } else if (data.note) {
      MessagePlugin.warning(data.note)
    } else {
      MessagePlugin.success('租户已开通')
    }
  } catch (e) {
    MessagePlugin.error(e instanceof Error ? e.message : '开通失败')
  } finally {
    saving.value = false
  }
}

// ===== 停用 / 启用 =====
async function toggleStatus(row: TenantRecord) {
  const status = row.status === 'active' ? 'disabled' : 'active'
  try {
    await request(`/api/admin/tenants/${row.id}/status`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status })
    })
    MessagePlugin.success(status === 'disabled' ? '已停用' : '已启用')
    await load()
  } catch (e) {
    MessagePlugin.error(e instanceof Error ? e.message : '操作失败')
  }
}

// ===== 邀请码轮换 =====
const inviteVisible = ref(false)
const inviteCode = ref('')
const inviteTarget = ref<TenantRecord | null>(null)

function openInvite(row: TenantRecord) {
  inviteTarget.value = row
  inviteCode.value = ''
  inviteVisible.value = true
}

async function submitInvite() {
  if (!inviteTarget.value) return
  saving.value = true
  try {
    const data = await request<{ tenant: TenantRecord; inviteCode: string | null }>(
      `/api/admin/tenants/${inviteTarget.value.id}/invite`,
      { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ inviteCode: inviteCode.value.trim() }) }
    )
    inviteVisible.value = false
    await load()
    if (data.inviteCode) {
      shownCode.value = data.inviteCode
      codeVisible.value = true
    } else {
      MessagePlugin.success('邀请码已清除，该租户恢复开放注册')
    }
  } catch (e) {
    MessagePlugin.error(e instanceof Error ? e.message : '操作失败')
  } finally {
    saving.value = false
  }
}

// ===== 限额设置 =====
const limitVisible = ref(false)
const limitValue = ref(0)
const limitTarget = ref<TenantRecord | null>(null)

function openLimits(row: TenantRecord) {
  limitTarget.value = row
  limitValue.value = row.limits?.dailyTokens ?? 0
  limitVisible.value = true
}

async function submitLimits() {
  if (!limitTarget.value) return
  saving.value = true
  try {
    await request(`/api/admin/tenants/${limitTarget.value.id}/limits`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ dailyTokens: limitValue.value })
    })
    limitVisible.value = false
    await load()
    MessagePlugin.success(limitValue.value > 0 ? '限额已更新' : '已改为不限制')
  } catch (e) {
    MessagePlugin.error(e instanceof Error ? e.message : '操作失败')
  } finally {
    saving.value = false
  }
}

// ===== 用量报表（总览 + 明细 + 导出）=====
const usageOverviewVisible = ref(false)
const usageDetailVisible = ref(false)
const usageLoading = ref(false)
const usageRows = ref<UsageRow[]>([])
const usageDetailTenant = ref('')
const usageDetail = ref<UsageRow>({ tenantId: '', tokens: 0, runs: 0, todayTokens: 0, byModel: [], byDay: [] })

const usageColumns: PrimaryTableCol<UsageRow>[] = [
  { colKey: 'tenantId', title: '租户', width: 150, fixed: 'left' },
  { colKey: 'name', title: '名称', width: 140 },
  {
    colKey: 'todayTokens', title: '今日 token', width: 110,
    cell: (_h: any, { row }: any) => (row.todayTokens ?? 0).toLocaleString()
  },
  {
    colKey: 'tokens', title: '近 7 日 token', width: 120,
    cell: (_h: any, { row }: any) => (row.tokens ?? 0).toLocaleString()
  },
  { colKey: 'runs', title: '轮次', width: 80 },
  { colKey: 'ops', title: '操作', width: 130, cell: 'opsUsageCell' }
]

const detailColumns: PrimaryTableCol<{ model: string; runs: number; tokens: number }>[] = [
  { colKey: 'model', title: '模型' },
  { colKey: 'runs', title: '轮次', width: 90 },
  { colKey: 'tokens', title: 'token', width: 130, cell: (_h: any, { row }: any) => row.tokens.toLocaleString() }
]

const dayColumns: PrimaryTableCol<{ day: string; runs: number; tokens: number }>[] = [
  { colKey: 'day', title: '日期' },
  { colKey: 'runs', title: '轮次', width: 90 },
  { colKey: 'tokens', title: 'token', width: 130, cell: (_h: any, { row }: any) => row.tokens.toLocaleString() }
]

async function openUsageOverview() {
  usageOverviewVisible.value = true
  usageLoading.value = true
  try {
    const data = await request<{ data: UsageRow[] }>('/api/admin/tenants/usage?days=7')
    usageRows.value = data.data
  } catch (e) {
    MessagePlugin.error(e instanceof Error ? e.message : '加载用量失败')
  } finally {
    usageLoading.value = false
  }
}

async function openUsageDetail(tenantId: string) {
  usageDetailTenant.value = tenantId
  usageDetailVisible.value = true
  usageLoading.value = true
  try {
    const data = await request<UsageRow>(`/api/admin/tenants/${tenantId}/usage?days=7`)
    usageDetail.value = data
  } catch (e) {
    MessagePlugin.error(e instanceof Error ? e.message : '加载明细失败')
  } finally {
    usageLoading.value = false
  }
}

/** 导出租户库快照：带登录头 fetch blob，浏览器侧触发下载（不能直接 window.open，会丢鉴权头） */
async function exportTenant(tenantId: string) {
  try {
    const res = await fetch(`/api/admin/tenants/${tenantId}/export`, { headers: authHeaders() })
    if (!res.ok) throw new Error(`导出失败（${res.status}）`)
    const blob = await res.blob()
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `tenant-${tenantId}-${new Date().toISOString().slice(0, 10)}.db`
    a.click()
    URL.revokeObjectURL(url)
    MessagePlugin.success('快照已开始下载')
  } catch (e) {
    MessagePlugin.error(e instanceof Error ? e.message : '导出失败')
  }
}

// ===== 模型白名单 =====
const modelsVisible = ref(false)
const modelsTarget = ref<TenantRecord | null>(null)
const modelsSelected = ref<string[]>([])
const allModels = ref<ModelItem[]>([])

async function openModels(row: TenantRecord) {
  modelsTarget.value = row
  modelsSelected.value = [...(row.allowedModels || [])]
  modelsVisible.value = true
  if (!allModels.value.length) {
    try {
      const data = await request<{ data: ModelItem[] }>('/api/models')
      allModels.value = data.data
    } catch { /* 拉不到就用当前值，不影响保存 */ }
  }
}

async function submitModels() {
  if (!modelsTarget.value) return
  saving.value = true
  try {
    await request(`/api/admin/tenants/${modelsTarget.value.id}/models`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ allowedModels: modelsSelected.value })
    })
    modelsVisible.value = false
    await load()
    MessagePlugin.success(modelsSelected.value.length ? `白名单已更新（${modelsSelected.value.length} 个模型）` : '已改为不限制')
  } catch (e) {
    MessagePlugin.error(e instanceof Error ? e.message : '保存失败')
  } finally {
    saving.value = false
  }
}

// ===== 自带 Key（BYOK）=====
const keyVisible = ref(false)
const keyTarget = ref<TenantRecord | null>(null)
const keyValue = ref('')

function openKey(row: TenantRecord) {
  keyTarget.value = row
  keyValue.value = ''
  keyVisible.value = true
}

async function submitKey() {
  if (!keyTarget.value) return
  saving.value = true
  try {
    await request(`/api/admin/tenants/${keyTarget.value.id}/provider-key`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ apiKey: keyValue.value.trim() })
    })
    keyVisible.value = false
    await load()
    MessagePlugin.success(keyValue.value.trim() ? '已启用客户自带 Key 计费' : '已清除，恢复平台 Key 计费')
  } catch (e) {
    MessagePlugin.error(e instanceof Error ? e.message : '保存失败')
  } finally {
    saving.value = false
  }
}

// ===== 删除租户 =====
const deleteVisible = ref(false)
const deleteTarget = ref<TenantRecord | null>(null)
const deleteConfirm = ref('')

function openDelete(row: TenantRecord) {
  deleteTarget.value = row
  deleteConfirm.value = ''
  deleteVisible.value = true
}

async function submitDelete() {
  if (!deleteTarget.value || deleteConfirm.value !== deleteTarget.value.id) return
  saving.value = true
  try {
    await request<{ archived: string | null }>(`/api/admin/tenants/${deleteTarget.value.id}`, {
      method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirm: deleteTarget.value.id })
    })
    deleteVisible.value = false
    await load()
    MessagePlugin.success('租户已删除，库文件已归档')
  } catch (e) {
    MessagePlugin.error(e instanceof Error ? e.message : '删除失败')
  } finally {
    saving.value = false
  }
}

// ===== 行内「更多」下拉 =====
function rowMenu(row: TenantRecord) {
  return [
    { content: '用量明细', value: 'usage' },
    { content: '导出数据', value: 'export' },
    { content: '删除租户', value: 'delete', theme: 'error' }
  ].map(item => ({ ...item, disabled: item.value === 'delete' && row.id === 'default' }))
}

function onRowMenu(item: { value: string | number }, row: TenantRecord) {
  if (item.value === 'usage') openUsageDetail(row.id)
  else if (item.value === 'export') exportTenant(row.id)
  else if (item.value === 'delete') openDelete(row)
}

onMounted(load)
</script>

<style scoped lang="scss">
.tenant-panel {
  background: var(--td-bg-color-container);
  border-radius: var(--td-radius-large);
  padding: 24px;

  &__header {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    margin-bottom: 16px;
    gap: 16px;
  }

  &__title {
    margin: 0 0 4px;
    font-size: 16px;
    font-weight: 600;
    color: var(--td-text-color-primary);
  }

  &__desc {
    margin: 0;
    font-size: 12px;
    color: var(--td-text-color-secondary);
    max-width: 560px;
    line-height: 1.6;
  }

  &__ops {
    display: inline-flex;
    gap: 12px;
    align-items: center;
  }

  &__empty {
    color: var(--td-text-color-placeholder);
    font-size: 13px;
  }

  &__form {
    padding-top: 4px;
  }

  &__code {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 18px;
    letter-spacing: 1px;
    background: var(--td-bg-color-secondarycontainer);
    padding: 12px 16px;
    border-radius: var(--td-radius-medium);
    user-select: all;
    margin: 0 0 8px;
    word-break: break-all;
  }

  &__hint {
    font-size: 12px;
    color: var(--td-text-color-placeholder);
    margin: 0;
    line-height: 1.6;
  }

  &__actions {
    display: inline-flex;
    gap: 8px;
    align-items: center;
    flex-shrink: 0;
  }

  &__report {
    .tenant-panel__hint { margin-bottom: 12px; }
  }

  &__sub {
    margin: 12px 0 8px;
    font-size: 13px;
    font-weight: 600;
    color: var(--td-text-color-primary);
  }
}
</style>
