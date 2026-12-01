<template>
  <!--
    聊天页右侧面板：只保留和对话直接相关的三块——知识库文档、候选人、记忆。
    用量 / 密钥 / 通知 / 账号 / 管理已拆到 /console/* 独立路由全宽展示，
    不再挤在 420px 窄栏里横滚表格。
  -->
  <aside class="side-panel">
    <t-tabs v-model="tab" size="medium" @change="onTabChange">
      <t-tab-panel value="docs" label="文档">
        <DocPanel ref="docRef" @changed="onDocsChanged" />
      </t-tab-panel>
      <!--
        业务面板按场景渲染：招聘场景显示「候选人」页签（/api/candidates 等接口存在）；
        别的场景那个接口根本不存在，硬渲染只会 404 + 空白。
        客户也可以在 branding.json 里设 panels.candidates=false 主动隐藏。
      -->
      <t-tab-panel v-if="showCandidates" value="candidates" :label="term('candidate')">
        <CandidatePanel ref="candRef" @ask="forwardAsk" />
      </t-tab-panel>
      <!-- 订单场景的业务面板：订单清单（/api/orders） -->
      <t-tab-panel v-if="showOrders" value="orders" label="订单">
        <OrderPanel ref="orderRef" @ask="forwardAsk" />
      </t-tab-panel>
      <!-- 求职场景的业务面板：诊断 / 改写草稿 / 题库 / 练习记录 -->
      <t-tab-panel v-if="showJobseeker" value="jobseeker" label="求职助手">
        <JobseekerPanel ref="jobseekerRef" @ask="forwardAsk" />
      </t-tab-panel>
      <!-- 记忆是 AI 在对话里自动追加的，留在聊天页才能立刻看到刚记住的事实 -->
      <t-tab-panel value="memory" label="记忆">
        <MemoryPanel ref="memoryRef" />
      </t-tab-panel>
    </t-tabs>
  </aside>
</template>

<script setup lang="ts">
import { ref, watch, computed } from 'vue'
import DocPanel from './DocPanel.vue'
import CandidatePanel from './CandidatePanel.vue'
import OrderPanel from './OrderPanel.vue'
import JobseekerPanel from './JobseekerPanel.vue'
import MemoryPanel from './MemoryPanel.vue'
import { branding, term, businessPanelId } from '../config/branding'

// 候选人面板的「评估 / 改状态」不自己发请求，而是让上层往对话里发一句话——
// 这样改状态仍走 interrupt 审批，不会出现「界面上点一下就把人淘汰了」的旁路。
const emit = defineEmits<{ ask: [text: string] }>()

// 业务面板的显示条件：场景声明了要哪个面板，且客户没在 branding.json 里关掉。
// 两个条件都要——branding 是异步加载的，场景信息晚到时这里会先 false 再变 true。
const panelId = computed(() => businessPanelId())
const showCandidates = computed(() => panelId.value === 'candidates' && branding.panels.candidates)
const showOrders = computed(() => panelId.value === 'orders')
const showJobseeker = computed(() => panelId.value === 'jobseeker' && branding.panels.jobseeker)

/**
 * 导航在 ChatView 顶部的面板切换器，这里只渲染当前面板；
 * 内部 t-tabs 保留用于内容切换与缓存，但 nav 隐藏。
 */
const props = defineProps<{
  activeTab?: 'docs' | 'candidates' | 'orders' | 'jobseeker' | 'memory'
}>()

const tab = ref(props.activeTab || 'docs')
watch(() => props.activeTab, value => {
  if (!value) return
  tab.value = value
  onTabChange(value)
})
const docRef = ref<InstanceType<typeof DocPanel> | null>(null)
const candRef = ref<InstanceType<typeof CandidatePanel> | null>(null)
const orderRef = ref<InstanceType<typeof OrderPanel> | null>(null)
const jobseekerRef = ref<InstanceType<typeof JobseekerPanel> | null>(null)
const memoryRef = ref<InstanceType<typeof MemoryPanel> | null>(null)

function onDocsChanged() {
  void candRef.value?.load()
  // 上传新简历 / JD 后，求职面板的下拉框也要跟着刷新
  void jobseekerRef.value?.load()
}

function forwardAsk(text: string) {
  emit('ask', text)
}

function onTabChange(value: string | number) {
  // 分数与状态是对话里改的，切过来必须重拉
  if (value === 'candidates') void candRef.value?.load()
  if (value === 'jobseeker') void jobseekerRef.value?.load()
  // 记忆同理，AI 会在对话中自动追加
  if (value === 'memory') void memoryRef.value?.load()
}

// 对话里的工具会写业务数据（诊断/草稿/题库、候选人状态、订单），但面板在挂载后不会
// 自动重拉。每轮 run 结束时统一刷新一次当前场景的业务面板，避免"结果已落库、界面
// 还显示还没有记录"。只刷业务面板，文档/记忆有自己的触发时机。
function reloadBusinessPanel() {
  void candRef.value?.load()
  void jobseekerRef.value?.load()
  void orderRef.value?.load()
}

defineExpose({
  loadDocuments: () => docRef.value?.loadDocuments(),
  loadCandidates: () => candRef.value?.load(),
  loadJobseeker: () => jobseekerRef.value?.load(),
  loadMemory: () => memoryRef.value?.load(),
  reloadBusinessPanel
})
</script>

<style scoped lang="scss">
.side-panel {
  height: 100%;
  display: flex;
  flex-direction: column;
  background: var(--td-bg-color-container);
  box-sizing: border-box;

  :deep(.t-tabs) {
    height: 100%;
    display: flex;
    flex-direction: column;
  }

  :deep(.t-tabs__nav) {
    display: none;
  }

  :deep(.t-tabs__content) {
    flex: 1;
    min-height: 0;
  }

  :deep(.t-tab-panel) {
    height: 100%;
  }
}
</style>
