/**
 * 小浣熊每日积分签到 —— 现行协议（2026-12 起手动领取 + 阿里云安全验证）。
 *
 * 协议结论：
 *   - 旧端点 POST /desktop/v1/login/points/grant 是「桌面端首次登录奖励」接口，
 *     拿它当每日签到会返回 granted:false（社区已有多个实现踩过这个坑）。
 *   - 每日积分状态看 GET /office/v3/setting_info 的 data.daily_point_claim：
 *       { enabled, status: 'claimable' | 'claimed' | …, points, business_date_timestamp }
 *     `status='claimable'` = 今天还有一笔可领，`'claimed'` = 已领。
 *   - 积分流水必须查 `type=income` 且 `paging.limit=100`（`type=all` 前 20 条容易被
 *     对话消费流水挤掉，导致已领也看不到 daily_grant）。
 *   - 真正领取链路（官网前端一致）：
 *       ① POST /api/web/points/v2/daily-claim/prepare  body {} → data.claim_token
 *       ② 浏览器里运行阿里云验证码 initAliyunCaptcha（SceneId 1pkmy0x3，prefix hk1r5l，
 *          正常 success 回调，不篡改 captchaVerifyCallback）→ captchaVerifyParam；
 *          风控放行时「无痕验证」直接成功，不弹滑块；否则用户拖一次滑块。
 *       ③ POST /api/web/points/v2/daily-claim
 *          body { claim_token, captcha_param } → data.status='claimed', granted_points, available_points
 *
 * 职责划分：
 *   - 宿主（本文件）：凭据保管、状态/流水预检、prepare 换 claim_token、票据（ticket）管理、
 *     拿 captcha_param 去 daily-claim 领取、复核结果、原子落盘签到记录（绝不存 token 或 claim_token）。
 *   - 浏览器半边（client.js）：加载阿里云官方 SDK 跑安全验证，把 captcha_param 交给宿主。
 *     阿里云 JS 必须在真实浏览器 DOM 里跑，纯 Node 后端无法生成合法的 captcha_param。
 */

import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describeToken, tokenIdentity } from './desktop.js'

export const FREE_DAILY_POINTS = 300
export const CAPTCHA_CFG = Object.freeze({ region: 'cn', prefix: 'hk1r5l', sceneId: '1pkmy0x3' })
export const ALIYUN_SDK_URL = 'https://o.alicdn.com/captcha-frontend/aliyunCaptcha/AliyunCaptcha.js'

const MAX_HISTORY = 20
const TIMEOUT_MS = 15000
const TICKET_TTL_MS = 5 * 60 * 1000
const RUN_CONCURRENCY = 2

const HOST = 'https://xiaohuanxiong.com'
const BALANCE_PATH = '/api/web/points/v1/balance'
const BILLS_INCOME_PATH = '/api/web/points/v2/bills?type=income&paging.limit=100'
const BILLS_ALL_PATH = '/api/web/points/v2/bills?type=all&paging.limit=100'
const SETTING_PATH = '/api/web/office/v3/setting_info'
const SETTING_ORG_PATH = '/api/web/org/user/office/v1/setting_info'
const PREPARE_PATH = '/api/web/points/v2/daily-claim/prepare'
const CLAIM_PATH = '/api/web/points/v2/daily-claim'

const CHECKIN_CLIENT_VERSION = 'v1.3.3'
const TERMINAL_STATUSES = new Set(['claimed', 'already'])
const VALID_STATUSES = new Set(['claimed', 'already', 'need_captcha', 'not_yet', 'error'])
const ALREADY_CODES = new Set([1000007])
const TOKEN_EXPIRED_CODES = new Set([1000203, 1000207])
const CAPTCHA_FAIL_CODES = new Set([1000201, 1000202, 1000206])

export class CheckinError extends Error {
  constructor(message, code = 'CHECKIN_FAILED', status, extra = {}) {
    super(message)
    this.name = 'CheckinError'
    this.code = code
    if (status !== undefined) this.status = status
    if (extra.retryable) this.retryable = true
  }
}

function clip(value, length = 240) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, length)
}

/** 北京时间（UTC+8）的日期键 YYYY-MM-DD。 */
export function beijingDayKey(now = Date.now()) {
  const ms = now instanceof Date ? now.getTime() : Number(now)
  const time = Number.isFinite(ms) ? ms : Date.now()
  return new Date(time + 8 * 3600_000).toISOString().slice(0, 10)
}

export function defaultStateDir(env = process.env) {
  if (typeof env.RACCOON_STATUS_STATE_DIR === 'string' && env.RACCOON_STATUS_STATE_DIR.trim()) {
    return path.resolve(env.RACCOON_STATUS_STATE_DIR.trim())
  }
  const dshHome = typeof env.DSH_HOME === 'string' && env.DSH_HOME.trim()
    ? env.DSH_HOME.trim()
    : path.join(os.homedir(), '.dsh')
  return path.join(path.resolve(dshHome), 'raccoon-status')
}

/** 收入流水里「今天（北京时间）发放的那笔每日积分」（points > 0）。 */
export function findTodayGrant(items, day = beijingDayKey()) {
  if (!Array.isArray(items)) return null
  let best = null
  for (const item of items) {
    if (!item || item.biz_type !== 'daily_grant') continue
    if (!(Number(item.points) > 0)) continue
    const at = item.grant_at || item.created_at
    const ms = Date.parse(at || '')
    if (!Number.isFinite(ms) || beijingDayKey(ms) !== day) continue
    if (!best || Number(item.points) > Number(best.points)) best = item
  }
  return best
}

/** 解析 setting_info 的 daily_point_claim，并标出 business_date 是否就是今天。 */
export function parseDailyPointClaim(payload) {
  if (!payload || typeof payload !== 'object') return null
  const container = payload.data && typeof payload.data === 'object' ? payload.data : payload
  const raw = container.daily_point_claim && typeof container.daily_point_claim === 'object'
    ? container.daily_point_claim
    : null
  if (!raw) return null
  const enabled = raw.enabled !== false
  const status = String(raw.status || '').trim().toLowerCase()
  const stamp = Number(raw.business_date_timestamp)
  const millis = stamp < 1e11 ? stamp * 1000 : stamp
  const businessDate = Number.isFinite(millis) && millis > 0 && millis < 8.64e15 - 86400000
    ? beijingDayKey(millis)
    : typeof raw.business_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.business_date) ? raw.business_date : null
  return {
    enabled,
    status,
    points: Number(raw.points) > 0 ? Number(raw.points) : 0,
    businessDate,
    claimed: enabled && status === 'claimed',
    claimable: enabled && status === 'claimable',
  }
}

/** 设备 ID 由稳定账号身份（JWT sub）派生，换 token 后不变。 */
export function deviceIdFor(identity) {
  const hex = createHash('sha256').update(`dsh-raccoon-status-checkin:${identity}`).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

function cleanMessage(text, token, fallback = '') {
  const cleaned = clip(text, 200).replace(/<[^>]*>/g, '')
  const safe = token ? cleaned.split(token).join('[已隐去凭据]') : cleaned
  return safe || fallback
}

function authError(detail = '') {
  return new CheckinError(
    `小浣熊登录态已失效或被拒${detail ? `（${detail}）` : ''}，请到「添加账号」重新网页登录或接入桌面端登录态。`,
    'AUTH',
    401,
  )
}

function envelopeOkJson(json) {
  if (!json || typeof json !== 'object') return false
  if (json.code !== undefined && json.code !== null) {
    if (![0, 200, '0', '200'].includes(json.code)) return false
  }
  if (json.biz_code !== undefined && json.biz_code !== null && json.biz_code !== '') {
    if (!['OK', 'ok', 0, '0'].includes(json.biz_code)) return false
  }
  return true
}

function toNumber(value) {
  return value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value)) ? Number(value) : null
}

/** 一个账号的底层请求器：token 只在这里用于请求头，错误信息里的 token 会被替换掉。 */
function makeClient(token, fetchImpl, timeoutMs) {
  const cleanToken = typeof token === 'string' ? token.trim() : ''
  if (!/^[^\s;]{8,8192}$/.test(cleanToken)) throw authError('凭据格式无效')

  async function call(pathWithQuery, { method = 'GET', body, headers = {} } = {}) {
    const init = {
      method,
      redirect: 'error',
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${cleanToken}`,
        cookie: `xhx_token=${cleanToken}`,
        ...headers,
      },
      signal: AbortSignal.timeout(timeoutMs),
    }
    if (body !== undefined) {
      init.headers['content-type'] = 'application/json'
      init.body = JSON.stringify(body)
    }
    let response
    try {
      response = await fetchImpl(`${HOST}${pathWithQuery}`, init)
    } catch (error) {
      const aborted = error && (error.name === 'TimeoutError' || error.name === 'AbortError')
      return { http: 0, json: null, code: null, data: null, message: aborted ? '请求超时' : '网络连接失败', unauthorized: false, envelopeOk: false, bizCode: null }
    }
    let text = ''
    try { text = await response.text() } catch { text = '' }
    let json = null
    try { json = text ? JSON.parse(text) : null } catch { json = null }
    const code = json && typeof json === 'object' ? json.code : null
    const numCode = typeof code === 'number' ? code : (typeof code === 'string' && /^\d+$/.test(code) ? Number(code) : null)
    const bizCode = json && typeof json === 'object' ? json.biz_code : null
    const message = cleanMessage((json && (json.message || json.msg || json.detail)) || (response.ok ? '' : text.slice(0, 160)), cleanToken)
    const unauthorized = response.status === 401 || numCode === 200001 || numCode === 200003
      || /未登录|登录失效|登录已过期|invalid token|token expired/i.test(message)
    return {
      http: response.status,
      json,
      code: numCode,
      bizCode,
      data: json && typeof json === 'object' && json.data && typeof json.data === 'object' ? json.data : null,
      message,
      unauthorized,
      envelopeOk: Boolean(response.ok && envelopeOkJson(json) && !unauthorized),
    }
  }
  return call
}

function clientContextHeaders(identity, orgCode, platform = 'web') {
  const org = String(orgCode || '').trim()
  return {
    'x-client-platform': platform,
    'x-client-version': CHECKIN_CLIENT_VERSION,
    'x-client-device-id': deviceIdFor(identity || 'raccoon'),
    'x-raccoon-language': 'zh',
    ...(org && org.toLowerCase() !== 'personal' ? { 'x-org-code': org } : {}),
  }
}

async function readSettings(call, identity, orgCode) {
  const org = String(orgCode || '').trim()
  const useOrg = org && org.toLowerCase() !== 'personal'
  const settingHeaders = clientContextHeaders(identity, orgCode, 'web')
  let settingRes = await call(useOrg ? SETTING_ORG_PATH : SETTING_PATH, { headers: settingHeaders })
  // 个别团队号接口在另一路径 404 时退回个人路径。
  if (useOrg && settingRes.http === 404) settingRes = await call(SETTING_PATH, { headers: settingHeaders })
  return settingRes
}

async function readBills(call) {
  let billsRes = await call(BILLS_INCOME_PATH)
  if (!billsRes.envelopeOk && !billsRes.unauthorized) billsRes = await call(BILLS_ALL_PATH)
  return billsRes
}

/** 总览自己读取余额，这里只并行读设置和流水，不重复查余额。 */
async function readSnapshot(call, identity, orgCode, withBalance = true) {
  const [settingRes, billsRes, balRes] = await Promise.all([
    readSettings(call, identity, orgCode), readBills(call), withBalance ? call(BALANCE_PATH) : null,
  ])

  const claim = settingRes.envelopeOk ? parseDailyPointClaim(settingRes.json) : null
  const settingAvail = toNumber(settingRes.data?.available_points)
  const balanceAvail = balRes?.envelopeOk ? toNumber(balRes.data?.available_points) : null
  const bills = billsRes.envelopeOk && Array.isArray(billsRes.data?.items) ? billsRes.data.items : null
  const authFailed = Boolean(settingRes.unauthorized || billsRes.unauthorized || balRes?.unauthorized)
  return {
    claim,
    bills,
    balance: balanceAvail ?? settingAvail,
    settingOk: Boolean(settingRes.envelopeOk),
    billsOk: Array.isArray(bills),
    authFailed,
  }
}

function availSuffix(balance) {
  return Number.isFinite(balance) ? `，可用 ${balance} 积分` : ''
}

/**
 * 阶段一：预检今日积分状态；overview 只返回展示字段，不取票、不写历史。
 * 需要领取且是手动模式时 prepare 换 claim_token。
 * 返回值（宿主内部使用；claimToken 不会直接发给客户端）：
 *   { kind:'already'|'need_captcha'|'captcha_required'|'not_yet', day, points, balance, message, claimToken? }
 */
export async function inspectDailyClaim({
  token,
  identity,
  orgCode = '',
  mode = 'manual',
  fetchImpl = globalThis.fetch,
  timeoutMs = TIMEOUT_MS,
  now = () => Date.now(),
} = {}) {
  const call = makeClient(token, fetchImpl, timeoutMs)
  const day = beijingDayKey(now())
  const snap = await readSnapshot(call, identity, orgCode, mode !== 'overview')
  const billGrant = findTodayGrant(snap.bills, day)
  const claim = snap.claim && (!snap.claim.businessDate || snap.claim.businessDate === day) ? snap.claim : null
  if (mode === 'overview') {
    // 状态和收入流水是独立证据；某一接口不可用时仍采信另一边的到账记录。
    // 没有流水不等于未签；只有明确 claimable 才展示「可签到」。
    if (billGrant || claim?.claimed) return { day, status: 'claimed', points: Number(billGrant?.points) || claim?.points || 0 }
    if (snap.authFailed) return { day, status: 'unknown' }
    if (claim?.claimable) return { day, status: 'claimable', points: claim.points }
    if (claim && (!claim.enabled || claim.status)) return { day, status: 'unavailable' }
    return { day, status: 'unknown' }
  }
  if (snap.authFailed) throw authError()
  if (!snap.settingOk && !snap.billsOk) {
    throw new CheckinError('读取小浣熊积分状态失败（上游暂不可达），请稍后重试。', 'UPSTREAM', 502)
  }

  if (billGrant || claim?.claimed) {
    const points = Number(billGrant?.points) || claim?.points || FREE_DAILY_POINTS
    return {
      kind: 'already', day, points, balance: snap.balance,
      message: `今日每日积分已到账 +${points} 积分${availSuffix(snap.balance)}`,
    }
  }

  if (claim && claim.claimable) {
    const points = claim.points || FREE_DAILY_POINTS
    if (mode !== 'manual') {
      return {
        kind: 'need_captcha', day, points, balance: snap.balance,
        message: `今日 +${points} 积分待领取：打开本页点「立即签到」即可自动完成（通常无痕免滑块）`,
      }
    }
    const prep = await call(PREPARE_PATH, {
      method: 'POST',
      body: {},
      headers: { 'x-raccoon-language': 'zh', accept: 'application/json' },
    })
    if (prep.unauthorized) throw authError(prep.message)
    if (ALREADY_CODES.has(prep.code)) {
      return { kind: 'already', day, points, balance: snap.balance, message: `今日每日积分已领取（+${points} 积分）` }
    }
    const claimToken = typeof prep.data?.claim_token === 'string' ? prep.data.claim_token : ''
    if (prep.code === 0 && claimToken) {
      // prepare 自带 business_date（YYYY-MM-DD）时核对一下是今天。
      if (typeof prep.data.business_date === 'string' && prep.data.business_date !== day) {
        return { kind: 'not_yet', day, points: 0, balance: snap.balance, message: '领取准备返回的日期不是今天，请稍后重试' }
      }
      return {
        kind: 'captcha_required', day,
        points: toNumber(prep.data.points) || points,
        balance: snap.balance,
        claimToken,
        message: `已准备好今日 +${points} 积分领取，正在完成安全验证…`,
      }
    }
    return {
      kind: 'not_yet', day, points: 0, balance: snap.balance,
      message: `领取准备未成功${prep.message ? `：${clip(prep.message, 80)}` : ''}（HTTP ${prep.http} / code ${prep.code ?? '—'}），请稍后重试`,
    }
  }

  if (claim && !claim.enabled) {
    return { kind: 'not_yet', day, points: 0, balance: snap.balance, message: '当前账号未开启每日积分领取' }
  }
  if (claim && claim.status && !['claimed', 'claimable'].includes(claim.status)) {
    return { kind: 'not_yet', day, points: 0, balance: snap.balance, message: `今日积分当前不可领取（状态 ${clip(claim.status, 30)}）` }
  }
  return {
    kind: 'not_yet', day, points: 0, balance: snap.balance,
    message: '今日收入流水里还没有 daily_grant，上游也未开放直接领取入口；可稍后再试',
  }
}

/**
 * 阶段三：拿浏览器安全验证产出的 captcha_param 调真正的 daily-claim 领取。
 * 返回 { status:'claimed'|'already'|'captcha_retry'|'not_yet'|'error', code?, retryable?, points, balance, expireAt, message }。
 * claim_token 过期会自动重新 prepare 并用新 token 重试一次（captcha_param 本身不绑 claim_token）。
 */
export async function claimDailyWithCaptcha({
  token,
  claimToken,
  captchaParam,
  pointsFallback = 0,
  fetchImpl = globalThis.fetch,
  timeoutMs = TIMEOUT_MS,
  now = () => Date.now(),
} = {}) {
  const call = makeClient(token, fetchImpl, timeoutMs)
  const day = beijingDayKey(now())
  let ct = String(claimToken || '')
  let param = typeof captchaParam === 'string' ? captchaParam.trim() : ''
  if (!ct || !param) {
    return { status: 'error', retryable: true, points: 0, balance: null, message: '缺少领取凭据或安全验证参数，请重新点「立即签到」' }
  }

  const prepareAgain = async () => {
    const prep = await call(PREPARE_PATH, {
      method: 'POST', body: {}, headers: { 'x-raccoon-language': 'zh', accept: 'application/json' },
    })
    if (prep.unauthorized) throw authError(prep.message)
    return prep.code === 0 && typeof prep.data?.claim_token === 'string' ? prep.data.claim_token : ''
  }

  const postClaim = ctNow => call(CLAIM_PATH, {
    method: 'POST',
    body: { claim_token: ctNow, captcha_param: param },
    headers: { 'x-raccoon-language': 'zh', accept: 'application/json' },
  })

  let res = await postClaim(ct)
  if (res.unauthorized) throw authError(res.message)

  // 领取凭证过期/失效：重新 prepare 换一张新的 claim_token，重试一次。
  if (TOKEN_EXPIRED_CODES.has(res.code)) {
    const fresh = await prepareAgain()
    if (fresh) { ct = fresh; res = await postClaim(ct) }
    if (res.unauthorized) throw authError(res.message)
  }

  const data = res.data || {}
  if (res.code === 0 && res.http === 200 && data.status === 'claimed') {
    const points = toNumber(data.granted_points) ?? (Number(pointsFallback) || FREE_DAILY_POINTS)
    const balance = toNumber(data.available_points)
    return {
      status: 'claimed',
      day,
      points,
      balance,
      expireAt: typeof data.expire_at === 'string' ? data.expire_at : null,
      message: `签到成功：本次 +${points} 积分${Number.isFinite(balance) ? `，当前可用 ${balance} 积分` : ''}`,
    }
  }

  // 码表在不同社区项目里口径不一（1000007 / 1000204 均被称作已领）：以上游真实状态复核为准。
  if (ALREADY_CODES.has(res.code) || res.code === 1000204 || data.status === 'claimed') {
    const snap = await readSnapshot(call, 'claim-verify', '')
    const billGrant = snap.bills ? findTodayGrant(snap.bills, day) : null
    if (billGrant || snap.claim?.claimed) {
      const points = Number(billGrant?.points) || toNumber(data.granted_points) || snap.claim?.points || FREE_DAILY_POINTS
      return {
        status: 'already', day, points, balance: snap.balance,
        message: `今日每日积分已到账 +${points} 积分${availSuffix(snap.balance)}`,
      }
    }
    if (ALREADY_CODES.has(res.code)) {
      // 1000007 明确已领但流水/setting 还没刷出来：以 1000007 为准。
      const points = Number(pointsFallback) || FREE_DAILY_POINTS
      return { status: 'already', day, points, balance: snap.balance, message: `今日每日积分已领取（+${points} 积分）` }
    }
    return { status: 'captcha_retry', code: res.code, retryable: true, points: 0, balance: snap.balance, message: '上游未完成领取（需重新安全验证），请重试一次' }
  }

  if (CAPTCHA_FAIL_CODES.has(res.code) || res.code === 100000) {
    return {
      status: 'captcha_retry', code: res.code, retryable: true, points: 0, balance: null,
      message: `安全验证未通过（code ${res.code}），请重新完成验证`,
    }
  }
  if (res.code === 1000208 || res.http >= 500 || res.http === 0) {
    return {
      status: 'not_yet', code: res.code || res.http, retryable: true, points: 0, balance: null,
      message: '小浣熊领取服务繁忙或暂不可用，请稍后再点「立即签到」',
    }
  }
  return {
    status: 'captcha_retry', code: res.code || res.http, retryable: true, points: 0, balance: null,
    message: `领取未成功（HTTP ${res.http} / code ${res.code ?? '—'}${res.message ? `：${clip(res.message, 60)}` : ''}），可重试一次`,
  }
}

function cleanRecord(raw) {
  if (!raw || typeof raw !== 'object' || !VALID_STATUSES.has(raw.status)) return null
  if (typeof raw.day !== 'string' || !raw.day) return null
  return {
    day: raw.day.slice(0, 10),
    status: raw.status,
    points: Number.isFinite(Number(raw.points)) ? Number(raw.points) : 0,
    balance: toNumber(raw.balance),
    message: clip(raw.message, 300),
    trigger: clip(raw.trigger || 'manual', 20),
    checkedAt: typeof raw.checkedAt === 'string' ? raw.checkedAt : '',
    ...(raw.ok === false || raw.status === 'error' ? { ok: false } : {}),
  }
}

function emptyState(autoCheckinDefault) {
  return { version: 1, autoCheckin: autoCheckinDefault === true, accounts: {}, history: [] }
}

function normalizeState(raw, autoCheckinDefault) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyState(autoCheckinDefault)
  const state = {
    version: 1,
    autoCheckin: raw.autoCheckin === undefined ? autoCheckinDefault === true : raw.autoCheckin === true,
    accounts: {},
    history: [],
  }
  if (raw.accounts && typeof raw.accounts === 'object' && !Array.isArray(raw.accounts)) {
    for (const [id, value] of Object.entries(raw.accounts)) {
      if (!id || id.length > 80) continue
      const record = cleanRecord(value)
      if (record) state.accounts[id] = record
    }
  }
  if (Array.isArray(raw.history)) {
    for (const item of raw.history) {
      const record = cleanRecord(item)
      if (!record) continue
      state.history.push({
        accountId: typeof item.accountId === 'string' ? item.accountId.slice(0, 80) : '',
        label: clip(item.label, 80),
        ...record,
      })
      if (state.history.length >= MAX_HISTORY) break
    }
  }
  return state
}

async function mapLimit(items, limit, worker) {
  const out = new Array(items.length)
  let next = 0
  const runners = Array.from({ length: Math.min(limit, Math.max(1, items.length)) }, async () => {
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

function settledMessage(results, captchaJobs) {
  if (results.length === 0) {
    return captchaJobs.length ? `${captchaJobs.length} 个账号已就绪，正在进行安全验证…` : '今天已签过，本次跳过。'
  }
  if (results.length === 1 && captchaJobs.length === 0) return results[0].message
  const okCount = results.filter(item => item.ok).length
  return `已完成 ${okCount}/${results.length} 个${captchaJobs.length ? `，另有 ${captchaJobs.length} 个待安全验证` : ''}`
}

export class CheckinService {
  #listAccounts
  #preflight
  #claimWithCaptcha
  #now
  #stateFile
  #autoDefault
  #onCompleted
  #state = null
  #loadPromise = null
  #locks = new Map()
  #pending = new Map()
  #persistChain = Promise.resolve()
  #persistSeq = 0
  #persistError = null
  #started = false
  #disposed = false

  constructor({
    listAccounts,
    preflight = inspectDailyClaim,
    claimWithCaptcha = claimDailyWithCaptcha,
    stateDir = defaultStateDir(),
    autoCheckinDefault = false,
    now = () => Date.now(),
    onCompleted = () => {},
  } = {}) {
    if (typeof listAccounts !== 'function') throw new TypeError('CheckinService 需要 listAccounts 函数')
    this.#listAccounts = listAccounts
    this.#preflight = preflight
    this.#claimWithCaptcha = claimWithCaptcha
    this.#now = now
    this.#stateFile = path.join(stateDir, 'checkin-state.json')
    this.#autoDefault = autoCheckinDefault === true
    this.#onCompleted = onCompleted
  }

  async #load() {
    if (this.#state) return this.#state
    if (!this.#loadPromise) {
      this.#loadPromise = (async () => {
        try {
          const text = await fs.readFile(this.#stateFile, 'utf8')
          this.#state = normalizeState(JSON.parse(text), this.#autoDefault)
        } catch {
          this.#state = emptyState(this.#autoDefault)
        }
        return this.#state
      })().finally(() => { this.#loadPromise = null })
    }
    return this.#loadPromise
  }

  #persist() {
    const task = this.#persistChain.catch(() => {}).then(async () => {
      const temp = `${this.#stateFile}.${process.pid}.${++this.#persistSeq}.tmp`
      try {
        await fs.mkdir(path.dirname(this.#stateFile), { recursive: true })
        await fs.writeFile(temp, JSON.stringify(this.#state, null, 2), 'utf8')
        await fs.rename(temp, this.#stateFile)
        this.#persistError = null
      } catch (error) {
        this.#persistError = clip(error?.message || '写入签到状态失败', 200)
        try { await fs.rm(temp, { force: true }) } catch { /* ignore */ }
      }
    })
    this.#persistChain = task.catch(() => {})
    return task
  }

  #recordState(state, row, status, points, balance, message, trigger, ok, today) {
    const checkedAt = new Date(this.#now()).toISOString()
    const record = {
      day: today, status, points: Number(points) || 0,
      balance: Number.isFinite(balance) ? balance : null,
      message: clip(message, 300), trigger, checkedAt,
      ...(!ok ? { ok: false } : {}),
    }
    state.accounts[row.id] = record
    if (status !== 'need_captcha') {
      state.history.unshift({ accountId: row.id, label: row.label, ...record })
      state.history = state.history.slice(0, MAX_HISTORY)
    }
    return record
  }

  async status() {
    const state = await this.#load()
    return {
      ok: true,
      today: beijingDayKey(this.#now()),
      autoCheckin: state.autoCheckin,
      running: this.#locks.size > 0,
      persistError: this.#persistError,
      accounts: structuredClone(state.accounts),
      history: structuredClone(state.history.slice(0, 10)),
    }
  }

  async setAuto(enabled) {
    const state = await this.#load()
    state.autoCheckin = enabled === true
    await this.#persist()
    return this.status()
  }

  #locked(rowId, fn) {
    const existing = this.#locks.get(rowId)
    if (existing) return existing
    const task = Promise.resolve().then(fn).finally(() => {
      if (this.#locks.get(rowId) === task) this.#locks.delete(rowId)
    })
    this.#locks.set(rowId, task)
    return task
  }

  #prunePending() {
    const cutoff = this.#now() - TICKET_TTL_MS
    for (const [key, value] of this.#pending) {
      if (value.createdAtMs < cutoff) this.#pending.delete(key)
    }
  }

  async run({ scope = 'active', id = null, trigger = 'manual' } = {}) {
    const state = await this.#load()
    let book
    try {
      book = await this.#listAccounts()
    } catch {
      throw new CheckinError('读取小浣熊账号簿失败，请刷新页面后重试。', 'ACCOUNTS', 500)
    }
    const allRows = Array.isArray(book?.accounts) ? book.accounts : []
    const validIds = new Set(allRows.map(row => row.id))
    for (const key of Object.keys(state.accounts)) {
      if (!validIds.has(key)) delete state.accounts[key]
    }

    let rows
    if (scope === 'active') {
      rows = allRows.filter(row => row.id === book.activeId)
      if (!rows.length) throw new CheckinError('当前没有启用的账号，请先启用或添加一个账号。', 'NO_ACTIVE_ACCOUNT', 400)
    } else if (scope === 'one') {
      rows = allRows.filter(row => row.id === id)
      if (!id || !rows.length) throw new CheckinError('找不到要签到的账号。', 'ACCOUNT_NOT_FOUND', 400)
    } else {
      scope = 'all'
      rows = allRows
      if (!rows.length) {
        return { ok: false, scope, trigger, total: 0, ran: 0, skipped: 0, results: [], captchaJobs: [], message: '还没有可签到的账号，请先添加账号。' }
      }
    }

    const today = beijingDayKey(this.#now())
    let skipped = 0
    const targets = []
    for (const row of rows) {
      const saved = state.accounts[row.id]
      // 自动签到只在本地已确认今天已领时跳过；手动总是走预检（已领上游会秒回 already，不发 prepare）。
      if (trigger !== 'manual' && saved && saved.day === today && TERMINAL_STATUSES.has(saved.status)) {
        skipped += 1
      } else {
        targets.push(row)
      }
    }

    this.#prunePending()
    // 锁内产出 outcome + job，历史只在真正结算时记一次。
    const outcomes = await mapLimit(targets, RUN_CONCURRENCY, row => this.#locked(row.id, async () => {
      const mode = trigger === 'manual' ? 'manual' : 'startup'
      try {
        if (describeToken(row.token).expired === true) throw authError('登录态已过期')
        const out = await this.#preflight({
          token: row.token, identity: tokenIdentity(row.token), orgCode: row.orgCode || '', mode,
        })
        if (out.kind === 'captcha_required' && mode === 'manual') {
          const ticket = randomBytes(24).toString('hex')
          this.#pending.set(ticket, {
            accountId: row.id, label: row.label, claimToken: out.claimToken,
            points: out.points || 0, day: out.day || today, createdAtMs: this.#now(),
          })
          this.#recordState(state, row, 'need_captcha', out.points, out.balance, `今日 +${out.points || 300} 积分待领取：点「立即签到」完成安全验证即可到账`, trigger, false, out.day || today)
          return { job: { ticket, accountId: row.id, label: row.label, points: out.points || 0 } }
        }
        const status = out.kind === 'already' ? 'already'
          : out.kind === 'need_captcha' ? 'need_captcha'
            : out.kind === 'not_yet' ? 'not_yet' : 'not_yet'
        const ok = status === 'already'
        this.#recordState(state, row, status, out.points, out.balance, out.message, trigger, ok, out.day || today)
        return { item: { id: row.id, label: row.label, ok, status, points: Number(out.points) || 0, balance: Number.isFinite(out.balance) ? out.balance : null, message: out.message } }
      } catch (error) {
        const message = clip(error?.message || String(error), 300) || '签到失败'
        this.#recordState(state, row, 'error', 0, null, message, trigger, false, today)
        return { item: { id: row.id, label: row.label, ok: false, status: 'error', code: error?.code || 'CHECKIN_FAILED', points: 0, balance: null, message } }
      }
    }))

    await this.#persist()
    try { this.#onCompleted() } catch { /* ignore */ }

    const results = outcomes.filter(o => o.item).map(o => o.item)
    const captchaJobs = outcomes.filter(o => o.job).map(o => o.job)
    const resultsOk = results.every(item => item.ok)
    return {
      ok: resultsOk && captchaJobs.length === 0,
      scope, trigger, total: rows.length, ran: targets.length, skipped,
      results, captchaJobs, message: settledMessage(results, captchaJobs),
    }
  }

  /**
   * 浏览器完成安全验证后调用：用 ticket 找到内存里的 claim_token，去上游领取。
   * 返回 { ok, result?, error?, code?, retryable?, status }。ticket 只在领取成功/已领后失效。
   */
  async claimTicket({ ticket, captchaParam } = {}) {
    if (typeof ticket !== 'string' || !/^[0-9a-f]{48}$/.test(ticket)) {
      throw new CheckinError('签到票据格式无效，请重新点「立即签到」。', 'BAD_TICKET', 400)
    }
    if (typeof captchaParam !== 'string' || !captchaParam.trim() || captchaParam.length > 16384) {
      throw new CheckinError('安全验证参数为空或超长，请重新完成验证。', 'BAD_CAPTCHA', 400)
    }
    this.#prunePending()
    const pending = this.#pending.get(ticket)
    if (!pending) {
      return { ok: false, retryable: false, code: 'TICKET_EXPIRED', error: '本次签到会话已失效或已过期，请重新点「立即签到」。' }
    }
    const book = await this.#listAccounts()
    const row = (book.accounts || []).find(item => item.id === pending.accountId)
    if (!row) throw new CheckinError('该账号已从账号簿移除，无法继续签到。', 'ACCOUNT_NOT_FOUND', 400)

    const out = await this.#claimWithCaptcha({
      token: row.token, claimToken: pending.claimToken, captchaParam: captchaParam.trim(),
      pointsFallback: pending.points,
    })

    const state = await this.#load()
    if (out.status === 'claimed' || out.status === 'already') {
      this.#pending.delete(ticket)
      this.#recordState(state, row, out.status, out.points, out.balance, out.message, 'manual', true, out.day || beijingDayKey(this.#now()))
      await this.#persist()
      try { this.#onCompleted() } catch { /* ignore */ }
      return { ok: true, result: { id: row.id, label: row.label, status: out.status, points: out.points, balance: out.balance ?? null, message: out.message } }
    }

    // 未完成：账号状态如实记为 need_captcha / not_yet（不写成已领），票据保留供重新验证重试。
    const nextStatus = out.status === 'not_yet' ? 'not_yet' : 'need_captcha'
    this.#recordState(state, row, nextStatus, pending.points || 0, out.balance, out.message, 'manual', false, beijingDayKey(this.#now()))
    await this.#persist()
    return { ok: false, retryable: out.retryable === true, code: out.code || out.status, error: out.message }
  }

  /**
   * DSH 启动自动签到（纯后台、不开弹窗）：确认今日状态；已领的直接收口，
   * 待领取的如实标成 need_captcha，等用户打开本页一键完成滑块/无痕验证。
   */
  async start() {
    if (this.#disposed) return { ran: false, reason: 'stopped' }
    if (this.#started) return { ran: false, reason: 'already-started' }
    this.#started = true
    const state = await this.#load()
    if (!state.autoCheckin) return { ran: false, reason: 'disabled' }
    if (this.#disposed) return { ran: false, reason: 'stopped' }
    try {
      const result = await this.run({ scope: 'active', trigger: 'startup' })
      if (result.ran === 0) return { ran: false, reason: 'already-checked-in', result }
      return { ran: true, result }
    } catch (error) {
      if (error?.code === 'NO_ACTIVE_ACCOUNT') return { ran: false, reason: 'no-account' }
      return { ran: true, error: clip(error?.message || String(error), 200) }
    }
  }

  stop() {
    this.#disposed = true
    this.#pending.clear()
  }
}
