# dsh-raccoon

非官方的 DeepSeek Harness（DSH）小浣熊插件：把商汤小浣熊接进 DSH 的模型选择器，并在「设置 → 小浣熊」里管理账号、每日积分与模型勾选。

> 非官方项目，与商汤科技无关，未获其认可或支持。接口、协议与风控随时可能变化，详见文末免责声明。

## 包含的包

| 包 | 版本 | 作用 |
| --- | --- | --- |
| `@liaoshaohua123/dsh-raccoon-adapter` | 0.3.8 | 注册「商汤小浣熊」模型渠道：实时模型目录、原生思考档位、请求路由与可选积分归组 |
| `@liaoshaohua123/dsh-raccoon-status` | 1.8.3 | 「设置 → 小浣熊」：多账号账号簿、积分/有效期、每日签到、网页登录、桌面端登录态同步、模型勾选 |

两个包可以单独安装，也可以一起安装，共用同一本账号簿。`dist/` 里是打包好的 `.tgz` 与 `SHA256SUMS.txt`；`adapter/`、`status/` 是对应的源码（与 `.tgz` 内容一致）。

## 功能

### 适配器 `@liaoshaohua123/dsh-raccoon-adapter`

- 模型列表实时读取上游 `model_catalog`（与设置页同源），不在插件里写死模型表；隐藏模型不进选择器。
- 按上游目录生成 DSH 原生思考档位（Minimal / Low / Medium / High / Max / Off），发给网关的字段是 `raccoon_thinking_level`。
- 每次请求都重新解析当前启用账号（在「设置 → 小浣熊」切号后下一轮立刻生效）；不装状态插件时可退回全局凭据 `RACCOON_TOKEN`。
- 可选积分明细归组请求头（`X-Raccoon-Session-ID` / `X-Raccoon-Turn-ID`，不含对话内容），可关闭。
- 非回环上游强制 https；本机代理/调试可用 http 回环地址。
- 上游 499（请求中止且无任何产出）改写为可重试的传输错误，最多重试 2 次。

### 状态与账号 `@liaoshaohua123/dsh-raccoon-status`

- 多账号账号簿（DSH 凭据记录 `raccoon-thinking-adapter/accounts-v1`），按 JWT `sub` 归组；退出、删除、切换都不影响别的账号。
- 账号管理页：当前启用账号详情卡、积分与有效期、账号表格、单行读取、逐个签到、自动签到开关（默认关）。
- 添加账号：本机回环网页登录（授权码流程，不需要 client_secret）与桌面端登录态接入/跟随。
- 模型管理：模型目录、标价与实际倍率、限免/折扣、上下文，以及 DSH 模型选择栏的勾选配置（写回适配器 `enabledModels`）。
- 每日签到：预检 → `daily-claim/prepare` → 浏览器内跑阿里云官方验证（无痕/滑块）→ `daily-claim` 领取；`claim_token` 以一次性内存票据隔离，不落盘、不出现在 HTTP 响应里。
- 账号/积分/模型/登录接口的上游地址与桌面端登录文件路径可用插件配置或环境变量覆盖；每日签到固定走官网源站。

完整细节分别见 [`adapter/README.md`](adapter/README.md) 与 [`status/README.md`](status/README.md)。

## 安装

1. 解包 `dist/` 里对应的 `.tgz` 得到 `package` 目录（也可以直接用 `adapter/`、`status/` 源码目录）。
2. 在 DSH 插件管理里选「添加插件」，选中包含 `package.json` 的目录。本地目录安装是链接方式，装完不要移动它。
3. 先装状态插件（可选），到「设置 → 小浣熊 → 添加账号」登录或接入账号；再装适配器，在模型选择器里选「商汤小浣熊」。
4. 不装状态插件时，适配器可只用 DSH 凭据里的 `RACCOON_TOKEN`。

要求：DSH Desktop `^0.3.0-rc.4`（见 `package.json` 的 `engines.dsh`）。两个包都带 `"private": true`，不会意外发布到 npm。

## 配置

适配器（`adapter/cordis.patch.yml` 的 `config`）：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `defaultEffort` | `medium` | 渠道默认思考档偏好（minimal / low / medium / high / max） |
| `diagnostics` | `true` | 在 `DSH_HOME/storages/raccoon-thinking-diagnostics.json` 记录最近 100 条请求摘要（不含对话内容） |
| `groupUsage` | `true` | 是否发送积分明细归组请求头 |
| `enabledModels` | `[]` | 「模型管理」勾选结果；空数组 = 显示上游标记为可见的全部模型 |
| `apiOrigin` | 空 | 覆盖上游源站（也可用环境变量 `RACCOON_API_ORIGIN`） |

状态插件：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `apiOrigin` | `https://xiaohuanxiong.com` | 覆盖账号/模型/登录等接口的源站（也可用 `RACCOON_STATUS_API_ORIGIN`）；每日签到固定走官网 |
| `userInfoUrl` / `balanceUrl` / `catalogUrl` / `authorizeUrl` / `exchangeUrl` | 由 `apiOrigin` 派生 | 单独覆盖某个接口地址（签到链路不在此列） |
| `desktopAuthFile` / `desktopAuthDir` | 桌面端默认位置 | 覆盖桌面端 `auth.json` 路径（也可用 `RACCOON_STATUS_DESKTOP_AUTH` / `RACCOON_STATUS_DESKTOP_DIR`） |
| `stateDir` | `DSH_HOME/raccoon-status` | 签到状态文件目录 |
| `autoCheckin` | `false` | 启动时自动预检（不在后台领取） |

## 数据与隐私

- 账号 token 存在 DSH 凭据里，不写进插件源码、日志、签到状态文件或 HTTP 响应。
- 签到状态文件只保留最近 20 条状态/历史，不含任何 token。
- 诊断摘要只记模型、档位、完成状态、思考块/字符数和上游报告的 token 数，不含对话文本。
- 签到验证会在浏览器内加载阿里云官方验证码脚本（`o.alicdn.com`），并把验证参数提交给小浣熊上游。

## 开发与测试

```powershell
# adapter（独立终端需先把 DSH_INSTALL_DIR 指向本机 @deepseek-ai/dsh 所在目录）
cd adapter
node --test test/offline.mjs

# status
cd status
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
