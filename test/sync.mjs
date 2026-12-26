import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { Socket } from 'node:net'
import test from 'node:test'

const dir = mkdtempSync(join(tmpdir(), 'raccoon-sync-'))
const authFile = join(dir, 'auth.json')
// 桌面端登录文件的路径由环境变量给出；必须在 apply() 之前定好。
process.env.RACCOON_STATUS_DESKTOP_AUTH = authFile

const { apply } = await import('../status.js')
const { resolveCurrent } = await import('../accounts.js')

Socket.prototype.connect = () => { throw new Error('Network disabled') }
const owner = { principal: { kind: 'owner' } }
const key = 'raccoon-thinking-adapter/accounts-v1'
const DAY = 86400
const nowSec = () => Math.floor(Date.now() / 1000)

/** 造一个结构合法的 JWT。`sub` 就是「哪个小浣熊账号」——同 sub 换 token 仍算同一个号。 */
function jwt({ iat, exp, sub = 'pu-account-a', sid = 'ses-test' }) {
  const payload = Buffer.from(JSON.stringify({ iat, exp, sub, sid, iss: 'xiaohuanxiong.com/iam' })).toString('base64url')
  return `eyJhbGciOiJIUzI1NiJ9.${payload}.c2lnbmF0dXJl`
}

function writeDesktop(token) {
  writeFileSync(authFile, JSON.stringify({ access_token: token, office_identity: 'test' }))
}

function clearDesktop() {
  rmSync(authFile, { force: true })
}

function fixture({ legacy = jwt({ iat: nowSec() - 5 * DAY, exp: nowSec() + 25 * DAY }), record } = {}) {
  const routes = []
  const values = { RACCOON_TOKEN: legacy }
  let stored = record
  let queue = Promise.resolve()
  const credentials = {
    async resolve(ref) { return values[ref] ? { value: values[ref], source: 'fixture' } : undefined },
    async describe(ref) { return { configured: Boolean(values[ref]), writable: true } },
    async set(ref, value) { values[ref] = value },
    async unset(ref) { delete values[ref] },
    async readRecord(name) { assert.equal(name, key); return stored },
    modifyRecord(name, mutate) {
      assert.equal(name, key)
      const result = queue.then(async () => { stored = (await mutate(structuredClone(stored))) ?? stored; return stored })
      queue = result.catch(() => {})
      return result
    },
  }
  apply({
    get: () => ({ register: route => routes.push(route) }),
    effect: effect => effect(),
    provide() {},
    emit() {},
    credentials,
  }, { stateDir: join(dir, 'checkin-state') })
  const prefix = routes.find(route => route.kind === 'prefix')
  const syncRoute = routes.find(route => route.kind === 'exact' && route.path.endsWith('/sync'))
  assert.equal(syncRoute.auth, 'required')

  async function invoke({ body, method, path = '/status', headers = {}, peer = owner, route } = {}) {
    const payload = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]
    const req = Readable.from(payload)
    const verb = method || (body === undefined ? 'GET' : 'POST')
    Object.assign(req, {
      method: verb,
      socket: {},
      url: `${prefix.path}${path}`,
      headers: {
        origin: 'http://127.0.0.1:4260', host: '127.0.0.1:4260', 'content-type': 'application/json',
        'sec-fetch-site': 'same-origin', ...headers,
      },
    })
    let status
    let data
    const res = {
      setHeader() {},
      writeHead(value) { status = value },
      end(value) { data = JSON.parse(value) },
    }
    await (route || prefix).handler(req, res, peer)
    return { status, data }
  }
  const sync = options => invoke({ ...options, path: '/sync', route: syncRoute })
  const writeContext = routes.find(route => route.path.endsWith('/write-context'))
  async function authenticatedSync(options) {
    if (!options?.body) return sync(options)
    const { data } = await invoke({ path: '/write-context', route: writeContext })
    return sync({ ...options, headers: { 'x-raccoon-write-token': data.writeToken, ...options.headers } })
  }
  const accountsRoute = routes.find(route => route.kind === 'exact' && route.path.endsWith('/accounts'))
  async function accounts() {
    return invoke({ path: '/accounts', route: accountsRoute })
  }
  return { values, credentials, invoke, sync: authenticatedSync, accounts, stored: () => stored }
}

function stubUpstream(t) {
  return t.mock.method(globalThis, 'fetch', async () => Response.json({ code: 0, data: {} }))
}

test('same token needs no handoff', async t => {
  stubUpstream(t)
  const legacy = jwt({ iat: nowSec() - DAY, exp: nowSec() + 29 * DAY })
  writeDesktop(legacy)
  const { values, invoke } = fixture({ legacy })
  const { data } = await invoke({ path: '/status?fresh=1' })
  assert.equal(data.desktop.state, 'same')
  assert.equal(data.desktop.found, true)
  assert.equal(values.RACCOON_TOKEN, legacy)
})

test('a newer token for the same account is applied in place, without adding a row', async t => {
  stubUpstream(t)
  const legacy = jwt({ iat: nowSec() - 3 * DAY, exp: nowSec() + 27 * DAY })
  const fresh = jwt({ iat: nowSec() - 60, exp: nowSec() + 30 * DAY })
  writeDesktop(fresh)
  const { credentials, invoke, accounts, stored } = fixture({ legacy })
  const { data } = await invoke({ path: '/status?fresh=1' })
  assert.equal(data.desktop.state, 'applied')
  // 同一个 sub：就地更新那一行，不新增。
  assert.equal((await accounts()).data.total, 1)
  assert.equal(stored().payload.accounts[0].token, fresh)
  assert.equal((await resolveCurrent(credentials)).value, fresh)
  assert.ok(!JSON.stringify(data).includes(fresh), '响应里不得出现 token 原文')
  assert.ok(!JSON.stringify(data).includes(legacy), '响应里不得出现 token 原文')
})

test('an older token for the same account never overwrites the current one', async t => {
  stubUpstream(t)
  const legacy = jwt({ iat: nowSec() - 60, exp: nowSec() + 30 * DAY })
  const stale = jwt({ iat: nowSec() - 4 * DAY, exp: nowSec() + 26 * DAY })
  writeDesktop(stale)
  const { invoke, stored } = fixture({ legacy })
  const { data } = await invoke({ path: '/status?fresh=1' })
  assert.equal(data.desktop.state, 'idle')
  assert.equal(stored().payload.accounts[0].token, legacy)
})

test('a different account on the desktop is never auto-applied', async t => {
  stubUpstream(t)
  const legacy = jwt({ sub: 'pu-account-a', iat: nowSec() - DAY, exp: nowSec() + 29 * DAY })
  const other = jwt({ sub: 'pu-account-b', iat: nowSec() - 30, exp: nowSec() + 30 * DAY })
  writeDesktop(other)
  const { invoke, stored } = fixture({ legacy })
  const { data } = await invoke({ path: '/status?fresh=1' })
  assert.equal(data.desktop.state, 'other')
  assert.equal(data.desktop.reason, 'other-account')
  assert.equal(data.desktopApplied, null)
  assert.equal(stored().payload.accounts.length, 1, '自动跟随不得为另一个账号新增或覆盖')
  assert.equal(stored().payload.accounts[0].token, legacy)
})

test('「立即接入」adds the desktop login as a row without switching the active account', async t => {
  stubUpstream(t)
  const legacy = jwt({ sub: 'pu-account-a', iat: nowSec() - DAY, exp: nowSec() + 29 * DAY })
  const other = jwt({ sub: 'pu-account-b', iat: nowSec() - 30, exp: nowSec() + 30 * DAY })
  writeDesktop(other)
  const { invoke, sync, accounts, stored } = fixture({ legacy })
  await invoke({ path: '/status?fresh=1' })
  const before = (await accounts()).data
  const { status, data } = await sync({ body: { action: 'apply' } })
  assert.equal(status, 200)
  assert.equal(data.applied.created, true)
  assert.equal(data.applied.active, false)
  const list = (await accounts()).data
  assert.equal(list.total, 2)
  assert.equal(list.activeId, before.activeId, '已有启用账号时不切换')
  const row = stored().payload.accounts.find(entry => entry.id === data.applied.target)
  assert.equal(row.token, other)
  // 原来的账号一个字都没动。
  assert.equal(stored().payload.accounts[0].token, legacy)
})

test('a newer token for the active saved account updates that row, not the global ref', async t => {
  stubUpstream(t)
  const legacy = jwt({ sub: 'pu-legacy', iat: nowSec() - DAY, exp: nowSec() + 29 * DAY })
  const saved = jwt({ sub: 'pu-saved', iat: nowSec() - 6 * DAY, exp: nowSec() + 24 * DAY })
  const fresh = jwt({ sub: 'pu-saved', iat: nowSec() - 30, exp: nowSec() + 30 * DAY })
  writeDesktop(fresh)
  const record = { kind: 'grant', payload: {
    version: 1, active: 'row-1', accounts: [{ id: 'row-1', label: '工作账号', token: saved }],
    legacyMigrated: true,
  } }
  const { values, credentials, sync, stored } = fixture({ legacy, record })
  const { status, data } = await sync({ body: { action: 'apply' } })
  assert.equal(status, 200)
  assert.equal(data.ok, true)
  assert.equal(data.applied.replaced, true)
  assert.equal(values.RACCOON_TOKEN, legacy, '原有凭据不得被改动')
  assert.equal(stored().payload.accounts[0].token, fresh)
  assert.equal((await resolveCurrent(credentials)).value, fresh)
})

test('an expired desktop login is refused and writes nothing', async t => {
  stubUpstream(t)
  const legacy = jwt({ iat: nowSec() - 3 * DAY, exp: nowSec() + 27 * DAY })
  writeDesktop(jwt({ iat: nowSec() - 40 * DAY, exp: nowSec() - DAY }))
  const { values, sync } = fixture({ legacy })
  const { status, data } = await sync({ body: { action: 'apply' } })
  assert.equal(status, 409)
  assert.equal(data.ok, false)
  assert.equal(values.RACCOON_TOKEN, legacy)
})

test('a missing login file is reported, never guessed', async t => {
  stubUpstream(t)
  clearDesktop()
  const { values, invoke, sync } = fixture()
  const { data } = await invoke({ path: '/status?fresh=1' })
  assert.equal(data.desktop.found, false)
  assert.equal(data.desktop.state, 'unavailable')
  const before = values.RACCOON_TOKEN
  const { status } = await sync({ body: { action: 'apply' } })
  assert.equal(status, 409)
  assert.equal(values.RACCOON_TOKEN, before)
})

test('turning auto off keeps a pending handoff pending until asked', async t => {
  stubUpstream(t)
  const legacy = jwt({ iat: nowSec() - 3 * DAY, exp: nowSec() + 27 * DAY })
  const fresh = jwt({ iat: nowSec() - 60, exp: nowSec() + 30 * DAY })
  writeDesktop(fresh)
  const { invoke, sync, stored } = fixture({ legacy })
  const off = await sync({ body: { action: 'auto', autoApply: false } })
  assert.equal(off.data.autoApply, false)
  const { data } = await invoke({ path: '/status?fresh=1' })
  assert.equal(data.desktop.enabled, false)
  assert.equal(data.desktop.state, 'idle')
  assert.equal(stored().payload.accounts[0].token, legacy, '关闭自动跟随后不得写入')
  const applied = await sync({ body: { action: 'apply' } })
  assert.equal(applied.data.applied.replaced, true)
  assert.equal(stored().payload.accounts[0].token, fresh)
})

test('sync writes stay owner-only and same-origin', async t => {
  stubUpstream(t)
  writeDesktop(jwt({ iat: nowSec() - 60, exp: nowSec() + 30 * DAY }))
  const { sync } = fixture()
  assert.equal((await sync({ body: { action: 'apply' }, peer: null })).status, 403)
  assert.equal((await sync({ body: { action: 'apply' }, headers: { origin: 'https://example.invalid' } })).status, 403)
  assert.equal((await sync({ body: { action: 'nope' } })).status, 400)
  assert.equal((await sync({ body: { action: 'auto', autoApply: 'yes' } })).data.autoApply, false)
})

test.after(() => { rmSync(dir, { recursive: true, force: true }) })
