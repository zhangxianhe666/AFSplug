/**
 * 鉴权短路 / 风控短路的特征词边界。
 *
 * 这两组正则放在 RequestForwarder.forwardChatCompletion 里，作用于**所有**
 * provider，一旦收错文案就会误伤其他渠道，所以用源码断言把它们钉住。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const root = join(import.meta.dirname, '..', '..')
const source = readFileSync(join(root, 'src/main/proxy/forwarder.ts'), 'utf8')

function extractBlock(name: string): string {
  const match = source.match(new RegExp(`const ${name} = \\[([\\s\\S]*?)\\]`))
  assert.ok(match, `${name} 未找到`)
  return match[1]
}

test('鉴权失败特征只收「确定性失效」文案', () => {
  const patterns = extractBlock('AUTH_FAILURE_PATTERNS')

  assert.match(patterns, /token invalid or expired/i)
  assert.match(patterns, /token not configured/i)
  assert.match(patterns, /credentials not configured/i)
})

test('鉴权失败特征不吞上游临时故障（DeepSeek 换票 / PoW 挑战）', () => {
  const patterns = extractBlock('AUTH_FAILURE_PATTERNS')

  // 对应 deepseek.ts 的 `Failed to acquire token: HTTP 503` 与
  // `Failed to get challenge: ...`，属于重试就可能好的临时故障。
  // 若被当成鉴权失败：直接 401 + 账号 3 次冷却 60 秒，单账号会变「无可用账号」。
  assert.doesNotMatch(patterns, /failed to acquire token/i)
  assert.doesNotMatch(patterns, /failed to get challenge/i)
})

test('风控短路特征只覆盖千问系文案', () => {
  const patterns = extractBlock('RISK_CONTROL_PATTERNS')

  assert.match(patterns, /RGV587/)
  assert.match(patterns, /FAIL_SYS_USER_VALIDATE/)
  assert.match(patterns, /x5sec/i)
  assert.match(patterns, /触发阿里风控/)
})
