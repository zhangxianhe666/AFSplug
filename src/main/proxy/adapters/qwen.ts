/**
 * Qwen Adapter
 * Implements Qwen (Tongyi Qianwen) web API protocol
 * Based on new chat2.qianwen.com API
 */

import axios, { AxiosResponse } from 'axios'
import { existsSync, mkdirSync, writeFileSync } from 'fs'
import { PassThrough } from 'stream'

/**
 * 临时诊断开关：/tmp/qwen-debug.on 存在时，把上游原始响应落到 /tmp/qwen-debug/。
 * 用于定位「上游 200 但解析不到内容」时上游到底回了什么。诊断完可整体移除。
 */
function qwenDebugDump(name: string, data: string | Buffer): void {
  if (!existsSync('/tmp/qwen-debug.on')) return
  try {
    mkdirSync('/tmp/qwen-debug', { recursive: true })
    writeFileSync(`/tmp/qwen-debug/${name}`, data)
  } catch {
    // 诊断代码不得影响主流程
  }
}

/**
 * 判断一段上游响应是不是「风控拦截体」。
 *
 * 正常对话是 SSE（以 event:/data: 开头），风控是裸 JSON（以 { 开头）。
 * 加上前缀判断，避免模型正常回答里恰好提到 x5sec 造成误判。
 */
function looksLikeRiskControlBody(raw: string): boolean {
  const head = raw.trimStart()
  if (!head.startsWith('{')) return false
  return (
    head.includes('FAIL_SYS_USER_VALIDATE') ||
    head.includes('RGV587_ERROR') ||
    head.includes('_____tmd_____') ||
    head.includes('"ret":')
  )
}

/**
 * 风控冷却表：账号标识 -> 解封时间戳。
 *
 * 被 x5sec/RGV587 拦下后，上游要等 15~16 秒才回 punish，且接下来几分钟仍会继续拦。
 * 记下来后这段时间直接快速失败，避免调用方每次都挂 16 秒。
 */
const riskCooldownUntil = new Map<string, number>()
/**
 * 冷却时长。
 *
 * 实测 punish 是概率性的：新 cookie 下大约 1/3~1/5 的请求被抽中，成功后又能连续用。
 * 所以不能一被拦就锁 5 分钟，取 2 分钟——足够让上游的判罚窗口过去，又不至于误伤。
 */
const RISK_COOLDOWN_MS = 2 * 60 * 1000

function accountKey(account?: Account, ticket?: string): string | undefined {
  return account?.id || (ticket ? ticket.slice(-16) : undefined)
}

function markRiskCooldown(key?: string): void {
  if (!key) return
  riskCooldownUntil.set(key, Date.now() + RISK_COOLDOWN_MS)
}

/** 请求成功即解冻：说明惩罚窗口已过，别让一次偶发拦截拖住后续请求。 */
function clearRiskCooldown(key?: string): void {
  if (!key) return
  riskCooldownUntil.delete(key)
}

function riskCooldownError(key?: string): string | null {
  if (!key) return null
  const until = riskCooldownUntil.get(key) ?? 0
  if (until <= Date.now()) return null
  const secs = Math.ceil((until - Date.now()) / 1000)
  return (
    `Qwen 账号仍在风控冷却中（剩余约 ${secs}s）：刚被上游 x5sec 拦截（RGV587「被挤爆啦」）。` +
    '请先在浏览器打开 www.qianwen.com 确认能正常对话，必要时完成滑块验证后重新复制整条 Cookie。'
  )
}

/**
 * 判断一次响应是不是「风控拦截」。
 *
 * 正常对话响应一定是 SSE（event-stream）；punish 是 application/json，
 * 并且带 `bxpunish: 1` 响应头。两者在拿到响应头时即可判断，不必等正文。
 */
function isPunishResponse(response: AxiosResponse): boolean {
  const headers: Record<string, unknown> = (response.headers as any) || {}
  if (String(headers['bxpunish'] ?? '') === '1') return true
  const contentType = String(headers['content-type'] ?? '')
  return contentType.includes('application/json') && !contentType.includes('event-stream')
}

/** 读完（最多 8KB）并释放响应流，用来丢弃 punish 的小 JSON 正文。 */
function drainResponseStream(stream: any): Promise<string> {
  return new Promise((resolve) => {
    let acc = ''
    let done = false
    const finish = () => {
      if (done) return
      done = true
      resolve(acc)
    }
    try {
      stream.on('data', (chunk: Buffer) => {
        if (acc.length >= 8192) return
        acc += chunk.toString()
      })
      stream.once('end', finish)
      stream.once('close', finish)
      stream.once('error', finish)
      setTimeout(() => {
        try {
          stream.destroy?.()
        } catch {
          // 已关闭则忽略
        }
        finish()
      }, 3000)
    } catch {
      finish()
    }
  })
}

/**
 * 识别阿里系风控响应。
 *
 * 上游受限时不会回 4xx，而是 200 + 下面这类 body（甚至带 gzip/zstd 压缩）：
 *   {"ret":["FAIL_SYS_USER_VALIDATE","RGV587_ERROR::SM::哎哟喂,被挤爆啦,请稍后重试"],
 *    "data":{"url":".../_____tmd_____/punish?x5secdata=...&action=captcha"}}
 * 或者老的 {"status":1,"code":"EX015","msg":"签名错误"}。
 * 这些都必须翻成人能看懂的失败原因，否则只会表现为「模型不说话」。
 */
function describeUpstreamBlock(raw: string, status?: number): string | null {
  if (!raw) return null
  const has = (...keys: string[]) => keys.some((k) => raw.includes(k))

  if (has('FAIL_SYS_USER_VALIDATE', 'RGV587_ERROR', 'x5sec', '_____tmd_____', 'punish?')) {
    return (
      `Qwen 触发阿里风控（x5sec 滑块/限流验证，HTTP ${status ?? '?'}）。` +
      '该 ticket 已被接口侧识别为异常流量（常见于并发过高或短时间内重复请求）。\n' +
      '处理方式：1) 浏览器打开 www.qianwen.com 正常对话一次，若弹出滑块请完成验证；' +
      '2) 从 DevTools 复制整条 Cookie（需包含 tongyi_sso_ticket 与 x5sec）粘贴到账号的「完整 Cookie」栏；' +
      '3) 降低该账号并发后再试。'
    )
  }
  if (has('EX015', '签名错误')) {
    return `Qwen 上游鉴权失败（EX015 签名错误，HTTP ${status ?? '?'}）。凭证不完整或已失效，请重新登录并复制整条 Cookie。`
  }
  if (has('"status":1', '"status": 1') && has('msg')) {
    return `Qwen 上游返回业务错误（HTTP ${status ?? '?'}）：${raw.slice(0, 300)}`
  }
  return null
}
import { createGunzip, createInflate, createBrotliDecompress } from 'zlib'
import * as ZstdCodec from 'zstd-codec'
import { createParser } from 'eventsource-parser'
import { Account, Provider } from '../../store/types'
import { hasToolUse, parseToolUse, ToolCall } from '../promptToolUse'
import { toolsToSystemPrompt, TOOL_WRAP_HINT, hasToolPromptInjected, shouldInjectToolPrompt } from '../utils/tools'
import { parseToolCallsFromText } from '../utils/toolParser'
import { createBaseChunk } from '../utils/streamToolHandler'
import { getProviderToolProfile } from '../toolCalling/providerProfiles'
import { ToolStreamParser } from '../toolCalling/ToolStreamParser'
import type { ToolCallingPlan } from '../toolCalling/types'

/**
 * Check if content contains tool calls (both bracket and XML formats)
 */
function hasToolCalls(content: string): boolean {
  return content.includes('[function_calls]') || hasToolUse(content)
}

const QWEN_API_BASE = 'https://chat2.qianwen.com'
const QWEN_CHAT2_API_BASE = 'https://chat2-api.qianwen.com'
const QWEN_CHAT_SIDE_API_BASE = 'https://chat-side.qianwen.com'

const MODEL_MAP: Record<string, string> = {
  'Qwen3.6': 'Qwen',
  'Qwen3.7-Max': 'Qwen3.7-Max',
  'Qwen3.5-Flash': 'Qwen3.5-Flash',
  'Qwen3-Max': 'Qwen3-Max',
  'Qwen3-Max-Thinking-Preview': 'Qwen3-Max-Thinking-Preview',
  'Qwen3-Coder': 'Qwen3-Coder',
}

const DEFAULT_HEADERS = {
  Accept: 'application/json, text/event-stream, text/plain, */*',
  'Accept-Language': 'zh-CN,zh;q=0.9',
  'Cache-Control': 'no-cache',
  Origin: 'https://www.qianwen.com',
  Pragma: 'no-cache',
  'Sec-Ch-Ua': '"Chromium";v="145", "Not(A:Brand";v="24", "Google Chrome";v="145"',
  'Sec-Ch-Ua-Mobile': '?0',
  'Sec-Ch-Ua-Platform': '"macOS"',
  'Sec-Fetch-Dest': 'empty',
  'Sec-Fetch-Mode': 'cors',
  'Sec-Fetch-Site': 'same-site',
  Referer: 'https://www.qianwen.com/',
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36',
}

interface QwenMessage {
  role: 'user' | 'assistant' | 'system' | 'tool'
  content: string | any[]
  tool_call_id?: string
  tool_calls?: any[]
}

interface ChatCompletionRequest {
  model: string
  messages: QwenMessage[]
  tools?: any[]
  stream?: boolean
  temperature?: number
  web_search?: boolean
  reasoning_effort?: 'low' | 'medium' | 'high'
  enableThinking?: boolean
  enableWebSearch?: boolean
}

interface QwenSessionListPage {
  sessionIds: string[]
  hasMore: boolean
  nextCursor: string
}

function uuid(separator: boolean = true): string {
  const id = 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0
    const v = c === 'x' ? r : (r & 0x3) | 0x8
    return v.toString(16)
  })
  return separator ? id : id.replace(/-/g, '')
}

function generateNonce(): string {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789'
  let result = ''
  for (let i = 0; i < 12; i++) {
    result += chars.charAt(Math.floor(Math.random() * chars.length))
  }
  return result
}

function extractTextContent(content: string | any[]): string {
  if (typeof content === 'string') {
    return content
  }
  if (Array.isArray(content)) {
    return content
      .filter((item) => item.type === 'text')
      .map((item) => item.text || '')
      .join('\n')
  }
  return ''
}

export class QwenAdapter {
  private provider: Provider
  private account: Account
  private axiosInstance = axios.create({
    timeout: 120000,
    maxBodyLength: Infinity,
    maxContentLength: Infinity,
  })

  constructor(provider: Provider, account: Account) {
    this.provider = provider
    this.account = account
  }

  private getTicket(): string {
    const credentials = this.account.credentials
    return credentials.ticket || credentials.tongyi_sso_ticket || ''
  }

  private mapModel(model: string): string {
    if (MODEL_MAP[model]) {
      return MODEL_MAP[model]
    }
    return model
  }

  /**
   * 组装 Cookie 头。
   *
   * 优先使用账号里的「完整 Cookie」：只带 tongyi_sso_ticket 时，阿里侧很容易把请求判成
   * 异常流量，返回 200 + FAIL_SYS_USER_VALIDATE（x5sec 滑块），表现为「模型不说话」。
   * 完整 Cookie 里带有 x5sec / baxia 等风控凭证，能显著降低触发概率。
   */
  private getCookieHeader(): string {
    const credentials = this.account.credentials || {}
    const full = String(credentials.cookie || credentials.cookieHeader || '').trim()
    const ticket = this.getTicket().trim()
    if (!full) return `tongyi_sso_ticket=${ticket}`
    const normalized = full
      .replace(/^\s*cookie\s*:\s*/i, '')
      .replace(/[\r\n]+/g, '; ')
      .replace(/;\s*;/g, ';')
      .trim()
    if (normalized.includes('tongyi_sso_ticket=') || !ticket) return normalized
    return `tongyi_sso_ticket=${ticket}; ${normalized}`
  }

  private getApiHeaders(_ticket?: string): Record<string, string> {
    return {
      Cookie: this.getCookieHeader(),
      ...DEFAULT_HEADERS,
      'Content-Type': 'application/json',
      'X-Platform': 'pc_tongyi',
      'X-DeviceId': '5b68c267-cd8e-fd0e-148a-18345bc9a104',
    }
  }

  private getApiParams(extra: Record<string, string | number> = {}): Record<string, string | number> {
    return {
      biz_id: 'ai_qwen',
      chat_client: 'h5',
      device: 'pc',
      fr: 'pc',
      pr: 'qwen',
      ut: '5b68c267-cd8e-fd0e-148a-18345bc9a104',
      la: 'zh_CN',
      tz: 'Asia/Shanghai',
      wv: '1',
      ve: '1',
      ...extra,
    }
  }

  private extractSessionIds(data: any): string[] {
    const candidateLists = [
      data?.data?.list,
      data?.data?.sessions,
      data?.data?.sessionList,
      data?.data?.records,
      data?.data?.items,
      data?.data?.dataList,
      data?.data?.result?.list,
      data?.data?.result?.records,
      data?.data?.pageData?.list,
      data?.data?.pageData?.records,
      data?.list,
      data?.sessions,
    ].filter(Array.isArray)

    const sessionIds = candidateLists.flatMap((items: any[]) => (
      items
        .map((item: any) => item?.session_id || item?.sessionId || item?.session?.id || item?.id)
        .filter((sessionId: any): sessionId is string => typeof sessionId === 'string' && sessionId.length > 0)
    ))

    return [...new Set(sessionIds)]
  }

  private async listSessions(pageNum: number, cursor?: string): Promise<QwenSessionListPage> {
    const ticket = this.getTicket()
    if (!ticket) {
      throw new Error('Qwen ticket not configured, please add ticket in account settings')
    }

    const response = await axios.post(
      `${QWEN_CHAT2_API_BASE}/api/v2/session/page/list`,
      {
        pageSize: 100,
        pageNum,
        ...(cursor ? { cursor } : {}),
      },
      {
        headers: this.getApiHeaders(ticket),
        params: this.getApiParams(),
        timeout: 15000,
        validateStatus: () => true,
      }
    )

    if (response.status !== 200 || response.data?.success === false) {
      throw new Error(`Qwen session list failed: HTTP ${response.status}`)
    }

    const data = response.data?.data || {}
    const nextCursor = data.nextCursor || data.next_cursor || data.cursor || ''

    return {
      sessionIds: this.extractSessionIds(response.data),
      hasMore: Boolean(data.hasMore ?? data.has_more ?? data.page?.hasMore ?? data.result?.hasMore),
      nextCursor: typeof nextCursor === 'string' ? nextCursor : '',
    }
  }

  private async deleteRelatedFileRecords(sessionIds: string[]): Promise<boolean> {
    const ticket = this.getTicket()
    if (!ticket || sessionIds.length === 0) {
      return true
    }

    const timestamp = Date.now()
    const response = await axios.post(
      `${QWEN_CHAT_SIDE_API_BASE}/api/v2/file/record/delete`,
      { sessionIds },
      {
        headers: this.getApiHeaders(ticket),
        params: this.getApiParams({
          nonce: generateNonce(),
          timestamp,
        }),
        timeout: 15000,
        validateStatus: () => true,
      }
    )

    if (response.status !== 200 || response.data?.success === false) {
      console.warn('[Qwen] Failed to delete related file records:', response.status, response.data)
      return false
    }

    return true
  }

  private async deleteSessions(sessionIds: string[]): Promise<boolean> {
    const ticket = this.getTicket()
    if (!ticket || sessionIds.length === 0) {
      return sessionIds.length === 0
    }

    const response = await axios.post(
      `${QWEN_CHAT2_API_BASE}/api/v1/session/delete/batch`,
      { session_ids: sessionIds },
      {
        headers: this.getApiHeaders(ticket),
        params: this.getApiParams(),
        timeout: 15000,
        validateStatus: () => true,
      }
    )

    if (response.status !== 200) {
      console.warn(`[Qwen] Failed to delete sessions: status ${response.status}`)
      return false
    }

    const { success, code, msg } = response.data || {}
    if (success === false || (typeof code === 'number' && code !== 0)) {
      console.warn(`[Qwen] Failed to delete sessions: ${msg || 'Unknown error'}`)
      return false
    }

    const fileRecordSuccess = await this.deleteRelatedFileRecords(sessionIds)
    if (!fileRecordSuccess) {
      console.warn('[Qwen] Sessions deleted but related file record cleanup failed')
    }

    return true
  }

  async chatCompletion(request: ChatCompletionRequest): Promise<{
    response: AxiosResponse
    sessionId: string
    reqId: string
  }> {
    const ticket = this.getTicket()
    if (!ticket) {
      throw new Error('Qwen ticket not configured, please add ticket in account settings')
    }

    // 冷却期内直接快速失败：上游 punish 会拖 16 秒，没必要让调用方干等。
    const cooling = riskCooldownError(accountKey(this.account, ticket))
    if (cooling) throw new Error(cooling)

    let actualModel = this.mapModel(request.model)
    
    // Determine if thinking and web search should be enabled
    // Priority: explicit parameters > model name detection
    // Use originalModel for feature detection (preserves user's intent before mapping)
    const modelForDetection = request.originalModel || request.model
    const modelLower = modelForDetection.toLowerCase()
    
    let enableThinking = request.enableThinking ?? false
    let enableWebSearch = request.enableWebSearch ?? false
    
    // Auto-enable based on model name (if not explicitly set)
    if (!enableThinking && (modelLower.includes('think') || modelLower.includes('r1'))) {
      enableThinking = true
      console.log('[Qwen] Thinking mode enabled (from model name)')
    }
    if (!enableWebSearch && modelLower.includes('search')) {
      enableWebSearch = true
      console.log('[Qwen] Web search enabled (from model name)')
    }

    // Map thinking mode to model
    if (enableThinking) {
      // Use thinking model if available
      if (actualModel === 'Qwen3-Max') {
        actualModel = 'Qwen3-Max-Thinking-Preview'
        console.log('[Qwen] Using thinking model:', actualModel)
      }
    }
    
    console.log('[Qwen] Using model:', actualModel)

    const toolProfile = getProviderToolProfile('qwen')

    // Build prompt content from conversation messages
    let systemPrompt = ''
    const conversationParts: string[] = []
    
    for (const msg of request.messages) {
      if (msg.role === 'system') {
        systemPrompt = extractTextContent(msg.content)
      } else if (msg.role === 'user') {
        conversationParts.push(extractTextContent(msg.content))
      } else if (msg.role === 'assistant' && msg.tool_calls && msg.tool_calls.length > 0) {
        conversationParts.push(toolProfile.formatAssistantToolCalls(msg.tool_calls.map(tc => ({
          id: tc.id,
          name: tc.function.name,
          arguments: tc.function.arguments,
        }))))
      } else if (msg.role === 'assistant') {
        conversationParts.push(`Assistant: ${extractTextContent(msg.content)}`)
      } else if (msg.role === 'tool' && msg.tool_call_id) {
        conversationParts.push(toolProfile.formatToolResult({
          toolCallId: msg.tool_call_id,
          content: extractTextContent(msg.content),
        }))
      }
    }

    let userContent = conversationParts.join('\n\n')

    // Inject tools prompt if tools are provided and not already injected by client
    if (request.tools && request.tools.length > 0 && !hasToolPromptInjected(request.messages)) {
      const toolsPrompt = toolsToSystemPrompt(request.tools)
      systemPrompt = systemPrompt 
        ? systemPrompt + '\n\n' + toolsPrompt 
        : toolsPrompt
      // Add tool wrap hint to user content
      userContent = userContent + TOOL_WRAP_HINT
    }

    // If system prompt exists, prepend it to user content
    const finalContent = systemPrompt 
      ? `${systemPrompt}\n\nUser: ${userContent}`
      : userContent

    /**
     * 每次尝试都换一套 req_id / session_id / nonce / timestamp。
     * 复用同一组标识重发，在上游看来更像重放，更容易再次被拦。
     */
    const buildAttempt = () => {
      const reqId = uuid(false)
      const sessionId = uuid(false)
      const timestamp = Date.now()
      const nonce = generateNonce()

      const requestBody = {
        deep_search: (enableWebSearch || enableThinking) ? '1' : '0',
        req_id: reqId,
        model: actualModel,
        scene: 'chat',
        session_id: sessionId,
        sub_scene: 'chat',
        temporary: false,
        messages: [
          {
            content: finalContent,
            mime_type: 'text/plain',
            meta_data: {
              ori_query: finalContent
            }
          }
        ],
        from: 'default',
        parent_req_id: '0',
        enable_search: enableWebSearch,
        biz_data: '{"entryPoint":"tongyigw"}',
        scene_param: 'first_turn',
        chat_client: 'h5',
        client_tm: timestamp.toString(),
        protocol_version: 'v2',
        biz_id: 'ai_qwen'
      }

      const queryString =
        `biz_id=ai_qwen&chat_client=h5&device=pc&fr=pc&pr=qwen` +
        `&ut=${uuid(false)}&nonce=${nonce}&timestamp=${timestamp}`

      return {
        reqId,
        sessionId,
        requestBody,
        url: `${QWEN_API_BASE}/api/v2/chat?${queryString}`,
      }
    }

    /**
     * 风控（x5sec / RGV587）是**概率抽样**：同一条问题换个 req_id 重发，多半就能过。
     * 所以在「响应头到手」这一层重试——punish 是 application/json + bxpunish:1，
     * 几百毫秒就回来，比让调用方重试更划算，也不会把整轮对话判死。
     */
    const MAX_ATTEMPTS = 3
    let lastBlocked = ''

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const { reqId, sessionId, requestBody, url } = buildAttempt()

      if (attempt > 1) {
        const backoff = 400 + Math.floor(Math.random() * 600)
        await new Promise((resolve) => setTimeout(resolve, backoff))
      }

      console.log(`[Qwen] Sending request to /api/v2/chat (attempt ${attempt}/${MAX_ATTEMPTS})...`)

      const response = await this.axiosInstance.post(url, requestBody, {
        headers: {
          ...DEFAULT_HEADERS,
          'Content-Type': 'application/json',
          Cookie: this.getCookieHeader(),
        },
        responseType: 'stream',
        timeout: 120000,
        decompress: false,
      })

      console.log('[Qwen] Response status:', response.status)

      if (!isPunishResponse(response)) {
        qwenDebugDump(
          `meta-${reqId}.json`,
          JSON.stringify(
            {
              status: response.status,
              headers: response.headers,
              actualModel,
              contentChars: finalContent.length,
              hasTools: !!request.tools?.length,
              stream: request.stream,
            },
            null,
            2,
          ),
        )
        return { response, sessionId, reqId }
      }

      // 把这一小段 punish JSON 读完，连接才能被复用
      const bodyText = await drainResponseStream(response.data)
      lastBlocked =
        describeUpstreamBlock(bodyText, response.status) ||
        `Qwen 上游返回异常响应（HTTP ${response.status}）：${bodyText.slice(0, 200)}`
      qwenDebugDump(`punish-${Date.now()}-${actualModel}.txt`, bodyText)
      console.warn(`[Qwen] 第 ${attempt} 次尝试被风控拦截，换 req_id 重试`)
    }

    markRiskCooldown(accountKey(this.account, ticket))
    throw new Error(
      `${lastBlocked || 'Qwen 上游无响应'}\n（已自动换 req_id 重试 ${MAX_ATTEMPTS} 次仍被拦截，账号冷却 2 分钟）`,
    )
  }

  async deleteSession(sessionId: string): Promise<boolean> {
    try {
      if (!sessionId) {
        return false
      }

      const success = await this.deleteSessions([sessionId])
      if (success) {
        console.log('[Qwen] Session deleted successfully:', sessionId)
      }
      return success
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error'
      console.warn('[Qwen] Failed to delete session:', errorMessage)
      return false
    }
  }

  async deleteAllChats(): Promise<boolean> {
    try {
      let allSessionIds: string[] = []
      let nextCursor = ''

      for (let pageNum = 1; pageNum <= 100; pageNum++) {
        const result = await this.listSessions(pageNum, nextCursor || undefined)
        allSessionIds = [...allSessionIds, ...result.sessionIds]

        if (!result.hasMore || result.sessionIds.length === 0) {
          break
        }

        nextCursor = result.nextCursor
      }

      allSessionIds = [...new Set(allSessionIds)]

      if (allSessionIds.length === 0) {
        console.log('[Qwen] No sessions to delete')
        return true
      }

      console.log('[Qwen] Found', allSessionIds.length, 'sessions to delete')

      for (let i = 0; i < allSessionIds.length; i += 100) {
        const batch = allSessionIds.slice(i, i + 100)
        const success = await this.deleteSessions(batch)
        if (!success) {
          return false
        }
      }

      console.log('[Qwen] All sessions deleted successfully')
      return true
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error'
      console.warn('[Qwen] Failed to delete all sessions:', errorMessage)
      return false
    }
  }

  static isQwenProvider(provider: Provider): boolean {
    return provider.id === 'qwen' || provider.apiEndpoint.includes('qianwen.com') || provider.apiEndpoint.includes('aliyun.com')
  }
}

export class QwenStreamHandler {
  private sessionId: string = ''
  private model: string
  private created: number
  private onEnd?: (sessionId: string) => void
  private content: string = ''
  private responseId: string = ''
  private stopSent: boolean = false
  private toolCallsSent: boolean = false
  private hasError: boolean = false
  private toolStreamParser?: ToolStreamParser
  private toolCallingPlan?: ToolCallingPlan
  private sentRole: boolean = false
  private thinkingContent: string = ''
  private sentThinkingRole: boolean = false
  /** 所属账号 id：用于风控冷却表，和 QwenAdapter 共享同一份冷却状态 */
  private accountId?: string

  constructor(
    model: string,
    onEnd?: (sessionId: string) => void,
    toolCallingPlan?: ToolCallingPlan,
    accountId?: string,
  ) {
    this.model = model
    this.accountId = accountId
    this.created = Math.floor(Date.now() / 1000)
    this.onEnd = onEnd
    this.toolCallingPlan = toolCallingPlan
    this.toolStreamParser = toolCallingPlan?.shouldParseResponse ? new ToolStreamParser(toolCallingPlan) : undefined
  }

  hasSessionError(): boolean {
    return this.hasError
  }

  private sendToolCalls(transStream: PassThrough): void {
    if (this.toolCallsSent) return
    
    // Use the new parser that supports both bracket and XML formats
    const { toolCalls } = parseToolCallsFromText(this.content, 'default')
    
    if (toolCalls && toolCalls.length > 0) {
      this.toolCallsSent = true
      
      // Send tool_calls delta
      for (let i = 0; i < toolCalls.length; i++) {
        const tc = toolCalls[i]
        transStream.write(
          `data: ${JSON.stringify({
            id: this.responseId || this.sessionId,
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
          id: this.responseId || this.sessionId,
          model: this.model,
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          created: this.created,
        })}\n\n`
      )
      transStream.end('data: [DONE]\n\n')
      this.onEnd?.(this.sessionId)
    }
  }

  handleStream(stream: any, response?: AxiosResponse): PassThrough {
    const transStream = new PassThrough()

    console.log('[Qwen] Starting stream handler...')
    
    const contentEncoding = response?.headers?.['content-encoding']
    console.log('[Qwen] Content-Encoding:', contentEncoding)

    let buffer = ''
    let rawStreamAll = ''
    let streamEnded = false

    const hasEmittedAnything = () =>
      this.sentRole || this.sentThinkingRole || !!this.toolStreamParser?.hasEmittedToolCall()

    /** 结尾前把工具解析器里憋着的剩余文本放出来（否则文本被吞、客户端只收到 [DONE]）。 */
    const flushPendingToolBuffer = () => {
      const pending =
        this.toolStreamParser?.flush(createBaseChunk(this.responseId || this.sessionId, this.model, this.created)) ?? []
      for (const outChunk of pending) {
        transStream.write(`data: ${JSON.stringify(outChunk)}\n\n`)
      }
      return pending.length
    }

    const safeEnd = (data?: string) => {
      if (streamEnded) return
      streamEnded = true
      // 一个 content 都没产出：先把缓冲冲出来，仍然为空才显式回 error 帧。
      // 否则客户端只看到「空回复 + 正常结束」，会当成模型沉默而无限等待/重试。
      if (hasEmittedAnything()) clearRiskCooldown(this.accountId)
      if (!hasEmittedAnything()) flushPendingToolBuffer()
      if (!hasEmittedAnything()) {
        const blocked = describeUpstreamBlock(rawStreamAll, response?.status)
        if (blocked) markRiskCooldown(this.accountId)
        try {
          transStream.write(
            `data: ${JSON.stringify({
              error: {
                message:
                  blocked ||
                  'Qwen 上游未返回任何内容（HTTP 200 空流）。常见原因：该 ticket 在接口侧被风控/额度降级，或上游协议已变更。',
                type: blocked ? 'upstream_risk_control' : 'upstream_empty_response',
                code: blocked ? 'qwen_risk_control' : 'qwen_empty_stream',
              },
            })}\n\n`,
          )
        } catch {
          // 客户端可能已断开，忽略
        }
      }
      if (data) {
        transStream.end(data)
      } else {
        transStream.end()
      }
    }

    const processBuffer = () => {
      while (true) {
        const doubleNewlineIndex = buffer.indexOf('\n\n')
        if (doubleNewlineIndex === -1) break

        const eventBlock = buffer.substring(0, doubleNewlineIndex)
        buffer = buffer.substring(doubleNewlineIndex + 2)

        const lines = eventBlock.split('\n')
        let eventType = 'message'
        let eventData = ''

        for (const line of lines) {
          if (line.startsWith('event:')) {
            eventType = line.substring(6).trim()
          } else if (line.startsWith('data:')) {
            eventData = line.substring(5)
          }
        }

        if (eventData && eventData !== '[DONE]') {
          try {
            const result = JSON.parse(eventData)
            console.log('[Qwen] Parsed event:', eventType, 'data keys:', Object.keys(result))
            if (result.data?.messages) {
              console.log('[Qwen] Messages count:', result.data.messages.length)
              for (const msg of result.data.messages) {
                console.log('[Qwen] Message:', msg.mime_type, 'status:', msg.status, 'content length:', msg.content?.length || 0)
              }
            }

            if (result.communication) {
              if (!this.sessionId && result.communication.sessionid) {
                this.sessionId = result.communication.sessionid
              }
              if (!this.responseId && result.communication.reqid) {
                this.responseId = result.communication.reqid
              }
            }

            if (result.data?.messages) {
              // First pass: collect thinking content and answer content
              // Strategy: only use deep_think type to avoid duplicate content from multimodal_chat_think
              let eventThinkingContent = ''
              let eventThinkingType = ''
              const eventMessages: Array<{ msg: any, hasMultiLoad: boolean }> = []

              for (const msg of result.data.messages) {
                console.log('[Qwen] Message detail:', JSON.stringify(msg).substring(0, 500))

                // Collect thinking content from meta_data.multi_load
                const metaData = msg.meta_data || {}
                const multiLoad = metaData.multi_load || []
                let msgHasMultiLoad = false
                for (const load of multiLoad) {
                  if (load.type === 'deep_think' && load.content) {
                    // Only use deep_think type for thinking content
                    // multimodal_chat_think may contain slightly different content causing duplicates
                    const newThinkingContent = load.content.think_content || load.content.content || ''
                    if (newThinkingContent.length > eventThinkingContent.length) {
                      eventThinkingContent = newThinkingContent
                      eventThinkingType = load.type
                    }
                    msgHasMultiLoad = true
                  } else if (load.type === 'multimodal_chat_think') {
                    // Only fall back to multimodal_chat_think if no deep_think exists in this event
                    if (!msgHasMultiLoad && load.content) {
                      const newThinkingContent = load.content.think_content || load.content.content || ''
                      if (newThinkingContent.length > eventThinkingContent.length) {
                        eventThinkingContent = newThinkingContent
                        eventThinkingType = load.type
                      }
                      msgHasMultiLoad = true
                    }
                  }
                }
                eventMessages.push({ msg, hasMultiLoad: msgHasMultiLoad })
              }

              // Process thinking content (once per event, only before answer phase starts)
              // Once answer content has been sent (sentRole), stop emitting reasoning_content
              if (!this.sentRole && eventThinkingContent.length > this.thinkingContent.length) {
                const chunk = eventThinkingContent.substring(this.thinkingContent.length)
                this.thinkingContent = eventThinkingContent
                console.log('[Qwen] Thinking chunk, length:', chunk.length, 'content:', chunk.substring(0, 50), 'type:', eventThinkingType, 'prev:', this.thinkingContent.length - chunk.length, '->', this.thinkingContent.length)

                if (chunk.trim()) {
                  // Send reasoning_content delta
                  if (!this.sentThinkingRole) {
                    transStream.write(`data: ${JSON.stringify({
                      id: this.responseId || this.sessionId,
                      model: this.model,
                      object: 'chat.completion.chunk',
                      choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }],
                      created: this.created,
                    })}\n\n`)
                    this.sentThinkingRole = true
                  }

                  transStream.write(`data: ${JSON.stringify({
                    id: this.responseId || this.sessionId,
                    model: this.model,
                    object: 'chat.completion.chunk',
                    choices: [{ index: 0, delta: { reasoning_content: chunk }, finish_reason: null }],
                    created: this.created,
                  })}\n\n`)
                }
              }

              // Second pass: process answer content and completion status
              for (const { msg } of eventMessages) {
                
                // Filter out [(deep_think)] and [(multimodal_chat_think_*)] markers from content
                if ((msg.mime_type === 'text/plain' || msg.mime_type === 'multi_load/iframe') && msg.content) {
                  // Skip content that is just the deep_think marker
                  let newContent = msg.content
                  if (newContent === '[(deep_think)]' || newContent.trim() === '[(deep_think)]') {
                    console.log('[Qwen] Skipping deep_think marker')
                    continue
                  }
                  // Remove any deep_think and multimodal_chat_think markers from content
                  newContent = newContent.replace(/\[\(deep_think\)\]/g, '')
                  newContent = newContent.replace(/\[\(multimodal_chat_think_\d+\)\]/g, '')
                  
                  if (!newContent.trim()) {
                    console.log('[Qwen] Skipping empty content after filtering')
                    continue
                  }
                  
                  console.log('[Qwen] newContent.length:', newContent.length, 'this.content.length:', this.content.length)
                  if (newContent.length > this.content.length) {
                    const chunk = newContent.substring(this.content.length)
                    this.content = newContent
                    console.log('[Qwen] Writing chunk, length:', chunk.length)

                    // Process tool call interception
                    const baseChunk = createBaseChunk(this.responseId || this.sessionId, this.model, this.created)
                    const outputChunks = this.toolStreamParser?.push(chunk, baseChunk, !this.sentRole) ?? [{
                      ...baseChunk,
                      choices: [{ index: 0, delta: { ...(!this.sentRole ? { role: 'assistant' } : {}), content: chunk }, finish_reason: null }],
                    }]

                    for (const outChunk of outputChunks) {
                      transStream.write(`data: ${JSON.stringify(outChunk)}\n\n`)
                    }

                    if (outputChunks.length > 0) this.sentRole = true
                    console.log('[Qwen] Chunk written to stream')
                  } else {
                    console.log('[Qwen] Skipping - no new content')
                  }
                }

                if (msg.status === 'complete' || msg.status === 'finished') {
                  // 只有当 multi_load/iframe 消息完成时才发送 stop
                  if (msg.mime_type === 'multi_load/iframe' && !this.stopSent) {
                    this.stopSent = true
                    console.log('[Qwen] Sending stop for multi_load/iframe, content so far:', this.content.length)
                    
                    // Flush any remaining tool calls
                    const baseChunk = createBaseChunk(this.responseId || this.sessionId, this.model, this.created)
                    const flushChunks = this.toolStreamParser?.flush(baseChunk) ?? []
                    
                    for (const outChunk of flushChunks) {
                      transStream.write(`data: ${JSON.stringify(outChunk)}\n\n`)
                    }
                    
                    // Check if we emitted tool calls
                    const finishReason = this.toolStreamParser?.hasEmittedToolCall() ? 'tool_calls' : 'stop'
                    
                    transStream.write(
                      `data: ${JSON.stringify({
                        id: this.responseId || this.sessionId,
                        model: this.model,
                        object: 'chat.completion.chunk',
                        choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
                        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
                        created: this.created,
                      })}\n\n`
                    )
                    safeEnd('data: [DONE]\n\n')
                    this.onEnd?.(this.sessionId)
                  }
                }
              }
            }

            if (result.error_code && result.error_code !== 0) {
              console.error('[Qwen] API error:', result.error_code, result.error_msg)
              this.hasError = true
              transStream.write(
                `data: ${JSON.stringify({
                  id: this.responseId || this.sessionId,
                  model: this.model,
                  object: 'chat.completion.chunk',
                  choices: [{ index: 0, delta: { content: `\n[Error: ${result.error_msg || result.error_code}]` }, finish_reason: 'stop' }],
                  created: this.created,
                })}\n\n`
              )
              safeEnd('data: [DONE]\n\n')
            }
          } catch (err) {
            console.error('[Qwen] Parse error:', err, 'Data:', eventData.substring(0, 200))
          }
        }

        if (eventType === 'complete') {
          console.log('[Qwen] Received complete event')
          if (!streamEnded && !this.stopSent) {
            this.stopSent = true
            
            // Flush any remaining tool calls
            const baseChunk = createBaseChunk(this.responseId || this.sessionId, this.model, this.created)
            const flushChunks = this.toolStreamParser?.flush(baseChunk) ?? []
            
            for (const outChunk of flushChunks) {
              transStream.write(`data: ${JSON.stringify(outChunk)}\n\n`)
            }
            
            // Check if we emitted tool calls
            const finishReason = this.toolStreamParser?.hasEmittedToolCall() ? 'tool_calls' : 'stop'
            
            transStream.write(
              `data: ${JSON.stringify({
                id: this.responseId || this.sessionId,
                model: this.model,
                object: 'chat.completion.chunk',
                choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
                usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
                created: this.created,
              })}\n\n`
            )
            safeEnd('data: [DONE]\n\n')
          }
        }
      }
    }

    let decompressStream: any = stream
    
    if (contentEncoding === 'gzip') {
      console.log('[Qwen] Decompressing gzip stream...')
      decompressStream = stream.pipe(createGunzip())
    } else if (contentEncoding === 'deflate') {
      console.log('[Qwen] Decompressing deflate stream...')
      decompressStream = stream.pipe(createInflate())
    } else if (contentEncoding === 'br') {
      console.log('[Qwen] Decompressing brotli stream...')
      decompressStream = stream.pipe(createBrotliDecompress())
    } else if (contentEncoding === 'zstd') {
      console.log('[Qwen] Decompressing zstd stream...')
      const chunks: Buffer[] = []
      stream.on('data', (chunk: Buffer) => chunks.push(chunk))
      stream.once('end', () => {
        if (streamEnded) return
        try {
          const compressedData = Buffer.concat(chunks)
          ZstdCodec.run((zstd) => {
            const simple = new zstd.Simple()
            const decompressed = simple.decompress(compressedData)
            const decompressedStr = Buffer.from(decompressed).toString('utf8')
            buffer = decompressedStr
            processBuffer()
            safeEnd('data: [DONE]\n\n')
          })
        } catch (err) {
          console.error('[Qwen] Zstd decompression error:', err)
          safeEnd('data: [DONE]\n\n')
        }
      })
      stream.once('error', (err: Error) => {
        console.error('[Qwen] Stream error:', err)
        safeEnd('data: [DONE]\n\n')
      })
      return transStream
    }

    decompressStream.on('data', (bufferChunk: Buffer) => {
      if (streamEnded) return
      const text = bufferChunk.toString()
      rawStreamAll += text
      buffer += text
      processBuffer()
      // 风控响应是「普通 JSON 而不是 SSE」，上游给完这段还会把连接吊着，
      // 不主动断开就要等到超时。识别到就立刻收尾（safeEnd 会补 error 帧）。
      if (looksLikeRiskControlBody(rawStreamAll)) safeEnd()
    })
    decompressStream.once('error', (err: Error) => {
      console.error('[Qwen] Stream error:', err)
      safeEnd('data: [DONE]\n\n')
    })
    decompressStream.once('close', () => {
      console.log('[Qwen] Stream closed')
      qwenDebugDump(`stream-${Date.now()}-${this.model}.txt`, rawStreamAll)
      if (streamEnded) return
      processBuffer()
      safeEnd('data: [DONE]\n\n')
    })

    return transStream
  }

  async handleNonStream(stream: any, response?: AxiosResponse): Promise<any> {
    console.log('[Qwen] Starting non-stream handler...')

    return new Promise((resolve, reject) => {
      const data: {
        id: string
        model: string
        object: string
        choices: Array<{
          index: number
          message: { role: string; content: string | null; reasoning_content?: string; tool_calls?: any[] }
          finish_reason: string
        }>
        usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number }
        created: number
      } = {
        id: '',
        model: this.model,
        object: 'chat.completion',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: '' },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        created: this.created,
      }

      let contentAccumulator = ''
      let thinkingAccumulator = ''
      let buffer = ''
      let rawAll = ''
      let resolved = false

      const finalizeWithData = (content: string) => {
        const { content: cleanContent, toolCalls } = this.toolCallingPlan?.shouldParseResponse
          ? { content, toolCalls: [] }
          : parseToolCallsFromText(content, 'qwen')
        if (toolCalls.length > 0) {
          data.choices[0].message.content = null
          data.choices[0].message.tool_calls = toolCalls
          data.choices[0].finish_reason = 'tool_calls'
        } else {
          data.choices[0].message.content = cleanContent.trim()
        }
      }

      /**
       * 结算一次「没有任何内容」的响应。
       *
       * 上游凭证被降级/额度用尽时，qianwen 会 200 + 立即关闭流、一个 content 都不给。
       * 旧实现把这当成正常完成返回空串，于是调用方（WorkBuddy 等）以为请求成功、
       * 只是「模型没说话」，只能无限等待或重试——日志里还全是 success，根本查不到。
       * 这里改为显式失败，并带上前 N 字符的原始响应体，便于定位是风控、额度还是协议变更。
       */
      const rejectEmptyResponse = () => {
        const raw = rawAll.trim()
        const encoding = response?.headers?.['content-encoding'] || 'identity'
        const blocked = describeUpstreamBlock(raw, response?.status)
        if (blocked) {
          markRiskCooldown(this.accountId)
          reject(new Error(blocked))
          return
        }
        const detail = raw ? raw.slice(0, 400) : '(响应体为空)'
        reject(
          new Error(
            `Qwen 上游未返回任何内容（HTTP ${response?.status ?? '?'}, ` +
              `content-encoding: ${encoding}, 原始响应片段: ${detail}）`,
          ),
        )
      }

      /** 收尾：解析尾部残留 → 判定是否为空 → resolve/reject。幂等，可重复调用。 */
      const settle = () => {
        if (resolved) return
        resolved = true
        processBuffer()
        this.content = contentAccumulator
        finalizeWithData(contentAccumulator)
        if (thinkingAccumulator) {
          data.choices[0].message.reasoning_content = thinkingAccumulator
        }
        const message = data.choices[0].message
        // 只有「正文、思考内容、工具调用」三者全空才算上游空响应；
        // 思考模型可能只回 reasoning_content，不能误判。
        if (!message.tool_calls?.length && !message.content && !message.reasoning_content) {
          qwenDebugDump(`body-${Date.now()}-${this.model}.txt`, rawAll)
          rejectEmptyResponse()
          return
        }
        clearRiskCooldown(this.accountId)
        resolve(data)
      }

      const processBuffer = () => {
        while (true) {
          const doubleNewlineIndex = buffer.indexOf('\n\n')
          if (doubleNewlineIndex === -1) break

          const eventBlock = buffer.substring(0, doubleNewlineIndex)
          buffer = buffer.substring(doubleNewlineIndex + 2)

          const lines = eventBlock.split('\n')
          let eventType = 'message'
          let eventData = ''

          for (const line of lines) {
            if (line.startsWith('event:')) {
              eventType = line.substring(6).trim()
            } else if (line.startsWith('data:')) {
              eventData = line.substring(5)
            }
          }

          if (eventData && eventData !== '[DONE]') {
            try {
              const result = JSON.parse(eventData)
              console.log('[Qwen] Non-stream parsed event:', eventType, 'data keys:', Object.keys(result))

              if (result.communication) {
                if (!data.id && result.communication.sessionid) {
                  data.id = result.communication.sessionid
                  this.sessionId = result.communication.sessionid
                }
              }

              if (result.data?.messages) {
                for (const msg of result.data.messages) {
                  // Handle thinking content from meta_data.multi_load
                  // Strategy: prefer deep_think, fall back to multimodal_chat_think only if no deep_think
                  const metaData = msg.meta_data || {}
                  const multiLoad = metaData.multi_load || []
                  let hasDeepThink = false
                  for (const load of multiLoad) {
                    if (load.type === 'deep_think' && load.content) {
                      const thinkContent = load.content.think_content || load.content.content || ''
                      if (thinkContent && thinkContent.length > thinkingAccumulator.length) {
                        thinkingAccumulator = thinkContent
                        console.log('[Qwen] Non-stream: Thinking content length:', thinkingAccumulator.length, 'type: deep_think')
                      }
                      hasDeepThink = true
                    }
                  }
                  // Fall back to multimodal_chat_think only if no deep_think found
                  if (!hasDeepThink) {
                    for (const load of multiLoad) {
                      if (load.type === 'multimodal_chat_think' && load.content) {
                        const thinkContent = load.content.think_content || load.content.content || ''
                        if (thinkContent && thinkContent.length > thinkingAccumulator.length) {
                          thinkingAccumulator = thinkContent
                          console.log('[Qwen] Non-stream: Thinking content length:', thinkingAccumulator.length, 'type: multimodal_chat_think (fallback)')
                        }
                      }
                    }
                  }
                  
                  // Handle multi_load/iframe content (actual response content)
                  if (msg.mime_type === 'multi_load/iframe' && msg.content) {
                    // Filter out deep_think and multimodal_chat_think markers
                    let filteredContent = msg.content
                    if (filteredContent === '[(deep_think)]' || filteredContent.trim() === '[(deep_think)]') {
                      console.log('[Qwen] Non-stream: Skipping deep_think marker')
                      continue
                    }
                    // Filter out all think markers: [(deep_think)], [(multimodal_chat_think_*)]
                    filteredContent = filteredContent.replace(/\[\(deep_think\)\]/g, '')
                    filteredContent = filteredContent.replace(/\[\(multimodal_chat_think_\d+\)\]/g, '')
                    if (filteredContent.length > contentAccumulator.length) {
                      contentAccumulator = filteredContent
                      console.log('[Qwen] Non-stream multi_load/iframe content length:', contentAccumulator.length)
                    }
                  }
                  
                  // Also handle text/plain content
                  if (msg.mime_type === 'text/plain' && msg.content) {
                    // Filter out deep_think and multimodal_chat_think markers
                    let filteredContent = msg.content.replace(/\[\(deep_think\)\]/g, '')
                    filteredContent = filteredContent.replace(/\[\(multimodal_chat_think_\d+\)\]/g, '')
                    if (filteredContent.length > contentAccumulator.length) {
                      contentAccumulator = filteredContent
                    }
                  }

                  if (msg.status === 'complete' || msg.status === 'finished') {
                    if (msg.mime_type === 'multi_load/iframe') {
                      console.log('[Qwen] Non-stream finished, content length:', contentAccumulator.length)
                      this.onEnd?.(this.sessionId)
                      settle()
                      return
                    }
                  }
                }
              }
            } catch (err) {
              console.error('[Qwen] Non-stream parse error:', err)
            }
          }

          if (eventType === 'complete' && !resolved) {
            console.log('[Qwen] Non-stream complete event, content length:', contentAccumulator.length)
            settle()
            return
          }
        }
      }

      let decompressStream: any = stream
      
      const contentEncoding = response?.headers?.['content-encoding']?.toLowerCase()
      if (contentEncoding === 'gzip') {
        console.log('[Qwen] Decompressing gzip stream...')
        decompressStream = stream.pipe(createGunzip())
      } else if (contentEncoding === 'deflate') {
        console.log('[Qwen] Decompressing deflate stream...')
        decompressStream = stream.pipe(createInflate())
      } else if (contentEncoding === 'br') {
        console.log('[Qwen] Decompressing brotli stream...')
        decompressStream = stream.pipe(createBrotliDecompress())
      } else if (contentEncoding === 'zstd') {
        console.log('[Qwen] Decompressing zstd stream...')
        const chunks: Buffer[] = []
        stream.on('data', (chunk: Buffer) => chunks.push(chunk))
        stream.once('end', () => {
          try {
            const compressedData = Buffer.concat(chunks)
            ZstdCodec.run((zstd) => {
              const simple = new zstd.Simple()
              const decompressed = simple.decompress(compressedData)
              const decompressedStr = Buffer.from(decompressed).toString('utf8')
              buffer = decompressedStr
              rawAll = decompressedStr
              processBuffer()
              console.log('[Qwen] Zstd non-stream finished, content length:', contentAccumulator.length)
              settle()
            })
          } catch (err) {
            console.error('[Qwen] Zstd decompression error:', err)
            reject(err)
          }
        })
        stream.once('error', (err: Error) => {
          console.error('[Qwen] Non-stream error:', err)
          reject(err)
        })
        return
      }

      decompressStream.on('data', (chunk: Buffer) => {
        if (resolved) return
        const text = chunk.toString()
        rawAll += text
        buffer += text
        // 风控体是裸 JSON，解析不出任何 content；上游还会把连接吊着不关，
        // 不主动结算就要一直等到超时（实测 16s）。识别到立刻失败。
        if (looksLikeRiskControlBody(rawAll)) {
          resolved = true
          qwenDebugDump(`body-${Date.now()}-${this.model}.txt`, rawAll)
          rejectEmptyResponse()
          try {
            decompressStream.destroy()
          } catch {
            // 已断开则忽略
          }
          return
        }
        processBuffer()
      })
      decompressStream.once('error', (err: Error) => {
        if (resolved) return
        console.error('[Qwen] Non-stream error:', err)
        reject(err)
      })
      decompressStream.once('close', () => {
        console.log('[Qwen] Non-stream closed, content length:', contentAccumulator.length)
        settle()
      })
      decompressStream.once('end', () => {
        console.log('[Qwen] Non-stream ended, content length:', contentAccumulator.length)
        settle()
      })
    })
  }

  getSessionId(): string {
    return this.sessionId
  }
}

export const qwenAdapter = {
  QwenAdapter,
  QwenStreamHandler,
}
