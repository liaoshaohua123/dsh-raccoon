import { PiAiAdapter, LlmError, credentialRef, resolveImageAttachmentAccess, resolveRetryPolicy, completions } from './runtime.js'
import { DISPLAY, ROUTE, createModels, defaultFor, resolveBaseUrl, translate } from './models.js'
import { createRecorder, protocol } from './diagnostics.js'
import { installUsageGrouping } from './grouping.js'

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

/** 稳定指纹：目录变化时才换 profile，避免每次列模型都重建。 */
function catalogKey(models) {
  return JSON.stringify(models.map(model => [model.id, model.name, model.input, model.contextWindow,
    model.maxTokens, model.thinkingLevelMap]))
}

// DSH validates against both the catalog and the prepared call. Both must agree,
// including for models that have no Medium. Preserve the parent's captured stream.
class RaccoonAdapter extends PiAiAdapter {
  constructor(options, state, readBadges) {
    super(options)
    this.state = state
    this.readBadges = readBadges
  }
  async syncCatalog() {
    return typeof this.state.sync === 'function' ? this.state.sync() : null
  }
  async listModels(provider) {
    const snapshot = provider === ROUTE ? await this.syncCatalog() : null
    const models = await super.listModels(provider)
    if (provider !== ROUTE || models.length === 0) return models
    // Status is an optional companion; catalog failures must not affect routing.
    try {
      const badges = snapshot?.badges instanceof Map ? snapshot.badges : await this.readBadges()
      return badges?.size ? models.map(model => {
        const badge = badges.get(model.id)
        return badge ? { ...model, badge } : model
      }) : models
    } catch {
      return models
    }
  }
  describe(info) {
    return { ...info, reasoning: { ...info.reasoning, defaultEffort: this.state.bundle.defaults.get(info.id) } }
  }
  async resolveModel(...args) {
    if (args[0] === ROUTE) await this.syncCatalog()
    return this.describe(await super.resolveModel(...args))
  }
  async prepareCall(...args) {
    if (args[0] === ROUTE) await this.syncCatalog()
    const prepared = await super.prepareCall(...args)
    const model = this.describe(prepared.model)
    return { model, stream: options => prepared.stream({ ...options,
      reasoningEffort: options.reasoningEffort ?? model.reasoning.defaultEffort }) }
  }
  stream(options) {
    return super.stream({ ...options,
      reasoningEffort: options.reasoningEffort ?? this.state.bundle.defaults.get(options.model) })
  }
}

export function apply(ctx, config) {
  const ref = credentialRef('RACCOON_TOKEN')
  const baseUrl = resolveBaseUrl(config.modelApiOrigin)
  const record = createRecorder(ctx, config.diagnostics !== false)
  const prepareHeaders = config.groupUsage === false ? undefined : installUsageGrouping(ctx, config.syncUsageTitle !== false)
  function buildBundle(discovered) {
    const models = createModels(config.enabledModels ?? [], baseUrl, discovered, config.modelOverrides ?? {})
    const defaults = new Map(models.map(m => [m.id, defaultFor(m, config.defaultEffort ?? 'medium')]))
    const piProvider = {
      id: ROUTE, name: DISPLAY, baseUrl,
      auth: { apiKey: { name: DISPLAY, resolve: async ({ credential }) => ({
        auth: credential?.key ? { apiKey: credential.key } : {}, source: DISPLAY,
      }) } },
      getModels: () => models,
      streamSimple: protocol(completions.streamSimple, (payload, model) => translate(payload, model, baseUrl), record),
      stream: protocol(completions.stream, (payload, model) => translate(payload, model, baseUrl), record),
    }
    const profile = {
      provider: ROUTE, displayName: DISPLAY, api: 'openai-completions', baseURL: baseUrl,
      apiKeyEnv: ref, piProvider,
      headers: { 'X-Client-Platform': 'desktop-windows', 'X-Client-Version': 'v1.0.35' },
      streamIdleTimeoutMs: 300000, maxRequestImageBytes: 20 * 1024 * 1024, maxRequestImages: 50,
      imageOffloadCountQuantum: 10, requestImageBudgetCount: 20, requestImagePixelBudget: 2048 ** 2,
      retryPolicy: resolveRetryPolicy({ mode: 'normal', maxRetries: 2, retryableCodes: ['TRANSPORT'] }, 'raccoon-test'),
      configuredMaxTokens: new Map(models.map(m => [m.id, m.maxTokens])), modelErrors: new Map(),
    }
    return { models, defaults, profiles: new Map([[ROUTE, profile]]) }
  }
  const state = { bundle: buildBundle([]), sync: null }
  // 每次刷新模型列表时读取状态页缓存的账号最新目录；补充上游新增的可见模型。
  state.sync = async () => {
    try {
      const service = ctx.get('raccoonModelPricing')
      if (typeof service?.selectorCatalog !== 'function') return null
      const snapshot = await service.selectorCatalog()
      const discovered = Array.isArray(snapshot?.models) ? snapshot.models : []
      const next = buildBundle(discovered)
      if (catalogKey(next.models) !== catalogKey(state.bundle.models)) state.bundle = next
      return snapshot
    } catch {
      return null
    }
  }
  const adapter = new RaccoonAdapter({
    profiles: () => state.bundle.profiles,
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
    prepareHeaders,
  }, state, () => ctx.get('raccoonModelPricing')?.selectorBadges())
  // The registry ties this handle to the plugin fiber and removes it on unload.
  ctx.llm.registerAdapter([ROUTE], adapter)
}
