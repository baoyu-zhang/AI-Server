/**
 * useModelPicker —— 模型选择 + 深度思考开关
 *
 * 原来在 ChatView.vue（约 L417-L464），现在抽出来独立：
 * - 服务端 GET /api/models 下发选项，前端拉取后填下拉 + 深度思考按钮
 * - localStorage 持久化用户偏好（属于用户设置，不跟会话走）
 * - 模型下线时自动回落到服务端默认
 */
import { ref, computed, watch, onMounted } from 'vue'
import { MessagePlugin } from 'tdesign-vue-next'

type ModelOption = { id: string; label: string; description: string; reasoning: boolean; vision: boolean }

const MODEL_STORAGE_KEY = 'chat.selectedModel'

// fetchJson 是 ChatView 里定义的 fetch + authHeaders 封装，
// 直接在本 composable 里内联实现，避免循环 import
async function fetchJson<T>(url: string): Promise<T | null> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  try {
    const { authHeaders } = await import('../api/auth')
    Object.assign(headers, authHeaders())
  } catch { /* 没登录也能拉模型列表，只是服务端会给默认 */ }
  const resp = await fetch(url, { headers })
  if (!resp.ok) return null
  try { return (await resp.json()) as T } catch { return null }
}

export function useModelPicker() {
  const modelOptions = ref<ModelOption[]>([])
  const modelsLoading = ref(false)
  // 空字符串表示"还没拿到服务端列表"，拿到后会被填成默认模型
  const selectedModel = ref<string>(localStorage.getItem(MODEL_STORAGE_KEY) || '')

  const modelSelectOptions = computed(() => modelOptions.value.map(m => ({ value: m.id, label: m.label })))
  const currentModelDesc = computed(() => modelOptions.value.find(m => m.id === selectedModel.value)?.description || '')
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

  // 选择变化就落盘：直接 watch 而不是在每个交互处写，避免遗漏
  watch(selectedModel, (id) => {
    if (id) localStorage.setItem(MODEL_STORAGE_KEY, id)
  })

  // 组件挂载时拉一次
  onMounted(loadModels)

  return {
    modelOptions,
    selectedModel,
    modelsLoading,
    modelSelectOptions,
    currentModelDesc,
    thinkingOn,
    loadModels,
    toggleThinking
  }
}
