import type { BuiltinProviderConfig } from '../../store/types'

export const qwenAiConfig: BuiltinProviderConfig = {
  id: 'qwen-ai',
  name: 'Qwen AI (International)',
  type: 'builtin',
  authType: 'jwt',
  apiEndpoint: 'https://chat.qwen.ai',
  chatPath: '/api/v2/chat/completions',
  headers: {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    source: 'web',
  },
  enabled: true,
  description: 'Qwen AI international version (chat.qwen.ai)',
  modelsApiEndpoint: 'https://chat.qwen.ai/api/models',
  modelsApiHeaders: {
    Accept: 'application/json, text/plain, */*',
    Referer: 'https://chat.qwen.ai/',
    source: 'web',
    Version: '0.2.35',
  },
  // 真实清单来自 GET https://chat.qwen.ai/api/models（要求账号 Cookie + token 同会话）
  supportedModels: [
    'Qwen3.7-Max',
    'Qwen4-Max',
    'Qwen3.8-Max',
    'Qwen3.7-Plus',
    'Qwen3.8-Omni-Flash',
    'Qwen3.5-Omni-Plus',
  ],
  modelMappings: {
    'Qwen3.7-Max': 'qwen3.7-max',
    'Qwen4-Max': 'qwen4-max',
    'Qwen3.8-Max': 'qwen3.8-max',
    'Qwen3.7-Plus': 'qwen3.7-plus',
    'Qwen3.8-Omni-Flash': 'qwen3.8-omni-flash',
    'Qwen3.5-Omni-Plus': 'qwen3.5-omni-plus',
  },
  credentialFields: [
    {
      name: 'token',
      label: 'Auth Token',
      type: 'password',
      required: true,
      placeholder: 'Enter JWT token from chat.qwen.ai',
      helpText:
        'JWT 取自 chat.qwen.ai 的 localStorage（key: "token"）。注意：该 token 有效期仅 15 分钟，' +
        '过期后必须重新复制；如需长期可用请改用 API Key 方式接入。',
    },
    {
      name: 'cookies',
      label: 'Cookies (推荐填写)',
      type: 'textarea',
      required: false,
      placeholder: '在 chat.qwen.ai 的 DevTools → Network → 任一请求 → 请求标头 → Cookie 行右键「复制值」',
      helpText:
        '必须是与 token 同一次浏览器会话的完整 Cookie。chat.qwen.ai 走阿里 x5sec 风控，' +
        '缺 cna / ssxmod_itna / _bl_uid 等设备 Cookie 时会被判为异常客户端并返回 RGV587。',
    },
  ],
}

export default qwenAiConfig
