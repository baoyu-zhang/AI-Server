<template>
  <!-- 候选人面板：知识库里有简历的人 + 状态 + 最近评分 -->
  <div class="cand-panel">
    <div class="cand-panel__head">
      <div class="cand-panel__title">
        <UserIcon class="cand-panel__title-icon" />
        <!-- 第二阶段：标题走术语字典，换行业时这里自动跟着变 -->
        <span>{{ term('candidate') }}</span>
        <span class="cand-panel__count">{{ total }}</span>
      </div>
      <t-button variant="text" shape="square" size="small" :loading="loading" title="刷新列表" @click="load">
        <RefreshIcon />
      </t-button>
    </div>

    <!-- 按状态筛选：状态是这张表唯一值得天天用的筛选维度。筛选条件直接下推到服务端，
         客户端只渲染当页——前端先拉全量再 filter 的写法会让分页失去意义 -->
    <div class="cand-filter">
      <t-select v-model="statusFilter" :options="statusFilterOptions" size="small" :popup-props="{ attach: 'body' }" @change="onFilterChange" />
    </div>

    <div class="cand-list">
      <div v-if="loading" class="cand-empty"><t-loading size="small" /></div>
      <template v-else>
        <div v-if="!visibleCandidates.length" class="cand-empty">
          {{ total ? '该状态下没有候选人' : '还没有候选人，先在「文档」页上传简历并填写候选人标识' }}
        </div>
        <div v-for="item in visibleCandidates" :key="item.candidateId" class="cand-card">
          <!-- 第一行：姓名 + 状态。状态用颜色区分，扫一眼就知道谁卡在哪一步 -->
          <button type="button" class="cand-card__top" @click="toggle(item.candidateId)">
            <span class="cand-card__name" :title="item.name">{{ item.name }}</span>
            <t-tag size="small" variant="light" :theme="statusTheme(item.status)">{{ item.status }}</t-tag>
          </button>

          <!-- 第二行：id 与岗位。id 要露出来，因为对话里让 AI 操作时用的就是这个值 -->
          <div class="cand-card__meta">
            <code class="cand-card__id">{{ item.candidateId }}</code>
            <span v-if="item.jobId" class="cand-card__job">@{{ item.jobId }}</span>
            <span v-else class="cand-card__job is-empty">未指定岗位</span>
          </div>

          <!-- 第三行：最近一次评分。null 与 0 必须区分开，0 分是"评过了很差" -->
          <div class="cand-card__score">
            <template v-if="item.lastScore !== null && item.lastScore !== undefined">
              <span class="cand-card__num" :class="scoreClass(item.lastScore)">{{ item.lastScore }}</span>
              <span class="cand-card__verdict">{{ item.lastVerdict || '已评分' }}</span>
            </template>
            <span v-else class="cand-card__verdict is-empty">未评分</span>
          </div>

          <!-- 展开：只放排查用的信息，不再堆操作 -->
          <div v-if="expandedId === item.candidateId" class="cand-card__detail">
            <div class="cand-card__detail-row"><span>简历</span><span :title="item.fileName">{{ item.fileName || '—' }}</span></div>
            <div class="cand-card__detail-row"><span>片段</span><span>{{ item.chunkCount }} 段</span></div>
            <div class="cand-card__detail-row"><span>更新</span><span>{{ formatTime(item.updatedAt) }}</span></div>
          </div>

          <!-- 操作走对话：改状态要经过审批中断，直接在面板里改等于绕开了确认环节 -->
          <div class="cand-card__actions">
            <t-button size="small" variant="outline" :disabled="busy" @click="askScore(item)">评估匹配度</t-button>
            <t-dropdown
              :options="statusActions"
              trigger="click"
              :disabled="busy"
              @click="onStatusAction(item, $event)"
            >
              <t-button size="small" variant="outline" :disabled="busy">改状态</t-button>
            </t-dropdown>
          </div>
        </div>
      </template>
    </div>

    <!-- 分页条：total > 一页时才出现。页码与「下一页」由服务端的 page 元信息驱动 -->
    <div v-if="totalPages > 1" class="cand-pager">
      <t-button variant="text" size="small" :disabled="page <= 1 || loading" @click="goPage(page - 1)">上一页</t-button>
      <span class="cand-pager__info">第 {{ page }} / {{ totalPages }} 页</span>
      <t-button variant="text" size="small" :disabled="!hasMore || loading" @click="goPage(page + 1)">下一页</t-button>
    </div>

    <div class="cand-panel__foot">共 {{ total }} 人 · 评分与状态由对话中的工具写入</div>

    <!--
      候选人没关联岗位时，让用户当场选一个再评估。
      为什么不在卡片里直接发请求：评分本身要调模型，走对话才能看到工具调用过程与原文依据；
      这里只负责把「候选人 × 岗位」这两个 id 拼成一句话，执行仍然交给对话。
    -->
    <t-dialog
      v-model:visible="jobPickerVisible"
      header="选择评估岗位"
      width="420px"
      :confirm-btn="{ content: '开始评估', theme: 'primary' }"
      @confirm="confirmJob"
    >
      <p class="job-picker__tip">
        候选人 <code>{{ pendingCandidate?.candidateId }}</code> 还没有关联岗位，选一个岗位来评估：
      </p>
      <t-radio-group v-model="pickedJobId" class="job-picker__list">
        <t-radio v-for="job in jobOptions" :key="job.jobId" :value="job.jobId" class="job-picker__item">
          <span class="job-picker__id">{{ job.jobId }}</span>
          <span class="job-picker__file">{{ job.fileName }}</span>
        </t-radio>
      </t-radio-group>
    </t-dialog>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { MessagePlugin } from 'tdesign-vue-next'
import { RefreshIcon, UserIcon } from 'tdesign-icons-vue-next'
import { authHeaders } from '../api/auth'
// 第二阶段：面板标题走术语字典；其余提示语仍用默认 HR 措辞，
// 因为 ask() 拼给模型的是自然语言指令，术语要与后端工具描述一致才不会让模型困惑。
import { term } from '../config/branding'

// 候选人记录：来自 GET /api/candidates（向量库"谁有简历" + JSON 表"状态与分数"合并）
interface CandidateItem {
  candidateId: string
  name: string
  jobId?: string
  status: string
  lastScore?: number | null
  lastVerdict?: string
  fileName?: string
  chunkCount?: number
  updatedAt?: number
}

interface DropdownOption {
  value: string
  content?: string
}

// 岗位清单：来自 GET /api/jobs（向量库里带 jobId 的片段按岗位聚合）
interface JobItem {
  jobId: string
  fileName: string
  chunkCount: number
}

// 操作交给对话去执行：面板只负责"发起意图"，真正改状态要经过审批中断
const emit = defineEmits<{ ask: [text: string] }>()

const candidates = ref<CandidateItem[]>([])
const loading = ref(false)
const busy = ref(false)
const expandedId = ref('')
const statusFilter = ref('')
const statusFilterOptions = ref<{ label: string; value: string }[]>([{ label: '全部状态', value: '' }])

// ===== 分页状态（服务端分页：翻页和筛选都下推到 /api/candidates） =====
const PAGE_SIZE = 10
const page = ref(1)
const total = ref(0)
const totalPages = ref(0)
const hasMore = ref(false)

// 岗位选择弹窗：只在"候选人没有关联岗位"时出现
const jobPickerVisible = ref(false)
const jobOptions = ref<JobItem[]>([])
const pickedJobId = ref('')
const pendingCandidate = ref<CandidateItem | null>(null)

const STATUS_ACTIONS = ['待筛选', '初筛通过', '待面试', '已面试', '已发offer', '已淘汰']
const statusActions: DropdownOption[] = STATUS_ACTIONS.map(item => ({ value: item, content: item }))

// 状态 -> TDesign 主题色。颜色只是辅助，文案本身已经能读，别让色盲用户只能靠颜色判断
const STATUS_THEME: Record<string, 'default' | 'primary' | 'warning' | 'success' | 'danger'> = {
  待筛选: 'default',
  初筛通过: 'primary',
  待面试: 'warning',
  已面试: 'success',
  已发offer: 'success',
  已淘汰: 'danger',
  待登记: 'default'
}
const statusTheme = (status: string) => STATUS_THEME[status] || 'default'

// 分数颜色沿用项目里的中式习惯：高分"好看"用品牌绿，低分用红
const scoreClass = (score: number) => (score >= 75 ? 'is-good' : score >= 60 ? 'is-mid' : 'is-bad')

// 列表即当页数据：筛选已在服务端做，前端不再 filter（visibleCandidates 仅是别名，保留插槽语义）
const visibleCandidates = computed(() => candidates.value)

// 翻页 / 切筛选的统一入口。换筛选条件必须回到第 1 页：
// 否则可能出现「第 3 页 × 新筛选条件」这种越界请求，服务端返回空页，用户以为没数据
function goPage(target: number) {
  page.value = Math.max(1, target)
  void load()
}

function onFilterChange() {
  page.value = 1
  void load()
}

function toggle(candidateId: string) {
  expandedId.value = expandedId.value === candidateId ? '' : candidateId
}

function formatTime(timestamp?: number) {
  if (!timestamp) return '—'
  return new Date(timestamp).toLocaleString('zh-CN', { hour12: false })
}

async function load() {
  loading.value = true
  try {
    // 服务端筛选 + 分页：status 下推（接口本来就支持 jobId/status 查询参数），
    // page/pageSize 让后端只回当页 + 页元信息。URLSearchParams 自动做查询串转义
    const params = new URLSearchParams({ page: String(page.value), pageSize: String(PAGE_SIZE) })
    if (statusFilter.value) params.set('status', statusFilter.value)
    const res = await fetch(`/api/candidates?${params}`, { headers: authHeaders() })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(data.error || `请求失败（${res.status}）`)
    candidates.value = data.data || []
    // 页元信息来自服务端 COUNT：total/totalPages/hasMore 都以后端为准，前端不自算
    total.value = data.page?.total ?? candidates.value.length
    totalPages.value = data.page?.totalPages ?? 1
    hasMore.value = Boolean(data.page?.hasMore)
    // 请求越界（比如删数据后页码超了）自动回退到最后一页，避免卡死在空页
    if (page.value > 1 && !candidates.value.length && total.value > 0) {
      page.value = totalPages.value
      void load()
      return
    }
    // 状态下拉的服务端权威列表也一并带回来了，前端不再写死一份
    if (Array.isArray(data.statuses) && data.statuses.length) {
      statusFilterOptions.value = [{ label: '全部状态', value: '' }, ...data.statuses.map((item: string) => ({ label: item, value: item }))]
    }
  } catch (err) {
    MessagePlugin.error((err as Error).message)
  } finally {
    loading.value = false
  }
}

// 发起一轮对话让 AI 去调工具。为什么不在面板里直接 POST 改状态：
// 改状态有副作用，必须经过 interrupt 让人确认；面板里直接改等于把审批环节删掉了。
function ask(text: string) {
  busy.value = true
  emit('ask', text)
  // 请求是异步的，面板这里只做一个短暂的防连点
  setTimeout(() => { busy.value = false }, 1500)
}

function askScore(item: CandidateItem) {
  if (item.jobId) {
    ask(`请评估候选人 ${item.candidateId} 对岗位 ${item.jobId} 的匹配度`)
    return
  }
  // 没关联岗位不代表不能评：JD 的 jobId 是检索时的过滤键，只要用户能选出岗位就够了。
  // 之前这里直接提示"请先上传 JD"然后返回，等于把"上传了 JD 但简历没写岗位"的人堵死。
  void openJobPicker(item)
}

/** 拉岗位清单并弹出选择框。岗位为空时给一句能照着做的提示，而不是空白弹窗 */
async function openJobPicker(item: CandidateItem) {
  try {
    const res = await fetch('/api/jobs', { headers: authHeaders() })
    const data = await res.json().catch(() => ({}))
    const jobs: JobItem[] = Array.isArray(data.data) ? data.data : []
    if (!jobs.length) {
      MessagePlugin.warning('知识库里还没有岗位 JD：到「文档」页上传 JD，类型选「岗位 JD」并填写岗位 id')
      return
    }
    jobOptions.value = jobs
    pickedJobId.value = jobs[0].jobId
    pendingCandidate.value = item
    jobPickerVisible.value = true
  } catch (err) {
    MessagePlugin.error((err as Error).message)
  }
}

function confirmJob() {
  const target = pendingCandidate.value
  if (!target || !pickedJobId.value) return
  jobPickerVisible.value = false
  ask(`请评估候选人 ${target.candidateId} 对岗位 ${pickedJobId.value} 的匹配度`)
}

// 下拉项被点击：TDesign 的 event 类型没有导出成稳定名字，这里按结构取 value 即可
function onStatusAction(item: CandidateItem, data: unknown) {
  const status = String((data as DropdownOption)?.value || '')
  if (!status) return
  ask(`把候选人 ${item.candidateId} 的状态改成「${status}」`)
}

onMounted(load)
defineExpose({ load })
</script>

<style scoped lang="scss">
.cand-panel {
  height: 100%;
  display: flex;
  flex-direction: column;
  padding: 16px 12px;
  box-sizing: border-box;
  background: var(--td-bg-color-container);
}

.cand-panel__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: var(--td-comp-margin-m);
}

.cand-panel__title {
  display: flex;
  align-items: center;
  gap: var(--td-comp-margin-s);
  font-size: var(--td-font-size-body-medium);
  font-weight: 600;
  color: var(--td-text-color-primary);
}

.cand-panel__title-icon {
  color: var(--td-brand-color);
}

.cand-panel__count {
  padding: 0 6px;
  border-radius: 10px;
  background: var(--td-bg-color-secondarycontainer);
  color: var(--td-text-color-secondary);
  font-size: var(--td-font-size-body-small);
  font-weight: 400;
}

.cand-filter {
  margin-bottom: var(--td-comp-margin-s);
}

.cand-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
}

.cand-empty {
  display: flex;
  align-items: center;
  justify-content: center;
  padding: var(--td-comp-paddingTB-l);
  font-size: var(--td-font-size-body-small);
  color: var(--td-text-color-placeholder);
  text-align: center;
  line-height: 1.6;
}

/* 卡片而不是表格：280px 放不下 4 列，硬塞只会全是省略号 */
.cand-card {
  padding: var(--td-comp-paddingTB-s) var(--td-comp-paddingLR-s);
  margin-bottom: var(--td-comp-margin-xs);
  border: 1px solid var(--td-component-stroke);
  border-radius: var(--td-radius-medium);
  transition: border-color 0.2s;

  &:hover {
    border-color: var(--td-brand-color-light);
  }
}

.cand-card__top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--td-comp-margin-xs);
  width: 100%;
  padding: 0;
  border: none;
  background: none;
  cursor: pointer;
  text-align: left;
}

.cand-card__name {
  flex: 1;
  min-width: 0;
  font-size: var(--td-font-size-body-medium);
  color: var(--td-text-color-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.cand-card__meta {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 2px;
  font-size: var(--td-font-size-body-small);
  color: var(--td-text-color-placeholder);
}

.cand-card__id {
  font-family: var(--td-font-family-mono, monospace);
}

.cand-card__job.is-empty,
.cand-card__verdict.is-empty {
  color: var(--td-text-color-placeholder);
}

.cand-card__score {
  display: flex;
  align-items: baseline;
  gap: 6px;
  margin-top: 4px;
}

.cand-card__num {
  font-size: 18px;
  font-weight: 600;
  line-height: 1;

  &.is-good { color: var(--td-success-color); }
  &.is-mid { color: var(--td-warning-color); }
  &.is-bad { color: var(--td-error-color); }
}

.cand-card__verdict {
  font-size: var(--td-font-size-body-small);
  color: var(--td-text-color-secondary);
}

.cand-card__detail {
  margin-top: var(--td-comp-margin-xs);
  padding-top: var(--td-comp-margin-xs);
  border-top: 1px dashed var(--td-component-stroke);
}

.cand-card__detail-row {
  display: flex;
  justify-content: space-between;
  gap: var(--td-comp-margin-s);
  font-size: var(--td-font-size-body-small);
  color: var(--td-text-color-secondary);
  line-height: 1.7;

  span:last-child {
    max-width: 60%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
}

.cand-card__actions {
  display: flex;
  gap: var(--td-comp-margin-xs);
  margin-top: var(--td-comp-margin-s);
}

.cand-pager {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: var(--td-comp-margin-s);
  padding-top: var(--td-comp-paddingTB-s);
}

.cand-pager__info {
  font-size: var(--td-font-size-body-small);
  color: var(--td-text-color-secondary);
  white-space: nowrap;
}

.cand-panel__foot {
  padding-top: var(--td-comp-paddingTB-s);
  border-top: 1px solid var(--td-component-stroke);
  font-size: var(--td-font-size-body-small);
  color: var(--td-text-color-placeholder);
  text-align: center;
}

.job-picker__tip {
  margin: 0 0 var(--td-comp-margin-m);
  font-size: var(--td-font-size-body-small);
  color: var(--td-text-color-secondary);
  line-height: 1.6;
}

.job-picker__list {
  display: flex;
  flex-direction: column;
  gap: var(--td-comp-margin-xs);
  width: 100%;
}

/* 单项一行：jobId 用等宽字体（要照着念给 AI），文件名可省略 */
.job-picker__item {
  display: flex;
  align-items: center;
  width: 100%;
  padding: 6px 8px;
  border-radius: var(--td-radius-default);

  :deep(.t-radio__label) {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: baseline;
    gap: var(--td-comp-margin-s);
    overflow: hidden;
  }
}

.job-picker__id {
  font-family: var(--td-font-family-mono, monospace);
  font-size: var(--td-font-size-body-small);
  color: var(--td-text-color-primary);
}

.job-picker__file {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--td-font-size-body-small);
  color: var(--td-text-color-placeholder);
}
</style>
