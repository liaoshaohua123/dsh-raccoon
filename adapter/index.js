import { PiAiAdapter, LlmError, credentialRef, resolveImageAttachmentAccess, resolveRetryPolicy, completions, z } from './runtime.js'
import { DISPLAY, EFFORTS, ROUTE, createModels, defaultFor, resolveBaseUrl, translate } from './models.js'
import { fetchCatalog } from './catalog.js'
import { createRecorder, protocol } from './diagnostics.js'
import { installUsageGrouping } from './grouping.js'

export const name = 'raccoon-thinking-adapter'
export const inject = ['llm', 'credentials']

// 模型目录与「设置 › 小浣熊 → 模型管理」同源（上游 model_catalog），60 秒内不重复读取。
const CATALOG_TTL_MS = 60000

// Wire contract shared with the Raccoon Settings bundle. The account book is the
// only source: `active: null` means signed out, and the legacy global ref is read
// only while no account book exists yet (pre-migration profiles).
async function resolveAccountToken(credentials, ref) {
  const record = await credentials.readRecord('raccoon-thinking-adapter/accounts-v1')
  if (record === undefined) return (await credentials.resolve(ref))?.value
  const state = record.payload
  if (record.kind !== 'grant' || state?.version !== 1 || !Array.isArray(state.accounts)) return undefined
  // Pre-1.5 books used the literal 'legacy' to mean "the global ref".
  if (state.active === 'legacy') return (await credentials.resolve(ref))?.value
  const value = state.accounts.find(row => row?.id === state.active)?.token
  return typeof value === 'string' && value ? value : undefined
}

export const Config = z.object({
  defaultEffort: z.union(EFFORTS).default('medium'),
  diagnostics: z.boolean().default(true),
  groupUsage: z.boolean().default(true),
  // 「设置 › 小浣熊」勾选并保存的模型 id。空数组 = 不限制（只显示目录里的可见模型）。
  enabledModels: z.array(z.string()).default([]),
  // 上游源站；留空用默认源站，也可用环境变量 RACCOON_API_ORIGIN 覆盖。
  apiOrigin: z.string().default(''),
})

// DSH validates against both the catalog and the prepared call. Both must agree,
// including for models that have no Medium. Preserve the parent's captured stream.
class RaccoonAdapter extends PiAiAdapter {
  constructor(options, defaults, readBadges, catalog) {
    super(options)
    this.defaults = defaults
    this.readBadges = readBadges
    this.catalog = catalog
  }
  async listModels(provider) {
    if (provider === ROUTE) await this.catalog?.refresh().catch(() => {})
    const models = await super.listModels(provider)
    if (provider !== ROUTE || models.length === 0) return models
    // Status is an optional companion; catalog failures must not affect routing.
    try {
      const badges = await this.readBadges()
      return badges?.size ? models.map(model => {
        const badge = badges.get(model.id)
        return badge ? { ...model, badge } : model
      }) : models
    } catch {
      return models
    }
  }
  async resolveModel(...args) {
    if (args[0] === ROUTE) await this.catalog?.ensure().catch(() => {})
    return this.describe(await super.resolveModel(...args))
  }
  async prepareCall(...args) {
    const provider = args[0]
    if (provider === ROUTE) {
      await this.catalog?.ensure().catch(() => {})
      // 目录为空时先走凭据解析：缺凭据报 MISSING_CREDENTIAL，而不是 UNKNOWN_MODEL。
      if (this.catalog?.ids().size === 0) await this.config.resolveApiKey?.(provider, undefined)
    }
    const prepared = await super.prepareCall(...args)
    const model = this.describe(prepared.model)
    return { model, stream: options => prepared.stream({ ...options,
      reasoningEffort: options.reasoningEffort ?? model.reasoning?.defaultEffort }) }
  }
  stream(options) {
    return super.stream({ ...options,
      reasoningEffort: options.reasoningEffort ?? this.defaults.get(options.model) })
  }
  describe(info) {
    // 没有思考档位的模型（reasoning: false）不补 reasoning 字段。
    if (!info.reasoning) return info
    const defaultEffort = this.defaults.get(info.id)
    if (defaultEffort === undefined) return info
    return { ...info, reasoning: { ...info.reasoning, defaultEffort } }
  }
}

export function apply(ctx, config) {
  const ref = credentialRef('RACCOON_TOKEN')
  const baseUrl = resolveBaseUrl(config.apiOrigin)
  const enabledModels = config.enabledModels ?? []
  const preference = config.defaultEffort ?? 'medium'
  const defaults = new Map()
  const record = createRecorder(ctx, config.diagnostics !== false)

  // Source of truth: upstream catalog rows. `models` is derived from them and is
  // what `getModels()` returns on every lookup, so an update reaches both the
  // picker (via llm/models-updated) and the next request without a restart.
  let rows = []
  let models = []
  let tokenSeen
  let fetchedAt = 0
  let pending
  let warned = false
  let profile

  const emitModelsUpdated = () => {
    try {
      if (typeof ctx.emit === 'function') ctx.emit('llm/models-updated', ROUTE)
    } catch {}
  }

  const rebuild = () => {
    const next = createModels(rows, enabledModels, baseUrl)
    models = next
    defaults.clear()
    for (const model of next) {
      const level = defaultFor(model, preference)
      if (level !== undefined) defaults.set(model.id, level)
    }
    profile?.configuredMaxTokens.clear()
    for (const model of next) profile?.configuredMaxTokens.set(model.id, model.maxTokens)
  }

  const listSignature = () => models.map(model => `${model.id}:${model.name}`).join('|')

  // 返回当前目录；同一时刻只跑一次读取。账号切换（token 变化）时旧目录立即作废。
  const refresh = () => {
    if (pending) return pending
    pending = (async () => {
      try {
        const before = listSignature()
        const token = await resolveAccountToken(ctx.credentials, ref)
        if (token !== tokenSeen) {
          tokenSeen = token
          rows = []
          fetchedAt = 0
          rebuild()
        }
        if (fetchedAt > 0 && Date.now() - fetchedAt < CATALOG_TTL_MS) return models
        if (!token) {
          fetchedAt = Date.now()
          rebuild()
        } else {
          try {
            const next = await fetchCatalog(baseUrl, token)
            rows = next
            fetchedAt = Date.now()
            warned = false
            rebuild()
          } catch (error) {
            // 保留上一次成功的目录；失败后同样按 TTL 退避，避免频繁打上游。
            fetchedAt = Date.now()
            if (!warned) {
              warned = true
              try { ctx.logger?.warn?.(`小浣熊模型目录读取失败，暂用上一次成功的目录：${error?.message ?? error}`) } catch {}
            }
          }
        }
        if (listSignature() !== before) emitModelsUpdated()
        return models
      } finally {
        pending = undefined
      }
    })()
    return pending
  }

  // 请求路径不额外等网络：只有目录为空或切换了账号才等一次读取；其余交给 TTL 过期后的后台刷新。
  const ensure = async () => {
    const token = await resolveAccountToken(ctx.credentials, ref)
    if (models.length === 0 || token !== tokenSeen) return refresh()
    void refresh().catch(() => {})
    return models
  }

  const readBadges = () => ctx.get('raccoonModelPricing')?.selectorBadges()
  const piProvider = {
    id: ROUTE, name: DISPLAY, baseUrl,
    auth: { apiKey: { name: DISPLAY, resolve: async ({ credential }) => ({
      auth: credential?.key ? { apiKey: credential.key } : {}, source: DISPLAY,
    }) } },
    getModels: () => models,
    streamSimple: protocol(completions.streamSimple, (payload, model) => translate(payload, model, baseUrl), record),
    stream: protocol(completions.stream, (payload, model) => translate(payload, model, baseUrl), record),
  }
  profile = {
    provider: ROUTE, displayName: DISPLAY, api: 'openai-completions', baseURL: baseUrl,
    apiKeyEnv: ref, piProvider,
    headers: { 'X-Client-Platform': 'desktop-windows', 'X-Client-Version': 'v1.0.35' },
    streamIdleTimeoutMs: 300000, maxRequestImageBytes: 20 * 1024 * 1024, maxRequestImages: 50,
    imageOffloadCountQuantum: 10, requestImageBudgetCount: 20, requestImagePixelBudget: 2048 ** 2,
    retryPolicy: resolveRetryPolicy({ mode: 'normal', maxRetries: 2, retryableCodes: ['TRANSPORT'] }, 'raccoon-test'),
    configuredMaxTokens: new Map(), modelErrors: new Map(),
  }
  const profiles = new Map([[ROUTE, profile]])
  const adapter = new RaccoonAdapter({
    profiles: () => profiles,
    // Explicitly selected local account only; no login files, token cache or account fallback.
    auth: {},
    resolveApiKey: async () => {
      const token = await resolveAccountToken(ctx.credentials, ref)
      if (!token) throw new LlmError('请在 DSH 设置里配置或切换小浣熊账号。', 'MISSING_CREDENTIAL')
      return token
    },
    resolveAttachments: () => ctx.get('attachments'),
    resolveImageAccess: (store, image) => resolveImageAttachmentAccess(store,
      path => ctx.get('fs')?.processPathFromHostPath(path), image),
    prepareHeaders: config.groupUsage === false ? undefined : installUsageGrouping(ctx),
  }, defaults, readBadges, { refresh, ensure, ids: () => new Set(models.map(model => model.id)) })
  // The registry ties this handle to the plugin fiber and removes it on unload.
  ctx.llm.registerAdapter([ROUTE], adapter)
  // 启动即后台读一次目录；失败时等下一次 listModels / 请求路径按 TTL 重试。
  void refresh().catch(() => {})
}
