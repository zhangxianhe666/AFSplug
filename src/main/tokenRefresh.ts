/**
 * Token 自动刷新 — 主进程内置实现（Kimi K3 / GLM）
 *
 * 产品化设计：不依赖外部 python 脚本 / Management API / launchd / cron。
 * 脚本中心卡片、应用内定时任务都调用本模块：
 *
 *   Kimi：隐藏窗口加载 kimi.com（复用持久会话），拦截 Authorization 头捕获令牌
 *   GLM ：隐藏窗口加载 chatglm.cn（复用持久会话），从会话 cookie store 读取
 *         chatglm_refresh_token
 *
 *   1. 静默模式（默认）：不弹窗，后台加载页面捕获新令牌，适合定时自动刷新
 *   2. 首次使用/会话失效：静默失败后自动升级为可见登录窗口，等待用户登录
 *   3. 无账户时：弹窗登录成功后自动创建账户（新用户零门槛，无需手动抓 token）
 *   4. 成功后通过 AccountManager 更新账户（内存 + 持久化，下个请求立即生效）
 */
import { session } from 'electron'
import { oauthManager } from './oauth/manager'
import AccountManager from './store/accounts'
import { storeManager } from './store/store'
import type { Account, ProviderVendor } from '../shared/types'

/** 固定会话分区 — cookie 跨应用重启保留 */
const SESSION_PARTITIONS: Record<string, string> = {
  kimi: 'persist:kimi-session',
  glm: 'persist:glm-session',
  'qwen-ai': 'persist:qwen-ai-session',
}

/** Qwen AI 国际版：token 只有 15 分钟寿命，必须靠这个分区里的浏览器会话续期 */
const QWEN_AI_PARTITION = SESSION_PARTITIONS['qwen-ai']

/** GLM 的 refresh token cookie 名（与 tokenExtractionConfig 一致） */
const GLM_COOKIE_NAME = 'chatglm_refresh_token'

const SILENT_TIMEOUT = 35_000    // 静默尝试上限（页面加载 + SPA 初始化 + API 请求需要时间；太短会在 token 发出前就超时）
const GLM_SILENT_TIMEOUT = 30_000 // GLM 走 cookie 读取，页面加载完成即可
const LOGIN_TIMEOUT = 300_000    // 可见登录窗口等待上限（5 分钟）

export type TokenRefreshProvider = 'kimi' | 'glm'

export interface TokenRefreshOptions {
  /** 强制显示登录窗口（换账号/会话失效时用）。默认 false：先静默，失败自动升级弹窗 */
  forceLogin?: boolean
  /** 仅静默尝试，失败不弹窗（定时任务用，避免无人值守时弹窗等待） */
  silent?: boolean
}

export interface TokenRefreshResult {
  success: boolean
  message: string
  token?: string
}

/** 各提供方的凭证格式 */
function credentialsFor(providerType: TokenRefreshProvider, token: string): Record<string, string> {
  if (providerType === 'glm') {
    const creds: Record<string, string> = { refresh_token: token, token }
    return creds
  }
  const creds: Record<string, string> = { accessToken: token, token }
  return creds
}

/** 捕获到的 token 写入账户（内存 + 持久化，立即生效） */
function saveToken(providerType: TokenRefreshProvider, accountId: string, token: string): void {
  AccountManager.update(accountId, { credentials: credentialsFor(providerType, token) })
  console.log(`[TokenRefresh:${providerType}] token saved to account ${accountId}`)
}

/** 保存或自动创建账户 */
function saveOrCreate(
  providerType: TokenRefreshProvider,
  account: Account | undefined,
  token: string,
): TokenRefreshResult {
  const masked = token.slice(0, 30) + '...'
  if (account) {
    saveToken(providerType, account.id, token)
    return { success: true, message: '令牌已刷新', token: masked }
  }
  const created = AccountManager.create({
    providerId: providerType,
    name: providerType === 'glm' ? 'GLM 账户' : 'Kimi 账户',
    credentials: credentialsFor(providerType, token),
  })
  console.log(`[TokenRefresh:${providerType}] created account ${created.id}`)
  return { success: true, message: '登录成功，已自动创建账户', token: masked }
}

/** 解析 JWT 的 exp（秒）。非 JWT（如 GLM 的 refresh_token cookie）返回 null。 */
export function jwtExpiry(token: string): number | null {
  if (!token.startsWith('eyJ')) return null
  const parts = token.split('.')
  if (parts.length !== 3) return null
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64').toString('utf8'))
    return typeof payload.exp === 'number' ? payload.exp : null
  } catch {
    return null
  }
}

/**
 * 把捕获到的令牌写回账户，并校验它到底还能不能用。
 *
 * Kimi 的 kimi-auth cookie 里是一个 15 分钟寿命的 JWT。静默刷新如果抓到的是
 * 上一轮遗留的旧 cookie，写回去看起来"成功"，但下一次请求仍然 401——线上表现
 * 就是「刷新日志说成功，15 分钟后照样 Token invalid」。所以这里先看 exp，
 * 已过期或不足 1 分钟的直接判失败，不去污染账户里的令牌。
 */
function acceptCaptured(
  providerType: TokenRefreshProvider,
  account: Account | undefined,
  token: string,
): TokenRefreshResult {
  const exp = jwtExpiry(token)
  const remain = exp === null ? null : exp - Math.floor(Date.now() / 1000)

  if (remain !== null && remain <= 60) {
    storeManager.addLog(
      'warn',
      `[TokenRefresh:${providerType}] 捕获到的令牌已过期（剩余 ${remain}s），不写回账户`,
    )
    return { success: false, message: `捕获到的令牌已过期（剩余 ${remain}s）` }
  }

  const result = saveOrCreate(providerType, account, token)
  storeManager.addLog(
    'info',
    `[TokenRefresh:${providerType}] ${result.message}` +
      (remain === null ? '（非 JWT，未校验有效期）' : `，令牌剩余 ${Math.floor(remain / 60)} 分钟`),
  )
  return result
}

/** 通过内置浏览器捕获令牌（Kimi: Authorization 头；GLM: cookie store） */
async function captureToken(
  providerType: TokenRefreshProvider,
  showWindow: boolean,
  timeoutMs: number,
): Promise<string | null> {
  const partition = SESSION_PARTITIONS[providerType]

  // GLM：无论 tokenFound 是否触发，加载完成后从会话 cookie store 读取
  // （已登录会话刷新页面不会重发 Set-Cookie，必须直接读 cookie）
  if (providerType === 'glm') {
    try {
      await oauthManager.startInAppLogin(
        'glm-auto',
        'glm' as any,
        timeoutMs,
        'system',
        partition,
        showWindow,
      )
    } catch (e) {
      console.log('[TokenRefresh:glm] in-app login error:', e)
    }
    try {
      const cookies = await session.fromPartition(partition).cookies.get({ name: GLM_COOKIE_NAME })
      const value = cookies[0]?.value
      if (value) {
        console.log('[TokenRefresh:glm] captured cookie via session store')
        return value
      }
    } catch (e) {
      console.log('[TokenRefresh:glm] cookie read error:', e)
    }
    return null
  }

  // Kimi：依赖网络请求头拦截，另加 cookie store 兜底读取 kimi-auth
  // （隐藏/屏幕外窗口下 SPA 可能不发请求，但持久会话的 cookie 里始终有最新
  //   JWT —— kimi-auth，直接读与 Authorization 头等价）
  const result = await oauthManager.startInAppLogin(
    'kimi-auto',
    'kimi' as any,
    timeoutMs,
    'system',
    partition,
    showWindow,
  )
  if (!result.success || !result.credentials) {
    console.log(`[TokenRefresh:kimi] capture failed: ${result.error || 'no credentials'}`)
    // 兜底：从会话 cookie store 读 kimi-auth
    try {
      const cookies = await session.fromPartition(partition).cookies.get({ name: 'kimi-auth' })
      const value = cookies[0]?.value
      if (value) {
        console.log('[TokenRefresh:kimi] captured kimi-auth via cookie store')
        return value
      }
    } catch (e) {
      console.log('[TokenRefresh:kimi] kimi-auth cookie read error:', e)
    }
    return null
  }
  return result.credentials.token || result.credentials.accessToken || null
}

/**
 * 刷新指定提供方（kimi / glm）的 token。
 *
 * 默认（forceLogin=false, silent=false）：
 *   已有账户：静默尝试 → 成功返回；失败自动升级为可见登录窗口（5 分钟）。
 *   无账户：直接弹窗登录，成功后自动创建账户。
 * 定时任务传 silent=true：只静默尝试，失败返回 false，不弹窗。
 */
export async function refreshProviderToken(
  providerType: TokenRefreshProvider,
  options: TokenRefreshOptions = {},
): Promise<TokenRefreshResult> {
  const { forceLogin = false, silent = false } = options

  const accounts = AccountManager.getAll(false)
  const account = accounts.find(a => a.providerId === providerType)

  // 强制登录：直接显示窗口
  if (forceLogin) {
    const token = await captureToken(providerType, true, LOGIN_TIMEOUT)
    if (!token) {
      return { success: false, message: '登录超时或未捕获到令牌，请重试' }
    }
    return acceptCaptured(providerType, account, token)
  }

  // 已有账户：先静默尝试（复用持久会话）
  if (account) {
    const silentTimeout = providerType === 'glm' ? GLM_SILENT_TIMEOUT : SILENT_TIMEOUT
    const token = await captureToken(providerType, false, silentTimeout)
    if (token) {
      return acceptCaptured(providerType, account, token)
    }
    // 定时任务模式：不弹窗
    if (silent) {
      storeManager.addLog(
        'warn',
        `[TokenRefresh:${providerType}] 静默刷新失败（会话未登录或服务不可达），令牌不会更新`,
      )
      return { success: false, message: '静默刷新失败（会话未登录或服务不可达）' }
    }
  } else if (silent) {
    storeManager.addLog('warn', `[TokenRefresh:${providerType}] 未找到账户，静默刷新跳过`)
    // 定时任务且无账户：不弹窗，等用户手动点卡片
    return { success: false, message: `未找到 ${providerType === 'glm' ? 'GLM' : 'Kimi'} 账户，请先点卡片登录` }
  }

  // 手动触发：弹窗登录（新用户首次 / 已有账户会话失效）
  const loginToken = await captureToken(providerType, true, LOGIN_TIMEOUT)
  if (!loginToken) {
    return { success: false, message: '未捕获到令牌，请确认已在窗口中完成登录' }
  }
  return acceptCaptured(providerType, account, loginToken)
}

/** Kimi (K3) 便捷入口 */
export function refreshKimiToken(options: TokenRefreshOptions = {}): Promise<TokenRefreshResult> {
  return refreshProviderToken('kimi', options)
}

/** GLM 便捷入口 */
export function refreshGlmToken(options: TokenRefreshOptions = {}): Promise<TokenRefreshResult> {
  return refreshProviderToken('glm', options)
}

/* ------------------------------------------------------------------ *
 * Qwen AI（chat.qwen.ai 国际版）
 *
 * 与 Kimi/GLM 的根本差异：
 *   1. access token 只有 15 分钟寿命，必须持续续期；
 *   2. 该站挂着阿里 WAF，脚本客户端（axios/curl）会被挑战页拦住，
 *      只有真实 Chromium 能通过。所以这里用持久分区里的隐藏窗口
 *      让页面自己完成「续期 + 过风控」，再把它当前的 token 和整套
 *      Cookie 一起取出来写回账户。
 * ------------------------------------------------------------------ */

/** 从分区里把 qwen.ai 域的 Cookie 拼成请求头字符串 */
async function readQwenAiCookies(partition: string): Promise<string> {
  try {
    const all = await session.fromPartition(partition).cookies.get({})
    const scoped = all.filter((c) => (c.domain || '').includes('qwen.ai'))
    if (!scoped.length) return ''
    return scoped.map((c) => `${c.name}=${c.value}`).join('; ')
  } catch (e) {
    console.log('[TokenRefresh:qwen-ai] cookie read error:', e)
    return ''
  }
}

/**
 * 用内嵌浏览器抓取 qwen-ai 的 token + Cookie。
 * showWindow=true 时窗口可见，等待用户完成登录（首次必须走这条）。
 */
async function captureQwenAiCredentials(
  showWindow: boolean,
  timeoutMs: number,
): Promise<{ token: string; cookies: string } | null> {
  let token = ''
  try {
    const result = await oauthManager.startInAppLogin(
      'qwen-ai-auto',
      'qwen-ai' as any,
      timeoutMs,
      'system',
      QWEN_AI_PARTITION,
      showWindow,
    )
    token =
      (result?.credentials?.token as string) ||
      (result?.credentials?.accessToken as string) ||
      ''
    if (!result?.success) {
      console.log(`[TokenRefresh:qwen-ai] 窗口未捕获到 token: ${result?.error || 'unknown'}`)
    }
  } catch (e) {
    console.log('[TokenRefresh:qwen-ai] in-app login error:', e)
  }

  const cookies = await readQwenAiCookies(QWEN_AI_PARTITION)
  if (!token || !cookies) {
    return null
  }
  return { token, cookies }
}

/**
 * 刷新 Qwen AI 账户的 token + Cookie。
 *
 * silent=true：只静默尝试（定时任务用，失败不弹窗）
 * forceLogin=true：直接弹窗，等用户登录
 * 默认：先静默，失败再弹窗（仅当账户存在但凭证已不可用时）
 */
export async function refreshQwenAiToken(
  options: TokenRefreshOptions = {},
): Promise<TokenRefreshResult> {
  const { forceLogin = false, silent = false } = options
  const account = AccountManager.getAll(false).find((a) => a.providerId === 'qwen-ai')

  const apply = (captured: { token: string; cookies: string }): TokenRefreshResult => {
    const exp = jwtExpiry(captured.token)
    const remain = exp === null ? null : exp - Math.floor(Date.now() / 1000)
    if (remain !== null && remain <= 60) {
      storeManager.addLog(
        'warn',
        `[TokenRefresh:qwen-ai] 捕获到的令牌已过期（剩余 ${remain}s），不写回账户`,
      )
      return { success: false, message: `捕获到的令牌已过期（剩余 ${remain}s）` }
    }

    const credentials = { token: captured.token, cookies: captured.cookies }
    let message = '令牌与 Cookie 已刷新'
    if (account) {
      AccountManager.update(account.id, { credentials })
    } else {
      AccountManager.create({ providerId: 'qwen-ai', name: 'Qwen AI (International) 账户', credentials })
      message = '登录成功，已自动创建账户'
    }
    storeManager.addLog(
      'info',
      `[TokenRefresh:qwen-ai] ${message}` +
        (remain === null ? '' : `，令牌剩余 ${Math.floor(remain / 60)} 分钟`) +
        `，Cookie ${captured.cookies.length} 字符`,
    )
    return { success: true, message, token: captured.token.slice(0, 28) + '...' }
  }

  if (forceLogin) {
    const captured = await captureQwenAiCredentials(true, LOGIN_TIMEOUT)
    if (!captured) return { success: false, message: '登录超时或未捕获到令牌，请重试' }
    return apply(captured)
  }

  const captured = await captureQwenAiCredentials(false, SILENT_TIMEOUT)
  if (captured) return apply(captured)

  if (silent) {
    storeManager.addLog(
      'warn',
      '[TokenRefresh:qwen-ai] 静默刷新失败（内嵌会话未登录或页面未就绪），令牌不会更新',
    )
    return { success: false, message: '静默刷新失败（内嵌会话未登录或页面未就绪）' }
  }

  storeManager.addLog('warn', '[TokenRefresh:qwen-ai] 静默刷新失败，转为可见登录窗口')
  const loginCaptured = await captureQwenAiCredentials(true, LOGIN_TIMEOUT)
  if (!loginCaptured) return { success: false, message: '未捕获到令牌，请确认已在窗口中完成登录' }
  return apply(loginCaptured)
}
