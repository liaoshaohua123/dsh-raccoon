import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Socket } from 'node:net'

// Isolated Node test process. Block socket creation even if SDK fetch selection changes.
Socket.prototype.connect = () => { throw new Error('Network disabled for offline tests') }

const LEVEL_LABELS = { off: 'Off', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh', max: 'Max' }
// Mirrors the upstream model_catalog shape: nine visible models plus hidden routes.
const spec = [
  ['sn-sensenova-6-9-flash', 'SenseNova-6.9-Flash', { off: true, levels: { low: 1, high: 3, max: 5 }, vision: true }],
  ['sn-sensenova-6-8-flash-lite', 'SenseNova-6.8-Flash-Lite', { off: true, levels: { minimal: 1, low: 2, high: 4, max: 5 }, vision: true, contextWindow: 262144, maxTokens: 65536 }],
  ['sn-deepseek-v4-1-flash-1017', 'DeepSeek-V4.1-Flash-1017', { off: true, levels: { minimal: 1, medium: 3, max: 5 }, vision: true }],
  ['sn-deepseek-v4-1-flash-1214', 'DeepSeek-V4.1-Flash-1214', { off: true, levels: { minimal: 1, medium: 3, max: 5 }, vision: true }],
  ['sn-qwen4-max', 'Qwen4-Max', { off: true, levels: { minimal: 1, medium: 3, max: 5 } }],
  ['sn-minimax-m4', 'MiniMax-M4', { levels: { minimal: 1, low: 2, medium: 3, high: 4, max: 5 }, maxTokens: 262144 }],
  ['sn-glm-5-4', 'GLM-5.4', { levels: { minimal: 1, medium: 3, max: 5 } }],
  ['sn-glm-5-3-flash', 'GLM-5.3-Flash', { levels: { minimal: 1, medium: 3, max: 5 } }],
  ['sn-kimi-k3-1-pro', 'Kimi-K3.1-Pro', { levels: { minimal: 1, medium: 3, max: 5 }, vision: true }],
  ['raccoon-8c4485', 'Raccoon internal', { visible: false, levels: { minimal: 1, medium: 3, max: 5 } }],
  ['raccoon-19b265', 'Raccoon no-thinking', { visible: false, levels: {} }],
]
function catalogFixture() {
  return { code: 0, message: 'success', data: { categories: [{ type: 'chat', default_model: 'raccoon-8c4485', models: spec.map(([id, label, o]) => ({
    name: id, model_name: id, description: label, visible: o.visible !== false,
    tags: o.vision ? ['general', 'vision'] : ['general'],
    params: {
      context_window: o.contextWindow ?? 1000000,
      max_tokens: o.maxTokens ?? 100000,
      raccoon_thinking: {
        supported: true, managed: true,
        can_disable: o.off === true,
        default_level: o.off ? 'off' : 'level_1',
        display_levels: Object.entries(o.levels).map(([key, n]) => ({ value: `level_${n}`, label: LEVEL_LABELS[key] })),
      },
    },
  })) }] } }
}
const catalogRequests = []
let catalogFailure = false
const requests = []
globalThis.fetch = async (url, init) => {
  const href = String(url)
  if (href.endsWith('/model_catalog')) {
    catalogRequests.push({ url: href, headers: new Headers(init.headers) })
    if (catalogFailure) return new Response('{"code":500}', { status: 500 })
    return new Response(JSON.stringify(catalogFixture()), { headers: { 'content-type': 'application/json' } })
  }
  const body = JSON.parse(init.body)
  requests.push({ url: String(url), body, headers: new Headers(init.headers) })
  const tool = body.tools?.[0]?.function?.name
  if (tool === 'simulate_abort_499') return new Response(JSON.stringify({ code: 999990, message: 'client has aborted request', param: null, type: 'invalid_request_error' }), { status: 499, headers: { 'content-type': 'application/json' } })
  if (tool === 'simulate_failure') return new Response('data: {"error":{"message":"mock-error","code":"invalid_request"}}\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
  const frames = tool && body.messages.at(-1)?.role !== 'tool' ? [
    { delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: tool, arguments: '{"n":' } }] } },
    { delta: { tool_calls: [{ index: 0, function: { arguments: '2}' } }] }, finish_reason: 'tool_calls' },
  ] : [
    { delta: { role: 'assistant', ...(body.raccoon_thinking_level === 'off' ? {} : { reasoning_content: 'mock' }) } },
    { delta: { content: 'OK' }, finish_reason: 'stop' },
  ]
  const sse = frames.map(frame => 'data: ' + JSON.stringify({ id: 'offline', object: 'chat.completion.chunk',
    model: body.model, choices: [{ index: 0, finish_reason: null, ...frame }] }) + '\n\n').join('')
  const tokens = body.raccoon_thinking_level === 'off' ? 0 : 7
  const usage = body.max_tokens === 257 ? 'data: ' + JSON.stringify({ choices: [], usage: {
    prompt_tokens: 30, completion_tokens: 12, completion_tokens_details: { reasoning_tokens: tokens },
  } }) + '\n\n' : ''
  return new Response(sse + usage + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
}

const { apply, Config, name } = await import('../index.js')
const { translate, createModels, normalizeCatalog } = await import('../models.js')
const provider = 'raccoon-test'
const root = path => new URL('../' + path, import.meta.url)
const read = path => readFileSync(root(path), 'utf8')
const host = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'))
const loadHost = id => import(pathToFileURL(host.resolve(id)).href)
const { Context } = await loadHost('@deepseek-ai/cordis')
const { LlmRuntime, markAgentLoopRequest } = await loadHost('@deepseek-ai/dsh-llm')
const [row] = host('yaml').parse(read('cordis.patch.yml'))[0].insert
function mount(config = row.config, key = 'dummy', overrides = {}) {
  let adapter
  const ctx = {
    get: () => undefined,
    on() {},
    effect: register => register(),
    credentials: {
      async readRecord() { return undefined },
      async resolve(ref) { assert.equal(ref, 'RACCOON_TOKEN'); return key ? { value: key } : undefined },
    },
    llm: { registerAdapter(ids, a) { assert.deepEqual(ids, [provider]); assert.ok(!adapter); adapter = a } },
    ...overrides,
  }
  apply(ctx, Config(config))
  return adapter
}
const adapter = mount({ ...row.config, diagnostics: false })
const levels = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const three = { minimal: 1, medium: 3, max: 5 }
const toggle = { off: 0, ...three }
const expected = Object.fromEntries(spec.filter(([, , o]) => o.visible !== false)
  .map(([id, , o]) => [id, { ...(o.off ? { off: 0 } : {}), ...o.levels }]))
async function call(model, reasoningEffort, extra = {}, instance = adapter) {
  const prepared = await instance.prepareCall(provider, model)
  const chunks = []
  const options = { provider, model, reasoningEffort, maxTokens: 256,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'offline' }] }], ...extra }
  for await (const c of prepared.stream(options)) chunks.push(c)
  return chunks
}
test('chat uses only the manually selected local credential and can switch back', async () => {
  let selection
  const credentials = {
    async readRecord(key) { assert.equal(key, 'raccoon-thinking-adapter/accounts-v1'); return selection },
    async resolve(ref) { assert.equal(ref, 'RACCOON_TOKEN'); return { value: 'legacy-fixture' } },
  }
  const instance = mount({ ...row.config, diagnostics: false }, undefined, { credentials })
  const model = Object.keys(expected)[0]
  const send = async expectedKey => {
    await call(model, 'high', {}, instance)
    assert.equal(requests.at(-1).headers.get('authorization'), `Bearer ${expectedKey}`)
  }
  await send('legacy-fixture')
  const payload = { version: 1, active: 'selected', accounts: [{ id: 'selected', token: 'second-fixture' }] }
  selection = { kind: 'grant', payload }
  await send('second-fixture')
  selection = { kind: 'grant', payload: { ...payload, active: null } }
  const beforeLogoutCheck = requests.length
  assert.deepEqual(await instance.listModels(provider), [])
  assert.equal(requests.length, beforeLogoutCheck, 'explicit logout must not fall back to RACCOON_TOKEN')
  selection = { kind: 'grant', payload: { ...payload, active: 'missing' } }
  assert.deepEqual(await instance.listModels(provider), [])
  selection = { kind: 'grant', payload: { ...payload, active: 'legacy' } }
  await send('legacy-fixture')
})
test('catalog multiplier badges match exact model IDs without changing request metadata', async () => {
  const ids = Object.keys(expected)
  const config = { ...row.config, diagnostics: false, enabledModels: [ids[0], ids[1]] }
  const badge = { text: '×0.5', tone: 'success' }
  let available = true
  const instance = mount(config, 'dummy', {
    get: service => service === 'raccoonModelPricing' ? {
      selectorBadges: async () => {
        if (!available) throw new Error('pricing unavailable')
        return new Map([[ids[0], badge], [ids[2], badge]])
      },
    } : undefined,
  })
  const base = await mount(config).listModels(provider)
  assert.deepEqual(await instance.listModels(provider), [{ ...base[0], badge }, base[1]])
  assert.equal((await instance.resolveModel(provider, ids[0])).badge, undefined)
  available = false
  assert.deepEqual(await instance.listModels(provider), base)
})

test('bundle, configuration, localized display and isolated registration', async () => {
  const pkg = JSON.parse(read('package.json'))
  assert.equal(pkg.name, row.name); assert.equal(row.id, name)
  for (const lang of ['en', 'zh']) {
    const { meta } = JSON.parse(read(`locale/${lang}.json`)); assert.ok(meta.title && meta.description)
  }
  assert.ok(read(pkg.exports['./icon']).length < 256 * 1024)
  assert.throws(() => Config({ defaultEffort: 'bogus' }))
  const label = JSON.parse(read('locale/zh.json')).meta.title
  assert.equal(label, '商汤小浣熊')
  assert.deepEqual(adapter.providerInfo(provider), { id: 'raccoon-test', name: label })
  const policy = adapter.providerRetryPolicy(provider)
  assert.equal(policy.maxRetries, 2)
  assert.deepEqual(policy.retryableCodes, ['TRANSPORT'])
  const models = await adapter.listModels(provider)
  assert.deepEqual([...new Set(models.map(m => m.provider))], ['raccoon-test'])
  assert.deepEqual(models.map(m => m.id).sort(), Object.keys(expected).sort())
  assert.equal(models.filter(m => m.inputModalities.includes('image')).length, 5)
})
for (const [model, wire] of Object.entries(expected)) {
  test(model + ' — full level matrix, defaults and SSE', async () => {
    const info = await adapter.resolveModel(provider, model)
    const selected = wire.medium ? 'medium' : 'high'
    assert.equal(info.reasoning.defaultEffort, selected)
    assert.deepEqual((await adapter.prepareCall(provider, model)).model.reasoning, info.reasoning)
    const visible = Object.keys(wire)
    assert.equal(new Set(Object.values(wire)).size, visible.length)
    assert.deepEqual(info.reasoning.efforts.map(e => e.id), visible)
    assert.deepEqual(info.reasoning.efforts.map(e => e.name.toLowerCase()), visible)
    for (const effort of [undefined, ...visible]) {
      const before = requests.length
      const chunks = await call(model, effort)
      assert.equal(chunks.at(-1)?.reason?.kind, 'stop', JSON.stringify(chunks.at(-1)?.reason))
      assert.equal(requests.length, before + 1)
      const { url, body, headers } = requests.at(-1)
      assert.equal(url, 'https://xiaohuanxiong.com/api/web/llm/v2/chat/completions')
      assert.equal(headers.get('authorization'), 'Bearer dummy')
      assert.equal(headers.get('x-client-platform'), 'desktop-windows')
      assert.equal(body.max_tokens, 256); assert.equal(body.stream, true); assert.equal(body.model, model)
      assert.ok(!('reasoning_effort' in body))
      assert.equal(body.raccoon_thinking_level, effort === 'off' ? 'off' : 'level_' + wire[effort ?? selected])
      assert.equal(chunks.some(c => c.type === 'reasoning-delta'), effort !== 'off')
      assert.ok(chunks.some(c => c.type === 'text-delta' && c.text === 'OK'))
    }
    for (const invalid of ['off', ...levels].filter(key => !(key in wire))) {
      const before = requests.length
      await assert.rejects(call(model, invalid), { code: 'UNSUPPORTED_REASONING_EFFORT' })
      assert.equal(requests.length, before)
    }
  })
}
test('custom default, missing credential, unknown model', async () => {
  await call('sn-glm-5-4', undefined, {}, mount({ defaultEffort: 'max', diagnostics: false }))
  assert.equal(requests.at(-1).body.raccoon_thinking_level, 'level_5')
  const before = requests.length
  const missing = mount({}, '')
  assert.deepEqual(await missing.listModels(provider), [])
  await assert.rejects(call('sn-glm-5-4', undefined, {}, missing), { code: 'MISSING_CREDENTIAL' })
  await assert.rejects(call('absent'), { code: 'UNKNOWN_MODEL' })
  assert.equal(requests.length, before)
})
test('all six older preference values resolve to native, non-off defaults; direct calls agree', async () => {
  for (const defaultEffort of levels) {
    const a = mount({ defaultEffort, diagnostics: false })
    for (const [model, wire] of Object.entries(expected)) {
      const id = (await a.resolveModel(provider, model)).reasoning.defaultEffort
      assert.ok(id in wire && id !== 'off')
      if (defaultEffort in wire) assert.equal(id, defaultEffort)
      const before = requests.length
      for await (const c of a.stream({ provider, model, messages: [{ role: 'user', content: [{ type: 'text', text: 'test' }] }] })) {
        if (c.type === 'finish') assert.equal(c.reason.kind, 'stop')
      }
      assert.equal(requests.length, before + 1)
      assert.equal(requests.at(-1).body.raccoon_thinking_level, `level_${wire[id]}`)
    }
  }
})
test('concurrent diagnostics: exact fields, missing vs zero tokens, bounded to 100, no text or secrets', async () => {
  let close, saved, done = false
  const unit = {
    async loadAll() { return { global: Array(100).fill({ prior: true }) } },
    async setGlobal(value) { saved = structuredClone(value) },
    async close() { done = true },
  }
  const a = mount(row.config, 'only-for-fixture', {
    effect(register) { close = register() },
    get(key) { if (key === 'storage') return { backend: { get: () => ({ kv: { open: async () => unit } }) } } },
  })
  const model = 'sn-deepseek-v4-1-flash-1214'
  await Promise.all([call(model, 'off', {maxTokens:257}, a), call(model, 'max', {maxTokens:257}, a), call(model, 'medium', {}, a)])
  await close()
  assert.ok(done); assert.equal(saved.length, 100)
  const latest = saved.slice(-3)
  const records = Object.fromEntries(latest.map(r => [r.effort, r]))
  assert.equal(records.off.reasoningTokens, 0); assert.equal(records.off.reasoningBlocks, 0)
  assert.equal(records.max.reasoningTokens, 7); assert.equal(records.max.reasoningChars, 4)
  assert.equal(records.medium.reasoningTokens, null); assert.equal(records.medium.reasoningBlocks, 1)
  for (const rec of latest) {
    assert.deepEqual(Object.keys(rec).sort(), ['effort','model','reasoningBlocks','reasoningChars','reasoningTokens','status','time','wire'])
    assert.equal(rec.status, 'completed'); assert.equal(rec.model, model)
    assert.equal(rec.wire, rec.effort === 'off' ? 'off' : `level_${toggle[rec.effort]}`)
  }
  assert.doesNotMatch(JSON.stringify(latest), /mock|offline|only-for-fixture|Bearer|OK/)
})
test('turning diagnostics off avoids storage; storage errors do not interrupt a reply', async () => {
  for (const diagnostics of [false, true]) {
    let writes = 0, warnings = 0, close
    const a = mount({ diagnostics }, 'dummy', {
      effect(register) { close = register() }, logger: { warn() { warnings++ } },
      get(key) { if (key === 'storage') { writes++; throw new Error('fixture') } },
    })
    const chunks = await call('sn-glm-5-4', 'max', {}, a)
    assert.equal(chunks.at(-1).reason.kind, 'stop'); await close?.()
    assert.equal(writes, Number(diagnostics)); assert.equal(warnings, Number(diagnostics))
  }
})
test('tool schema and split tool-call deltas', async () => {
  const chunks = await call('sn-qwen4-max', 'max', { tools: [{ name: 'example', description: 'fixture',
    parameters: { type: 'object', properties: { n: { type: 'integer' } } } }] })
  assert.equal(requests.at(-1).body.tools[0].function.name, 'example')
  assert.equal(chunks.at(-1).reason.kind, 'tool-calls')
  const block = chunks.find(c => c.type === 'block-end' && c.block.type === 'tool-call').block
  assert.equal(block.name, 'example'); assert.deepEqual(JSON.parse(block.arguments), { n: 2 })
})
test('HTTP 200 with an embedded SSE error is not success', async () => {
  const before = requests.length
  const chunks = await call('sn-glm-5-4', 'max', { tools: [{ name: 'simulate_failure', description: 'fixture', parameters: { type: 'object' } }] })
  assert.equal(chunks.at(-1).reason.kind, 'error'); assert.equal(chunks.at(-1).reason.failure.code, 'PI_AI_ERROR')
  assert.match(chunks.at(-1).reason.failure.message, /mock-error/); assert.equal(requests.length, before + 1)
})
test('xiaohuanxiong 499 abort becomes a retryable TRANSPORT failure; nothing else is retagged', async () => {
  const before = requests.length
  const chunks = await call('sn-glm-5-4', 'max', { tools: [{ name: 'simulate_abort_499', description: 'fixture', parameters: { type: 'object' } }] })
  assert.equal(requests.length, before + 1)
  const reason = chunks.at(-1).reason
  assert.equal(reason.kind, 'error')
  assert.equal(reason.failure.code, 'TRANSPORT')
  assert.equal(reason.failure.status, 499)
  assert.match(reason.failure.message, /^upstream connection aborted \(HTTP 499, code 999990\)/)
  assert.doesNotMatch(reason.failure.message, /invalid_request/i)
})
test('499 rewrite only applies to an empty-output terminal error', async () => {
  const { rewriteUpstreamAbortEvent } = await import('../diagnostics.js')
  const text = '499: {"code":999990,"message":"client has aborted request","param":null,"type":"invalid_request_error"}'
  const error = { stopReason: 'error', errorMessage: text, content: [], usage: { output: 0 } }
  const event = { type: 'error', error }
  const out = rewriteUpstreamAbortEvent(event)
  assert.notEqual(out, event)
  assert.match(out.error.errorMessage, /^upstream connection aborted \(HTTP 499, code 999990\)/)
  assert.doesNotMatch(out.error.errorMessage, /invalid_request/i)
  const partial = { type: 'error', error: { ...error, content: [{ type: 'text', text: 'partial' }] } }
  assert.equal(rewriteUpstreamAbortEvent(partial), partial)
  const tokens = { type: 'error', error: { ...error, usage: { output: 3 } } }
  assert.equal(rewriteUpstreamAbortEvent(tokens), tokens)
  const other = { type: 'error', error: { ...error, errorMessage: '400: {"type":"invalid_request_error","message":"bad param"}' } }
  assert.equal(rewriteUpstreamAbortEvent(other), other)
})
test('upstream origin must be https except loopback', async () => {
  const { resolveBaseUrl } = await import('../models.js')
  assert.equal(resolveBaseUrl('https://mirror.example.com/'), 'https://mirror.example.com/api/web/llm/v2')
  assert.equal(resolveBaseUrl('http://127.0.0.1:8080'), 'http://127.0.0.1:8080/api/web/llm/v2')
  assert.equal(resolveBaseUrl('http://localhost:8080'), 'http://localhost:8080/api/web/llm/v2')
  assert.equal(resolveBaseUrl('http://[::1]:8080'), 'http://[::1]:8080/api/web/llm/v2')
  assert.throws(() => resolveBaseUrl('http://mirror.example.com'))
  assert.throws(() => resolveBaseUrl('ftp://mirror.example.com'))
  assert.throws(() => resolveBaseUrl('not a url'))
})
test('reject wrong route and invalid level; keep original payload immutable', () => {
  const rows = normalizeCatalog(catalogFixture().data)
  const model = createModels(rows)[0]
  const body = Object.freeze({ model: model.id, reasoning_effort: 'level_5', tools: [] })
  assert.throws(() => translate(body, { ...model, provider: 'raccoon' }))
  assert.throws(() => translate({ ...body, reasoning_effort: 'level_2' }, model))
  assert.deepEqual(translate(body, model), { model: model.id, raccoon_thinking_level: 'level_5', tools: [] })
})
test('model catalog comes from the upstream model_catalog endpoint (same source as the settings list)', async () => {
  const events = []
  const a = mount({ ...row.config, diagnostics: false }, 'dummy', { emit: event => events.push(event) })
  const list = await a.listModels(provider)
  assert.deepEqual(list.map(m => m.id).sort(), Object.keys(expected).sort())
  assert.deepEqual(list.map(m => m.name).sort(), spec.filter(([, , o]) => o.visible !== false).map(([, label]) => label).sort())
  assert.ok(events.includes('llm/models-updated'))
  const last = catalogRequests.at(-1)
  assert.equal(last.url, 'https://xiaohuanxiong.com/api/web/llm/v2/model_catalog')
  assert.equal(last.headers.get('authorization'), 'Bearer dummy')
  assert.equal(last.headers.get('x-client-platform'), 'desktop-windows')
  assert.equal(last.headers.get('x-client-version'), 'v1.0.35')
  // 隐藏模型不能进入选择器（勾选了也忽略）；勾选的都不存在时退回可见模型。
  const hidden = mount({ ...row.config, diagnostics: false, enabledModels: ['raccoon-8c4485'] })
  assert.deepEqual((await hidden.listModels(provider)).map(m => m.id).sort(), Object.keys(expected).sort())
  const mixed = mount({ ...row.config, diagnostics: false, enabledModels: ['raccoon-8c4485', 'sn-glm-5-4'] })
  assert.deepEqual((await mixed.listModels(provider)).map(m => m.id), ['sn-glm-5-4'])
  const stale = mount({ ...row.config, diagnostics: false, enabledModels: ['gone-model'] })
  assert.deepEqual((await stale.listModels(provider)).map(m => m.id).sort(), Object.keys(expected).sort())
})
test('models without published thinking levels get no reasoning control and no thinking field', async () => {
  const rows = normalizeCatalog({ categories: [{ type: 'chat', models: [{
    name: 'sn-text-only', description: 'Text Only', visible: true, tags: [],
    params: { context_window: 128000, max_tokens: 8192, raccoon_thinking: { supported: true, display_levels: [] } },
  }] }] })
  const plain = createModels(rows)[0]
  assert.equal(plain.reasoning, false)
  assert.equal(plain.thinkingLevelMap, undefined)
  assert.deepEqual(translate({ model: plain.id, tools: [] }, plain), { model: plain.id, tools: [] })
  assert.throws(() => translate({ model: plain.id, reasoning_effort: 'level_5' }, plain))
})
test('a failed catalog read yields no models instead of a stale static list', async () => {
  catalogFailure = true
  try {
    const a = mount({ ...row.config, diagnostics: false })
    assert.deepEqual(await a.listModels(provider), [])
    catalogFailure = false
    const b = mount({ ...row.config, diagnostics: false })
    assert.deepEqual((await b.listModels(provider)).map(m => m.id).sort(), Object.keys(expected).sort())
  } finally {
    catalogFailure = false
  }
})
const systems = body => body.messages.filter(message => message.role === 'system')
test('caller system passes through unchanged', async () => {
  await call('sn-glm-5-4', 'max')
  assert.equal(systems(requests.at(-1).body).length, 0)
  // A one-shot caller keeps its own system text, byte for byte.
  await call('sn-glm-5-4', 'max', { system: 'caller prompt' })
  const [merged] = systems(requests.at(-1).body)
  assert.equal(systems(requests.at(-1).body).length, 1)
  assert.equal(merged.content, 'caller prompt')
  // Auxiliary purposes get the same passthrough.
  await call('sn-glm-5-4', 'max', { purpose: 'session-title' })
  assert.equal(systems(requests.at(-1).body).length, 0)
  await call('sn-glm-5-4', 'max', { purpose: 'compaction' })
  assert.equal(systems(requests.at(-1).body).length, 0)
})

const sessionA = 'ac58f53c-1f5c-48a8-a665-c80f55c8abc0'
const sessionB = 'b9011721-eb15-488e-b222-07789ebfc6a2'
const user = { id: 'user-1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'fixture' }] }
const model = 'sn-glm-5-4'
const assistantToolCall = { id: 'assistant-1', role: 'assistant', source: { kind: 'model', provider, model },
  content: [{ type: 'tool-call', id: 'call_1', name: 'example', arguments: '{"n":2}' }] }
const toolResult = { id: 'tool-1', role: 'tool', source: { kind: 'tool', callId: 'call_1' }, toolCallId: 'call_1',
  content: [{ type: 'text', text: 'tool finished' }] }
const exampleTool = { name: 'example', description: 'fixture', parameters: { type: 'object' } }

function hostFixture(config = {}, services = {}) {
  const ctx = new Context()
  const llm = new LlmRuntime(ctx)
  apply({ on: ctx.on.bind(ctx), llm, get: key => services[key],
    credentials: { async readRecord() { return undefined }, async resolve() { return { value: 'dummy' } } },
  }, Config({ diagnostics: false, ...config }))

  return {
    llm,
    async stream({ session = sessionA, signal = new AbortController().signal, marked = true,
      messages = [user], maxTokens = 256, ...extra } = {}) {
      const prepared = await llm.prepareCall({ provider, model, reasoningEffort: 'max', maxTokens }, signal)
      const options = Object.freeze({ ...prepared.config, messages, sessionId: `session-${session}`, signal, ...extra })
      const chunks = []
      for await (const chunk of prepared.stream(marked ? markAgentLoopRequest(options) : options)) chunks.push(chunk)
      return chunks
    },
  }
}

const groupOf = ({ headers }) => ({ session: headers.get('X-Raccoon-Session-ID'), turn: headers.get('X-Raccoon-Turn-ID') })
const uuidV7 = /^[\da-f]{8}-[\da-f]{4}-7[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i

test('official grouping headers: tool steps and retries share a turn; new turns stay in the same dialog', async () => {
  const { stream } = hostFixture()
  const signal = new AbortController().signal
  const tools = [exampleTool]
  const start = requests.length
  assert.equal((await stream({ signal, tools })).at(-1).reason.kind, 'tool-calls')
  assert.equal((await stream({ signal, tools, messages: [user, assistantToolCall, toolResult] })).at(-1).reason.kind, 'stop')
  assert.equal((await stream({ signal, tools })).at(-1).reason.kind, 'tool-calls')
  assert.equal((await stream()).at(-1).reason.kind, 'stop')
  const calls = requests.slice(start)
  assert.equal(calls.length, 4)
  const first = groupOf(calls[0])
  assert.match(first.session, uuidV7)
  assert.notEqual(first.session, sessionA)
  assert.match(first.turn, uuidV7)
  assert.deepEqual(groupOf(calls[1]), first)
  assert.deepEqual(groupOf(calls[2]), first)
  assert.equal(groupOf(calls[3]).session, first.session)
  assert.notEqual(groupOf(calls[3]).turn, first.turn)
  // A restart (fresh fixture) derives the same grouping id for the same DSH session.
  await hostFixture().stream()
  assert.equal(groupOf(requests.at(-1)).session, first.session)
  assert.equal(calls[1].body.messages.at(-1).role, 'tool')
  for (const call of calls) {
    assert.equal(call.headers.get('authorization'), 'Bearer dummy')
    assert.equal(call.headers.get('x-client-platform'), 'desktop-windows')
    assert.equal(call.body.raccoon_thinking_level, 'level_5')
  }
})

test('concurrent dialogs are isolated; only marked agent-loop requests are grouped', async () => {
  const { stream } = hostFixture()
  const signal = new AbortController().signal
  const start = requests.length
  const results = await Promise.all([
    stream({ signal, maxTokens: 261 }),
    stream({ session: sessionB, maxTokens: 262 }),
    stream({ signal, purpose: 'session-title', marked: false, maxTokens: 263 }),
    stream({ signal, purpose: 'compaction', maxTokens: 264 }),
    stream({ signal, marked: false, maxTokens: 265 }),
    stream({ signal, session: 'unknown-id', maxTokens: 266 }),
    hostFixture({ groupUsage: false }).stream({ signal, maxTokens: 267 }),
  ])
  assert.ok(results.every(chunks => chunks.at(-1)?.reason?.kind === 'stop'))
  const calls = requests.slice(start)
  assert.equal(calls.length, 7)
  const byCap = Object.fromEntries(calls.map(call => [call.body.max_tokens, groupOf(call)]))
  const sessionAGroup = byCap[261].session
  const sessionBGroup = byCap[262].session
  assert.match(sessionAGroup, uuidV7)
  assert.notEqual(sessionAGroup, sessionA)
  assert.match(sessionBGroup, uuidV7)
  assert.notEqual(sessionBGroup, sessionB)
  assert.notEqual(sessionAGroup, sessionBGroup)
  assert.match(byCap[261].turn, uuidV7)
  assert.match(byCap[262].turn, uuidV7)
  for (const cap of [263, 264, 265, 266, 267]) assert.deepEqual(byCap[cap], { session: null, turn: null })
})

test('config exposes only the supported settings keys', () => {
  const config = Config({})
  assert.deepEqual(Object.keys(config).sort(),
    ['apiOrigin', 'defaultEffort', 'diagnostics', 'enabledModels', 'groupUsage'])
})
