// Keep the existing route ID: saved DSH conversations refer to it, not to the label.
export const ROUTE = 'raccoon-test'
export const DISPLAY = '商汤小浣熊'
export const DEFAULT_API_ORIGIN = 'https://xiaohuanxiong.com'
export const API_PATH = '/api/web/llm/v2'
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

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
  // Authorization 里是账号 token。非回环的 http 会让它明文过网，所以只给本机调试/代理留 http。
  if (parsed.protocol === 'http:' && !LOOPBACK_HOSTS.has(parsed.hostname)) {
    throw new Error(`小浣熊适配器地址仅允许 https（本机回环可用 http）：${raw}`)
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}${API_PATH}`
}

// 默认基址；运行时可被 Config.apiOrigin 覆盖（见 index.js）。
export const BASE = `${DEFAULT_API_ORIGIN}${API_PATH}`
export const EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']

/**
 * 归一化上游 model_catalog（`data` 字段）。
 * 与「设置 › 小浣熊 → 模型管理」读的是同一份目录，只保留对话要用的字段。
 */
export function normalizeCatalog(data) {
  const out = []
  const categories = Array.isArray(data?.categories) ? data.categories : []
  for (const category of categories) {
    const list = Array.isArray(category?.models) ? category.models : []
    for (const m of list) {
      if (!m || typeof m !== 'object') continue
      const id = typeof m.name === 'string' ? m.name : (typeof m.model_name === 'string' ? m.model_name : '')
      if (!id) continue
      const params = m.params && typeof m.params === 'object' ? m.params : {}
      const think = params.raccoon_thinking && typeof params.raccoon_thinking === 'object' ? params.raccoon_thinking : null
      const tags = Array.isArray(m.tags) ? m.tags.filter(tag => typeof tag === 'string') : []
      out.push({
        id,
        label: typeof m.description === 'string' && m.description ? m.description : id,
        visible: m.visible !== false,
        vision: tags.includes('vision'),
        contextWindow: Number.isFinite(params.context_window) && params.context_window > 0 ? params.context_window : null,
        maxTokens: Number.isFinite(params.max_tokens) && params.max_tokens > 0 ? params.max_tokens : null,
        thinking: think ? {
          supported: think.supported === true,
          canDisable: think.can_disable === true,
          defaultLevel: typeof think.default_level === 'string' ? think.default_level : '',
          levels: Array.isArray(think.display_levels)
            ? think.display_levels.filter(level => level && typeof level === 'object')
              .map(level => ({
                value: typeof level.value === 'string' ? level.value : '',
                label: typeof level.label === 'string' ? level.label : '',
              }))
            : [],
        } : null,
      })
    }
  }
  return out
}

const LEVEL_LABELS = {
  minimal: 'minimal', low: 'low', medium: 'medium', high: 'high',
  xhigh: 'xhigh', extrahigh: 'xhigh', max: 'max', highest: 'max',
}

/**
 * 上游 thinking.display_levels → pi-ai 的 thinkingLevelMap（未提供的基础档显式置 null）。
 * 上游只发布部分档位与标签，标签就是 DSH 的档位名（Minimal/Low/Medium/High/Max）。
 */
export function thinkingLevelMap(thinking) {
  if (!thinking || thinking.supported !== true) return undefined
  const levels = Array.isArray(thinking.levels) ? thinking.levels : []
  const map = { off: thinking.canDisable === true ? 'off' : null }
  for (const key of EFFORTS) map[key] = null
  for (const level of levels) {
    const label = String(level?.label ?? '').trim().toLowerCase().replace(/[\s_-]+/g, '')
    const value = typeof level?.value === 'string' ? level.value.trim() : ''
    if (value === 'off') { map.off = 'off'; continue }
    const key = LEVEL_LABELS[label]
    if (!key || !/^level_\d+$/.test(value) || map[key] !== null) continue
    map[key] = value
  }
  if (!EFFORTS.some(key => typeof map[key] === 'string' && map[key])) return undefined
  return map
}

/** 上游目录行 → DSH / pi-ai 模型描述。 */
export function modelFromRow(row, baseUrl = BASE) {
  const levels = thinkingLevelMap(row.thinking)
  return {
    id: row.id,
    name: row.label || row.id,
    provider: ROUTE, baseUrl, api: 'openai-completions',
    input: row.vision ? ['text', 'image'] : ['text'],
    contextWindow: Number.isFinite(row.contextWindow) && row.contextWindow > 0 ? row.contextWindow : 1000000,
    maxTokens: Number.isFinite(row.maxTokens) && row.maxTokens > 0 ? row.maxTokens : 100000,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    compat: { supportsDeveloperRole: false, supportsStore: false, supportsReasoningEffort: true,
      thinkingFormat: 'openai', maxTokensField: 'max_tokens' },
    reasoning: levels !== undefined,
    ...(levels ? { thinkingLevelMap: levels } : {}),
  }
}

/**
 * 上游目录行 → 可供 DSH 选择的模型。
 *
 * 只列上游标记为可见的模型（与设置页可勾选范围一致）；隐藏模型（`visible: false`）
 * 是桌面端内部路由，勾选了也忽略。
 * `enabledModels` 为空 = 全部可见模型；非空 = 其中的可见模型。
 * 勾选的模型全部下架或只剩隐藏模型时退回可见模型，避免把自己锁死在无模型可选。
 */
export function createModels(rows, enabled = [], baseUrl = BASE) {
  if (!Array.isArray(rows) || rows.length === 0) return []
  const visible = rows.filter(row => row.visible !== false)
  if (visible.length === 0) return []
  const allow = Array.isArray(enabled) && enabled.length > 0 ? new Set(enabled) : null
  const picked = allow ? visible.filter(row => allow.has(row.id)) : visible
  const chosen = picked.length > 0 ? picked : visible
  const seen = new Set()
  const models = []
  for (const row of chosen) {
    if (!row?.id || seen.has(row.id)) continue
    seen.add(row.id)
    models.push(modelFromRow(row, baseUrl))
  }
  return models
}

// 渠道偏好迁移：仅当缺少对应档位时回落；不作用于会话显式选择。
export function defaultFor(model, preference = 'medium') {
  const map = model?.thinkingLevelMap
  if (!map) return undefined
  const has = key => typeof map[key] === 'string' && map[key].length > 0
  if (has(preference)) return preference
  const fallback = {
    minimal: ['low', 'medium', 'high', 'max', 'minimal'],
    low: ['minimal', 'medium', 'high', 'max', 'low'],
    medium: ['high', 'low', 'minimal', 'max', 'medium'],
    high: ['max', 'medium', 'low', 'minimal', 'high'],
    xhigh: ['max', 'high', 'medium', 'low', 'minimal', 'xhigh'],
    max: ['high', 'medium', 'low', 'minimal', 'max'],
    off: ['minimal', 'low', 'medium', 'high', 'max', 'off'],
  }
  for (const key of [...(fallback[preference] ?? []), ...EFFORTS, 'off']) {
    if (has(key)) return key
  }
  return undefined
}

export function translate(payload, model, baseUrl = BASE) {
  if (model.provider !== ROUTE || model.baseUrl !== baseUrl || payload.model !== model.id) {
    throw new Error('小浣熊渠道与模型不匹配，未发送请求。')
  }
  const { reasoning_effort: level, ...rest } = payload
  // 上游没声明任何思考档位的模型（例如隐藏的内部路由）：不补字段，也不发思考档位。
  if (!model.reasoning || !model.thinkingLevelMap) {
    if (level !== undefined) throw new Error('小浣熊模型未声明思考档位，却收到了 reasoning_effort。')
    return rest
  }
  if (typeof level !== 'string' || !Object.values(model.thinkingLevelMap).includes(level)) {
    throw new Error('小浣熊请求缺少有效的思考档位，请检查 pi-ai 兼容性。')
  }
  return { ...rest, raccoon_thinking_level: level }
}
