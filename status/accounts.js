/**
 * 小浣熊账号簿 —— 多账号的唯一真相。
 *
 * 契约（与 @liaoshaohua123/dsh-raccoon-adapter 共用的 v1 记录格式）：
 *   { kind:'grant', payload:{ version:1, active:<id|null>, accounts:[{id,label,token,meta?}],
 *                            desktop:{autoApply}, selectionRevision } }
 *
 * 三条口径，对应「本质就是多账号」这件事：
 *
 *   1. 每条账号 = 一份凭据 + 一个稳定 id。登录、接入桌面端、切换、退出、移除
 *      都只动「该动的那一条」，任何操作都不会把别的账号的 token 覆盖掉。
 *   2. 账号身份按 JWT 的 `sub` 认（拿不到声明时退回 token 指纹）。同一账号重新
 *      登录会拿到新 token 但 `sub` 不变 —— 所以新 token 就地顶掉老 token，
 *      不会多出一个看起来重复的账号；反过来，不同 `sub` 一定是不同账号。
 *   3. 移除 = 连凭据一起删。来自 DSH 全局 `RACCOON_TOKEN` 的那一条在移除时
 *      会把全局引用也 unset，不留「删了还能回来」的后门。
 */

import { randomUUID } from 'node:crypto'
import { TOKEN_PATTERN, describeToken, tokenIdentity } from './desktop.js'

/** DSH 全局凭据引用：只作为首次迁移的来源，以及「移除时一并清掉」的对象。 */
export const LEGACY_REF = 'RACCOON_TOKEN'
const KEY = 'raccoon-thinking-adapter/accounts-v1'
const LIMIT = 16
const DESKTOP_DEFAULT = { autoApply: true }

export class AccountError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

function bad(message = '小浣熊账号记录无法读取，未改动任何凭据。') {
  return new AccountError(409, message)
}

function normalizeDesktop(value) {
  if (value === undefined) return { ...DESKTOP_DEFAULT }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw bad()
  return { autoApply: value.autoApply === undefined ? DESKTOP_DEFAULT.autoApply : value.autoApply === true }
}

/** 记录里的一行是否结构可用。`legacy` 这个旧哨兵值不再接受。 */
function validRow(row) {
  return row && typeof row.id === 'string' && row.id && row.id !== 'legacy'
    && typeof row.label === 'string'
    && typeof row.token === 'string' && row.token
}

/** 行的签发时间，用来在合并重复项时挑「更新的那份」。 */
function issuedAt(row) {
  const iso = describeToken(row.token).issuedAt
  const ms = iso ? Date.parse(iso) : NaN
  return Number.isFinite(ms) ? ms : -Infinity
}

/**
 * 合并同一身份的多行（旧数据、或两条不同路径各存了一次）。
 * 保留签发时间更新的那一份 token，沿用它的 id 和备注，另一条的 id 记进别名表，
 * 免得 `active` 指向一个已经消失的 id。
 */
function dedupe(rows) {
  const order = []
  const groups = new Map()
  for (const row of rows) {
    const identity = tokenIdentity(row.token)
    const group = groups.get(identity)
    if (!group) {
      groups.set(identity, { keep: row, aliases: [] })
      order.push(identity)
      continue
    }
    const newer = issuedAt(row) > issuedAt(group.keep) ? row : group.keep
    const older = newer === row ? group.keep : row
    group.aliases.push(older.id)
    // 备注与资料跟着保留下来的那一行走；token 取更新的。
    group.keep = {
      ...newer,
      id: group.keep.id,
      label: group.keep.label || newer.label,
      meta: { ...(older.meta ?? {}), ...(newer.meta ?? {}) },
    }
  }
  const accounts = order.map(identity => groups.get(identity).keep)
  const alias = new Map()
  for (const { keep, aliases } of groups.values()) {
    for (const id of aliases) if (id !== keep.id) alias.set(id, keep.id)
  }
  return { accounts, alias }
}

function stateFrom(record) {
  if (record === undefined) {
    return { version: 1, active: null, accounts: [], desktop: { ...DESKTOP_DEFAULT }, selectionRevision: 0, legacyMigrated: false, wantsLegacy: false }
  }
  const p = record.payload
  if (record.kind !== 'grant' || p?.version !== 1 || !Array.isArray(p.accounts) || !p.accounts.every(validRow)
    || (p.active !== null && typeof p.active !== 'string')) {
    // 别的 schema 的记录整条拒读，而不是悄悄替换。
    throw bad()
  }
  const { accounts, alias } = dedupe(p.accounts)
  // 1.5 之前的记录用字面量 'legacy' 表示「用 DSH 全局凭据」；迁移时补成一条真账号。
  const wantsLegacy = p.active === 'legacy'
  const active = p.active === null || wantsLegacy ? null
    : alias.get(p.active) ?? (accounts.some(row => row.id === p.active) ? p.active : null)
  return {
    version: 1,
    active,
    accounts,
    desktop: normalizeDesktop(p.desktop),
    selectionRevision: p.selectionRevision ?? 0,
    legacyMigrated: p.legacyMigrated === true,
    wantsLegacy,
  }
}

function payloadOf(state) {
  return {
    version: 1,
    active: state.active,
    accounts: state.accounts,
    desktop: { autoApply: state.desktop.autoApply },
    selectionRevision: state.selectionRevision,
    legacyMigrated: state.legacyMigrated === true,
  }
}

/** 下一块「小浣熊账号 N」的牌子，跳过已被占用的编号。 */
function nextLabel(accounts) {
  const used = new Set(accounts.map(row => row.label))
  const number = Array.from({ length: LIMIT + 1 }, (_, i) => i + 1).find(i => !used.has(`小浣熊账号 ${i}`))
  return `小浣熊账号 ${number}`
}

/** 同一昵称出现在两个账号上时，给后来那条加个序号，别让表格里出现两行同名。 */
function uniqueLabel(accounts, base, selfId) {
  const used = new Set(accounts.filter(row => row.id !== selfId).map(row => row.label))
  if (!used.has(base)) return base
  for (let n = 2; n <= 99; n += 1) {
    const candidate = `${base} (${n})`
    if (!used.has(candidate)) return candidate
  }
  return base
}

function select(state, active) {
  return state.active === active ? state : { ...state, active, selectionRevision: state.selectionRevision + 1 }
}

/**
 * 读记录，并把 DSH 全局 `RACCOON_TOKEN` 迁成一条普通账号。
 *
 * 迁移的三种情形：
 *   - 记录还是空的（首次安装）：全局凭据就是唯一账号；
 *   - 旧记录里 `active` 是字面量 `'legacy'`（1.4 的哨兵值）：补成真账号并选中它；
 *   - 旧记录有账号但全局凭据仍是一个独立账号（1.4 里显示成「原有账号」，
 *     且没被移除过，即 `legacyHidden` 不为 true）：补一条。
 *
 * 1.4 的「移除原有账号」只写 `legacyHidden: true`，并不删全局凭据 —— 于是那份
 * token 变成列表里看不见、却仍然有效的孤儿。这里照样把它补成一条（不自动选中），
 * 让用户能看见并真正删掉；删掉之后全局引用会被 unset，不会再长回来。
 *
 * 迁移只发生一次（`legacyMigrated` 记住这件事），移除那条之后不会再从全局
 * 引用里长回来。
 */
async function loadState(credentials) {
  const raw = await credentials.readRecord(KEY)
  let state = stateFrom(raw)
  // 读的时候顺手修过的（同一账号存了两行、active 指向被合并掉的 id），落盘一次，
  // 免得适配器直接读原始记录时找不到 active 那一行。修完继续往下走，别跳过迁移。
  if (raw && needsRepair(raw, state)) {
    const repaired = await credentials.modifyRecord(KEY, async current => {
      const now = stateFrom(current)
      return needsRepair(current, now) ? { kind: 'grant', payload: payloadOf(now) } : undefined
    })
    state = stateFrom(repaired)
  }
  if (state.legacyMigrated && !state.wantsLegacy) return state
  const original = await credentials.resolve(LEGACY_REF)
  const value = typeof original?.value === 'string' ? original.value.trim() : ''
  // 没有可迁移的全局凭据：什么都不写。空记录留给适配器走它自己的
  // 「没有账号簿就退回全局引用」分支，别为了一次空读造出一条假记录。
  if (!value || !TOKEN_PATTERN.test(value)) return { ...state, wantsLegacy: false }
  const identity = tokenIdentity(value)
  // 孤儿标记：1.4 用 legacyHidden 表示「这条已经移除过」，但凭据其实还在全局引用里。
  const orphan = raw?.payload?.legacyHidden === true
  let migrated = null
  const result = await credentials.modifyRecord(KEY, async current => {
    const now = stateFrom(current)
    if (now.legacyMigrated && !now.wantsLegacy) { migrated = now; return undefined }
    const existing = now.accounts.find(row => tokenIdentity(row.token) === identity)
    const row = existing
      ? { ...existing, meta: { ...(existing.meta ?? {}), fromLegacy: true } }
      : { id: randomUUID(), label: nextLabel(now.accounts), token: value, meta: { fromLegacy: true } }
    const accounts = existing ? now.accounts.map(entry => (entry.id === row.id ? row : entry)) : [...now.accounts, row]
    // 只有「旧哨兵 / 没有当前账号」时才顺手选中它；`legacyHidden` 留下的孤儿
    // 一律只进列表、不抢当前账号。
    migrated = (now.wantsLegacy || (now.active === null && !orphan))
      ? select({ ...now, accounts, legacyMigrated: true, wantsLegacy: false }, row.id)
      : { ...now, accounts, legacyMigrated: true, wantsLegacy: false }
    return { kind: 'grant', payload: payloadOf(migrated) }
  })
  return migrated ?? stateFrom(result)
}

/** 原始记录与规范化结果不一致：有重复行，或 active 指向了被合并掉的 id。 */
function needsRepair(raw, state) {
  const p = raw?.payload
  if (!p || !Array.isArray(p.accounts)) return false
  if (p.accounts.length !== state.accounts.length) return true
  const rawActive = p.active === 'legacy' ? null : p.active
  return rawActive !== state.active
}

/** 对外视图：只有元数据，永远不带 token。 */
function publicState(state) {
  const accounts = state.accounts.map(row => {
    const info = describeToken(row.token)
    return {
      id: row.id,
      label: row.label,
      name: row.meta?.name ?? '',
      phone: row.meta?.phone ?? '',
      customLabel: row.meta?.customLabel === true,
      issuedAt: info.issuedAt,
      expiresAt: info.expiresAt,
      daysLeft: info.daysLeft,
      expired: info.expired,
      fromLegacy: row.meta?.fromLegacy === true,
    }
  })
  return {
    ok: true,
    activeId: accounts.some(row => row.id === state.active) ? state.active : null,
    accounts,
    total: accounts.length,
    desktop: { autoApply: state.desktop.autoApply },
    limit: LIMIT,
  }
}

export async function readAccounts(credentials) {
  return publicState(await loadState(credentials))
}

export async function resolveCurrent(credentials) {
  const state = await loadState(credentials)
  const token = state.accounts.find(row => row.id === state.active)?.token
  return typeof token === 'string' && token ? { value: token, source: '小浣熊账号管理' } : undefined
}

/**
 * 账号簿 + 每条的凭据原文，只给宿主自己用（总览页要按账号去读上游）。
 * 任何 HTTP 响应都不得直接转发这个结果 —— token 只在宿主进程里流转。
 */
export async function listAccountTokens(credentials) {
  const state = await loadState(credentials)
  return {
    activeId: state.active,
    limit: LIMIT,
    desktop: { autoApply: state.desktop.autoApply },
    accounts: state.accounts.map(row => ({
      id: row.id,
      label: row.label,
      name: row.meta?.name ?? '',
      phone: row.meta?.phone ?? '',
      customLabel: row.meta?.customLabel === true,
      fromLegacy: row.meta?.fromLegacy === true,
      token: row.token,
    })),
  }
}

export async function readSelection(credentials) {
  const { active, selectionRevision } = await loadState(credentials)
  return { active, selectionRevision }
}

/** 当前是否跟随桌面端登录态（读不到记录时按默认开启处理）。 */
export async function desktopAutoApply(credentials) {
  try {
    // 用 loadState 而不是裸读记录：首次安装时全局凭据还没迁成账号，
    // 这时候也该按「有当前账号 + 默认开启」算，否则自动跟随会一直不生效。
    const state = await loadState(credentials)
    return state.active !== null && state.desktop.autoApply
  } catch {
    return false
  }
}

/**
 * 把一份 token 落进账号簿。
 *
 * 按身份归组：同账号就地换 token（老的直接丢弃），不同账号各占一条。
 * 添加账号不改当前启用的账号：只有当前没有启用任何账号时，才把这份账号选为当前。
 *
 * `mode` 决定「没见过这份凭据时」怎么办：
 *   - `login`（网页登录）：新增一条。
 *   - `desktop`（手动接入桌面端）：新增一条。
 *   - `auto`（自动跟随）：不动账号簿，只回报 `deferred`，交给用户点一次。
 *
 * @returns {Promise<{ target: string, label: string, created: boolean, replaced: boolean, active: boolean, deferred?: boolean }>}
 */
export async function applyToken(credentials, token, { expected, mode = 'login' } = {}) {
  const value = typeof token === 'string' ? token.trim() : ''
  if (!TOKEN_PATTERN.test(value)) throw new AccountError(400, '这份凭据的格式无法识别，未改动任何账号。')
  const identity = tokenIdentity(value)
  const state = await loadState(credentials)
  if (state.active === null && mode === 'auto') {
    return { target: '', label: '', created: false, replaced: false, active: false, deferred: true }
  }
  const assertSelection = (current) => {
    if (expected && (current.active !== expected.active || current.selectionRevision !== expected.selectionRevision)) {
      throw new AccountError(409, '当前账号已变化，请重新发起登录或接入。')
    }
  }
  assertSelection(state)

  let outcome = null
  const result = await credentials.modifyRecord(KEY, async current => {
    const now = stateFrom(current)
    assertSelection(now)
    const existing = now.accounts.find(row => tokenIdentity(row.token) === identity || row.token === value)
    if (existing) {
      const same = existing.token === value
      const base = { ...now, accounts: now.accounts.map(row => (row.id === existing.id
        ? { ...row, token: value }
        : row)) }
      const next = now.active === null ? select(base, existing.id) : base
      outcome = {
        target: existing.id, label: existing.label, created: false, replaced: !same,
        active: next.active === existing.id,
      }
      if (same && next.active === now.active && next.selectionRevision === now.selectionRevision) {
        return undefined
      }
      return { kind: 'grant', payload: payloadOf(next) }
    }
    if (mode === 'auto') {
      outcome = { target: '', label: '', created: false, replaced: false, active: false, deferred: true }
      return undefined
    }
    if (now.accounts.length >= LIMIT) throw new AccountError(409, `最多可保存 ${LIMIT} 个账号。请先移除一个账号。`)
    const row = { id: randomUUID(), label: nextLabel(now.accounts), token: value }
    const base = { ...now, accounts: [...now.accounts, row] }
    const next = now.active === null ? select(base, row.id) : base
    outcome = { target: row.id, label: row.label, created: true, replaced: false, active: next.active === row.id }
    return { kind: 'grant', payload: payloadOf(next) }
  })
  return outcome ?? { target: result.payload.active, label: '', created: false, replaced: false, active: true }
}

/**
 * 把上游读到的昵称/手机号记进那一行，让列表能认出「这是哪个号」。
 *
 * 昵称就是账号的默认名字：只要用户没手工改过备注（`customLabel`），
 * 这一行的 label 就跟着上游昵称走。手工改过的，只更新 meta.name，
 * 备注保持用户写的那份。
 *
 * @returns {Promise<{ changed: boolean, label: string, name: string }>}
 */
export async function rememberProfile(credentials, id, profile) {
  if (!id) return { changed: false, label: '', name: '' }
  const name = typeof profile?.name === 'string' ? profile.name.trim().slice(0, 40) : ''
  const phone = typeof profile?.phone === 'string' ? profile.phone.trim().slice(0, 24) : ''
  if (!name && !phone) return { changed: false, label: '', name: '' }
  let outcome = { changed: false, label: '', name }
  await credentials.modifyRecord(KEY, async current => {
    const state = stateFrom(current)
    const row = state.accounts.find(entry => entry.id === id)
    if (!row) return undefined
    const meta = { ...(row.meta ?? {}) }
    const adoptName = Boolean(name) && meta.customLabel !== true && row.label !== name
    const label = adoptName ? uniqueLabel(state.accounts, name, id) : row.label
    const sameMeta = meta.name === name && meta.phone === phone
    if (sameMeta && !adoptName) {
      outcome = { changed: false, label: row.label, name: meta.name ?? '' }
      return undefined
    }
    if (name) meta.name = name
    if (phone) meta.phone = phone
    outcome = { changed: true, label, name: meta.name ?? '' }
    return {
      kind: 'grant',
      payload: payloadOf({
        ...state,
        accounts: state.accounts.map(entry => (entry.id === id
          ? { ...entry, label, meta }
          : entry)),
      }),
    }
  })
  return outcome
}

/** 开关「跟随桌面端登录态」。 */
export async function setDesktopOptions(credentials, input) {
  const autoApply = input?.autoApply === true
  const result = await credentials.modifyRecord(KEY, async current => {
    const state = stateFrom(current)
    if (state.active === null && autoApply) throw new AccountError(409, '请先登录或启用账号，再开启自动跟随。')
    return { kind: 'grant', payload: payloadOf({ ...state, desktop: { ...state.desktop, autoApply } }) }
  })
  return publicState(stateFrom(result))
}

/**
 * 账号操作：activate / logout / remove / rename。
 * 每个动作都只影响 `input.id` 指到的那一条；移除会连同凭据一起删。
 */
export async function changeAccounts(credentials, input) {
  const action = input?.action
  if (!['activate', 'logout', 'remove', 'rename'].includes(action)) {
    throw new AccountError(400, '不支持该账号操作。')
  }
  if (typeof input.id !== 'string' || !input.id) throw new AccountError(400, '请指定要操作的账号。')
  const label = typeof input.label === 'string' ? input.label.trim() : ''
  if (action === 'rename' && (!label || label.length > 40 || /[\p{C}]/u.test(label))) {
    throw new AccountError(400, '请填写不超过 40 字的账号备注。')
  }
  const state = await loadState(credentials)
  if (!state.accounts.some(row => row.id === input.id)) {
    throw new AccountError(404, '该账号不存在，列表可能已变化，请刷新后重试。')
  }
  const signOut = () => ({ ...select(state, null), desktop: { ...state.desktop, autoApply: false } })

  if (action === 'remove') {
    // 移除 = 删凭据。来自 DSH 全局引用的那一条，把全局引用一并清掉。
    const row = state.accounts.find(entry => entry.id === input.id)
    if (row?.meta?.fromLegacy) {
      try { await credentials.unset(LEGACY_REF) } catch { /* 全局引用不可写时忽略：记录里的那份照样会删 */ }
    }
  }

  const result = await credentials.modifyRecord(KEY, async current => {
    const now = stateFrom(current)
    if (!now.accounts.some(row => row.id === input.id)) throw new AccountError(404, '该账号不存在，请刷新后重试。')
    if (action === 'activate') return now.active === input.id ? undefined : { kind: 'grant', payload: payloadOf(select(now, input.id)) }
    if (action === 'logout') {
      if (now.active !== input.id) throw new AccountError(409, '当前账号已变化，请刷新列表后重试。')
      return { kind: 'grant', payload: payloadOf(signOut()) }
    }
    if (action === 'rename') {
      return {
        kind: 'grant',
        payload: payloadOf({
          ...now,
          accounts: now.accounts.map(row => (row.id === input.id
            // 备注写回上游昵称时，重新交回「跟随昵称」状态。
            ? { ...row, label, meta: { ...(row.meta ?? {}), customLabel: label !== (row.meta?.name ?? '') } }
            : row)),
        }),
      }
    }
    const next = now.active === input.id ? signOut() : now
    return { kind: 'grant', payload: payloadOf({ ...next, accounts: next.accounts.filter(row => row.id !== input.id) }) }
  })
  return publicState(stateFrom(result))
}
