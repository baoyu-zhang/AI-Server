<script setup lang="ts">
/**
 * PartRenderer —— 按内容块类型分发渲染
 *
 * 以前正文只有一条 markdown 字符串，模板直接丢给 t-chat-content；一旦内容里出现图片、
 * 多种文本块（模型输出、系统提示），就只能靠「先拼字符串再解析」的土办法。这里把入口
 * 改成按 part 顺序分发：每个类型对应一个渲染分支，公共的加载/失败状态收在组件内部。
 *
 * 约定：
 * - 不认识的类型不静默丢弃——只要有文本就按正文兜底渲染，宁可样式朴素也不能吞内容；
 * - 图片带 width/height 时用 aspect-ratio 撑出占位框（防 CLS），没有就给最小高度骨架；
 * - 生成中（status=streaming）不隐藏任何 part，让内容随流自然增长。
 */
import { computed, reactive } from 'vue'
import type { ChatMessage } from '../store/chat'

const props = withDefaults(
  defineProps<{
    parts: ChatMessage['content']
    role?: 'user' | 'assistant'
    status?: 'streaming' | 'complete' | 'error'
  }>(),
  { role: 'assistant', status: 'complete' }
)

type RenderItem =
  | { key: number; kind: 'text'; as: 'markdown' | 'text'; data: string }
  | { key: number; kind: 'image'; src: string; alt: string; width?: number; height?: number }
  | { key: number; kind: 'thinking'; text: string }
  | { key: number; kind: 'fallback'; text: string }

const items = computed<RenderItem[]>(() => {
  const list: RenderItem[] = []
  props.parts.forEach((part, index) => {

    if (part.type === 'markdown' || part.type === 'text') {
      const data = typeof part.data === 'string' ? part.data : ''
      if (!data.trim()) return
      list.push({ key: index, kind: 'text', as: part.type, data })
      return
    }

    if (part.type === 'image') {
      const src = typeof part.data === 'string' ? part.data : ''
      if (!src) return
      list.push({
        key: index,
        kind: 'image',
        src,
        alt: part.alt || '图片',
        width: part.width,
        height: part.height
      })
      return
    }

    if (part.type === 'thinking') {
      const text = typeof part.data === 'string' ? part.data : part.data?.text || ''
      if (!text.trim()) return
      list.push({ key: index, kind: 'thinking', text })
      return
    }

    // 兜底：类型未登记但带了文本，按正文渲染，别让内容凭空消失。
    // 联合类型到这一步已经「穷尽」了，所以按运行时形状取值——服务端将来新增 part 类型时，
    // 这一步保证旧组件也能把内容显示出来，而不是静默丢弃。
    const raw = (part as { data?: unknown }).data
    const text = typeof raw === 'string' ? raw : ''
    if (text.trim()) list.push({ key: index, kind: 'fallback', text })
  })
  return list
})

// 图片三态：loading（骨架）/ done（淡入）/ error（占位提示）
const imageState = reactive(new Map<number, 'loading' | 'done' | 'error'>())

function stateOf(key: number) {
  return imageState.get(key) ?? 'loading'
}

function mark(key: number, state: 'done' | 'error') {
  imageState.set(key, state)
}

// 有尺寸才算得出比例：这是「防 CLS」的前提，没有尺寸只能给个最小高度兜住
function boxStyle(item: Extract<RenderItem, { kind: 'image' }>) {
  if (item.width && item.height) return { aspectRatio: `${item.width} / ${item.height}` }
  return { minHeight: '140px' }
}
</script>

<template>
  <div class="part-renderer" :class="[`part-renderer--${role}`, { 'is-streaming': status === 'streaming' }]">
    <template v-for="item in items" :key="item.key">
      <!-- 文本：markdown 走 t-chat-content 的 markdown 渲染，纯文本原样透传 -->
      <t-chat-content v-if="item.kind === 'text'" class="part part-text" data-part="text"
        :content="item.as === 'markdown' ? { type: 'markdown', data: item.data } : { type: 'text', data: item.data }"
        :role="role" />

      <!-- 图片：占位撑高度 + 原生懒加载（loading=lazy 比自写 IO 少 90% 代码，效果接近） -->
      <figure v-else-if="item.kind === 'image'" class="part part-image" data-part="image"
        :class="`is-${stateOf(item.key)}`" :style="boxStyle(item)">
        <img v-if="stateOf(item.key) !== 'error'" class="part-image__img" :src="item.src" :alt="item.alt"
          :width="item.width" :height="item.height" loading="lazy" decoding="async"
          @load="mark(item.key, 'done')" @error="mark(item.key, 'error')" />
        <figcaption v-else class="part-image__error">图片加载失败</figcaption>
        <span v-if="stateOf(item.key) === 'loading'" class="part-image__skeleton" aria-hidden="true" />
        <figcaption v-if="item.alt && stateOf(item.key) !== 'error'" class="part-image__caption">{{ item.alt }}</figcaption>
      </figure>

      <!-- 思考过程：正常情况下由消息头部折叠面板负责，这里只在 part 流里出现时兜底展示 -->
      <div v-else-if="item.kind === 'thinking'" class="part part-thinking" data-part="thinking">{{ item.text }}</div>

      <!-- 未登记类型：按纯文本兜底 -->
      <div v-else class="part part-fallback" data-part="fallback">{{ item.text }}</div>
    </template>
  </div>
</template>

<style scoped>
.part-renderer {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.part + .part {
  margin-top: var(--td-comp-margin-m, 12px);
}

.part-image {
  position: relative;
  margin: 0;
  border-radius: var(--td-radius-medium, 6px);
  overflow: hidden;
  background: var(--td-bg-color-secondarycontainer, #f3f3f3);
}

.part-image__img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: contain;
  opacity: 0;
  transition: opacity 0.2s ease;
}

.part-image.is-done .part-image__img {
  opacity: 1;
}

/* 加载骨架：只在占位阶段出现，图一到就撤，不留白色闪屏 */
.part-image__skeleton {
  position: absolute;
  inset: 0;
  background: linear-gradient(100deg, rgba(0, 0, 0, 0.04) 30%, rgba(0, 0, 0, 0.08) 50%, rgba(0, 0, 0, 0.04) 70%);
  background-size: 200% 100%;
  animation: part-skeleton 1.2s ease-in-out infinite;
}

@keyframes part-skeleton {
  from {
    background-position: 160% 0;
  }

  to {
    background-position: -60% 0;
  }
}

.part-image__caption,
.part-image__error {
  display: block;
  padding: 6px 10px;
  font-size: var(--td-font-size-body-small, 12px);
  color: var(--td-text-color-placeholder, #999);
  background: var(--td-bg-color-container, #fff);
}

.part-image__error {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 88px;
  background: none;
}

.part-thinking {
  padding: 8px 12px;
  border-left: 2px solid var(--td-brand-color-light, #e3f0ff);
  color: var(--td-text-color-secondary, #666);
  font-size: var(--td-font-size-body-small, 12px);
  white-space: pre-wrap;
}

.part-fallback {
  color: var(--td-text-color-primary, #333);
  white-space: pre-wrap;
}

/* 用户气泡里的图片按容器宽度等比显示，不做占位动画 */
.part-renderer--user .part-image {
  background: transparent;
}

.part-renderer--user .part-image__img {
  width: auto;
  max-width: 100%;
  max-height: 240px;
  opacity: 1;
  border-radius: var(--td-radius-default, 4px);
}
</style>
