<template>
  <!-- 知识库文档栏：上传、列表、删除（外层 SidePanel 提供页签与 <aside> 语义） -->
  <div class="doc-panel">
    <div class="doc-panel__head">
      <div class="doc-panel__title">
        <FileIcon class="doc-panel__title-icon" />
        <span>知识库文档</span>
      </div>
      <t-button variant="text" shape="square" size="small" :loading="loading" title="刷新列表" @click="loadDocuments">
        <RefreshIcon />
      </t-button>
    </div>

    <!-- 上传区：先选业务类型与归属对象，再选文件；服务端靠这三个字段做过滤与去重 -->
    <div class="doc-upload">
      <div class="doc-upload__fields">
        <t-select v-model="docType" :options="docTypeOptions" size="small" :popup-props="{ attach: 'body' }" />
        <!--
          业务 id 输入：完全由后端场景驱动。
          招聘场景是「候选人标识（简历必填）」+「岗位标识（JD 必填）」；
          合同场景是「合同标识（合同必填）」。前端不写死字段名与必填规则。
        -->
        <t-select
          v-if="requiredField"
          :key="`entity-${requiredField}`"
          v-model="bizValues[requiredField]"
          :options="entityOptions"
          size="small"
          filterable
          creatable
          clearable
          :placeholder="`${branding.scenario.bizFieldLabels[requiredField] || requiredField}（必填，可新建）`"
          :popup-props="{ attach: 'body' }"
        />
        <!-- 对照物（如简历标岗位、合同标模板）：非必填，但能给就用 -->
        <t-select
          v-if="referenceField"
          :key="`reference-${referenceField}`"
          v-model="bizValues[referenceField]"
          :options="referenceOptions"
          size="small"
          filterable
          creatable
          clearable
          :placeholder="`${branding.scenario.bizFieldLabels[referenceField] || referenceField}（选填）`"
          :popup-props="{ attach: 'body' }"
        />
        <!--
          业务属性字段：与「业务 id」不同的一类字段。
          订单场景的金额、客户等级属于这类——它们不是标识，是实体的属性，
          但要能存、能查、能参与风控计算。
          场景没声明属性字段时这一整块不渲染（招聘、合同场景）。
        -->
        <t-input
          v-for="attr in branding.scenario.bizAttributes"
          :key="`attr-${attr}`"
          v-model="bizValues[attr]"
          size="small"
          :placeholder="`${branding.scenario.bizFieldLabels[attr] || attr}（选填）`"
        />
      </div>
      <input ref="fileInputRef" type="file" accept=".md,.pdf,.docx" multiple hidden @change="onFileChange" />
      <t-button block variant="outline" :loading="uploading" @click="pickFile">
        <template #icon><UploadIcon /></template>
        {{ uploading ? `正在入库 ${uploadProgress}` : '上传文档（可多选）' }}
      </t-button>
      <p class="doc-upload__tip">支持 .md / .pdf / .docx（Word），可一次选多个批量入库；单文件不超过 20MB，单次最多 20 个</p>
      <!-- 批量结果汇总：逐个文件一行，成功/失败用颜色区分，失败原因直接显示，不用去控制台找 -->
      <div v-if="batchReport.length" class="doc-upload__report">
        <div class="doc-upload__report-head">
          批量结果：{{ batchSucceeded }} 成功 / {{ batchFailed }} 失败
          <t-button variant="text" size="small" @click="batchReport = []">收起</t-button>
        </div>
        <div v-for="(item, i) in batchReport" :key="i" class="doc-upload__report-row" :class="{ 'is-fail': !item.ok }">
          <span class="doc-upload__report-mark">{{ item.ok ? '✓' : '✗' }}</span>
          <span class="doc-upload__report-name" :title="item.originalName">{{ item.originalName }}</span>
          <span class="doc-upload__report-msg">{{ item.ok ? `${item.chunkCount} 段${item.renamed ? '（同名另存）' : ''}` : item.error }}</span>
        </div>
      </div>
    </div>

    <!-- 文档列表 -->
    <div class="doc-list">
      <div v-if="loading" class="doc-list__empty">
        <t-loading size="small" />
      </div>
      <template v-else>
        <div v-if="!documents.length" class="doc-list__empty">暂无文档，上传后即可检索</div>
        <div v-for="doc in documents" :key="doc.fileName" class="doc-item">
          <div class="doc-item__main">
            <div class="doc-item__name" :title="doc.fileName">{{ doc.fileName }}</div>
            <div class="doc-item__meta">
              {{ doc.chunkCount }} 个片段
              <!-- 业务标签：排查"为什么搜不到这份文档"时，第一眼看的就是这里有没有业务 id -->
              <span v-if="doc.docType" class="doc-item__tag">{{ docTypeLabel(doc.docType) }}</span>
              <!-- 业务 id 标签按场景字段渲染：招聘显示候选人/岗位，合同显示合同/模板 -->
              <span v-for="tag in bizTagsOf(doc)" :key="tag" class="doc-item__tag is-biz">{{ tag }}</span>
            </div>
          </div>
          <t-popconfirm
            theme="danger"
            content="删除后该文档将无法被检索，确认删除？"
            @confirm="removeDocument(doc)"
          >
            <t-button
              variant="text"
              theme="danger"
              shape="square"
              size="small"
              :loading="deleting === doc.fileName"
              title="删除文档"
            >
              <DeleteIcon />
            </t-button>
          </t-popconfirm>
        </div>
      </template>
    </div>

    <div class="doc-panel__foot">共 {{ documents.length }} 篇 · {{ totalChunks }} 个片段</div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, reactive } from 'vue'
import { MessagePlugin } from 'tdesign-vue-next'
import { DeleteIcon, FileIcon, RefreshIcon, UploadIcon } from 'tdesign-icons-vue-next'
import { authHeaders, clearAuth } from '../api/auth'
// 第二阶段：上传区的业务标签用术语字典渲染；value 枚举保持原样，见下方 computed 的说明。
// 场景化后文档类型与业务字段由后端场景下发，这里用 branding 读场景配置。
import { branding } from '../config/branding'

// 文档条目：后端按 fileName 聚合后的结果，业务标签可能为空（历史语料没有）。
// 业务字段名随场景变化（招聘 candidateId/jobId，合同 contractId/clauseId），
// 所以用索引签名而不是写死两个可选字段。
interface DocItem {
  fileName: string
  fileId?: string // 新版本后端会回传文件 id；旧缓存/老语料可能没有，删文档时要能回落
  chunkCount: number
  createdAt?: number
  docType?: string
  [bizField: string]: unknown
}

// 上传后通知外层刷新候选人面板
const emit = defineEmits<{ changed: [] }>()

const documents = ref<DocItem[]>([])
const loading = ref(false)
const uploading = ref(false)
const deleting = ref('')
const fileInputRef = ref<HTMLInputElement | null>(null)

// 批量上传结果：逐文件保留，成功后展示在上传区下方，失败原因直接可见
interface BatchResultItem {
  ok: boolean
  originalName: string
  chunkCount?: number
  renamed?: boolean
  error?: string
}
const batchReport = ref<BatchResultItem[]>([])
const batchSucceeded = computed(() => batchReport.value.filter(r => r.ok).length)
const batchFailed = computed(() => batchReport.value.filter(r => !r.ok).length)
const uploadProgress = ref('')

// ========== 上传时的业务标签 ==========
// 为什么这三个字段放在上传前而不是上传后补：metadata 只在入库那一刻写进去，
// 补标签要删了重传。字段少、语义清楚，前置填一次成本最低。
//
// 注意：这里的字段名（candidateId / jobId）是**招聘场景**的。
// 换场景（如合同审查）时字段名会变，见下方场景驱动的改造：
// 业务 id 的字段名、哪些文档类型必填、必填项的显示名，全部由后端场景下发，
// 前端不再把招聘字段写死。
type DocType = 'resume' | 'jd' | 'policy' | 'other'
const docType = ref<DocType>('resume')
const candidateOptions = ref<{ label: string; value: string }[]>([])
const jobOptions = ref<{ label: string; value: string }[]>([])

// 场景下发的业务 id 值（键是字段名，值是用户填的 id）
const bizValues = reactive<Record<string, string>>({})

// 第二阶段：业务类型的**显示名**改成从术语字典取，且必须是 computed ——
// 品牌配置是启动后异步到达的响应式对象，写成模块级常量就永远停在默认值了。
// 注意 value（'resume' / 'jd' / 'policy'）是后端数据模型的枚举，绝不能跟着改：
// 改了会让上传的 metadata 与检索 filter 全部对不上，属于真 bug 而不是皮肤问题。
//
// 场景化后：文档类型清单由后端场景下发（recruitment 是 resume/jd/policy/other，
// contract 是 contract/standard/policy/other），显示名也由后端给，
// 前端不再硬编码任何一份枚举表。
const docTypeOptions = computed(() => branding.scenario.docTypes.map(type => ({
  label: branding.scenario.docTypeLabels[type] || type,
  value: type
})))
const docTypeLabel = (type?: string) => {
  if (!type) return ''
  const hit = docTypeOptions.value.find(o => o.value === type)
  return hit ? hit.label : type
}

// 文档条目上的业务 id 标签：按当前场景声明的业务字段逐个取值。
// 场景决定显示哪些字段（招聘：候选人/岗位；合同：合同/模板），
// 没有值的字段不显示——历史语料可能没打业务标签。
function bizTagsOf(doc: DocItem): string[] {
  const tags: string[] = []
  for (const field of branding.scenario.bizFields) {
    const value = doc[field]
    if (typeof value === 'string' && value) tags.push(value)
  }
  return tags
}

// 当前文档类型是否必填某个业务 id，以及必填的是哪个字段
const requiredField = computed(() => branding.scenario.required[docType.value] || '')
// 对照物字段（次实体）：招聘是 jobId，合同是 clauseId。
// 必填字段与对照物字段是同一个时（合同场景 contract 必填 contractId，
// clauseId 只是对照）不会重复渲染——渲染条件是「不是必填字段」或「不同于必填字段」。
const referenceField = computed(() => {
  const ref = branding.scenario.referenceField
  if (!ref) return ''
  return ref === requiredField.value ? '' : ref
})
// 实体（主对象）下拉：招聘是候选人，合同是合同
const entityOptions = computed(() => candidateOptions.value)
// 对照物下拉：招聘是岗位，合同是标准模板
const referenceOptions = computed(() => jobOptions.value)

const totalChunks = computed(() => documents.value.reduce((sum, doc) => sum + doc.chunkCount, 0))

// 统一请求封装：带鉴权 header；非 2xx 时抛出后端返回的错误文案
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

// 拉取文档列表
async function loadDocuments() {
  loading.value = true
  try {
    const data = await request<{ data: DocItem[] }>('/api/documents')
    documents.value = data.data || []
  } catch (err) {
    MessagePlugin.error((err as Error).message)
  } finally {
    loading.value = false
  }
}

// 拉取实体清单 / 对照物清单：让"给谁传文档"选得出来，而不是逼用户背 id。
// 接口路径由后端场景下发（recruitment 是 /api/candidates + /api/jobs，
// contract 是 /api/contracts + /api/standards），前端不硬编码。
async function loadOptions() {
  const entityEndpoint = branding.scenario.entityEndpoint
  const referenceEndpoint = branding.scenario.referenceEndpoint
  if (!entityEndpoint || !referenceEndpoint) return
  try {
    const [entityRes, referenceRes] = await Promise.all([
      request<{ data: Record<string, string>[] }>(entityEndpoint),
      request<{ data: Record<string, string>[] }>(referenceEndpoint)
    ])
    const entityKey = branding.scenario.entityField
    const referenceKey = branding.scenario.referenceField
    const entityLabelKey = branding.scenario.entityLabelField
    const referenceLabelKey = branding.scenario.referenceLabelField
    candidateOptions.value = (entityRes.data || []).map(item => ({
      label: item[entityLabelKey] ? `${item[entityLabelKey]}（${item[entityKey]}）` : String(item[entityKey] ?? ''),
      value: item[entityKey]
    }))
    jobOptions.value = (referenceRes.data || []).map(item => ({
      label: item[referenceLabelKey] || String(item[referenceKey] ?? ''),
      value: item[referenceKey]
    }))
  } catch (err) {
    // 选项拉不到不阻塞上传：仍然可以手输 id
    console.warn('加载业务选项失败', err)
  }
}

// 点上传前先校验必填项：省掉一次"传完才 400"的往返，也避免 uploads 目录留下临时文件。
// 必填规则由场景下发（recruitment: 简历要 candidateId、JD 要 jobId；
// contract: 合同要 contractId），前端不写死任何一份规则表。
function pickFile() {
  const field = requiredField.value
  if (field && !String(bizValues[field] || '').trim()) {
    MessagePlugin.warning(`${branding.scenario.bizFieldLabels[field] || field} 必填`)
    return
  }
  fileInputRef.value?.click()
}

// 上传流程：一次可多选，走 /api/upload-docs 批量接口，服务端逐文件解析 → 切块 → 入库。
// 单文件也走批量接口（后端同样支持），两条路径口径一致，前端只维护一套结果处理。
// 同名文件的处理交给服务端：同一候选人重传=覆盖，不同候选人=自动另存 -2。
async function onFileChange(e: Event) {
  const input = e.target as HTMLInputElement
  const files = Array.from(input.files || [])
  input.value = '' // 清空选择，允许再次上传同一批文件
  if (!files.length) return

  uploading.value = true
  batchReport.value = []
  uploadProgress.value = `0/${files.length}`
  try {
    const form = new FormData()
    for (const file of files) form.append('files', file) // 后端 batchUpload.array('files')
    form.append('docType', docType.value)
    // 业务 id 按场景字段名下发：招聘是 candidateId/jobId，合同是 contractId/clauseId，
    // 订单是 orderId/policyId。只提交场景声明过的字段，不多传也不漏传。
    for (const field of branding.scenario.bizFields) {
      const value = String(bizValues[field] || '').trim()
      if (value) form.append(field, value)
    }
    // 业务属性字段（订单的金额、客户等级）：同样按场景声明下发。
    // 金额是「分」的整数，用户填的是元，这里换算——前端算不好浮点，统一在后端归一，
    // 这里只做单位转换并保证是整数。
    for (const field of branding.scenario.bizAttributes) {
      const raw = String(bizValues[field] || '').trim()
      if (!raw) continue
      if (field === 'amountCents') {
        const yuan = Number(raw)
        if (Number.isFinite(yuan)) form.append(field, String(Math.round(yuan * 100)))
        continue
      }
      form.append(field, raw)
    }

    const data = await request<{
      ok: boolean
      total: number
      succeeded: number
      failed: number
      results: BatchResultItem[]
    }>('/api/upload-docs', { method: 'POST', body: form })

    batchReport.value = data.results || []
    uploadProgress.value = `${data.succeeded}/${data.total}`
    if (data.failed === 0) {
      MessagePlugin.success(`批量入库完成，成功 ${data.succeeded} 个文件`)
    } else if (data.succeeded === 0) {
      MessagePlugin.error(`${data.failed} 个文件全部失败，请查看下方原因`)
    } else {
      MessagePlugin.warning(`批量入库：成功 ${data.succeeded} 个，失败 ${data.failed} 个，请查看下方原因`)
    }
    await Promise.all([loadDocuments(), loadOptions()])
    emit('changed')
  } catch (err) {
    // 整批被拒（格式不符 / 超限 / 业务标签缺失）：后端返回 400，一条错误提示即可
    MessagePlugin.error((err as Error).message)
  } finally {
    uploading.value = false
  }
}

// 删除文档：优先用 fileId 精确定位（同名文件归不同候选人时不会误删），
// 老数据没有 fileId 时回落到 fileName，保证只认文件名的旧后端也照常工作
async function removeDocument(doc: DocItem) {
  deleting.value = doc.fileName
  try {
    const payload = doc.fileId ? { fileId: doc.fileId } : { fileName: doc.fileName }
    const data = await request<{ removed: number }>('/api/documents/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    })
    documents.value = documents.value.filter(item => item.fileName !== doc.fileName)
    MessagePlugin.success(`已删除《${doc.fileName}》，移除 ${data.removed} 个片段`)
    // 删掉的可能是候选人唯一的简历，选项要跟着变
    void loadOptions()
  } catch (err) {
    MessagePlugin.error((err as Error).message)
  } finally {
    deleting.value = ''
  }
}

onMounted(() => {
  void loadDocuments()
  void loadOptions()
})
defineExpose({ loadDocuments, loadOptions })
</script>

<style scoped lang="scss">
.doc-panel {
  height: 100%;
  display: flex;
  flex-direction: column;
  padding: 16px 12px;
  box-sizing: border-box;
  background: var(--td-bg-color-container);
}

.doc-panel__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: var(--td-comp-margin-m);
}

.doc-panel__title {
  display: flex;
  align-items: center;
  gap: var(--td-comp-margin-s);
  font-size: var(--td-font-size-body-medium);
  font-weight: 600;
  color: var(--td-text-color-primary);
}

.doc-panel__title-icon {
  color: var(--td-brand-color);
}

.doc-upload {
  margin-bottom: var(--td-comp-margin-l);
}

/* 三个选择器竖排：左侧栏只有 280px，横排会把占位文案挤成省略号 */
.doc-upload__fields {
  display: flex;
  flex-direction: column;
  gap: var(--td-comp-margin-xs);
  margin-bottom: var(--td-comp-margin-s);
}

.doc-upload__tip {
  margin-top: var(--td-comp-margin-xs);
  font-size: var(--td-font-size-body-small);
  color: var(--td-text-color-placeholder);
  line-height: 1.5;
}

/* 批量结果：成功绿、失败红，失败原因过长时省略但保留 title 悬浮查看 */
.doc-upload__report {
  margin-top: var(--td-comp-margin-s);
  border: 1px solid var(--td-component-stroke);
  border-radius: var(--td-radius-medium);
  padding: var(--td-comp-paddingTB-s) var(--td-comp-paddingLR-s);
  background: var(--td-bg-color-secondarycontainer);
}
.doc-upload__report-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: var(--td-font-size-body-small);
  color: var(--td-text-color-secondary);
  margin-bottom: 2px;
}
.doc-upload__report-row {
  display: flex;
  align-items: baseline;
  gap: 4px;
  font-size: var(--td-font-size-body-small);
  line-height: 1.7;
}
.doc-upload__report-mark { flex: 0 0 auto; color: var(--td-success-color); }
.doc-upload__report-name {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--td-text-color-primary);
}
.doc-upload__report-msg {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--td-text-color-placeholder);
}
.doc-upload__report-row.is-fail .doc-upload__report-mark { color: var(--td-error-color); }
.doc-upload__report-row.is-fail .doc-upload__report-msg { color: var(--td-error-color); }

.doc-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
}

.doc-list__empty {
  display: flex;
  align-items: center;
  justify-content: center;
  padding: var(--td-comp-paddingTB-l);
  font-size: var(--td-font-size-body-small);
  color: var(--td-text-color-placeholder);
  text-align: center;
  line-height: 1.6;
}

.doc-item {
  display: flex;
  align-items: center;
  gap: var(--td-comp-margin-xs);
  padding: var(--td-comp-paddingTB-s) var(--td-comp-paddingLR-s);
  border-radius: var(--td-radius-medium);
  transition: background-color 0.2s;

  &:hover {
    background: var(--td-bg-color-secondarycontainer);
  }
}

.doc-item__main {
  flex: 1;
  min-width: 0;
}

.doc-item__name {
  font-size: var(--td-font-size-body-medium);
  color: var(--td-text-color-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.doc-item__meta {
  margin-top: 2px;
  font-size: var(--td-font-size-body-small);
  color: var(--td-text-color-placeholder);
}

/* 业务标签用极小的胶囊，和"几个片段"同一行，不额外占高度 */
.doc-item__tag {
  display: inline-block;
  margin-left: 4px;
  padding: 0 5px;
  border-radius: var(--td-radius-small);
  background: var(--td-bg-color-secondarycontainer);
  color: var(--td-text-color-secondary);
  line-height: 16px;
}

.doc-item__tag.is-biz {
  background: var(--td-brand-color-light);
  color: var(--td-brand-color);
}

.doc-panel__foot {
  padding-top: var(--td-comp-paddingTB-s);
  border-top: 1px solid var(--td-component-stroke);
  font-size: var(--td-font-size-body-small);
  color: var(--td-text-color-placeholder);
  text-align: center;
}
</style>
