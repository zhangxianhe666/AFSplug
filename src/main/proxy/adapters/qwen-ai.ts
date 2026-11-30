/**
 * Qwen AI International Adapter
 * Implements chat.qwen.ai API protocol
 * Based on qwen3-reverse project
 */

import axios, { AxiosResponse } from 'axios'
import { PassThrough } from 'stream'
import { existsSync, mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import { createParser } from 'eventsource-parser'
import { Account, Provider } from '../../store/types'
import { hasToolUse, parseToolUse, ToolCall } from '../promptToolUse'

const QWEN_AI_BASE = 'https://chat.qwen.ai'

/**
 * 注意：这里刻意不发送 bx-ua / bx-umidtoken。
 *
 * 这两个头是阿里 baxia 风控的「设备指纹」，由 chat.qwen.ai 页面里的 JS 按当前设备现场计算，
 * 与浏览器指纹、Cookie 里的 cna/ssxmod_itna 一一配对。历史版本曾硬编码别的设备的 bx-ua，
 * 结果每次请求都被判定「指纹与 Cookie 不匹配」，直接返回
 * FAIL_SYS_USER_VALIDATE / RGV587_ERROR（x5sec punish），100% 失败。
 * 因此改为不发送：让上游退回到 Cookie 维度的校验，由用户提供的完整 Cookie 提供设备标识。
 */
const DEFAULT_HEADERS = {
  Accept: 'application/json',
  'Accept-Language': 'en-US,en;q=0.9',
  'Content-Type': 'application/json',
  source: 'web',
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36',
  'sec-ch-ua': '"Not:A-Brand";v="99", "Google Chrome";v="145", "Chromium";v="145"',
  'sec-ch-ua-mobile': '?0',
  'sec-ch-ua-platform': '"macOS"',
  'Sec-Fetch-Dest': 'empty',
  'Sec-Fetch-Mode': 'cors',
  'Sec-Fetch-Site': 'same-origin',
  'bx-v': '2.5.36',
  Timezone: 'Mon Feb 23 2026 22:06:02 GMT+0800',
  Version: '0.2.35',
  Origin: 'https://chat.qwen.ai',
}

/**
 * 诊断落盘：存在 /tmp/qwenai-debug.on 时，把上游原始响应写到 /tmp/qwenai-debug/。
 * 用于判断「200 但内容为空」到底是凭证问题、参数问题还是协议变更。
 */
function qwenAiDebugDump(name: string, content: string): void {
  try {
    if (!existsSync('/tmp/qwenai-debug.on')) return
    const dir = '/tmp/qwenai-debug'
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, name), content, 'utf-8')
  } catch {
    // 诊断代码不得影响主流程
  }
}

/**
 * 上游非 SSE 响应体的错误分类。
 * chat.qwen.ai 用 HTTP 200 + JSON 表达业务错误，必须按内容判定，不能依赖状态码。
 */
type UpstreamFault =
  | 'model_not_found'
  | 'risk_control'
  | 'auth'
  | 'token_expired'
  | 'waf_challenge'
  | 'unknown'

function classifyUpstreamBody(text: string): UpstreamFault {
  const t = text.trim()
  if (/<!doctype\s+html|aliyun_waf|<html/i.test(t)) return 'waf_challenge'
  if (/Token has expired|token expired|session has expired/i.test(t)) return 'token_expired'
  if (/RGV587|FAIL_SYS_USER_VALIDATE|x5sec|bxpunish|punish/i.test(t)) return 'risk_control'
  if (/Model not found|Not_Found|model_not_found/i.test(t)) return 'model_not_found'
  if (/Unauthorized|invalid token|invalid_token|401|not logged in/i.test(t)) return 'auth'
  return 'unknown'
}

function safeJsonParse(text: string): any {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

const MODEL_ALIASES: Record<string, string> = {
  qwen: 'qwen3.7-max',
  qwen3: 'qwen3.7-max',
  'qwen3.7': 'qwen3.7-max',
  'qwen3.8': 'qwen3.8-max',
  qwen4: 'qwen4-max',
  // 历史别名：Qwen3.6 系列在上游已下架（GET /api/models 里不存在），
  // 老配置里的模型名统一兜底到当前旗舰，避免历史映射变成僵尸请求。
  'qwen3.6': 'qwen3.7-max',
  'qwen3.6-plus': 'qwen3.7-max',
  'qwen3.6-35b-a3b': 'qwen3.7-max',
  'qwen3.6-27b': 'qwen3.7-max',
  'qwen3-coder': 'qwen3.7-max',
  'qwen3-coder-plus': 'qwen3.7-max',
}

interface QwenAiMessage {
  role: 'user' | 'assistant' | 'system'
  content: string
}

interface ChatCompletionRequest {
  model: string
  /** Original model name before mapping (used for feature detection like thinking mode) */
  originalModel?: string
  messages: QwenAiMessage[]
  stream?: boolean
  temperature?: number
  enable_thinking?: boolean
  thinking_budget?: number
  chatId?: string
}

function uuid(): string {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0
    const v = c === 'x' ? r : (r & 0x3) | 0x8
    return v.toString(16)
  })
}

function timestamp(): number {
  return Date.now()
}

export class QwenAiAdapter {
  private provider: Provider
  private account: Account
  private axiosInstance = axios.create({
    timeout: 120000,
    maxBodyLength: Infinity,
    maxContentLength: Infinity,
  })
  /** 上游模型列表缓存（纠正失效模型 ID 用） */
  private modelListCache: { at: number; ids: string[] } | null = null

  constructor(provider: Provider, account: Account) {
    this.provider = provider
    this.account = account
  }

  private getToken(): string {
    const credentials = this.account.credentials
    const raw = credentials.token || credentials.accessToken || credentials.apiKey || ''
    // 用户可能把整条 "Bearer eyJ..." 或带引号的值粘进来，统一清洗成裸 JWT
    return String(raw)
      .trim()
      .replace(/^["']|["']$/g, '')
      .replace(/^Bearer\s+/i, '')
      .trim()
  }

  private getCookies(): string {
    const credentials = this.account.credentials
    return credentials.cookies || credentials.cookie || ''
  }

  /** 凭证体检：只暴露「有没有、多长、含哪些键名」，不落 Cookie 值本身 */
  private describeCredentials(): Record<string, unknown> {
    const cookie = this.getCookies()
    const keys = cookie
      ? cookie
          .split(';')
          .map((part) => part.split('=')[0].trim())
          .filter(Boolean)
      : []
    return {
      hasCookies: cookie.length > 0,
      cookieLen: cookie.length,
      cookieKeys: keys,
      // chat.qwen.ai 风控强依赖这几个设备/会话 Cookie，缺了基本等于自曝
      missingKeyCookies: ['cna', 'ssxmod_itna', '_bl_uid'].filter((k) => !keys.includes(k)),
      tokenLen: this.getToken().length,
    }
  }

  /**
   * 若响应不是 SSE，则把整个流读完并返回文本；是 SSE 返回 null（保持流可继续消费）。
   */
  private async readBodyIfNotSse(response: AxiosResponse): Promise<string | null> {
    const contentType = String(response.headers?.['content-type'] || '')
    if (contentType.includes('event-stream')) return null

    const stream: any = response.data
    if (!stream || typeof stream.on !== 'function') {
      return typeof stream === 'string' ? stream : JSON.stringify(stream ?? '')
    }

    return new Promise<string>((resolve) => {
      let out = ''
      let done = false
      const finish = () => {
        if (done) return
        done = true
        clearTimeout(timer)
        resolve(out)
      }
      const timer = setTimeout(() => {
        try {
          stream.destroy?.()
        } catch {
          // 忽略
        }
        finish()
      }, 15000)
      stream.on('data', (buf: Buffer) => {
        out += buf.toString()
      })
      stream.once('end', finish)
      stream.once('close', finish)
      stream.once('error', finish)
    })
  }

  /** 拉上游真实模型列表（带 10 分钟缓存），用于纠正失效的模型 ID */
  private async fetchUpstreamModels(): Promise<string[]> {
    if (this.modelListCache && Date.now() - this.modelListCache.at < 10 * 60 * 1000) {
      return this.modelListCache.ids
    }
    try {
      const res = await this.axiosInstance.get(`${QWEN_AI_BASE}/api/models`, {
        headers: {
          ...this.getHeaders(),
          Accept: 'application/json, text/plain, */*',
          Referer: 'https://chat.qwen.ai/',
        },
        timeout: 20000,
        validateStatus: () => true,
      })

      const body = typeof res.data === 'string' ? safeJsonParse(res.data) : res.data
      const raw = (body as any)?.data ?? body
      const ids: string[] = []
      if (Array.isArray(raw)) {
        for (const item of raw) {
          if (typeof item === 'string') ids.push(item)
          else if (item && typeof item === 'object') {
            const id = item.id || item.model_id || item.name
            if (typeof id === 'string') ids.push(id)
          }
        }
      }
      qwenAiDebugDump(
        `models-${Date.now()}.json`,
        JSON.stringify({ status: res.status, ids, raw: body }, null, 2),
      )
      if (ids.length) {
        this.modelListCache = { at: Date.now(), ids }
      }
      return ids
    } catch (error) {
      qwenAiDebugDump(
        `models-error-${Date.now()}.txt`,
        error instanceof Error ? error.message : String(error),
      )
      return []
    }
  }

  /** 在候选列表里挑一个最接近的模型 ID */
  private pickClosestModel(requested: string, ids: string[]): string | null {
    if (!ids.length) return null
    const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '')
    const target = norm(requested)

    const exact = ids.find((id) => norm(id) === target)
    if (exact) return exact

    const contains = ids.find((id) => norm(id).includes(target) || target.includes(norm(id)))
    if (contains) return contains

    const tokens = requested
      .toLowerCase()
      .split(/[^a-z0-9.]+/)
      .filter(Boolean)
    // 必须「全部词元都命中」才算同一款模型：否则 qwen3.6-plus 会被宽松匹配到 qwen3.7-plus，
    // 拿一个错的模型 ID 去重试，只会把错误信息变得难懂。
    const best = ids
      .map((id) => {
        const lower = id.toLowerCase()
        const score = tokens.reduce((acc, tk) => (lower.includes(tk) ? acc + 1 : acc), 0)
        return { id, score, len: id.length }
      })
      .filter((x) => tokens.length > 0 && x.score === tokens.length)
      .sort((a, b) => b.score - a.score || a.len - b.len)[0]

    return best?.id ?? null
  }

  /** 把上游错误体翻成人话，并保留 RGV587 / x5sec 关键字供上层跳过无意义重试 */
  private buildUpstreamError(body: string, modelId: string): Error {
    const fault = classifyUpstreamBody(body)
    const snippet = body.trim().slice(0, 300)

    if (fault === 'waf_challenge') {
      return new Error(
        `Qwen AI 被阿里 WAF 挑战页拦截（HTTP 200 返回 HTML 而非 JSON，model=${modelId}）。` +
          `该类挑战只能由浏览器执行 JS 解开，脚本客户端无法绕过；` +
          `说明当前客户端指纹已被 chat.qwen.ai 标记，需要换机制而不是换参数。`,
      )
    }
    if (fault === 'token_expired') {
      return new Error(
        `Qwen AI token 已过期（chat.qwen.ai 的 access token 仅 15 分钟有效，model=${modelId}）。` +
          `请到浏览器 localStorage 重新复制 token，并把同一会话的完整 Cookie 一起填上。`,
      )
    }
    if (fault === 'risk_control') {
      return new Error(
        `Qwen AI 触发阿里风控（x5sec / RGV587），上游拒绝了本次请求（model=${modelId}）。` +
          `请检查账号 Cookie 是否为 chat.qwen.ai 的完整 Cookie（至少包含 cna、ssxmod_itna、_bl_uid、token）。` +
          `原始响应: ${snippet}`,
      )
    }
    if (fault === 'auth') {
      return new Error(
        `Qwen AI 登录态无效（token 过期或已被顶掉），请重新复制 token（model=${modelId}）。原始响应: ${snippet}`,
      )
    }
    return new Error(`Qwen AI 上游返回异常响应（model=${modelId}）。原始响应: ${snippet}`)
  }

  private getHeaders(chatId?: string): Record<string, string> {
    const headers: Record<string, string> = {
      ...DEFAULT_HEADERS,
      Authorization: `Bearer ${this.getToken()}`,
      'X-Request-Id': uuid(),
    }

    if (chatId) {
      headers['Referer'] = `https://chat.qwen.ai/c/${chatId}`
    }

    const cookies = this.getCookies()
    if (cookies) {
      headers['Cookie'] = cookies
    } else {
      console.warn('[QwenAI] Warning: No cookies provided. This may cause Bad_Request error.')
      console.warn('[QwenAI] Required cookies: cnaui, aui, sca, xlly_s, cna, token, _bl_uid, x-ap')
    }

    return headers
  }

  mapModel(openaiModel: string): string {
    let model = openaiModel
    let forceThinking: boolean | undefined
    
    if (model.endsWith('-thinking')) {
      forceThinking = true
      model = model.slice(0, -9)
    } else if (model.endsWith('-fast')) {
      forceThinking = false
      model = model.slice(0, -5)
    }
    
    ;(this as any)._forceThinking = forceThinking
    
    const lowerModel = model.toLowerCase()
    
    if (MODEL_ALIASES[lowerModel]) {
      return MODEL_ALIASES[lowerModel]
    }
    
    if (this.provider.modelMappings) {
      for (const [key, value] of Object.entries(this.provider.modelMappings)) {
        if (key.toLowerCase() === lowerModel) {
          return value
        }
      }
    }
    
    return model
  }

  async createChat(modelId: string, title: string = 'New Chat'): Promise<string> {
    const url = `${QWEN_AI_BASE}/api/v2/chats/new`
    const payload = {
      title,
      models: [modelId],
      chat_mode: 'normal',
      chat_type: 't2t',
      timestamp: Date.now(),
      project_id: '',
    }

    try {
      const response = await this.axiosInstance.post(url, payload, {
        headers: this.getHeaders(),
        // 上游会用 200 + JSON/HTML 表达失败，统一自己判定，避免 axios 直接抛错丢掉原文
        validateStatus: () => true,
        transformResponse: [(data) => data],
      })

      const raw = typeof response.data === 'string' ? response.data : JSON.stringify(response.data)
      qwenAiDebugDump(`chat-${Date.now()}-${modelId}.json`, raw.slice(0, 4000))

      const parsed = safeJsonParse(raw)

      if (parsed?.data?.id) {
        console.log('[QwenAI] Created chat:', parsed.data.id)
        return parsed.data.id
      }

      // 没拿到 chat id：把上游的失败原因翻成人话抛出去（Token 过期 / WAF 挑战页 / 模型不可用）
      throw this.buildUpstreamError(raw, modelId)
    } catch (error) {
      console.error('[QwenAI] Failed to create chat:', error)
      throw error
    }
  }

  async deleteChat(chatId: string): Promise<boolean> {
    const url = `${QWEN_AI_BASE}/api/v2/chats/${chatId}`

    try {
      const response = await this.axiosInstance.delete(url, {
        headers: this.getHeaders(),
      })

      if (response.data?.success) {
        console.log('[QwenAI] Deleted chat:', chatId)
        return true
      }

      console.warn('[QwenAI] Failed to delete chat:', response.data)
      return false
    } catch (error) {
      console.error('[QwenAI] Failed to delete chat:', error)
      return false
    }
  }

  /**
   * Delete all chats for the current account
   * @returns Promise<boolean> - true if deletion was successful
   */
  async deleteAllChats(): Promise<boolean> {
    const url = `${QWEN_AI_BASE}/api/v2/chats/`

    try {
      console.log('[QwenAI] Deleting all chats for account')
      
      const response = await this.axiosInstance.delete(url, {
        headers: this.getHeaders(),
      })

      if (response.data?.success) {
        console.log('[QwenAI] All chats deleted successfully')
        return true
      }

      console.warn('[QwenAI] Failed to delete all chats:', response.data)
      return false
    } catch (error) {
      console.error('[QwenAI] Failed to delete all chats:', error)
      return false
    }
  }

  async chatCompletion(request: ChatCompletionRequest): Promise<{
    response: AxiosResponse
    chatId: string
    parentId: string | null
  }> {
    const token = this.getToken()
    if (!token) {
      throw new Error('Qwen AI token not configured, please add token in account settings')
    }

    const modelId = this.mapModel(request.model)
    
    // Get forced thinking mode setting from originalModel (preserves user's intent before mapping)
    // If originalModel exists, use it for thinking detection; otherwise fall back to request.model
    const modelForThinking = request.originalModel || request.model
    const modelLower = modelForThinking.toLowerCase()
    let forceThinking: boolean | undefined
    if (modelForThinking.endsWith('-thinking')) {
      forceThinking = true
    } else if (modelForThinking.endsWith('-fast')) {
      forceThinking = false
    } else if (modelLower.includes('think') || modelLower.includes('r1')) {
      // Auto-enable thinking based on model name keywords (e.g. "Qwen3.6-Plus-AI-Think-Search")
      forceThinking = true
      console.log('[QwenAI] Thinking mode enabled (from model name keyword)')
    } else {
      // Use the forceThinking from mapModel if no originalModel-specific detection
      forceThinking = (this as any)._forceThinking
    }

    const messages = request.messages
    
    // Extract system message and user message
    let systemContent = ''
    let userContent = ''
    
    // Single-turn mode: extract all messages
    for (const msg of messages) {
      if (msg.role === 'system') {
        systemContent += (systemContent ? '\n\n' : '') + msg.content
      } else if (msg.role === 'user') {
        userContent = msg.content
      }
    }
    
    // If system prompt exists, prepend it to user content
    if (systemContent) {
      userContent = `${systemContent}\n\nUser: ${userContent}`
    }

    const fid = uuid()
    const childId = uuid()
    const ts = Math.floor(Date.now() / 1000)

    // Default to disable thinking mode to avoid automatic reasoning trigger
    // Users can control thinking via:
    // 1. Model name suffix: -thinking (force thinking), -fast (force fast mode)
    // 2. enable_thinking parameter for explicit control
    // 3. If neither is specified, thinking mode is disabled by default (fast mode)
    const shouldEnableThinking = forceThinking !== undefined 
      ? forceThinking 
      : request.enable_thinking === true
    
    const featureConfig: Record<string, any> = {
      thinking_enabled: shouldEnableThinking,
      output_schema: 'phase',
      research_mode: 'normal',
      auto_thinking: shouldEnableThinking,
      thinking_format: 'summary',
      auto_search: false, // Default to disable auto search
      // 以下字段必须显式关闭：开启原生工具会被上游拦截（Tool X does not exists）。
      // AFS 的工具调用走提示词注入 + 本地解析，不需要上游原生 function calling。
      function_calling: false,
      enable_tools: false,
      enable_function_call: false,
      tool_choice: 'none',
      plugins_enabled: false,
      code_interpreter: false,
      image_gen: false,
      image_generation: false,
    }

    if (request.thinking_budget) {
      featureConfig.thinking_budget = request.thinking_budget
    }

    /**
     * 发一轮请求。返回上游原始流式响应（SSE）。
     * 注意：上游会用 200 + JSON 的方式返回业务错误（模型不存在 / 风控 / 登录失效），
     * 这类响应不是 SSE，需要在 chatCompletion 里单独识别。
     */
    const send = async (mid: string) => {
      // Always create a new chat (single-turn mode only)
      const newChatId = await this.createChat(mid, 'OpenAI_API_Chat')
      console.log('[QwenAI] Created new chat:', newChatId)

      const payload = {
        stream: true,
        version: '2.1',
        incremental_output: true,
        chat_id: newChatId,
        chat_mode: 'normal',
        model: mid,
        parent_id: null,
        messages: [
          {
            fid,
            parentId: null,
            childrenIds: [childId],
            role: 'user',
            content: userContent,
            user_action: 'chat',
            files: [],
            timestamp: ts,
            models: [mid],
            chat_type: 't2t',
            feature_config: featureConfig,
            extra: { meta: { subChatType: 't2t' } },
            sub_chat_type: 't2t',
            parent_id: null,
          },
        ],
        timestamp: ts + 1,
      }

      const url = `${QWEN_AI_BASE}/api/v2/chat/completions?chat_id=${newChatId}`

      console.log('[QwenAI] Sending request to /api/v2/chat/completions...')
      console.log('[QwenAI] Request payload:', JSON.stringify({ ...payload, messages: '[omitted]' }))

      const res = await this.axiosInstance.post(url, payload, {
        headers: {
          ...this.getHeaders(newChatId),
          'x-accel-buffering': 'no',
        },
        responseType: 'stream',
        timeout: 120000,
      })

      console.log('[QwenAI] Response status:', res.status)
      console.log('[QwenAI] Response headers:', JSON.stringify(res.headers, null, 2))

      qwenAiDebugDump(
        `meta-${Date.now()}-${mid}.json`,
        JSON.stringify(
          {
            chatId: newChatId,
            status: res.status,
            headers: res.headers,
            model: mid,
            thinking: shouldEnableThinking,
            promptChars: userContent.length,
            ...this.describeCredentials(),
          },
          null,
          2,
        ),
      )

      return { chatId: newChatId, response: res }
    }

    let { chatId, response } = await send(modelId)

    // 探一次响应体：不是 SSE 说明上游给了业务错误，需要判定并（模型不存在时）纠正后重发
    let faultBody = await this.readBodyIfNotSse(response)
    if (faultBody !== null) {
      const fault = classifyUpstreamBody(faultBody)
      console.log('[QwenAI] 上游返回非流式响应，判定为:', fault)
      qwenAiDebugDump(`fault-${Date.now()}-${modelId}.txt`, faultBody)

      if (fault === 'model_not_found') {
        const ids = await this.fetchUpstreamModels()
        const corrected = this.pickClosestModel(modelId, ids)
        console.log('[QwenAI] 模型 ID 纠正:', modelId, '->', corrected)

        if (!corrected || corrected === modelId) {
          throw new Error(
            `Qwen AI 上游不认这个模型 ID（${modelId}）。` +
              `上游当前可用模型: ${ids.slice(0, 20).join(', ') || '(未能获取模型列表)'}。`,
          )
        }

        ;({ chatId, response } = await send(corrected))
        faultBody = await this.readBodyIfNotSse(response)
        if (faultBody !== null) {
          qwenAiDebugDump(`fault-${Date.now()}-${corrected}.txt`, faultBody)
          throw this.buildUpstreamError(faultBody, corrected)
        }
      } else {
        throw this.buildUpstreamError(faultBody, modelId)
      }
    }

    return {
      response,
      chatId,
      parentId: null,
    }
  }

  static isQwenAiProvider(provider: Provider): boolean {
    return provider.id === 'qwen-ai' || provider.apiEndpoint.includes('chat.qwen.ai')
  }
}

export class QwenAiStreamHandler {
  private chatId: string = ''
  private model: string
  private created: number
  private onEnd?: (chatId: string) => void
  private responseId: string = ''
  private content: string = ''
  private toolCallsSent: boolean = false

  constructor(model: string, onEnd?: (chatId: string) => void) {
    this.model = model
    this.created = Math.floor(Date.now() / 1000)
    this.onEnd = onEnd
  }

  setChatId(chatId: string) {
    this.chatId = chatId
  }

  private sendToolCalls(transStream: PassThrough): void {
    if (this.toolCallsSent) return
    
    const toolCalls = parseToolUse(this.content)
    if (toolCalls && toolCalls.length > 0) {
      this.toolCallsSent = true
      
      // Send tool_calls delta
      for (let i = 0; i < toolCalls.length; i++) {
        const tc = toolCalls[i]
        transStream.write(
          `data: ${JSON.stringify({
            id: this.responseId || this.chatId,
            model: this.model,
            object: 'chat.completion.chunk',
            choices: [{
              index: 0,
              delta: {
                tool_calls: [{
                  index: i,
                  id: tc.id,
                  type: 'function',
                  function: {
                    name: tc.function.name,
                    arguments: tc.function.arguments,
                  },
                }],
              },
              finish_reason: null,
            }],
            created: this.created,
          })}\n\n`
        )
      }
      
      // Send finish with tool_calls
      transStream.write(
        `data: ${JSON.stringify({
          id: this.responseId || this.chatId,
          model: this.model,
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          created: this.created,
        })}\n\n`
      )
      transStream.end('data: [DONE]\n\n')
      if (this.onEnd && this.chatId) {
        this.onEnd(this.chatId)
      }
    }
  }

  async handleStream(stream: any): Promise<PassThrough> {
    const transStream = new PassThrough()

    console.log('[QwenAI] Starting stream handler...')

    let reasoningText = ''
    let hasSentReasoning = false
    let summaryText = ''
    let initialChunkSent = false
    let rawAll = ''

    const sendInitialChunk = () => {
      if (!initialChunkSent) {
        const initialChunk = `data: ${JSON.stringify({
          id: '',
          model: this.model,
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }],
          created: this.created,
        })}\n\n`
        transStream.write(initialChunk)
        initialChunkSent = true
        console.log('[QwenAI] Initial chunk written')
      }
    }

    const parser = createParser({
      onEvent: (event: any) => {
        try {
          console.log('[QwenAI] Parsed event:', event.event, 'data:', event.data?.substring(0, 200))
          
          if (event.data === '[DONE]') {
            console.log('[QwenAI] Received [DONE] signal')
            return
          }

          const data = JSON.parse(event.data)
          console.log('[QwenAI] Parsed JSON data keys:', Object.keys(data))

          if (data['response.created']?.response_id) {
            this.responseId = data['response.created'].response_id
            console.log('[QwenAI] Got response_id:', this.responseId)
          }

          if (data.choices && data.choices.length > 0) {
            const choice = data.choices[0]
            const delta = choice.delta || {}
            const phase = delta.phase
            const status = delta.status
            const content = delta.content || ''

            console.log('[QwenAI] Phase:', phase, 'Status:', status, 'Content:', content.substring(0, 50))

            if (phase === 'think') {
              if (status !== 'finished') {
                // Stream thinking content as reasoning_content in real-time
                reasoningText += content
                if (!hasSentReasoning) {
                  transStream.write(
                    `data: ${JSON.stringify({
                      id: this.responseId || this.chatId,
                      model: this.model,
                      object: 'chat.completion.chunk',
                      choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: '' }, finish_reason: null }],
                      created: this.created,
                    })}\n\n`
                  )
                  hasSentReasoning = true
                  console.log('[QwenAI] Sent reasoning role chunk')
                }
                if (content) {
                  transStream.write(
                    `data: ${JSON.stringify({
                      id: this.responseId || this.chatId,
                      model: this.model,
                      object: 'chat.completion.chunk',
                      choices: [{ index: 0, delta: { reasoning_content: content }, finish_reason: null }],
                      created: this.created,
                    })}\n\n`
                  )
                }
              }
              // When status === 'finished', the think phase is done
            } else if (phase === 'thinking_summary') {
              const extra = delta.extra || {}
              console.log('[QwenAI] thinking_summary extra:', JSON.stringify(extra).substring(0, 300))
              if (extra.summary_thought?.content) {
                const newSummary = extra.summary_thought.content.join('\n')
                if (newSummary && newSummary.length > summaryText.length) {
                  // Send only the incremental diff as reasoning_content
                  const diff = newSummary.substring(summaryText.length)
                  if (diff) {
                    if (!hasSentReasoning) {
                      transStream.write(
                        `data: ${JSON.stringify({
                          id: this.responseId || this.chatId,
                          model: this.model,
                          object: 'chat.completion.chunk',
                          choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: '' }, finish_reason: null }],
                          created: this.created,
                        })}\n\n`
                      )
                      hasSentReasoning = true
                    }
                    transStream.write(
                      `data: ${JSON.stringify({
                        id: this.responseId || this.chatId,
                        model: this.model,
                        object: 'chat.completion.chunk',
                        choices: [{ index: 0, delta: { reasoning_content: diff }, finish_reason: null }],
                        created: this.created,
                      })}\n\n`
                    )
                  }
                  summaryText = newSummary
                  console.log('[QwenAI] Updated summaryText, length:', summaryText.length)
                }
              }
            } else if (phase === 'answer') {
              if (!initialChunkSent) {
                sendInitialChunk()
              }
              console.log('[QwenAI] Entering answer branch, content:', content)
              
              // Accumulate content for tool call detection
              this.content += content
              
              if (content) {
                console.log('[QwenAI] Sending content chunk:', content)
                const chunk = {
                  id: this.responseId || this.chatId,
                  model: this.model,
                  object: 'chat.completion.chunk',
                  choices: [{ index: 0, delta: { content }, finish_reason: null }],
                  created: this.created,
                }
                transStream.write(`data: ${JSON.stringify(chunk)}\n\n`)
                console.log('[QwenAI] Content chunk written')
              }
            } else if (phase === null && content) {
              if (!initialChunkSent) {
                sendInitialChunk()
              }
              // Accumulate content for tool call detection
              this.content += content
              
              const chunk = {
                id: this.responseId || this.chatId,
                model: this.model,
                object: 'chat.completion.chunk',
                choices: [{ index: 0, delta: { content }, finish_reason: null }],
                created: this.created,
              }
              transStream.write(`data: ${JSON.stringify(chunk)}\n\n`)
            }

            if (status === 'finished' && (phase === 'answer' || phase === null)) {
              // Check for tool calls before sending stop
              if (hasToolUse(this.content)) {
                console.log('[QwenAI] Found tool_use in stream, sending tool_calls')
                this.sendToolCalls(transStream)
                return
              }
              
              const finishReason = delta.finish_reason || 'stop'
              const finalChunk = {
                id: this.responseId || this.chatId,
                model: this.model,
                object: 'chat.completion.chunk',
                choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
                created: this.created,
              }
              transStream.write(`data: ${JSON.stringify(finalChunk)}\n\n`)
              transStream.end('data: [DONE]\n\n')

              if (this.onEnd && this.chatId) {
                this.onEnd(this.chatId)
              }
            }
          }
        } catch (err) {
          console.error('[QwenAI] Stream parse error:', err)
        }
      },
    })

    stream.on('data', (buffer: Buffer) => {
      const text = buffer.toString()
      rawAll += text
      console.log('[QwenAI] Raw stream data:', text.substring(0, 500))
      parser.feed(text)
    })
    stream.once('error', (err: Error) => {
      console.error('[QwenAI] Stream error:', err)
      transStream.end('data: [DONE]\n\n')
    })
    stream.once('close', () => {
      console.log('[QwenAI] Stream closed')
      // 一个 token 都没产出：把上游原文落盘并回显错误，避免客户端拿到「空回复 + 正常结束」
      if (!this.content && !reasoningText && !summaryText) {
        qwenAiDebugDump(`stream-${Date.now()}-${this.model}.txt`, rawAll)
        try {
          transStream.write(
            `data: ${JSON.stringify({
              error: {
                message:
                  'Qwen AI 上游未返回任何内容（200 空流）。原始响应片段: ' +
                  (rawAll.trim().slice(0, 300) || '(空)'),
                type: 'upstream_empty_response',
                code: 'qwenai_empty_stream',
              },
            })}\n\n`,
          )
        } catch {
          // 客户端可能已断开
        }
      }
      transStream.end('data: [DONE]\n\n')
    })

    return transStream
  }

  async handleNonStream(stream: any): Promise<any> {
    return new Promise((resolve, reject) => {
      const data = {
        id: '',
        model: this.model,
        object: 'chat.completion',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: '', reasoning_content: '' },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        created: this.created,
      }

      let reasoningText = ''
      let summaryText = ''
      let resolved = false
      let rawAll = ''

      const resolveOnce = (value: any) => {
        if (!resolved) {
          resolved = true
          resolve(value)
        }
      }

      const rejectOnce = (reason: any) => {
        if (!resolved) {
          resolved = true
          reject(reason)
        }
      }

      const parser = createParser({
        onEvent: (event: any) => {
          try {
            if (event.data === '[DONE]') return

            const parsed = JSON.parse(event.data)

            if (parsed['response.created']?.response_id) {
              this.responseId = parsed['response.created'].response_id
              data.id = this.responseId
            }

            if (parsed.choices && parsed.choices.length > 0) {
              const delta = parsed.choices[0].delta || {}
              const phase = delta.phase
              const status = delta.status
              const content = delta.content || ''

              if (phase === 'think' && status !== 'finished') {
                reasoningText += content
              } else if (phase === 'thinking_summary') {
                // Handle thinking_summary phase - extract summary content
                const extra = delta.extra || {}
                if (extra.summary_thought?.content) {
                  const newSummary = extra.summary_thought.content.join('\n')
                  if (newSummary && newSummary.length > summaryText.length) {
                    summaryText = newSummary
                  }
                }
              } else if (phase === 'answer') {
                if (content) {
                  data.choices[0].message.content += content
                }
                if (status === 'finished') {
                  // Use reasoningText or summaryText for reasoning_content
                  const finalReasoning = reasoningText || summaryText
                  if (finalReasoning) {
                    data.choices[0].message.reasoning_content = finalReasoning
                  }

                  if (this.onEnd && this.chatId) {
                    this.onEnd(this.chatId)
                  }

                  resolveOnce(data)
                }
              } else if (phase === null && content) {
                data.choices[0].message.content += content
              }
            }
          } catch (err) {
            console.error('[QwenAI] Non-stream parse error:', err)
            rejectOnce(err)
          }
        },
      })

      stream.on('data', (buffer: Buffer) => {
        const text = buffer.toString()
        rawAll += text
        parser.feed(text)
      })
      stream.once('error', (err: Error) => {
        console.error('[QwenAI] Non-stream error:', err)
        rejectOnce(err)
      })
      stream.once('close', () => {
        // Use reasoningText or summaryText for reasoning_content
        const finalReasoning = reasoningText || summaryText
        if (finalReasoning) {
          data.choices[0].message.reasoning_content = finalReasoning
        }
        // 正文和思考都为空 → 显式失败，不要伪装成成功
        if (!data.choices[0].message.content && !finalReasoning) {
          qwenAiDebugDump(`body-${Date.now()}-${this.model}.txt`, rawAll)
          rejectOnce(
            new Error(
              'Qwen AI 上游未返回任何内容（200 空流）。原始响应片段: ' +
                (rawAll.trim().slice(0, 400) || '(空)'),
            ),
          )
          return
        }
        resolveOnce(data)
      })
    })
  }

  getChatId(): string {
    return this.chatId
  }

  getResponseId(): string {
    return this.responseId
  }
}

export const qwenAiAdapter = {
  QwenAiAdapter,
  QwenAiStreamHandler,
}
