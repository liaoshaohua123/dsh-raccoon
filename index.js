/**
 * 商汤小浣熊 —— 单一插件入口。
 *
 * 一个包提供两半：
 *   - 模型渠道（adapter.js）：注册「商汤小浣熊」模型选择器、原生思考档位、请求路由；
 *   - 设置页（status.js + client.js）：多账号账号簿、积分与有效期、每日签到、网页登录、
 *     桌面端登录态同步、模型勾选。
 *
 * 两半共用同一本账号簿（DSH 凭据记录 raccoon-thinking-adapter/accounts-v1）
 * 与同一份上游模型目录。
 */

import { z } from './runtime.js'
import { EFFORTS } from './models.js'
import * as adapter from './adapter.js'
import * as status from './status.js'

export const name = 'raccoon'
export const inject = ['llm', 'credentials', 'webServer', 'configEditor']

export const Config = z.object({
  // 模型渠道
  defaultEffort: z.union(EFFORTS).default('medium'),
  diagnostics: z.boolean().default(true),
  groupUsage: z.boolean().default(true),
  syncUsageTitle: z.boolean().default(true),
  // 「设置 › 小浣熊 → 模型管理」勾选并保存的模型 id。空数组 = 不限制。
  enabledModels: z.array(z.string()).default([]),
  // 同一页手写的上下文窗口 / 最大输出量（token 数），按模型 id 存；
  // 留空的字段回落到内置清单或上游目录的值。
  modelOverrides: z.dict(z.object({
    contextWindow: z.number().step(1).min(1),
    maxTokens: z.number().step(1).min(1),
  })).default({}),
  // 模型网关源站；留空用默认源站，也可用环境变量 RACCOON_API_ORIGIN 覆盖。
  modelApiOrigin: z.string().default(''),

  // 设置页：账号 / 积分 / 模型目录与登录接口
  statusApiOrigin: z.string().default(''),
  userInfoUrl: z.string().default(''),
  balanceUrl: z.string().default(''),
  catalogUrl: z.string().default(''),
  authorizeUrl: z.string().default(''),
  exchangeUrl: z.string().default(''),
  desktopAuthFile: z.string().default(''),
  desktopAuthDir: z.string().default(''),
  stateDir: z.string().default(''),
  autoCheckin: z.boolean().default(false),
})

export function apply(ctx, config = {}) {
  status.apply(ctx, config)
  adapter.apply(ctx, config)
}
