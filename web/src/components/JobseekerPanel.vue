<template>
  <!--
    求职助手面板：诊断 / 改写草稿 / 面试题 / 练习记录。
    面板只做展示和"往对话里发一句话"，不自己执行 AI 操作——
    所有生成动作仍走聊天里的工具调用，这样用户能看到模型为什么这么改。
  -->
  <div class="js-panel">
    <div class="js-panel__head">
      <div class="js-panel__title">求职助手</div>
      <div class="js-panel__tools">
        <t-popconfirm theme="danger" content="清空全部诊断、草稿、题目和答题记录？删除后不可恢复。" @confirm="clearAll">
          <t-button variant="text" size="small" theme="danger" title="清空全部记录">清空全部</t-button>
        </t-popconfirm>
        <t-button variant="text" shape="square" size="small" :loading="loading" title="刷新记录" @click="load">
          <RefreshIcon />
        </t-button>
      </div>
    </div>

    <div class="js-panel__notice">改写只给建议，不会覆盖原简历。采用前请本人核对事实。</div>

    <!-- 快捷入口：id 从服务端下来，不逼用户手输 -->
    <div class="js-actions">
      <t-select v-model="candidateId" :options="resumeOptions" size="small" placeholder="选择简历"
        :popup-props="{ attach: 'body' }" />
      <t-select v-model="jobId" :options="jobOptions" size="small" placeholder="选择岗位 JD"
        :popup-props="{ attach: 'body' }" />
      <div class="js-actions__row">
        <t-button size="small" variant="outline" :disabled="!candidateId" @click="askDiagnose">诊断简历</t-button>
        <t-button size="small" variant="outline" :disabled="!candidateId" @click="askRewrite">生成改写</t-button>
        <t-button size="small" variant="outline" :disabled="!candidateId || !jobId" @click="askQuestions">生成面试题</t-button>
      </div>
    </div>

    <!-- 记录区独立滚动：头部/操作按钮固定，长诊断（8 处）不会把下面内容顶出面板 -->
    <div class="js-scroll">
    <div v-if="loading" class="js-empty"><t-loading size="small" /></div>
    <template v-else>
      <div v-if="!hasAny" class="js-empty">还没有记录。上传简历和 JD 后，用上面的按钮让 AI 跑第一轮。</div>

      <!-- 一、诊断 -->
      <template v-if="overview.diagnoses.length">
        <div class="js-section__row">
          <h4 class="js-section">简历诊断（{{ overview.diagnoses.length }}）</h4>
          <t-popconfirm theme="danger" content="清空全部诊断结果？删除后不可恢复。" @confirm="clearKind('diagnoses')">
            <t-button variant="text" size="small" theme="danger">清空</t-button>
          </t-popconfirm>
        </div>
        <div v-for="d in overview.diagnoses.slice(0, 10)" :key="d.id" class="js-card">
          <div class="js-card__top">
            <button type="button" class="js-card__toggle" @click="toggle(d.id)">
              <span class="js-card__name">{{ d.candidateId }}<span v-if="d.jobId" class="js-card__job"> @{{ d.jobId }}</span></span>
              <span class="js-card__count">{{ d.items.length }} 处</span>
            </button>
            <t-popconfirm theme="danger" content="删除这条诊断？" @confirm="removeRecord('diagnoses', d.id)">
              <t-button variant="text" size="small" theme="danger" title="删除这条诊断">删除</t-button>
            </t-popconfirm>
          </div>
          <div v-if="expanded[d.id]" class="js-card__body">
            <div v-for="issue in d.items" :key="issue.original" class="js-item">
              <t-tag size="small" variant="light">{{ issue.problem }}</t-tag>
              <div class="js-item__quote">{{ issue.original }}</div>
              <div class="js-item__text">{{ issue.detail }}</div>
              <div class="js-item__tip">建议补充：{{ issue.suggestion }}</div>
            </div>
          </div>
        </div>
      </template>

      <!-- 二、改写草稿 -->
      <template v-if="overview.drafts.length">
        <div class="js-section__row">
          <h4 class="js-section">改写草稿（{{ overview.drafts.length }}）</h4>
          <t-popconfirm theme="danger" content="清空全部改写草稿？删除后不可恢复。" @confirm="clearKind('drafts')">
            <t-button variant="text" size="small" theme="danger">清空</t-button>
          </t-popconfirm>
        </div>
        <div v-for="d in overview.drafts.slice(0, 10)" :key="d.id" class="js-card">
          <div class="js-card__top">
            <button type="button" class="js-card__toggle" @click="toggle(d.id)">
              <span class="js-card__name">{{ d.candidateId }}<span v-if="d.jobId" class="js-card__job"> @{{ d.jobId }}</span></span>
              <span class="js-card__count">{{ d.items.length }} 条</span>
            </button>
            <t-popconfirm theme="danger" content="删除这条改写草稿？" @confirm="removeRecord('drafts', d.id)">
              <t-button variant="text" size="small" theme="danger" title="删除这条草稿">删除</t-button>
            </t-popconfirm>
          </div>
          <div v-if="expanded[d.id]" class="js-card__body">
            <div v-for="item in d.items" :key="item.original" class="js-item">
              <div class="js-item__label">原</div>
              <div class="js-item__quote">{{ item.original }}</div>
              <div class="js-item__label is-new">改</div>
              <div class="js-item__text is-new">{{ item.rewritten }}</div>
              <div class="js-item__tip">{{ item.reason }}</div>
            </div>
            <div v-if="d.needsConfirm?.length" class="js-confirm">
              需本人确认：{{ d.needsConfirm.join('、') }}
            </div>
            <div v-if="d.rejected?.length" class="js-rejected">
              已拦下 {{ d.rejected.length }} 条无依据改写
            </div>
          </div>
        </div>
      </template>

      <!-- 三、题目集 -->
      <template v-if="overview.questionSets.length">
        <div class="js-section__row">
          <h4 class="js-section">面试题库（{{ overview.questionSets.length }}）</h4>
          <t-popconfirm theme="danger" content="清空全部题目集？删除后不可恢复。" @confirm="clearKind('questionSets')">
            <t-button variant="text" size="small" theme="danger">清空</t-button>
          </t-popconfirm>
        </div>
        <div v-for="set in overview.questionSets.slice(0, 10)" :key="set.id" class="js-card">
          <div class="js-card__top">
            <button type="button" class="js-card__toggle" @click="toggle(set.id)">
              <span class="js-card__name">{{ set.jobId }}<span class="js-card__job"> · {{ set.candidateId }}</span></span>
              <span class="js-card__count">{{ set.items.length }} 题</span>
            </button>
            <t-popconfirm theme="danger" content="删除这套面试题？" @confirm="removeRecord('questionSets', set.id)">
              <t-button variant="text" size="small" theme="danger" title="删除这套面试题">删除</t-button>
            </t-popconfirm>
          </div>
          <div v-if="expanded[set.id]" class="js-card__body">
            <div v-for="q in set.items" :key="q.id" class="js-item">
              <div class="js-item__label">{{ q.id }} · {{ q.category }}</div>
              <div class="js-item__text">{{ q.question }}</div>
              <div class="js-item__tip">考点：{{ q.point }}</div>
              <div class="js-item__quote">依据：{{ q.evidence }}</div>
            </div>
          </div>
        </div>
      </template>

      <!-- 四、练习记录 -->
      <template v-if="overview.practices.length">
        <div class="js-section__row">
          <h4 class="js-section">答题记录（{{ overview.practices.length }}）</h4>
          <t-popconfirm theme="danger" content="清空全部答题记录？删除后不可恢复。" @confirm="clearKind('practices')">
            <t-button variant="text" size="small" theme="danger">清空</t-button>
          </t-popconfirm>
        </div>
        <div v-for="p in overview.practices.slice(0, 10)" :key="p.id" class="js-card">
          <div class="js-card__top">
            <button type="button" class="js-card__toggle" @click="toggle(p.id)">
              <span class="js-card__name">{{ p.question }}</span>
              <t-tag size="small" variant="light" :theme="scoreTheme(p.score)">{{ p.score }} 分</t-tag>
            </button>
            <t-popconfirm theme="danger" content="删除这条答题记录？" @confirm="removeRecord('practices', p.id)">
              <t-button variant="text" size="small" theme="danger" title="删除这条记录">删除</t-button>
            </t-popconfirm>
          </div>
          <div v-if="expanded[p.id]" class="js-card__body">
            <div class="js-item__tip">答到：{{ (p.covered || []).join('、') || '无' }}</div>
            <div class="js-item__tip">漏掉：{{ (p.missing || []).join('、') || '无' }}</div>
            <div class="js-item__quote">简历支撑：{{ p.evidenceQuote || '未找到' }}</div>
            <div v-if="!p.evidenceOk" class="js-rejected">答案里的证据在简历里找不到，分数已封顶 40</div>
            <div class="js-item__text">建议：{{ p.feedback }}</div>
          </div>
        </div>
      </template>
    </template>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { MessagePlugin } from 'tdesign-vue-next'
import { RefreshIcon } from 'tdesign-icons-vue-next'
import { authHeaders } from '../api/auth'

interface DiagnoseIssue { original: string; problem: string; detail: string; suggestion: string }
interface RewriteItem { original: string; rewritten: string; reason: string; facts: string[] }
interface QuestionItem { id: string; question: string; category: string; point: string; evidence: string }
interface Diagnosis { id: string; candidateId: string; jobId: string; items: DiagnoseIssue[]; rejected: unknown[]; createdAt: number }
interface Draft { id: string; candidateId: string; jobId: string; items: RewriteItem[]; needsConfirm: string[]; rejected: unknown[]; createdAt: number }
interface QuestionSet { id: string; candidateId: string; jobId: string; items: QuestionItem[]; createdAt: number }
interface Practice { id: string; question: string; score: number; covered: string[]; missing: string[]; evidenceQuote: string; evidenceOk: boolean; feedback: string; createdAt: number }
interface Overview { diagnoses: Diagnosis[]; drafts: Draft[]; questionSets: QuestionSet[]; practices: Practice[] }

const emit = defineEmits<{ ask: [text: string] }>()

const empty = (): Overview => ({ diagnoses: [], drafts: [], questionSets: [], practices: [] })
const overview = ref<Overview>(empty())
const loading = ref(false)
const expanded = ref<Record<string, boolean>>({})
const candidateId = ref('')
const jobId = ref('')
const resumeOptions = ref<{ label: string; value: string }[]>([])
const jobOptions = ref<{ label: string; value: string }[]>([])

const hasAny = computed(() => Object.values(overview.value).some(list => list.length > 0))

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: { ...authHeaders(), ...(init?.headers || {}) }
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error((data as { error?: string }).error || `请求失败（${res.status}）`)
  return data as T
}

async function load() {
  loading.value = true
  try {
    const [data, resumes, jobs] = await Promise.all([
      request<{ data: Overview }>('/api/jobseeker/overview'),
      request<{ data: { candidateId: string; name: string }[] }>('/api/resumes'),
      request<{ data: { jobId: string; fileName: string }[] }>('/api/jobs')
    ])
    overview.value = data.data || empty()
    resumeOptions.value = (resumes.data || []).map(item => ({
      label: item.name || item.candidateId, value: item.candidateId
    }))
    jobOptions.value = (jobs.data || []).map(item => ({
      label: item.jobId, value: item.jobId
    }))
    if (!candidateId.value && resumeOptions.value.length) candidateId.value = resumeOptions.value[0].value
    if (!jobId.value && jobOptions.value.length) jobId.value = jobOptions.value[0].value
  } catch (err) {
    MessagePlugin.error((err as Error).message)
  } finally {
    loading.value = false
  }
}

function toggle(id: string) {
  expanded.value = { ...expanded.value, [id]: !expanded.value[id] }
}

/** 删除动作都只删求职业务记录，不动简历原件、JD、向量库或聊天会话。 */
async function removeRecord(kind: string, id: string) {
  try {
    await request(`/api/jobseeker/records/${kind}/${encodeURIComponent(id)}`, { method: 'DELETE' })
    const next = { ...expanded.value }
    delete next[id]
    expanded.value = next
    await load()
    MessagePlugin.success('已删除')
  } catch (err) {
    MessagePlugin.error((err as Error).message)
  }
}

async function clearKind(kind: string) {
  try {
    const data = await request<{ deleted?: number }>(`/api/jobseeker/records/${kind}`, { method: 'DELETE' })
    expanded.value = {}
    await load()
    MessagePlugin.success(`已清空 ${data.deleted ?? 0} 条`)
  } catch (err) {
    MessagePlugin.error((err as Error).message)
  }
}

async function clearAll() {
  try {
    const data = await request<{ deleted?: number }>('/api/jobseeker/records', { method: 'DELETE' })
    expanded.value = {}
    await load()
    MessagePlugin.success(`已清空 ${data.deleted ?? 0} 条记录`)
  } catch (err) {
    MessagePlugin.error((err as Error).message)
  }
}

function scoreTheme(score: number): 'success' | 'warning' | 'danger' {
  if (score >= 75) return 'success'
  if (score >= 60) return 'warning'
  return 'danger'
}

function ask(text: string) {
  emit('ask', text)
}

function askDiagnose() {
  ask(`诊断我的简历 ${candidateId.value}${jobId.value ? `，目标岗位 ${jobId.value}` : ''}`)
}

function askRewrite() {
  ask(`按岗位 ${jobId.value || '通用要求'} 帮我改写简历 ${candidateId.value}，只给草稿不要覆盖原简历`)
}

function askQuestions() {
  ask(`根据简历 ${candidateId.value} 和岗位 ${jobId.value} 给我出 10 道面试题`)
}

onMounted(load)

// SidePanel 切页签和上传文档后要主动重拉（下拉 id 来自服务端）
defineExpose({ load })
</script>

<style scoped>
.js-panel {
  height: 100%;
  display: flex;
  flex-direction: column;
  padding: 4px 2px 12px;
  box-sizing: border-box;
}
/* 头部与操作区固定，记录区自己滚；不做这层，8 处长诊断会把底部顶出面板且无法滚动 */
.js-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
}
.js-panel__head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.js-panel__title { font-size: var(--td-font-size-title-small); font-weight: 500; color: var(--color-text-primary); }
.js-panel__tools { display: flex; align-items: center; gap: 2px; }
.js-panel__notice {
  margin: 8px 0;
  padding: 6px 8px;
  font-size: 12px;
  line-height: 1.5;
  color: var(--color-text-secondary);
  background: var(--color-background-secondary);
  border-radius: var(--border-radius-md);
}
.js-actions { display: flex; flex-direction: column; gap: 6px; margin-bottom: 10px; }
.js-actions__row { display: flex; gap: 6px; flex-wrap: wrap; }
.js-section__row { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin: 16px 0 6px; }
.js-section {
  margin: 0;
  font-size: 13px;
  font-weight: 500;
  color: var(--color-text-primary);
}
.js-empty { padding: 18px 8px; font-size: 12px; color: var(--color-text-tertiary); text-align: center; }
.js-card {
  margin-bottom: 6px;
  border: 0.5px solid var(--color-border-tertiary);
  border-radius: var(--border-radius-md);
  overflow: hidden;
}
.js-card__top {
  display: flex;
  align-items: center;
  gap: 4px;
  padding-right: 6px;
}
.js-card__toggle {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px;
  border: 0;
  background: transparent;
  cursor: pointer;
  text-align: left;
}
.js-card__name { font-size: 13px; color: var(--color-text-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.js-card__job { font-size: 12px; color: var(--color-text-tertiary); }
.js-card__count { flex: none; font-size: 12px; color: var(--color-text-secondary); }
.js-card__body { padding: 0 8px 8px; border-top: 0.5px solid var(--color-border-tertiary); }
.js-item { padding: 8px 0; border-bottom: 0.5px solid var(--color-border-tertiary); }
.js-item:last-child { border-bottom: 0; }
.js-item__label { font-size: 12px; color: var(--color-text-tertiary); margin-bottom: 3px; }
.js-item__label.is-new { color: var(--color-text-success); }
.js-item__quote {
  font-size: 12px;
  line-height: 1.6;
  color: var(--color-text-secondary);
  padding-left: 6px;
  border-left: 2px solid var(--color-border-secondary);
}
.js-item__text { font-size: 12px; line-height: 1.6; color: var(--color-text-primary); }
.js-item__text.is-new { color: var(--color-text-success); }
.js-item__tip { font-size: 12px; line-height: 1.5; color: var(--color-text-secondary); margin-top: 3px; }
.js-confirm {
  margin-top: 6px;
  padding: 6px;
  font-size: 12px;
  line-height: 1.5;
  color: var(--color-text-warning);
  background: var(--color-background-warning);
  border-radius: var(--border-radius-md);
}
.js-rejected {
  margin-top: 6px;
  font-size: 12px;
  color: var(--color-text-danger);
}
</style>
