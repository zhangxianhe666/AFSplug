/**
 * DeepSeek 派生令牌健康度守卫。
 *
 * 背景：`users/current` 换回来的访问令牌只有十几分钟寿命，但缓存曾按 3600 秒存，
 * 结果账号刚加好时可用，一刻钟后 100% 报 `INVALID_TOKEN`（且只有重启/重贴 token 能恢复）。
 *
 * 这里用源码断言钉住两条约束：
 *   1. 缓存时长必须显著短于 1 小时；
 *   2. 会话创建 / PoW 挑战这两步必须走「失败换票重试」，不能裸调。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '../..')
const source = readFileSync(join(root, 'src/main/proxy/adapters/deepseek.ts'), 'utf8')

test('派生令牌缓存时长不超过 15 分钟', () => {
  const match = source.match(/const DERIVED_TOKEN_TTL_SECONDS = (\d+)/)
  assert.ok(match, 'DERIVED_TOKEN_TTL_SECONDS 未定义')

  const ttl = Number(match[1])
  assert.ok(ttl > 0, 'TTL 必须为正数')
  assert.ok(ttl <= 900, `TTL=${ttl} 秒过长：上游派生令牌约 15 分钟失效，缓存不能比它久太多`)

  // 缓存写入必须使用该常量，不能再写死 3600
  assert.match(source, /expiresAt: unixTimestamp\(\) \+ DERIVED_TOKEN_TTL_SECONDS/)
  assert.doesNotMatch(source, /expiresAt: unixTimestamp\(\) \+ 3600/)
})

test('会话创建与挑战申请在令牌失效时会换票重试', () => {
  assert.match(source, /private async runWithTokenRetry</)
  assert.match(source, /runWithTokenRetry\('createSession'/)
  assert.match(source, /runWithTokenRetry\('getChallenge'/)
  assert.match(source, /private invalidateCachedToken/)
})

test('令牌失效判定覆盖上游的几种说法', () => {
  const match = source.match(/function isTokenRejectedError[\s\S]*?\n}/)
  assert.ok(match, 'isTokenRejectedError 未定义')

  const body = match[0]
  assert.match(body, /INVALID_TOKEN/)
  assert.match(body, /invalid token/i)
  assert.match(body, /Authorization Failed/i)
})
