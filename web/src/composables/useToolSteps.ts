/**
 * useToolSteps —— 工具调用步骤的 sidecar（只存引擎没有但界面需要的信息）
 *
 * ChatView 里原来散落在各处的"工具执行中/等待审批/报错"等状态，
 * 全是"引擎消息里没有、但界面需要"的附属状态（sidecar），
 * 现在集中管理 + 提供从引擎消息 → ToolStep[] 的纯转换函数。
 */
import { reactive } from 'vue'
import type { ToolStep } from '../store/chat'

// 引擎消息的最小接口（和 usePlanState 保持一致的自包含定义）
export interface EngineMessage {
  role: string
  content?: Array<{
    type: string
    data?: { toolCallId?: string; toolCallName?: string; args?: unknown; result?: string }
  }>
}

// ===== sidecar =====
export const approvalByToolCallId = reactive(new Map<string, { interruptId: string; message?: string }>())
export const toolOutputById = reactive(new Map<string, string>())
export const toolErrorById = reactive(new Map<string, string>())
export const toolProgressById = reactive(new Map<string, string>())
export const activeToolIds = reactive(new Set<string>())
export const toolCallNames = reactive(new Map<string, string>())

// ===== 清空（登出 / 重开会话时调用） =====
export function clearToolSidecars(): void {
  approvalByToolCallId.clear()
  toolOutputById.clear()
  toolErrorById.clear()
  toolProgressById.clear()
  activeToolIds.clear()
  toolCallNames.clear()
}

// ===== 从全部消息里建立 toolCallId → 工具数据索引 =====
// 工具结果可能被引擎合并到"当前消息"或"上一轮消息"的 toolcall 块里，
// 这里对全部消息做一次统一索引，toolStepsOf 从索引里取完整数据
export function collectToolData(list: EngineMessage[]): Map<string, Record<string, any>> {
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

// 安全的 JSON.parse —— args 可能不是字符串、可能是空串、可能坏了
export function parseToolArgs(args?: unknown): unknown {
  if (typeof args !== 'string' || !args) return undefined
  try {
    return JSON.parse(args)
  } catch {
    return undefined
  }
}

// ===== 核心：一条 EngineMessage → ToolStep[] =====
// 按 toolcall 块遍历，每个 toolCallId 产出一个 ToolStep
export function toolStepsOf(message: EngineMessage, toolData: Map<string, Record<string, any>>): ToolStep[] {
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
