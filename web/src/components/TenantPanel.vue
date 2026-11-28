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
      <t-button theme="primary" @click="openCreate">开通租户</t-button>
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
  limits?: { dailyTokens?: number }
}

const tenants = ref<TenantRecord[]>([])
const loading = ref(false)
const saving = ref(false)

const columns: PrimaryTableCol<TenantRecord>[] = [
  { colKey: 'id', title: '租户 ID', width: 160, fixed: 'left' },
  { colKey: 'name', title: '名称', width: 160 },
  { colKey: 'status', title: '状态', width: 90, cell: 'statusCell' },
  { colKey: 'hasInvite', title: '注册门槛', width: 110, cell: 'inviteCell' },
  { colKey: 'limits', title: '每日 token 限额', width: 150, cell: 'limitCell' },
  { colKey: 'createdAt', title: '开通时间', width: 170, cell: 'createdCell' },
  { colKey: 'op', title: '操作', width: 180, cell: 'opCell' }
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
}
</style>
