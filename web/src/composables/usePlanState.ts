/**
 * usePlanState —— 多步骤计划归属 & 解析
 *
 * 原 ChatView.vue（约 L678-L729）的计划归属逻辑，独立成 composable。
 *
 * EngineMessage 这里用最小必要接口（role + content），不依赖 ChatView 内部定义——
 * composable 是独立模块，不强耦合 UI 组件。
 */
import { ref } from 'vue'

// 计划归属的 toolCallId（计划一到就用当时已知的最近一次落定）
export const planOwnerToolCallId = ref('')

// 引擎消息的最小接口：只需要 role + content 数组
export interface EngineMessage {
  role: string
  content?: Array<{ type: string; data?: { toolCallId?: string; toolCallName?: string } }>
}

// 扫引擎消息找最近一次 planSteps 调用的 id。必须从后往前：
// 一个会话里可能做过多次计划，只有最后一次的 id 才配得上当前 agentState.plan
export function latestPlanToolCallId(list: EngineMessage[]): string {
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

// 计划的改动按"整数组 replace"下发，可能在 TOOL_CALL_* 之后才到，
// 也可能在引擎把消息同步给 Vue 之前就到（同步走 queueMicrotask，存在时序竞态）。
// 所以这里只做「能落定就落定」，绝不依赖事件顺序。
export function syncPlanOwner(list: EngineMessage[]): void {
  const owner = latestPlanToolCallId(list)
  if (owner) planOwnerToolCallId.value = owner
}

// 解析当前应该由哪次 planSteps 调用认领 agentState.plan。
// 已记录的 id 失效（切会话 / 重放 / 刷新换了一批消息）时回退到"最近一次调用"，
// 保证任何恢复路径下计划都能找到自己的位置，不会因为 id 过期就消失。
export function resolvePlanOwner(list: EngineMessage[]): string {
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

// 重开新会话 / 登出时归零
export function resetPlanOwner(): void {
  planOwnerToolCallId.value = ''
}
