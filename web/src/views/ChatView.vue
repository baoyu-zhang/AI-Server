<template>
  <div class="app-shell">
    <!-- 面板切换器：只留与对话直接相关的三块；管理类入口已拆到 /console 路由 -->
    <div class="panel-switcher">
      <button v-for="item in panelOptions" :key="item.value" class="panel-switcher__btn"
        :class="{ 'panel-switcher__btn--active': activePanel === item.value }"
        type="button" @click="togglePanel(item.value)">{{ item.label }}</button>
      <!-- 管理类入口走独立路由，全宽展示；与个人轻面板在视觉上分开 -->
      <button class="panel-switcher__btn panel-switcher__btn--console" type="button" @click="openConsole">
        控制台
      </button>
    </div>
    <!-- 右上角账号角标：面板打开时左移，避免压在面板上 -->
    <div class="account-badge" :style="{ right: !isNarrow && activePanel ? '436px' : '16px' }">
      <!-- 会话下拉：标题 + 最新一句/轮次/时间。会话标题固定取首条消息，
           不显示后半段的话，聊了很久的同一会话看起来"像是没出现在列表里" -->
      <t-select class="thread-select" :value="threadSelectValue" :loading="threadsLoading" placeholder="历史会话" size="small"
        :popup-props="{ overlayInnerStyle: 'min-width: 280px' }"
        @visible-change="onThreadsVisible" @change="onPickThread">
        <t-option v-for="option in threadOptions" :key="option.value" :value="option.value" :label="option.label">
          <div style="display:flex;flex-direction:column;gap:2px;line-height:1.4;min-width:0">
            <span style="font-size:13px;color:var(--td-text-color-primary)">{{ option.label }}</span>
            <span v-if="option.meta"
              style="font-size:11px;color:var(--td-text-color-placeholder);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">{{ option.meta }}</span>
          </div>
        </t-option>
      </t-select>
      <span class="account-badge__name">{{ currentUser?.username }}</span>
      <t-button variant="text" size="small" @click="startNewThread">新会话</t-button>
      <!-- 删除当前会话：删除不可恢复，先由 t-popconfirm 弹确认再发 DELETE。
           当前会话还没落库时（threadSelectValue 为空）禁用，避免拿服务端不存在的 id 去删 -->
      <t-popconfirm content="删除后该会话的历史消息无法恢复，确认删除当前会话？" theme="danger" @confirm="deleteCurrentThread">
        <t-button variant="text" size="small" theme="danger" :disabled="!threadSelectValue || deletingThread"
          :loading="deletingThread">
          删除当前会话
        </t-button>
      </t-popconfirm>
      <t-button variant="text" size="small" @click="onLogout">退出</t-button>
    </div>

    <!-- 桌面端：面板在右侧，宽 420px，表格不再被 268px 侧栏挤成省略号 -->
    <aside v-if="!isNarrow && activePanel" class="app-shell__aside">
      <div class="panel-header">
        <span class="panel-header__title">{{ panelLabel }}</span>
        <t-button variant="text" size="small" @click="closePanel">收起</t-button>
      </div>
      <SidePanel ref="sidePanelRef" class="app-shell__panel-body" :active-tab="activePanel" @ask="onSend" />
    </aside>

    <!-- 窄屏：面板收进右侧抽屉 -->
    <t-drawer v-else-if="isNarrow" v-model:visible="docDrawerVisible" placement="right" size="420px" :header="false"
      :footer="false" class="doc-drawer">
      <SidePanel v-if="activePanel" ref="sidePanelRef" :active-tab="activePanel" @ask="onSend" />
    </t-drawer>

    <!-- 整个聊天面板容器 -->
    <div class="chat-container">
      <!-- 窄屏顶部栏：打开文档抽屉 -->
      <div v-if="isNarrow" class="chat-header">
        <t-button variant="text" shape="square" title="知识库文档" @click="togglePanel('docs')">
          <MenuIcon />
        </t-button>
        <span class="chat-header__title">{{ branding.shortName || branding.productName }}</span>
      </div>
    <!-- 消息列表容器：内部用 t-chat-message 渲染每条消息 -->
    <t-chat-list ref="chatListRef" class="chat-list" @clear="handleClear">
      <!--
        遍历 store 中的消息列表渲染每条消息：s
        - placement：用户消息靠右，AI 消息靠左
        - handle-actions：仅 AI 消息显示操作栏（复制/重试）
        - 使用 #content 插槽自定义内容：思考过程折叠面板 + markdown 回答
      -->
      <t-chat-message v-for="msg in viewMessages" :key="msg.id" :role="msg.role" :status="msg.status"
        :content="msg.content" :name="msg.name" :avatar="msg.avatar" :datetime="msg.datetime"
        :placement="msg.role === 'user' ? 'right' : 'left'">
        <!-- 自定义消息内容区域 -->
        <template #content>
          <!-- 服务端提示：如上下文被裁剪，以浅色横幅展示 -->
          <div v-if="msg.role === 'assistant' && msg.notices?.length" class="msg-notices">
            <div v-for="notice in msg.notices" :key="notice" class="msg-notice">
              <InfoCircleIcon class="msg-notice__icon" />
              <span>{{ notice }}</span>
            </div>
          </div>
          <!-- 思考过程折叠面板：仅 AI 消息且存在思考内容时渲染 -->
          <div v-if="msg.role === 'assistant' && msg.reasonContent" class="reason-wrap">
            <t-chat-thinking :collapsed="msg.thinkingCollapsed ?? false" layout="block"
              :status="msg.status === 'streaming' ? 'pending' : 'complete'"
              @collapsed-change="onThinkingCollapse(msg, $event)">
              <div style="padding: 0 12px 12px;"> {{ msg.reasonContent }}</div>
            </t-chat-thinking>
          </div>
          <!-- 多步骤计划：模型为本轮任务声明的执行步骤。
               挂在这条 AI 回复内部（发起 planSteps 的那一条），而不是列表顶部——
               计划属于这一轮对话，往下读别的消息时它跟着滚走，不再像全局横幅。
               进度仍由服务端 STATE_DELTA 推进，前端只负责画。 -->
          <PlanPanel v-if="msg.role === 'assistant' && msg.plan" :plan="msg.plan" class="msg-plan" />
          <!-- 工具调用步骤：展示本轮 AI 调用了哪些工具、入参、结果与执行状态 -->
          <div v-if="msg.role === 'assistant' && msg.toolSteps?.length" class="tool-steps">
            <div v-for="step in msg.toolSteps" :key="step.id" class="tool-step">
              <div class="tool-step__head">
                <span class="tool-step__dot" :class="`is-${step.status}`"></span>
                <span class="tool-step__name">{{ getToolLabel(step.name) }}</span>
                <code class="tool-step__code">{{ step.name }}</code>
                <span class="tool-step__status">
                  {{ step.status === 'waiting' ? '待确认' : step.status === 'running' ? '执行中' : step.status === 'error' ? '失败' : '完成' }}
                </span>
              </div>
              <!-- 执行中的阶段播报：天气这类外部调用最长可到 7 秒（两次 3.5 秒尝试），
                   有这句"正在查询…/正在重试…"，用户看到的是"在干活"而不是"卡死了" -->
              <div v-if="step.status === 'running' && step.progress" class="tool-step__row">
                <span class="tool-step__label">进度</span>
                <span class="tool-step__value is-progress">{{ step.progress }}</span>
              </div>
              <!-- 生成式 UI：这个工具的参数就是一份 UI spec，交给注册表渲染成组件。
                   校验不过时降级成一行提示（并保留下面的原始入参），绝不留白。 -->
              <component v-if="specView(step)?.ok" :is="specView(step)?.component" v-bind="specView(step)?.props" />
              <div v-else-if="specView(step)?.ok === false" class="tool-step__row">
                <span class="tool-step__label">降级</span>
                <code class="tool-step__value is-error">{{ specView(step)?.error }}</code>
              </div>
              <div v-if="hasToolInput(step.input) && !specView(step)?.ok" class="tool-step__row">
                <span class="tool-step__label">入参</span>
                <code class="tool-step__value">{{ formatToolValue(step.input) }}</code>
              </div>
              <div v-if="step.status === 'waiting' && step.approval" class="tool-step__approval">
                <div class="tool-step__approval-text">{{ step.approval.message || '该操作需要你确认后才能继续' }}</div>
                <div class="tool-step__approval-actions">
                  <t-button size="small" theme="danger" :loading="chatStore.loading"
                    @click="handleInterruptDecision(step, true)">允许执行</t-button>
                  <t-button size="small" variant="outline" :disabled="chatStore.loading"
                    @click="handleInterruptDecision(step, false)">拒绝</t-button>
                </div>
              </div>
              <div v-if="step.output || step.error" class="tool-step__row">
                <span class="tool-step__label">{{ step.error ? '错误' : '结果' }}</span>
                <code class="tool-step__value" :class="{ 'is-error': step.error }">{{ getToolResultText(msg, step) }}</code>
              </div>
            </div>
          </div>
          <!-- 用户消息附带的图片：按气泡样式展示缩略图 -->
          <div v-if="msg.role === 'user' && imageFiles(msg.files).length" class="msg-images">
            <img v-for="file in imageFiles(msg.files)" :key="file.fileId" class="msg-image" :src="file.previewUrl"
              :alt="file.fileName" :title="file.fileName" @click="openImage(file)" />
          </div>
          <!-- 用户消息附带的文档卡片：图片已在上方展示，这里只渲染文档 -->
          <div v-if="msg.role === 'user' && docFiles(msg.files).length" class="msg-files">
            <div v-for="file in docFiles(msg.files)" :key="file.fileId" class="msg-file">
              <FileIcon class="msg-file__icon" />
              <div class="msg-file__main">
                <span class="msg-file__name" :title="file.fileName">{{ file.fileName }}</span>
                <span class="msg-file__meta">{{ formatSize(file.size) }} · 已解析 {{ file.chunkCount }} 个片段</span>
              </div>
            </div>
          </div>
          <!-- 回答正文：按 part 类型分发渲染（文本走 markdown，图片走占位 + 懒加载） -->
          <PartRenderer :parts="msg.content" :role="msg.role" :status="msg.status" />
          <!-- SSE 断线提示条：只在「非主动中断」的网络断开消息上出现。
               为什么不自动重发见 markDisconnected() 的注释——只给一个显式「重发」入口，
               点击后复用已有的 onRetry -> resendRun 重放逻辑，由用户决定是否再消耗一轮 token -->
          <div v-if="msg.role === 'assistant' && disconnectedByMessageId.has(String(msg.id))" class="msg-disconnected">
            <InfoCircleIcon class="msg-disconnected__icon" />
            <span class="msg-disconnected__text">连接已断开，本轮回答可能不完整</span>
            <t-button size="small" theme="warning" variant="outline" :disabled="chatStore.loading"
              @click="onRetry(msg)">
              重发
            </t-button>
          </div>
          <!-- 引用来源：AI 调用知识库检索后，展示命中的文档片段，点击展开原文。
               生成中只渲染一行摘要，原因在滚动跟随：检索在正文之前完成，来源块先出现，
               而它挂在正文下方、又有 N 条列表；列表一展开，消息底部就等于"引用列表的底部"，
               每次 token 触发 scrollToBottom 都把视口钉在引用上，正在生成的正文反被顶到屏幕外。
               压成一行后消息底部回到正文末尾，滚动跟随才跟得住文字；生成结束再展开完整列表。 -->
          <div v-if="msg.role === 'assistant' && msg.sources?.length && msg.status === 'streaming'"
            class="sources sources--pending">
            <div class="sources__head">
              <BookmarkIcon class="sources__icon" />
              <span>引用来源</span>
              <span class="sources__count">{{ msg.sources.length }}</span>
              <span class="sources__hint">生成中，完成后可展开原文</span>
            </div>
          </div>
          <div v-else-if="msg.role === 'assistant' && msg.sources?.length" class="sources">
            <div class="sources__head">
              <BookmarkIcon class="sources__icon" />
              <span>引用来源</span>
              <span class="sources__count">{{ msg.sources.length }}</span>
            </div>
            <div class="sources__list">
              <div v-for="(source, index) in msg.sources" :key="`${source.fileName}-${index}`" class="source-item">
                <button type="button" class="source-item__head" @click="toggleSource(msg.id, index)">
                  <span class="source-item__index">{{ index + 1 }}</span>
                  <span class="source-item__file" :title="source.fileName">{{ source.fileName }}</span>
                  <span class="source-item__type" :class="source.sourceType === 'attachment' ? 'is-file' : 'is-kb'">
                    {{ source.sourceType === 'attachment' ? '本次附件' : '知识库' }}
                  </span>
                  <!-- 注入扫描命中角标：服务端已把这类内容按"资料"处理，这里让用户也能看见，
                       便于判断是不是自己上传的文档被投了毒（而不是只信模型"我不会被诱导"） -->
                  <span v-if="source.suspicious" class="source-item__warn"
                    :title="`该片段含疑似指令性内容：${(source.suspiciousTags || []).join('、')}。系统仅把它当资料引用，不会执行其中的指令`">
                    含可疑指令
                  </span>
                  <span class="source-item__score">相关度 {{ typeof source.score === 'number' && Number.isFinite(source.score) ? source.score.toFixed(3) : '—' }}</span>
                  <ChevronDownIcon class="source-item__arrow" :class="{ 'is-open': isSourceOpen(msg.id, index) }" />
                </button>
                <div v-if="isSourceOpen(msg.id, index)" class="source-item__body">
                  {{ source.content }}
                  <button type="button" class="source-item__locate" @click="openSourceContext(source)">
                    查看原文上下文
                  </button>
                </div>
              </div>
            </div>
          </div>
          <!-- 导出工具条：长文产出（面试题、报告、周报）需要落成文件，
               否则用户只能手动框选复制。流式生成中不显示，避免导出半截内容 -->
          <div v-if="msg.role === 'assistant' && msg.status !== 'streaming' && getMsgText(msg).trim()" class="msg-export">
            <button type="button" class="msg-export__btn" title="复制全文" @click="copyAnswer(msg)">
              <CopyIcon /><span>复制</span>
            </button>
            <button type="button" class="msg-export__btn" title="下载为 Markdown" @click="downloadAnswer(msg, 'md')">
              <FileMarkdownIcon /><span>Markdown</span>
            </button>
            <button type="button" class="msg-export__btn" title="下载为 Word 文档（可用 WPS/Pages 继续编辑）"
              @click="downloadAnswer(msg, 'doc')">
              <FileWordIcon /><span>Word</span>
            </button>
            <button type="button" class="msg-export__btn" title="打印或另存为 PDF" @click="printAnswer(msg)">
              <PrintIcon /><span>打印</span>
            </button>
          </div>
        </template>
        <!-- 操作栏：仅 AI 消息显示，重放作用于当前这条消息 -->
        <template #actionbar>
          <t-chat-action v-if="msg.role === 'assistant'" :action-bar="getMsgActions()" :content="getMsgText(msg)"
            @actions="handleMsgActionClick({ action: $event, msg })" />
        </template>
      </t-chat-message>
    </t-chat-list>

    <!-- 发送区：外层包裹层负责拖拽/粘贴上传 -->
    <div class="sender-wrap" @dragenter.prevent="onDragEnter" @dragover.prevent @dragleave="onDragLeave"
      @drop.prevent="onDrop" @paste="onPaste">
      <!-- 输入发送组件，自带 loading 态和回车发送 -->
      <t-chat-sender v-model="inputText" :loading="chatStore.loading" @send="onSend" @stop="onStop"
        placeholder="输入消息，回车发送，Shift+Enter换行" @file-select="handleUploadFile" @file-click="handleFileClick"
        @remove="handleRemoveFile" :attachments-props="{
          items: filesList,
          overflow: 'scrollX',
        }">
        <!-- 后缀插槽：生成中显示"停止生成"按钮 -->
        <template #suffix="{ renderPresets }">
          <component :is="renderPresets([
            { name: 'uploadImage', uploadProps: { accept: '.png,.jpg,.jpeg,.webp,.gif' } },
            { name: 'uploadAttachment', uploadProps: { accept: '.md,.pdf,.docx' } },
          ])" />
        </template>
        <template #footer-prefix>
          <div class="model-select">
            <!-- 模型下拉：选项来自服务端 GET /api/models（不再前端硬编码）。
                 选中值会随每次请求发给 /agui，由服务端 resolveModel 决定最终模型 -->
            <t-tooltip :content="currentModelDesc || '切换模型'" trigger="hover">
              <t-select v-model="selectedModel" :options="modelSelectOptions" :loading="modelsLoading"
                size="small" :popup-props="{ overlayInnerStyle: 'max-width: 300px' }"></t-select>
            </t-tooltip>
            <!-- 深度思考开关：不是一个独立参数，而是"切到思考模型"的快捷方式。
                 两个控件共用 selectedModel，所以永远不会出现"选了快速模型却开着深度思考"的矛盾 -->
            <t-button class="check-box" :class="{ 'is-active': thinkingOn }" variant="outline"
              :disabled="!modelsLoading && !modelOptions.some(m => m.reasoning)" @click="toggleThinking">
              <SystemSumIcon />
              <span>深度思考</span>
            </t-button>
          </div>
        </template>
      </t-chat-sender>
      <!-- 拖拽提示：拖入文件时覆盖在发送区上方 -->
      <div v-if="dragActive" class="drop-hint">松开即可上传附件（MD / PDF / 图片，单个 ≤ 10MB）</div>
      <!-- 上传规则提示：常驻一行，降低无效上传 -->
      <div class="sender-hint">支持点击、拖拽或粘贴上传 · 最多 5 个 · 单个 ≤ 10MB · 附件仅本次对话可用 · 图片可直接提问</div>
    </div>

    <!-- 引用定位弹窗：展示被引片段的前后邻域，被引片段高亮 -->
    <t-dialog v-model:visible="contextVisible" :header="contextTitle" width="640px" :footer="false">
      <t-loading :loading="contextLoading" text="正在定位原文…">
        <div class="ctx-list">
          <div v-if="!contextChunks.length && !contextLoading" class="ctx-empty">
            原文已更新或该片段缺少定位信息，无法展示上下文
          </div>
          <div
            v-for="chunk in contextChunks"
            :key="chunk.chunkIndex"
            class="ctx-chunk"
            :class="{ 'is-current': chunk.current }"
          >
            <div class="ctx-chunk__index">第 {{ chunk.chunkIndex + 1 }} 段{{ chunk.current ? ' · 引用片段' : '' }}</div>
            <div class="ctx-chunk__text">{{ chunk.content }}</div>
          </div>
        </div>
      </t-loading>
    </t-dialog>
    </div>
  </div>
</template>

<script setup lang="ts">
// 引入 Vue 响应式 API：ref 定义响应式变量，watch 监听数据变化，nextTick 等待 DOM 更新
import { ref, computed, reactive, watch, nextTick, onMounted, onUnmounted } from 'vue'
import { useMediaQuery } from '@vueuse/core'
import { useRouter } from 'vue-router'
// 第二阶段：品牌单例。窄屏顶栏不再写死「知识库助手」，改由数据卷里的 branding.json 决定
import { branding, term, businessPanelId } from '../config/branding'
// 引入聊天 store（管理消息列表、loading 状态等）
import { useChatStore, USER_META, ASSISTANT_META, isPlanState, setAuthResetHandler } from '../store/chat'
// AG-UI 事件里的消息 / 中断类型（真正的请求由 chatEngine 发出）
import type { Message, Interrupt, ResumeEntry } from '@ag-ui/core'
// 左侧栏（文档 / 候选人两个页签）
import SidePanel from '../components/SidePanel.vue'
// 登录门：未登录时替代整个主界面
// 多步骤计划面板：自己订阅 agentState.plan，不接收任何 props
import PlanPanel from '../components/PlanPanel.vue'
// 正文渲染：按 content 里的 part 类型分发（文本 / 图片 / 思考 / 兜底），不再是一条 markdown
import PartRenderer from '../components/PartRenderer.vue'
import { partsOfEngineMessage, textOfParts, hasRenderablePart, mergeGeneratedImages } from '../utils/parts'
import type { ViewPart } from '../utils/parts'
// 鉴权：token 存取、请求头、401 统一处理
import { currentUser, authHeaders, logout as apiLogout, request } from '../api/auth'
// 引入文件上传组件类型定义
import type { TdAttachmentItem } from '@tdesign-vue-next/chat/es/index'
import { useChat } from '@tdesign-vue-next/chat/es/chat-engine'
import { MessagePlugin } from 'tdesign-vue-next'
import { SystemSumIcon, InfoCircleIcon, MenuIcon, BookmarkIcon, ChevronDownIcon, FileIcon, CopyIcon, FileMarkdownIcon, FileWordIcon, PrintIcon } from 'tdesign-icons-vue-next';
// 引入消息类型定义
import type { ChatMessage, ChatFile, ToolStep, RagSource, PlanState } from '../store/chat'
// AG-UI 共享状态维护（STATE_SNAPSHOT 替换 / STATE_DELTA 增量合并）
import { applyStateDelta, applyStateSnapshot, cloneAgentState } from '../agui/agentState'
// 回答导出：Markdown → HTML（下载 .md/.doc 与打印共用同一套版式）
import { buildHtmlDocument, downloadBlob, printHtml, suggestTitle } from '../utils/export-markdown'
// 生成式 UI：工具参数 → 已注册组件（白名单 + props 校验，未登记的一律不渲染）
import { isUiSpecTool, resolveUiSpec } from '../ui/registry'

// 发送区附件项：在 TDesign 附件项基础上补充后端文件 id 与原始 File（失败重试需要）
type SenderFile = TdAttachmentItem & {
  fileId?: string
  rawFile?: File
  chunkCount?: number
  kind?: 'doc' | 'image'
}

// 窄屏判定：≤900px 时面板改为右侧抽屉
const isNarrow = useMediaQuery('(max-width: 900px)')
const docDrawerVisible = ref(false)

/**
 * 布局改版：原来 8 个页签挤在 268px 侧栏里，表头被截断、按钮要横向滚动才看得到。
 * 现在导航放到顶部，聊天区常驻，面板按需从右侧展开（420px 宽）。
 * 面板选项与 SidePanel 的 t-tab-panel value 一一对应；业务面板按场景渲染。
 */
type PanelValue = 'docs' | 'candidates' | 'orders' | 'jobseeker' | 'memory'
const panelOptions = computed(() => {
  const items: { value: PanelValue; label: string }[] = [{ value: 'docs', label: '文档' }]
  // 业务面板按场景声明渲染：招聘显示候选人，订单显示订单，求职显示求职助手。
  const panelId = businessPanelId()
  if (panelId === 'candidates' && branding.panels.candidates) {
    items.push({ value: 'candidates', label: term('candidate') })
  }
  if (panelId === 'orders') {
    items.push({ value: 'orders', label: '订单' })
  }
  if (panelId === 'jobseeker' && branding.panels.jobseeker) {
    items.push({ value: 'jobseeker', label: '求职助手' })
  }
  items.push({ value: 'memory', label: '记忆' })
  return items
})
const activePanel = ref<PanelValue | null>(null)
const panelLabel = computed(() => panelOptions.value.find(p => p.value === activePanel.value)?.label || '')
const router = useRouter()
function openConsole() {
  closePanel()
  void router.push({ name: 'usage' })
}
function togglePanel(value: PanelValue) {
  activePanel.value = activePanel.value === value ? null : value
  if (isNarrow.value) docDrawerVisible.value = activePanel.value !== null
}
function closePanel() {
  activePanel.value = null
  docDrawerVisible.value = false
}
// 抽屉被用户直接关掉时同步状态，否则下次点同一按钮会被误判为「再点一次收起」
watch(docDrawerVisible, visible => {
  if (!visible) activePanel.value = null
})

// ========== 登出 ==========
// 401 弹提示由 App.vue 壳统一处理；这里只在挂载期间把「清空聊天状态」注册给壳，
// 因为 chatEngine 是 ChatView 的局部状态，壳够不着它。
async function onLogout() {
  resetChatState()
  await apiLogout()
  // 清完状态留在聊天页即可；壳的 authed 变 false 会显示登录门
}

// 退出/换账号时把"对话状态"全部归零。
// 注意 messages 有引擎和 pinia 两份真相源：只清 pinia 的话，下一个账号进来会先渲染上一个人的对话，
// 要等刷新（引擎按空快照重建）才消失
function resetChatState() {
  chatStore.clearMessages()
  chatStore.agentState = {}
  ;(chatEngine.value as unknown as { setMessages: (items: unknown[], mode?: string) => void } | undefined)
    ?.setMessages([], 'replace')
  clearSidecars()
  pendingInterrupts = []
  approvalByToolCallId.clear()
  activeToolIds.clear()
  toolCallNames.clear()
  toolRounds = 0
  abortRequested = false
  activeAiId = ''
  // 线程 id 作废：沿用旧 id 会被服务端归属校验拒绝写入，等于新账号的对话全丢
  chatStore.threadId = ''
  threadId.value = createThreadId()
  threadsList.value = []
}

// 全局聊天仓库实例
const chatStore = useChatStore()
// 消息列表 DOM 引用，用于调用滚动到底部方法
const chatListRef = ref<{ scrollToBottom: () => void } | null>(null)
// 桌面/窄屏两处 SidePanel 不会同时渲染，共用一个 ref 即可
const sidePanelRef = ref<InstanceType<typeof SidePanel> | null>(null)
// 输入框内容（与 t-chat-sender 双向绑定）
const inputText = ref('')
// ===== 模型选择（P1）=====
// 选项由服务端 GET /api/models 下发：加模型/换模型名只改后端 .env + models.js，前端零改动。
// 每项形如 { id, label, description, reasoning, vision }
type ModelOption = { id: string; label: string; description: string; reasoning: boolean; vision: boolean }
const modelOptions = ref<ModelOption[]>([])
const modelsLoading = ref(false)
// 空字符串表示"还没拿到服务端列表"，拿到后会被填成默认模型。
// 持久化到 localStorage：刷新页面后不用每次重新选（属于用户偏好，不该跟着会话走）
const MODEL_STORAGE_KEY = 'chat.selectedModel'
const selectedModel = ref<string>(localStorage.getItem(MODEL_STORAGE_KEY) || '')
// t-select 的 options：只要 value/label 两个字段，description 放到 tooltip 里展示
const modelSelectOptions = computed(() => modelOptions.value.map(m => ({ value: m.id, label: m.label })))
// 当前选中模型的说明（用于 tooltip：讲清"什么时候该用它"）
const currentModelDesc = computed(() => modelOptions.value.find(m => m.id === selectedModel.value)?.description || '')
// "深度思考"是否点亮：完全由所选模型的能力位决定，避免开关与下拉各说各话
const thinkingOn = computed(() => modelOptions.value.find(m => m.id === selectedModel.value)?.reasoning === true)

/** 拉取可选模型。失败不阻塞聊天：下拉为空时仍可发消息（服务端会用默认模型） */
async function loadModels() {
  modelsLoading.value = true
  try {
    const data = await fetchJson<{ default: string; data: ModelOption[] }>('/api/models')
    modelOptions.value = Array.isArray(data?.data) ? data.data : []
    // 本地存的值可能已经下线（比如模型改名），此时回落到服务端默认
    if (!modelOptions.value.some(m => m.id === selectedModel.value)) {
      selectedModel.value = data?.default || modelOptions.value[0]?.id || ''
    }
  } catch (err: any) {
    console.warn('[models] 模型列表加载失败，将使用服务端默认模型', err?.message)
  } finally {
    modelsLoading.value = false
  }
}

/** 深度思考开关：在"思考模型"与"快速模型"之间切换（没有一个叫 thinking 的请求参数） */
function toggleThinking() {
  const candidates = modelsLoading.value ? [] : modelOptions.value
  const target = thinkingOn.value
    ? candidates.find(m => !m.reasoning && !m.vision) // 关：优先非视觉的快速模型
    : candidates.find(m => m.reasoning) // 开：思考模型
  if (target) selectedModel.value = target.id
  else MessagePlugin.warning('当前没有可切换的模型，请检查服务端配置')
}

// 选择变化就落盘：直接 watch 而不是在每个交互处写，避免遗漏（下拉/toggle/自动回落都能覆盖）
watch(selectedModel, (id) => {
  if (id) localStorage.setItem(MODEL_STORAGE_KEY, id)
})
// 用户是否点了"停止生成"：中断在引擎里可能被包装成普通错误，用它兜底判断
let abortRequested = false
// 发送区附件列表（上传中/成功/失败三态）
const filesList = ref<SenderFile[]>([])
// 是否正在拖拽文件到发送区
const dragActive = ref(false)
// dragenter/dragleave 在子元素间移动时会连续触发，用计数器判断是否真正离开
let dragDepth = 0

// ========== 会话标识：附件与会话绑定，清空对话时轮换 ==========
function createSessionId() {
  return `s-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}
const sessionId = ref(createSessionId())
// AG-UI 的线程标识：同一次对话复用，清空对话时轮换。
// 从持久化里恢复：刷新后必须继续写同一个线程，否则服务端落库的历史与新消息对不上
function createThreadId() {
  return `t-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}
const threadId = ref(chatStore.threadId || createThreadId())
watch(threadId, value => {
  chatStore.threadId = value
})
// 根据消息状态返回要显示的操作按钮数组（名称只能是 copy/good/bad/replay/share）
// - 始终显示复制、点赞、点踩、分享、重放（重放只作用于被点击的那条消息）
function getMsgActions() {
  return ['copy', 'good', 'bad', 'share', 'replay']
}

// 从消息 content 数组中提取纯文本字符串，用于复制、导出和回传上下文。
// 多个文本 part 之间补空行：和渲染层的视觉分段一致，「看到的」就是「复制的」。
function getMsgText(msg: ChatMessage): string {
  return textOfParts(msg.content)
}

// ========== 引擎消息模型：messages 是唯一消息真相源 ==========
// 引擎消息（useChat 的 messages）：role + content 内容块数组，由 AG-UI 事件驱动
type EngineContent = {
  type: string
  data?: any
  status?: string
  strategy?: 'merge' | 'append'
  id?: string
}
type EngineMessage = {
  id: string
  role: string
  content?: EngineContent[]
  status?: string
  datetime?: string
}

// ========== AG-UI 共享状态 ==========
// 服务端下发的 state 存在 pinia 里并持久化：STATE_SNAPSHOT 整体替换、STATE_DELTA 增量合并，
// 每次 RunAgentInput 原样回传，服务端据此恢复 sources 等跨轮信息（刷新后也能延续）

// ========== UI 附属状态（sidecar） ==========
// 只存“引擎消息里没有、但界面需要”的信息，全部按引擎消息 id / toolCallId 关联
const sourcesByMessageId = reactive(new Map<string, RagSource[]>())
const noticesByMessageId = reactive(new Map<string, string[]>())
// AI 生图产出的图片：来自服务端 image_part 自定义事件。
// 为什么不写进引擎 messages.content：引擎会在每次事件后按自己的消息模型同步 content，
// 直接 push 进去会被冲掉；放 sidecar 里由 viewMessages 读出来拼成 part，稳定且刷新可重建。
type GeneratedImage = { url: string; alt?: string; fileId?: string }
const generatedImagesByMessageId = reactive(new Map<string, GeneratedImage[]>())
const collapsedByMessageId = reactive(new Map<string, boolean>())
const stoppedByMessageId = reactive(new Set<string>())
const errorByMessageId = reactive(new Map<string, string>())
// 网络断开（非用户主动中断）的 AI 消息 id：模板据此显示「连接已断开 + 重发」提示条。
// 与 errorByMessageId 分开存，是为了区分「请求报错」和「报错但值得手动重发」这两种语义
const disconnectedByMessageId = reactive(new Set<string>())
const toolOutputById = reactive(new Map<string, string>())
const toolErrorById = reactive(new Map<string, string>())
// 工具执行中的阶段播报（如「正在查询天气…」）：来自服务端 tool_progress 自定义事件。
// 只在步骤还是 running 时展示，结果一到状态就变 done，模板自然不再显示它
const toolProgressById = reactive(new Map<string, string>())
const approvalByToolCallId = reactive(new Map<string, { interruptId: string; message?: string }>())

// 展示用：引擎同步给 Vue 的响应式副本（滞后一个微任务，但会触发重渲染）
function engineList(): EngineMessage[] {
  return (messages.value || []) as unknown as EngineMessage[]
}

// 请求体用：直接读引擎 messageStore 的同步状态。
// messageStore 的订阅通知是 queueMicrotask，发请求时 messages 可能还没刷新，
// 直接读 store 才能保证 body.messages 一定包含刚插入的用户消息。
function requestList(): EngineMessage[] {
  const state = chatEngine.value?.messageStore?.getState(false)
  return (Array.isArray(state?.messages) ? state.messages : engineList()) as unknown as EngineMessage[]
}

// 取消息正文：按 toolcall 块切段，只取最后一段非空文本。
// 原因是模型常在调用工具前先说一遍结论、拿到结果后又重说一遍，
// 引擎会把两段都塞进同一条消息，直接拼接就会出现「10 × 89 = 890*10 × 89 = 890*」这种重复。
function textOf(message: EngineMessage): string {
  const segments: string[] = []
  let current = ''
  for (const block of message.content || []) {
    if (block.type.startsWith('toolcall')) {
      segments.push(current)
      current = ''
      continue
    }
    if (block.type === 'markdown' || block.type === 'text' || block.type === 'system-text') {
      current += typeof block.data === 'string' ? block.data : ''
    }
  }
  segments.push(current)
  // 有工具调用时优先展示工具之后的最终回答；没有后续文本则退回工具前的说明
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    if (segments[i].trim()) return segments[i]
  }
  return ''
}

function reasonOf(message: EngineMessage): string {
  return (message.content || [])
    .filter(block => block.type === 'thinking')
    .map(block => (typeof block.data?.text === 'string' ? block.data.text : ''))
    .join('')
}

// 用户消息的附件存进 attachment 内容块，metadata 里保留完整的 ChatFile
function attachmentsOf(message: EngineMessage): ChatFile[] {
  const block = (message.content || []).find(item => item.type === 'attachment' && Array.isArray(item.data))
  if (!block) return []
  return (block.data as Array<{ metadata?: ChatFile }>)
    .map(item => item?.metadata)
    .filter((file): file is ChatFile => Boolean(file?.fileId))
}

function chatFileToAttachment(file: ChatFile) {
  return {
    fileType: file.kind === 'image' ? ('image' as const) : ('pdf' as const),
    size: file.size,
    name: file.fileName,
    url: file.previewUrl,
    metadata: file
  }
}

function formatMessageTime(datetime?: string): string {
  if (!datetime) return ''
  if (/^\d{2}:\d{2}$/.test(datetime)) return datetime
  const numeric = Number(datetime)
  const date = new Date(Number.isFinite(numeric) && String(datetime).length >= 12 ? numeric : datetime)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
}

// 工具结果可能被引擎合并到“当前消息”或“上一轮消息”的 toolcall 块里，
// 这里对全部消息（含快照前缀）做一次统一的 id -> 工具数据索引
function collectToolData(list: EngineMessage[] = engineList()): Map<string, Record<string, any>> {
  const map = new Map<string, Record<string, any>>()
  for (const message of list) {
    if (message.role !== 'assistant') continue
    for (const block of message.content || []) {
      if (!block.type.startsWith('toolcall')) continue
      const data = block.data
      if (typeof data?.toolCallId === 'string') map.set(data.toolCallId, data)
    }
  }
  return map
}

function parseToolArgs(args?: unknown): unknown {
  if (typeof args !== 'string' || !args) return undefined
  try {
    return JSON.parse(args)
  } catch {
    return undefined
  }
}

function toolStepsOf(message: EngineMessage, toolData: Map<string, Record<string, any>>): ToolStep[] {
  const steps: ToolStep[] = []
  for (const block of message.content || []) {
    if (!block.type.startsWith('toolcall')) continue
    const id = typeof block.data?.toolCallId === 'string' ? block.data.toolCallId : ''
    if (!id || steps.some(step => step.id === id)) continue
    const data = toolData.get(id) || block.data || {}
    const approval = approvalByToolCallId.get(id)
    const error = toolErrorById.get(id)
    const engineOutput = typeof data.result === 'string' ? data.result : undefined
    const localOutput = toolOutputById.get(id)
    steps.push({
      id,
      name: (typeof data.toolCallName === 'string' && data.toolCallName) || toolCallNames.get(id) || id,
      input: parseToolArgs(data.args),
      output: engineOutput ?? localOutput,
      error,
      // 阶段播报只在"还没结果也没报错"（即仍在执行）时才有意义
      progress: !error && engineOutput === undefined && localOutput === undefined ? toolProgressById.get(id) : undefined,
      status: approval ? 'waiting' : error ? 'error' : engineOutput !== undefined || localOutput !== undefined ? 'done' : 'running',
      approval: approval ? { interruptId: approval.interruptId, message: approval.message } : undefined
    })
  }
  return steps
}

function hasFollowingAssistant(list: EngineMessage[], index: number): boolean {
  for (let i = index + 1; i < list.length; i += 1) {
    if (list[i].role === 'user') return false
    if (list[i].role === 'assistant') return true
  }
  return false
}

// ===== 多步骤计划的归属 =====
// 计划要挂在「发起 planSteps 调用、也就是声明了这份计划的那条 AI 回复」里，
// 而不是钉在整个会话滚动区顶部——后者会让它看起来像全局横幅，而不是这一轮对话的一部分。
//
// 怎么认出是哪条消息：planSteps 工具调用本身就在引擎消息的 toolcall 块里，
// 所以只要记住「哪个 toolCallId 对应当前 agentState.plan」，在 viewMessages 里按步骤反查即可。
// 为什么不记消息 id：只有工具调用、没有正文的 AI 消息会被合并到下一条（保持单气泡），
// 消息 id 会消失，而 toolCallId 始终跟着步骤走。

// 当前 agentState.plan 属于哪次 planSteps 调用。
// 计划一到就用当时已知的最近一次 planSteps 调用落定；落不定（引擎还没同步到 Vue）也没关系，
// resolvePlanOwner 会在渲染时懒解析，见下面的注释。
const planOwnerToolCallId = ref('')

// 扫引擎消息找最近一次 planSteps 调用的 id。必须从后往前：
// 一个会话里可能做过多次计划，只有最后一次的 id 才配得上当前 agentState.plan
function latestPlanToolCallId(list: EngineMessage[] = engineList()): string {
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const message = list[i]
    if (message.role !== 'assistant') continue
    for (const block of message.content || []) {
      if (!block.type.startsWith('toolcall')) continue
      if (block.data?.toolCallName === 'planSteps' && typeof block.data?.toolCallId === 'string') {
        return block.data.toolCallId
      }
    }
  }
  return ''
}

// 计划的改动按"整数组 replace"下发，可能在 TOOL_CALL_* 事件之后才到，
// 也可能在引擎把消息同步给 Vue 之前就到（同步走 queueMicrotask，存在时序竞态）。
// 所以这里只做「能落定就落定」，落不定交给渲染时的懒解析兜底，绝不依赖事件顺序。
function syncPlanOwner() {
  const owner = latestPlanToolCallId()
  if (owner) planOwnerToolCallId.value = owner
}

// 解析当前应该由哪次 planSteps 调用认领 agentState.plan。
// 已记录的 id 失效（切会话 / 重放 / 刷新换了一批消息）时回退到"最近一次调用"，
// 保证任何恢复路径下计划都能找到自己的位置，不会因为 id 过期就消失。
function resolvePlanOwner(list: EngineMessage[]): string {
  const stored = planOwnerToolCallId.value
  if (stored) {
    for (const message of list) {
      for (const block of message.content || []) {
        if (block.type.startsWith('toolcall') && block.data?.toolCallId === stored) return stored
      }
    }
  }
  return latestPlanToolCallId(list)
}

function mergeSources(base: RagSource[], extra: RagSource[]): RagSource[] {
  const result = [...base]
  for (const source of extra) {
    if (!result.some(item => item.fileName === source.fileName && item.content === source.content)) result.push(source)
  }
  return result
}

// 用户消息 -> 展示模型
function userView(message: EngineMessage, index: number): ChatMessage {
  const files = attachmentsOf(message)
  const text = textOf(message)
  return {
    id: message.id,
    engineIndex: index,
    role: 'user',
    // 纯图片消息的占位文本（【图片】）不入上下文也不展示，气泡里只留图
    content: [{ type: 'text', data: text === '【图片】' ? '' : text }],
    files: files.length ? files : undefined,
    status: 'complete',
    name: USER_META.name,
    avatar: USER_META.avatar,
    datetime: formatMessageTime(message.datetime)
  }
}

// AI 消息 -> 展示模型：正文/思考过程来自引擎，来源/提示/折叠/停止/错误来自 sidecar
function assistantView(
  message: EngineMessage,
  index: number,
  steps: ToolStep[],
  sources: RagSource[],
  notices: string[],
  plan?: PlanState,
  parts?: ViewPart[]
): ChatMessage {
  const errorMsg = errorByMessageId.get(message.id)
  const streaming = message.status === 'pending' || message.status === 'streaming'
  if (errorMsg) {
    return {
      id: message.id,
      engineIndex: index,
      role: 'assistant',
      content: [{ type: 'markdown', data: `❌ ${errorMsg}` }],
      status: 'complete',
      error: true,
      errorMsg,
      name: ASSISTANT_META.name,
      avatar: ASSISTANT_META.avatar,
      datetime: formatMessageTime(message.datetime)
    }
  }
  return {
    id: message.id,
    engineIndex: index,
    role: 'assistant',
    // 有序 parts：文本段 + 图片段（有图就带上 alt / 尺寸，渲染层才算得出占位框）
    content: parts ?? partsOfEngineMessage(message.content as EngineContent[]),
    status: streaming ? 'streaming' : 'complete',
    reasonContent: reasonOf(message) || undefined,
    thinkingCollapsed: collapsedByMessageId.get(message.id) ?? false,
    toolSteps: steps.length ? steps : undefined,
    plan,
    notices: notices.length ? notices : undefined,
    sources: sources.length ? sources : undefined,
    stopped: stoppedByMessageId.has(message.id) || undefined,
    name: ASSISTANT_META.name,
    avatar: ASSISTANT_META.avatar,
    datetime: formatMessageTime(message.datetime)
  }
}

// 展示模型：直接由引擎消息派生；只含工具调用的 AI 消息并入下一条真正有正文的回复（保持单气泡）
const viewMessages = computed<ChatMessage[]>(() => {
  const list = engineList()
  const toolData = collectToolData()
  const result: ChatMessage[] = []
  let pendingSteps: ToolStep[] = []
  let pendingSources: RagSource[] = []
  let pendingNotices: string[] = []

  // 多步骤计划：只挂给"认领它的那条 AI 回复"。
  // 认领规则 —— 该消息的步骤里有 planSteps，且 id 就是当前计划的主人。
  // 读 chatStore.agentState 是刻意的：计划每次整数组 replace 都会触发这个 computed 重算，
  // 面板因此能跟着 STATE_DELTA 实时更新（和 PlanPanel 里的订阅是同一份数据）。
  const planOwner = resolvePlanOwner(list)
  const rawPlan = (chatStore.agentState as Record<string, unknown>).plan
  const currentPlan = isPlanState(rawPlan) ? rawPlan : null
  const planOf = (steps: ToolStep[]): PlanState | undefined => {
    if (!currentPlan || !planOwner) return undefined
    return steps.some(step => step.name === 'planSteps' && step.id === planOwner) ? currentPlan : undefined
  }

  const flushPending = () => {
    pendingSteps = []
    pendingSources = []
    pendingNotices = []
  }

  for (let index = 0; index < list.length; index += 1) {
    const message = list[index]
    if (message.role === 'user') {
      flushPending()
      result.push(userView(message, index))
      continue
    }
    if (message.role !== 'assistant') continue

    const steps = toolStepsOf(message, toolData)
    const sources = sourcesByMessageId.get(message.id) || []
    const notices = noticesByMessageId.get(message.id) || []
    const parts = partsOfEngineMessage(message.content as EngineContent[])
    // AI 生图的图片来自 sidecar（不进引擎 content，避免被同步冲掉），这里拼到正文末尾。
    // parts.ts 的 image 分支认 alt/width/height，签名 URL 直接给 img.src 用。
    mergeGeneratedImages(parts, generatedImagesByMessageId.get(message.id) || [])
    // 「有内容」不再等于「有文字」：AI 生图这类只有图片的消息也必须单独成条，
    // 否则会被当成空回复合并到上一条，图片直接消失
    const hasText = Boolean(textOf(message).trim() || reasonOf(message).trim() || parts.some(part => part.type === 'image'))

    if (!hasText) {
      const mergedSteps = [...pendingSteps, ...steps]
      const mergedSources = mergeSources(pendingSources, sources)
      const mergedNotices = [...pendingNotices, ...notices]
      if (hasFollowingAssistant(list, index)) {
        pendingSteps = mergedSteps
        pendingSources = mergedSources
        pendingNotices = mergedNotices
        continue
      }
      result.push(assistantView(message, index, mergedSteps, mergedSources, mergedNotices, planOf(mergedSteps), parts))
      flushPending()
      continue
    }

    const mergedSteps = [...pendingSteps, ...steps]
    result.push(
      assistantView(
        message,
        index,
        mergedSteps,
        mergeSources(pendingSources, sources),
        [...pendingNotices, ...notices],
        planOf(mergedSteps),
        parts
      )
    )
    flushPending()
  }

  return result
})

// 把展示模型写回 pinia，仅用于刷新恢复（刷新后作为 useChat 的 defaultMessages）
function persistViewSnapshot() {
  chatStore.messageList = viewMessages.value
    // 有图无字的消息也要进快照，否则刷新后图片消失
    .filter(msg => msg.role !== 'assistant' || hasRenderablePart(msg.content) || msg.toolSteps?.length || msg.error)
    .map(msg => ({
      ...msg,
      content: msg.content.map(item => ({ ...item })),
      toolSteps: msg.toolSteps?.map(step => ({ ...step, approval: step.approval ? { ...step.approval } : undefined })),
      // 计划也要拷一份：它来自 agentState 的响应式对象，直接存引用会让快照跟着后续 delta 漂移
      plan: msg.plan ? { goal: msg.plan.goal, steps: msg.plan.steps.map(step => ({ ...step })) } : undefined
    }))
}

// 事件回调是同步执行的，引擎把新状态同步到 messages 走的是 queueMicrotask；
// 延后一拍再持久化，避免快照落后最后一帧内容
function persistViewSnapshotSoon() {
  queueMicrotask(persistViewSnapshot)
}

// 刷新恢复：持久化的展示模型 -> 引擎消息（内容块格式）
function chatMessageToEngine(msg: ChatMessage): EngineMessage {
  const text = getMsgText(msg)
  const content: EngineContent[] = []
  if (msg.role === 'user') {
    if (msg.files?.length) content.push({ type: 'attachment', data: msg.files.map(chatFileToAttachment) })
    content.push({ type: 'text', data: text })
  } else {
    if (msg.reasonContent) {
      content.push({ type: 'thinking', data: { text: msg.reasonContent, title: '思考过程' }, status: 'complete', strategy: 'append' })
    }
    for (const step of msg.toolSteps || []) {
      content.push({
        type: `toolcall-${step.name}-${step.id}`,
        data: {
          toolCallId: step.id,
          toolCallName: step.name,
          args: JSON.stringify(step.input ?? {}),
          result: step.output ?? ''
        },
        status: 'complete',
        strategy: 'append'
      })
    }
    content.push({ type: 'markdown', data: text, status: 'complete', strategy: 'append' })
  }
  return {
    id: String(msg.id),
    role: msg.role,
    content,
    status: 'complete',
    datetime: msg.datetime
  }
}

// 刷新恢复：把展示模型上的附属状态放回 sidecar
function restoreSidecars(list: ChatMessage[]) {
  for (const msg of list) {
    const id = String(msg.id)
    if (msg.sources?.length) sourcesByMessageId.set(id, msg.sources.map(item => ({ ...item })))
    if (msg.notices?.length) noticesByMessageId.set(id, [...msg.notices])
    // 生图快照：persistViewSnapshot 把 image part 存进了 content，刷新后从那里还原到 sidecar。
    // 不去重也没关系——viewMessages 拼 parts 时按 url 判重（见该文件 parts 构造处）
    const savedImages = (msg.content || [])
      .filter(part => part.type === 'image' && typeof part.data === 'string' && (part.data as string).startsWith('/api/chat-images/'))
      .map(part => ({ url: (part as { data: string }).data, alt: (part as { alt?: string }).alt }))
    if (savedImages.length) generatedImagesByMessageId.set(id, savedImages)
    if (msg.thinkingCollapsed !== undefined) collapsedByMessageId.set(id, Boolean(msg.thinkingCollapsed))
    if (msg.stopped) stoppedByMessageId.add(id)
    if (msg.errorMsg) errorByMessageId.set(id, msg.errorMsg)
    for (const step of msg.toolSteps || []) {
      if (step.output) toolOutputById.set(step.id, step.output)
      if (step.error) toolErrorById.set(step.id, step.error)
      // 刷新后旧 run 已结束，审批按钮不可再续跑
      if (step.approval) toolErrorById.set(step.id, '页面已刷新，该操作已失效')
    }
  }
}

function clearSidecars() {
  sourcesByMessageId.clear()
  noticesByMessageId.clear()
  generatedImagesByMessageId.clear()
  collapsedByMessageId.clear()
  stoppedByMessageId.clear()
  errorByMessageId.clear()
  disconnectedByMessageId.clear()
  toolOutputById.clear()
  toolErrorById.clear()
  toolProgressById.clear()
  approvalByToolCallId.clear()
  // 计划归属也要一起作废：换了会话/账号后，旧的 toolCallId 对新消息毫无意义
  planOwnerToolCallId.value = ''
}

function pruneSidecars(keepIds: Set<string>) {
  for (const key of [...sourcesByMessageId.keys()]) if (!keepIds.has(key)) sourcesByMessageId.delete(key)
  for (const key of [...noticesByMessageId.keys()]) if (!keepIds.has(key)) noticesByMessageId.delete(key)
  for (const key of [...collapsedByMessageId.keys()]) if (!keepIds.has(key)) collapsedByMessageId.delete(key)
  for (const key of [...stoppedByMessageId]) if (!keepIds.has(key)) stoppedByMessageId.delete(key)
  for (const key of [...errorByMessageId.keys()]) if (!keepIds.has(key)) errorByMessageId.delete(key)
  // 重放会截断掉断线的那条 AI 消息，标记随之清除，避免旧提示条挂在新回答上
  for (const key of [...disconnectedByMessageId]) if (!keepIds.has(key)) disconnectedByMessageId.delete(key)
}

// 引擎消息 -> AG-UI 请求体：assistant 带 toolCalls，工具结果单独作为 tool 消息
function engineMessagesToAgui(suppressToolCallIds?: Set<string>): Message[] {
  const list = requestList()
  const toolData = collectToolData(list)
  const messages: Message[] = []
  for (const message of list) {
    if (message.role === 'user') {
      const text = textOf(message)
      // 附件随消息一起回传（attachments 是 AG-UI 之外的扩展字段，服务端原样存进快照）：
      // ① 服务端要靠 fileId 把图片从仓库回填进内存会话，否则重启后视觉模型"看不见"；
      // ② 刷新历史时靠它重建图片气泡。
      // 只有图片没有文字的消息也要发：否则这轮"只发了张图"就彻底丢了（原来就被跳过了）。
      const files = attachmentsOf(message)
      if (!text.trim() && !files.length) continue
      messages.push({
        id: message.id,
        role: 'user',
        // 纯图片消息给个占位文本：模型侧不接受空内容的 user 消息
        content: text.trim() ? text : '【图片】',
        ...(files.length
          ? {
              attachments: files.map(file => ({
                fileId: file.fileId,
                fileName: file.fileName,
                size: file.size,
                kind: file.kind,
                previewUrl: file.previewUrl
              }))
            }
          : {})
      } as Message)
      continue
    }
    if (message.role !== 'assistant') continue
    // 失败的消息（❌ 文案）不入上下文
    if (errorByMessageId.has(message.id)) continue

    const text = textOf(message)
    const steps = toolStepsOf(message, toolData)
    if (!text.trim() && !steps.length) continue

    // 被用户中止的轮次要显式标注，否则模型会把放弃的问题当成"还没回答"继续补答
    const answer = stoppedByMessageId.has(message.id)
      ? `${text}${text ? '\n\n' : ''}（用户已中止本轮回答）`
      : text

    if (!steps.length) {
      messages.push({ id: message.id, role: 'assistant', content: answer })
      continue
    }

    messages.push({
      id: message.id,
      role: 'assistant',
      content: answer,
      toolCalls: steps.map(step => ({
        id: step.id,
        type: 'function' as const,
        function: { name: step.name, arguments: JSON.stringify(step.input ?? {}) }
      }))
    })
    // 每个 toolCall 都必须配一条结果，悬空的调用会让下一轮请求非法；
    // 等待确认的调用说明用户已经放弃，按"未确认已取消"补一条结果
    for (const step of steps) {
      // resume 时等待中的调用由服务端状态处理，这里不再补造结果消息
      if (suppressToolCallIds?.has(step.id)) continue
      messages.push({
        id: `${message.id}-${step.id}`,
        role: 'tool',
        toolCallId: step.id,
        content: step.status === 'waiting'
          ? '用户未确认该操作，已取消'
          : step.error
            ? `工具执行失败：${step.error}`
            : step.output || '（该工具没有返回内容）'
      })
    }
  }
  return messages
}

// 思考过程折叠切换：更新对应消息的折叠状态
// 注意：omi-vueify 转发 web component 事件时传入的是 CustomEvent 对象，布尔值在 .detail 中
function onThinkingCollapse(msg: ChatMessage, val: unknown) {
  const collapsed = val instanceof CustomEvent ? val.detail : val
  collapsedByMessageId.set(String(msg.id), Boolean(collapsed))
}

// 捕获消息操作栏的点击事件：支持重发、点赞、点踩、分享、复制
function handleMsgActionClick({ action, msg }: { action: unknown; msg: ChatMessage }) {
  switch (action) {
    case 'replay':
      onRetry(msg)
      break
    case 'good':
      console.log('点赞', msg.id)
      break
    case 'bad':
      console.log('点踩', msg.id)
      break
    case 'share':
      // 复制正文到剪贴板作为分享
      const textItem = msg.content.find(c => c.type === 'markdown' || c.type === 'text')
      const shareText = textItem ? String(textItem.data) : ''
      navigator.clipboard?.writeText(shareText).then(() => {
        console.log('分享内容已复制到剪贴板')
      })
      break
    case 'copy':
      // t-chat-action 内置会处理复制，这里留空
      break
  }
}

// ========== 回答导出：复制 / 下载 / 打印 ==========
// 起点是"生成一份面试题"这类长文产出：用户要的是文件，不是让他手动选中复制。
// 三条路径共用同一份 Markdown → HTML 转换，保证屏幕上看到的和导出的一致。
function answerMarkdown(msg: ChatMessage): string {
  return getMsgText(msg)
}

async function copyAnswer(msg: ChatMessage) {
  const text = answerMarkdown(msg)
  if (!text.trim()) return
  try {
    await navigator.clipboard.writeText(text)
    MessagePlugin.success('已复制全文')
  } catch {
    // 非 HTTPS 或权限被拒时兜底：用临时 textarea + execCommand
    const area = document.createElement('textarea')
    area.value = text
    area.style.cssText = 'position:fixed;opacity:0;'
    document.body.appendChild(area)
    area.select()
    document.execCommand('copy')
    document.body.removeChild(area)
    MessagePlugin.success('已复制全文')
  }
}

function downloadAnswer(msg: ChatMessage, format: 'md' | 'doc') {
  const markdown = answerMarkdown(msg)
  if (!markdown.trim()) {
    MessagePlugin.warning('这条回答还没有内容')
    return
  }
  const title = suggestTitle(markdown)
  const meta = `由 AI 助手生成 · ${new Date().toLocaleString('zh-CN', { hour12: false })}`
  if (format === 'md') {
    // BOM 头：Windows 记事本/部分编辑器不加会把中文读成乱码
    downloadBlob(`${title}.md`, `\ufeff${markdown}`, 'text/markdown;charset=utf-8')
    MessagePlugin.success('已下载 Markdown')
    return
  }
  // .doc 用 HTML 载体：Word / WPS / Pages 都能直接打开并继续编辑排版，
  // 比纯文本有用得多，也不用为此在服务端加一个 docx 依赖
  downloadBlob(`${title}.doc`, buildHtmlDocument(title, markdown, meta), 'application/msword;charset=utf-8')
  MessagePlugin.success('已下载 Word 文档')
}

function printAnswer(msg: ChatMessage) {
  const markdown = answerMarkdown(msg)
  if (!markdown.trim()) {
    MessagePlugin.warning('这条回答还没有内容')
    return
  }
  const title = suggestTitle(markdown)
  printHtml(buildHtmlDocument(title, markdown, `由 AI 助手生成 · ${new Date().toLocaleString('zh-CN', { hour12: false })}`))
}

// 监听展示模型变化，DOM 更新后自动滚动到底部（流式输出时持续滚动）
// 注意：必须放在 useChat 之后注册，因为 watch 会立即求值 computed（messages 尚未初始化会触发 TDZ）
function setupScrollWatcher() {
  watch(
    viewMessages,
    async () => {
      await nextTick()
      // 只在「还有消息在流式生成」时跟随。
      // 生成结束那一刻引用列表会从一行摘要展开成完整列表，此时再 scrollToBottom 会把视口
      // 从用户正在读的正文拽到引用区——该跟随的时候跟随，读完别动它。
      if (!viewMessages.value.some(msg => msg.status === 'streaming')) return
      chatListRef.value?.scrollToBottom()
    },
    { deep: true } // 深度监听，消息内部 content 变化也能触发
  )
}

// ========== 工具步骤展示辅助 ==========
// 工具名称到中文标签的映射，未登记的工具直接显示原始名称
const TOOL_LABELS: Record<string, string> = {
  getCurrentTime: '获取当前时间',
  calculator: '数学计算',
  searchKnowledgeBase: '知识库检索',
  getSelectedText: '读取选中文本',
  getClientTime: '浏览器本地时间',
  deleteSessionFile: '删除会话附件',
  renderChart: '生成图表'
}
function getToolLabel(name: string) {
  if (TOOL_LABELS[name]) return TOOL_LABELS[name]
  // MCP 工具名是 mcp__<server>__<tool> 这种机器名，直接显示对用户没意义。
  // 拆成「外部工具 server/tool」，一眼能看出"这不是本项目的工具，是外接的"。
  if (name.startsWith('mcp__')) {
    const [, server, ...rest] = name.split('__')
    return `外部工具 ${server}/${rest.join('__')}`
  }
  return name
}
// 判断工具入参是否有内容，避免渲染空行
function hasToolInput(input: unknown) {
  if (input == null) return false
  if (typeof input === 'object') return Object.keys(input as object).length > 0
  return String(input).length > 0
}
// 把工具入参/结果统一转成可展示文本
function formatToolValue(value: unknown) {
  if (value == null) return ''
  if (typeof value === 'string') return value
  return JSON.stringify(value)
}

// 工具结果展示：知识库检索不展示大段原文，只提示命中的片段数，原文放到引用来源区
function getToolResultText(msg: ChatMessage, step: ToolStep) {
  if (step.error) return step.error
  if (step.name === 'searchKnowledgeBase') {
    const count = msg.sources?.length || 0
    return count ? `检索到 ${count} 条片段，已展示在下方引用来源` : '未检索到相关内容'
  }
  return step.output || ''
}

// ========== 生成式 UI：工具参数 → 组件 ==========
// 命中注册表的工具（renderChart 等），它的入参就是一份 UI spec，直接渲染成组件；
// 没登记的组件一律不渲染——这是整个能力的安全边界（见 ui/registry.ts）。
//
// 返回类型刻意写成"字段全可选"的宽松形状，而不是 ok 的联合类型：
// 模板里 v-if 无法把函数调用结果跨表达式收窄（每次 specView(step) 都是新调用），
// 用联合类型会逼出 TS2531「对象可能为 null」和 TS2339「component 不存在」两串报错。
type SpecView = { ok: boolean; component?: any; props?: Record<string, unknown>; error?: string } | null

// 缓存键带上 status：流式过程中参数可能还没到齐（running），落定（done）要重新校验一次。
const specViewCache = new Map<string, SpecView>()

function specView(step: ToolStep): SpecView {
  if (!isUiSpecTool(step.name)) return null
  const key = `${step.id}|${step.status}`
  if (specViewCache.has(key)) return specViewCache.get(key) ?? null
  // 参数没到齐时先不急着判失败，等它落定；否则流式途中会闪一下"数据不可用"
  if (step.status === 'running') return null
  const view = resolveUiSpec(step.name, step.input) as SpecView
  // 简单防泄漏：会话很长时不让缓存无限涨
  if (specViewCache.size > 400) specViewCache.clear()
  specViewCache.set(key, view)
  return view
}

// ========== 引用来源手风琴 ==========
// 用 `${消息id}-${序号}` 作为展开标识，保证同一时间只展开一条片段
const openSourceKey = ref('')
function toggleSource(msgId: string | number, index: number) {
  const key = `${msgId}-${index}`
  openSourceKey.value = openSourceKey.value === key ? '' : key
}
function isSourceOpen(msgId: string | number, index: number) {
  return openSourceKey.value === `${msgId}-${index}`
}

// ========== 引用定位：点击引用查看它在原文中的前后段 ==========
// 只看片段本身（切完块只剩一小段）常常读不通，把邻域段落一起展示出来才能核实
// "AI 是不是断章取义"。知识库与附件走同一个接口，服务端按 fileId 有无分流。
interface ContextChunk {
  chunkIndex: number
  content: string
  current: boolean
}
const contextVisible = ref(false)
const contextLoading = ref(false)
const contextTitle = ref('')
const contextChunks = ref<ContextChunk[]>([])

async function openSourceContext(source: RagSource) {
  // 旧语料入库时还没有 chunkIndex，附件也没有 fileId 之外的要求：
  // 两样都没有就定位不了，提前提示而不是让接口 400 回来
  if (source.chunkIndex === undefined && !source.fileId) {
    MessagePlugin.warning('该片段缺少定位信息（旧语料），请重新上传文档后即可定位')
    return
  }
  if (contextLoading.value) return
  contextVisible.value = true
  contextLoading.value = true
  contextTitle.value = source.fileName
  contextChunks.value = []
  try {
    const body = await fetchJson<{ chunks: ContextChunk[] }>('/api/documents/context', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(
        source.fileId
          ? { fileId: source.fileId, sessionId: sessionId.value, chunkIndex: source.chunkIndex }
          : { fileName: source.fileName, chunkIndex: source.chunkIndex }
      )
    })
    contextChunks.value = body.chunks || []
  } catch (err: any) {
    contextVisible.value = false
    MessagePlugin.error(err?.message || '获取原文上下文失败')
  } finally {
    contextLoading.value = false
  }
}

// ========== 前端工具（在浏览器侧执行） ==========
// 服务端只拿到工具定义（不含 execute），模型发出调用后本轮结束；
// 浏览器执行完再通过 tool 消息回填，并二次 run 让模型继续生成回答。
type FrontendTool = {
  name: string
  description: string
  parameters: Record<string, unknown>
  execute: (input: Record<string, unknown>) => string | Promise<string>
}

const FRONTEND_TOOLS: FrontendTool[] = [
  {
    name: 'getSelectedText',
    description: '读取用户当前在网页上选中的文本。当用户问“我选中的内容是什么”“解释一下我选中的文字”时调用',
    parameters: { type: 'object', properties: {} },
    execute: () => {
      const text = window.getSelection()?.toString().trim() || ''
      return text ? `用户当前选中的文本：\n${text}` : '用户当前没有在页面上选中任何文本'
    }
  },
  {
    name: 'getClientTime',
    description: '获取用户浏览器所在设备的本地时间与时区。当用户问“我这边现在几点”“我的电脑显示的时间”时调用',
    parameters: { type: 'object', properties: {} },
    execute: () => {
      const now = new Date()
      const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
      return `浏览器本地时间：${now.toLocaleString('zh-CN')}，时区：${timeZone}`
    }
  }
]

// 下发给 /agui 的定义：只有 name / description / parameters
const frontendToolDefinitions = FRONTEND_TOOLS.map(({ name, description, parameters }) => ({
  name,
  description,
  parameters
}))
const FRONTEND_TOOL_MAP = new Map(FRONTEND_TOOLS.map(tool => [tool.name, tool]))
// 一次提问最多续跑的轮数，防止工具调用死循环
const MAX_TOOL_ROUNDS = 3

// ========== 流式请求：全部交给 chatEngine ==========
// 全局挂起的中断：服务端暂停后，用户点"允许/拒绝"时带上 resume 续跑
let pendingInterrupts: Interrupt[] = []
// 当前 run 对应的 AI 消息 id（事件里拿不到 messageId 时兜底）
let activeAiId = ''
// 前端工具调用的名称：服务端只执行自己的工具，这些留给浏览器执行
const toolCallNames = new Map<string, string>()
// 一次提问已经续跑了几轮，超过上限就停下，避免工具调用死循环
let toolRounds = 0


// ===== 引擎事件接入 =====
const EVENT_STREAM = 'request:stream'
const EVENT_RUN_ERROR = 'agui:run:error'
const EVENT_REQUEST_COMPLETE = 'request:complete'
const EVENT_REQUEST_ABORT = 'request:abort'
const EVENT_REQUEST_ERROR = 'request:error'

// 有 START、还没有 RESULT 的工具（服务端不执行，留给浏览器）
const activeToolIds = new Set<string>()
// 只订阅一次：重复订阅会让每个增量被重复处理
let eventsBound = false
const unsubscribeEvents: Array<() => void> = []

// 引擎实例上的 eventBus：IChatEngine 类型里没暴露，但运行时存在
type AgentEventBus = {
  on(event: string, callback: (payload: any) => void): () => void
}

function currentAiId(messageId?: unknown): string {
  if (typeof messageId === 'string' && messageId) activeAiId = messageId
  return activeAiId
}

function lastAssistantId(): string {
  const list = engineList()
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i].role === 'assistant') return list[i].id
  }
  return ''
}

function setupAgentEvents() {
  const bus = (chatEngine.value as unknown as { eventBus?: AgentEventBus } | undefined)?.eventBus
  // 引擎还没就绪，或已经订阅过：直接返回，避免同一个事件被重复处理
  if (!bus || eventsBound) return
  eventsBound = true

  unsubscribeEvents.push(
    bus.on(EVENT_STREAM, ({ messageId, chunk }) => {
      currentAiId(messageId)
      // 展示层直接由引擎 messages 派生，这里只处理引擎不落库的控制信息
      const raw = chunk?.data
      if (!raw?.type) return

      if (raw.type === 'TOOL_CALL_START') {
        if (typeof raw.toolCallId === 'string') {
          activeToolIds.add(raw.toolCallId)
          if (raw.toolCallName) toolCallNames.set(raw.toolCallId, raw.toolCallName)
        }
        return
      }
      if (raw.type === 'TOOL_CALL_RESULT') {
        if (typeof raw.toolCallId === 'string') {
          activeToolIds.delete(raw.toolCallId)
          // 卡片状态不能只靠引擎把 result 合并回 toolcall 块：长文本（如诊断 8 处）合并
          // 失败时会永远停在「执行中」。这里按 toolCallId 自己记一份结果，与 tool_error
          // 分支写 toolErrorById 对称，拿到结果就是 done。
          const result = raw.content
          if (typeof result === 'string') toolOutputById.set(raw.toolCallId, result)
          else if (result != null) toolOutputById.set(raw.toolCallId, JSON.stringify(result))
        }
        return
      }
      if (raw.type === 'STATE_SNAPSHOT') {
        // 全量状态：整体替换客户端持有的 state
        chatStore.agentState = applyStateSnapshot(raw.snapshot)
        // 计划的主人可能还没落定（快照可能先于引擎消息同步到达），尽力记录，渲染时还有懒解析兜底
        syncPlanOwner()
        return
      }
      if (raw.type === 'STATE_DELTA') {
        // 增量状态：先按 JSON Patch 合并，再挑出 sources 挂到当前 AI 消息上展示
        chatStore.agentState = applyStateDelta(chatStore.agentState, raw.delta ?? [])
        // /plan 是整数组 replace，合并后顺手确认它该挂在哪次 planSteps 调用上
        syncPlanOwner()
        const sources = (raw.delta ?? [])
          .filter((p: any) => p.op === 'add' && p.path === '/sources/-' && p.value)
          .map((p: any) => p.value as RagSource)
        const id = currentAiId(messageId)
        if (sources.length && id) {
          sourcesByMessageId.set(id, mergeSources(sourcesByMessageId.get(id) || [], sources))
        }
        return
      }
      if (raw.type === 'CUSTOM') {
        const value = raw.value ?? {}
        const id = currentAiId(messageId)
        if (raw.name === 'trim_notice' && value.content && id) {
          const list = noticesByMessageId.get(id) || []
          if (!list.includes(value.content)) noticesByMessageId.set(id, [...list, value.content])
        } else if (raw.name === 'model_notice' && value.content && id) {
          // 服务端自动换了模型（如选了纯文本模型却上传了图片）：提示里带上真实模型 id，
          // 用户下次就知道"该选哪个模型才能读图"
          const text = value.content + (value.modelId ? `（本轮模型：${value.modelId}）` : '')
          const list = noticesByMessageId.get(id) || []
          if (!list.includes(text)) noticesByMessageId.set(id, [...list, text])
        } else if (raw.name === 'tool_error' && value.toolCallId) {
          toolErrorById.set(value.toolCallId, value.message || '工具执行失败')
        } else if (raw.name === 'tool_progress' && value.toolCallId) {
          // 阶段播报：覆盖写即可——同一调用只会有"查询中 → 重试中"两段，后者语义更新
          toolProgressById.set(value.toolCallId, value.message || '')
        } else if (raw.name === 'image_part' && value.url && id) {
          // AI 生图：图片落盘后的本地签名 URL，按 messageId 挂到 sidecar。
          // fileId 去重：同一张图可能因为重试被推两次，按 fileId 判重避免显示两张。
          const list = generatedImagesByMessageId.get(id) || []
          if (!list.some(img => img.fileId === value.fileId)) {
            generatedImagesByMessageId.set(id, [...list, {
              url: String(value.url),
              alt: value.alt ? String(value.alt) : undefined,
              fileId: value.fileId ? String(value.fileId) : undefined
            }])
          }
        }
        return
      }
      if (raw.type === 'RUN_FINISHED') onRunFinished(raw.outcome, messageId)
    }),
    // 流结束 / 用户停止 / 请求失败：统一收口 loading 与 sidecar
    bus.on(EVENT_REQUEST_COMPLETE, ({ messageId }) => {
      currentAiId(messageId)
      chatStore.loading = false
      persistViewSnapshotSoon()
      // 服务端在 res.end 前已完成落库，这里刷新会话列表即可看到本轮对话
      void refreshThreads()
    }),
    bus.on(EVENT_REQUEST_ABORT, ({ messageId }) => {
      const id = currentAiId(messageId)
      chatStore.loading = false
      if (id) stoppedByMessageId.add(id)
      abandonActiveTools('用户已停止生成，工具未执行')
      persistViewSnapshotSoon()
    }),
    // request:error 有两种来源，必须分开处理：
    // ① 用户点了「停止生成」：onStop() 置 abortRequested=true，abortChat() 断开 SSE 时
    //    引擎把这个断流包装成 request:error 抛回来，属于预期行为而非故障；
    // ② 真正的网络断开 / 服务端提前关闭流：需要提示并可手动重发。
    bus.on(EVENT_REQUEST_ERROR, ({ messageId, error }) => {
      const id = currentAiId(messageId)
      chatStore.loading = false
      if (abortRequested) {
        // 主动中断：按「已停止」标记即可，不弹断线提示、也不提供重发
        if (id) stoppedByMessageId.add(id)
        abandonActiveTools('用户已停止生成，工具未执行')
        persistViewSnapshotSoon()
        return
      }
      const message = (error as any)?.message || '请求出错'
      if (id) {
        // 网络断开：只做 UI 标记 + warning，绝不自动重试（理由见 markDisconnected 注释），
        // 由用户点气泡里的「重发」按钮决定要不要重跑这一轮
        markDisconnected(id, message)
      } else {
        // 拿不到消息 id 的极端情况：没有可挂「重发」的气泡，退回全局错误提示
        notifyRunError(message)
      }
      abandonActiveTools('请求出错，工具未执行')
      persistViewSnapshotSoon()
    }),
    // agui:run:error 保持原样：它多半是服务端业务错误（模型报错、限流等），
    // 文案不该笼统写成「连接已断开」，上面的 request:error 才是连接层断流的入口
    bus.on(EVENT_RUN_ERROR, ({ error }) => {
      chatStore.loading = false
      if (abortRequested || (error as any)?.code === 'abort' || /abort/i.test((error as any)?.message ?? '')) {
        if (activeAiId) stoppedByMessageId.add(activeAiId)
        abandonActiveTools('用户已停止生成，工具未执行')
        persistViewSnapshotSoon()
        return
      }
      if (activeAiId) {
        const message = (error as any)?.message || '请求出错'
        errorByMessageId.set(activeAiId, message)
        notifyRunError(message)
      }
      abandonActiveTools('请求出错，工具未执行')
      persistViewSnapshotSoon()
    })
  )
}

// 取消订阅：组件卸载或清空会话时调用，避免监听器越积越多
function teardownAgentEvents() {
  unsubscribeEvents.splice(0).forEach(off => off())
  eventsBound = false
}

// RUN_FINISHED 时兜底：把还没拿到结果的工具按服务端落库快照补齐。
// 长诊断结果（8 处、1.4KB）曾出现 SSE 已发、后端已落库、前端卡片却一直「执行中」；
// 不再只依赖流事件合并成功与否，收尾时以 SQLite 里的完整快照为准补一次。
async function reconcileToolResultsFromServer(thread: string) {
  // 引擎把最后一个事件同步到 messages 走微任务；稍等一拍再读，避免误判为全部缺失
  await new Promise(resolve => setTimeout(resolve, 60))
  const current = engineList()
  const missing = new Set<string>()
  for (const id of collectToolData(current).keys()) {
    if (!toolOutputById.has(id) && !toolErrorById.has(id)) missing.add(id)
  }
  // 已经完整的不查接口：避免每次挂载都多一次无谓请求
  const hasEmptyText = current.some(m => m.role === 'assistant' && !textOf(m).trim())
  if (!missing.size && !hasEmptyText) return
  try {
    const body = await fetchJson<{ messages?: Array<Record<string, any>> }>(
      `/api/threads/${encodeURIComponent(thread)}/messages`
    )
    const snapshot = Array.isArray(body?.messages) ? body.messages : []
    for (const item of snapshot) {
      if (item?.role === 'tool' && typeof item.toolCallId === 'string' && missing.has(item.toolCallId)) {
        toolOutputById.set(item.toolCallId, String(item.content ?? ''))
        missing.delete(item.toolCallId)
      }
    }
    // 长工具结果之后的正文帧也可能没被引擎接住。按消息 id 对齐服务端快照，
    // 只补空正文，不覆盖已经流式渲染出来的内容，也不动思考/工具块。
    const patched: EngineMessage[] = current.map(m => ({ ...m, content: [...(m.content || [])] }))
    const byId = new Map(patched.map(m => [String(m.id), m]))
    let textChanged = false
    for (const item of snapshot) {
      if (item?.role !== 'assistant' || typeof item.id !== 'string') continue
      const text = String(item.content ?? '')
      if (!text.trim()) continue
      const found = byId.get(item.id)
      if (found && !textOf(found).trim()) {
        ;(found.content ||= []).push({ type: 'markdown', data: text, status: 'complete' } as EngineContent)
        textChanged = true
      } else if (!found) {
        patched.push(...(aguiToEngineMessages([item]) as EngineMessage[]))
        byId.set(item.id, patched[patched.length - 1])
        textChanged = true
      }
    }
    if (textChanged) {
      ;(chatEngine.value as unknown as { setMessages: (items: unknown[], mode?: string) => void } | undefined)
        ?.setMessages(patched, 'replace')
    }
  } catch {
    // 补不齐不能影响主流程：最坏退回旧行为，刷新页面仍能从持久化快照恢复
  }
}

// 本轮收尾：RUN_FINISHED 里没结果的前端工具在这里本地执行并续跑
function onRunFinished(outcome?: any, messageId?: string) {
  currentAiId(messageId)
  // 本轮工具可能写了业务数据（诊断/草稿/题库、候选人状态、订单），面板挂载后不会
  // 自己重拉——跑完统一刷一次，避免"结果已落库、界面还显示还没有记录"。
  sidePanelRef.value?.reloadBusinessPanel()
  if (outcome?.type === 'interrupt') {
    pendingInterrupts = Array.isArray(outcome.interrupts) ? outcome.interrupts : []
    for (const it of pendingInterrupts) {
      if (it.toolCallId) approvalByToolCallId.set(it.toolCallId, { interruptId: it.id, message: it.message })
    }
    persistViewSnapshotSoon()
    return
  }

  // 有 START 没 RESULT = 服务端交给浏览器执行的工具
  const pendingIds = [...activeToolIds]
  activeToolIds.clear()
  if (pendingIds.length) {
    void runFrontendTools(pendingIds)
    return
  }
  // 纯服务端工具：以落库快照兜底补齐结果，长结果不再卡在「执行中」
  void reconcileToolResultsFromServer(threadId.value)
}

// 在浏览器执行前端工具，把结果写进 sidecar；续跑请求会从 messages 里带上 tool 结果
async function runFrontendTools(ids: string[]) {
  if (toolRounds >= MAX_TOOL_ROUNDS) {
    for (const id of ids) toolErrorById.set(id, '工具调用轮数超过上限，已停止续跑')
    persistViewSnapshotSoon()
    return
  }
  toolRounds += 1

  const toolData = collectToolData(requestList())
  for (const id of ids) {
    const data = toolData.get(id)
    const name = (typeof data?.toolCallName === 'string' && data.toolCallName) || toolCallNames.get(id) || ''
    const input = (parseToolArgs(data?.args) ?? {}) as Record<string, unknown>
    const localTool = FRONTEND_TOOL_MAP.get(name)

    if (!localTool) {
      toolErrorById.set(id, `前端未注册工具 ${name || id}`)
    } else {
      try {
        toolOutputById.set(id, String(await localTool.execute(input)))
      } catch (err: any) {
        toolErrorById.set(id, err?.message || String(err))
      }
    }

    toolCallNames.delete(id)
  }

  chatStore.loading = true
  // resumeRun 会新建一条 AI 消息并再发一次请求，body 由 onRequest 从 messages 重建（已含工具结果）
  try {
    await chatEngine.value?.resumeRun({})
  } catch (err: any) {
    chatStore.loading = false
    const id = lastAssistantId()
    if (id) errorByMessageId.set(id, err?.message || '工具续跑失败')
  }
}

// ========== 初始化引擎：messages 是唯一消息真相源 ==========
// 刷新恢复：把持久化的展示模型转成引擎消息（内容块格式），同时恢复 UI 附属状态
const restoredMessages = chatStore.messageList
restoreSidecars(restoredMessages)
const { chatEngine, messages } = useChat({
  defaultMessages: restoredMessages.map(chatMessageToEngine) as unknown as Parameters<typeof useChat>[0]['defaultMessages'],
  chatServiceConfig: {
    endpoint: '/agui',
    protocol: 'agui',      // 响应侧：引擎自动解析服务端的 AG-UI 事件
    transport: 'sse',
    // 请求侧：引擎不管 body，这里从 messages 现拼；resume 用于中断确认后的续跑
    onRequest: (params) => ({
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(buildAguiBody((params as { resume?: ResumeEntry[] } | undefined)?.resume))
    })
  }
})

// messages 已初始化，可以安全注册滚动监听
setupScrollWatcher()

function buildAguiBody(resume?: ResumeEntry[]): Record<string, unknown> {
  // resume 时，把等待中的工具从历史里"摘掉"结果消息，理由见下面陷阱 ②
  const suppress = resume ? new Set(resume.map(r => r.interruptId.replace(/^int_/, ''))) : undefined
  return {
    threadId: threadId.value,        // 服务端 input.threadId，做日志/兜底
    runId: crypto.randomUUID(),      // input.runId
    state: cloneAgentState(chatStore.agentState), // input.state，回传客户端持有的共享状态
    messages: engineMessagesToAgui(suppress),  // input.messages，**必填**，缺了直接 400
    tools: frontendToolDefinitions,  // input.tools，前端工具定义
    forwardedProps: { sessionId: sessionId.value }, // input.forwardedProps.sessionId
    // 用户选的模型：为空串时整个字段被 JSON.stringify 丢掉，服务端按默认模型处理。
    // 不传 thinking：前端用"选哪个模型"表达思考与否，两个参数同时传反而会打架
    ...(selectedModel.value ? { model: selectedModel.value } : {}),
    ...(resume?.length ? { resume } : {})  // input.resume 在**顶层**，不是 forwardedProps
  }
}

// 新提问意味着放弃上次未确认的中断
function abandonPendingInterrupts() {
  if (!pendingInterrupts.length) return
  for (const interrupt of pendingInterrupts) {
    const toolCallId = interrupt.toolCallId
    if (!toolCallId) continue
    approvalByToolCallId.delete(toolCallId)
    toolErrorById.set(toolCallId, '用户未确认该操作，已取消')
    // 中断的调用已被放弃，不要再当成"待前端执行"的工具
    activeToolIds.delete(toolCallId)
  }
  pendingInterrupts = []
}

// 请求失败的统一提示：气泡内标红之外必须再弹全局 toast——
// 否则失败淹没在聊天流里，用户以为发出去了，实际请求没到服务端（会话也就不会落库）
function notifyRunError(raw?: unknown) {
  const message = String((raw as any)?.message || raw || '请求出错')
  if (/401|unauthorized|登录已失效/i.test(message)) {
    MessagePlugin.error('登录已失效，请重新登录')
  } else {
    MessagePlugin.error(`发送失败：${message}`)
  }
}

/**
 * 网络断开（非用户主动中断）的统一收口：在最后一条 AI 消息上标记「可重发」并弹提示。
 *
 * 为什么不自动无限重试：
 * 1) SSE 断流时前端无从得知服务端已经生成到哪、token 账单记了多少，重发是整轮请求重跑，
 *    工具调用、知识库检索都可能再执行一次，既重复消耗 token 也可能产生副作用；
 * 2) 网络抖动可能是持续的，自动重试会形成请求风暴，用户完全无法叫停；
 * 3) 本项目 SSE 由 TDesign chat-engine 托管，没有 EventSource/AbortController 可自建重连，
 *    唯一可控的重跑入口就是 resendRun()/onRetry()。
 * 因此只把「重发」做成显式按钮交给用户决定，不偷偷发起任何请求。
 *
 * 刷新后该标记不会恢复（ChatMessage 快照里不存这个字段），但每条 AI 消息的
 * actionbar 一直有「重放」按钮，历史消息仍可手动重发，不会走进死胡同。
 */
function markDisconnected(id: string, message: string) {
  errorByMessageId.set(id, message) // 气泡内保留 ❌ 错误原因，同时让半截回答不进入下一轮上下文
  disconnectedByMessageId.add(id) // 模板据此显示断线提示条 + 「重发」按钮
  MessagePlugin.warning('连接已断开，可点击重发继续')
}

// 每次发起 run 前重置本轮工具状态
function resetRunState() {
  activeToolIds.clear()
  toolCallNames.clear()
  toolRounds = 0
  abortRequested = false
  chatStore.loading = true
  // 先订阅再发请求，避免首帧事件丢失；重复调用是安全的
  setupAgentEvents()
}

// 请求中止/失败时，还没拿到结果的前端工具不能一直挂在"执行中"
function abandonActiveTools(reason: string) {
  for (const id of activeToolIds) {
    if (!toolOutputById.has(id) && !toolErrorById.has(id)) toolErrorById.set(id, reason)
  }
  activeToolIds.clear()
  pendingInterrupts = []
  approvalByToolCallId.clear()
}

// ========== 发起一次新的 run ==========
// 引擎会同时插入用户消息与 AI 消息，界面直接由 messages 派生
async function startRun(prompt: string, files?: ChatFile[]) {
  const engine = chatEngine.value
  if (!engine) {
    MessagePlugin.error('聊天引擎尚未初始化，请稍后重试')
    return
  }
  abandonPendingInterrupts()
  resetRunState()
  try {
    await engine.sendUserMessage({
      prompt: prompt.trim() || '请查看我上传的附件',
      attachments: files?.length ? files.map(chatFileToAttachment) : undefined
    })
  } catch (err: any) {
    chatStore.loading = false
    const id = lastAssistantId()
    if (id) errorByMessageId.set(id, err?.message || '请求出错')
  }
}

// 重放：历史保留到最后一条用户提问，只重新生成回答（不重复插入用户消息）
async function resendRun() {
  const engine = chatEngine.value
  if (!engine) return
  resetRunState()
  try {
    await engine.sendAIMessage({ params: {}, content: [], sendRequest: true })
  } catch (err: any) {
    chatStore.loading = false
    const id = lastAssistantId()
    if (id) errorByMessageId.set(id, err?.message || '请求出错')
  }
}

// ========== 处理中断：用户允许或拒绝服务端暂停的操作 ==========
async function handleInterruptDecision(step: ToolStep, approved: boolean) {
  if (chatStore.loading || !step.approval) return
  const engine = chatEngine.value
  if (!engine) return

  // 客户端要求 resume 必须覆盖全部挂起中断：本次点击的按选择处理，其余按拒绝处理
  const resume: ResumeEntry[] = pendingInterrupts.map(interrupt => {
    const isTarget = interrupt.toolCallId === step.id
    return {
      interruptId: interrupt.id,
      status: isTarget && approved ? 'resolved' : 'cancelled',
      payload: { approved: isTarget && approved }
    }
  })

  pendingInterrupts = []
  for (const item of resume) {
    const toolCallId = item.interruptId.startsWith('int_') ? item.interruptId.slice(4) : ''
    if (!toolCallId) continue
    approvalByToolCallId.delete(toolCallId)
    // 已由服务端 resume 接管，不能再走前端工具执行分支
    activeToolIds.delete(toolCallId)
  }
  if (!approved) toolErrorById.set(step.id, '用户拒绝了该操作')

  chatStore.loading = true
  // onRequest 会把 resume 放进请求体顶层
  try {
    await engine.resumeRun({ resume } as Parameters<typeof engine.resumeRun>[0])
  } catch (err: any) {
    chatStore.loading = false
    const id = lastAssistantId()
    if (id) errorByMessageId.set(id, err?.message || '续跑失败')
  }
}

// ========== 发送新消息 ==========
function onSend(text: string) {
  // 生成中不允许再次发送，否则两个 run 会往同一条 AI 消息里写
  if (chatStore.loading) {
    MessagePlugin.warning('当前回复生成中，请稍候')
    return
  }
  // 上传中/失败时不允许发送，避免把未就绪的附件带进检索
  if (filesList.value.some(file => file.status === 'progress')) {
    MessagePlugin.warning('附件上传中，请稍候')
    return
  }
  if (filesList.value.some(file => file.status === 'fail')) {
    MessagePlugin.warning('有附件上传失败，请点击重试或移除')
    return
  }

  // 只带上后端已返回 fileId 的附件
  const sentFiles: ChatFile[] = filesList.value
    .filter(file => file.fileId && file.status === 'success')
    .map(file => ({
      fileId: file.fileId as string,
      fileName: file.name || '未命名文件',
      size: file.size ?? 0,
      chunkCount: file.chunkCount ?? 0,
      kind: file.kind === 'image' ? 'image' : 'doc',
      previewUrl: file.kind === 'image' ? file.url : undefined // 图片保留本地预览地址，发送后继续展示
    }))

  // 用户消息由引擎插入（含附件内容块），界面从 messages 派生
  inputText.value = ''
  // 图片预览地址已转存到消息里，这里不能释放
  filesList.value = []
  // 发起流式请求获取 AI 回复
  void startRun(text, sentFiles.length ? sentFiles : undefined)
}

// ========== 清空对话：附件与会话一起作废 ==========
function handleClear() {
  // 释放发送区与历史消息里的图片预览地址
  filesList.value.forEach(revokePreviewUrl)
  chatStore.messageList.forEach(msg => msg.files?.forEach(file => {
    if (file.previewUrl?.startsWith('blob:')) URL.revokeObjectURL(file.previewUrl)
  }))
  chatStore.clearMessages()
  filesList.value = []
  // 旧对话里挂起的中断随对话一起作废
  pendingInterrupts = []
  // 解绑事件、清空引擎侧消息与本轮工具状态
  teardownAgentEvents()
  chatEngine.value?.clearMessages()
  // 新对话没有服务端共享状态，下一轮从空 state 开始
  chatStore.agentState = {}
  activeToolIds.clear()
  toolCallNames.clear()
  toolRounds = 0
  abortRequested = false
  activeAiId = ''
  clearSidecars()
  // 轮换会话 id 与线程 id，旧会话的临时附件不会再被检索到
  sessionId.value = createSessionId()
  threadId.value = createThreadId()
}

// ========== 重放某条 AI 回复 ==========
// 以被点击的消息为目标：丢掉这条回复以及它之后的所有消息（提问本身保留），再重新请求
function onRetry(target?: ChatMessage) {
  // 生成中不允许重试
  if (chatStore.loading) return
  const engine = chatEngine.value
  if (!engine) return
  const list = requestList()
  // 未指定目标时退化为重放最后一条 AI 回复
  const targetIndex = target?.engineIndex ?? list.length - 1
  // 往前找最后一条用户提问，截断到它为止
  let userIndex = -1
  for (let i = Math.min(targetIndex, list.length - 1); i >= 0; i -= 1) {
    if (list[i].role === 'user') {
      userIndex = i
      break
    }
  }
  // 目标之前必须还有用户提问，否则没有可重放的上下文
  if (userIndex < 0) return
  const keep = list.slice(0, userIndex + 1)
  ;(engine as unknown as { setMessages: (items: unknown[], mode?: string) => void }).setMessages(keep, 'replace')
  pruneSidecars(new Set(keep.map(item => item.id)))
  abandonPendingInterrupts()
  // 只重新生成回答，不重复插入用户消息
  void resendRun()
}

// ========== 停止生成 ==========
function onStop() {
  abortRequested = true
  chatStore.loading = false
  // 中断当前 run 的 SSE 连接；stopped 标记在 request:abort 事件里写入
  void chatEngine.value?.abortChat().catch(() => {})
}

// ========== 会话历史：从服务端落库恢复 ==========
// 后端每轮 run 在 /agui 的 finally 里把完整消息快照写进 SQLite（threads / thread_runs），
// 这里负责把快照还原回引擎消息——重登/换设备/清缓存后界面不再空白。
// 注意运行时口径不变：对话仍以客户端 messages 为准，落库只是恢复用的兜底副本。

// 统一请求：auth.request 已带鉴权与 401 翻登录层，这里只补 JSON 解析与非 2xx 抛错。
// options 透传给底层 request：带 body 的 POST（如 /api/documents/context）必须能传进去，
// 否则会被静默降级成无参数 GET——接口 400，前端还以为是自己写错了 URL
async function fetchJson<T = Record<string, any>>(url: string, options: RequestInit = {}): Promise<T> {
  const res = (await request(url, options)) as unknown as Response
  const body = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(body?.error || `请求失败（${res.status}）`)
  return body as T
}

// preview / turnCount 由服务端附带：标题固定取首条消息，长会话只看标题分不清
// （同一个线程里聊了十几轮，下拉里还叫第一句），补上"最新一句 + 轮次"才认得出
type ThreadItem = { id: string; title: string; updated_at: number; preview?: string; turnCount?: number }

const threadsList = ref<ThreadItem[]>([])
const threadsLoading = ref(false)

// 拉取当前账号的会话列表（服务端已按最近活跃排序，且只返回本人会话）
async function refreshThreads() {
  threadsLoading.value = true
  try {
    const body = await fetchJson<{ data: ThreadItem[] }>('/api/threads')
    threadsList.value = Array.isArray(body?.data) ? body.data : []
  } catch {
    /* 历史拉不到不阻塞聊天，静默即可 */
  } finally {
    threadsLoading.value = false
  }
}

// 服务端快照（AG-UI Message[]）-> 引擎消息（内容块格式）。
// 快照里工具结果是独立的 role:'tool' 消息，这里按 toolCallId 配对塞回 toolcall 块：
// 展示层（toolStepsOf）与下一轮请求（collectToolData 读 block.data.result）都从这里取
function aguiToEngineMessages(list: Array<Record<string, any>>): EngineMessage[] {
  const toolResults = new Map<string, string>()
  for (const item of list) {
    if (item.role === 'tool' && typeof item.toolCallId === 'string') {
      toolResults.set(item.toolCallId, String(item.content ?? ''))
    }
  }
  const out: EngineMessage[] = []
  for (const item of list) {
    if (item.role === 'user') {
      const content: EngineContent[] = [{ type: 'text', data: String(item.content ?? '') }]
      // 快照里带回了这条消息的附件（服务端原样保存）：重建 attachment 内容块，
      // userView() 才能从 metadata 里取回 fileId / previewUrl，刷新后图片气泡不再消失
      if (Array.isArray(item.attachments) && item.attachments.length) {
        content.push({
          type: 'attachment',
          data: (item.attachments as ChatFile[])
            .filter(file => file?.fileId)
            .map(file => chatFileToAttachment(file))
        })
      }
      out.push({
        id: String(item.id),
        role: 'user',
        content,
        status: 'complete'
      })
      continue
    }
    if (item.role !== 'assistant') continue
    const content: EngineContent[] = []
    for (const call of item.toolCalls || []) {
      const id = String(call?.id || '')
      const args = call?.function?.arguments
      content.push({
        type: `toolcall-${call?.function?.name || id}-${id}`,
        data: {
          toolCallId: id,
          toolCallName: String(call?.function?.name || ''),
          args: typeof args === 'string' ? args : JSON.stringify(args ?? {}),
          result: toolResults.get(id) || ''
        },
        status: 'complete',
        strategy: 'append'
      })
    }
    const text = String(item.content ?? '')
    // 有正文补 markdown 块；纯工具调用消息没有正文，靠后续消息合并展示
    if (text.trim() || !content.length) {
      content.push({ type: 'markdown', data: text, status: 'complete', strategy: 'append' })
    }
    out.push({ id: String(item.id), role: 'assistant', content, status: 'complete' })
  }
  return out
}

// 引擎在 onMounted 里异步 init（new ChatEngine + await init），chatEngine 在 new 出来时就非空，
// 但 messageStore 要等 init() 里的 initialize(defaultMessages) 才就绪。
// 只判非空会让 setMessages 先写、init 随后用本地旧快照覆盖——恢复出来的对话是旧的，
// 再发消息还会和旧消息叠成两条一样的用户气泡。
// init() 的末尾才创建 streamHandler，公开 getter engine.agui 此时才非空，用它当就绪信号
async function waitForEngine(timeoutMs = 5000): Promise<boolean> {
  const ready = () => {
    const engine = chatEngine.value as unknown as { agui?: unknown; config?: unknown } | null
    return Boolean(engine && (engine.agui || engine.config))
  }
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (ready()) return true
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  // 库升级后信号若失效，超时也不能直接判失败：有引擎就尽力恢复，只是可能回到旧行为
  if (chatEngine.value) {
    console.warn('[history] 引擎就绪信号超时，按尽力模式继续恢复')
    return true
  }
  return false
}

// 加载某个历史会话：拉快照 -> 还原引擎消息 -> 接管 threadId
async function loadThread(id: string) {
  if (chatStore.loading) {
    MessagePlugin.warning('回复生成中，请稍后再切换会话')
    return
  }
  if (!(await waitForEngine())) {
    MessagePlugin.error('聊天引擎尚未就绪，请稍后重试')
    return
  }
  // 恢复期间锁住发送：半恢复状态下发消息会把上下文拼错（曾出现两条一样的用户气泡）
  chatStore.loading = true
  try {
    const body = await fetchJson<{
      messages: Array<Record<string, any>>
      state?: Record<string, unknown>
      pendingInterrupts?: Array<{ id: string; toolCallId?: string; message?: string }>
    }>(`/api/threads/${encodeURIComponent(id)}/messages`)
    const snapshot: Array<Record<string, any>> = Array.isArray(body?.messages) ? body.messages : []
    if (!snapshot.length) {
      MessagePlugin.warning('该会话暂无可恢复的消息')
      return
    }
    // 旧线程的运行时工具状态全部作废；挂起中断不能清空——服务端在快照里检测出
    // 未闭环的审批（有 tool-call 无结果）时会返回 pendingInterrupts，下面重建
    activeToolIds.clear()
    toolCallNames.clear()
    toolRounds = 0
    abortRequested = false
    activeAiId = ''
    clearSidecars()
    // setMessages 不在引擎公开类型里，与 onRetry 处一致地按运行时能力调用
    ;(chatEngine.value as unknown as { setMessages: (items: unknown[], mode?: string) => void } | undefined)
      ?.setMessages(aguiToEngineMessages(snapshot), 'replace')
    // 服务端快照带回了落库时的共享状态（引用来源 sources、phase 等）：
    // 深拷贝后接管，下一轮请求原样回传，跨轮信息不再因为换设备/清缓存而丢。
    // 服务端给的对象直接引用会共享引用，后续 STATE_DELTA 改动可能反向污染缓存，必须克隆
    chatStore.agentState = cloneAgentState(
      body?.state && typeof body.state === 'object' ? body.state : {}
    )
    // 重建未闭环的审批中断：结构与服务端 RUN_FINISHED 下发的 interrupts 一致，
    // 填回 approvalByToolCallId 后 toolStepsOf 会把对应步骤标成 waiting，确认卡片重新出现。
    // 附件类审批此时执行会因附件不在而安全失败，状态类审批可正常走完
    pendingInterrupts = (body?.pendingInterrupts || []) as Interrupt[]
    for (const it of pendingInterrupts) {
      if (it.toolCallId) approvalByToolCallId.set(it.toolCallId, { interruptId: it.id, message: it.message })
    }
    threadId.value = id
    // 附件按 sessionId 绑定，恢复会话不恢复附件，换新 id 避免旧附件被静默检索
    sessionId.value = createSessionId()
    // 必须延后一拍：引擎把消息同步到响应式副本走微任务，同步 persist 会拿到
    // 旧（空）列表、把空快照写进 localStorage——这正是"重登能显示、刷新必空"的根因
    persistViewSnapshotSoon()
    MessagePlugin.success('已恢复该会话')
  } catch (err: any) {
    MessagePlugin.error(err?.message || '恢复会话失败')
  } finally {
    // 恢复结束（成功/失败/无快照）都要解锁输入，否则聊天框会一直禁用
    chatStore.loading = false
  }
}

// 登录/刷新后引擎消息列表为空时，自动恢复最近一个会话。
// 不再比较 threadId：本地快照可能被写空而 threadId 还留着，
// 只看"引擎里有没有消息"才可靠；id 相等时重复拉取是幂等的一次请求，代价可忽略
async function initHistory() {
  await refreshThreads()
  // 优先恢复"刷新前正在聊的那个会话"，而不是简单地取列表第一个：
  // 用户可能在翻旧会话，刷新后却被弹到最新一条，会以为"我的对话没了"
  const current = threadsList.value.find(item => item.id === chatStore.threadId)
  const target = current || threadsList.value[0]
  if (target && !requestList().length) {
    await loadThread(target.id)
  }
}

// 拆路由后 ChatView 挂载即意味着已登录（壳的登录门挡着），
// 这里直接拉历史和模型，替代原来对 authed 的 watch
onMounted(() => {
  void initHistory().then(async () => {
    // 本地快照可能把长工具结果存成「无输出」，刷新后仍是执行中。
    // 历史恢复（loadThread）本身已带服务端结果，没恢复时才需要这次补齐。
    if (chatStore.loading) return
    if (await waitForEngine()) void reconcileToolResultsFromServer(threadId.value)
  })
  void loadModels()
  // 深链：?panel=jobseeker 等直接展开对应面板（白名单校验，非法值忽略）。
  // 用途：从别处分享链接进来免得用户再手点一次；面板仍按场景渲染，指定不可用的值也不会显示。
  const wanted = router.currentRoute.value.query.panel
  if (typeof wanted === 'string' && panelOptions.value.some(p => p.value === wanted)) {
    activePanel.value = wanted as PanelValue
    if (isNarrow.value) docDrawerVisible.value = true
  }
})
setAuthResetHandler(resetChatState)

// 会话时间：今天只给时分（下拉里空间有限），更早给月-日
function formatThreadTime(ts?: number) {
  if (!ts) return ''
  const d = new Date(ts)
  const now = new Date()
  const sameDay = d.toDateString() === now.toDateString()
  const pad = (n: number) => String(n).padStart(2, '0')
  return sameDay ? `${pad(d.getHours())}:${pad(d.getMinutes())}` : `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

const threadOptions = computed(() =>
  threadsList.value.map(item => {
    const title = item.title || '未命名会话'
    // 最新一句和标题相同时不重复显示（单轮会话标题就是它）
    const preview = item.preview && item.preview !== title ? item.preview : ''
    const meta = [preview, item.turnCount && item.turnCount > 1 ? `${item.turnCount} 轮` : '', formatThreadTime(item.updated_at)]
      .filter(Boolean)
      .join(' · ')
    return { label: title, value: item.id, meta }
  })
)
// 当前线程还没落库（新会话没发过消息）时下拉里没有对应项，置空让组件显示 placeholder
const threadSelectValue = computed(() =>
  threadOptions.value.some(option => option.value === threadId.value) ? threadId.value : undefined
)
function onThreadsVisible(visible: boolean) {
  // 打开下拉时拉一次最新列表：本轮对话刚结束的快照这时才进列表
  if (visible) void refreshThreads()
}
function onPickThread(value: unknown) {
  const id = typeof value === 'string' ? value : ''
  if (id && id !== threadId.value) void loadThread(id)
}
// 主动开新会话：与清空按钮同一套逻辑（附件/中断/线程 id 全部轮换）
function startNewThread() {
  handleClear()
  MessagePlugin.success('已开启新会话')
}

// ========== 删除当前会话（P2 产品化） ==========
const deletingThread = ref(false) // 防连点：DELETE 与后续刷新完成前不再响应第二次点击

/**
 * 删除「当前正在看的」已落库会话。t-popconfirm 已承担确认环节。
 * 为什么成功后先 startNewThread() 再 refreshThreads()：删掉的 threadId 在服务端已不存在，
 * 必须轮换到全新会话（顺带清掉引擎里的旧消息与 sidecar），再刷新下拉；
 * 否则界面会停留在一个指向空记录的 id 上，下一轮消息也就无处落库。
 */
async function deleteCurrentThread() {
  // threadSelectValue 只在「当前 threadId 确实出现在服务端列表里」时有值，
  // 正好等价于「当前有一个已落库、可删除的会话」；没会话时按钮已禁用，这里再兜一次底
  const id = threadSelectValue.value
  if (!id || deletingThread.value) return
  deletingThread.value = true
  try {
    // fetchJson 复用 App 内的统一请求：带 Authorization、401 自动翻登录层、非 2xx 抛 body.error
    await fetchJson(`/api/threads/${encodeURIComponent(id)}`, { method: 'DELETE' })
    MessagePlugin.success('会话已删除')
    startNewThread()
    await refreshThreads()
  } catch (err: any) {
    MessagePlugin.error(err?.message || '删除会话失败')
  } finally {
    deletingThread.value = false
  }
}

// ========== 附件上传 ==========
const MAX_ATTACHMENTS = 5 // 单次对话最多 5 个附件
const MAX_ATTACHMENT_SIZE = 20 * 1024 * 1024 // 单个附件上限 10MB
const ACCEPT_EXTS = ['.md', '.pdf', '.docx', '.png', '.jpg', '.jpeg', '.webp', '.gif'] // 与后端会话附件白名单保持一致
const IMAGE_EXTS = ['.png', '.jpg', '.jpeg', '.webp', '.gif'] // 图片在发送区用本地预览图展示

// 组件把图片渲染成缩略图卡片，没有 url 时会一直显示 loading，所以本地先造一个预览地址
function createPreviewUrl(file: File) {
  const ext = `.${(file.name.split('.').pop() || '').toLowerCase()}`
  return IMAGE_EXTS.includes(ext) ? URL.createObjectURL(file) : undefined
}

function revokePreviewUrl(item?: SenderFile) {
  if (item?.url?.startsWith('blob:')) URL.revokeObjectURL(item.url)
}

// 字节数转可读大小
function formatSize(bytes: number) {
  if (!bytes) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

// 已发送消息里的图片：有预览地址才能展示缩略图
function imageFiles(files?: ChatFile[]) {
  return (files || []).filter(file => file.kind === 'image' && file.previewUrl)
}

// 点缩略图看原图：新标签页打开签名 URL（同源，浏览器直接显示图片本身）
function openImage(file: ChatFile) {
  if (file.previewUrl) window.open(file.previewUrl, '_blank', 'noopener')
}

// 已发送消息里的文档：继续用文件卡片展示
function docFiles(files?: ChatFile[]) {
  return (files || []).filter(file => file.kind !== 'image')
}

// 按 key 局部更新某个附件，避免整体重建导致列表闪烁
function patchFile(key: string, patch: Partial<SenderFile>) {
  filesList.value = filesList.value.map(item => (item.key === key ? { ...item, ...patch } : item))
}

// 上传单个文件：用 XHR 才能拿到上传进度（fetch 不支持 upload progress）
function uploadOne(file: File) {
  const key = `local-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
  filesList.value = [
    {
      key,
      name: file.name,
      size: file.size,
      type: file.type,
      status: 'progress',
      percent: 0,
      description: '上传中 0%',
      url: createPreviewUrl(file), // 图片卡片靠 url 显示缩略图
      rawFile: file
    },
    ...filesList.value
  ]

  const form = new FormData()
  form.append('sessionId', sessionId.value)
  form.append('file', file)

  const xhr = new XMLHttpRequest()
  xhr.open('POST', '/api/session-files/upload')
  xhr.upload.onprogress = (event) => {
    if (!event.lengthComputable) return
    const percent = Math.round((event.loaded / event.total) * 100)
    patchFile(key, { percent, description: `上传中 ${percent}%` })
  }
  xhr.onload = () => {
    let payload: any = null
    try {
      payload = JSON.parse(xhr.responseText)
    } catch {
      payload = null
    }
    if (xhr.status >= 200 && xhr.status < 300 && payload?.ok) {
      const { id, chunkCount, size, kind, url } = payload.file
      // 图片：上传成功后把临时 blob 地址换成服务端签名地址。
      // blob 是页面级对象，刷新即失效（这就是"刷新后图片不见了"的根因）；
      // 服务端地址刷新/换设备都能取回，且能一路存进消息与历史快照。
      if (kind === 'image' && url) {
        const local = filesList.value.find(item => item.key === key)?.url
        if (local?.startsWith('blob:')) URL.revokeObjectURL(local)
      }
      patchFile(key, {
        status: 'success',
        percent: 100,
        fileId: id,
        chunkCount,
        kind: kind === 'image' ? 'image' : 'doc',
        ...(kind === 'image' && url ? { url } : {}),
        description: kind === 'image'
          ? `${formatSize(size)} · 图片已就绪`
          : `${formatSize(size)} · 已解析 ${chunkCount} 个片段`
      })
    } else {
      const msg = payload?.error || `上传失败（${xhr.status}）`
      // filecard 失败态优先展示 response 字符串，这里按组件约定透传错误原因
      patchFile(key, { status: 'fail', response: msg as unknown as SenderFile['response'], description: msg })
    }
  }
  xhr.onerror = () => {
    patchFile(key, {
      status: 'fail',
      response: '网络异常，点击重试' as unknown as SenderFile['response'],
      description: '网络异常'
    })
  }
  const auth = authHeaders()
  if (auth.Authorization) xhr.setRequestHeader('Authorization', auth.Authorization)
  xhr.send(form)
}

// 统一入口：类型/大小/数量校验，通过后逐个上传
function handleFiles(list: File[]) {
  if (!list.length) return
  const errors: string[] = []
  for (const file of list) {
    const ext = `.${(file.name.split('.').pop() || '').toLowerCase()}`
    if (!ACCEPT_EXTS.includes(ext)) {
      errors.push(`${file.name}：仅支持 ${ACCEPT_EXTS.join(' / ')}`)
      continue
    }
    if (file.size > MAX_ATTACHMENT_SIZE) {
      errors.push(`${file.name}：超过 ${MAX_ATTACHMENT_SIZE / 1024 / 1024}MB`)
      continue
    }
    if (filesList.value.length >= MAX_ATTACHMENTS) {
      errors.push(`本次对话最多 ${MAX_ATTACHMENTS} 个附件`)
      break
    }
    uploadOne(file)
  }
  if (errors.length) MessagePlugin.warning(errors[0])
}

// 组件内置上传按钮的选择回调：图片与文档统一走同一条上传流程
const handleUploadFile = ({ files }: { files: File[]; name: string; e: Event }) => {
  handleFiles(files)
}

// 点击失败项重试
const handleFileClick = (e: CustomEvent<TdAttachmentItem>) => {
  const item = e.detail as SenderFile
  if (item?.status !== 'fail' || !item.rawFile) return
  filesList.value = filesList.value.filter(file => file.key !== item.key)
  uploadOne(item.rawFile)
}

// 移除附件：同步删除后端会话附件，避免继续被检索
const handleRemoveFile = (e: CustomEvent<TdAttachmentItem>) => {
  const detail = e.detail as SenderFile
  revokePreviewUrl(detail)
  filesList.value = filesList.value.filter(item => item.key !== detail.key)
  if (!detail.fileId) return
  fetch('/api/session-files/delete', {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ sessionId: sessionId.value, fileId: detail.fileId })
  }).catch(err => console.error('删除会话附件失败', err))
}

// ========== 拖拽 / 粘贴上传 ==========
function onDragEnter() {
  dragDepth += 1
  dragActive.value = true
}
function onDragLeave() {
  dragDepth = Math.max(0, dragDepth - 1)
  if (!dragDepth) dragActive.value = false
}
function onDrop(e: DragEvent) {
  dragDepth = 0
  dragActive.value = false
  handleFiles(Array.from(e.dataTransfer?.files || []))
}
function onPaste(e: ClipboardEvent) {
  const files = Array.from(e.clipboardData?.files || [])
  if (!files.length) return
  e.preventDefault()
  handleFiles(files)
}
// 挂载后订阅一次；发送前也会再调一次（幂等），卸载时解绑
onMounted(() => setupAgentEvents())
onUnmounted(() => { teardownAgentEvents(); setAuthResetHandler(null) })

</script>

<style scoped lang="scss">
/* 两栏布局：左侧文档栏固定宽度，右侧聊天区自适应 */
.app-shell {
  display: flex;
  width: 100%;
  height: 100vh;
  overflow: hidden;
  background: var(--td-bg-color-page);
}

/* 顶部面板切换器：替代原来侧栏里挤不下的 8 个页签 */
.panel-switcher {
  position: fixed;
  top: 10px;
  left: 16px;
  z-index: 100;
  display: flex;
  align-items: center;
  gap: 2px;
  max-width: calc(100vw - 340px);
  padding: 3px;
  overflow-x: auto;
  background: var(--td-bg-color-container);
  border: 1px solid var(--td-component-stroke);
  border-radius: var(--td-radius-medium, 6px);
}
.panel-switcher__btn {
  flex: none;
  padding: 4px 10px;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--td-text-color-secondary);
  font-size: var(--td-font-size-body-small, 12px);
  cursor: pointer;
}
.panel-switcher__btn:hover {
  background: var(--td-bg-color-container-hover);
  color: var(--td-text-color-primary);
}
.panel-switcher__btn--active,
.panel-switcher__btn--active:hover {
  background: var(--td-brand-color-light);
  color: var(--td-brand-color);
}
/* 控制台入口：加左边框与轻底色，和轻面板区分开 */
.panel-switcher__btn--console {
  margin-left: 6px;
  border-left: 1px solid var(--td-component-stroke);
  border-radius: 0 4px 4px 0;
  color: var(--td-brand-color);
  font-weight: 500;
}

/* 右上角账号角标：登录用户的唯一可见标识与登出入口 */
.account-badge {
  position: fixed;
  top: 10px;
  right: 16px;
  z-index: 100;
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  background: var(--td-bg-color-container);
  border: 1px solid var(--td-component-stroke);
  border-radius: var(--td-radius-medium, 6px);
  font-size: var(--td-font-size-body-small, 12px);
  color: var(--td-text-color-secondary);
}

/* 历史会话下拉：窄宽度，标题截断展示 */
.thread-select {
  width: 168px;

  :deep(.t-input) {
    font-size: var(--td-font-size-body-small, 12px);
  }
}

.app-shell__aside {
  order: 2; /* 模板在聊天区之前，但视觉上要从右侧展开 */
  width: 420px;
  flex: none;
  display: flex;
  flex-direction: column;
  border-left: 1px solid var(--td-component-stroke);
  background: var(--td-bg-color-container);
}
.panel-header {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 14px;
  border-bottom: 1px solid var(--td-component-stroke);
}
.panel-header__title {
  font-size: var(--td-font-size-title-small, 14px);
  font-weight: 600;
  color: var(--td-text-color-primary);
}
.app-shell__panel-body {
  flex: 1;
  min-height: 0;
}

/* 抽屉里的文档面板去掉默认内边距（抽屉被 teleport 到 body，需用全局选择器） */
:global(.doc-drawer .t-drawer__body) {
  padding: 0;
}

/* 窄屏顶部栏：打开文档抽屉 */
.chat-header {
  display: flex;
  align-items: center;
  gap: var(--td-comp-margin-s);
  padding-bottom: var(--td-comp-paddingTB-s);
  flex: none;
}

.chat-header__title {
  font-size: var(--td-font-size-title-small);
  font-weight: 600;
  color: var(--td-text-color-primary);
}

/* 聊天面板整体容器：在右侧区域内居中、纵向排列 */
.chat-container {
  order: 1;
  flex: 1;
  min-width: 0;
  max-width: 900px;
  margin: 0 auto;
  height: 100%;
  display: flex;
  flex-direction: column;
  /* 顶部留 48px：右上角账号角标是 position:fixed（top:10px + 约 32px 高），
     不给它让位的话，滚到顶时的第一条消息会被压在角标下面 */
  padding: 48px 16px 16px;
  box-sizing: border-box;
}

/* 顶部标题栏：左右分布（标题 + 清空按钮） */
.top-bar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 12px;
}

/* 消息列表区域：占满剩余空间 */
.chat-list {
  flex: 1;
  /* flex 子项的 min-height 默认是 auto，等于"内容多高就多高"：
     消息一长它就不肯让位，反过来把上面的计划面板压扁。
     显式给 0，滚动交给它自己，兄弟节点不再被挤。 */
  min-height: 0;
  margin-bottom: 16px;
}

/* 思考过程折叠区与正文之间的间距 */
.reason-wrap {
  margin-bottom: 8px;
}

/* 思考内容区加左右内边距，避免文字贴边 */
.reason-wrap ::part(t-chat__item__think__inner) {
  padding: 0 12px 12px;
}

/* ===== 服务端提示横幅 ===== */
.msg-notices {
  display: flex;
  flex-direction: column;
  gap: var(--td-comp-margin-xs);
  margin-bottom: var(--td-comp-margin-s);
}

.msg-notice {
  display: flex;
  align-items: center;
  gap: var(--td-comp-margin-s);
  padding: var(--td-comp-paddingTB-xs) var(--td-comp-paddingLR-s);
  border: 1px solid var(--td-warning-color-3);
  border-radius: var(--td-radius-medium);
  background: var(--td-warning-color-1);
  color: var(--td-text-color-primary);
  font-size: var(--td-font-size-body-small);
}

.msg-notice__icon {
  flex: none;
  color: var(--td-warning-color);
}

/* SSE 断线提示条：与服务端提示横幅同一套配色，多一个「重发」按钮 */
.msg-disconnected {
  display: flex;
  align-items: center;
  gap: var(--td-comp-margin-s);
  margin-top: var(--td-comp-margin-s);
  padding: var(--td-comp-paddingTB-xs) var(--td-comp-paddingLR-s);
  border: 1px solid var(--td-warning-color-3);
  border-radius: var(--td-radius-medium);
  background: var(--td-warning-color-1);
  color: var(--td-text-color-primary);
  font-size: var(--td-font-size-body-small);
}

.msg-disconnected__icon {
  flex: none;
  color: var(--td-warning-color);
}

.msg-disconnected__text {
  flex: 1;
  min-width: 0;
}

/* ===== 用户消息内的附件卡片 ===== */
/* 用户消息里的图片：缩略图右对齐，圆角与气泡一致 */
.msg-images {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: var(--td-comp-margin-s);
  margin-bottom: var(--td-comp-margin-s);
}

.msg-image {
  display: block;
  width: 240px;
  max-width: 100%;
  max-height: 240px;
  object-fit: cover;
  border-radius: var(--td-radius-large);
  border: 1px solid var(--td-component-stroke);
  background: var(--td-bg-color-container);
  cursor: zoom-in;
}

/* 导出工具条：默认低调，悬停整条消息时才明显，避免每轮回答都堆一排按钮 */
.msg-export {
  display: flex;
  flex-wrap: wrap;
  gap: var(--td-comp-margin-xs);
  margin-top: var(--td-comp-margin-s);
  opacity: 0.55;
  transition: opacity 0.2s;

  &:hover {
    opacity: 1;
  }
}

.msg-export__btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px 10px;
  font-size: 12px;
  color: var(--td-text-color-secondary);
  background: var(--td-bg-color-container);
  border: 1px solid var(--td-component-stroke);
  border-radius: var(--td-radius-default);
  cursor: pointer;
  transition: all 0.2s;

  &:hover {
    color: var(--td-brand-color);
    border-color: var(--td-brand-color);
  }

  svg {
    font-size: 14px;
  }
}

.msg-files {
  display: flex;
  flex-direction: column;
  gap: var(--td-comp-margin-s);
  margin-bottom: var(--td-comp-margin-s);
}

.msg-file {
  display: flex;
  align-items: center;
  gap: var(--td-comp-margin-s);
  min-width: 220px;
  max-width: 100%;
  padding: var(--td-comp-paddingTB-s) var(--td-comp-paddingLR-m);
  border: 1px solid var(--td-component-stroke);
  border-radius: var(--td-radius-medium);
  background: var(--td-bg-color-container);
}

.msg-file__icon {
  flex: none;
  font-size: 20px;
  color: var(--td-brand-color);
}

.msg-file__main {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.msg-file__name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--td-font-size-body-small);
  color: var(--td-text-color-primary);
}

.msg-file__meta {
  font-size: 12px;
  color: var(--td-text-color-placeholder);
}

/* ===== 工具调用步骤卡片 ===== */
.tool-steps {
  display: flex;
  flex-direction: column;
  gap: var(--td-comp-margin-s);
  margin-bottom: var(--td-comp-margin-s);
}

.tool-step {
  border: 1px solid var(--td-component-stroke);
  border-radius: var(--td-radius-medium);
  background: var(--td-bg-color-secondarycontainer);
  padding: var(--td-comp-paddingTB-s) var(--td-comp-paddingLR-m);
  font-size: var(--td-font-size-body-small);
}

.tool-step__head {
  display: flex;
  align-items: center;
  gap: var(--td-comp-margin-s);
}

/* 状态圆点：执行中为品牌色，完成为成功色，失败为错误色 */
.tool-step__dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  flex: none;
  background: var(--td-brand-color);

  &.is-done {
    background: var(--td-success-color);
  }

  &.is-error {
    background: var(--td-error-color);
  }

  &.is-waiting {
    background: var(--td-warning-color);
  }
}

.tool-step__name {
  font-weight: 500;
  color: var(--td-text-color-primary);
}

.tool-step__code {
  font-family: var(--td-font-family-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: var(--td-font-size-body-small);
  color: var(--td-text-color-secondary);
}

.tool-step__status {
  margin-left: auto;
  color: var(--td-text-color-placeholder);
}

/* 需要人工确认的操作 */
.tool-step__approval {
  margin-top: var(--td-comp-margin-s);
  padding: var(--td-comp-paddingTB-s) var(--td-comp-paddingLR-s);
  border-radius: var(--td-radius-small);
  background: var(--td-warning-color-1, #fff1e9);
}

.tool-step__approval-text {
  color: var(--td-text-color-primary);
  margin-bottom: var(--td-comp-margin-s);
  /* MCP 外部工具的确认文案带完整 JSON 参数：保留换行与缩进，否则一长串挤成一行没法读 */
  white-space: pre-wrap;
  word-break: break-word;
  font-variant-numeric: tabular-nums;
}

.tool-step__approval-actions {
  display: flex;
  gap: var(--td-comp-margin-s);
}

.tool-step__row {
  display: flex;
  align-items: flex-start;
  gap: var(--td-comp-margin-s);
  margin-top: var(--td-comp-margin-xs);
}

.tool-step__label {
  flex: none;
  color: var(--td-text-color-placeholder);
}

.tool-step__value {
  font-family: var(--td-font-family-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  color: var(--td-text-color-secondary);
  white-space: pre-wrap;
  word-break: break-all;

  &.is-error {
    color: var(--td-error-color);
  }

  /* 阶段播报用品牌色 + 呼吸动画：和"执行中"圆点呼应，一眼看出这一行是动态的 */
  &.is-progress {
    color: var(--td-brand-color);
    animation: tool-progress-pulse 1.6s ease-in-out infinite;
  }
}

@keyframes tool-progress-pulse {
  0%,
  100% {
    opacity: 1;
  }
  50% {
    opacity: 0.45;
  }
}

/* ===== 引用来源区块 ===== */
.sources {
  margin-top: var(--td-comp-margin-m);
  border: 1px solid var(--td-component-stroke);
  border-radius: var(--td-radius-medium);
  background: var(--td-bg-color-container);
  overflow: hidden;
}

/* 生成中的一行摘要：去掉分隔线，别让它看起来像个只有表头的空列表 */
.sources--pending .sources__head {
  border-bottom: none;
}

.sources__hint {
  margin-left: var(--td-comp-margin-s);
  font-weight: 400;
  color: var(--td-text-color-placeholder);
}

.sources__head {
  display: flex;
  align-items: center;
  gap: var(--td-comp-margin-xs);
  padding: var(--td-comp-paddingTB-s) var(--td-comp-paddingLR-m);
  border-bottom: 1px solid var(--td-component-stroke);
  font-size: var(--td-font-size-body-small);
  font-weight: 500;
  color: var(--td-text-color-secondary);
}

.sources__icon {
  color: var(--td-brand-color);
}

.sources__count {
  margin-left: auto;
  padding: 0 8px;
  border-radius: 10px;
  background: var(--td-brand-color-light);
  color: var(--td-brand-color);
  font-size: 12px;
}

.source-item + .source-item {
  border-top: 1px solid var(--td-component-stroke);
}

.source-item__head {
  display: flex;
  align-items: center;
  gap: var(--td-comp-margin-s);
  width: 100%;
  padding: var(--td-comp-paddingTB-s) var(--td-comp-paddingLR-m);
  border: none;
  background: none;
  cursor: pointer;
  text-align: left;
  font: inherit;
  color: inherit;
  transition: background-color 0.2s;

  &:hover {
    background: var(--td-bg-color-secondarycontainer);
  }
}

.source-item__index {
  flex: none;
  width: 18px;
  height: 18px;
  line-height: 18px;
  border-radius: 4px;
  background: var(--td-brand-color-light);
  color: var(--td-brand-color);
  font-size: 12px;
  text-align: center;
}

.source-item__file {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--td-font-size-body-small);
  color: var(--td-text-color-primary);
}

.source-item__score {
  flex: none;
  font-size: 12px;
  color: var(--td-text-color-placeholder);
}

/* 来源类型标签：区分知识库与本次会话附件 */
.source-item__type {
  flex: none;
  padding: 0 6px;
  border-radius: 4px;
  font-size: 12px;
  line-height: 18px;

  &.is-kb {
    background: var(--td-brand-color-light);
    color: var(--td-brand-color);
  }

  &.is-file {
    background: var(--td-warning-color-1);
    color: var(--td-warning-color);
  }
}

.source-item__arrow {
  flex: none;
  color: var(--td-text-color-placeholder);
  transition: transform 0.2s;

  &.is-open {
    transform: rotate(180deg);
  }
}

/* 疑似注入角标：用 danger 色而不是 warning，因为它的含义是"这份资料可能被投毒"，
   和"本次附件"那个 warning 色标签不是同一类信息，不能撞色 */
.source-item__warn {
  flex: none;
  padding: 0 6px;
  border-radius: 4px;
  font-size: 12px;
  line-height: 18px;
  background: var(--td-error-color-1);
  color: var(--td-error-color);
  cursor: help;
}

.source-item__body {
  margin-left: var(--td-comp-margin-m);
  padding: 0 var(--td-comp-paddingLR-m) var(--td-comp-paddingTB-m);
  border-left: 2px solid var(--td-brand-color-light);
  font-size: var(--td-font-size-body-small);
  line-height: 1.7;
  color: var(--td-text-color-secondary);
  white-space: pre-wrap;
  word-break: break-word;
}

/* 引用定位入口：做成不起眼的文字链接，不与"片段正文"抢注意力 */
.source-item__locate {
  display: inline-block;
  margin-top: var(--td-comp-margin-xs);
  padding: 0;
  border: none;
  background: none;
  font-size: var(--td-font-size-body-small);
  color: var(--td-brand-color);
  cursor: pointer;

  &:hover {
    text-decoration: underline;
  }
}

/* ===== 引用定位弹窗：段落卡片流，被引片段高亮 ===== */
.ctx-list {
  max-height: 60vh;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: var(--td-comp-margin-s);
}

.ctx-empty {
  padding: var(--td-comp-paddingTB-l) 0;
  text-align: center;
  font-size: var(--td-font-size-body-small);
  color: var(--td-text-color-placeholder);
}

.ctx-chunk {
  padding: var(--td-comp-paddingTB-s) var(--td-comp-paddingLR-m);
  border-radius: var(--td-radius-medium);
  background: var(--td-bg-color-secondarycontainer);
}

/* 被引片段：品牌色描边 + 浅底，一眼对上"点的是哪段" */
.ctx-chunk.is-current {
  background: var(--td-brand-color-light);
  outline: 1px solid var(--td-brand-color);
}

.ctx-chunk__index {
  margin-bottom: var(--td-comp-margin-xs);
  font-size: var(--td-font-size-body-small);
  color: var(--td-text-color-placeholder);
}

.ctx-chunk.is-current .ctx-chunk__index {
  color: var(--td-brand-color);
  font-weight: 600;
}

.ctx-chunk__text {
  font-size: var(--td-font-size-body-medium);
  line-height: 1.7;
  color: var(--td-text-color-primary);
  white-space: pre-wrap;
  word-break: break-word;
}

/* ===== 发送区包裹层：承载拖拽/粘贴与规则提示 ===== */
.sender-wrap {
  position: relative;
  flex: none;
}

/* 拖拽悬停提示：覆盖整个发送区 */
.drop-hint {
  position: absolute;
  inset: 0;
  z-index: 10;
  display: flex;
  align-items: center;
  justify-content: center;
  border: 2px dashed var(--td-brand-color);
  border-radius: var(--td-radius-large);
  background: var(--td-brand-color-light);
  color: var(--td-brand-color);
  font-size: var(--td-font-size-body-small);
  pointer-events: none;
}

/* 上传规则提示：常驻发送区下方 */
.sender-hint {
  margin-top: var(--td-comp-margin-xs);
  font-size: 12px;
  line-height: 18px;
  color: var(--td-text-color-placeholder);
  text-align: center;
}

/* ===== 发送按钮：强制正圆形，覆盖 TDesign Button 默认 min-width/padding ===== */
:deep(.t-chat-sender__button .t-chat-sender__button__default) {
  padding: 0 !important;
  min-width: 0 !important;
  box-sizing: border-box !important;
  aspect-ratio: 1 / 1 !important;
  width: 32px !important;
  height: 32px !important;
  border-radius: 50% !important;
}

/* ===== 操作栏按钮：垂直居中对齐 ===== */
:deep(.t-chat__actions) {
  align-items: center;
}

:deep(.t-chat__actions .t-space) {
  display: flex;
  align-items: center;
}

:deep(.t-chat__actions .t-button) {
  min-width: 0;
  box-sizing: border-box;
}

.btn {
  color: var(--td-text-color-disabled);
  border: none;

  &:hover {
    color: var(--td-brand-color-hover);
    border: none;
    background: none;
  }
}

.btn.t-button {
  height: var(--td-comp-size-m);
  padding: 0;
}

.model-select {
  display: flex;
  align-items: center;
  .t-select__wrap{
    margin-right: var(--td-comp-margin-s);

  }
  .t-select {
    width: 112px;
    height: var(--td-comp-size-m);

    :deep(.t-input) {
      border-radius: var(--td-radius-round);
      padding: 0 15px;
    }

    :deep(.t-input.t-is-focused) {
      box-shadow: none;
    }
  }

  .check-box.t-button {
    border-radius: var(--td-radius-round);
    padding: 0 20px;
    box-sizing: border-box;
  }
}

:deep(.t-button__text) {
  display: flex;
  align-items: center;
  justify-content: center;

  span {
    margin-left: var(--td-comp-margin-s);
  }
}
</style>
