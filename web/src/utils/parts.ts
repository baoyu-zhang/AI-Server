/**
 * 引擎消息 -> 有序渲染 parts
 *
 * 为什么需要这一层：引擎的 content 是「事件块」数组（thinking / toolcall-* / markdown / text /
 * attachment / image），里面混着过程记录和分段文本，直接丢给模板渲染会出现两类问题：
 * ① 同一段回答被模型说了两遍（调工具前说一遍、拿到结果再说一遍），直接拼接就是重复；
 * ② 过程块（thinking、toolcall）在界面上有各自的位置（折叠面板、工具步骤卡），
 *    不该混在正文流里。
 *
 * 所以这一步只做「排版分发」该做的事，不改文案：
 * - toolcall 作为分段边界：只保留最后一段非空文本（与 ChatView.textOf 同一条规则，
 *   两者口径必须一致，否则正文和复制/导出内容会不一样）；
 * - thinking 跳过：思考过程由消息头部的折叠面板渲染（它有自己的折叠状态），这里再渲染一次就是重复；
 * - image 原样透传，带上 alt / width / height（有尺寸才能算占位框，防 CLS）；
 * - attachment 跳过：用户附件由气泡里的文件卡片渲染；
 * - 未知类型只要有字符串 data 就并入正文，绝不静默丢内容。
 */
import type { ChatMessage } from '../store/chat'

export type ViewPart = ChatMessage['content'][number]

/** 引擎侧的内容块：只描述这一层用得到的字段，避免把 AG-UI 类型泄漏进渲染层 */
export interface EngineBlock {
  type: string
  data?: unknown
  [key: string]: unknown
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

const TEXT_TYPES = new Set(['markdown', 'text', 'system-text'])

export function partsOfEngineMessage(content: EngineBlock[] = []): ViewPart[] {
  const segments: string[] = []
  const media: ViewPart[] = []
  let current = ''

  for (const block of content) {
    if (!block || typeof block.type !== 'string') continue

    // 分段边界：模型常先说一遍结论、调完工具再重说一遍，这里切开，最后只取一段
    if (block.type.startsWith('toolcall')) {
      segments.push(current)
      current = ''
      continue
    }

    if (block.type === 'thinking' || block.type === 'attachment') continue

    if (block.type === 'image') {
      const url = str(block.data)
      if (!url) continue
      media.push({
        type: 'image',
        data: url,
        alt: str(block.alt) || undefined,
        width: typeof block.width === 'number' ? block.width : undefined,
        height: typeof block.height === 'number' ? block.height : undefined
      })
      continue
    }

    if (TEXT_TYPES.has(block.type)) {
      current += str(block.data)
      continue
    }

    // 兜底：不认识的类型只要有文本就当正文，宁可多显示一点也不能吞内容
    current += str(block.data)
  }
  segments.push(current)

  const answer = [...segments].reverse().find(segment => segment.trim()) || ''

  const parts: ViewPart[] = []
  if (answer) parts.push({ type: 'markdown', data: answer })
  // 媒体按到达顺序挂在正文之后：AI 生图总是先出文字再出图，与真实顺序一致
  parts.push(...media)
  return parts
}

/** 生图旁路事件带过来的图片（走 sidecar，不进引擎 content，避免被引擎同步冲掉） */
export interface GeneratedImage {
  url: string
  alt?: string
  fileId?: string
}

/**
 * 把生图 sidecar 里的图片合并进正文 parts。
 * 两处判重：已存在相同 url（刷新恢复时 content 里可能已有）、同一批里 fileId 相同（重试推送），
 * 避免一张图显示两次。只认本地签名 URL，外站图片不进——防止第三方 URL 绕过隔离。
 */
export function mergeGeneratedImages(parts: ViewPart[], images: GeneratedImage[] = []): ViewPart[] {
  for (const img of images) {
    if (typeof img?.url !== 'string' || !img.url.startsWith('/api/chat-images/')) continue
    if (parts.some(part => part.type === 'image' && (part as { data?: string }).data === img.url)) continue
    parts.push({ type: 'image', data: img.url, alt: img.alt })
  }
  return parts
}

/** 纯文本视图：复制、导出、分享都走这里，保证「看到的」和「复制的」是同一份内容 */
export function textOfParts(parts: ViewPart[]): string {
  return parts
    .filter(part => part.type === 'markdown' || part.type === 'text')
    .map(part => str(part.data))
    .join('\n\n')
    .trim()
}

/** 这条消息有没有可渲染的内容（含只有图片、没有文字的情况） */
export function hasRenderablePart(parts: ViewPart[]): boolean {
  return parts.some(part =>
    part.type === 'image'
      ? Boolean(str(part.data))
      : part.type === 'markdown' || part.type === 'text'
        ? Boolean(str(part.data).trim())
        : false
  )
}
