import { AsyncLocalStorage } from 'node:async_hooks'
import { randomBytes } from 'node:crypto'
import { BASE, ROUTE } from './models.js'
import { isAgentLoopRequest } from './runtime.js'

// Desktop DSH sessions are `session-<UUID>`.
const desktopSession = /^session-([\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})$/i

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

export function installUsageGrouping(ctx) {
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
      group = { dsh: session, session: wireSessionId(session), turn, purpose }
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
    }
    return headers
  }
}
