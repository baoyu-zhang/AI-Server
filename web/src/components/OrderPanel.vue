<template>
  <!--
    订单面板：知识库里的订单 + 金额 + 状态 + 最近风险评估。

    与候选人面板是场景对偶：结构一致，只是业务字段换了（订单标识、金额、客户等级、
    风险等级而不是匹配度分数）。两个面板并存是有意的——这说明「业务面板」是场景的
    皮肤，底座提供的是插槽。

    为什么金额要显眼：订单场景里金额是最重要的量化信号，
    排障时第一眼就要看清「这单多少钱、风险多高」。
  -->
  <div class="order-panel">
    <div class="order-panel__head">
      <div class="order-panel__title">
        <CartIcon class="order-panel__title-icon" />
        <span>订单</span>
        <span class="order-panel__count">{{ orders.length }}</span>
      </div>
      <t-button variant="text" shape="square" size="small" :loading="loading" title="刷新列表" @click="load">
        <RefreshIcon />
      </t-button>
    </div>

    <!-- 按状态筛选：状态是这张表唯一值得天天用的筛选维度 -->
    <div class="order-filter">
      <t-select v-model="statusFilter" :options="statusFilterOptions" size="small" :popup-props="{ attach: 'body' }" />
    </div>

    <div class="order-list">
      <div v-if="loading" class="order-empty"><t-loading size="small" /></div>
      <template v-else>
        <div v-if="!visibleOrders.length" class="order-empty">
          {{ orders.length ? '该状态下没有订单' : '还没有订单，先在「文档」页上传订单材料并填写订单标识' }}
        </div>
        <div v-for="item in visibleOrders" :key="item.orderId" class="order-card">
          <!-- 第一行：订单名 + 状态。状态用颜色区分，扫一眼就知道卡在哪一步 -->
          <button type="button" class="order-card__top" @click="toggle(item.orderId)">
            <span class="order-card__name" :title="item.name">{{ item.name }}</span>
            <t-tag size="small" variant="light" :theme="statusTheme(item.status)">{{ item.status }}</t-tag>
          </button>

          <!-- 第二行：金额与客户等级。这两个是订单场景特有的结构化字段 -->
          <div class="order-card__meta">
            <code class="order-card__id">{{ item.orderId }}</code>
            <span class="order-card__amount">{{ formatAmount(item.amountCents) }}</span>
            <span v-if="item.customerTier" class="order-card__tier">{{ item.customerTier }}</span>
            <span v-else class="order-card__tier is-empty">未标等级</span>
          </div>

          <!-- 第三行：最近一次风险评估。null 与 0 必须区分开 -->
          <div class="order-card__score">
            <template v-if="item.lastScore !== null && item.lastScore !== undefined">
              <span class="order-card__num" :class="scoreClass(item.lastScore)">{{ item.lastScore }}</span>
              <span class="order-card__verdict">{{ item.riskLevel || item.lastVerdict || '已评估' }}</span>
            </template>
            <span v-else class="order-card__verdict is-empty">未评估</span>
          </div>

          <!-- 展开：只放排查用的信息 -->
          <div v-if="expandedId === item.orderId" class="order-card__detail">
            <div class="order-card__detail-row"><span>文件</span><span :title="item.fileName">{{ item.fileName || '—' }}</span></div>
            <div class="order-card__detail-row"><span>片段</span><span>{{ item.chunkCount }} 段</span></div>
            <div class="order-card__detail-row"><span>更新</span><span>{{ formatTime(item.updatedAt) }}</span></div>
          </div>

          <!-- 操作走对话：改状态要经过审批中断，直接在面板里改等于绕开了确认环节 -->
          <div class="order-card__actions">
            <t-button size="small" variant="outline" :disabled="busy" @click="askAssess(item)">风险评估</t-button>
            <t-dropdown
              :disabled="busy"
              trigger="click"
              @visible-change="(v: boolean) => { if (v) return }"
            >
              <t-button size="small" variant="outline" :disabled="busy">改状态</t-button>
              <t-dropdown-menu>
                <t-dropdown-item
                  v-for="s in statusOptions"
                  :key="s"
                  :disabled="s === item.status"
                  @click="askChangeStatus(item, s)"
                >{{ s }}</t-dropdown-item>
              </t-dropdown-menu>
            </t-dropdown>
          </div>
        </div>
      </template>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { CartIcon, RefreshIcon } from 'tdesign-icons-vue-next'
import { authHeaders, clearAuth } from '../api/auth'
import { branding } from '../config/branding'

// 订单条目：字段名随场景变化（这里是订单场景的 orderId/amountCents/customerTier）
interface OrderItem {
  orderId: string
  name: string
  amountCents: number | null
  customerTier: string
  status: string
  lastScore: number | null
  lastVerdict: string
  riskLevel: string
  fileName: string
  chunkCount: number
  updatedAt?: number
}

// 操作走对话：让上层往对话里发一句话，而不是面板自己发请求。
// 改状态必须走 interrupt 审批，直接调接口等于绕开了确认环节。
const emit = defineEmits<{ ask: [text: string] }>()

const orders = ref<OrderItem[]>([])
const loading = ref(false)
const busy = ref(false)
const statusFilter = ref('')
const expandedId = ref('')

/** 状态枚举：来自服务端（场景自带），前端不硬编码 */
const statusOptions = ref<string[]>([])

const statusFilterOptions = computed(() => [
  { label: '全部状态', value: '' },
  ...statusOptions.value.map(s => ({ label: s, value: s }))
])

const visibleOrders = computed(() => {
  if (!statusFilter.value) return orders.value
  return orders.value.filter(item => item.status === statusFilter.value)
})

/**
 * 金额格式化：后端统一用「分」的整数存，这里转成元显示。
 * null 表示金额没填——要显示成「—」而不是「0.00 元」，
 * 没填金额和零金额是两回事。
 */
function formatAmount(cents: number | null | undefined): string {
  if (cents === null || cents === undefined) return '金额未填'
  return `${(cents / 100).toFixed(2)} 元`
}

function statusTheme(status: string): 'default' | 'warning' | 'success' | 'danger' | 'primary' {
  if (status.includes('拦截') || status.includes('取消')) return 'danger'
  if (status.includes('风控通过') || status.includes('完成')) return 'success'
  if (status.includes('履约')) return 'primary'
  if (status.includes('待') || status.includes('复核')) return 'warning'
  return 'default'
}

/** 分数高=安全（与合同场景一致：100 分=完全正常） */
function scoreClass(score: number): string {
  if (score >= 80) return 'is-good'
  if (score >= 50) return 'is-warn'
  return 'is-bad'
}

function formatTime(ts?: number): string {
  if (!ts) return '—'
  const d = new Date(ts)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

function toggle(id: string) {
  expandedId.value = expandedId.value === id ? '' : id
}

async function request<T>(url: string): Promise<T> {
  const res = await fetch(url, { headers: authHeaders() })
  const data = await res.json().catch(() => ({}))
  if (res.status === 401) {
    clearAuth()
    throw new Error('登录已失效，请刷新页面重新登录')
  }
  if (!res.ok) throw new Error((data as { error?: string }).error || `请求失败（${res.status}）`)
  return data as T
}

async function load() {
  loading.value = true
  try {
    // 接口路径来自后端场景下发，前端不硬编码
    const endpoint = branding.scenario.entityEndpoint
    if (!endpoint) return
    const data = await request<{ data: OrderItem[]; statuses?: string[] }>(endpoint)
    orders.value = data.data || []
    if (Array.isArray(data.statuses) && data.statuses.length) statusOptions.value = data.statuses
  } catch (err) {
    console.error('加载订单列表失败', err)
  } finally {
    loading.value = false
  }
}

function askAssess(item: OrderItem) {
  busy.value = true
  emit('ask', `帮我评估一下订单 ${item.orderId} 的风险，看能不能放行`)
  setTimeout(() => { busy.value = false }, 800)
}

function askChangeStatus(item: OrderItem, status: string) {
  busy.value = true
  emit('ask', `把订单 ${item.orderId} 的状态改成「${status}」`)
  setTimeout(() => { busy.value = false }, 800)
}

onMounted(() => {
  void load()
})

defineExpose({ load })
</script>

<style scoped>
.order-panel { display: flex; flex-direction: column; height: 100%; min-height: 0; }
.order-panel__head { display: flex; align-items: center; justify-content: space-between; padding: 12px 14px 8px; }
.order-panel__title { display: flex; align-items: center; gap: 6px; font-weight: 600; }
.order-panel__title-icon { color: var(--td-brand-color, #0052d9); }
.order-panel__count { color: var(--td-text-color-placeholder, #999); font-size: 12px; font-weight: 400; }
.order-filter { padding: 0 14px 8px; }
.order-list { flex: 1; min-height: 0; overflow-y: auto; padding: 0 14px 14px; }
.order-empty { padding: 32px 0; text-align: center; color: var(--td-text-color-placeholder, #999); font-size: 13px; }
.order-card { border: 1px solid var(--td-component-border-color, #e7e7e7); border-radius: 6px; padding: 10px; margin-bottom: 8px; }
.order-card__top { display: flex; align-items: center; justify-content: space-between; gap: 8px; width: 100%; background: none; border: none; padding: 0; cursor: pointer; text-align: left; }
.order-card__name { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.order-card__meta { display: flex; align-items: center; gap: 8px; margin-top: 6px; flex-wrap: wrap; font-size: 12px; }
.order-card__id { color: var(--td-text-color-placeholder, #999); }
.order-card__amount { font-weight: 600; color: var(--td-brand-color, #0052d9); }
.order-card__tier { color: var(--td-text-color-placeholder, #999); }
.order-card__tier.is-empty { color: var(--td-text-color-placeholder, #bbb); }
.order-card__score { display: flex; align-items: baseline; gap: 6px; margin-top: 6px; font-size: 12px; }
.order-card__num { font-size: 18px; font-weight: 700; }
.order-card__num.is-good { color: var(--td-success-color, #2ba471); }
.order-card__num.is-warn { color: var(--td-warning-color, #e37318); }
.order-card__num.is-bad { color: var(--td-error-color, #d54941); }
.order-card__verdict { color: var(--td-text-color-secondary, #666); }
.order-card__verdict.is-empty { color: var(--td-text-color-placeholder, #bbb); }
.order-card__detail { margin-top: 8px; padding-top: 8px; border-top: 1px dashed var(--td-component-border-color, #e7e7e7); font-size: 12px; }
.order-card__detail-row { display: flex; justify-content: space-between; gap: 12px; padding: 2px 0; color: var(--td-text-color-secondary, #666); }
.order-card__actions { display: flex; gap: 8px; margin-top: 10px; }
</style>
