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
  // 2026-12-27 上游新上架；静态先加一份，避免首次目录请求回来前缺失。
  ['sn-kimi-k3-2-flash', 'Kimi-K3.2-Flash', false, three, true, 512000, 100000],
]

/** 目录里所有模型（含静态清单）的 id。 */
export const KNOWN_IDS = catalog.map(([id]) => id)

// 上游 display_levels 的 level_N 对应 DSH/pi-ai 的思考强度键。
const LEVEL_EFFORTS = { 1: 'minimal', 2: 'low', 3: 'medium', 4: 'high', 5: 'max' }

/**
 * 把最近一次上游 model_catalog 归一化目录里没有手写定义的可见模型补成描述行。
 * 规则与上面的静态行保持一致；缺思考档位或解析不了的模型跳过，不猜测能力。
 */
function rowFromCatalog(model) {
  if (!model || typeof model.id !== 'string' || !model.id || model.visible !== true) return null
  const thinking = model.thinking
  if (!thinking || thinking.supported !== true) return null
  const levels = {}
  for (const item of Array.isArray(thinking.levels) ? thinking.levels : []) {
    const match = /^level_([1-5])$/.exec(String(item?.value ?? ''))
    if (!match) continue
    const key = LEVEL_EFFORTS[Number(match[1])]
    if (key) levels[key] = Number(match[1])
  }
  if (Object.keys(levels).length === 0) return null
  const name = typeof model.label === 'string' && model.label.trim() ? model.label.trim() : model.id
  const contextWindow = Number.isFinite(model.contextWindow) && model.contextWindow > 0 ? model.contextWindow : 1000000
  const maxTokens = Number.isFinite(model.maxTokens) && model.maxTokens > 0 ? model.maxTokens : 100000
  return [model.id, name, thinking.canDisable === true, levels, model.vision === true, contextWindow, maxTokens]
}

/** 用户手改的容量只接受正整数；其它值当作没填，回落到默认值。 */
function overrideValue(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : undefined
}

function describeModel([id, name, disable, levels, vision, contextWindow = 1000000, maxTokens = 100000], baseUrl, override) {
  const contextLimit = overrideValue(override?.contextWindow) ?? contextWindow
  const outputLimit = overrideValue(override?.maxTokens) ?? maxTokens
  return {
    id, name, provider: ROUTE, baseUrl, api: 'openai-completions',
    input: vision ? ['text', 'image'] : ['text'], contextWindow: contextLimit, maxTokens: outputLimit,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    compat: { supportsDeveloperRole: false, supportsStore: false, supportsReasoningEffort: true,
      thinkingFormat: 'openai', maxTokensField: 'max_tokens' },
    reasoning: true,
    thinkingLevelMap: { off: disable ? 'off' : null,
      ...Object.fromEntries(EFFORTS.map(key => [key, levels[key] ? `level_${levels[key]}` : null])) },
  }
}

/**
 * 构建模型列表。
 *
 * `enabled` 是「设置 › 小浣熊」里勾选并保存的 id 数组；null / 空数组表示不限制
 * （全开），这样清空勾选也不会把自己锁死在无模型可用。
 * `discovered` 是状态页从上游拉到的归一化模型目录：静态清单里没有的可见模型
 * 会按其能力补进来，避免上游新上架后勾选保存了却在模型选择栏里消失。
 * `overrides` 是「设置 › 小浣熊 → 模型管理」里手写的容量（模型 id →
 * `{ contextWindow?, maxTokens? }`），优先级高于清单与上游目录。
 */
export function createModels(enabled, baseUrl = BASE, discovered = [], overrides = {}) {
  const known = new Set(catalog.map(([id]) => id))
  const rows = [...catalog]
  for (const model of Array.isArray(discovered) ? discovered : []) {
    const row = rowFromCatalog(model)
    if (!row || known.has(row[0])) continue
    known.add(row[0])
    rows.push(row)
  }
  const allow = Array.isArray(enabled) && enabled.length > 0 ? new Set(enabled) : null
  const selected = allow === null ? rows : rows.filter(([id]) => allow.has(id))
  const limits = overrides && typeof overrides === 'object' && !Array.isArray(overrides) ? overrides : {}
  return selected.map(row => describeModel(row, baseUrl, limits[row[0]]))
}

// Only migrate the channel preference. Never translate an explicit stale choice.
export function defaultFor(model, preference) {
  const fallback = { minimal: 'low', low: 'minimal', medium: 'high', high: 'max', xhigh: 'max' }
  const map = model.thinkingLevelMap
  const id = map[preference] ? preference : fallback[preference]
  if (map[id]) return id
  // 动态补进来的模型可能没有常写的邻近档位；退到最近的可选档位，仍不选 off。
  const order = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']
  const available = order.filter(key => map[key])
  if (available.length === 0) throw new Error(`无可用默认档位：${model.id}`)
  const target = order.indexOf(preference)
  available.sort((a, b) => Math.abs(order.indexOf(a) - target) - Math.abs(order.indexOf(b) - target))
  return available[0]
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
