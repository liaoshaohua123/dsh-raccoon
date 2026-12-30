import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { Socket } from 'node:net'
import test from 'node:test'
import { apply } from '../status.js'
import { applyToken, readSelection, resolveCurrent } from '../accounts.js'

// 测试不碰真实的桌面端登录文件。
const dir = mkdtempSync(join(tmpdir(), 'raccoon-accounts-'))
const authFile = join(dir, 'auth.json')
process.env.RACCOON_STATUS_DESKTOP_AUTH = authFile
test.after(() => rmSync(dir, { recursive: true, force: true }))

Socket.prototype.connect = () => { throw new Error('Network disabled') }
const owner = { principal: { kind: 'owner' } }
const key = 'raccoon-thinking-adapter/accounts-v1'

/** 造一个带 `sub` 的 JWT：同一 `sub` = 同一个小浣熊账号，换了 token 也还是它。 */
function jwt(sub, { iat = Math.floor(Date.now() / 1000), days = 30, sid = 'ses-test' } = {}) {
  const payload = Buffer.from(JSON.stringify({
    sid, sub, iss: 'xiaohuanxiong.com/iam', iat, exp: iat + days * 86400,
  })).toString('base64url')
  return `eyJhbGciOiJIUzI1NiJ9.${payload}.c2lnbmF0dXJl`
}

const DAY = 86400
const nowSec = () => Math.floor(Date.now() / 1000)
// 三个都用当前时间签发，保证「未过期」，/status 才会真的打上游。
const A = jwt('pu-account-a', { iat: nowSec() - 2 * DAY })
const B = jwt('pu-account-b', { iat: nowSec() - DAY })
const A_NEW = jwt('pu-account-a', { iat: nowSec() - 60 })

function fixture({ legacy = '', pluginConfig = {} } = {}) {
  const routes = []
const adapter = { options: { id: 'raccoon' } }
  let config = { enabledModels: [] }
  let record
  let queue = Promise.resolve()
  const values = { RACCOON_TOKEN: legacy }
  const unset = []
  const credentials = {
    async resolve(ref) { assert.equal(ref, 'RACCOON_TOKEN'); return values[ref] ? { value: values[ref], source: 'fixture' } : undefined },
    async describe(ref) { assert.equal(ref, 'RACCOON_TOKEN'); return { configured: Boolean(values[ref]), masked: 'do-not-return' } },
    async set(ref, value) { values[ref] = value },
    async unset(ref) { assert.equal(ref, 'RACCOON_TOKEN'); unset.push(ref); delete values[ref] },
    async readRecord(name) { assert.equal(name, key); return record },
    modifyRecord(name, mutate) {
      assert.equal(name, key)
      const result = queue.then(async () => { record = (await mutate(structuredClone(record))) ?? record; return record })
      queue = result.catch(() => {})
      return result
    },
  }
  const services = new Map()
  const events = []
  apply({ get: () => ({ register: route => routes.push(route) }), effect: effect => effect(), credentials,
    provide: (name, value) => services.set(name, value), emit: (...args) => events.push(args),
    configEditor: {
      entries: () => [adapter], configuration: () => [{ entry: adapter, override: config }],
      editRow: async (entry, edit) => { assert.equal(entry, adapter); config = edit(config) },
    },
  }, { stateDir: join(dir, 'checkin-state'), ...pluginConfig })
  const accountRoute = routes.find(route => route.path.endsWith('/accounts'))
  const prefix = routes.find(route => route.kind === 'prefix')
  assert.equal(accountRoute.auth, 'required')

  async function invoke({ body, method = body ? 'POST' : 'GET', path = '/accounts', headers = {}, peer = owner, authorizeWrite = true } = {}) {
    const writeToken = method === 'POST' && authorizeWrite ? (await invoke({ path: '/write-context' })).data.writeToken : undefined
    const req = Readable.from(body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))])
    Object.assign(req, { method, socket: {}, url: `${prefix.path}${path}`, headers: {
      origin: 'http://127.0.0.1:4260', host: '127.0.0.1:4260', 'content-type': 'application/json', 'sec-fetch-site': 'same-origin',
      'x-raccoon-write-token': writeToken, ...headers,
    } })
    let status
    let data
    const res = { setHeader: () => {}, writeHead(value, headers) { status = value; assert.equal(headers['cache-control'], 'no-store') }, end(value) { data = JSON.parse(value) } }
    await (routes.find(route => route.kind === 'exact' && route.path === req.url) || prefix).handler(req, res, peer)
    return { status, data }
  }
  return { credentials, invoke, values, unset, record: () => record, events, pricing: services.get('raccoonModelPricing') }
}
const activate = id => ({ action: 'activate', id })
const logout = id => ({ action: 'logout', id })
const remove = id => ({ action: 'remove', id })
const rename = (id, label) => ({ action: 'rename', id, label })

test('the desktop login path comes from plugin config instead of a hardcoded home directory', async t => {
  const customDir = mkdtempSync(join(tmpdir(), 'raccoon-desktop-config-'))
  t.after(() => rmSync(customDir, { recursive: true, force: true }))
  const file = join(customDir, 'auth.json')
  writeFileSync(file, JSON.stringify({ access_token: A }))
  const { invoke } = fixture({ pluginConfig: { desktopAuthDir: customDir } })
  const sync = await invoke({ path: '/sync' })
  assert.equal(sync.status, 200)
  assert.equal(sync.data.ok, true)
  assert.equal(sync.data.desktop.found, true)
  assert.equal(sync.data.desktop.file, file)
})

test('selector pricing shares one background catalog read, refreshes on changes and isolates credentials', async (t) => {
  const { credentials, invoke, pricing, events } = fixture({ legacy: A })
  let requests = 0
  let fail = false
  let effective = 0.5
  let pending
  let release
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.match(String(url), /\/model_catalog$/)
    assert.equal(options.method, 'GET')
    assert.equal(options.headers.Authorization, `Bearer ${requests < 4 ? A : B}`)
    requests++
    if (pending) await pending
    if (fail) return new Response('{}', { status: 500 })
    return Response.json({ data: { categories: [{ models: [
      { name: 'discount', billing_multiplier: 2, billing_effective_multiplier: effective },
      { name: 'free', billing_multiplier: 2, billing_effective_multiplier: 0, billing_status: 'limited_free' },
      { name: 'base-only', billing_multiplier: 1.2 },
      { name: 'unknown', billing_effective_multiplier: -1 },
    ] }] } })
  })

  pending = new Promise(resolve => { release = resolve })
  assert.deepEqual(await Promise.all([pricing.selectorBadges(), pricing.selectorBadges()]), [new Map(), new Map()])
  assert.equal(requests, 1)
  pending = null
  release()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(await pricing.selectorBadges(), new Map([
    ['discount', { text: '×0.5', tone: 'success' }],
    ['free', { text: { zh: '限免', en: 'Limited free' }, tone: 'success' }],
    ['base-only', { text: { zh: '标价 ×1.2', en: 'List ×1.2' }, tone: 'neutral' }],
  ]))
  assert.deepEqual(events, [['llm/models-updated', 'raccoon-test']])
  assert.equal((await invoke({ path: '/models' })).data.ok, true)
  assert.equal(events.length, 1, 'unchanged prices do not refresh the picker again')

  effective = 1.5
  await invoke({ path: '/models' })
  assert.equal((await pricing.selectorBadges()).get('discount').text, '×1.5')
  assert.equal(events.length, 2)
  fail = true
  await invoke({ path: '/models' })
  assert.deepEqual(await pricing.selectorBadges(), new Map())
  assert.equal(events.length, 3)

  fail = false
  await credentials.modifyRecord(key, () => ({ kind: 'grant', payload: {
    version: 1, active: 'b', accounts: [{ id: 'b', label: 'B', token: B }],
    desktop: { autoApply: false }, selectionRevision: 1,
  } }))
  assert.deepEqual(await pricing.selectorBadges(), new Map())
  await new Promise(resolve => setImmediate(resolve))
  assert.equal((await pricing.selectorBadges()).get('discount').text, '×1.5')
  assert.equal(requests, 5)
})

test('selector catalog exposes upstream models and announces model-only additions', async (t) => {
  const { invoke, pricing, events } = fixture({ legacy: A })
  let models = [{
    name: 'sn-kimi-k3-2-flash', description: 'Kimi-K3.2-Flash', visible: true, billing_multiplier: 1,
    tags: ['vision'],
    params: {
      context_window: 512000, max_tokens: 100000,
      raccoon_thinking: {
        supported: true, can_disable: false,
        display_levels: [{ value: 'level_1' }, { value: 'level_3' }, { value: 'level_5' }],
      },
    },
  }]
  t.mock.method(globalThis, 'fetch', async () => Response.json({ data: { categories: [{ models }] } }))
  assert.deepEqual((await pricing.selectorCatalog()).models, [])
  await invoke({ path: '/models' })
  assert.equal(events.length, 1)
  const first = await pricing.selectorCatalog()
  assert.deepEqual(first.models.map(m => m.id), ['sn-kimi-k3-2-flash'])
  assert.equal(first.models[0].thinking.canDisable, false)
  // 新模型没有任何倍率角标：价格表不变，但目录变了，也必须通知选择栏刷新。
  models = [...models, { name: 'sn-later', description: 'Later', visible: true }]
  await invoke({ path: '/models' })
  assert.equal(events.length, 2)
  assert.deepEqual((await pricing.selectorCatalog()).models.map(m => m.id), ['sn-kimi-k3-2-flash', 'sn-later'])
})

test('a profile with no credentials and no saved accounts lists zero accounts', async () => {
  const { invoke } = fixture()
  const { data } = await invoke()
  assert.equal(data.activeId, null)
  assert.equal(data.total, 0)
  assert.deepEqual(data.accounts, [])
})

test('the DSH global token is migrated into a real account row exactly once', async () => {
  const { invoke, record } = fixture({ legacy: A })
  const first = await invoke()
  assert.equal(first.data.total, 1)
  assert.equal(first.data.accounts[0].fromLegacy, true)
  assert.equal(first.data.activeId, first.data.accounts[0].id)
  assert.notEqual(first.data.activeId, 'legacy')
  // 迁移只发生一次：记录里已没有 'legacy' 哨兵，且带上 legacyMigrated。
  const payload = record().payload
  assert.equal(payload.legacyMigrated, true)
  assert.notEqual(payload.active, 'legacy')
  // 再读一次不会多出一条。
  assert.equal((await invoke()).data.total, 1)
})

test('a pre-1.5 book with saved accounts plus the original global token lists both', async () => {
  const { credentials, invoke, record } = fixture({ legacy: A })
  // 1.4 时代的典型状态：另存了一个账号，当前用的是它；全局凭据仍在，
  // 页面上显示成「原有账号」，legacyHidden 未设置。
  await credentials.modifyRecord(key, async () => ({ kind: 'grant', payload: {
    version: 1, active: 'saved-1',
    accounts: [{ id: 'saved-1', label: '登录账号 1', token: B }],
    desktop: { autoApply: false }, selectionRevision: 2,
  } }))
  const { data } = await invoke()
  assert.equal(data.total, 2, '原有账号和另存的账号都要在列表里')
  assert.equal(data.activeId, 'saved-1', '迁移不该抢走当前账号')
  const original = data.accounts.find(row => row.fromLegacy)
  assert.ok(original, '全局凭据要变成一条普通账号')
  assert.equal(record().payload.legacyMigrated, true)
  // 两条都能切换。
  assert.equal((await invoke({ body: activate(original.id) })).data.activeId, original.id)
  assert.equal((await resolveCurrent(credentials)).value, A)
  assert.equal((await invoke({ body: activate('saved-1') })).data.activeId, 'saved-1')
  assert.equal((await resolveCurrent(credentials)).value, B)
})

test('a global token orphaned by the old legacyHidden flag becomes a visible row', async () => {
  const { credentials, invoke, values, unset } = fixture({ legacy: A })
  // 1.4 里移除「原有账号」只写 legacyHidden: true，全局凭据其实还在 ——
  // 那份 token 就成了看不见、却仍然有效的孤儿。必须让它重新可见。
  await credentials.modifyRecord(key, async () => ({ kind: 'grant', payload: {
    version: 1, active: 'saved-1',
    accounts: [{ id: 'saved-1', label: '登录账号 1', token: B }],
    desktop: { autoApply: false }, selectionRevision: 2, legacyHidden: true,
  } }))
  const { data } = await invoke()
  assert.equal(data.total, 2, '孤儿全局凭据要出现在列表里')
  assert.equal(data.activeId, 'saved-1', '不得抢走当前账号')
  const orphan = data.accounts.find(row => row.fromLegacy)
  assert.ok(orphan)
  // 点删除：凭据和全局引用一起清掉，之后不再长回来。
  assert.equal((await invoke({ body: remove(orphan.id) })).data.total, 1)
  assert.deepEqual(unset, ['RACCOON_TOKEN'])
  assert.equal(values.RACCOON_TOKEN, undefined)
  assert.equal((await invoke()).data.total, 1)
})

test('an older book that still points at the global ref is upgraded in place', async () => {
  const { credentials, invoke, record } = fixture({ legacy: A })
  // 直接写一条 1.4 时代的记录：accounts 空、active 是 'legacy' 哨兵。
  await credentials.modifyRecord(key, async () => ({ kind: 'grant', payload: {
    version: 1, active: 'legacy', accounts: [], desktop: { autoApply: false }, selectionRevision: 3,
  } }))
  const { data } = await invoke()
  assert.equal(data.total, 1)
  assert.equal(data.accounts[0].fromLegacy, true)
  assert.equal(data.activeId, data.accounts[0].id)
  assert.equal(data.desktop.autoApply, false)
  // 迁移本身就是一次「选中」，revision 会往前走一格；旧值不该被抹回去。
  assert.ok(record().payload.selectionRevision >= 3)
  assert.notEqual(record().payload.active, 'legacy', "迁移后不再保留 'legacy' 哨兵")
})

test('logging into a second account adds a row and leaves the active account alone', async () => {
  const { credentials, invoke, values } = fixture({ legacy: A })
  await invoke()
  const before = await invoke()
  const originalRow = before.data.accounts[0]

  // 网页登录拿到的是另一个账号（不同 sub）。
  const { target, created, active } = await applyToken(credentials, B, { mode: 'login' })
  assert.equal(created, true)
  assert.equal(active, false, '已有启用账号时，添加不改当前账号')
  assert.notEqual(target, originalRow.id)

  const after = await invoke()
  assert.equal(after.data.total, 2)
  assert.equal(after.data.activeId, originalRow.id)
  assert.equal((await resolveCurrent(credentials)).value, A)
  // 关键：原来的账号和它的 token 都还在，一点没动。
  const kept = after.data.accounts.find(row => row.id === originalRow.id)
  assert.ok(kept, '第一个账号必须还在列表里')
  const stored = JSON.parse(JSON.stringify(await credentials.readRecord(key)))
  assert.equal(stored.payload.accounts.find(row => row.id === originalRow.id).token, A)
  // 全局引用也不再被写。
  assert.equal(values.RACCOON_TOKEN, A)
})

test('re-login of the same account replaces its token instead of adding a duplicate', async () => {
  const { credentials, invoke } = fixture({ legacy: A })
  const { data } = await invoke()
  const id = data.accounts[0].id

  const result = await applyToken(credentials, A_NEW, { mode: 'login' })
  assert.equal(result.created, false)
  assert.equal(result.replaced, true)
  assert.equal(result.target, id)
  assert.equal(result.active, true, '同一账号本来就是当前账号')

  const after = await invoke()
  assert.equal(after.data.total, 1, '同一账号换 token 不该多出一条')
  assert.equal(after.data.activeId, id)
  assert.equal((await resolveCurrent(credentials)).value, A_NEW, '新 token 顶掉老 token')
  const stored = JSON.parse(JSON.stringify(await credentials.readRecord(key)))
  assert.ok(!JSON.stringify(stored).includes(A), '老 token 必须被丢弃，不能留在记录里')
})

test('duplicate rows for one account collapse to the newest token on read', async () => {
  const { credentials, invoke } = fixture()
  // 造一份旧数据：同一个 sub 存了两行，active 指向较旧的那一行。
  const older = jwt('pu-dup', { iat: nowSec() - 5 * DAY })
  const newer = jwt('pu-dup', { iat: nowSec() - 60 })
  await credentials.modifyRecord(key, async () => ({ kind: 'grant', payload: {
    version: 1, active: 'old-row',
    accounts: [{ id: 'old-row', label: '登录账号 1', token: older }, { id: 'new-row', label: '登录账号 2', token: newer }],
    desktop: { autoApply: false }, selectionRevision: 1,
  } }))
  const { data } = await invoke()
  assert.equal(data.total, 1, '同一账号的两行应合并成一条')
  assert.equal(data.activeId, 'old-row', 'active 仍指向保留下来的那一行')
  assert.equal((await resolveCurrent(credentials)).value, newer, '合并时保留签发更新的 token')
})

test('removing an account deletes its credential and signs out if it was current', async () => {
  const { credentials, invoke } = fixture({ legacy: A })
  const { data } = await invoke()
  const id = data.accounts[0].id
  await applyToken(credentials, B, { mode: 'login' })

  const removed = await invoke({ body: remove(id) })
  assert.equal(removed.data.total, 1)
  const stored = JSON.stringify(await credentials.readRecord(key))
  assert.ok(!stored.includes(A), '被删账号的 token 不得残留')

  const current = (await invoke()).data.accounts[0]
  const last = await invoke({ body: remove(current.id) })
  assert.equal(last.data.total, 0)
  assert.equal(last.data.activeId, null)
  assert.equal(await resolveCurrent(credentials), undefined)
  assert.ok(!JSON.stringify(await credentials.readRecord(key)).includes(B))
})

test('removing the migrated account also clears the DSH global ref', async () => {
  const { invoke, unset, values } = fixture({ legacy: A })
  const { data } = await invoke()
  assert.equal(data.accounts[0].fromLegacy, true)
  const removed = await invoke({ body: remove(data.accounts[0].id) })
  assert.equal(removed.data.total, 0)
  assert.deepEqual(unset, ['RACCOON_TOKEN'], '迁移来的账号删除时一并清掉全局引用')
  assert.equal(values.RACCOON_TOKEN, undefined)
  // 清掉之后不会再从全局引用里长回来。
  assert.equal((await invoke()).data.total, 0)
})

test('switching back and forth preserves every saved account', async () => {
  const { credentials, invoke } = fixture({ legacy: A })
  const a = (await invoke()).data.accounts[0]
  const { target: b } = await applyToken(credentials, B, { mode: 'login' })
  assert.equal((await resolveCurrent(credentials)).value, A, '添加第二个账号不抢当前账号')
  assert.equal((await invoke({ body: activate(a.id) })).data.activeId, a.id)
  assert.equal((await resolveCurrent(credentials)).value, A)
  assert.equal((await invoke({ body: activate(b) })).data.activeId, b)
  assert.equal((await resolveCurrent(credentials)).value, B)
  assert.equal((await invoke()).data.total, 2)
})

test('logout keeps the account and its credential, and turns auto-follow off', async () => {
  const { credentials, invoke } = fixture({ legacy: A })
  const { data } = await invoke()
  const id = data.accounts[0].id
  const out = await invoke({ body: logout(id) })
  assert.equal(out.data.activeId, null)
  assert.equal(out.data.total, 1)
  assert.equal(out.data.desktop.autoApply, false)
  assert.equal(await resolveCurrent(credentials), undefined)
  assert.equal((await invoke()).data.total, 1, '退出后账号仍在列表里')
  await invoke({ body: activate(id) })
  assert.equal((await resolveCurrent(credentials)).value, A)
})

test('renaming changes the label only', async () => {
  const { credentials, invoke } = fixture({ legacy: A })
  const id = (await invoke()).data.accounts[0].id
  const { data } = await invoke({ body: rename(id, '工作号') })
  assert.equal(data.accounts[0].label, '工作号')
  assert.equal((await resolveCurrent(credentials)).value, A)
  assert.equal((await invoke({ body: rename(id, '') })).status, 400)
})

test('blocks non-owner, cross-origin, bad formats and stale selections', async () => {
  const { credentials, invoke } = fixture({ legacy: A })
  await invoke()
  assert.equal((await invoke({ peer: null })).status, 403)
  assert.equal((await invoke({ body: logout('x'), headers: { origin: 'https://example.invalid' } })).status, 403)
  assert.equal((await invoke({ body: logout('x'), headers: { 'sec-fetch-site': 'cross-site' } })).status, 403)
  await assert.rejects(() => applyToken(credentials, 'https://example.invalid/token', { mode: 'login' }), { status: 400 })
  // 超长（>8192）与非法字符一样，在格式校验处就被挡掉。
  await assert.rejects(() => applyToken(credentials, 'x'.repeat(17 * 1024), { mode: 'login' }), { status: 400 })
  assert.equal((await invoke({ body: activate('missing') })).status, 404)
  assert.equal((await invoke({ body: { action: 'add', label: 'a', token: A } })).status, 400, '手工粘贴 token 的入口已移除')
  const stale = await readSelection(credentials)
  const { target: b } = await applyToken(credentials, B, { mode: 'login' })
  await invoke({ body: activate(b) })
  await assert.rejects(() => applyToken(credentials, A_NEW, { expected: stale, mode: 'login' }), { status: 409 })
})

test('a status refresh switches credential and does not reuse a different account cache', async t => {
  const { credentials, invoke } = fixture({ legacy: A })
  const sent = []
  const stub = t.mock.method(globalThis, 'fetch', async (url, init) => {
    sent.push(init.headers.Authorization)
    assert.equal(init.redirect, 'error')
    return Response.json({ code: 0, data: {} })
  })
  try {
    assert.equal((await invoke({ path: '/status' })).data.cached, false)
    assert.equal((await invoke({ path: '/status' })).data.cached, true)
    const { target } = await applyToken(credentials, B, { mode: 'login' })
    await invoke({ body: activate(target) })
    assert.equal((await invoke({ path: '/status' })).data.cached, false)
    const a = (await invoke()).data.accounts.find(row => row.id !== target)
    await invoke({ body: activate(a.id) })
    assert.equal((await invoke({ path: '/status' })).data.cached, false)
    assert.deepEqual(sent, [A, B, A].flatMap(v => Array(3).fill(`Bearer ${v}`)))
  } finally { stub.mock.restore() }
})

test('account and model pages query only the data they show', async t => {
  const { invoke } = fixture({ legacy: A })
  const paths = []
  t.mock.method(globalThis, 'fetch', async url => {
    paths.push(new URL(url).pathname.split('/').at(-1))
    return Response.json({ code: 0, data: {} })
  })
  const account = await invoke({ path: '/status?fresh=1&scope=account' })
  assert.equal(account.data.health.level, 'ok')
  assert.deepEqual(paths.sort(), ['balance', 'user_info'])
  paths.length = 0
  assert.equal((await invoke({ path: '/models' })).data.ok, true)
  assert.deepEqual(paths, ['model_catalog'])
})

test('model selection saves capacity overrides, allows partial updates and rejects invalid values', async () => {
  const { invoke } = fixture({ legacy: A })
  const initial = await invoke({ path: '/selection' })
  assert.deepEqual(initial.data.enabledModels, [])
  assert.deepEqual(initial.data.modelOverrides, {})
  const saved = await invoke({
    path: '/selection',
    body: {
      enabledModels: ['sn-glm-5-4'],
      modelOverrides: { 'sn-glm-5-4': { contextWindow: 256000, maxTokens: 32000 } },
    },
  })
  assert.equal(saved.status, 200)
  assert.equal(saved.data.ok, true)
  assert.deepEqual(saved.data.enabledModels, ['sn-glm-5-4'])
  assert.deepEqual(saved.data.modelOverrides, { 'sn-glm-5-4': { contextWindow: 256000, maxTokens: 32000 } })
  const readBack = await invoke({ path: '/selection' })
  assert.deepEqual(readBack.data.modelOverrides, { 'sn-glm-5-4': { contextWindow: 256000, maxTokens: 32000 } })
  // 只改容量时不带 enabledModels：勾选保持原样。
  const limitsOnly = await invoke({
    path: '/selection',
    body: { modelOverrides: { 'sn-glm-5-4': { maxTokens: 16000 } } },
  })
  assert.equal(limitsOnly.data.ok, true)
  assert.deepEqual(limitsOnly.data.enabledModels, ['sn-glm-5-4'])
  assert.deepEqual(limitsOnly.data.modelOverrides, { 'sn-glm-5-4': { maxTokens: 16000 } })
  // 只改勾选时不带 modelOverrides：容量保持原样。
  const enabledOnly = await invoke({ path: '/selection', body: { enabledModels: [] } })
  assert.deepEqual(enabledOnly.data.enabledModels, [])
  assert.deepEqual(enabledOnly.data.modelOverrides, { 'sn-glm-5-4': { maxTokens: 16000 } })
  for (const bad of [0, -1, 1.5, '64K']) {
    const rejected = await invoke({
      path: '/selection',
      body: { modelOverrides: { 'sn-glm-5-4': { maxTokens: bad } } },
    })
    assert.equal(rejected.status, 400)
  }
  assert.equal((await invoke({ path: '/selection', body: { modelOverrides: [] } })).status, 400)
  assert.equal((await invoke({ path: '/selection', body: {} })).status, 400)
})

test('a signed-out book never falls back to the global ref', async t => {
  const { credentials, invoke, values } = fixture({ legacy: A })
  const id = (await invoke()).data.accounts[0].id
  await invoke({ body: logout(id) })
  // 全局引用还在，但当前账号是「退出」状态，就不能拿它兜底。
  assert.equal(values.RACCOON_TOKEN, A)
  const upstream = t.mock.method(globalThis, 'fetch', async () => assert.fail('signed out must not call upstream'))
  const status = await invoke({ path: '/status?fresh=1&scope=account' })
  assert.equal(status.data.credential.configured, false)
  assert.equal((await invoke({ path: '/models' })).data.noCredential, true)
  assert.equal(upstream.mock.callCount(), 0)
  assert.equal(await resolveCurrent(credentials), undefined)
})

test('Desktop forwarding strips browser Origin and Sec-Fetch-Site but preserves the authenticated page token', async () => {
  const { invoke } = fixture({ legacy: A })
  const headers = { origin: undefined, 'sec-fetch-site': undefined, host: '127.0.0.1:8066' }
  const context = await invoke({ path: '/write-context', headers })
  assert.equal(context.status, 200)
  assert.match(context.data.writeToken, /^[0-9a-f]{64}$/)
  const post = (path, body) => invoke({ path, body, authorizeWrite: false, headers: { ...headers, 'x-raccoon-write-token': context.data.writeToken } })
  const id = (await invoke()).data.accounts[0].id
  assert.equal((await post('/accounts', logout(id))).data.activeId, null)
  assert.equal((await post('/accounts', activate(id))).status, 200)
  assert.equal((await post('/accounts', rename(id, '桌面壳'))).data.accounts[0].label, '桌面壳')
  assert.equal((await post('/login', { action: 'cancel' })).status, 200)
  assert.equal((await post('/sync', { action: 'auto', autoApply: false })).data.autoApply, false)
  assert.deepEqual((await post('/selection', { enabledModels: ['model-1'] })).data.enabledModels, ['model-1'])
})

test('missing headers alone never grant write access and page tokens do not cross owner or plugin lifetimes', async () => {
  const { invoke } = fixture({ legacy: A })
  const headers = { origin: undefined, 'sec-fetch-site': undefined }
  assert.equal((await invoke({ path: '/write-context', peer: null, headers })).status, 403)
  assert.equal((await invoke({ path: '/write-context', headers: { ...headers, 'sec-fetch-site': 'cross-site' } })).status, 403)
  const id = (await invoke()).data.accounts[0].id
  assert.equal((await invoke({ body: logout(id), headers, authorizeWrite: false })).status, 403)
  const { data: { writeToken } } = await invoke({ path: '/write-context', headers })
  const authenticatedHeaders = { ...headers, 'x-raccoon-write-token': writeToken }
  assert.equal((await invoke({ body: logout(id), headers: authenticatedHeaders, peer: null })).status, 403)
  const other = fixture({ legacy: A })
  assert.equal((await other.invoke({ body: logout(id), headers: authenticatedHeaders })).status, 403)
  assert.equal((await invoke({ path: '/selection', body: { enabledModels: ['model-1'] }, headers: authenticatedHeaders, peer: null })).status, 403)
  assert.equal((await invoke({ path: '/selection', body: { enabledModels: ['model-1'] }, headers, authorizeWrite: false })).status, 403)
  assert.equal((await invoke()).data.total, 1)
})

/**
 * 上游桩：按 Authorization 区分账号，返回各自的昵称与积分。
 * 表格页要一次读全部账号，所以这里必须能认出「这是哪个号」。
 */
function upstreamStub(t, table) {
  const seen = []
  const stub = t.mock.method(globalThis, 'fetch', async (url, init) => {
    const token = String(init.headers.Authorization || init.headers.authorization || '').replace(/^Bearer /, '')
    const who = table[token]
    const path = new URL(url).pathname.split('/').at(-1)
    seen.push({ token, path, method: init.method || 'GET' })
    if (!who) return Response.json({ code: 0, data: {} })
    if (path === 'setting_info') return Response.json({ code: 0, data: { daily_point_claim: who.daily } })
    if (path === 'bills') return Response.json({ code: 0, data: { items: who.bills || [] } })
    if (new URL(url).pathname.endsWith('/user_info')) {
      return Response.json({ code: 0, data: { name: who.name, phone: who.phone ?? '13800001234', id: who.id ?? 42 } })
    }
    return Response.json({ code: 0, data: {
      available_points: who.points, topup_points: 0, reward_points: who.points,
      daily_points: 1, monthly_points: 2,
    } })
  })
  return { seen, restore: () => stub.mock.restore() }
}

test('the overview lists every account, adopts the upstream nickname as its name, and only probes what was asked', async t => {
  const { credentials, invoke } = fixture({ legacy: A })
  await invoke()
  const { target: b } = await applyToken(credentials, B, { mode: 'login' })
  await invoke({ body: activate(b) })
  const stub = upstreamStub(t, {
    [A]: { name: '甲号', points: 1200, phone: '13900000001', id: 1 },
    [B]: { name: '乙号', points: 80, phone: '13900000002', id: 2 },
  })
  try {
    // 打开设置页：只探当前启用的那一个（B），另一行不读上游。
    const active = await invoke({ path: '/overview?scope=active&fresh=1' })
    assert.equal(active.status, 200)
    assert.equal(active.data.ok, true)
    assert.equal(active.data.activeId, b)
    assert.equal(active.data.accounts.length, 2, '未探到的账号也要出现在表格里')
    const bRow = active.data.accounts.find(row => row.id === b)
    const aRow = active.data.accounts.find(row => row.id !== b)
    assert.equal(bRow.label, '乙号', '昵称就是账号的默认名字')
    assert.equal(bRow.balance.availablePoints, 80)
    assert.equal(aRow.unread, true)
    assert.equal(aRow.label, '小浣熊账号 1', '没探过的行还是占位名，等刷新')
    assert.deepEqual(stub.seen.map(entry => entry.path).sort(), ['balance', 'bills', 'setting_info', 'user_info'])
    assert.deepEqual(stub.seen.map(entry => entry.token), [B, B, B, B])

    // 点「刷新全部」：两行都读，两行都换成昵称。
    const all = await invoke({ path: '/overview?scope=all&fresh=1' })
    assert.equal(all.data.accounts.find(row => row.id === b).label, '乙号')
    assert.equal(all.data.accounts.find(row => row.id !== b).label, '甲号')
    assert.equal(all.data.totals.count, 2)
    assert.equal(all.data.totals.unread, 0)
    // 80 分低于告警线，健康判定给 warn 而不是 ok。
    assert.equal(all.data.accounts.find(row => row.id === b).health.level, 'warn')
    assert.equal(all.data.accounts.find(row => row.id !== b).health.level, 'ok')
    // 昵称同时写回账号簿，下次打开列表不用等上游就已经是昵称。
    const listed = (await invoke()).data.accounts
    assert.deepEqual(listed.map(row => row.label).sort(), ['乙号', '甲号'].sort())
  } finally { stub.restore() }
})

test('fresh overview reconciles web grants and claimable rows without issuing tickets or writing check-in history', async t => {
  const { credentials, invoke } = fixture({ legacy: A })
  await invoke()
  const { target: b } = await applyToken(credentials, B, { mode: 'login' })
  await invoke({ body: activate(b) })
  const table = {
    [A]: { name: '甲号', points: 100, daily: { status: 'claimable', points: 300, business_date_timestamp: Date.now() } },
    [B]: { name: '乙号', points: 100, daily: { status: 'claimed', points: 300, business_date_timestamp: Math.floor(Date.now() / 1000) } },
  }
  const stub = upstreamStub(t, table)
  const read = async () => (await invoke({ path: '/overview?scope=all&fresh=1' })).data
  const before = (await invoke({ path: '/checkin' })).data.history
  const initial = await read()
  assert.equal(initial.accounts.find(r => r.id !== b).daily.status, 'claimable')
  assert.equal(initial.accounts.find(r => r.id === b).daily.status, 'claimed')
  table[A].bills = [{ biz_type: 'daily_grant', points: 300, grant_at: new Date().toISOString() }]
  const refreshed = await read()
  assert.ok(refreshed.accounts.every(r => r.daily.status === 'claimed' && r.daily.day === refreshed.today))
  assert.equal(stub.seen.filter(e => e.path === 'balance').length, 4)
  assert.ok(stub.seen.every(e => e.method === 'GET' && ['user_info', 'balance', 'setting_info', 'bills'].includes(e.path)))
  assert.deepEqual((await invoke({ path: '/checkin' })).data.history, before)
  table[A].bills = []
  table[A].daily.business_date_timestamp -= 86400000
  table[B].daily = { enabled: false, status: 'claimable' }
  const changed = await read()
  assert.equal(changed.accounts.find(r => r.id !== b).daily.status, 'unknown')
  assert.equal(changed.accounts.find(r => r.id === b).daily.status, 'unavailable')
})

test('a hand-written name sticks, and typing the nickname back restores following it', async t => {
  const { invoke } = fixture({ legacy: A })
  const stub = upstreamStub(t, { [A]: { name: '真昵称', points: 5000, phone: '13900000003', id: 3 } })
  try {
    await invoke({ path: '/overview?scope=all&fresh=1' })
    const id = (await invoke()).data.accounts[0].id
    assert.equal((await invoke()).data.accounts[0].label, '真昵称')

    // 手工改名：之后上游再报昵称也不覆盖它。
    const renamed = await invoke({ body: rename(id, '工作号') })
    assert.equal(renamed.data.accounts[0].label, '工作号')
    assert.equal(renamed.data.accounts[0].customLabel, true)
    const after = await invoke({ path: '/overview?scope=all&fresh=1' })
    assert.equal(after.data.accounts[0].label, '工作号', '手工备注不被昵称顶掉')
    assert.equal(after.data.accounts[0].name, '真昵称', '昵称仍然记着，改名框里能提示')

    // 把名字填回昵称 = 恢复成「跟随昵称」。
    const back = await invoke({ body: rename(id, '真昵称') })
    assert.equal(back.data.accounts[0].customLabel, false)
  } finally { stub.restore() }
})

test('the overview asks for one account by id, and refuses to guess', async t => {
  const { credentials, invoke } = fixture({ legacy: A })
  await invoke()
  const { target: b } = await applyToken(credentials, B, { mode: 'login' })
  await invoke({ body: activate(b) })
  const stub = upstreamStub(t, {
    [A]: { name: '甲号', points: 10, id: 1 },
    [B]: { name: '乙号', points: 20, id: 2 },
  })
  try {
    assert.equal((await invoke({ path: '/overview?scope=one' })).status, 400)
    const one = await invoke({ path: `/overview?scope=one&fresh=1&id=${encodeURIComponent(b)}` })
    assert.equal(one.status, 200)
    assert.equal(one.data.accounts.length, 2, '仍然回全表，只是只探了一行')
    assert.equal(one.data.accounts.find(row => row.id === b).label, '乙号')
    assert.equal(one.data.accounts.find(row => row.id !== b).unread, true)
    assert.deepEqual(stub.seen.map(entry => entry.token), [B, B, B, B])
  } finally { stub.restore() }
})

test('an expired account is reported per row without calling upstream for it', async t => {
  const { credentials, invoke } = fixture()
  const dead = jwt('pu-expired', { iat: nowSec() - 40 * DAY, days: 30 })
  await credentials.modifyRecord(key, async () => ({ kind: 'grant', payload: {
    version: 1, active: 'dead-1',
    accounts: [{ id: 'dead-1', label: '小浣熊账号 1', token: dead }],
    desktop: { autoApply: false }, selectionRevision: 1,
  } }))
  const stub = upstreamStub(t, {})
  try {
    const result = await invoke({ path: '/overview?scope=all&fresh=1' })
    const row = result.data.accounts[0]
    assert.equal(row.token.expired, true)
    assert.equal(row.health.level, 'error')
    assert.match(row.error, /过期/)
    assert.equal(stub.seen.length, 0, '过期账号不发上游请求')
  } finally { stub.restore() }
})
