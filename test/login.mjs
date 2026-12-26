import assert from 'node:assert/strict'
import test from 'node:test'
import { createLoginFlow } from '../login.js'

/** 从头里拿出回环回调地址。 */
function callbackOf(url) {
  const redirect = new URL(url).searchParams.get('redirect')
  const state = new URL(url).searchParams.get('state')
  return { redirect, state, callback: `${redirect}?code=code-abc&state=${state}` }
}

async function waitFor(predicate, timeoutMs = 3000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  return false
}

test('authorize url carries the two flags the gateway needs', async () => {
  const flow = createLoginFlow({ exchange: async () => 'token-x' })
  try {
    const started = await flow.start({ onToken: async () => ({ label: '原有账号' }) })
    assert.equal(started.phase, 'pending')
    const url = new URL(started.url)
    assert.equal(url.origin + url.pathname, 'https://xiaohuanxiong.com/authorize')
    assert.equal(url.searchParams.get('login_source'), 'desktop')
    assert.equal(url.searchParams.get('desktop_callback'), 'loopback')
    assert.equal(url.searchParams.get('appname'), '商汤小浣熊客户端')
    assert.match(url.searchParams.get('state'), /^[0-9a-f]{64}$/)
    assert.match(url.searchParams.get('redirect'), /^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/)
    assert.equal(started.url.includes('token'), false)
  } finally { flow.dispose() }
})

test('a good callback exchanges the code and hands the token over once', async () => {
  const seen = []
  let handed = null
  const flow = createLoginFlow({ exchange: async code => { seen.push(code); return 'token-abc' } })
  try {
    const started = await flow.start({ onToken: async token => { handed = token; return { label: '原有账号' } } })
    const { callback } = callbackOf(started.url)
    const response = await fetch(callback)
    assert.equal(response.status, 200)
    assert.match(await response.text(), /授权已收到/)
    assert.ok(await waitFor(() => flow.snapshot().phase === 'done'))
    assert.deepEqual(seen, ['code-abc'])
    assert.equal(handed, 'token-abc')
    const view = flow.snapshot()
    assert.equal(view.target, '原有账号')
    assert.equal(JSON.stringify(view).includes('token-abc'), false, '状态里不得出现 token')
  } finally { flow.dispose() }
})

test('a callback with the wrong state is refused and never exchanged', async () => {
  let exchanges = 0
  const flow = createLoginFlow({ exchange: async () => { exchanges += 1; return 'token' } })
  try {
    const started = await flow.start({ onToken: async () => ({}) })
    const { redirect } = callbackOf(started.url)
    const response = await fetch(`${redirect}?code=code-abc&state=${'0'.repeat(64)}`)
    assert.equal(response.status, 400)
    assert.equal(flow.snapshot().phase, 'pending')
    assert.equal(exchanges, 0)
  } finally { flow.dispose() }
})

test('a missing code is a failure, not a silent success', async () => {
  const flow = createLoginFlow({ exchange: async () => 'token' })
  try {
    const started = await flow.start({ onToken: async () => ({}) })
    const { redirect, state } = callbackOf(started.url)
    const response = await fetch(`${redirect}?state=${state}`)
    assert.equal(response.status, 400)
    assert.equal(flow.snapshot().phase, 'error')
    assert.match(flow.snapshot().message, /授权码/)
  } finally { flow.dispose() }
})

test('waiting too long expires the flow and closes the listener', async () => {
  const flow = createLoginFlow({ timeoutMs: 60, exchange: async () => 'token' })
  try {
    const started = await flow.start({ onToken: async () => ({}) })
    const { callback } = callbackOf(started.url)
    assert.ok(await waitFor(() => flow.snapshot().phase === 'expired', 2000))
    await assert.rejects(() => fetch(callback), '监听应已关闭')
  } finally { flow.dispose() }
})

test('a second start reuses the flow instead of opening another port', async () => {
  const flow = createLoginFlow({ exchange: async () => 'token' })
  try {
    const first = await flow.start({ onToken: async () => ({}) })
    const second = await flow.start({ onToken: async () => ({}) })
    assert.equal(second.reused, true)
    assert.equal(second.url, first.url)
    const third = flow.cancel()
    assert.equal(third.phase, 'cancelled')
    await assert.rejects(() => fetch(callbackOf(first.url).callback), '取消后监听应关闭')
  } finally { flow.dispose() }
})

test('a failed exchange surfaces the reason and leaves the account alone', async () => {
  let touched = false
  const flow = createLoginFlow({ exchange: async () => { throw new Error('授权失败：code_expired') } })
  try {
    const started = await flow.start({ onToken: async () => { touched = true; return {} } })
    await fetch(callbackOf(started.url).callback)
    assert.ok(await waitFor(() => flow.snapshot().phase === 'error'))
    assert.match(flow.snapshot().message, /code_expired/)
    assert.equal(touched, false)
  } finally { flow.dispose() }
})

test('cancel during exchange does not save the late login result', async () => {
  const exchange = Promise.withResolvers()
  let touched = false
  const flow = createLoginFlow({ exchange: () => exchange.promise })
  try {
    const started = await flow.start({ onToken: async () => { touched = true; return {} } })
    await fetch(callbackOf(started.url).callback)
    assert.equal(flow.snapshot().phase, 'exchanging')
    assert.equal(flow.cancel().phase, 'cancelled')
    exchange.resolve('fixture-login-token')
    await exchange.promise
    assert.equal(flow.snapshot().phase, 'cancelled')
    assert.equal(touched, false)
  } finally { flow.dispose() }
})
