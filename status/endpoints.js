/**
 * 小浣熊上游地址。
 *
 * 这里只保留「默认值」：实际地址优先取插件配置里的显式覆盖
 * （apiOrigin / userInfoUrl / balanceUrl / catalogUrl / authorizeUrl / exchangeUrl），
 * 其次取环境变量 RACCOON_STATUS_API_ORIGIN，最后才回落到默认源站。
 * 账号/模型/登录相关路径统一使用 resolveEndpoints() 的结果；每日签到固定走官网源站（见 checkin.js）。
 */

export const DEFAULT_API_ORIGIN = 'https://xiaohuanxiong.com'

const PATHS = Object.freeze({
  userInfoUrl: '/api/web/auth/v1/user_info',
  balanceUrl: '/api/web/points/v1/balance',
  catalogUrl: '/api/web/llm/v2/model_catalog',
  authorizeUrl: '/authorize',
  exchangeUrl: '/api/web/auth/v1/login_with_authorization_code',
})

function clean(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function requireUrl(value, label) {
  let parsed
  try {
    parsed = new URL(value)
  } catch {
    throw new Error(`小浣熊地址配置无效（${label}）：${value}`)
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`小浣熊地址配置仅支持 http/https（${label}）：${value}`)
  }
  return parsed.toString().replace(/\/+$/, '')
}

function build(origin, overrides) {
  const at = (key, label) => requireUrl(clean(overrides[key]) || `${origin}${PATHS[key]}`, label)
  return Object.freeze({
    apiOrigin: origin,
    userInfoUrl: at('userInfoUrl', 'userInfoUrl'),
    balanceUrl: at('balanceUrl', 'balanceUrl'),
    catalogUrl: at('catalogUrl', 'catalogUrl'),
    authorizeUrl: at('authorizeUrl', 'authorizeUrl'),
    exchangeUrl: at('exchangeUrl', 'exchangeUrl'),
  })
}

/** 不带环境变量时的默认地址集合。 */
export const DEFAULT_ENDPOINTS = build(DEFAULT_API_ORIGIN, {})

/**
 * 解析插件实际要用的地址。
 *
 * @param {object} [config] 插件配置。
 * @param {NodeJS.ProcessEnv} [env] 环境变量，测试可替换。
 */
export function resolveEndpoints(config = {}, env = process.env) {
  const configured = clean(config && config.apiOrigin) || clean(env && env.RACCOON_STATUS_API_ORIGIN) || DEFAULT_API_ORIGIN
  const origin = requireUrl(configured, 'apiOrigin')
  return build(origin, config || {})
}
