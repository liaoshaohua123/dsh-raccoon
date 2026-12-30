/**
 * 商汤小浣熊状态页 —— 宿主半边。
 *
 * 数据只来自 DSH 自己：原始 RACCOON_TOKEN 或当前多账号记录。
 * 另有一条本地来源：小浣熊桌面客户端的登录文件（auth.json），
 * 用来把「桌面端刚换到的登录态」接进当前账号。
 * 上游接口：user_info / points balance / setting_info / income bills / model_catalog。
 *
 * 路由（同源，前缀 /plugins/raccoon-status/v1）：
 *   GET /status   账号 + 积分 + 登录态有效期 + 健康判定（含模型目录）
 *   GET /overview 全部账号的昵称 / 积分 / 有效期总览（表格页一次拿全）
 *   GET /models   只回模型目录
 *   GET /write-context 仅 DSH 所有者可读取设置页写入校验码
 *   GET/POST /accounts 仅登录的所有者可列出、添加、切换、退出或移除本机账号
 *   GET/POST /sync     桌面端登录态：预览、接入当前账号、开关自动跟随
 *   GET/POST /checkin  每日签到：查本地签到状态/历史、手动签到、开关启动自动签到
 *
 */

import { randomBytes, timingSafeEqual } from 'node:crypto'
import { unwatchFile, watchFile } from 'node:fs'
import {
  AccountError, LEGACY_REF as TOKEN_REF, applyToken, changeAccounts, desktopAutoApply,
  listAccountTokens, readAccounts, readSelection, rememberProfile, resolveCurrent, setDesktopOptions,
} from './accounts.js'
import { describeToken, desktopAuthFile, hashToken, readDesktopLogin, tokenIdentity } from './desktop.js'
import { createLoginFlow } from './login.js'
import { resolveEndpoints } from './endpoints.js'
import { CheckinService, beijingDayKey, inspectDailyClaim } from './checkin.js'

export const name = 'raccoon-status'

export const inject = ['webServer', 'credentials', 'configEditor']

const ROUTE = '/plugins/raccoon-status/v1'
const WRITE_HEADER = 'x-raccoon-write-token'

// 本插件在 profile patch 里的行 id；模型勾选写进这一行的 config.enabledModels。
const ADAPTER_ENTRY_ID = 'raccoon'
const ADAPTER_ROUTE = 'raccoon-test'

// 账号信息查询开关（昵称/积分/今日签到状态/签到）。
const ACCOUNT_INFO_QUERY_ENABLED = true

// 桌面端 v1.0.35 的客户端标识；缺这两个头网关会判成非桌面端。
const CLIENT_HEADERS = {
  'X-Client-Platform': 'desktop-windows',
  'X-Client-Version': 'v1.0.35',
}

const DEFAULT_TIMEOUT_MS = 12000
const CACHE_MS = 20000
const SELECTOR_CATALOG_TTL_MS = 60000
// 账号总览的缓存；比单账号短，因为它是「刷新一次看全部」的入口。
const OVERVIEW_CACHE_MS = 12000
// 回放缓存时，超过这个岁数才在界面上标「旧」——刚读过的数据标旧只是噪声。
const OVERVIEW_STALE_MS = 90000
// 总览要按账号逐个打上游；同时最多几条，别把本机连接池占满。
const OVERVIEW_CONCURRENCY = 3
// token 剩余不足该天数判 warn。
const EXPIRY_WARN_DAYS = 5
// 自动接入两次尝试之间的最短间隔，避免登录文件抖动时反复写凭据。
const APPLY_MIN_INTERVAL_MS = 5000
// 桌面端登录文件的轮询间隔；文件只有几百字节。
const WATCH_INTERVAL_MS = 15000

/** 手机号打码，仅用于展示。 */
function maskPhone(value) {
  const s = String(value || '')
  if (s.length < 7) return s ? `${s.slice(0, 1)}***` : ''
  return `${s.slice(0, 3)}****${s.slice(-4)}`
}

/** 带超时与统一错误映射的上游 GET。 */
async function fetchJson(url, token, timeoutMs) {
  let response
  try {
    response = await fetch(url, {
      method: 'GET',
      redirect: 'error',
      headers: {
        ...CLIENT_HEADERS,
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    const aborted = error && (error.name === 'TimeoutError' || error.name === 'AbortError')
    const wrapped = new Error(aborted ? '请求小浣熊接口超时' : '无法连接小浣熊服务')
    wrapped.code = aborted ? 'TIMEOUT' : 'TRANSPORT'
    throw wrapped
  }

  let text = ''
  try {
    text = await response.text()
  } catch {
    const error = new Error('读取小浣熊响应失败')
    error.code = 'TRANSPORT'
    throw error
  }
  if (!response.ok) {
    // 只有 401 才说明凭据不被接受；403 / 429 是上游拒绝了这次调用（风控或限流），
    // 凭据本身可能完全有效，不能提示用户去重新登录。
    const error = new Error(response.status === 401
      ? '小浣熊未接受当前账号的凭据'
      : response.status === 403
        ? '小浣熊接口暂时拒绝访问（HTTP 403）'
        : response.status === 429
          ? '小浣熊接口限流（HTTP 429），请稍后再试'
          : `小浣熊接口返回 HTTP ${response.status}`)
    error.code = response.status === 401 ? 'AUTH' : response.status === 429 ? 'RATE_LIMIT' : 'UPSTREAM'
    error.status = response.status
    throw error
  }
  let json
  try {
    json = JSON.parse(text)
  } catch {
    const error = new Error('小浣熊接口返回了无法解析的数据')
    error.code = 'MALFORMED'
    throw error
  }
  // 业务信封：{ biz_code:'OK', code:0, data:{...} }
  const bizBad = json && typeof json === 'object'
    && ((json.code !== undefined && json.code !== 0 && json.code !== '0')
      || (json.biz_code !== undefined && json.biz_code !== 'OK' && json.biz_code !== 'ok'))
  if (bizBad) {
    const code = [json.biz_code, json.code].find(value => typeof value === 'number' && Number.isFinite(value))
    const error = new Error(code === undefined ? '小浣熊接口返回业务错误' : `小浣熊业务错误（${code}）`)
    error.code = 'BIZ'
    error.bizCode = json.biz_code || json.code
    throw error
  }
  return json && typeof json === 'object' && json.data !== undefined ? json.data : json
}

/** 归一化模型目录：只保留有 id 的条目，带倍率 / 促销 / 能力。 */
function normalizeCatalog(data) {
  const out = []
  const categories = Array.isArray(data && data.categories) ? data.categories : []
  for (const cat of categories) {
    const models = Array.isArray(cat && cat.models) ? cat.models : []
    for (const m of models) {
      if (!m || typeof m !== 'object') continue
      const id = typeof m.name === 'string' ? m.name : (typeof m.model_name === 'string' ? m.model_name : '')
      if (!id) continue
      const params = m.params && typeof m.params === 'object' ? m.params : {}
      const think = params.raccoon_thinking && typeof params.raccoon_thinking === 'object' ? params.raccoon_thinking : null
      const tags = Array.isArray(m.tags) ? m.tags.filter((t) => typeof t === 'string') : []
      const discounts = Array.isArray(m.billing_discounts)
        ? m.billing_discounts.filter((d) => d && typeof d === 'object').map((d) => ({
          name: typeof d.name === 'string' ? d.name : '',
          multiplier: Number.isFinite(d.multiplier) ? d.multiplier : null,
          active: d.active === true,
          endAt: typeof d.end_at === 'string' ? d.end_at : null,
        }))
        : []
      out.push({
        id,
        label: typeof m.description === 'string' && m.description ? m.description : id,
        description: typeof m.display_description === 'string' ? m.display_description : '',
        visible: m.visible === true,
        category: typeof m.billing_category === 'string' ? m.billing_category : '',
        multiplier: Number.isFinite(m.billing_multiplier) ? m.billing_multiplier : null,
        effectiveMultiplier: Number.isFinite(m.billing_effective_multiplier) ? m.billing_effective_multiplier : null,
        billingStatus: typeof m.billing_status === 'string' ? m.billing_status : '',
        billingNote: typeof m.billing_status_note === 'string' ? m.billing_status_note : '',
        discounts,
        vision: tags.includes('vision'),
        contextWindow: Number.isFinite(params.context_window) ? params.context_window : null,
        maxTokens: Number.isFinite(params.max_tokens) ? params.max_tokens : null,
        thinking: think ? {
          supported: think.supported === true,
          canDisable: think.can_disable === true,
          defaultLevel: typeof think.default_level === 'string' ? think.default_level : '',
          levels: Array.isArray(think.display_levels)
            ? think.display_levels.filter((l) => l && typeof l === 'object')
              .map((l) => ({ value: l.value, label: l.label }))
            : [],
        } : null,
        group: typeof cat.type === 'string' ? cat.type : 'chat',
      })
    }
  }
  return out
}

function pricingBadges(models) {
  const badges = new Map()
  for (const row of models) {
    const effective = Number.isFinite(row.effectiveMultiplier) && row.effectiveMultiplier >= 0 ? row.effectiveMultiplier : null
    const base = Number.isFinite(row.multiplier) && row.multiplier >= 0 ? row.multiplier : null
    if (effective === 0) {
      badges.set(row.id, {
        text: row.billingStatus === 'limited_free' ? { zh: '限免', en: 'Limited free' } : { zh: '免费', en: 'Free' },
        tone: 'success',
      })
    } else if (effective !== null) {
      badges.set(row.id, { text: `×${effective}`, tone: base !== null && effective < base ? 'success' : 'neutral' })
    } else if (base !== null) {
      badges.set(row.id, { text: { zh: `标价 ×${base}`, en: `List ×${base}` }, tone: 'neutral' })
    }
  }
  return badges
}

/** 有效期 + 上游可达性 + 目录结果 → 健康判定。 */
function judgeHealth({ tokenInfo, balance, catalog, errors }) {
  const reasons = []
  let level = 'ok'

  if (!tokenInfo || tokenInfo.valid === false) {
    level = 'error'
    reasons.push(tokenInfo && tokenInfo.reason ? tokenInfo.reason : '登录态不可用')
  } else if (tokenInfo.expired) {
    level = 'error'
    reasons.push('access_token 已过期')
  } else if (typeof tokenInfo.daysLeft === 'number' && tokenInfo.daysLeft <= EXPIRY_WARN_DAYS) {
    level = 'warn'
    reasons.push(`access_token 将在 ${Math.max(0, Math.floor(tokenInfo.daysLeft))} 天后过期`)
  }

  for (const [label, message] of [['账号接口', errors.account], ['积分接口', errors.balance], ['模型目录', errors.catalog]]) {
    if (!message) continue
    level = level === 'error' ? 'error' : 'warn'
    reasons.push(`${label}：${message}`)
  }

  if (balance && Number.isFinite(balance.availablePoints) && balance.availablePoints <= 0) {
    level = 'error'
    reasons.push('可用积分为 0')
  } else if (balance && Number.isFinite(balance.availablePoints) && balance.availablePoints < 200) {
    if (level === 'ok') level = 'warn'
    reasons.push(`可用积分偏低（${balance.availablePoints}）`)
  }

  if (catalog && catalog.length === 0 && !errors.catalog) {
    if (level === 'ok') level = 'warn'
    reasons.push('模型目录为空')
  }

  if (level === 'ok' && reasons.length === 0) reasons.push('登录态有效、上游可达、积分正常')
  return { level, reasons }
}

/** 桌面端登录文件读不到时的说明。 */
function desktopReasonText(reason) {
  switch (reason) {
    case 'missing': return '没有找到桌面端登录文件（桌面端未安装或从未登录过）。'
    case 'not-file': return '桌面端登录路径不是文件。'
    case 'too-large': return '桌面端登录文件异常偏大，已跳过。'
    case 'unparsable': return '桌面端登录文件不是合法 JSON，已跳过。'
    case 'no-token': return '桌面端登录文件里没有可用的 access_token。'
    default: return '读取桌面端登录文件失败。'
  }
}

/**
 * 比较桌面端登录态与当前账号，决定自动跟随要不要动手。
 *
 * 关键区别是「同一账号换 token」和「账号不同」：
 *   - 同一 `sub`、桌面端签发更新 → 自动替换老 token（`desktop-newer`）。
 *   - `sub` 不同 → 只提示（`other-account`），由用户点「接入」保存到账号列表。
 */
function planSync({ login, currentValue, currentId, rejected }) {
  const desktop = login.found ? describeToken(login.token) : null
  const current = currentValue ? describeToken(currentValue) : null
  if (!login.found) return { reason: 'desktop-missing', apply: false, desktop: null, current }
  if (desktop.expired === true) return { reason: 'desktop-expired', apply: false, desktop, current }
  if (currentValue && hashToken(currentValue) === login.hash) return { reason: 'same', apply: false, desktop, current }
  if (!currentValue || !currentId) return { reason: 'no-account', apply: false, desktop, current }

  const sameAccount = tokenIdentity(currentValue) === tokenIdentity(login.token)
  const currentIssued = current?.issuedAt ? Date.parse(current.issuedAt) : NaN
  const desktopIssued = desktop.issuedAt ? Date.parse(desktop.issuedAt) : NaN
  const comparisons = Number.isFinite(currentIssued) && Number.isFinite(desktopIssued) ? desktopIssued - currentIssued : null

  if (!sameAccount) return { reason: 'other-account', apply: false, desktop, current }
  // 同一账号：桌面端更新、或当前凭据已经不可用，都可以直接接。
  if (comparisons !== null && comparisons > 0) return { reason: 'desktop-newer', apply: true, desktop, current }
  if (rejected === true || current?.expired === true) return { reason: 'current-unusable', apply: true, desktop, current }
  return { reason: 'desktop-older', apply: false, desktop, current }
}

function createStatus(ctx, endpoints, desktopAuthPath) {
  const now = () => Date.now()
  let cache = null
  let catalogEntry = null
  let catalogDisposed = false
  // 总览页每一行的缓存，按凭据指纹存；切换账号/删除后由 accept() 清空。
  const overviewCache = new Map()
  // 上次上游明确拒绝的账号 id；用于判断要不要用桌面端登录态兜底。
  let rejectedId = null
  let lastAppliedAt = null
  let lastAttemptAt = 0

  async function readToken() {
    try {
      const [selection, resolved] = await Promise.all([
        readSelection(ctx.credentials),
        resolveCurrent(ctx.credentials),
      ])
      const value = resolved && typeof resolved.value === 'string' ? resolved.value.trim() : ''
      if (!value) {
        return { ok: false, reason: 'missing', id: null, error: '当前没有登录账号。请在「账号管理」登录或启用已保存账号。' }
      }
      if (!/^[\x21-\x7e]+$/.test(value)) {
        return { ok: false, reason: 'invalid_token', id: selection.active, error: '保存的凭据格式无效（含不可用于请求头的字符）。' }
      }
      return { ok: true, token: value, id: selection.active, source: resolved.source || '' }
    } catch {
      return { ok: false, reason: 'unreadable', id: null, error: '读取小浣熊凭据失败。' }
    }
  }

  async function snapshot({ withCatalog = true, timeoutMs = DEFAULT_TIMEOUT_MS, sideEffect = true } = {}, auth) {
    const checkedAt = new Date(now()).toISOString()
    auth ??= await readToken()

    if (!auth.ok) {
      return {
        ok: false,
        checkedAt,
        credential: { ref: TOKEN_REF, configured: false, reason: auth.reason },
        token: { valid: false, reason: auth.error, expired: null, expiresAt: null, issuedAt: null, daysLeft: null },
        account: null,
        balance: null,
        models: [],
        modelCount: 0,
        health: { level: 'error', reasons: [auth.error] },
      }
    }

    const tokenInfo = describeToken(auth.token)
    if (!ACCOUNT_INFO_QUERY_ENABLED) {
      return {
        ok: true,
        checkedAt,
        credential: { ref: TOKEN_REF, configured: true, source: auth.source, rejected: false },
        token: tokenInfo,
        account: null,
        balance: null,
        models: [],
        modelCount: 0,
        health: { level: 'ok', reasons: ['账号信息查询已临时关闭'] },
        queryDisabled: true,
      }
    }
    const errors = {}
    let account = null
    let balance = null
    let catalog = []
    let credentialRejected = false

    if (tokenInfo.expired) {
      errors.account = '登录态已过期，未发起上游请求'
      errors.balance = errors.account
      if (withCatalog) errors.catalog = errors.account
    } else {
      const [acctRes, balRes, catRes] = await Promise.allSettled([
        fetchJson(endpoints.userInfoUrl, auth.token, timeoutMs),
        fetchJson(endpoints.balanceUrl, auth.token, timeoutMs),
        withCatalog ? fetchJson(endpoints.catalogUrl, auth.token, timeoutMs) : Promise.resolve(null),
      ])

      if (acctRes.status === 'fulfilled' && acctRes.value) {
        const d = acctRes.value
        account = {
          name: typeof d.name === 'string' ? d.name : '',
          phone: maskPhone(d.phone),
          id: d.id === undefined || d.id === null ? null : String(d.id),
          createdAt: typeof d.created_at === 'string' ? d.created_at : null,
          isTodayRegister: d.is_today_register === true,
          wechatBound: d.wechat_bound === true,
          proOfficeEnabled: d.pro_office_enabled === true,
          orgs: Array.isArray(d.orgs) ? d.orgs.length : 0,
          trustedDevice: d.trusted_device && typeof d.trusted_device === 'object'
            ? {
              bound: d.trusted_device.bound === true,
              trusted: d.trusted_device.trusted === true,
              needsRelogin: d.trusted_device.needs_relogin === true,
            }
            : null,
        }
      } else if (acctRes.status === 'rejected') {
        credentialRejected = acctRes.reason?.code === 'AUTH' || String(acctRes.reason?.bizCode) === '200003'
        errors.account = (acctRes.reason && acctRes.reason.message) || '账号信息获取失败'
      }

      if (balRes.status === 'fulfilled' && balRes.value) {
        const d = balRes.value
        balance = {
          availablePoints: Number.isFinite(d.available_points) ? d.available_points : null,
          dailyPoints: Number.isFinite(d.daily_points) ? d.daily_points : null,
          monthlyPoints: Number.isFinite(d.monthly_points) ? d.monthly_points : null,
          rewardPoints: Number.isFinite(d.reward_points) ? d.reward_points : null,
          topupPoints: Number.isFinite(d.topup_points) ? d.topup_points : null,
          enterpriseTopupPoints: Number.isFinite(d.enterprise_topup_points) ? d.enterprise_topup_points : null,
          totalChargeablePoints: Number.isFinite(d.total_chargeable_points) ? d.total_chargeable_points : null,
          ownerType: typeof d.owner_type === 'string' ? d.owner_type : '',
        }
      } else if (balRes.status === 'rejected') {
        errors.balance = (balRes.reason && balRes.reason.message) || '积分获取失败'
      }

      if (withCatalog) {
        if (catRes.status === 'fulfilled' && catRes.value) {
          catalog = normalizeCatalog(catRes.value)
        } else if (catRes.status === 'rejected') {
          errors.catalog = (catRes.reason && catRes.reason.message) || '模型目录获取失败'
        }
      }
    }

    // 认出来了就把昵称/手机号记进账号簿，列表里一眼能对上人。
    // 昵称同时是这一行的默认名字（没手工改过备注时跟着昵称走）。
    let remembered = null
    if (account && auth.id) {
      if (sideEffect) {
        void rememberProfile(ctx.credentials, auth.id, { name: account.name, phone: account.phone }).catch(() => {})
      } else {
        remembered = await rememberProfile(ctx.credentials, auth.id, { name: account.name, phone: account.phone })
          .catch(() => null)
      }
    }
    if (sideEffect) rejectedId = credentialRejected ? auth.id : null

    return {
      ok: !errors.account && !errors.balance,
      checkedAt,
      credential: { ref: TOKEN_REF, configured: true, source: auth.source, rejected: credentialRejected },
      token: tokenInfo,
      account,
      balance,
      models: catalog,
      modelCount: catalog.length,
      visibleModelCount: catalog.filter((m) => m.visible).length,
      errors: Object.keys(errors).length ? errors : undefined,
      health: judgeHealth({ tokenInfo, balance, catalog: withCatalog ? catalog : null, errors }),
      ...(remembered ? { label: remembered.label } : {}),
    }
  }

  /** 桌面端登录态视图：只给状态与时间，不给 token。 */
  function viewOf({ login, plan, autoApply, state }) {
    const base = {
      enabled: autoApply,
      file: login.file,
      found: login.found,
      state,
      reason: plan.reason,
      appliedAt: lastAppliedAt,
      auto: plan.apply,
    }
    if (!login.found) return { ...base, message: desktopReasonText(login.reason) }
    return {
      ...base,
      updatedAt: login.updatedAt,
      updatedFromLogin: login.updatedAt,
      expiresAt: plan.desktop ? plan.desktop.expiresAt : null,
      daysLeft: plan.desktop ? plan.desktop.daysLeft : null,
      expired: plan.desktop ? plan.desktop.expired : null,
      issuedAt: plan.desktop ? plan.desktop.issuedAt : null,
      current: plan.current ? {
        issuedAt: plan.current.issuedAt,
        expiresAt: plan.current.expiresAt,
        daysLeft: plan.current.daysLeft,
        expired: plan.current.expired,
      } : null,
    }
  }

  /** 读桌面端 + 当前邮箱状状态，给出计划；read() 与 /sync 共用。 */
  async function inspect() {
    const [autoApply, login, auth] = await Promise.all([
      desktopAutoApply(ctx.credentials),
      readDesktopLogin({ file: desktopAuthPath }),
      readToken(),
    ])
    const plan = planSync({
      login,
      currentValue: auth.ok ? auth.token : '',
      currentId: auth.id,
      rejected: auth.ok && rejectedId === auth.id,
    })
    return { autoApply, login, auth, plan }
  }

  /**
   * 把桌面端登录态接进账号簿。
   *
   * `force`（用户点「立即接入」）总是建/更新一条账号；
   * 自动跟随只处理「同一账号换 token」，另一个账号一律留给用户确认。
   */
  async function applyDesktop(force = false) {
    const expected = await readSelection(ctx.credentials)
    const { login, plan, autoApply } = await inspect()
    if (!force && !autoApply) return { skipped: 'disabled', target: null, label: null }
    if (!login.found) throw new AccountError(409, desktopReasonText(login.reason))
    if (plan.desktop && plan.desktop.expired === true) {
      throw new AccountError(409, '桌面端登录态已过期，请先在桌面端重新登录。')
    }
    if (!force && plan.reason === 'same') return { skipped: 'same', target: null, label: null }
    const result = await applyToken(ctx.credentials, login.token, { expected, mode: force ? 'desktop' : 'auto' })
    lastAppliedAt = new Date(now()).toISOString()
    rejectedId = null
    cache = null
    return result
  }

  async function read({ force = false, withCatalog = true } = {}) {
    const { autoApply, login, plan, auth: firstAuth } = await inspect()

    // 自动跟随：只在计划允许、且距上次尝试超过冷却时间时写一次。
    let applied = null
    let auth = firstAuth
    if (autoApply && plan.apply && now() - lastAttemptAt >= APPLY_MIN_INTERVAL_MS) {
      lastAttemptAt = now()
      try {
        applied = await applyDesktop(false)
        if (applied.skipped) applied = null
        auth = await readToken()
      } catch {
        applied = null
      }
    }

    const tag = auth.ok ? hashToken(auth.token) : null
    let value
    if (!force && tag !== null && cache?.tag === tag && cache.withCatalog === withCatalog && now() - cache.at < CACHE_MS) {
      value = { ...cache.value, cached: true }
    } else {
      const snap = await snapshot({ withCatalog }, auth)
      if (tag !== null) cache = { at: now(), tag, withCatalog, value: snap }
      value = { ...snap, cached: false }
    }

    // 接入后再取一次计划，界面上显示的是「已接上」而不是「待接入」。
    const after = applied ? await inspect() : { autoApply, login, plan }
    const state = !after.login.found ? 'unavailable'
      : applied ? 'applied'
        : after.plan.reason === 'same' ? 'same'
          : after.plan.reason === 'other-account' ? 'other'
            : (after.autoApply && after.plan.apply ? 'pending' : 'idle')
    return {
      ...value,
      desktop: viewOf({ login: after.login, plan: after.plan, autoApply: after.autoApply, state }),
      desktopApplied: applied ? { target: applied.target, label: applied.label } : null,
    }
  }

  /** 刚接入一份新凭据：清掉「上次被上游拒绝」的判定，别让桌面端旧登录态把它盖回去。 */
  function invalidate() {
    cache = null
    overviewCache.clear()
  }

  function accept() {
    rejectedId = null
    invalidate()
  }

  function catalogFor(auth) {
    const tag = hashToken(auth.token)
    if (catalogEntry?.tag !== tag) catalogEntry = { tag, badges: new Map(), models: [], at: 0, pending: null }
    return catalogEntry
  }

  function refreshCatalog(entry, token) {
    if (entry.pending) return entry.pending
    const checkedAt = new Date(now()).toISOString()
    entry.pending = (async () => {
      try {
        const models = normalizeCatalog(await fetchJson(endpoints.catalogUrl, token, DEFAULT_TIMEOUT_MS))
        return { ok: true, checkedAt, models }
      } catch (error) {
        return { ok: false, checkedAt, models: [], error: error.message }
      }
    })().then(result => {
      entry.pending = null
      entry.at = now()
      const badges = pricingBadges(result.models)
      // 目录请求失败时保留上一份可用目录，别把模型选择栏清空。
      const models = result.ok ? result.models : (entry.models ?? [])
      const changed = JSON.stringify([...entry.badges]) !== JSON.stringify([...badges])
        || JSON.stringify(entry.models ?? []) !== JSON.stringify(models)
      entry.badges = badges
      entry.models = models
      if (changed && catalogEntry === entry && !catalogDisposed) ctx.emit('llm/models-updated', ADAPTER_ROUTE)
      return result
    })
    return entry.pending
  }

  async function models() {
    const checkedAt = new Date(now()).toISOString()
    const auth = await readToken()
    if (!auth.ok) return { ok: false, checkedAt, models: [], noCredential: auth.reason === 'missing', error: auth.error }
    if (describeToken(auth.token).expired) return { ok: false, checkedAt, models: [], error: '登录态已过期，请到「账号管理」重新登录。' }
    return refreshCatalog(catalogFor(auth), auth.token)
  }

  // Model discovery must not block on a price request. The event refreshes the
  // picker's shared directory as soon as the pricing and catalog snapshot is available.
  async function selectorCatalog() {
    const auth = await readToken()
    if (catalogDisposed || !auth.ok || describeToken(auth.token).expired) return { badges: new Map(), models: [] }
    const entry = catalogFor(auth)
    if (now() - entry.at >= SELECTOR_CATALOG_TTL_MS) void refreshCatalog(entry, auth.token).catch(() => {})
    return { badges: entry.badges, models: entry.models ?? [] }
  }

  async function selectorBadges() {
    return (await selectorCatalog()).badges
  }

  function disposeCatalog() {
    catalogDisposed = true
    catalogEntry = null
  }

  /** 一个账号的上游快照：昵称、积分、有效期、今日签到。任何失败只落在这一行上。 */
  async function probeAccount(row, timeoutMs) {
    // 这一行数据自己的读取时间：表格要能说清「这条积分是什么时候的」。
    const fetchedAt = new Date(now()).toISOString()
    const info = describeToken(row.token)
    const base = {
      id: row.id,
      label: row.label,
      name: row.name || '',
      phone: row.phone || '',
      customLabel: row.customLabel === true,
      fromLegacy: row.fromLegacy === true,
      token: info,
      account: null,
      balance: null,
      rejected: false,
      error: null,
      fetchedAt,
      daily: { day: beijingDayKey(now()), status: 'unknown' },
    }
    if (info.expired === true) {
      return {
        ...base,
        error: '登录态已过期',
        health: { level: 'error', reasons: ['登录态已过期，需要重新登录'] },
      }
    }
    const [acctRes, balRes, dailyRes] = await Promise.allSettled([
      fetchJson(endpoints.userInfoUrl, row.token, timeoutMs),
      fetchJson(endpoints.balanceUrl, row.token, timeoutMs),
      inspectDailyClaim({ token: row.token, identity: tokenIdentity(row.token), orgCode: row.orgCode || '', mode: 'overview', timeoutMs, now }),
    ])
    const errors = {}
    let account = null
    let balance = null
    let rejected = false
    if (acctRes.status === 'fulfilled' && acctRes.value) {
      const d = acctRes.value
      account = {
        name: typeof d.name === 'string' ? d.name : '',
        phone: maskPhone(d.phone),
        id: d.id === undefined || d.id === null ? null : String(d.id),
        createdAt: typeof d.created_at === 'string' ? d.created_at : null,
        wechatBound: d.wechat_bound === true,
        proOfficeEnabled: d.pro_office_enabled === true,
        orgs: Array.isArray(d.orgs) ? d.orgs.length : 0,
        trustedDevice: d.trusted_device && typeof d.trusted_device === 'object'
          ? {
            bound: d.trusted_device.bound === true,
            trusted: d.trusted_device.trusted === true,
            needsRelogin: d.trusted_device.needs_relogin === true,
          }
          : null,
      }
    } else if (acctRes.status === 'rejected') {
      rejected = acctRes.reason?.code === 'AUTH' || String(acctRes.reason?.bizCode) === '200003'
      errors.account = (acctRes.reason && acctRes.reason.message) || '账号信息获取失败'
    }
    if (balRes.status === 'fulfilled' && balRes.value) {
      const d = balRes.value
      balance = {
        availablePoints: Number.isFinite(d.available_points) ? d.available_points : null,
        dailyPoints: Number.isFinite(d.daily_points) ? d.daily_points : null,
        monthlyPoints: Number.isFinite(d.monthly_points) ? d.monthly_points : null,
        rewardPoints: Number.isFinite(d.reward_points) ? d.reward_points : null,
        topupPoints: Number.isFinite(d.topup_points) ? d.topup_points : null,
        enterpriseTopupPoints: Number.isFinite(d.enterprise_topup_points) ? d.enterprise_topup_points : null,
        totalChargeablePoints: Number.isFinite(d.total_chargeable_points) ? d.total_chargeable_points : null,
        ownerType: typeof d.owner_type === 'string' ? d.owner_type : '',
      }
    } else if (balRes.status === 'rejected') {
      errors.balance = (balRes.reason && balRes.reason.message) || '积分获取失败'
    }
    // 昵称是这一行的默认名字：记进账号簿，下次打开列表就直接显示昵称。
    let label = row.label
    if (account && account.name) {
      const remembered = await rememberProfile(ctx.credentials, row.id, { name: account.name, phone: account.phone })
        .catch(() => null)
      if (remembered && remembered.label) label = remembered.label
    }
    // 只投影显示字段。热重载时若仍缓存旧版预检模块，兼容其只读结果。
    const snapshot = dailyRes.status === 'fulfilled' ? dailyRes.value : null
    const dailyStatus = snapshot?.kind === 'already' ? 'claimed' : snapshot?.kind === 'need_captcha' ? 'claimable' : snapshot?.status
    const daily = snapshot?.day === base.daily.day && ['claimed', 'claimable', 'unavailable'].includes(dailyStatus)
      ? { day: snapshot.day, status: dailyStatus, points: Number(snapshot.points) || 0 } : base.daily
    return {
      ...base,
      label,
      name: account?.name || row.name || '',
      phone: account?.phone || row.phone || '',
      daily,
      account,
      balance,
      rejected,
      error: errors.account || errors.balance || null,
      health: judgeHealth({ tokenInfo: info, balance, catalog: null, errors }),
    }
  }

  /** 限流并发：按行限制同时探测的账号数。 */
  async function mapLimit(items, limit, worker) {
    const out = new Array(items.length)
    let next = 0
    const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (true) {
        const index = next
        next += 1
        if (index >= items.length) return
        out[index] = await worker(items[index], index)
      }
    })
    await Promise.all(runners)
    return out
  }

  /**
   * 全部账号总览：表格页一次拿全。
   *
   * 永远返回全部账号的元数据（昵称、有效期这些本地就能算），
   * `scope` 只决定这一轮向上游探哪几行：
   *   - `active`：只探当前启用的那一个（打开设置页时的自动刷新，快）；
   *   - `one`：只探 `id` 指定的那一个（表格里点「未读取」时）；
   *   - `all`：全部探一遍（点「刷新全部」时）。单个账号失败不影响其它行。
   * 这一轮没探到的行，回放上一次探到的结果并标 `stale`；从没探过的标 `unread`。
   */
  async function overview({ force = false, scope = 'all', id = null, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    const checkedAt = new Date(now()).toISOString()
    const today = beijingDayKey(now())
    let book
    try {
      book = await listAccountTokens(ctx.credentials)
    } catch {
      return {
        ok: false, checkedAt, scope, error: '读取小浣熊账号簿失败。', accounts: [], activeId: null,
        totals: { count: 0, ok: 0, warn: 0, error: 0, expiring: 0, unread: 0 },
      }
    }
    if (!ACCOUNT_INFO_QUERY_ENABLED) {
      const accounts = book.accounts.map(row => ({
        id: row.id,
        label: row.label,
        name: row.name || '',
        phone: row.phone || '',
        customLabel: row.customLabel === true,
        fromLegacy: row.fromLegacy === true,
        token: describeToken(row.token),
        account: null,
        balance: null,
        rejected: false,
        error: null,
        health: null,
        cached: false,
        stale: false,
        unread: false,
        queryDisabled: true,
        daily: { day: today, status: 'unknown' },
      }))
      return {
        ok: true,
        checkedAt,
        today,
        scope,
        activeId: book.activeId,
        limit: book.limit,
        accounts,
        totals: {
          count: accounts.length, ok: 0, warn: 0, error: 0, unread: 0,
          expiring: accounts.filter(row => row.token.expired !== true
            && typeof row.token.daysLeft === 'number' && row.token.daysLeft <= EXPIRY_WARN_DAYS).length,
        },
        desktop: book.desktop,
        queryDisabled: true,
      }
    }
    const targets = scope === 'active' ? book.accounts.filter(row => row.id === book.activeId)
      : scope === 'one' ? book.accounts.filter(row => row.id === id)
        : book.accounts

    const probed = new Map()
    await mapLimit(targets, OVERVIEW_CONCURRENCY, async row => {
      const tag = hashToken(row.token)
      const hit = overviewCache.get(tag)
      if (!force && hit && now() - hit.at < OVERVIEW_CACHE_MS && hit.value.daily?.day === beijingDayKey(now())) {
        probed.set(row.id, { ...hit.value, cached: true, stale: false })
        return
      }
      let value
      try {
        value = await probeAccount(row, timeoutMs)
      } catch (error) {
        value = {
          id: row.id, label: row.label, name: row.name || '', phone: row.phone || '',
          customLabel: row.customLabel === true, fromLegacy: row.fromLegacy === true,
          token: describeToken(row.token), account: null, balance: null, rejected: false,
          error: (error && error.message) || '读取失败',
          health: { level: 'error', reasons: [(error && error.message) || '读取失败'] },
        }
      }
      overviewCache.set(tag, { at: now(), value })
      probed.set(row.id, { ...value, cached: false, stale: false })
    })

    const accounts = book.accounts.map(row => {
      const base = {
        id: row.id,
        label: row.label,
        name: row.name || '',
        phone: row.phone || '',
        customLabel: row.customLabel === true,
        fromLegacy: row.fromLegacy === true,
        token: describeToken(row.token),
      }
      const fresh = probed.get(row.id)
      if (fresh) return { ...base, ...fresh, id: row.id, label: fresh.label || row.label }
      const hit = overviewCache.get(hashToken(row.token))
      if (hit) {
        return {
          ...base, ...hit.value, id: row.id, label: hit.value.label || row.label,
          cached: true, stale: now() - hit.at > OVERVIEW_STALE_MS,
        }
      }
      return {
        ...base,
        account: null, balance: null, rejected: false, error: null,
        health: null, cached: false, stale: false, unread: true,
      }
    })
    for (const row of accounts) {
      if (row.daily?.day !== today) row.daily = { day: today, status: 'unknown' }
    }
    const totals = {
      count: book.accounts.length,
      ok: accounts.filter(row => row.health && row.health.level === 'ok').length,
      warn: accounts.filter(row => row.health && row.health.level === 'warn').length,
      error: accounts.filter(row => row.health && row.health.level === 'error').length,
      unread: accounts.filter(row => !row.health).length,
      expiring: book.accounts.filter(row => {
        const info = describeToken(row.token)
        return info.expired !== true && typeof info.daysLeft === 'number' && info.daysLeft <= EXPIRY_WARN_DAYS
      }).length,
    }
    return {
      ok: true,
      checkedAt,
      today,
      scope,
      activeId: book.activeId,
      limit: book.limit,
      accounts,
      totals,
      desktop: book.desktop,
    }
  }

  return { read, inspect, applyDesktop, accept, invalidate, models, selectorBadges, selectorCatalog, disposeCatalog, overview, probeAccount }
}

function json(res, status, body) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(JSON.stringify(body))
}

/** 读请求体（限 JSON，带大小上限）。 */
async function readJson(req, limit = 64 * 1024) {
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) {
    throw Object.assign(new Error('请求须为 JSON'), { status: 415 })
  }
  const chunks = []
  let total = 0
  for await (const part of req) {
    total += part.length
    if (total > limit) throw Object.assign(new Error('请求体超过大小限制'), { status: 413 })
    chunks.push(part)
  }
  try {
    return JSON.parse(Buffer.concat(chunks, total).toString('utf8'))
  } catch {
    throw Object.assign(new Error('请求 JSON 格式有误'), { status: 400 })
  }
}

/** 找到 adapter 那一行；找不到时返回 null（插件被卸掉、或 id 被改过）。 */
function adapterEntry(ctx) {
  try {
    return ctx.configEditor.entries().find((entry) => entry.options.id === ADAPTER_ENTRY_ID) ?? null
  } catch {
    return null
  }
}

/** 读当前生效的勾选值（含继承层）；空数组表示不限制。 */
function currentEnabled(ctx, entry) {
  try {
    const row = ctx.configEditor.configuration().find((item) => item.entry === entry)
    const merged = { ...(row?.inherited ?? {}), ...(row?.override ?? {}) }
    const list = merged.enabledModels
    return Array.isArray(list) ? list.filter((id) => typeof id === 'string') : []
  } catch {
    return []
  }
}

const MODEL_LIMIT_FIELDS = ['contextWindow', 'maxTokens']
const MAX_MODEL_OVERRIDES = 200

/** 校验并归一化模型容量覆盖：{ [id]: { contextWindow?: 正整数, maxTokens?: 正整数 } }。 */
function normalizeModelOverrides(input) {
  if (input === undefined) return { ok: true, value: undefined }
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: 'modelOverrides 必须是以模型 id 为键的对象。' }
  }
  const entries = Object.entries(input)
  if (entries.length > MAX_MODEL_OVERRIDES) {
    return { ok: false, error: `模型容量覆盖项过多（最多 ${MAX_MODEL_OVERRIDES} 个）。` }
  }
  const out = {}
  for (const [id, row] of entries) {
    if (typeof id !== 'string' || !id.trim()) {
      return { ok: false, error: '模型 id 必须是非空字符串。' }
    }
    if (row === null || typeof row !== 'object' || Array.isArray(row)) {
      return { ok: false, error: `模型 ${id} 的容量设置必须是对象。` }
    }
    const next = {}
    for (const field of MODEL_LIMIT_FIELDS) {
      const raw = row[field]
      if (raw === undefined || raw === null) continue
      if (!Number.isSafeInteger(raw) || raw < 1) {
        return {
          ok: false,
          error: `${id} 的${field === 'contextWindow' ? '上下文窗口' : '最大输出量'}必须是正整数 token 数。`,
        }
      }
      next[field] = raw
    }
    if (Object.keys(next).length > 0) out[id] = next
  }
  return { ok: true, value: out }
}

/** 读当前生效的模型容量覆盖（含继承层）；坏数据当作没填。 */
function currentModelOverrides(ctx, entry) {
  try {
    const row = ctx.configEditor.configuration().find((item) => item.entry === entry)
    const merged = { ...(row?.inherited ?? {}), ...(row?.override ?? {}) }
    const checked = normalizeModelOverrides(merged.modelOverrides ?? {})
    return checked.ok && checked.value ? checked.value : {}
  } catch {
    return {}
  }
}

export function apply(ctx, config = {}) {
  const webServer = ctx.get('webServer') ?? ctx.webServer
  if (!webServer) return

  const endpoints = resolveEndpoints(config)
  const desktopAuthPath = desktopAuthFile(config)
  const status = createStatus(ctx, endpoints, desktopAuthPath)
  const checkin = new CheckinService({
    listAccounts: () => listAccountTokens(ctx.credentials),
    stateDir: config?.stateDir || undefined,
    autoCheckinDefault: config?.autoCheckin === true,
    // 签到可能改变积分余额：清掉总览/状态缓存，下一次读取拿最新值。
    onCompleted: () => status.invalidate(),
  })
  ctx.effect(() => () => checkin.stop())
  // 启动自动签到默认关闭；用户在「账号管理 → 每日积分」开启后，每次启动给当前启用账号签一次。
  if (ACCOUNT_INFO_QUERY_ENABLED) {
    void checkin.start().then((outcome) => {
      if (!outcome || !outcome.ran) return
      if (outcome.error) ctx.logger?.warn?.('raccoon-status: 启动自动签到失败：%s', outcome.error)
      else ctx.logger?.info?.('raccoon-status: 启动自动签到已执行：%s', outcome.result?.message || '已完成')
    }).catch(() => {})
  }
  ctx.provide('raccoonModelPricing', {
    selectorBadges: status.selectorBadges,
    selectorCatalog: status.selectorCatalog,
  })
  ctx.effect(() => status.disposeCatalog)
  // Desktop validates the app origin before forwarding, then strips Origin and
  // Sec-Fetch-Site. Never treat absent headers alone as permission to write.
  const writeToken = randomBytes(32).toString('hex')
  const expectedToken = Buffer.from(writeToken, 'ascii')
  // 网页登录：本机回环 + 授权码，与官方客户端同一条路。
  const login = createLoginFlow({
    authorizeUrl: endpoints.authorizeUrl,
    exchangeUrl: endpoints.exchangeUrl,
  })
  ctx.effect(() => () => login.dispose())

  // 桌面端登录文件的轮询：只在「自动跟随」打开时挂上。
  let watcher = null
  function ensureWatcher(on) {
    const file = desktopAuthPath
    if (on && !watcher) {
      const listener = (current, previous) => {
        if (!current || !previous || current.mtimeMs === previous.mtimeMs) return
        void status.read({ force: true }).catch(() => {})
      }
      const created = watchFile(file, { interval: WATCH_INTERVAL_MS }, listener)
      // 轮询不该把进程按在这里（离线测试与关机流程都要能自然退出）。
      if (created && typeof created.unref === 'function') created.unref()
      watcher = { file, listener }
    } else if (!on && watcher) {
      unwatchFile(watcher.file, watcher.listener)
      watcher = null
    }
  }
  ctx.effect(() => {
    let disposed = false
    void desktopAutoApply(ctx.credentials)
      .then((on) => { if (!disposed && on) ensureWatcher(true) })
      .catch(() => {})
    return () => { disposed = true; ensureWatcher(false) }
  })

  const pageContext = (req, res) => {
    const { origin, 'sec-fetch-site': site } = req.headers
    const expected = `${req.socket.encrypted ? 'https:' : 'http:'}//${req.headers.host}`
    if ((origin !== undefined && origin !== expected) || (site !== undefined && site !== 'same-origin' && site !== 'none')) {
      json(res, 403, { ok: false, error: '请从 DSH 设置页面发起操作。' })
      return false
    }
    return true
  }

  const writeContextHandler = (req, res, peer) => {
    if (peer?.principal?.kind !== 'owner') return json(res, 403, { ok: false, error: '仅 DSH 所有者可管理小浣熊。' })
    if (req.method !== 'GET') return json(res, 405, { ok: false, error: '只支持 GET' })
    if (!pageContext(req, res)) return
    res.setHeader('cross-origin-resource-policy', 'same-origin')
    return json(res, 200, { ok: true, writeToken })
  }

  const guardWrite = (req, res) => {
    if (!pageContext(req, res)) return false
    const provided = req.headers[WRITE_HEADER]
    if (typeof provided !== 'string' || !/^[0-9a-f]{64}$/.test(provided) ||
      !timingSafeEqual(expectedToken, Buffer.from(provided, 'ascii'))) {
      json(res, 403, { ok: false, error: '写入校验已失效，请重试；若仍失败，请重新打开小浣熊设置。' })
      return false
    }
    return true
  }

  const accountsHandler = async (req, res, peer) => {
    if (peer?.principal?.kind !== 'owner') return json(res, 403, { ok: false, error: '仅 DSH 所有者可管理账号。' })
    try {
      if (req.method === 'GET') return json(res, 200, await readAccounts(ctx.credentials))
      if (req.method !== 'POST') return json(res, 405, { ok: false, error: '只支持 GET / POST' })
      // The server checks admission; the page token separately protects writes from CSRF.
      if (!guardWrite(req, res)) return
      const body = await readJson(req, 16 * 1024)
      const next = await changeAccounts(ctx.credentials, body)
      status.accept()
      ensureWatcher(next.desktop.autoApply)
      return json(res, 200, next)
    } catch (error) {
      const safe = error instanceof AccountError || [400, 413, 415].includes(error?.status)
      return json(res, safe ? error.status : 500, { ok: false, error: safe ? error.message : '小浣熊账号存储操作失败。请刷新账号列表后确认结果。' })
    }
  }

  /** 网页登录：GET 查状态，POST {action:'start'|'cancel'}。 */
  const loginHandler = async (req, res, peer) => {
    if (peer?.principal?.kind !== 'owner') return json(res, 403, { ok: false, error: '仅 DSH 所有者可管理账号。' })
    try {
      if (req.method === 'GET') {
        const snapshot = login.snapshot()
        if (snapshot.phase === 'done') login.consume()
        return json(res, 200, { ok: true, ...snapshot })
      }
      if (req.method !== 'POST') return json(res, 405, { ok: false, error: '只支持 GET / POST' })
      if (!guardWrite(req, res)) return
      const body = await readJson(req, 8 * 1024)
      if (body?.action === 'start') {
        const expected = await readSelection(ctx.credentials)
        const started = await login.start({
          onToken: async (token) => {
            const result = await applyToken(ctx.credentials, token, { expected, mode: 'login' })
            status.accept()
            return result
          },
        })
        return json(res, 200, {
          ok: true, phase: started.phase, reused: started.reused === true,
          url: started.url || null, expiresAt: started.expiresAt || null,
        })
      }
      if (body?.action === 'cancel') return json(res, 200, { ok: true, ...login.cancel() })
      return json(res, 400, { ok: false, error: '不支持的登录操作。' })
    } catch (error) {
      const safe = error instanceof AccountError || [400, 413, 415].includes(error?.status)
      return json(res, safe ? error.status : 500, { ok: false, error: safe ? error.message : '发起网页登录失败。' })
    }
  }

  /** 桌面端登录态：GET 预览，POST {action:'apply'|'auto'}。 */
  const syncHandler = async (req, res, peer) => {
    if (peer?.principal?.kind !== 'owner') return json(res, 403, { ok: false, error: '仅 DSH 所有者可管理账号。' })
    try {
      if (req.method === 'GET') {
        const { autoApply, login, plan } = await status.inspect()
        const state = !login.found ? 'unavailable'
          : plan.reason === 'same' ? 'same'
            : plan.reason === 'other-account' ? 'other'
              : (autoApply && plan.apply ? 'pending' : 'idle')
        return json(res, 200, {
          ok: true,
          desktop: { enabled: autoApply, file: login.file, found: login.found, state, reason: plan.reason,
            ...(login.found ? {
              updatedAt: login.updatedAt, expiresAt: plan.desktop?.expiresAt ?? null, daysLeft: plan.desktop?.daysLeft ?? null,
              expired: plan.desktop?.expired ?? null, issuedAt: plan.desktop?.issuedAt ?? null,
            } : { message: desktopReasonText(login.reason) }),
          canAuto: plan.apply },
        })
      }
      if (req.method !== 'POST') return json(res, 405, { ok: false, error: '只支持 GET / POST' })
      if (!guardWrite(req, res)) return
      const body = await readJson(req, 8 * 1024)

      if (body?.action === 'auto') {
        const next = await setDesktopOptions(ctx.credentials, { autoApply: body.autoApply === true })
        ensureWatcher(next.desktop.autoApply)
        return json(res, 200, { ok: true, autoApply: next.desktop.autoApply })
      }
      if (body?.action === 'apply') {
        const result = await status.applyDesktop(true)
        return json(res, 200, {
          ok: true,
          applied: result.skipped === 'same' ? null : result,
          skipped: result.skipped ?? null,
        })
      }
      return json(res, 400, { ok: false, error: '不支持的同步操作。' })
    } catch (error) {
      const safe = error instanceof AccountError || [400, 413, 415].includes(error?.status)
      const code = safe ? error.status : 500
      return json(res, code, { ok: false, error: safe ? error.message : '桌面端登录态接入失败。请稍后重试。' })
    }
  }

  const handler = async (req, res, peer) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const path = url.pathname.slice(ROUTE.length) || '/'
    try {
      // 勾选与容量保存：写 adapter 的 config.enabledModels / modelOverrides，
      // adapter 重启后模型栏与容量自动刷新。
      if (path === '/selection') {
        if (req.method === 'GET') {
          const entry = adapterEntry(ctx)
          if (!entry) {
            return json(res, 200, { ok: false, error: '找不到小浣熊适配器那一行，勾选无法生效。', adapterPresent: false })
          }
          return json(res, 200, {
            ok: true,
            adapterPresent: true,
            enabledModels: currentEnabled(ctx, entry),
            modelOverrides: currentModelOverrides(ctx, entry),
          })
        }
        if (req.method !== 'POST') return json(res, 405, { ok: false, error: '只支持 GET / POST' })
        if (peer?.principal?.kind !== 'owner') return json(res, 403, { ok: false, error: '仅 DSH 所有者可修改模型设置。' })
        if (!guardWrite(req, res)) return
        const body = await readJson(req)
        const hasEnabled = body?.enabledModels !== undefined
        const hasOverrides = body?.modelOverrides !== undefined
        if (!hasEnabled && !hasOverrides) {
          return json(res, 400, { ok: false, error: '需要 enabledModels 或 modelOverrides。' })
        }
        if (hasEnabled && !Array.isArray(body.enabledModels)) {
          return json(res, 400, { ok: false, error: 'enabledModels 必须是字符串数组。' })
        }
        const parsedOverrides = normalizeModelOverrides(body?.modelOverrides)
        if (!parsedOverrides.ok) return json(res, 400, { ok: false, error: parsedOverrides.error })
        const entry = adapterEntry(ctx)
        if (!entry) {
          return json(res, 200, { ok: false, error: '找不到小浣熊适配器那一行，勾选无法生效。', adapterPresent: false })
        }
        const beforeEnabled = currentEnabled(ctx, entry)
        const beforeOverrides = currentModelOverrides(ctx, entry)
        const ids = hasEnabled
          ? [...new Set(body.enabledModels.filter((id) => typeof id === 'string' && id.trim()))]
          : beforeEnabled
        const overrides = parsedOverrides.value ?? beforeOverrides
        if (JSON.stringify(ids) === JSON.stringify(beforeEnabled)
          && JSON.stringify(overrides) === JSON.stringify(beforeOverrides)) {
          return json(res, 200, {
            ok: true,
            adapterPresent: true,
            enabledModels: beforeEnabled,
            modelOverrides: beforeOverrides,
            savedAt: new Date().toISOString(),
          })
        }
        try {
          await ctx.configEditor.editRow(entry, (current) => ({ ...current, enabledModels: ids, modelOverrides: overrides }))
        } catch (error) {
          return json(res, 200, {
            ok: false,
            error: `保存失败：${(error && error.message) || '未知错误'}`,
            adapterPresent: true,
          })
        }
        // 写完重新读一次，回报真正落盘的值（可能是继承层给出的另一份）。
        const after = adapterEntry(ctx)
        return json(res, 200, {
          ok: true,
          adapterPresent: true,
          enabledModels: after ? currentEnabled(ctx, after) : ids,
          modelOverrides: after ? currentModelOverrides(ctx, after) : overrides,
          savedAt: new Date().toISOString(),
        })
      }
      if (path === '/checkin') {
        if (peer?.principal?.kind !== 'owner') return json(res, 403, { ok: false, error: '仅 DSH 所有者可操作签到。' })
        if (req.method === 'GET') return json(res, 200, await checkin.status())
        if (req.method !== 'POST') return json(res, 405, { ok: false, error: '只支持 GET / POST' })
        if (!guardWrite(req, res)) return
        const body = await readJson(req, 8 * 1024)
        if (!ACCOUNT_INFO_QUERY_ENABLED && (
          body?.action === 'run' || body?.action === 'claim'
          || (body?.action === 'auto' && body.autoCheckin === true)
        )) {
          return json(res, 200, { ok: false, error: '账号信息查询已临时关闭。' })
        }
        if (body?.action === 'auto') {
          return json(res, 200, { ok: true, checkin: await checkin.setAuto(body.autoCheckin === true) })
        }
        if (body?.action === 'run') {
          const scope = body.scope === 'all' || body.scope === 'one' ? body.scope : 'active'
          if (scope === 'one' && (typeof body.id !== 'string' || !body.id)) {
            return json(res, 400, { ok: false, error: '缺少要签到的账号 id。' })
          }
          const summary = await checkin.run({ scope, id: body.id || null, trigger: 'manual' })
          return json(res, 200, { ok: true, summary, checkin: await checkin.status() })
        }
        if (body?.action === 'claim') {
          const result = await checkin.claimTicket({ ticket: body.ticket, captchaParam: body.captchaParam })
          return json(res, 200, { ...result, checkin: await checkin.status() })
        }
        return json(res, 400, { ok: false, error: '不支持的签到操作。' })
      }
      if (req.method !== 'GET') return json(res, 405, { ok: false, error: '只支持 GET' })
      if (path === '/models') {
        return json(res, 200, await status.models())
      }
      if (path === '/overview') {
        const force = url.searchParams.get('fresh') === '1'
        const raw = url.searchParams.get('scope')
        const scope = raw === 'active' ? 'active' : raw === 'one' ? 'one' : 'all'
        const id = url.searchParams.get('id') || null
        if (scope === 'one' && !id) return json(res, 400, { ok: false, error: '缺少账号 id。' })
        return json(res, 200, await status.overview({ force, scope, id }))
      }
      if (path === '/status') {
        const force = url.searchParams.get('fresh') === '1'
        return json(res, 200, await status.read({ force, withCatalog: url.searchParams.get('scope') !== 'account' }))
      }
      return json(res, 404, { ok: false, error: '未知接口' })
    } catch (error) {
      const statusCode = Number.isInteger(error && error.status) ? error.status : 200
      return json(res, statusCode, {
        ok: false,
        checkedAt: new Date().toISOString(),
        health: { level: 'error', reasons: [(error && error.message) || '未知错误'] },
        error: (error && error.message) || '未知错误',
      })
    }
  }

  ctx.effect(() => webServer.register({ kind: 'prefix', path: ROUTE, handler, auth: 'required' }))
  ctx.effect(() => webServer.register({ kind: 'exact', path: `${ROUTE}/write-context`, handler: writeContextHandler, auth: 'required' }))
  ctx.effect(() => webServer.register({ kind: 'exact', path: `${ROUTE}/accounts`, handler: accountsHandler, auth: 'required' }))
  ctx.effect(() => webServer.register({ kind: 'exact', path: `${ROUTE}/sync`, handler: syncHandler, auth: 'required' }))
  ctx.effect(() => webServer.register({ kind: 'exact', path: `${ROUTE}/login`, handler: loginHandler, auth: 'required' }))
}
