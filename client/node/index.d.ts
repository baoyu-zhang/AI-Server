export interface AiClientConfig {
  baseUrl?: string
  tenantId?: string
  timeoutMs?: number
  maxRetries?: number
  auth?: AuthConfig
  chat?: { transport?: 'openai' | 'agui'; model?: string; sessionId?: string; threadId?: string }
  webhook?: { secret?: string; dedupeTtlMs?: number; maxSeen?: number }
  sso?: { issuer?: string; secret?: string; logoutUrl?: string }
  mcp?: { name?: string; transport?: 'http' | 'sse' | 'stdio'; url?: string; headers?: Record<string, string>; enabled?: boolean; requireApproval?: boolean | 'auto' | string[]; allowTools?: string[] }
}

export type AuthConfig =
  | { mode?: 'apiKey'; credential?: string; apiKey?: string }
  | { mode?: 'session'; credential?: string; sessionToken?: string }
  | { mode?: 'ssoTicket'; sub: string; name?: string; issuer?: string; secret?: string; ttlSeconds?: number }
  | { mode?: 'none' }

export type AiEvent =
  | { type: 'text'; delta: string }
  | { type: 'tool'; phase: 'start' | 'end' | 'result'; toolCallId?: string; name?: string; args?: any; result?: string }
  | { type: 'approval'; id: string; message?: string; toolName?: string; args?: any }
  | { type: 'sources'; items: any[] }
  | { type: 'memory'; action: 'inject' | 'add' | 'forget' | 'change'; injectedIds?: number[]; stats?: Record<string, any>; items?: any[] }
  | { type: 'usage'; inputTokens: number; outputTokens: number; totalTokens?: number }
  | { type: 'done'; threadId?: string; runId?: string; id?: string; model?: string; finishReason?: string; outcome?: any }
  | { type: 'notice'; name: string; value: any }
  | { type: 'error'; code: string; message: string }

export interface ChatOptions {
  messages: Array<{ id?: string; role: string; content: any }>
  stream?: boolean
  transport?: 'openai' | 'agui'
  model?: string
  sessionId?: string
  threadId?: string
  runId?: string
  thinking?: boolean
  reasoningEffort?: string
  resume?: Array<{ interruptId: string; status: string; payload?: { approved?: boolean } }>
  state?: Record<string, any>
  /** admin 鉴权时可指定已存在的用户 id，把记忆归属到客户系统的终端用户 */
  memoryUserId?: string
  auth?: AuthConfig
  signal?: AbortSignal
}

export interface WebhookEvent {
  event: string
  payload: Record<string, any>
  timestamp: number
  deliveryId: string
  duplicate: boolean
}

export class AiClientError extends Error {
  status: number | null
  code: string | null
  type: string | null
  retryable: boolean
  details: any
}

export function createAiClient(config?: AiClientConfig): {
  chat(options: ChatOptions): AsyncGenerator<AiEvent>
  chatText(options: ChatOptions): Promise<string>
  health(): Promise<any>
  me(): Promise<any>
  models(): Promise<any>
  /** 用量与配额自查（API Key 可用）：detail / summary / quota / tenantQuota */
  usage(options?: { limit?: number; auth?: AuthConfig }): Promise<any>
  uploadDocs(files: Array<{ filename?: string; content?: any; blob?: any; type?: string }>, options?: { sessionId?: string }): Promise<any>
  createApiKey(name: string, options?: { auth?: AuthConfig }): Promise<any>
  listApiKeys(options?: { auth?: AuthConfig }): Promise<any>
  sso: {
    ticket(options?: { sub?: string; name?: string; iss?: string; ttlSeconds?: number }): string
    login(sub: string, name?: string, options?: any): Promise<any>
    exchange(ticket?: string, options?: any): Promise<any>
    logout(ticket?: string, options?: any): Promise<any>
    verifyLogout(rawBody: any, signature: string, secret?: string): any
  }
  webhook: {
    verify(rawBody: any, signature: string, secret?: string): boolean
    parse(rawBody: any, signature: string, options?: { secret?: string; deliveryId?: string; eventHeader?: string }): WebhookEvent
    handle(rawBody: any, signature: string, options?: any): WebhookEvent
    expressHandler(onEvent: (event: WebhookEvent) => void | Promise<void>, options?: { secret?: string }): (req: any, res: any) => Promise<any>
    register(options: { url: string; events?: string[]; sessionToken?: string; auth?: AuthConfig }): Promise<any>
    /** 查询需要 session 凭证；传 sessionToken 或让 auth.mode=session/ssoTicket */
    list(options?: { sessionToken?: string; auth?: AuthConfig }): Promise<any>
    /** 投递记录对账；查询需要 session 凭证 */
    deliveries(webhookId: string, options?: { limit?: number; sessionToken?: string; auth?: AuthConfig }): Promise<any>
  }
  mcp: {
    configObject(options?: any): Record<string, any>
    configFragment(options?: any): string
    envLine(options?: any): string
    check(auth?: AuthConfig): Promise<any>
  }
  memory: {
    /**
     * options.memoryUserId：管理员凭据（admin API Key / admin session）可指定记忆归属的终端用户，
     * 用于替终端用户管理记忆池。服务端校验：非 admin 忽略、目标用户必须存在、非法值回落本人。
     */
    list(options?: { auth?: AuthConfig; memoryUserId?: string }): Promise<any>
    stats(options?: { auth?: AuthConfig; memoryUserId?: string }): Promise<any>
    add(content: string, options?: { auth?: AuthConfig; memoryUserId?: string }): Promise<any>
    update(id: number | string, patch: { content?: string; importance?: number; category?: string }, options?: { auth?: AuthConfig; memoryUserId?: string }): Promise<any>
    remove(id: number | string, options?: { auth?: AuthConfig; memoryUserId?: string }): Promise<any>
    /** 一键清空全部记忆（不可逆；SDK 自动携带 confirm=yes）。admin 可指定终端用户 */
    clearAll(options?: { auth?: AuthConfig; memoryUserId?: string }): Promise<{ ok: boolean; deleted: number; memoryUserId?: string }>
    history(options?: { auth?: AuthConfig; memoryUserId?: string }): Promise<any>
    export(options?: { auth?: AuthConfig; memoryUserId?: string }): Promise<any>
    reindex(options?: { auth?: AuthConfig; memoryUserId?: string }): Promise<any>
  }
}

export function verifySignature(rawBody: any, signature: string, secret: string): boolean
export function hmacHex(rawBody: any, secret: string): string
export function signTicket(payload: Record<string, any>, secret: string): string
export function buildTicket(options?: Record<string, any>): Record<string, any>
