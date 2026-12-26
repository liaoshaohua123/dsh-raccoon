import assert from 'node:assert/strict'
import test from 'node:test'
import { createLoginFlow } from '../login.js'
import { DEFAULT_API_ORIGIN, DEFAULT_ENDPOINTS, resolveEndpoints } from '../endpoints.js'

test('defaults all point at the default origin', () => {
  assert.equal(DEFAULT_ENDPOINTS.apiOrigin, DEFAULT_API_ORIGIN)
  assert.equal(DEFAULT_ENDPOINTS.authorizeUrl, `${DEFAULT_API_ORIGIN}/authorize`)
  assert.equal(DEFAULT_ENDPOINTS.exchangeUrl, `${DEFAULT_API_ORIGIN}/api/web/auth/v1/login_with_authorization_code`)
  assert.equal(DEFAULT_ENDPOINTS.userInfoUrl, `${DEFAULT_API_ORIGIN}/api/web/auth/v1/user_info`)
  assert.equal(DEFAULT_ENDPOINTS.balanceUrl, `${DEFAULT_API_ORIGIN}/api/web/points/v1/balance`)
  assert.equal(DEFAULT_ENDPOINTS.catalogUrl, `${DEFAULT_API_ORIGIN}/api/web/llm/v2/model_catalog`)
})

test('statusApiOrigin from config or environment replaces every derived address', () => {
  const fromConfig = resolveEndpoints({ statusApiOrigin: 'https://mirror.example.com/' }, {})
  assert.equal(fromConfig.apiOrigin, 'https://mirror.example.com')
  assert.equal(fromConfig.authorizeUrl, 'https://mirror.example.com/authorize')
  assert.equal(fromConfig.userInfoUrl, 'https://mirror.example.com/api/web/auth/v1/user_info')

  const fromEnv = resolveEndpoints({}, { RACCOON_STATUS_API_ORIGIN: 'https://env.example.com' })
  assert.equal(fromEnv.balanceUrl, 'https://env.example.com/api/web/points/v1/balance')

  const configWins = resolveEndpoints(
    { statusApiOrigin: 'https://cfg.example.com' },
    { RACCOON_STATUS_API_ORIGIN: 'https://env.example.com' },
  )
  assert.equal(configWins.apiOrigin, 'https://cfg.example.com')
})

test('explicit per-endpoint overrides win, and bad addresses are rejected', () => {
  const custom = resolveEndpoints({
    statusApiOrigin: 'https://mirror.example.com',
    authorizeUrl: 'https://login.example.com/auth',
    exchangeUrl: 'https://login.example.com/token',
  }, {})
  assert.equal(custom.authorizeUrl, 'https://login.example.com/auth')
  assert.equal(custom.exchangeUrl, 'https://login.example.com/token')
  assert.equal(custom.userInfoUrl, 'https://mirror.example.com/api/web/auth/v1/user_info')

  assert.throws(() => resolveEndpoints({ statusApiOrigin: 'ftp://bad.example.com' }, {}))
  assert.throws(() => resolveEndpoints({ statusApiOrigin: 'not a url' }, {}))
})

test('the login flow uses the configured authorize url', async () => {
  const flow = createLoginFlow({
    authorizeUrl: 'https://login.example.com/authorize',
    exchange: async () => 'token-x',
  })
  try {
    const started = await flow.start({ onToken: async () => ({ label: '账号' }) })
    const url = new URL(started.url)
    assert.equal(url.origin + url.pathname, 'https://login.example.com/authorize')
  } finally { flow.dispose() }
})
