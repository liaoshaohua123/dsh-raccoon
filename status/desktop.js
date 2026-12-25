/**
 * 小浣熊桌面客户端的登录态读取（本机文件）。
 *
 * 桌面端把网页登录换到的凭据写在 `%USERPROFILE%\.office-raccoon\agent\config\auth.json`
 * 的 `access_token` 字段。设置页用它做「登录态同步」：把桌面端当前登录态接进
 * 当前账号，省掉手工复制。读不到就当没有，不影响其它功能。
 *
 * 本模块返回的 token 只给宿主内部写凭据用。
 * 文件大小、字段类型、token 字符集都在读的时候校验，异常一律当作「没读到」。
 */

import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** 桌面端登录文件的默认相对位置（从用户主目录算起）。 */
export const DEFAULT_DESKTOP_AUTH_PARTS = Object.freeze(['.office-raccoon', 'agent', 'config', 'auth.json'])

const clean = value => (typeof value === 'string' ? value.trim() : '')

/**
 * 桌面端登录文件。
 *
 * 默认位置从用户主目录算出来，不再是唯一写法：
 *   - 插件配置：`desktopAuthFile`（完整文件）或 `desktopAuthDir`（目录，自动拼 auth.json）
 *   - 环境变量：`RACCOON_STATUS_DESKTOP_AUTH` / `RACCOON_STATUS_DESKTOP_DIR`
 * 优先级：插件配置 > 环境变量 > 默认位置。
 */
export function desktopAuthFile(config = {}, env = process.env) {
  const options = config && typeof config === 'object' ? config : {}
  const configuredFile = clean(options.desktopAuthFile)
  if (configuredFile) return configuredFile
  const configuredDir = clean(options.desktopAuthDir)
  if (configuredDir) return join(configuredDir, 'auth.json')
  const envFile = clean(env?.RACCOON_STATUS_DESKTOP_AUTH)
  if (envFile) return envFile
  const envDir = clean(env?.RACCOON_STATUS_DESKTOP_DIR)
  if (envDir) return join(envDir, 'auth.json')
  return join(homedir(), ...DEFAULT_DESKTOP_AUTH_PARTS)
}

// 桌面端文件只有几十字节的字段，留足余量；超过就当异常。
const MAX_BYTES = 256 * 1024
// 与小浣熊 Access Token 的字符集一致：JWT / 不透明串都能过，URL、JSON、密码过不了。
export const TOKEN_PATTERN = /^[A-Za-z0-9._~+\/-]{8,8192}={0,2}$/

/** 凭据指纹：只为比对用，不可逆。 */
export function hashToken(value) {
  return createHash('sha256').update(String(value)).digest('hex')
}

/** 解析 JWT 载荷（只读声明，不验签）。失败返回 null。 */
export function decodeClaims(token) {
  try {
    const parts = String(token || '').split('.')
    if (parts.length !== 3 || !parts[1]) return null
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
    return payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : null
  } catch {
    return null
  }
}

/** 从一个 token 得出可展示的有效期信息（不暴露 token 本身）。 */
export function describeToken(token) {
  const claims = decodeClaims(token)
  if (claims && Number.isFinite(claims.exp) && Math.abs(claims.exp) <= 8.64e12) {
    const expMs = claims.exp * 1000
    const iatMs = Number.isFinite(claims.iat) && Math.abs(claims.iat) <= 8.64e12 ? claims.iat * 1000 : null
    const msLeft = expMs - Date.now()
    return {
      valid: true,
      expired: msLeft <= 0,
      expiresAt: new Date(expMs).toISOString(),
      issuedAt: iatMs === null ? null : new Date(iatMs).toISOString(),
      daysLeft: Math.round((msLeft / 86400000) * 10) / 10,
      lifetimeDays: iatMs === null ? null : Math.round(((expMs - iatMs) / 86400000) * 10) / 10,
      sessionId: typeof claims.sid === 'string' ? claims.sid : null,
      issuer: typeof claims.iss === 'string' ? claims.iss : null,
    }
  }
  return { valid: true, expired: null, expiresAt: null, issuedAt: null, daysLeft: null, lifetimeDays: null, sessionId: null, issuer: null }
}

/**
 * 账号身份：同一账号重新登录会拿到新 token，但 JWT 的 `sub`（用户 id）不变，
 * 所以按 `sub` 归组就能做到「新 token 顶掉老 token，而不是多出一个账号」。
 * 拿不到声明时退回 token 指纹，至少保证每个凭据仍能稳定归到自己那一条。
 */
export function tokenIdentity(token) {
  const sub = decodeClaims(token)?.sub
  const value = typeof sub === 'string' ? sub.trim() : ''
  return value ? `sub:${value}` : `sha256:${hashToken(token)}`
}

/**
 * 读桌面端登录态。
 *
 * @returns {Promise<
 *   | { found: true, file: string, token: string, hash: string, updatedAt: string, length: number }
 *   | { found: false, file: string, reason: 'missing'|'not-file'|'too-large'|'unparsable'|'no-token'|'unreadable' }
 * >}
 */
export async function readDesktopLogin({ file = desktopAuthFile() } = {}) {
  let info
  try {
    info = await stat(file)
  } catch (error) {
    const code = error && error.code
    return { found: false, file, reason: code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'unreadable' }
  }
  if (!info.isFile()) return { found: false, file, reason: 'not-file' }
  if (info.size > MAX_BYTES) return { found: false, file, reason: 'too-large' }

  let text
  try {
    text = await readFile(file, 'utf8')
  } catch {
    return { found: false, file, reason: 'unreadable' }
  }

  let json
  try {
    json = JSON.parse(text)
  } catch {
    return { found: false, file, reason: 'unparsable' }
  }

  const token = json && typeof json.access_token === 'string' ? json.access_token.trim() : ''
  if (!token || !TOKEN_PATTERN.test(token)) return { found: false, file, reason: 'no-token' }

  return {
    found: true,
    file,
    token,
    hash: hashToken(token),
    updatedAt: new Date(info.mtimeMs).toISOString(),
    length: token.length,
  }
}
