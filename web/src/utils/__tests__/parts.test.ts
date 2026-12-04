/**
 * parts.ts 单元测试
 *
 * 这一层的口径必须和 ChatView.textOf 一致，否则会出现「正文显示 A、复制得到 B」。
 * 覆盖：
 * - toolcall 作为分段边界：模型调工具前后各说一遍时，只取最后一段
 * - 多段文本拼接（无工具调用时）
 * - thinking / attachment 不进正文
 * - image 透传 alt / width / height
 * - 未知类型按文本兜底
 * - textOfParts / hasRenderablePart 的口径
 */
import { describe, it, expect } from 'vitest'
import { partsOfEngineMessage, textOfParts, hasRenderablePart } from '../parts'

describe('partsOfEngineMessage', () => {
  it('无工具调用：多段文本按顺序拼接成一条 markdown', () => {
    const parts = partsOfEngineMessage([
      { type: 'markdown', data: '第一段。' },
      { type: 'text', data: '第二段。' }
    ])
    expect(parts).toEqual([{ type: 'markdown', data: '第一段。第二段。' }])
  })

  it('toolcall 是分段边界：只保留最后一段非空文本', () => {
    const parts = partsOfEngineMessage([
      { type: 'markdown', data: '我先说说思路。' },
      { type: 'toolcall-searchKnowledgeBase-x1', data: { args: '{}' } },
      { type: 'markdown', data: '查到三条，结论是……' }
    ])
    expect(parts).toEqual([{ type: 'markdown', data: '查到三条，结论是……' }])
  })

  it('工具调用后没有文本：退回工具前那段说明', () => {
    const parts = partsOfEngineMessage([
      { type: 'markdown', data: '我查一下。' },
      { type: 'toolcall-getWeather-x1', data: {} },
      { type: 'markdown', data: '   ' }
    ])
    expect(parts).toEqual([{ type: 'markdown', data: '我查一下。' }])
  })

  it('thinking 与 attachment 不进正文（分别由折叠面板、文件卡片渲染）', () => {
    const parts = partsOfEngineMessage([
      { type: 'thinking', data: { text: '内部推理' } },
      { type: 'attachment', data: [{ metadata: { fileId: 'f1' } }] },
      { type: 'markdown', data: '回答正文' }
    ])
    expect(parts).toEqual([{ type: 'markdown', data: '回答正文' }])
  })

  it('image 透传尺寸与 alt：没有尺寸就算不出占位比例', () => {
    const parts = partsOfEngineMessage([
      { type: 'markdown', data: '给你画了一张：' },
      { type: 'image', data: 'https://cdn.example.com/a.png', alt: '架构图', width: 800, height: 600 }
    ])
    expect(parts).toEqual([
      { type: 'markdown', data: '给你画了一张：' },
      { type: 'image', data: 'https://cdn.example.com/a.png', alt: '架构图', width: 800, height: 600 }
    ])
  })

  it('只有图片没有文字：也要产出一条 image part', () => {
    const parts = partsOfEngineMessage([{ type: 'image', data: 'blob:abc' }])
    expect(parts).toEqual([{ type: 'image', data: 'blob:abc', alt: undefined, width: undefined, height: undefined }])
  })

  it('未知类型有文本就按正文兜底，不能静默丢内容', () => {
    const parts = partsOfEngineMessage([
      { type: 'voice-transcript', data: '这是一段语音转写' }
    ])
    expect(parts).toEqual([{ type: 'markdown', data: '这是一段语音转写' }])
  })

  it('空内容 / 全空白 → 没有 part', () => {
    expect(partsOfEngineMessage([])).toEqual([])
    expect(partsOfEngineMessage([{ type: 'markdown', data: '  \n ' }])).toEqual([])
    expect(partsOfEngineMessage([{ type: 'image', data: '' }])).toEqual([])
  })
})

describe('textOfParts', () => {
  it('多段文本用空行连接并去掉首尾空白', () => {
    expect(textOfParts([
      { type: 'markdown', data: ' A ' },
      { type: 'text', data: 'B' }
    ])).toBe('A \n\nB')
  })

  it('图片不参与纯文本', () => {
    expect(textOfParts([
      { type: 'markdown', data: '正文' },
      { type: 'image', data: 'blob:abc' }
    ])).toBe('正文')
  })
})

describe('hasRenderablePart', () => {
  it('只有图片也算有内容（不能当空回复丢掉）', () => {
    expect(hasRenderablePart([{ type: 'image', data: 'blob:abc' }])).toBe(true)
  })

  it('空白文本 + 无图 → false', () => {
    expect(hasRenderablePart([{ type: 'markdown', data: '   ' }])).toBe(false)
    expect(hasRenderablePart([])).toBe(false)
  })
})
