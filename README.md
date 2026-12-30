# dsh-raccoon

非官方的 DeepSeek Harness（DSH）小浣熊插件：**一个包**把商汤小浣熊接进 DSH —— 模型选择器里的「商汤小浣熊」渠道，加上「设置 → 小浣熊」里的账号、积分与模型管理。

> 非官方项目，与商汤科技无关，未获其认可或支持。接口、协议与风控随时可能变化，详见文末免责声明。

## 更新记录

### 1.1.0

- 模型列表改为动态获取：状态页从上游 `model_catalog` 拉取可见模型并自动映射思考档位，新上架模型无需手改内置清单即可在模型选择栏出现。
- 模型管理支持编辑「上下文窗口 / 最大输出量」，保存到 `modelOverrides`。
- 请求附带账单标题头 `X-Raccoon-Title`（`syncUsageTitle` 默认开启，随 `groupUsage` 生效）。
- 适配新版 DSH（`engines.dsh` 支持 `^0.3.0-rc.4 || ^0.4.0-rc.2`）。

## 一个插件，两半

| 部分 | 文件 | 作用 |
| --- | --- | --- |
| 模型渠道 | `adapter.js`、`models.js`、`diagnostics.js`、`grouping.js`、`runtime.js` | 注册「商汤小浣熊」模型选择器：内置与上游动态模型目录、原生思考档位、请求路由与可选积分归组 |
| 设置页 | `status.js`、`client.js`、`accounts.js`、`endpoints.js`、`desktop.js`、`login.js`、`checkin.js` | 「设置 → 小浣熊」：多账号账号簿、积分/有效期、每日签到、网页登录、桌面端登录态同步、模型勾选与容量设置 |

两半共用同一本账号簿（DSH 凭据记录 `raccoon-thinking-adapter/accounts-v1`）与同一份上游模型目录。

积分明细归组请求头（`X-Raccoon-Session-ID` / `X-Raccoon-Turn-ID`）与账单标题头（`X-Raccoon-Title`，只含会话标题，不含对话内容）可选，可用 `groupUsage: false` 关闭。

## 功能

### 模型选择与对话

- 模型选择器里的「商汤小浣熊」渠道，内置模型目录与原生思考档位（Minimal / Low / Medium / High / Max / Off），发给网关的字段是 `raccoon_thinking_level`。
- 模型目录会合并上游 `model_catalog` 的可见新模型（按 `display_levels` 映射思考档位），上游新上架后勾选保存即可出现在模型选择栏。
- 请求附带账单标题头 `X-Raccoon-Title`：优先用 DSH 已接受的会话标题（用户改名或模型生成），否则用首条用户消息的前 8 个字符。
- 每次请求都重新解析当前启用账号（在「设置 → 小浣熊」切号后下一轮立刻生效）；账号簿不存在时退回全局凭据 `RACCOON_TOKEN`。
- 上游 499（请求中止且无任何产出）改写为可重试的传输错误，最多重试 2 次。
- 本地诊断摘要默认记录在 `DSH_HOME/storages/raccoon-thinking-diagnostics.json`（最近 100 条，不含对话内容）。

### 账号与设置页

- 多账号账号簿（DSH 凭据记录 `raccoon-thinking-adapter/accounts-v1`），按 JWT `sub` 归组；退出、删除、切换都不影响别的账号。
- 账号管理页：当前启用账号详情卡、积分与有效期、账号表格、单行读取、逐个签到、自动签到开关（默认关）。
- 添加账号：本机回环网页登录（授权码流程，不需要 client_secret）与桌面端登录态接入/跟随。
- 模型管理：模型目录、标价与实际倍率、限免/折扣、上下文，以及 DSH 模型选择栏的勾选配置（写回本插件 `enabledModels`）；「上下文窗口 / 最大输出量」支持 token 数或 `512K`、`64K`、`1M` 写法，保存到 `modelOverrides`。
- 每日签到：预检 → `daily-claim/prepare` → 浏览器内跑阿里云官方验证（无痕/滑块）→ `daily-claim` 领取；`claim_token` 以一次性内存票据隔离，不落盘、不出现在 HTTP 响应里。
- 账号/积分/模型/登录接口的上游地址与桌面端登录文件路径可用插件配置或环境变量覆盖；每日签到固定走官网源站。

## 安装

1. 在 DSH 插件管理里选「添加插件」，选中包含 `package.json` 的目录（解包 `dist/` 里的 `.tgz` 得到 `package` 目录，或直接用仓库根目录）。
2. 到「设置 → 小浣熊 → 添加账号」登录或接入账号；然后在模型选择器里选「商汤小浣熊」。
3. 本地目录安装采用链接方式，装完不要移动源码目录。停用前先把相关会话切到其他可用模型。

要求：DSH Desktop `^0.3.0-rc.4 || ^0.4.0-rc.2`（见 `package.json` 的 `engines.dsh`）。包带 `"private": true`，不会意外发布到 npm。

## 配置

入口 `cordis.patch.yml` 的 `config`（`index.js` 的 `Config` 校验）：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `defaultEffort` | `medium` | 渠道默认思考档偏好（minimal / low / medium / high / max） |
| `diagnostics` | `true` | 记录本地诊断摘要（最近 100 条，不含对话内容） |
| `groupUsage` | `true` | 是否发送积分明细归组请求头 |
| `syncUsageTitle` | `true` | 是否附带账单标题头 `X-Raccoon-Title`（依赖 `groupUsage`） |
| `enabledModels` | `[]` | 「模型管理」勾选结果；空数组 = 不限制 |
| `modelOverrides` | `{}` | 模型容量覆盖：`{ 模型 id: { contextWindow?, maxTokens? } }`（正整数 token 数） |
| `modelApiOrigin` | 空 | 覆盖对话网关源站（也可用环境变量 `RACCOON_API_ORIGIN`） |
| `statusApiOrigin` | `https://xiaohuanxiong.com` | 覆盖账号/积分/模型目录/登录等接口源站（也可用 `RACCOON_STATUS_API_ORIGIN`）；每日签到固定走官网 |
| `userInfoUrl` / `balanceUrl` / `catalogUrl` / `authorizeUrl` / `exchangeUrl` | 由 `statusApiOrigin` 派生 | 单独覆盖某个接口地址（签到链路不在此列） |
| `desktopAuthFile` / `desktopAuthDir` | 桌面端默认位置 | 覆盖桌面端 `auth.json` 路径 |
| `stateDir` | `DSH_HOME/raccoon-status` | 签到状态文件目录 |
| `autoCheckin` | `false` | 启动时自动预检（不在后台领取） |

## 数据与隐私

- 账号 token 存在 DSH 凭据里，不写进插件源码、日志、签到状态文件或 HTTP 响应。
- 签到状态文件只保留最近 20 条状态/历史，不含任何 token。
- 诊断摘要只记模型、档位、完成状态、思考块/字符数和上游报告的 token 数，不含对话文本。
- 签到验证会在浏览器内加载阿里云官方验证码脚本（`o.alicdn.com`），并把验证参数提交给小浣熊上游。

## 开发与测试

```powershell
# 独立终端需先把 DSH_INSTALL_DIR 指向本机 @deepseek-ai/dsh 所在目录
node --test test/*.mjs
```

无需 `npm install`。离线测试使用模拟上游与模拟凭据，不产生真实请求，也不消耗账号积分。

## 校验

对照 `dist/SHA256SUMS.txt` 里的值（Windows PowerShell 可用 `Get-FileHash -Algorithm SHA256`，Linux/macOS 用 `sha256sum -c`）。

## 免责声明

- 这是非官方项目，与商汤科技无关，未获其认可或支持。
- 它使用小浣熊桌面端的网页接口与请求头。接口、协议、模型目录或风控随时可能变化导致不可用，不提供任何稳定性保证。
- 账号、积分以及使用方式是否符合平台规则和当地法律法规，由使用者自行负责。
- 按“现状”提供，不附带任何明示或默示的担保。

## 许可证

[Apache License 2.0](LICENSE)
