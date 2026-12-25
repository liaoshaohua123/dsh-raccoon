# 商汤小浣熊 0.3.8

在 DSH 模型选择器中选 **商汤小浣熊**，再选模型和思考等级。插件只注册一个渠道，内部 ID 保持 `raccoon-test`。已经使用插件的会话无需迁移；早期绑定 `raccoon` 的会话、默认项或任务需重新选择。不要再添加同名的自定义渠道。

这个包负责小浣熊的对话请求和模型列表。账号的增删改、积分与有效期查看在另一个包 `@liaoshaohua123/dsh-raccoon-status`（「设置 → 小浣熊」），两者共用同一本账号簿。状态插件启用时，选择器还会用其目录数据在模型名旁显示实际倍率；没装状态插件不影响模型路由。

模型目录统一为上游实时目录（与设置页同源）。

## 聊天与账号

- DSH 的模型请求由本插件负责。
- 每次请求都重新解析当前账号，所以在「设置 → 小浣熊」里切换账号后，下一轮对话立刻生效，不用重启。
- 账号的唯一来源是账号簿（DSH 凭据记录 `raccoon-thinking-adapter/accounts-v1`）里 `active` 指向的那一条：

| 账号簿状态 | 本插件的取用 |
|---|---|
| 有 `active` 且指向一条有效记录 | 用那一条的 token |
| `active: null`（退出登录） | 不取任何 token，渠道不可用 |
| 记录还不存在（迁移前的旧 profile） | 退回全局引用 `RACCOON_TOKEN` |
| `active: 'legacy'`（1.5 之前的哨兵值） | 同样退回全局引用 |
| 记录结构不符合 `version: 1` | 当作没有可用账号 |

账号簿由 `@liaoshaohua123/dsh-raccoon-status` 维护；那个包在首次读取时会把全局 `RACCOON_TOKEN` 迁成一条普通账号，之后本插件就不再依赖全局引用了。**不装状态插件也能用**：只要在 DSH 凭据里配置 `RACCOON_TOKEN` 即可。

## 安装和停用

1. 在 DSH 的插件管理中选择“添加插件”，选包含 `package.json` 的本地目录。若拿到的是压缩包，请先解包，选择解出的 `package` 目录。已安装时不用重复操作。
2. 在「设置 › 小浣熊 → 账号管理」里启用一个账号（表格每行的「启用」），或在「添加账号」页走一次网页登录；没有状态插件时改为配置 `RACCOON_TOKEN`。每次请求解析当前账号；未配置或已退出时不列出模型；遇到 401 请检查凭据有效性。
3. 以 DeepSeek-V4.1-Flash-1214 为例，选 `Max` 发送 `level_5`，选 `Off` 发送 `off`。真实对话会使用账户积分。
4. 停用前先把使用本渠道的会话切到其他可用模型，再到插件管理停用“商汤小浣熊”。本地目录安装采用链接，使用中不要移动源码目录。

## 模型勾选

「设置 → 小浣熊 → 模型管理」和对话里的模型选择栏读的是**同一份上游模型目录**（`GET <baseUrl>/model_catalog`）：适配器不再自带写死的模型表，上游上架、下架、改名或改档位后，两边一起变。

- 勾选并保存的模型 id 写进本插件配置的 `enabledModels`，保存后本插件会重启并重新读取目录。
- `enabledModels` 为空 = 显示上游标记为可见的模型（与设置页默认视图一致）；非空 = 只显示其中可见的模型。隐藏模型（`visible: false`，桌面端内部路由）在设置页不可勾选，这里也始终忽略。
- 勾选的模型全都不在目录里时退回可见模型，避免把自己锁死在无模型可选。
- 目录最多每 60 秒读一次；切换账号后旧目录立即作废，下一次读取按新账号重读。读取失败保留上一次成功的目录，从未成功过则选择器为空，不回落到旧的内置表。

## 上游地址

默认上游是 `https://xiaohuanxiong.com/api/web/llm/v2`。配置项 `apiOrigin` 可换源站（例如 `https://mirror.example.com`），环境变量 `RACCOON_API_ORIGIN` 也可覆盖；插件配置优先，地址统一由 `models.js` 的 `resolveBaseUrl()` 解析。**非本机地址必须是 https**：`Authorization` 里带账号 token，只有 `localhost` / `127.0.0.1` / `[::1]` 允许用 http 走本机代理或调试。

## 从 0.1.0 升级

如果旧会话还显示已移除的档名，请在发送前重新选择一次。**DeepSeek 的旧 High、XHigh 对应现在的 Max，旧 Low 对应 Minimal。** 如果仍有七档，请刷新模型列表或重开会话页面。DSH 可能在发出请求之前拒绝旧选择。

## 原生档位

档位由上游目录的 `params.raccoon_thinking` 生成：`display_levels` 的标签（Minimal / Low / Medium / High / Max）对应 DSH 的档名，`value`（`level_N`）就是发给网关的 `raccoon_thinking_level`；`can_disable` 决定有没有 Off。上游没声明思考档位的模型不显示思考控件，也不发该字段。下表是 2026-12-24 目录的快照，上游调整后以目录为准。

每个可见选项对应一个独立值。数字 N 表示 `level_N`，`—` 表示不提供。加粗项为插件出厂默认，不是网关默认。

| 模型 | Off | Minimal | Low | Medium | High | Max |
| --- | --- | --- | --- | --- | --- | --- |
| SenseNova-6.9-Flash | off | — | 1 | — | **3** | 5 |
| SenseNova-6.8-Flash-Lite | off | 1 | 2 | — | **4** | 5 |
| DeepSeek-V4.1-Flash-1017 / 1214、Qwen4-Max | off | 1 | — | **3** | — | 5 |
| MiniMax-M4 | — | 1 | 2 | **3** | 4 | 5 |
| GLM-5.4、GLM-5.3-Flash、Kimi-K3.1-Pro | — | 1 | — | **3** | — | 5 |

配置项 `defaultEffort` 是渠道偏好，默认 `medium`。两款 SenseNova 没有 Medium，改用 High，保持旧版的请求值。为兼容已有偏好，仅当缺少对应档位时，minimal → low、low → minimal、medium → high、high 或 xhigh → max；回落档也没有时取该模型可用的第一个非 Off 档。这些规则不作用于会话显式选择。

## 请求内容

本版**不改写** DSH 发出的 `system` 与 `messages`：调用方传入的 `system` 原样透传。请求体唯一的字段改动是把顶层的 `reasoning_effort` 换成小浣熊的 `raccoon_thinking_level`。

## 积分明细归组

`groupUsage` 默认开启。DSH 桌面主对话发给小浣熊的请求复用本对话框的 `X-Raccoon-Session-ID`；同一轮里的首个请求、工具结果回传后的模型续跑及重试复用 `X-Raccoon-Turn-ID`，下一轮换一个轮次 ID。轮次 ID 为原生同款 RFC 9562 UUIDv7（时间有序）；`X-Raccoon-Session-ID` 也是 UUIDv7 形态，由 DSH 会话 UUID 确定性派生的别名，不落存储，不改 DSH 自身会话 ID。辅助调用与独立调用不归组。关闭 `groupUsage` 会停用这两个归组头。

## 查看本地诊断

`diagnostics` 默认开启，可在插件配置里设为 `false` 停止新增记录。首次完成请求后，DSH 的 JSON 存储会在 `DSH_HOME/storages/raccoon-thinking-diagnostics.json` 保存最近 100 条摘要。时间为 UTC；辅助调用也可能有独立记录，不能把它们误当成主回复的对照组。

`effort` 为本次使用的原生档名，`wire` 为发包前的字段值，并非服务器回执。另记模型、完成状态、思考块数、思考字符数和上游报告的 `reasoningTokens`。`null` 指未报告，不等于 0。

## 499 中止与重试

小浣熊网关在自己的等待上限后会以 HTTP 499 `{"code":999990,"message":"client has aborted request",...}` 中止请求。本插件只在该错误**没有产出任何内容**时，把它改写成传输类错误，让 DSH 的分类器归为 `TRANSPORT`；其余错误（包括真正的 400 参数错误）保持原样。

重试策略为 `normal` 模式、最多重试 2 次、仅 `TRANSPORT` 可重试，退避用 DSH 默认值（500ms 起、上限 10s、10% 抖动）。重试由 DSH 内置的 `@deepseek-ai/dsh-llm-retry` 执行：同一轮内重跑失败步骤，不重复已输出的内容。

## 免责声明

- 这是非官方项目，与商汤科技无关，未获其认可或支持。
- 它使用小浣熊桌面端的网页接口与请求头。接口、协议、模型目录或风控随时可能变化导致不可用，不提供任何稳定性保证。
- 账号、积分以及使用方式是否符合平台规则和当地法律法规，由使用者自行负责。
- 按“现状”提供，不附带任何明示或默示的担保。

## 范围与维护

适配 DSH Desktop 0.3.0-rc.4 / pi-ai 1.9.0。通过 `registerAdapter` 注册独立渠道，复用 `PiAiAdapter` 的消息、工具、附件和流式处理；仅本渠道的 `onPayload` 将顶层 `reasoning_effort` 转成 `raccoon_thinking_level`。模型、接口或宿主依赖变动时应重新核验。

离线测试验证的是请求格式和模拟响应，并不证明网关接受 `off`、区分每个档位或一定返回思考内容。若请求失败，请保留模型名、档位和错误码。HTTP 200 也可能包含流式错误。

从 DSH 的 PowerShell 工作环境进入插件目录，使用 Node 版本支持 `node:module.findPackageJSON` 的运行时执行 `npm test`。独立终端需设置 `DSH_INSTALL_DIR` 为本机 `@deepseek-ai/dsh` 所在目录。无需 npm install。测试仅在隔离进程里使用模拟凭据和 SSE，并禁用 TCP 连接。

## 更新记录

### 0.3.8

- 模型目录改为实时读取上游 `model_catalog`（与设置页同源），删除静态模型表；模型被上游下架就自动消失，新上架自动出现。
- 非回环上游强制 https；补免责声明。
- 其余见上，继承 0.3.7 的全部行为。

### 0.3.7

- 小浣熊 499（`code 999990`、`client has aborted request`、无产出）改写为 `TRANSPORT` 类错误；重试策略改为最多 2 次重试、仅 `TRANSPORT`。
- `X-Raccoon-Turn-ID` 改用 RFC 9562 UUIDv7；`X-Raccoon-Session-ID` 改为由 DSH 会话 UUID 确定性派生的 UUIDv7 别名。

### 0.3.5

- 账号改为从账号簿 `raccoon-thinking-adapter/accounts-v1` 的 `active` 取用，每次请求重新解析；`active: null` 视为退出，不再回落到全局凭据。
- 保留对旧 profile 的兼容：记录不存在、或 `active` 仍是 1.5 之前的字面量 `'legacy'` 时，退回全局引用 `RACCOON_TOKEN`。
- 记录结构不是 `version: 1` 时当作没有可用账号，避免读到半截数据就发请求。
- `enabledModels` 由「设置 → 小浣熊 → 模型管理」写入；空数组 = 不限制。
