/**
 * Qwen AI（chat.qwen.ai）令牌保活 —— 定时器与「自动刷新」开关的唯一权威实现
 *
 * 为什么必须有这个模块：
 *   chat.qwen.ai 的 access token 只有 15 分钟寿命，且该站挂着阿里 WAF，
 *   脚本客户端会被挑战页拦住，只能由持久分区里的真实浏览器会话续期。
 *   refreshQwenAiToken 会开一个隐藏窗口让页面自己续期，再把 token + Cookie
 *   写回账户；本模块负责按节奏调用它，避免 15 分钟后全量失败。
 *
 * 节流策略：令牌剩余超过 8 分钟就跳过本轮，不白开窗口。
 */
import { storeManager } from './store/store'
import AccountManager from './store/accounts'
import { refreshQwenAiToken, jwtExpiry } from './tokenRefresh'

export const QWEN_AI_AUTO_REFRESH_KEY = 'scripts:qwen_ai_auto_refresh:enabled'

const CHECK_INTERVAL = 3 * 60 * 1000
const FIRST_DELAY = 20 * 1000
/** 剩余寿命低于该阈值才真正刷新 */
const REFRESH_THRESHOLD = 8 * 60

let timer: NodeJS.Timeout | null = null
let failures = 0
/** 每次启动只主动弹一次登录窗：令牌彻底失效时账户已经不可用，提示用户登录是唯一出路 */
let visibleAttempted = false

export interface QwenAiAutoRefreshState {
  enabled: boolean
  running: boolean
}

/**
 * 保活开关。缺省**关闭**：
 * chat.qwen.ai 的写接口要求站点内部 SDK 生成的签名头（bx-ua 等），
 * 页面上下文与 Node 客户端都拿不到，补全请求会被 WAF 挂起，保活只能白白弹窗。
 * 需要重新启用时二选一：
 *   1) 在 store 里把 `scripts:qwen_ai_auto_refresh:enabled` 设为 true；
 *   2) 启动应用时带上环境变量 QWEN_AI_AUTO_REFRESH=1。
 */
export function isQwenAiAutoRefreshEnabled(): boolean {
  if (process.env.QWEN_AI_AUTO_REFRESH === '1') return true
  const raw = storeManager.getStore()?.get(QWEN_AI_AUTO_REFRESH_KEY)
  return raw === true
}

/**
 * 令牌剩余寿命（秒）。
 * 注意必须用 includeCredentials=true：false 时拿到的是加密密文，
 * jwtExpiry 解不出来会被误判成「没有令牌」，定时器就会空转不干活。
 */
function currentRemainingSeconds(): number | null {
  const account = AccountManager.getAll(true).find((a) => a.providerId === 'qwen-ai')
  const token = account?.credentials?.token
  if (!token) return null
  const exp = jwtExpiry(String(token))
  if (exp === null) return null
  return exp - Math.floor(Date.now() / 1000)
}

function log(level: 'info' | 'warn' | 'error', message: string): void {
  console.log(`[QwenAiAutoRefresh] ${message}`)
  try {
    storeManager.addLog(level, `[QwenAiAutoRefresh] ${message}`)
  } catch {
    /* 日志写失败不影响保活 */
  }
}

function scheduleNext(delayMs: number): void {
  timer = setTimeout(async () => {
    timer = null
    try {
      const remain = currentRemainingSeconds()

      if (remain !== null && remain > REFRESH_THRESHOLD) {
        console.log(`[QwenAiAutoRefresh] 令牌剩余 ${Math.floor(remain / 60)} 分钟，暂不刷新`)
      } else {
        // remain === null：账户里没有可解析的令牌（首次接入 / 被清空）
        // remain <= 0：令牌已彻底失效，内嵌会话多半也没登录，静默刷新注定失败
        // 这两种情况直接弹一次可见登录窗，否则用户永远等不到窗口。
        const needVisible = (remain === null || remain <= 0) && !visibleAttempted
        if (needVisible) visibleAttempted = true

        if (needVisible) {
          log('warn', '令牌已失效，打开 Qwen 登录窗口，请在窗口内完成登录')
        }

        // forceLogin=true 直接开可见窗口，跳过「先静默试一次」那 35 秒空等
        let result = await refreshQwenAiToken({ forceLogin: needVisible, silent: !needVisible })

        // 静默续期失败但令牌即将过期：再给一次可见窗口的机会（每次启动仅一次）
        if (!result.success && !needVisible && !visibleAttempted) {
          visibleAttempted = true
          log('warn', `静默续期失败（${result.message}），转为可见登录窗口`)
          result = await refreshQwenAiToken({ forceLogin: true })
        }

        failures = result.success ? 0 : failures + 1
        if (result.success) {
          log('info', `刷新成功：${result.message}`)
        } else {
          log('warn', `刷新失败（连续 ${failures} 次）：${result.message}`)
        }
      }
    } catch (error: any) {
      failures++
      log('error', `刷新异常：${error?.message || error}`)
    }

    if (isQwenAiAutoRefreshEnabled()) {
      scheduleNext(CHECK_INTERVAL)
    }
  }, delayMs)
}

export function startQwenAiAutoRefresh(immediate = false): QwenAiAutoRefreshState {
  if (!isQwenAiAutoRefreshEnabled()) {
    log('info', 'Qwen AI 保活已关闭（缺省策略），不启动定时器')
    return { enabled: false, running: false }
  }
  if (timer) return { enabled: true, running: true }
  failures = 0
  scheduleNext(immediate ? 3 * 1000 : FIRST_DELAY)
  log('info', `定时器已启动（${immediate ? 3 : FIRST_DELAY / 1000} 秒后首次检查，之后每 3 分钟一次）`)
  return { enabled: true, running: true }
}

export function stopQwenAiAutoRefresh(): void {
  if (timer) {
    clearTimeout(timer)
    timer = null
    console.log('[QwenAiAutoRefresh] 定时器已停止')
  }
}

export function setQwenAiAutoRefreshEnabled(enabled: boolean): QwenAiAutoRefreshState {
  storeManager.getStore()?.set(QWEN_AI_AUTO_REFRESH_KEY, enabled)
  if (enabled) return startQwenAiAutoRefresh(true)
  stopQwenAiAutoRefresh()
  return { enabled: false, running: false }
}

export function getQwenAiAutoRefreshState(): QwenAiAutoRefreshState {
  return { enabled: isQwenAiAutoRefreshEnabled(), running: timer !== null }
}
