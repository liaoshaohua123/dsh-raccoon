import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Socket } from 'node:net'

// Isolated Node test process. Block socket creation even if SDK fetch selection changes.
Socket.prototype.connect = () => { throw new Error('Network disabled for offline tests') }
const requests = []
globalThis.fetch = async (url, init) => {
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
const { translate, createModels } = await import('../models.js')
const provider = 'raccoon-test'
const root = path => new URL('../' + path, import.meta.url)
const read = path => readFileSync(root(path), 'utf8')
const host = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'))
const loadHost = id => import(pathToFileURL(host.resolve(id)).href)
const { Context } = await loadHost('@deepseek-ai/cordis')
const { LlmRuntime, markAgentLoopRequest } = await loadHost('@deepseek-ai/dsh-llm')
const { executeSessionTitleLlm } = await loadHost('@deepseek-ai/dsh-session-title-llm')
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
const expected = {
  'sn-sensenova-6-9-flash': { off: 0, low: 1, high: 3, max: 5 },
  'sn-sensenova-6-8-flash-lite': { off: 0, minimal: 1, low: 2, high: 4, max: 5 },
  'sn-deepseek-v4-1-flash-1017': toggle, 'sn-deepseek-v4-1-flash-1214': toggle,
  'sn-qwen4-max': toggle, 'sn-minimax-m4': { minimal: 1, low: 2, medium: 3, high: 4, max: 5 },
  'sn-glm-5-4': three, 'sn-glm-5-3-flash': three, 'sn-kimi-k3-1-pro': three,
  'sn-kimi-k3-2-flash': three,
}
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
test('upstream model catalog additions become selectable in saved and unlimited selections', async () => {
  const future = {
    id: 'sn-future-v9', label: 'Future-V9', visible: true, vision: true,
    contextWindow: 256000, maxTokens: 32000,
    thinking: { supported: true, canDisable: true, levels: [
      { value: 'level_1' }, { value: 'level_2' }, { value: 'level_3' }, { value: 'level_4' }, { value: 'level_5' },
    ] },
  }
  const catalogModels = [
    { ...future, id: 'raccoon-hidden-v1', visible: false },
    future,
    { id: 'sn-no-think', label: 'NoThink', visible: true, thinking: null },
    { ...future, label: 'Duplicate' },
  ]
  const pricing = {
    selectorBadges: async () => new Map(),
    selectorCatalog: async () => ({ badges: new Map(), models: catalogModels }),
  }
  const picked = mount({ ...row.config, diagnostics: false, enabledModels: ['sn-glm-5-4', future.id] }, 'dummy',
    { get: service => service === 'raccoonModelPricing' ? pricing : undefined })
  const models = await picked.listModels(provider)
  assert.deepEqual(models.map(m => m.id).sort(), ['sn-future-v9', 'sn-glm-5-4'])
  assert.equal(models.find(m => m.id === future.id).inputModalities.includes('image'), true)
  assert.equal(models.find(m => m.id === 'sn-glm-5-4').name, 'GLM-5.4')
  const info = await picked.resolveModel(provider, future.id)
  assert.equal(info.context.contextWindow, 256000)
  assert.equal(info.defaultMaxTokens, 32000)
  assert.deepEqual(info.reasoning.efforts.map(e => e.id), ['off', 'minimal', 'low', 'medium', 'high', 'max'])
  const chunks = await call(future.id, 'medium', { maxTokens: 64 }, picked)
  assert.equal(chunks.at(-1)?.reason?.kind, 'stop')
  assert.equal(requests.at(-1).body.raccoon_thinking_level, 'level_3')
  assert.equal(requests.at(-1).body.max_tokens, 64)
  const unlimited = mount({ ...row.config, diagnostics: false, enabledModels: [] }, 'dummy',
    { get: service => service === 'raccoonModelPricing' ? pricing : undefined })
  const allIds = (await unlimited.listModels(provider)).map(m => m.id)
  assert.ok(allIds.includes(future.id))
  assert.ok(!allIds.includes('raccoon-hidden-v1'))
  assert.ok(!allIds.includes('sn-no-think'))
})
test('saved context window and max output overrides reach model metadata and request defaults', async () => {
  const config = {
    ...row.config, diagnostics: false, enabledModels: ['sn-glm-5-4'],
    modelOverrides: { 'sn-glm-5-4': { contextWindow: 256000, maxTokens: 32000 } },
  }
  const instance = mount(config)
  const info = await instance.resolveModel(provider, 'sn-glm-5-4')
  assert.equal(info.context.contextWindow, 256000)
  assert.equal(info.defaultMaxTokens, 32000)
  const chunks = await call('sn-glm-5-4', 'medium', {}, instance)
  assert.equal(chunks.at(-1)?.reason?.kind, 'stop')
  const direct = createModels(['sn-glm-5-4'], undefined, [], {
    'sn-glm-5-4': { contextWindow: 128000, maxTokens: 8192 },
  })
  assert.equal(direct[0].contextWindow, 128000)
  assert.equal(direct[0].maxTokens, 8192)
  const invalid = createModels(['sn-glm-5-4'], undefined, [], {
    'sn-glm-5-4': { contextWindow: 0, maxTokens: -1 },
  })
  assert.equal(invalid[0].contextWindow, 1000000)
  assert.equal(invalid[0].maxTokens, 100000)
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
  assert.equal(models.filter(m => m.inputModalities.includes('image')).length, 6)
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
test('reject wrong route and invalid level; keep original payload immutable', () => {
  const model = createModels()[0]
  const body = Object.freeze({ model: model.id, reasoning_effort: 'level_5', tools: [] })
  assert.throws(() => translate(body, { ...model, provider: 'raccoon' }))
  assert.throws(() => translate({ ...body, reasoning_effort: 'level_2' }, model))
  assert.deepEqual(translate(body, model), { model: model.id, raccoon_thinking_level: 'level_5', tools: [] })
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
const titleOf = ({ headers }) => {
  const value = headers.get('X-Raccoon-Title')
  return value === null ? null : Buffer.from(value, 'latin1').toString('utf8')
}
const withTitles = (snapshots, derived = [user]) => ({
  sessions: { get: id => [`session-${sessionA}`, `session-${sessionB}`].includes(id)
    ? { id, deriveMessages: () => derived } : undefined },
  sessionTitle: { get: session => snapshots.get(session.id) },
})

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
    assert.equal(titleOf(call), 'fixture')
    assert.equal(call.body.raccoon_thinking_level, 'level_5')
  }
})

test('the DSH first-prompt title request groups even before the first chat request', async () => {
  const firstPrompt = { id: 'user-first', role: 'user', source: { kind: 'user' },
    content: [{ type: 'text', text: 'First prompt fixture' }] }
  const { llm, stream } = hostFixture({}, withTitles(new Map(), [firstPrompt]))
  const events = []
  const session = { id: `session-${sessionA}`, append: (type, data) => events.push({ type, data }) }
  const start = requests.length
  const title = await executeSessionTitleLlm({ llm }, {
    maxInputBytes: 256, maxOutputTokens: 260, timeoutMs: 2000,
  }, { session, route: { provider, model }, signal: new AbortController().signal }, 'session-title-first-prompt-llm', {
    slot: { resolve: async (route) => ({ route, configure: (controls) => controls }) },
    system: 'Title instruction', input: 'First prompt fixture', messageSeqs: [1], selectReasoningEffort: () => 'minimal',
  })
  assert.equal(title.finish.kind, 'stop')
  assert.deepEqual(events.map(e => e.type), ['session/title-llm-request'])
  assert.equal((await stream()).at(-1).reason.kind, 'stop')
  const calls = requests.slice(start)
  assert.equal(calls.length, 2)
  const [titleCall, chatCall] = calls
  assert.equal(titleCall.body.max_tokens, 260)
  assert.equal(titleCall.body.messages.filter(message => message.role === 'system').length, 1)
  assert.equal(titleCall.body.messages.find(message => message.role === 'system').content, 'Title instruction')
  assert.deepEqual(titleCall.body.messages.at(-1).content, [{ type: 'text', text: 'First prompt fixture' }])
  const [titleGroup, chatGroup] = calls.map(groupOf)
  assert.match(titleGroup.session, uuidV7)
  assert.notEqual(titleGroup.session, sessionA)
  assert.equal(chatGroup.session, titleGroup.session)
  assert.match(titleGroup.turn, uuidV7)
  assert.notEqual(chatGroup.turn, titleGroup.turn)
  assert.deepEqual(calls.map(titleOf), ['First pr', 'fixture'])
})

test('concurrent dialogs are isolated; only live session-title auxiliaries are grouped', async () => {
  const services = withTitles(new Map([
    [`session-${sessionA}`, { title: '第一组 📌', source: { kind: 'user' } }],
    [`session-${sessionB}`, { title: 'Other group', source: { kind: 'provider' } }],
  ]))
  const { stream } = hostFixture({}, services)
  const signal = new AbortController().signal
  const start = requests.length
  const results = await Promise.all([
    stream({ signal, maxTokens: 261 }),
    stream({ session: sessionB, maxTokens: 262 }),
    stream({ signal, purpose: 'session-title', marked: false, maxTokens: 263 }),
    stream({ signal, purpose: 'compaction', maxTokens: 264 }),
    stream({ signal, marked: false, maxTokens: 265 }),
    stream({ signal, session: 'unknown-id', maxTokens: 266 }),
    hostFixture({ groupUsage: false }, services).stream({ signal, maxTokens: 267 }),
    stream({ session: sessionB, purpose: 'session-title', marked: false, maxTokens: 268 }),
    stream({ session: '498da838-82fa-45d3-8c34-952c551bf7c3', purpose: 'session-title', marked: false, maxTokens: 269 }),
    stream({ sessionId: undefined, purpose: 'session-title', marked: false, maxTokens: 270 }),
    hostFixture({ groupUsage: false }, services).stream({ purpose: 'session-title', marked: false, maxTokens: 271 }),
    hostFixture({ syncUsageTitle: false }, services).stream({ purpose: 'session-title', marked: false, maxTokens: 272 }),
  ])
  assert.ok(results.every(chunks => chunks.at(-1)?.reason?.kind === 'stop'))
  const calls = requests.slice(start)
  assert.equal(calls.length, 12)
  const byCap = Object.fromEntries(calls.map(call => [call.body.max_tokens, groupOf(call)]))
  const sessionAGroup = byCap[261].session
  const sessionBGroup = byCap[262].session
  assert.match(sessionAGroup, uuidV7)
  assert.notEqual(sessionAGroup, sessionA)
  assert.match(sessionBGroup, uuidV7)
  assert.notEqual(sessionBGroup, sessionB)
  assert.notEqual(sessionAGroup, sessionBGroup)
  assert.equal(byCap[263].session, sessionAGroup)
  assert.equal(byCap[272].session, sessionAGroup)
  assert.equal(byCap[268].session, sessionBGroup)
  const turns = [261, 262, 263, 268, 272].map(cap => byCap[cap].turn)
  for (const turn of turns) assert.match(turn, uuidV7)
  assert.equal(new Set(turns).size, turns.length)
  for (const cap of [264, 265, 266, 267, 269, 270, 271]) assert.deepEqual(byCap[cap], { session: null, turn: null })
  const titlesByCap = Object.fromEntries(calls.map(call => [call.body.max_tokens, titleOf(call)]))
  assert.equal(titlesByCap[261], '第一组 📌')
  assert.equal(titlesByCap[262], 'Other group')
  assert.equal(titlesByCap[263], '第一组 📌')
  assert.equal(titlesByCap[268], 'Other group')
  for (const cap of [264, 265, 266, 267, 269, 270, 271, 272]) assert.equal(titlesByCap[cap], null)
})

test('use the current accepted title only; later title and rename do not split a bill', async () => {
  const snapshots = new Map()
  const { stream } = hostFixture({}, withTitles(snapshots))
  const id = `session-${sessionA}`
  const signal = new AbortController().signal
  const start = requests.length
  await stream({ signal })
  snapshots.set(id, { title: 'prompt excerpt', source: { kind: 'fallback' } })
  await stream({ signal })
  snapshots.set(id, { title: '中文标题 🦝', source: { kind: 'provider' } })
  await stream({ signal })
  snapshots.set(id, { title: '手动改名 · Café', source: { kind: 'user' } })
  await stream({ signal })
  const calls = requests.slice(start)
  assert.deepEqual(calls.map(titleOf), ['fixture', 'fixture', '中文标题 🦝', '手动改名 · Café'])
  assert.ok(groupOf(calls[0]).turn)
  for (const call of calls) assert.deepEqual(groupOf(call), groupOf(calls[0]))
  assert.doesNotMatch(JSON.stringify(calls.map(call => call.body)), /prompt excerpt|中文标题|手动改名/)
})

test('first prompt excerpt titles requests until DSH accepts a title', async () => {
  const snapshots = new Map()
  const { stream } = hostFixture({}, withTitles(snapshots))
  const id = `session-${sessionA}`
  const signal = new AbortController().signal
  const start = requests.length
  const long = { id: 'user-long', role: 'user', source: { kind: 'user' },
    content: [{ type: 'text', text: '今天天气真不错啊我们出去玩吧' }] }
  await stream({ signal, messages: [long] })
  snapshots.set(id, { title: '今天天气真不错啊', source: { kind: 'fallback' } })
  await stream({ signal, messages: [long] })
  await stream({ signal, purpose: 'session-title', marked: false })
  snapshots.set(id, { title: '模型标题', source: { kind: 'provider', provider: 'fixture' } })
  await stream({ signal, messages: [long] })
  const short = { id: 'user-short', role: 'user', source: { kind: 'user' },
    content: [{ type: 'text', text: '  第一行\n\t第二\u0000行  ' }] }
  snapshots.delete(id)
  await stream({ signal, messages: [short] })
  const calls = requests.slice(start)
  assert.deepEqual(calls.map(titleOf),
    ['今天天气真不错啊', '今天天气真不错啊', 'fixture', '模型标题', '第一行 第二行'])
  for (const [index, call] of calls.entries()) {
    assert.equal(groupOf(call).session, groupOf(calls[0]).session)
    if (index === 2) assert.notEqual(groupOf(call).turn, groupOf(calls[0]).turn)
    else assert.equal(groupOf(call).turn, groupOf(calls[0]).turn)
  }
})

test('prompt excerpt uses the first eligible human text and whole code points', async () => {
  const { stream } = hostFixture()
  const start = requests.length
  const injected = { id: 'context-1', role: 'user', source: { kind: 'context' },
    content: [{ type: 'text', text: 'NOT THE PROMPT' }] }
  const imageOnly = { id: 'user-1', role: 'user', source: { kind: 'user' },
    content: [{ type: 'image', attachment: {} }] }
  const human = { id: 'user-2', role: 'user', source: { kind: 'user' },
    content: [{ type: 'text', text: '🦝'.repeat(9) }] }
  await stream({ messages: [injected, imageOnly, human] })
  const empty = { id: 'user-3', role: 'user', source: { kind: 'user' },
    content: [{ type: 'text', text: ' \n ' }] }
  await stream({ messages: [empty] })
  const calls = requests.slice(start)
  assert.deepEqual(calls.map(titleOf), ['🦝'.repeat(8), null])
})

test('title opt-out, invalid titles and lookup failures preserve grouping and replies', async () => {
  const id = `session-${sessionA}`
  const snapshots = new Map([[id, { title: 'Valid title', source: { kind: 'user' } }]])
  const services = withTitles(snapshots)
  const start = requests.length
  const results = [await hostFixture({ syncUsageTitle: false }, services).stream()]
  const { stream } = hostFixture({}, services)
  for (const title of [' ', 'bad\r\nline', '🦝'.repeat(129)]) {
    snapshots.set(id, { title, source: { kind: 'user' } })
    results.push(await stream())
  }
  results.push(await hostFixture({}, { ...services, sessionTitle: { get() { throw new Error('fixture') } } }).stream())
  const calls = requests.slice(start)
  assert.equal(calls.length, 5)
  assert.ok(results.every(chunks => chunks.at(-1)?.reason?.kind === 'stop'))
  assert.ok(calls.every(call => {
    const group = groupOf(call)
    return uuidV7.test(group.session) && group.session !== sessionA && group.turn && titleOf(call) === null
  }))
})
