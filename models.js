// Keep the existing route ID: saved DSH conversations refer to it, not to the label.
export const ROUTE = 'raccoon-test'
export const DISPLAY = '商汤小浣熊'
export const DEFAULT_API_ORIGIN = 'https://xiaohuanxiong.com'
export const API_PATH = '/api/web/llm/v2'

/** 把源站拼成聊天接口基址；配置或环境变量可换源站，非法值直接拒绝。 */
export function resolveBaseUrl(apiOrigin, env = process.env) {
  const raw = (typeof apiOrigin === 'string' && apiOrigin.trim())
    || (typeof env?.RACCOON_API_ORIGIN === 'string' && env.RACCOON_API_ORIGIN.trim())
    || DEFAULT_API_ORIGIN
  let parsed
  try {
    parsed = new URL(raw)
  } catch {
    throw new Error(`小浣熊适配器地址配置无效：${raw}`)
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`小浣熊适配器地址仅支持 http/https：${raw}`)
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}${API_PATH}`
}

// 默认基址；运行时可被 Config.modelApiOrigin 覆盖（见 index.js）。
export const BASE = `${DEFAULT_API_ORIGIN}${API_PATH}`
export const EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']

// 2026-12-19 display_levels. Missing pi-ai keys can advertise implicit levels:
// explicitly null them below instead of relying on omission.
const three = { minimal: 1, medium: 3, max: 5 }
const catalog = [
  // id, display name, can disable, native label -> level, image input, window, cap
  ['sn-sensenova-6-9-flash', 'SenseNova-6.9-Flash', true, { low: 1, high: 3, max: 5 }, true],
  ['sn-sensenova-6-8-flash-lite', 'SenseNova-6.8-Flash-Lite', true, { minimal: 1, low: 2, high: 4, max: 5 }, true, 262144, 65536],
  ['sn-deepseek-v4-1-flash-1017', 'DeepSeek-V4.1-Flash-1017', true, three, true],
  ['sn-deepseek-v4-1-flash-1214', 'DeepSeek-V4.1-Flash-1214', true, three, true],
  ['sn-qwen4-max', 'Qwen4-Max', true, three, false],
  ['sn-minimax-m4', 'MiniMax-M4', false, { minimal: 1, low: 2, medium: 3, high: 4, max: 5 }, false, 1000000, 262144],
  ['sn-glm-5-4', 'GLM-5.4', false, three, false],
  ['sn-glm-5-3-flash', 'GLM-5.3-Flash', false, three, false],
  ['sn-kimi-k3-1-pro', 'Kimi-K3.1-Pro', false, three, true],
]

/** 目录里所有模型的 id，供状态页展示与勾选比对。 */
export const KNOWN_IDS = catalog.map(([id]) => id)

/**
 * 构建模型列表。
 *
 * `enabled` 是「设置 › 小浣熊」里勾选并保存的 id 数组；null / 空数组表示不限制
 * （全开），这样清空勾选也不会把自己锁死在无模型可用。未知 id 被忽略，
 * 保证上游新上架、但适配器还没声明能力的模型不会凭空出现。
 */
export function createModels(enabled, baseUrl = BASE) {
  const allow = Array.isArray(enabled) && enabled.length > 0 ? new Set(enabled) : null
  const rows = allow === null ? catalog : catalog.filter(([id]) => allow.has(id))
  return rows.map(([id, name, disable, levels, vision, contextWindow = 1000000, maxTokens = 100000]) => ({
    id, name, provider: ROUTE, baseUrl, api: 'openai-completions',
    input: vision ? ['text', 'image'] : ['text'], contextWindow, maxTokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    compat: { supportsDeveloperRole: false, supportsStore: false, supportsReasoningEffort: true,
      thinkingFormat: 'openai', maxTokensField: 'max_tokens' },
    reasoning: true,
    thinkingLevelMap: { off: disable ? 'off' : null,
      ...Object.fromEntries(EFFORTS.map(key => [key, levels[key] ? `level_${levels[key]}` : null])) },
  }))
}

// Only migrate the channel preference. Never translate an explicit stale choice.
export function defaultFor(model, preference) {
  const fallback = { minimal: 'low', low: 'minimal', medium: 'high', high: 'max', xhigh: 'max' }
  const id = model.thinkingLevelMap[preference] ? preference : fallback[preference]
  if (!model.thinkingLevelMap[id]) throw new Error(`无可用默认档位：${model.id}`)
  return id
}

export function translate(payload, model, baseUrl = BASE) {
  if (model.provider !== ROUTE || model.baseUrl !== baseUrl || payload.model !== model.id) {
    throw new Error('小浣熊渠道与模型不匹配，未发送请求。')
  }
  const { reasoning_effort: level, ...rest } = payload
  if (typeof level !== 'string' || !Object.values(model.thinkingLevelMap).includes(level)) {
    throw new Error('小浣熊请求缺少有效的思考档位，请检查 pi-ai 兼容性。')
  }
  return { ...rest, raccoon_thinking_level: level }
}
