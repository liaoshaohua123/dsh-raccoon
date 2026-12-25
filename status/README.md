# 小浣熊账号与状态 1.8.3（DSH 设置页）

在 DSH 的「设置 → 小浣熊」里有三页：

- **账号管理**：顶部是当前启用账号的详情卡（昵称、有效期、积分和全局汇总）；启动自动检查开关可用。单个账号在本行操作列签到，不必先启用；下方「每日积分」卡显示当前账号签到状态、近期记录和官网入口。
- **添加账号**：网页登录与桌面端接入只放在这一页；账号管理页不出现任何加账号的操作。
- **模型管理**：模型目录、标价和实际倍率、限免/折扣、上下文等信息，以及 DSH 模型选择栏的勾选配置。

对话输入框的「商汤小浣熊」模型列表和当前模型按钮也会显示倍率：优先显示当前启用账号的实际倍率（`×0.5` 等），倍率为零显示「免费」或「限免」，仅有标价时标明「标价」。模型目录读取在后台进行，不影响选模；在模型管理页点「刷新」也会更新角标。读取失败时只显示模型名，不猜价格。

## 界面口径

1. **账号名默认是上游昵称**。宿主每次读到 `user_info.name` 就写回账号簿。同昵称撞车时后加的那条自动带 `(2)` 序号。已移除改名按钮和编辑框，旧备注保留，副行仍展示上游昵称。
2. **打开设置页只刷新「当前启用」那一个**（`GET /overview?scope=active&fresh=1`），快；点「刷新全部账号」才把所有账号逐个读一遍（`scope=all`）。
3. **单行读取**：从没读过的行在**积分格内**给一个「读取」按钮，只读那一行（`scope=one&id=…`），别的行保持原样，汇总随之重算。
4. **失败只落在那一行**：某个账号的上游读失败，只让那一行显示错误，不影响其它行。
5. **移除 = 连凭据一起删**，二次确认里写明。
6. **同一件事只说一次**：「已过期」只由有效期列表达，「凭据被拒」和健康 pill 挂在账号名下，不再在四处重复。
7. **没有可用账号时说清后果**：有账号但一个都没启用时，当前账号卡写明「现在没有可用账号，小浣熊请求会失败」，主按钮是「去列表启用」而不是「添加账号」。
8. **隐藏模型只能看不能选**：上游目录里 `visible: false` 的模型（例如桌面端内部路由 `raccoon-*`）在「显示全部」里可见，但永远显示为未勾选、勾选框禁用置灰；空勾选时的「全选」只勾可见模型，保存时也不会写入隐藏模型 id。

## 表格与当前账号卡

| 位置 | 内容 |
|---|---|
| 当前启用卡 | 昵称 · 手机号 · 账号 ID；四列指标（剩余有效期 + 进度条 / 积分余额 + 充值·奖励拆分 / 今日·本月获得 / 账号 ID + 注册时间）；底部汇总「共 N 个账号 · 正常 x · 未读取 y · 5 天内到期 z · 最后检查 HH:MM」 |
| 账号表格 | 6 列：**启用 / 账号 / 积分 / 剩余有效期 / 今日签到 / 操作**。签到、移除并排；已签到、需登录或不可领取的签到按钮置灰 |
| 今日签到 | 表格、顶部计数和下方当前账号卡共用状态。按北京时间核对官网领取状态与当日正数 `daily_grant`，已确认领取优先；只有明确 `claimable` 才标「可签到」。不凭余额、当天总收入或过去的失败记录猜测，信息不足显示待确认或未读取 |
| 账号列 | 主行是名称 + 凭据被拒 / 健康 pill；副行是手机号 ·（自定义名的上游昵称）·（迁自全局） |
| 积分列 | 读到就是数字；缓存回放的数据在下方标出它自己的读取时刻（`HH:MM`）；从没读过是「未读取」+「读取」按钮 |

表头和内容共用列宽 `60 / auto / 68 / 74 / 68 / 112`，积分和有效期靠右，启用、签到状态及操作居中。窄屏在表格内横向滚动，模型表仍按内容自适应。

## 旧宿主降级

宿主 `index.js` 是长驻 ES 模块，**改完不会自动重载**：`client.js` 刷新页面即可，宿主侧要禁用再启用插件（HMR 不接管这个包）。

为了不让页面在宿主没跟上时白屏，客户端检测到 `/overview` 回「未知接口」/404 时自动退回 `/accounts` + `/status`，拼出同一张表，并在页脚说明「宿主进程还是旧版本：目前只能读取使用中那个账号的积分与状态」。这种降级态下不渲染单行「读取」按钮（那个接口不存在）。

## 账号簿：本质是多账号

设置页和小浣熊聊天渠道共用一本账号簿（DSH 凭据记录 `raccoon-thinking-adapter/accounts-v1`），每条 = 一份凭据 + 一个稳定 id。三条口径：

1. **任何操作都只动该动的那一条**。登录、接入桌面端、切换、退出、改名、删除，都不会覆盖别的账号。
2. **同一账号认 `sub`，不认 token**。小浣熊的 IAM JWT 里 `sub` 是用户 id；同一账号重新登录会拿到新 token 但 `sub` 不变，于是新 token **就地替换**老 token，不会多出一条看起来重复的账号。不同 `sub` 一定是不同账号。拿不到 JWT 声明时退回 token 指纹。
3. **删除 = 连凭据一起删**。来自 DSH 全局 `RACCOON_TOKEN` 的那一条，删除时会把全局引用一并 `unset`，不留「删了还能回来」的后门。

| 操作 | 对账号簿的影响 |
|---|---|
| 网页登录（同账号） | 就地换 token；旧 token 丢弃。已有启用的账号时不会切换 |
| 网页登录（不同账号） | 新增一条；已有启用的账号时不会切换 |
| 桌面端「立即接入」 | 同账号就地更新；不同账号新增一条；已有启用的账号时不会切换 |
| 桌面端自动跟随 | **只**同步当前启用账号的新凭据；账号不同时只提示，等你点「接入」 |
| 退出登录 | 保留账号与凭据，当前置空，同时关掉自动跟随 |
| 删除 | 删除该条记录；迁移自全局凭据的还会清掉 `RACCOON_TOKEN` |
| 改名 | 只改备注（标记为手工命名），不碰凭据；填回上游昵称则恢复跟随昵称 |
| 读到上游昵称 | 未手工改名的行，名字跟着昵称走（`meta.customLabel` 未设置时） |

旧数据自动收敛，不需要手工修：

- 空记录 + 全局 `RACCOON_TOKEN` → 迁成一条普通账号（`legacyMigrated` 只迁一次）。
- 1.4 记录里的 `active: 'legacy'` 哨兵 → 换成真账号并选中它。
- 1.4 的「移除原有账号」只写了 `legacyHidden: true`、并没删全局凭据 → 那份 token 成了看不见但有效的孤儿，现在会重新列出来（不抢当前账号），你可以真正删掉它。
- 同一账号存了两行 → 读时合并，保留签发更新的 token，并把 `active` 指向保留下来的那行（顺手落盘修一次）。

## 数据从哪来

宿主按账号调用上游接口。账号页刷新读取前四项，模型页读取最后一项。刷新不调用领取准备或提交接口，不生成票据，不弹验证，也不写入签到历史：

| 接口 | 用途 |
|---|---|
| `GET /api/web/auth/v1/user_info` | 账号（昵称/手机号会记进账号簿，昵称同时成为该行默认名） |
| `GET /api/web/points/v1/balance` | 积分 |
| `GET /api/web/office/v3/setting_info` | 本日领取状态（团队账号优先读团队接口） |
| `GET /api/web/points/v2/bills?type=income&paging.limit=100` | 复核今日到账流水 |
| `GET /api/web/llm/v2/model_catalog` | 模型目录与倍率 |

总览页按账号逐个读上游：并发 3，每行独立失败，单行结果缓存 12 秒；回放缓存超过 90 秒才在界面上标成旧数据。

## 上游地址配置

账号、模型、登录等接口的默认源站是 `https://xiaohuanxiong.com`，可以用插件配置或环境变量覆盖；每日签到固定走官网源站（不随 `apiOrigin` 变化）：

- 插件配置（`cordis.patch.yml` 里该插件条目的 `config`）：`apiOrigin` 换整个源站；`userInfoUrl` / `balanceUrl` / `catalogUrl` / `authorizeUrl` / `exchangeUrl` 可分别单独覆盖。
- 环境变量：`RACCOON_STATUS_API_ORIGIN`（插件配置优先于环境变量）。

账号/积分/模型/登录接口由 `endpoints.js` 的 `resolveEndpoints()` 统一解析，宿主与网页登录流程共用同一份结果；签到链路（`checkin.js`）固定使用官网源站。

## 网页登录（新增账号的主要方式）

小浣熊的网页授权走的是原生应用那套授权码 + 本机回环（RFC 8252），官方 Electron 客户端自己就是 `listen(0)` 起回环服务再接回调 —— **不需要 client_secret，也不用装桌面端**。

点「网页登录」后插件做的事：

1. 起一个只绑 `127.0.0.1` 的临时服务，端口交给系统分配；
2. 打开 `https://xiaohuanxiong.com/authorize?login_source=desktop&appname=商汤小浣熊客户端&desktop_callback=loopback&state=<64 hex>&redirect=http://127.0.0.1:<port>/auth/callback`
   （`login_source` 和 `desktop_callback` 少一个就会退回 `office-raccoon://` 自定义协议，只回 state 不回 code）；
3. 浏览器里登录 → 带 `?code=&state=` 跳回本机 → `POST /api/web/auth/v1/login_with_authorization_code {authorization_code}` 换 token；
4. 按 `sub` 归组写进账号簿：同账号换 token，不同账号加一条；只有当前没有启用任何账号时才会设为当前，已有启用的账号不会被替换。

约束：

- `state` 本机随机生成（32 字节 hex），回调时先比长度再 `timingSafeEqual`；不匹配的请求一律 400，不换码。
- 一次只允许一个进行中的登录；重复点返回同一个授权地址。
- 5 分钟没等到浏览器就作废并关掉监听；取消、报错、成功都会立刻关。
- token 只经 `onToken` 交给宿主写凭据，不经过任何 HTTP 响应。
- 拿到的 IAM JWT 有效期 30 天，到期重新点一次「网页登录」。

## 桌面端登录同步

宿主读桌面端登录文件 `auth.json` 的 `access_token`：默认从用户主目录拼 `.office-raccoon/agent/config/auth.json`，但不再写死——插件配置 `desktopAuthFile`（完整文件）或 `desktopAuthDir`（目录，自动拼 `auth.json`）可覆盖，环境变量 `RACCOON_STATUS_DESKTOP_AUTH` / `RACCOON_STATUS_DESKTOP_DIR` 也可覆盖，配置优先。文件大小、JSON、token 字符集都校验，异常一律当「没读到」。

- **自动跟随**（默认开启，退出时关闭）：轮询 15 秒，只在文件 mtime 变化时动作；**只**处理「同一 `sub`、桌面端签发更新」的情况。
- 桌面端登录态与当前启用的账号不同时，自动跟随不动手，界面显示「可接入」，点「接入」才保存到账号列表，且不会改动当前账号。
- 更旧的桌面端登录态只提示，不覆盖。
- 读不到同步状态时这张卡不会消失，而是变成「不可用」+ 原因，避免用户以为功能没了。

## 每日签到（借鉴社区实现）

2026-12-09 起小浣熊把每日积分改成了「手动领取 + 阿里云安全验证」。GitHub 上挂着「小浣熊签到」的方案分两类，经真号实测 + 源码核对后分清了真假：

1. **旧接口路线（实测已领不到每日 300）**：
   - [`90dzdbm/dsh-bm-connect-raccoon`](https://github.com/90dzdbm/dsh-bm-connect-raccoon)（`lib/checkin.js`）调 `POST /api/web/desktop/v1/login/points/grant` 并在 DSH 启动时自动跑一次、状态落盘 `checkin-state.json`；[`AIcivilization/dsh-checkin-all`](https://github.com/AIcivilization/dsh-checkin-all) 又补了 `setting_info` 激活会话再调同一接口。
   - **真号实测结果**：这两个接口对该账号返回 `granted:false, popup:null`，`daily_point_claim.status` 仍是 `claimable`，余额不变。上游 `dsh-checkin-all` 的 [issue #10](https://github.com/AIcivilization/dsh-checkin-all/issues/10) 也记录了同一现象（13569 分跑完插件不动，网页手动领才涨到 13869）；[`magpie-community/plugins`](https://github.com/magpie-community/plugins/blob/48564e3578b8a8e46e9cf6921a17a389db6f9d7f/packages/raccoon/index.mjs) 源码注释直接点明：`login/points/grant` 是**桌面端首次登录奖励（onboarding grant，3000 分档）**接口，不是每日 300 领取接口。这也是 `granted:false` 的真正含义。
   - 我们借走了它的**服务骨架**：原子写状态文件（临时文件改名）、最多 20 条历史、同账号并发共享一个进行中 Promise、手动签到不受自动开关限制、自动签到当天已有终态就本地跳过。
2. **现行真正的每日领取路线（实测 +300 到账）**：
   - [`techysy/10router`](https://github.com/techysy/10router/blob/e35d7dedf2e3b98583f5744d803a74e4b4331a5c/open-sse/services/usage/xiaohuanxiong.js)（`open-sse/services/usage/xiaohuanxiong.js`）与 [`robbsluo/coding2api`](https://github.com/robbsluo/coding2api/blob/main/src/provider/raccoon/activity.py)（`src/provider/raccoon/activity.py`）给出的官网现行两步协议：
     1. `POST /api/web/points/v2/daily-claim/prepare`（空 JSON `{}`）→ `data.claim_token`、`points`、`business_date`；
     2. 在浏览器里跑阿里云验证码 `initAliyunCaptcha`（硬编码参数 `SceneId: '1pkmy0x3'`、`prefix: 'hk1r5l'`、`region: 'cn'`，**正常 `success` 回调、不篡改 `captchaVerifyCallback`**）→ 拿到 `captchaVerifyParam`；
     3. `POST /api/web/points/v2/daily-claim`，body `{ claim_token, captcha_param }` → `code:0, data:{status:'claimed', granted_points, available_points, expire_at}`。
   - **真号验证（2026-12-23）**：用普通 `initAliyunCaptcha` 正常回调，阿里云「无痕验证」**直接通过、连滑块都没弹**，调 `daily-claim` 后返回 `granted_points:300, available_points:2528`（原余额 2228），`daily_point_claim.status` 立即变 `claimed`，收入流水新增 `daily_grant +300`（`expire_at` 延至 2026-12-29 23:59:59）。`coding2api` 当年失败是因为它的注入脚本故意把 `captchaVerifyCallback` 改成返回 false 去偷参数，不是正常 `success` 链路。
   - **状态判定与流水读取**借自 `magpie-community/plugins`：
     - 以 `setting_info.daily_point_claim` 为准：`claimable` = 今天还有一笔待领（且核 `business_date_timestamp` 是北京今天），`claimed` = 已领；不能拿「已登录/心跳成功」当已领（心跳只刷新 `last_seen_at`，不发积分也不续期）。
     - 流水查 `type=income&paging.limit=100`：默认 `type=all&limit=20` 会被对话消费流水挤满（实测前 20 条全是 `desktop` 消费），导致看不到当日的 `daily_grant`。
     - `/points/v1/balance` 偶发 403 时回落 `setting_info.available_points`。

### 本插件的两段式实现

- **在账号列表点本行「签到」**：
  1. 宿主预检（`inspectDailyClaim`）：流水或 `daily_point_claim` 已确认今天领过 → 直接回 `already`（**不调 prepare、不发任何领取写请求**）；确认 `claimable` 才调 `prepare` 拿 `claim_token`。
   2. 宿主把 `claim_token` 放进**内存票据表**，只把随机 48 位 hex `ticket` 发给客户端（原始 `claim_token` 不出宿主）；客户端加载官方阿里云 SDK 跑安全验证，无痕直接通过，弹滑块则由人手动验证。
   3. 客户端把 `captcha_param + ticket` 发回宿主 `POST /checkin {action:'claim'}`，宿主再带上账号簿里的 `access_token` 调 `daily-claim`。成功后作废票据、写状态与历史、清总览缓存并刷新余额。
   4. 每轮独立创建验证节点和回调，等待验证和领取期间锁定账号操作。按[阿里云 Web/H5 V3 文档](https://help.aliyun.com/zh/captcha/captcha2-0/user-guide/new-architecture-for-web-and-h5-client-access)处理回调：`fail` 允许在原弹窗重试，`onClose('verifyComplete')` 继续等成功回调，`userDismiss` 或「结束等待」主动取消。不再轮询弹层判断取消。迟到、重复或缺失有效参数的回调不会提交领取。
- **容错细节**：
  - 业务码 `1000204` 在不同社区项目里说法冲突（有说已领、有说要滑块）——本插件不信单一码表，**再读一次 `setting_info` + 收入流水**，以真实上游状态定结论。
  - `claim_token` 过期/失效（`1000203` / `1000207`）时宿主自动重新 `prepare` 换新 token，用同一份 `captcha_param` 重试一次。
  - 票据 5 分钟过期、一次性使用（成功后立即删除）；失败时不谎报成功，状态如实记 `need_captcha` / `not_yet`。
- **自动签到开关（默认关）**：启动 DSH 时后台只做预检与确认（不在后台弹窗）：已领的直接记 `already`（当天重启跳过）；仍 `claimable` 的标成 `need_captcha`（卡片显示「待领取」），可打开本页点账号行的「签到」。后台不产生领取票据。
- **隐私与状态文件**：`%DSH_HOME%\raccoon-status\checkin-state.json`（`DSH_HOME` 未设置时 `~/.dsh/raccoon-status/`）原子落盘，保留最近 20 条历史，**绝不写 `access_token` 或 `claim_token`**；所有 HTTP 响应同样不含这两样。
- **签到操作日志**：在「账号列表」上方展开，签到等待期间也能查看和复制。按时间记录预检、脚本加载与初始化、触发按钮、SDK 回调、弹窗关闭原因、官网打开尝试、领取接口反馈和可用的数字码。日志仅保留在当前窗口的会话存储（最近 100 条，刷新页面仍在），不上传，不含账号信息、凭据、票据、验证参数或请求/响应原文。
- **内嵌验证优先**：`fail` 可能先于滑块出现，表示本次尝试未通过，不代表本轮终止。此时只显示等待提示与可用的数字码，允许继续验证，不打开官网。等待及提交期间隐藏卡片底部的官网入口。主动关窗或点「结束等待」只取消，不自动跳转。
- **官网领取**：仅在本轮已终止且未触发验证（例如脚本加载或初始化失败），或 SDK 已明确自动关窗后发生终止错误时，才尝试自动打开官网。若验证已触发但无法确认浮层关闭，报错或超时后只给手动链接，请先关闭残留滑块。官网不携带账号信息，确认账号一致后在「资源用量 › 积分明细」手动领，再点「刷新全部账号」复核。预检已领、业务接口拒绝不会触发官网弹窗。

## 使用

1. 装好 bundle，进「设置」，左栏出现「小浣熊」。
2. 「账号管理」顶部就是当前启用账号的详情卡；下面的表格列出全部账号，当前那条首列打「使用中」，迁移来的在副行标「迁自全局」，过期的由有效期列显示「已过期」。
3. 每行都有「签到 / 移除」；不是当前账号的行还可以「启用」。移除会二次确认并写明凭据一起删。
4. 要加账号：切到「添加账号」，点「网页登录」，用无痕窗口登录；原来那个号会留在列表里，随时可以切回去。
5. 打开本页会自动刷新当前账号的积分与状态；想全都刷一遍就点「刷新全部账号」。

## 接口

| 路由 | 说明 |
|---|---|
| `GET /overview[?fresh=1&scope=active\|all\|one&id=…]` | 账号表格专用。**永远**返回全部账号的元数据，`scope` 只决定这一轮探上游哪几行：`active` 只探当前启用的（打开设置页时的自动刷新）、`all` 全探（刷新按钮）、`one` 只探 `id` 那一个（单行「读取」，缺 `id` 回 400）。本轮没探到的行回放上次结果，并带 `stale` / `unread` 标记 |
| `GET /status[?fresh=1]` | 账号 + 积分 + 登录态 + 模型目录 + 健康判定 + `desktop` 段 |
| `GET /status?scope=account` | 账号管理专用（不读模型目录） |
| `GET /models` | 只回模型目录 |
| `GET /selection`、`POST /selection` | 读 / 写适配器的 `enabledModels` |
| `GET /write-context` | 已认证 DSH 所有者领取设置页写入校验码，客户端在所有 POST 的 `X-Raccoon-Write-Token` 请求头中提交 |
| `GET /accounts`、`POST /accounts` | 账号簿；`POST` 支持 `activate` / `logout` / `remove` / `rename`（手工粘贴 token 的 `add` 已移除） |
| `GET /sync`、`POST /sync` | 桌面端登录态预览；`{action:'apply'}` 接入，`{action:'auto', autoApply}` 开关自动跟随 |
| `GET /login`、`POST /login` | 网页登录状态；`{action:'start'}` 发起（返回授权地址），`{action:'cancel'}` 取消 |
| `GET /checkin` | 本地签到状态与最近 10 条历史：`{ ok, today, autoCheckin, running, persistError, accounts, history }`；纯读本地文件，不打上游 |
| `POST /checkin` | `{action:'run', scope: active 或 one, id?}` 预检并返回已完成结果与 `captchaJobs`（含 ticket，不含原始 claim_token）；`scope` 只接受 `active` 或 `one`，其余返回 400。`{action:'claim', ticket, captchaParam}` 凭 ticket 调 `daily-claim` 领取；`{action:'auto', autoCheckin}` 开关启动自动检查。仅 owner + 同源 + 写入校验头 |

`/overview` 每行返回的字段：

```js
{
  id, label, name, phone, customLabel, fromLegacy,
  token: { valid, expired, expiresAt, issuedAt, daysLeft, lifetimeDays, issuer, sessionId },
  account, balance, rejected, error,
  daily: { day, status: 'claimed' | 'claimable' | 'unavailable' | 'unknown', points },
  health: { level: 'ok' | 'warn' | 'error', reasons: [] } | null,
  fetchedAt,          // 这一行数据自己的读取时刻
  cached, stale,      // 本轮没探到、回放了缓存；stale 表示缓存已超过 90 秒
  unread,             // 从没读过，需要用户点「读取」
}
```

关掉插件只会移除这一页，不影响 `raccoon-test` 模型渠道（那是另一个包 `@liaoshaohua123/dsh-raccoon-adapter`，两个包共用同一本账号簿）。

## 开发与验证

```powershell
node --test test/*.mjs
```

| 文件 | 覆盖 |
|---|---|
| `test/accounts.mjs` | 账号簿口径（迁移、去重、切换、移除、权限）、`/overview` 的三种 scope、昵称跟随与手工改名、过期账号不发上游 |
| `test/login.mjs` | 回环授权码流程：state 校验、超时、取消、换码失败 |
| `test/endpoints.mjs` | 上游地址默认值、插件配置 / 环境变量覆盖、非法地址拒绝、登录流程使用配置地址 |
| `test/sync.mjs` | 桌面端登录态：同号换 token、另一个账号、更旧的登录态 |
| `test/desktop.mjs` | 桌面端登录文件路径配置（desktopAuthFile / desktopAuthDir / 环境变量）与读取校验 |
| `test/client.mjs` | 设置页的离线渲染与交互：账号管理、登录与模型页、旧宿主降级、指定行签到、回调隔离、失败重试、官网提示、签到日志的阶段区分与脱敏 |
| `test/checkin.mjs` | 北京时间日键、`type=income` 流水与 fallback、`daily_point_claim` 状态、business_date 核对、prepare/claim 协议、`claim_token` 过期重试、1000204 以真实状态复核、票据一次性且不外泄、落盘不含 token、`/checkin` 全链路路由 |

`test/client.mjs` 用一个最小的 hooks 渲染器替身跑 `client.js`（测试环境不需要安装 React）：它按「组件路径」保存 hook 槽位、真的执行 `useState` / `useEffect` / `useRef` / `useCallback`，用 `hidden` 跳过未激活页签，并把按钮的 `onClick`、表单的 `onSubmit`、输入框的 `onChange` 收进一张可调用的表，所以断言写的是「点了这个按钮之后发生什么」而不是「页面上有这行字」。任何 undefined、拼错的字段、写坏的 props、渲染期抛错都会在测试里炸出来。

改宿主代码后要重载才生效：`plugin_manager` 对 `include:raccoon-status` 禁用再启用即可，不用重启整个 DSH。

## 更新记录

### 1.8.3

- 代码与文档整理；行为继承 1.8.2。

### 1.8.2（2026-12-25）

- 恢复每日签到与启动自动签到：还原 `checkin.js`、`/checkin` 路由、后台自动签到任务，以及面板上的签到按钮 / 自动签到开关 / 每日积分卡 / 签到日志与相关测试。
- 保留 1.8.0 的两项配置能力：`endpoints.js` 上游地址配置化、`desktopAuthFile(config)` 桌面端登录目录配置化。
- 保留 1.8.1 的隐藏模型不可勾选。

### 1.8.1（2026-12-24）

- 模型管理页：隐藏模型（目录里 `visible: false`）显示为未勾选且不可勾选（置灰），「全选」与保存只处理可见模型；页内说明同步改写。
- 测试：客户端渲染夹具新增勾选框状态采集，新增隐藏模型不可勾选的用例。

### 1.8.0（2026-12-24）

- 账号/模型/登录接口上游地址统一收敛到 `endpoints.js`：默认源站可被插件配置 (`apiOrigin` 或各接口单独覆盖) 与环境变量 `RACCOON_STATUS_API_ORIGIN` 替换，宿主与网页登录共用；签到链路固定走官网源站。
- 桌面端登录目录不再写死：`desktopAuthFile(config)` 支持插件配置 `desktopAuthFile` / `desktopAuthDir` 及环境变量 `RACCOON_STATUS_DESKTOP_AUTH` / `RACCOON_STATUS_DESKTOP_DIR`，配置优先。
- 新增 `test/endpoints.mjs`、`test/desktop.mjs`。

### 1.7.0 客户端修订（2026-12-23）

- 单号验证区分重试、主动取消和验证自动关闭；修正收到可重试回调就跳转官网的问题，避免官网和滑块同时进行。

### 1.7.0（2026-12-23）

- **新增每日签到（真号实测 +300 到账）**：按官网现行 `daily-claim/prepare` → 阿里云 `initAliyunCaptcha`（正常 success 回调，无痕通常免滑块）→ `daily-claim` 链路实现；避开社区误把桌面端首登奖励 `points/grant` 当签到的坑。
- 「账号管理」新增「每日积分」卡：`立即签到` / `自动签到：开|关`（默认关，开启后启动 DSH 自动确认/标记待领取），显示当前账号今日状态与最近 3 条记录，附官网领取页兜底链接。
- 新增 `GET/POST /checkin`（owner + 写入校验码保护）；`claim_token` 用内存一次性票据隔离、不外发不落盘；签到后自动清缓存并刷新积分余额。
- 测试 56 → 72 项。

### 1.6.1（2026-12-23）

- 和小浣熊聊天适配器 0.3.6 共用模型目录倍率：输入框模型选择器显示原生角标，后台读取不阻塞模型选择；设置页刷新后同步更新角标。

### 1.6.0（2026-12-21）

界面大改，账号页从「列表 + 卡片」变成「当前账号详情 + 表格」，加账号独立成页。

- **新增 `GET /overview`**：一次返回全部账号元数据 + 按 `scope` 探上游（`active` / `all` / `one`）。并发 3、单行缓存 12 秒、每行独立失败、每行带自己的 `fetchedAt`。
- **昵称即默认名**：`rememberProfile()` 在 `meta.customLabel !== true` 时把上游昵称写进 label，撞名自动加 `(2)`；`rename` 写回昵称即恢复跟随。
- **新增 `listAccountTokens()`**：供宿主按账号读上游，token 只在进程内流转，不进任何 HTTP 响应。
- **账号管理页重做**：顶部当前启用卡（四列指标 + 进度条 + 汇总），下面 5 列表格；当前行带左侧色条与行底 tint；「读取」按钮就地放在积分格里；缓存回放显示读取时刻；「已过期」不再四处重复。
- **添加账号页独立**：网页登录、桌面端接入、说明全部搬过去；账号管理页不再出现加账号操作。
- **空态说清后果**：有账号但没启用时写明「小浣熊请求会失败」，主按钮改成「去列表启用」。
- **桌面端卡片不再消失**：读不到同步状态时渲染「不可用」+ 原因。
- **旧宿主降级**：`/overview` 不可用时退回 `/accounts` + `/status` 拼同一张表，页脚说明原因。
- **视觉对齐宿主设置页**：卡片改用 `settings-card-fill` / `settings-card-stroke` + `radius-xl`，强调色换 `state-business-primary`，字重收敛到 500 / 600，字号对齐 11 / 12 / 13 / 14，去掉对中文无效的 `text-transform`。
- **测试**：37 → 55 项。新增 `test/client.mjs`（最小 hooks 渲染器跑整棵组件树，14 项）。

### 1.5.0

- 账号簿从「一份凭据 + 可选覆盖」改成真正的多账号记录（`accounts-v1`），按 JWT `sub` 归组：同账号重登就地换 token，换账号新增一条。
- 删除 = 连凭据一起删；迁自 `RACCOON_TOKEN` 的那条会一并 `unset` 全局引用。
- 旧数据自动收敛：`active: 'legacy'` 哨兵、`legacyHidden` 孤儿、同一账号两行。
- 手工粘贴 token 的入口移除，网页登录与桌面端接入覆盖全部情况。
