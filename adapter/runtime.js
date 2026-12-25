// Resolve the host's own packages, not a second copy of Cordis or the LLM service.
import { createRequire, findPackageJSON } from 'node:module'
import { dirname, isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { readFileSync } from 'node:fs'

function findAdapter() {
  const anchors = [
    process.env.DSH_INSTALL_DIR && join(process.env.DSH_INSTALL_DIR, 'package.json'),
    process.resourcesPath && join(process.resourcesPath, 'app', 'dsh', 'package.json'),
    join(dirname(process.execPath), 'resources', 'app', 'dsh', 'package.json'),
    process.argv[1], process.execPath,
  ]
  for (const anchor of anchors) {
    if (!anchor || !isAbsolute(anchor)) continue
    try { return createRequire(anchor).resolve('@deepseek-ai/dsh-llm-pi-ai') }
    catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error }
  }
  throw new Error('找不到 DSH 内置的 pi-ai 适配器。离线测试请设置 DSH_INSTALL_DIR。')
}

const adapterUrl = pathToFileURL(findAdapter())
const host = createRequire(adapterUrl)
const load = id => import(pathToFileURL(host.resolve(id)).href)
export const { PiAiAdapter } = await import(adapterUrl.href)
export const { LlmError, isAgentLoopRequest, resolveImageAttachmentAccess, resolveRetryPolicy } = await load('@deepseek-ai/dsh-llm')
export const { credentialRef } = await load('@deepseek-ai/dsh-credentials')
export const { default: z } = await load('@deepseek-ai/schemastery')

// pi-ai 1.9 publishes this subpath under the ESM 'import' condition only.
const manifest = findPackageJSON('@earendil-works/pi-ai', adapterUrl)
const apiExport = JSON.parse(readFileSync(manifest, 'utf8')).exports?.['./api/*']?.import
if (!apiExport?.startsWith('./') || !apiExport.includes('*')) {
  throw new Error('pi-ai 未导出预期的 ./api/* 接口，请检查 DSH 版本。')
}
export const completions = await import(new URL(apiExport.replace('*', 'openai-completions'), pathToFileURL(manifest)).href)
if (typeof completions.streamSimple !== 'function' || typeof completions.stream !== 'function') {
  throw new Error('当前 pi-ai 协议接口与小浣熊适配器不兼容。')
}
