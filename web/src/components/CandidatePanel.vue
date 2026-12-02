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
      <div class="cand-panel__tools">
        <!-- 批量评估：一次对话评完一个岗位，避免逐份点"评估匹配度" -->
        <t-button size="small" variant="outline" :disabled="busy" @click="openBatch">批量评估</t-button>
        <!-- 横向对比：只读视图，把几个人的四维分与证据并排摆出来，不触发 AI 对话 -->
        <t-button size="small" variant="outline" :disabled="busy" @click="openComparePicker">横向对比</t-button>
        <t-button variant="text" shape="square" size="small" :loading="loading" title="刷新列表" @click="load">
          <RefreshIcon />
        </t-button>
      </div>
    </div>

    <!-- 按状态筛选：状态是这张表唯一值得天天用的筛选维度。筛选条件直接下推到服务端，
         客户端只渲染当页——前端先拉全量再 filter 的写法会让分页失去意义 -->
    <div class="cand-filter">
      <t-select v-model="statusFilter" :options="statusFilterOptions" size="small" :popup-props="{ attach: 'body' }" @change="onFilterChange" />
      <t-select v-model="scoreFilter" :options="SCORE_FILTER_OPTIONS" size="small" :popup-props="{ attach: 'body' }" @change="onFilterChange" />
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

    <!--
      批量评估：只收集"评哪个岗位 + 要不要重评"两个参数，执行仍走对话。
      这样榜单会作为一轮完整回答留在会话里，谁评了、谁失败都可追溯。
    -->
    <t-dialog
      v-model:visible="batchVisible"
      header="批量评估岗位候选人"
      width="460px"
      :confirm-btn="{ content: '开始批量评估', theme: 'primary' }"
      @confirm="confirmBatch"
    >
      <div class="batch-form">
        <label class="batch-form__label">评估岗位</label>
        <t-select v-model="batchJobId" :options="jobSelectOptions" placeholder="选择岗位 JD" />
        <t-checkbox v-model="batchForce" class="batch-form__force">重评已评分的候选人</t-checkbox>
        <p class="job-picker__tip">
          按岗位批量评分并按分数排名。默认跳过已评分的人；每人一次模型调用，并发 2，失败的人会单独列出。
        </p>
      </div>
    </t-dialog>

    <!--
      横向对比第一步：从全量已评分候选人里挑 2-4 人。
      候选池不受列表分页限制——对比第 1 页和第 2 页的人是正常需求。
    -->
    <t-dialog
      v-model:visible="comparePickerVisible"
      header="选择要对比的候选人"
      width="520px"
      :confirm-btn="{ content: '开始对比', theme: 'primary', disabled: compareSelection.length < 2 }"
      @confirm="confirmCompare"
    >
      <div class="compare-picker">
        <t-checkbox-group :value="compareSelection" class="compare-picker__list" @change="onCompareSelectionChange">
          <t-checkbox
            v-for="item in comparePool"
            :key="item.candidateId"
            :value="item.candidateId"
            class="compare-picker__item"
          >
            <span class="compare-picker__name">{{ item.name }}</span>
            <code class="compare-picker__id">{{ item.candidateId }}</code>
            <span class="compare-picker__score">{{ item.lastScore }} 分</span>
            <t-tag v-if="!item.hasDetail" size="small" theme="warning" variant="light">无明细</t-tag>
          </t-checkbox>
        </t-checkbox-group>
        <p class="compare-picker__tip">
          已选 {{ compareSelection.length }} / {{ COMPARE_LIMIT }} 人。标记「无明细」的是旧评分记录，只有总分没有四维证据，对比时该列留空。
        </p>
      </div>
    </t-dialog>

    <!--
      横向对比第二步：并排看四维分、原文证据、理由与硬门槛。
      纯只读：不发对话、不写数据，证据点开展开全文。
    -->
    <t-dialog
      v-model:visible="compareVisible"
      header="候选人横向对比"
      width="min(1240px, 94vw)"
      :footer="false"
    >
      <t-loading v-if="compareLoading" size="small" />
      <div v-else class="cmp">
        <div v-if="compareMissing.length" class="cmp__notice">
          以下候选人已不存在或无权访问：{{ compareMissing.join('、') }}
        </div>
        <div v-if="hasUndetailed" class="cmp__notice cmp__notice--warn">
          部分候选人是旧评分记录（只有总分、没有四维明细），对应列显示「—」，重评后可完整对比。
        </div>
        <div v-if="!compareData.length" class="cmp__empty">没有可对比的数据</div>
        <div v-else class="cmp__scroll">
          <div class="cmp__grid" :style="{ gridTemplateColumns: `128px repeat(${compareData.length}, minmax(220px, 1fr))` }">
            <!-- 表头：姓名 + id + 总分 + 结论，四列共用一套分数配色 -->
            <div class="cmp__cell cmp__corner">维度 / 权重</div>
            <div v-for="item in compareData" :key="item.candidateId" class="cmp__cell cmp__head">
              <div class="cmp__head-name" :title="item.name">{{ item.name }}</div>
              <code class="cmp__head-id">{{ item.candidateId }}</code>
              <div class="cmp__head-score" :class="scoreClass(item.lastScore || 0)">{{ item.lastScore ?? '—' }} 分</div>
              <div class="cmp__head-verdict">{{ item.lastVerdict || '—' }}</div>
            </div>

            <!-- 四个维度：每项显示得分/满分、档位、原文证据（可展开）、理由 -->
            <template v-for="dim in dimensionRows" :key="dim.key">
              <div class="cmp__cell cmp__dim">
                <div class="cmp__dim-label">{{ dim.label }}</div>
                <span class="cmp__dim-weight">权重 {{ dim.weight }}</span>
              </div>
              <div v-for="item in compareData" :key="item.candidateId" class="cmp__cell cmp__dim-cell">
                <template v-if="dimOf(item, dim.key)">
                  <div class="cmp__points" :class="{ 'is-top': isTop(item, dim) }">
                    {{ dimOf(item, dim.key)?.points }} / {{ dim.weight }}
                    <span v-if="isTop(item, dim)" class="cmp__top-tag">领先</span>
                  </div>
                  <div class="cmp__level">{{ levelText(dimOf(item, dim.key)?.level || 0) }}</div>
                  <div
                    class="cmp__evidence"
                    :class="{ 'is-expanded': isEvidenceExpanded(item, dim) }"
                    :title="isEvidenceExpanded(item, dim) ? '' : '点击展开完整证据'"
                    @click="toggleEvidence(item, dim)"
                  >
                    <span class="cmp__evidence-label">原文证据</span>
                    <span class="cmp__evidence-text">{{ dimOf(item, dim.key)?.evidence || '无证据' }}</span>
                  </div>
                  <div class="cmp__reason">{{ dimOf(item, dim.key)?.reason || '—' }}</div>
                </template>
                <div v-else class="cmp__none">—</div>
              </div>
            </template>

            <!-- 硬门槛：学历/地点/到岗三项逐条列，满足与否用颜色区分、依据 title 可查 -->
            <div class="cmp__cell cmp__dim">
              <div class="cmp__dim-label">硬门槛</div>
              <span class="cmp__dim-weight">学历 / 地点 / 到岗</span>
            </div>
            <div v-for="item in compareData" :key="item.candidateId" class="cmp__cell cmp__gate-cell">
              <div v-for="(label, key) in GATE_LABELS" :key="key" class="cmp__gate-row">
                <span class="cmp__gate-label">{{ label }}</span>
                <span :class="gateOf(item, key)?.satisfied ? 'is-pass' : 'is-fail'">{{ gateText(item, key) }}</span>
                <span class="cmp__gate-note" :title="gateOf(item, key)?.note || ''">{{ gateOf(item, key)?.note || '' }}</span>
              </div>
            </div>

            <!-- 总分：结尾再放一行，方便从上往下扫完证据后回到最终判断 -->
            <div class="cmp__cell cmp__dim cmp__dim--total">总分</div>
            <div
              v-for="item in compareData"
              :key="item.candidateId"
              class="cmp__cell cmp__total-cell"
              :class="scoreClass(item.lastScore || 0)"
            >{{ item.lastScore ?? '—' }}</div>
          </div>
        </div>
      </div>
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
  hasDetail?: boolean
  fileName?: string
  chunkCount?: number
  updatedAt?: number
}

// 横向对比：单次评分的四维明细。points 由后端按 weight * level / 2 算好，前端不再重算口径
interface ScoreDimension {
  key: string
  label: string
  weight: number
  level: number
  points: number
  evidence: string
  reason: string
}

interface GateCheck {
  satisfied: boolean
  note: string
}

// 对比接口 GET /api/candidates/compare 的单条记录
interface CompareItem {
  candidateId: string
  name: string
  jobId: string
  status: string
  lastScore: number | null
  lastVerdict: string
  fileName: string
  scoredAt: number | null
  hasDetail: boolean
  lastDimensions: ScoreDimension[]
  lastGate: Record<string, GateCheck> | null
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
// 分数档位：预设几档常用区间，映射成后端的 minScore/maxScore；比让用户输入两个数字更不容易出错
const scoreFilter = ref('')
const SCORE_FILTER_OPTIONS = [
  { label: '全部分数', value: '' },
  { label: '90 分及以上', value: '90+' },
  { label: '75-89 分', value: '75-89' },
  { label: '60-74 分', value: '60-74' },
  { label: '60 分以下', value: 'under60' },
  { label: '未评分', value: 'unscored' }
]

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

// 批量评估弹窗状态
const batchVisible = ref(false)
const batchJobId = ref('')
const batchForce = ref(false)
const jobSelectOptions = computed(() =>
  jobOptions.value.map(job => ({ label: `${job.jobId} · ${job.fileName}`, value: job.jobId }))
)

// ===== 横向对比状态 =====
const COMPARE_LIMIT = 4
const comparePickerVisible = ref(false)
const compareVisible = ref(false)
const compareLoading = ref(false)
// 候选池从全量接口取（不带 page），这样第 2 页的人也能和第 1 页的人对比
const comparePool = ref<CandidateItem[]>([])
const compareSelection = ref<string[]>([])
const compareData = ref<CompareItem[]>([])
const compareMissing = ref<string[]>([])
// 证据默认收起两行，点击展开。用 Set 替换而不是 .add()——ref 包 Set 时原地改动不触发渲染
const expandedEvidence = ref<Set<string>>(new Set())

const GATE_LABELS: Record<string, string> = { education: '学历', location: '地点', availability: '到岗' }
const LEVEL_TEXT: Record<number, string> = { 0: '不满足', 1: '部分满足', 2: '充分满足' }

/** 维度行取所有被对比人的并集，顺序以第一个有明细的人为准（RUBRIC 顺序固定，通常一致） */
const dimensionRows = computed(() => {
  const rows = new Map<string, ScoreDimension>()
  for (const item of compareData.value) {
    for (const dim of item.lastDimensions) if (!rows.has(dim.key)) rows.set(dim.key, dim)
  }
  return Array.from(rows.values())
})

const hasUndetailed = computed(() => compareData.value.some(item => !item.hasDetail))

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
    // 分数档位 → 后端闭区间参数。前端只拼参数，筛选口径由后端统一，避免两处写阈值漂移
    if (scoreFilter.value === 'unscored') {
      params.set('unscored', '1')
    } else if (scoreFilter.value) {
      const range: Record<string, [string, string]> = {
        '90+': ['90', ''], '75-89': ['75', '89'], '60-74': ['60', '74'], under60: ['', '59']
      }
      const [min, max] = range[scoreFilter.value] || ['', '']
      if (min) params.set('minScore', min)
      if (max) params.set('maxScore', max)
    }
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

/** 拉岗位清单。单人评分和批量评估共用，岗位为空时给能照着做的提示 */
async function loadJobOptions(): Promise<JobItem[]> {
  const res = await fetch('/api/jobs', { headers: authHeaders() })
  const data = await res.json().catch(() => ({}))
  const jobs: JobItem[] = Array.isArray(data.data) ? data.data : []
  if (!jobs.length) {
    MessagePlugin.warning('知识库里还没有岗位 JD：到「文档」页上传 JD，类型选「岗位 JD」并填写岗位 id')
  }
  jobOptions.value = jobs
  return jobs
}

/** 拉岗位清单并弹出选择框。岗位为空时给一句能照着做的提示，而不是空白弹窗 */
async function openJobPicker(item: CandidateItem) {
  try {
    const jobs = await loadJobOptions()
    if (!jobs.length) return
    pickedJobId.value = jobs[0].jobId
    pendingCandidate.value = item
    jobPickerVisible.value = true
  } catch (err) {
    MessagePlugin.error((err as Error).message)
  }
}

/** 批量评估：只收集岗位与是否重评，执行走对话以保留榜单与失败记录 */
async function openBatch() {
  try {
    const jobs = await loadJobOptions()
    if (!jobs.length) return
    if (!batchJobId.value || !jobs.some(job => job.jobId === batchJobId.value)) {
      batchJobId.value = jobs[0].jobId
    }
    batchVisible.value = true
  } catch (err) {
    MessagePlugin.error((err as Error).message)
  }
}

function confirmBatch() {
  const jobId = batchJobId.value
  if (!jobId) {
    MessagePlugin.warning('请先选择岗位')
    return
  }
  batchVisible.value = false
  ask(`请批量评估岗位 ${jobId} 的所有候选人${batchForce.value ? '，已评分的也重新评估' : ''}，并给出按分数排序的榜单`)
}

/** 打开对比选择框：拉全量候选人（不带 page 参数），只看已评分的。
 *  用全量是为了让第 2 页的人也能和第 1 页的人对比——分页是列表的便利，不该成为对比的边界。 */
async function openComparePicker() {
  compareLoading.value = true
  try {
    const res = await fetch('/api/candidates', { headers: authHeaders() })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(data.error || `请求失败（${res.status}）`)
    const all: CandidateItem[] = Array.isArray(data.data) ? data.data : []
    comparePool.value = all.filter(item => item.lastScore !== null && item.lastScore !== undefined)
    compareSelection.value = []
    if (comparePool.value.length < 2) {
      MessagePlugin.warning('至少需要 2 名已评分的候选人才能对比，先去「评估匹配度」或「批量评估」')
      return
    }
    comparePickerVisible.value = true
  } catch (err) {
    MessagePlugin.error((err as Error).message)
  } finally {
    compareLoading.value = false
  }
}

/** TDesign 的 checkbox-group 回传值类型不固定，这里统一转成字符串并卡住上限 */
function onCompareSelectionChange(value: unknown) {
  const ids = (Array.isArray(value) ? value : []).map(String)
  if (ids.length > COMPARE_LIMIT) {
    MessagePlugin.warning(`一次最多对比 ${COMPARE_LIMIT} 人`)
    compareSelection.value = ids.slice(0, COMPARE_LIMIT)
    return
  }
  compareSelection.value = ids
}

/** 确认选择：按 ids 拉明细并打开并排视图。对比是只读操作，不发对话、不写数据 */
async function confirmCompare() {
  if (compareSelection.value.length < 2) {
    MessagePlugin.warning('至少选 2 人才能对比')
    return
  }
  comparePickerVisible.value = false
  compareLoading.value = true
  try {
    const params = new URLSearchParams({ ids: compareSelection.value.join(',') })
    const res = await fetch(`/api/candidates/compare?${params}`, { headers: authHeaders() })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(data.error || `请求失败（${res.status}）`)
    compareData.value = Array.isArray(data.data) ? data.data : []
    compareMissing.value = Array.isArray(data.missing) ? data.missing : []
    expandedEvidence.value = new Set()
    compareVisible.value = true
  } catch (err) {
    MessagePlugin.error((err as Error).message)
  } finally {
    compareLoading.value = false
  }
}

function dimOf(item: CompareItem, key: string): ScoreDimension | null {
  return item.lastDimensions.find(d => d.key === key) || null
}

/** 同一维度的最高分，用于并排时高亮"这项谁最强"；分数相同则都高亮 */
function topPoints(dim: ScoreDimension): number {
  let best = 0
  for (const item of compareData.value) {
    const d = dimOf(item, dim.key)
    if (d && d.points > best) best = d.points
  }
  return best
}

function isTop(item: CompareItem, dim: ScoreDimension): boolean {
  const d = dimOf(item, dim.key)
  return !!d && d.points > 0 && d.points === topPoints(dim)
}

function evidenceKey(item: CompareItem, dim: ScoreDimension): string {
  return `${item.candidateId}:${dim.key}`
}

function isEvidenceExpanded(item: CompareItem, dim: ScoreDimension): boolean {
  return expandedEvidence.value.has(evidenceKey(item, dim))
}

function toggleEvidence(item: CompareItem, dim: ScoreDimension) {
  const key = evidenceKey(item, dim)
  const next = new Set(expandedEvidence.value)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  expandedEvidence.value = next
}

function levelText(level: number): string {
  return LEVEL_TEXT[level] || '未评'
}

function gateOf(item: CompareItem, key: string): GateCheck | null {
  const gate = item.lastGate?.[key]
  return gate && typeof gate === 'object' ? gate : null
}

function gateText(item: CompareItem, key: string): string {
  const gate = gateOf(item, key)
  return gate ? (gate.satisfied ? '满足' : '不满足') : '未记录'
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

.cand-panel__tools {
  display: flex;
  align-items: center;
  gap: 4px;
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
  display: flex;
  gap: var(--td-comp-margin-s);
  margin-bottom: var(--td-comp-margin-s);

  :deep(.t-select) {
    flex: 1;
    min-width: 0;
  }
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

.batch-form {
  display: flex;
  flex-direction: column;
  gap: var(--td-comp-margin-s);
}

.batch-form__label {
  font-size: var(--td-font-size-body-small);
  color: var(--td-text-color-secondary);
}

.batch-form__force {
  margin-top: var(--td-comp-margin-xs);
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

/* ===== 横向对比 ===== */
.compare-picker__list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-height: 320px;
  overflow-y: auto;
  width: 100%;
}

.compare-picker__item {
  display: flex;
  align-items: center;
  gap: var(--td-comp-margin-s);
  width: 100%;
  min-width: 0;
  padding: 6px 8px;
  border-radius: var(--td-radius-default);
}

.compare-picker__name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.compare-picker__id {
  font-family: var(--td-font-family-mono, monospace);
  font-size: var(--td-font-size-body-small);
  color: var(--td-text-color-secondary);
}

.compare-picker__score {
  font-size: var(--td-font-size-body-small);
  font-weight: 600;
  white-space: nowrap;
}

.compare-picker__tip {
  margin: var(--td-comp-margin-s) 0 0;
  font-size: var(--td-font-size-body-small);
  color: var(--td-text-color-placeholder);
  line-height: 1.6;
}

.cmp__notice {
  margin-bottom: var(--td-comp-margin-s);
  padding: 8px 12px;
  border-radius: var(--td-radius-default);
  background: var(--td-bg-color-container-hover);
  color: var(--td-text-color-secondary);
  font-size: var(--td-font-size-body-small);
}

.cmp__notice--warn {
  background: var(--td-warning-color-1);
  color: var(--td-warning-color-7);
}

.cmp__empty {
  padding: 32px 0;
  text-align: center;
  color: var(--td-text-color-placeholder);
}

/* 证据文字长，四列并排时必然要横向滚；表头随纵向滚动固定 */
.cmp__scroll {
  max-height: min(70vh, 680px);
  overflow: auto;
  border: 1px solid var(--td-border-level-1-color);
  border-radius: var(--td-radius-default);
}

.cmp__grid {
  display: grid;
  min-width: 100%;
}

.cmp__cell {
  min-width: 0;
  padding: 10px 12px;
  border-bottom: 1px solid var(--td-border-level-1-color);
  border-right: 1px solid var(--td-border-level-1-color);
  font-size: var(--td-font-size-body-small);
  line-height: 1.6;
  overflow-wrap: anywhere;
}

.cmp__corner {
  position: sticky;
  top: 0;
  left: 0;
  z-index: 3;
  display: flex;
  align-items: center;
  background: var(--td-bg-color-container-hover);
  font-weight: 600;
  color: var(--td-text-color-secondary);
}

.cmp__head {
  position: sticky;
  top: 0;
  z-index: 2;
  background: var(--td-bg-color-container);
}

.cmp__head-name {
  font-size: var(--td-font-size-body-medium);
  font-weight: 600;
  color: var(--td-text-color-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.cmp__head-id {
  display: block;
  margin-top: 2px;
  font-family: var(--td-font-family-mono, monospace);
  color: var(--td-text-color-secondary);
}

.cmp__head-score {
  margin-top: 4px;
  font-size: 18px;
  font-weight: 700;
}

.cmp__head-score.is-good { color: var(--td-success-color); }
.cmp__head-score.is-mid { color: var(--td-warning-color); }
.cmp__head-score.is-bad { color: var(--td-error-color); }

.cmp__head-verdict {
  color: var(--td-text-color-secondary);
}

.cmp__dim {
  position: sticky;
  left: 0;
  z-index: 1;
  background: var(--td-bg-color-container-hover);
  color: var(--td-text-color-secondary);
}

.cmp__dim--total {
  font-weight: 600;
  color: var(--td-text-color-primary);
}

.cmp__dim-label {
  font-weight: 600;
  color: var(--td-text-color-primary);
}

.cmp__dim-weight {
  display: block;
  margin-top: 2px;
  font-size: var(--td-font-size-body-small);
  color: var(--td-text-color-placeholder);
}

.cmp__points {
  font-size: var(--td-font-size-body-medium);
  font-weight: 700;
  color: var(--td-text-color-primary);
}

.cmp__points.is-top {
  color: var(--td-success-color-5);
}

.cmp__top-tag {
  margin-left: 6px;
  padding: 0 5px;
  border-radius: var(--td-radius-small);
  background: var(--td-success-color-1);
  font-size: 11px;
  font-weight: 500;
}

.cmp__level {
  margin-top: 2px;
  color: var(--td-text-color-secondary);
}

.cmp__evidence {
  margin-top: 6px;
  padding: 6px 8px;
  border-radius: var(--td-radius-small);
  background: var(--td-bg-color-container-hover);
  cursor: pointer;
}

.cmp__evidence-label {
  display: block;
  margin-bottom: 2px;
  font-size: 11px;
  color: var(--td-text-color-placeholder);
}

.cmp__evidence-text {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow: hidden;
}

.cmp__evidence.is-expanded .cmp__evidence-text {
  display: block;
}

.cmp__reason {
  margin-top: 4px;
  color: var(--td-text-color-placeholder);
}

.cmp__none {
  color: var(--td-text-color-placeholder);
}

.cmp__gate-row {
  display: flex;
  align-items: baseline;
  gap: 6px;
  padding: 2px 0;
}

.cmp__gate-label {
  flex: 0 0 auto;
  color: var(--td-text-color-secondary);
}

.cmp__gate-row .is-pass {
  flex: 0 0 auto;
  color: var(--td-success-color-5);
  font-weight: 600;
}

.cmp__gate-row .is-fail {
  flex: 0 0 auto;
  color: var(--td-error-color-5);
  font-weight: 600;
}

.cmp__gate-note {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--td-text-color-placeholder);
}

.cmp__total-cell {
  font-size: 20px;
  font-weight: 700;
}

.cmp__total-cell.is-good { color: var(--td-success-color-5); }
.cmp__total-cell.is-mid { color: var(--td-warning-color-5); }
.cmp__total-cell.is-bad { color: var(--td-error-color-5); }
</style>
