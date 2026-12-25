// Only persist a fixed allowlist of scalar values. No session, content, errors or headers.
export function createRecorder(ctx, enabled) {
  if (!enabled) return undefined
  let unit, history, closed = false, warned = false, pending = Promise.resolve()
  const warn = () => {
    if (!warned) ctx.logger?.warn('小浣熊档位诊断暂时不可写，不影响对话。')
    warned = true
  }
  ctx.effect(() => async () => {
    closed = true
    await pending
    await unit?.close().catch(warn)
  })
  return record => {
    if (closed) return
    pending = pending.then(async () => {
      unit ??= await ctx.get('storage').backend.get('json').kv.open({
        name: 'raccoon-thinking-diagnostics', version: 1, tables: [], hasGlobal: true, layout: 'single',
      })
      if (!history) {
        const { global } = await unit.loadAll()
        history = Array.isArray(global) ? global.slice(-99) : []
      }
      history = [...history.slice(-99), record]
      await unit.setGlobal(history)
    }).catch(warn)
  }
}

// The xiaohuanxiong gateway cuts a request off after its own wait limit with
// HTTP 499 {"code":999990,"message":"client has aborted request",...}. It has no
// `param` and produced no output, so it is a transport interruption, not a
// request-parameter error. DSH classifies failures from the error text; re-word
// only this exact shape so the normal retry policy can treat it as TRANSPORT.
// Every other error passes through untouched.
const UPSTREAM_ABORT_499 = /\b499\b[\s\S]*"code"\s*:\s*999990\b[\s\S]*client has aborted request/i

export function isUpstreamAbort499(message) {
  return typeof message === 'string' && UPSTREAM_ABORT_499.test(message)
}

function producedOutput(message) {
  if (Array.isArray(message?.content) && message.content.length > 0) return true
  const output = message?.usage?.output ?? message?.usage?.completion_tokens ?? 0
  return Number.isFinite(output) && output > 0
}

export function rewriteUpstreamAbortEvent(event) {
  if (event?.type !== 'error') return event
  const message = event.error
  if (!message || message.stopReason !== 'error' || !isUpstreamAbort499(message.errorMessage)) return event
  if (producedOutput(message)) return event
  const text = message.errorMessage
    .replace(/invalid_request_error/gi, 'upstream_aborted')
    .replace(/invalid_request/gi, 'upstream_aborted')
  return {
    ...event,
    error: { ...message, errorMessage: `upstream connection aborted (HTTP 499, code 999990): ${text}` },
  }
}

function guardUpstreamAbort(stream) {
  if (!stream || typeof stream.push !== 'function') return stream
  const push = stream.push.bind(stream)
  stream.push = event => push(rewriteUpstreamAbortEvent(event))
  return stream
}

export function protocol(send, translate, record) {
  return (model, context, options) => {
    const effort = options?.reasoning ?? options?.reasoningEffort ?? 'off'
    let wire = null, reasoningTokens = null
    const stream = guardUpstreamAbort(send(model, context, {
      ...options,
      onPayload: async (body, selected) => {
        const previous = await options?.onPayload?.(body, selected)
        const result = translate(previous ?? body, selected)
        if (model.thinkingLevelMap) {
          if (model.thinkingLevelMap[effort] !== result.raccoon_thinking_level) {
            throw new Error('档位与模型声明不一致，请重新选择思考等级。')
          }
          wire = typeof result.raccoon_thinking_level === 'string' ? result.raccoon_thinking_level : null
        }
        return result
      },
      onProviderStreamEvent: (event, selected) => {
        const usage = event?.usage
        const n = usage?.completion_tokens_details?.reasoning_tokens ?? usage?.reasoning_tokens
        if (Number.isSafeInteger(n) && n >= 0) reasoningTokens = n
        return options?.onProviderStreamEvent?.(event, selected)
      },
    }))
    // Observe the provider's existing completion promise; never consume the stream twice.
    if (record) stream.result().then(message => {
      if (wire === null) return
      const blocks = message.content.filter(b => b.type === 'thinking')
      record({ time: new Date().toISOString(), model: model.id, effort, wire,
        status: ['error', 'aborted'].includes(message.stopReason) ? message.stopReason : 'completed',
        reasoningBlocks: blocks.length,
        reasoningChars: blocks.reduce((n, b) => n + (b.thinking?.length ?? 0), 0),
        reasoningTokens })
    }).catch(() => {})
    return stream
  }
}
