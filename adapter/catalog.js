import { normalizeCatalog } from './models.js'

// 与状态插件请求上游时用同一组桌面端请求头。
export const CLIENT_HEADERS = Object.freeze({
  'X-Client-Platform': 'desktop-windows',
  'X-Client-Version': 'v1.0.35',
})

/**
 * 读取上游模型目录（`GET <baseUrl>/model_catalog`），返回归一化后的模型行。
 * 与「设置 › 小浣熊 → 模型管理」同源；任何失败都抛出，由调用方保留上一次成功结果。
 */
export async function fetchCatalog(baseUrl, token, { fetchImpl = globalThis.fetch, timeoutMs = 8000 } = {}) {
  if (typeof fetchImpl !== 'function') {
    throw Object.assign(new Error('当前环境没有 fetch，无法读取小浣熊模型目录。'), { code: 'TRANSPORT' })
  }
  let response
  try {
    response = await fetchImpl(`${baseUrl}/model_catalog`, {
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
    throw Object.assign(new Error(aborted ? '读取小浣熊模型目录超时' : '无法连接小浣熊模型目录'), {
      code: aborted ? 'TIMEOUT' : 'TRANSPORT',
    })
  }
  if (!response.ok) {
    throw Object.assign(new Error(response.status === 401
      ? '小浣熊未接受当前账号的凭据（模型目录 HTTP 401）'
      : `小浣熊模型目录返回 HTTP ${response.status}`), {
      code: response.status === 401 ? 'AUTH' : 'UPSTREAM',
      status: response.status,
    })
  }
  let json
  try {
    json = await response.json()
  } catch {
    throw Object.assign(new Error('小浣熊模型目录响应无法解析'), { code: 'UPSTREAM' })
  }
  if (json && typeof json === 'object' && json.code !== undefined && json.code !== 0 && json.code !== '0') {
    throw Object.assign(new Error(`小浣熊模型目录业务错误（${json.code}）`), { code: 'BIZ' })
  }
  const data = json && typeof json === 'object' && json.data !== undefined ? json.data : json
  return normalizeCatalog(data)
}
