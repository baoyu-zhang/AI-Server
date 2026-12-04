// @vitest-environment happy-dom
/**
 * PartRenderer 组件测试
 *
 * 只测「分发」这件事：顺序、类型映射、图片的加载属性与占位比例、空内容不渲染。
 * t-chat-content 用 stub 替掉——markdown 怎么渲染是 TDesign 的事，不是这一层要验的。
 */
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import PartRenderer from '../PartRenderer.vue'
import type { ChatMessage } from '../../store/chat'

const stubs = {
  't-chat-content': {
    props: ['content', 'role'],
    template: '<div class="stub-md" :data-kind="content.type">{{ content.data }}</div>'
  }
}

function render(parts: ChatMessage['content'], props: Record<string, unknown> = {}) {
  return mount(PartRenderer, {
    props: { parts, ...props },
    global: { stubs }
  })
}

describe('PartRenderer 分发', () => {
  it('按 part 顺序渲染：文本 → 图片 → 思考 → 兜底', () => {
    const wrapper = render([
      { type: 'markdown', data: '# 标题' },
      { type: 'image', data: 'https://example.com/a.png', alt: '架构图', width: 800, height: 600 },
      { type: 'thinking', data: { text: '推理过程' } },
      { type: 'voice-transcript', data: '转写文本' } as never
    ])

    const kinds = wrapper.findAll('[data-part]').map(node => node.attributes('data-part'))
    expect(kinds).toEqual(['text', 'image', 'thinking', 'fallback'])
  })

  it('markdown 交给 t-chat-content，类型原样透传', () => {
    const wrapper = render([{ type: 'markdown', data: '**粗体**' }])
    const md = wrapper.find('.stub-md')
    expect(md.attributes('data-kind')).toBe('markdown')
    expect(md.text()).toBe('**粗体**')
  })

  it('纯文本用 text 类型，不当 markdown 解析', () => {
    const wrapper = render([{ type: 'text', data: 'a < b' }])
    expect(wrapper.find('.stub-md').attributes('data-kind')).toBe('text')
  })

  it('图片：原生懒加载 + 异步解码 + 有尺寸就算 aspect-ratio', () => {
    const wrapper = render([
      { type: 'image', data: 'https://example.com/a.png', alt: '架构图', width: 800, height: 600 }
    ])
    const img = wrapper.find('img')
    expect(img.attributes('loading')).toBe('lazy')
    expect(img.attributes('decoding')).toBe('async')
    expect(img.attributes('width')).toBe('800')
    expect(img.attributes('height')).toBe('600')
    expect(wrapper.find('[data-part="image"]').attributes('style')).toContain('aspect-ratio')
  })

  it('图片没有尺寸：退化成最小高度占位，不猜比例', () => {
    const wrapper = render([{ type: 'image', data: 'https://example.com/a.png' }])
    const style = wrapper.find('[data-part="image"]').attributes('style') || ''
    expect(style).toContain('min-height')
    expect(style).not.toContain('aspect-ratio')
  })

  it('空白文本段不渲染，不留空盒子', () => {
    const wrapper = render([
      { type: 'markdown', data: '   ' },
      { type: 'text', data: '\n' }
    ])
    expect(wrapper.findAll('[data-part]')).toHaveLength(0)
  })

  it('用户消息带 role，样式钩子能区分', () => {
    const wrapper = render([{ type: 'text', data: '你好' }], { role: 'user' })
    expect(wrapper.find('.part-renderer').classes()).toContain('part-renderer--user')
  })
})
