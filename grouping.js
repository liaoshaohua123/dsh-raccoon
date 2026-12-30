import { AsyncLocalStorage } from 'node:async_hooks'
import { randomBytes } from 'node:crypto'
import { BASE, ROUTE } from './models.js'
import { isAgentLoopRequest } from './runtime.js'

// Desktop DSH sessions are `session-<UUID>`. The title never participates in
// grouping, so renaming a session cannot split the bill.
const desktopSession = /^session-([\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})$/i

// Until DSH accepts a provider/user title, the bill title is the first human
// prompt's leading characters. DSH's own fallback title uses leading words
// (not characters), so it is ignored in favor of this short excerpt.
const PROMPT_TITLE_CHARS = 8
const OSC_SEQUENCE = /(?:\u001B\]|\u009D)(?:(?!\u0007|\u001B\\)[\s\S])*(?:\u0007|\u001B\\|$)/gu
const CSI_SEQUENCE = /(?:\u001B\[|\u009B)[0-?]*[ -/]*[@-~]/gu
const ESC_SEQUENCE = /\u001B[@-_]/gu
const CONTROL_CHARACTER = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/gu
const DIRECTIONAL_CONTROL = /[\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF]/gu

function cleanTitleText(input) {
  return input
    .replace(OSC_SEQUENCE, '')
    .replace(CSI_SEQUENCE, '')
    .replace(ESC_SEQUENCE, '')
    .replace(CONTROL_CHARACTER, '')
    .replace(DIRECTIONAL_CONTROL, '')
    .replace(/\s+/gu, ' ')
    .trim()
}

// The first eligible human text message, selected the same way the session
// title service selects its fallback input: user role, user source, and
// non-empty cleaned text. Only text blocks contribute.
function promptExcerpt(messages) {
  if (!Array.isArray(messages)) return undefined
  for (const message of messages) {
    if (message?.role !== 'user' || message?.source?.kind !== 'user') continue
    const content = Array.isArray(message.content) ? message.content : []
    const text = content
      .filter(block => block?.type === 'text' && typeof block.text === 'string')
      .map(block => block.text)
      .join('\n')
    const clean = cleanTitleText(text)
    if (!clean) continue
    const excerpt = [...clean].slice(0, PROMPT_TITLE_CHARS).join('').trimEnd()
    if (excerpt) return excerpt
  }
  return undefined
}

// Native Raccoon allocates turn IDs as RFC 9562 UUIDv7 (48-bit Unix ms
// timestamp + random bits). Same shape here so our turn IDs sort like theirs.
function uuid7() {
  const bytes = randomBytes(16)
  const ms = BigInt(Date.now())
  for (let i = 0; i < 6; i++) {
    bytes[i] = Number((ms >> BigInt((5 - i) * 8)) & 0xffn)
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x70
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

// DSH's own session id is left untouched. The wire value is a deterministic
// UUIDv7-shaped alias of it: same DSH session -> same grouping id across
// restarts, with no stored mapping to lose.
function wireSessionId(sessionUuid) {
  const hex = sessionUuid.toLowerCase().replace(/-/g, '')
  const variant = (Number.parseInt(hex[16], 16) & 0x3) | 0x8
  const v7 = hex.slice(0, 12) + '7' + hex.slice(13, 16) + variant.toString(16) + hex.slice(17)
  return `${v7.slice(0, 8)}-${v7.slice(8, 12)}-${v7.slice(12, 16)}-${v7.slice(16, 20)}-${v7.slice(20)}`
}

function addUsageTitle(ctx, sessionId, headers, promptTitle) {
  try {
    const session = ctx.get('sessions')?.get(sessionId)
    const snapshot = session ? ctx.get('sessionTitle')?.get(session) : undefined
    // DSH's accepted title (provider-generated or user rename) wins. Its
    // deterministic fallback is derived from the same first prompt, so use
    // our short prompt excerpt instead until a real title is accepted.
    const accepted = snapshot?.source?.kind === 'user' || snapshot?.source?.kind === 'provider'
    const title = accepted ? snapshot.title.trim() : promptTitle
    if (!title || /[\u0000-\u001f\u007f-\u009f]/u.test(title) || Buffer.byteLength(title, 'utf8') > 512) return
    // Raccoon's desktop runtime sends raw UTF-8 bytes. Fetch Headers expects
    // a ByteString, so carry those bytes as Latin-1 code units, not URL escapes.
    headers.set('X-Raccoon-Title', Buffer.from(title, 'utf8').toString('latin1'))
  } catch {
    // Optional display metadata must not fail inference or disclose the title in logs.
  }
}

export function installUsageGrouping(ctx, syncUsageTitle) {
  const scope = new AsyncLocalStorage()
  const turns = new WeakMap()

  ctx.on('llm/stream', (options, next) => {
    if (options.provider !== ROUTE) return next()
    const { purpose, sessionId, signal } = options
    const session = desktopSession.exec(sessionId ?? '')?.[1]
    let group
    if (session && purpose === undefined && signal && isAgentLoopRequest(options)) {
      // AgentLoop passes the same controller signal through every step and
      // retry of this turn, and allocates a new one at the next turn.
      let turn = turns.get(signal)
      if (!turn) turns.set(signal, turn = uuid7())
      group = { dsh: session, session: wireSessionId(session), turn, purpose,
        promptTitle: promptExcerpt(options.messages) }
    } else if (session && purpose === 'session-title') {
      // Naming can run before the first chat request reaches the adapter. It has
      // its own turn and cancellation signal, but the same existing session ID.
      const liveSession = ctx.get('sessions')?.get(sessionId)
      if (liveSession) {
        let messages
        try { messages = liveSession.deriveMessages?.() } catch { messages = undefined }
        group = { dsh: session, session: wireSessionId(session), turn: uuid7(), purpose,
          promptTitle: promptExcerpt(messages) }
      }
    }

    // The provider stream is lazy; binding only next() (the waterfall
    // continuation) would lose the context by the time it prepares headers.
    // Bind ungrouped streams too, so nested auxiliary calls don't inherit it.
    const stream = scope.run(group, next)
    return {
      [Symbol.asyncIterator]() {
        const iterator = scope.run(group, () => stream[Symbol.asyncIterator]())
        return {
          next: (...args) => scope.run(group, () => iterator.next(...args)),
          return: iterator.return && ((...args) => scope.run(group, () => iterator.return(...args))),
          throw: iterator.throw && ((...args) => scope.run(group, () => iterator.throw(...args))),
        }
      },
    }
  }, { global: true })

  return (request, headers) => {
    const group = scope.getStore()
    if (group && request.provider === ROUTE && request.baseURL === BASE && request.purpose === group.purpose
      && desktopSession.exec(request.sessionId ?? '')?.[1] === group.dsh) {
      headers.set('X-Raccoon-Session-ID', group.session)
      headers.set('X-Raccoon-Turn-ID', group.turn)
      if (syncUsageTitle) addUsageTitle(ctx, request.sessionId, headers, group.promptTitle)
    }
    return headers
  }
}
