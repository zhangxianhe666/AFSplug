import type { BuiltinProviderConfig } from '../../store/types'

export const qwenConfig: BuiltinProviderConfig = {
  id: 'qwen',
  name: 'Qwen',
  type: 'builtin',
  authType: 'tongyi_sso_ticket',
  apiEndpoint: 'https://chat2.qianwen.com',
  chatPath: '/api/v2/chat',
  headers: {
    'Content-Type': 'application/json',
    'Accept': 'application/json, text/event-stream, text/plain, */*',
    'Origin': 'https://www.qianwen.com',
    'Referer': 'https://www.qianwen.com/',
  },
  enabled: true,
  description: 'Qwen AI assistant by Alibaba Cloud (www.qianwen.com)',
  supportedModels: [
    'Qwen3.6',
    'Qwen3.7-Max',
    'Qwen3.5-Flash',
    'Qwen3-Max',
    'Qwen3-Max-Thinking-Preview',
    'Qwen3-Coder',
  ],
  modelMappings: {
    'Qwen3.6': 'Qwen',
    'Qwen3.7-Max': 'Qwen3.7-Max',
    'Qwen3.5-Flash': 'Qwen3.5-Flash',
    'Qwen3-Max': 'Qwen3-Max',
    'Qwen3-Max-Thinking-Preview': 'Qwen3-Max-Thinking-Preview',
    'Qwen3-Coder': 'Qwen3-Coder',
  },
  credentialFields: [
    {
      name: 'ticket',
      label: 'SSO Ticket',
      type: 'password',
      required: true,
      placeholder: 'Enter tongyi_sso_ticket',
      helpText: 'SSO ticket obtained from www.qianwen.com, found in browser DevTools Application -> Cookies as tongyi_sso_ticket',
    },
    {
      name: 'cookie',
      label: '完整 Cookie（可选，建议填写）',
      type: 'textarea',
      required: false,
      placeholder:
        'tongyi_sso_ticket=xxx; x5sec=xxx; ...（DevTools → Network → 任一 chat 请求 → 复制整条 Cookie）',
      helpText:
        '只填 ticket 容易触发阿里风控：上游会返回 HTTP 200 + FAIL_SYS_USER_VALIDATE（“被挤爆啦”/滑块验证），表现为模型不说话。把整条 Cookie（至少含 tongyi_sso_ticket 与 x5sec）粘进来可显著降低触发概率。',
    },
  ],
}

export default qwenConfig
