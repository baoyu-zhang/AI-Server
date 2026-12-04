/**
 * 生图旁路（image_part CUSTOM 事件 → sidecar → parts）的纯逻辑测试。
 *
 * 为什么抽出来测而不挂 ChatView：
 * 真正容易出错的是「一张图显示两次」和「外站 URL 混进来」两条，
 * 它们都是纯数据合并逻辑；挂组件测会把 AG-UI 引擎、pinia 一起拖进来，
 * 慢且脆弱。组件层只负责把事件写进 reactive Map，map 的更新由 Vue 保证。
 */
import { describe, it, expect } from 'vitest'
import { mergeGeneratedImages, type ViewPart, type GeneratedImage } from '../parts'

const URL_A = '/api/chat-images/gen-1?sig=mock'
const URL_B = '/api/chat-images/gen-2?sig=mock'

describe('mergeGeneratedImages', () => {
  it('空列表：原 parts 不动', () => {
    const parts: ViewPart[] = [{ type: 'markdown', data: '画好了' }]
    expect(mergeGeneratedImages(parts, [])).toEqual([{ type: 'markdown', data: '画好了' }])
  })

  it('图片追加到正文末尾（先文字后图，符合真实时序）', () => {
    const parts: ViewPart[] = [{ type: 'markdown', data: '画好了' }]
    mergeGeneratedImages(parts, [{ url: URL_A, alt: '橘猫' }])
    expect(parts).toEqual([
      { type: 'markdown', data: '画好了' },
      { type: 'image', data: URL_A, alt: '橘猫' }
    ])
  })

  it('只有图没有字也算有内容（渲染层据此不合并空消息）', () => {
    const parts: ViewPart[] = []
    mergeGeneratedImages(parts, [{ url: URL_A }])
    expect(parts).toHaveLength(1)
    expect(parts[0].type).toBe('image')
  })

  it('同一 url 不重复追加（刷新恢复时 content 里已有图）', () => {
    const parts: ViewPart[] = [
      { type: 'markdown', data: '画好了' },
      { type: 'image', data: URL_A }
    ]
    mergeGeneratedImages(parts, [{ url: URL_A, fileId: 'f1' }])
    expect(parts.filter(p => p.type === 'image')).toHaveLength(1)
  })

  it('同批里同 fileId 只收一次（服务端重试推送）', () => {
    const parts: ViewPart[] = []
    const images: GeneratedImage[] = [
      { url: URL_A, fileId: 'f1' },
      { url: URL_A, fileId: 'f1' }
    ]
    // 去重在写入 sidecar 时已做一次；这里再按 url 兜底
    mergeGeneratedImages(parts, images)
    expect(parts).toHaveLength(1)
  })

  it('外站 URL 不进（只认本地签名地址）', () => {
    const parts: ViewPart[] = []
    mergeGeneratedImages(parts, [
      { url: 'https://evil.example.com/x.png' },
      { url: 'http://localhost:3000/api/chat-images/gen?sig=x' },
      { url: URL_B }
    ])
    expect(parts).toEqual([{ type: 'image', data: URL_B, alt: undefined }])
  })

  it('多张图按到达顺序追加', () => {
    const parts: ViewPart[] = []
    mergeGeneratedImages(parts, [{ url: URL_A }, { url: URL_B }])
    expect(parts.map(p => (p as { data: string }).data)).toEqual([URL_A, URL_B])
  })
})
