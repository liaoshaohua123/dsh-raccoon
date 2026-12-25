/**
 * 小浣熊网页登录 —— 本机回环 + 授权码（与官方客户端同一条路，RFC 8252）。
 *
 * 官方 Electron 客户端用 `listen(0)` 起一个回环服务、带 state 打开
 * `/authorize?login_source=desktop&desktop_callback=loopback&redirect=...`，
 * 浏览器登录后带 `?code=&state=` 回来，再用 code 换 token。
 * 这条路不需要 client_secret，也不是伪造客户端 —— 它就是原生应用的授权码流程。
 *
 * 口径：
 *   - 只绑 127.0.0.1，端口交给系统分配；成功/失败/超时/取消后立刻关掉。
 *   - state 由本进程随机生成（64 hex），回调时先比长度再 timingSafeEqual。
 *   - 一次只允许一个进行中的登录；重复发起返回当前状态，不另起服务。
 *   - token 只交给 onToken 回调，不出现在任何 HTTP 响应里。
 */

import { createServer } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { DEFAULT_ENDPOINTS } from './endpoints.js'

const CALLBACK_PATH = '/auth/callback'
const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000
const EXCHANGE_TIMEOUT_MS = 15000
// 官方客户端在 appname 上写的就是这个；缺 login_source / desktop_callback 会退回自定义协议那条路。
const APP_NAME = '商汤小浣熊客户端'

function safeEqual(left, right) {
  const a = Buffer.from(String(left ?? ''))
  const b = Buffer.from(String(right ?? ''))
  return a.length === b.length && timingSafeEqual(a, b)
}

function page(res, status, title, detail) {
  const body = `<!doctype html><html lang="zh-CN"><meta charset="utf-8">`
    + `<title>${title}</title>`
    + `<style>body{margin:0;height:100vh;display:grid;place-items:center;`
    + `font:15px/1.7 system-ui,"Segoe UI",sans-serif;color:#1f2329;background:#f7f8fa}`
    + `main{max-width:26rem;padding:28px 30px;border-radius:14px;background:#fff;`
    + `box-shadow:0 1px 3px rgba(0,0,0,.08);text-align:center}h1{margin:0 0 8px;font-size:17px}`
    + `p{margin:0;color:#646a73}</style><main><h1>${title}</h1><p>${detail}</p></main></html>`
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
  })
  res.end(body)
}

/** 用授权码换 token。返回 access_token 原文（只交回给调用方）。 */
async function exchangeCode(code, exchangeUrl = DEFAULT_ENDPOINTS.exchangeUrl) {
  let response
  try {
    response = await fetch(exchangeUrl, {
      method: 'POST',
      redirect: 'error',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ authorization_code: code }),
      signal: AbortSignal.timeout(EXCHANGE_TIMEOUT_MS),
    })
  } catch (error) {
    const aborted = error && (error.name === 'TimeoutError' || error.name === 'AbortError')
    throw new Error(aborted ? '授权码换取登录态超时' : '无法连接小浣熊授权接口')
  }
  let json
  try {
    json = await response.json()
  } catch {
    throw new Error('授权接口返回了无法解析的数据')
  }
  const token = json && json.data && typeof json.data.access_token === 'string' ? json.data.access_token.trim() : ''
  if (!response.ok || (json && json.code !== undefined && json.code !== 0) || !token) {
    const detail = json && (json.message || json.biz_code)
    throw new Error(detail ? `授权失败：${detail}` : '授权接口没有返回可用的登录态')
  }
  return token
}

/**
 * 建一个登录流程对象。整个插件只应持有一个，避免并发起多个回环服务。
 *
 * @param {object} [options]
 * @param {number} [options.timeoutMs] 等浏览器授权的总时长。
 * @param {(code: string) => Promise<string>} [options.exchange] 测试可替换的换码实现。
 * @param {string} [options.authorizeUrl] 授权页地址；默认取 endpoints.js 的默认值。
 * @param {string} [options.exchangeUrl] 换码接口地址；默认取 endpoints.js 的默认值。
 */
export function createLoginFlow({
  timeoutMs = DEFAULT_TIMEOUT_MS,
  exchange,
  authorizeUrl = DEFAULT_ENDPOINTS.authorizeUrl,
  exchangeUrl = DEFAULT_ENDPOINTS.exchangeUrl,
} = {}) {
  const doExchange = typeof exchange === 'function' ? exchange : code => exchangeCode(code, exchangeUrl)
  let phase = 'idle'
  let message = ''
  let target = null
  let url = ''
  let expiresAt = null
  let server = null
  let timer = null
  let expected = ''
  let onToken = null
  let attempt = 0
  let starting = null
  let committing = false

  function teardown() {
    if (timer) { clearTimeout(timer); timer = null }
    if (server) {
      try { server.close() } catch { /* 已经关了 */ }
      server = null
    }
    expected = ''
    onToken = null
  }

  function settle(next, text, extra = {}) {
    attempt += 1
    phase = next
    message = text
    if (extra.target !== undefined) target = extra.target
    teardown()
  }

  async function handle(req, res) {
    let path = '/'
    let search = null
    try {
      const parsed = new URL(req.url || '/', 'http://127.0.0.1')
      path = parsed.pathname
      search = parsed.searchParams
    } catch {
      page(res, 400, '回调地址无效', '请回到 DSH 重新发起登录。')
      return
    }
    if (path !== CALLBACK_PATH) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
      res.end('not found')
      return
    }
    if (phase !== 'pending') {
      page(res, 409, '这次登录已经结束', '可以关闭这个页面，回到 DSH 看最终结果。')
      return
    }
    if (!safeEqual(search.get('state') || '', expected)) {
      page(res, 400, '授权校验失败', 'state 不匹配，这次回调不是本机发起的登录。请回到 DSH 重新点「网页登录」。')
      return
    }

    const code = (search.get('code') || '').trim()
    const failure = (search.get('error_description') || search.get('error') || '').trim()
    if (!code) {
      settle('error', failure ? `授权未完成：${failure}` : '授权回调里没有授权码。')
      page(res, 400, '授权未完成', '浏览器没有带回授权码，可以关闭这个页面回到 DSH 重试。')
      return
    }

    // 先给浏览器一个明确的收尾页，换码在后台继续。
    page(res, 200, '授权已收到', '正在把登录态接进 DSH，可以关闭这个页面。')
    const takeToken = onToken
    const id = attempt
    teardown()
    phase = 'exchanging'
    try {
      const token = await doExchange(code)
      if (id !== attempt) return
      if (!takeToken) throw new Error('登录流程已被取消')
      committing = true
      const result = await takeToken(token)
      if (id !== attempt) return
      phase = 'done'
      target = result && result.label ? result.label : null
      message = target
        ? (result.active === false
          ? `登录成功，「${target}」已保存；当前账号保持不变。`
          : `登录成功，当前使用「${target}」。`)
        : '登录成功。'
      expiresAt = null
    } catch (error) {
      if (id !== attempt) return
      phase = 'error'
      message = (error && error.message) || '接入登录态失败'
    } finally { committing = false }
  }

  async function begin(options = {}) {
    if (phase === 'pending' || phase === 'exchanging') {
      return { reused: true, phase, url, expiresAt }
    }
    teardown()
    phase = 'idle'
    message = ''
    target = null
    expiresAt = null
    expected = randomBytes(32).toString('hex')
    onToken = typeof options.onToken === 'function' ? options.onToken : null

    const created = createServer((req, res) => { void handle(req, res) })
    server = created
    await new Promise((resolve, reject) => {
      const fail = (error) => { created.off('listening', ready); reject(error) }
      const ready = () => { created.off('error', fail); resolve() }
      created.once('error', fail)
      created.once('listening', ready)
      created.listen(0, '127.0.0.1')
    })
    // 回调只来一次，别让空闲连接把服务挂住。
    created.setTimeout(20000, socket => socket.destroy())

    const port = created.address().port
    expiresAt = new Date(Date.now() + timeoutMs).toISOString()
    url = `${authorizeUrl}?login_source=desktop`
      + `&appname=${encodeURIComponent(APP_NAME)}`
      + `&desktop_callback=loopback`
      + `&state=${expected}`
      + `&redirect=${encodeURIComponent(`http://127.0.0.1:${port}${CALLBACK_PATH}`)}`

    phase = 'pending'
    message = '等待浏览器完成授权'
    timer = setTimeout(() => {
      if (phase === 'pending') settle('expired', '等待浏览器授权超时，请重新发起登录。')
    }, timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()

    return { reused: false, phase, url, port, expiresAt }
  }

  function cancel() {
    if (committing) return { ...snapshot(), message: '正在保存账号，请等待结果。' }
    if (phase === 'pending' || phase === 'exchanging') settle('cancelled', '已取消这次登录。')
    return snapshot()
  }

  /** 对外状态：不含 url / state / token。 */
  function snapshot() {
    return { phase, message, target, expiresAt }
  }

  /** 成功结果读走一次后就清掉，免得下次打开设置还挂着上一次「登录成功」。 */
  function consume() {
    if (phase !== 'done') return
    phase = 'idle'
    message = ''
    target = null
    expiresAt = null
  }

  /** 供 /login 的 POST 用：开始时的 url 只回给发起者。 */
  function start(options) {
    if (starting) return starting.then(result => ({ ...result, reused: true }))
    starting = begin(options).finally(() => { starting = null })
    return starting
  }

  return {
    start,
    begin,
    cancel,
    snapshot,
    consume,
    /** 测试与卸载用：立刻关掉监听。 */
    dispose: () => { if (server || timer || phase === 'exchanging') settle('cancelled', '登录流程已关闭。') },
  }
}
