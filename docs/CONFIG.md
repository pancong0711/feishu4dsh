# 配置参考

feishu4dsh 的配置由 Cordis profile patch / settings 提供，凭据建议通过环境文件注入。
字段分为平台选择、传输、会话、工作区、输出、审批与文案几类。

## 平台选择与 connector 身份

| 字段 | 默认 | 说明 |
|---|---|---|
| `channel` | `feishu` | 当前活跃平台：`feishu` / `dingtalk`；一个插件进程只运行一个活跃平台 |
| `connectorId` | 空 → 平台默认值 | 稳定 connector 实例 id；多 App / 多机器人部署必须显式配置且全局唯一 |
| `instanceLabel` | 空 | 人类可读实例标签；不得放 secret |

`connectorId` 会进入入站事件、SHE 路由和 connector 状态。多飞书 App 的核心隔离是
`connectorId + channel`；不能假设不同 App 的 `open_id`/chat id 全局唯一。

## 传输与凭据

| 字段 | 默认 | 说明 |
|---|---|---|
| `appId` | — | 飞书/Lark 自建应用 App ID（`channel: feishu`） |
| `appSecret` | — | 飞书/Lark App Secret；建议放 systemd EnvironmentFile |
| `domain` | `feishu` | `feishu` 或 `lark` |
| `connectionMode` | `websocket` | `websocket` 长连接或 `webhook` |
| `verificationToken` | — | webhook 模式校验 token |
| `encryptKey` | — | webhook 模式加密 key |
| `webhookPort` | `3081` | webhook 监听端口 |
| `requireMention` | `true` | 群聊是否必须 @ 机器人 |
| `dingtalkClientId` | — | 钉钉机器人 Client ID / AppKey（`channel: dingtalk`） |
| `dingtalkClientSecret` | — | 钉钉机器人 Client Secret / AppSecret；建议放 0600 env 文件 |
| `dingtalkRobotCode` | — | 钉钉机器人 code；出站文件、入站媒体下载与 AI 卡片投放使用；缺省时卡片投放回退 AppKey |
| `dingtalkCardMode` | `auto` | `auto` 尝试原生 AI 卡片并失败回退文本；`off` 强制文本 |
| `dingtalkCardTemplateId` | 空 → 公开模板 | 可选自定义 AI 卡片模板 ID（须支持 `msgContent`/`flowStatus`） |
| `dingtalkCardMaxContentChars` | `8000` | 单张卡片正文上限（最小 200，低于平台约 10K 上限） |
| `dingtalkCardStreamIntervalMs` | `1000` | DSH 流式卡片刷新间隔（最小 200，平台建议 ≥800） |

## 会话与工作区

| 字段 | 默认 | 说明 |
|---|---|---|
| `workspace` | 进程 cwd | 默认工作区 |
| `workspaceRoots` | `[]` | `/cd` 可进入的目录前缀 |
| `sessionScope` | `chat` | `chat` / `chat-thread` / `chat-sender` |
| `agentPreset` | `standard` | 新会话默认 preset |
| `chatPresets` | `{}` | `/mode` 持久化 map（运行时字段） |
| `chatWorkspaces` | `{}` | `/cd` 持久化 map（运行时字段） |
| `userWorkspaces` | `[]` | `/ws add` 持久化列表（运行时字段） |
| `chatSessions` | `{}` | 会话注册表（运行时字段） |
| `chatActiveGen` | `{}` | 活动代次指针（运行时字段） |

## 输出与推理

| 字段 | 默认 | 说明 |
|---|---|---|
| `output` | `stream` | `stream` 或 `card` |
| `showProcess` | `true` | 显示工具/耗时/Token 过程行 |
| `showReasoning` | `true` | 显示 reasoning 折叠面板 |
| `chatReasoning` | `{}` | `/reasoning` 持久化 map |
| `modelCatalog` | `[]` | `/model` 点选清单 |
| `modelEfforts` | `{}` | `provider/model` 推理强度偏好 |

## 文件与审批

| 字段 | 默认 | 说明 |
|---|---|---|
| `receiveFiles` | `true` | 接收入站文件 |
| `maxReceiveFileBytes` | 20 MiB | 单文件上限 |
| `maxMessageReceiveBytes` | 1 GiB | 单消息媒体总量上限 |
| `saveImagesToInbox` | `true` | 图片落工作区 inbox |
| `attachImages` | `false` | 图片送入视觉模型 |
| `sendFiles` | `true` | 允许出站文件 |
| `maxSendFileBytes` | 20 MiB | 出站文件上限 |
| `approvalTimeoutMs` | 300000 | 审批超时，下限 10 秒 |
| `senderAllowlist` | `[]` | 私聊 open_id 白名单 |
| `groupAllowlist` | `[]` | 群 chat_id 白名单 |
| `approvers` | `[]` | 审批/管理操作 open_id 白名单 |

白名单只收窄；应用可见范围仍由飞书侧控制。

## 文案

| 字段 | 默认 | 说明 |
|---|---|---|
| `locale` | `auto` | `auto` / `zh-CN` / `en-US` |

## cordis.patch.yml 示例

```yaml
- insert:
    - id: feishu4dsh
      name: 'feishu4dsh'
      config:
        appId: !!js process.env.FEISHU_APP_ID
        appSecret: !!js process.env.FEISHU_APP_SECRET
        sessionScope: chat-thread
        requireMention: true
        output: stream
        showProcess: true
        # workspace: /path/to/default-workspace
        # workspaceRoots: ['/path/to/projects']
        # senderAllowlist: ['ou_xxx']
        # groupAllowlist: ['oc_xxx']
        # approvers: ['ou_admin']
```

钉钉 DSH 模式示例：

```yaml
- insert:
    - id: feishu4dsh
      name: 'feishu4dsh'
      config:
        channel: dingtalk
        connectorId: dingtalk-support
        instanceLabel: Support bot
        dingtalkClientId: !!js process.env.DINGTALK_CLIENT_ID
        dingtalkClientSecret: !!js process.env.DINGTALK_CLIENT_SECRET
        dingtalkRobotCode: !!js process.env.DINGTALK_ROBOT_CODE
        sessionScope: chat-thread
        requireMention: true
```

> `!!js` 表示配置解析期求值；单感叹号 `!js` 语义不同，勿混用。

## preset 出厂覆盖：minimal 挂压缩栈（opt-in，默认关闭）

出厂 `minimal` 预设刻意**不含**压缩栈（保 token 最省、零常驻成本），长会话超限由通道
`/compact [N] [问题]` 兜底（摘要落盘→开新会话注入）。这与 dsh-web 出厂 minimal（自带
自动压缩）是有意差异。

仅当某部署确实需要 minimal 跑超长自动收敛会话时，才在**部署 profile patch**
（`~/.dsh/profiles/<profile>/cordis.patch.yml`）里按同 id **整行替换**覆盖
`preset-minimal`：复制本包 bundle 声明（`cordis.patch.yml`）的完整块，并在
`config.plugins` 末尾追加压缩三行——

```yaml
# profile patch：preset-minimal + 宿主压缩栈（示例省略 Windows pwsh 变体行，实际照抄须含 bundle 原块全部条目）
- insert:
    - id: preset-minimal
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        id: minimal
        order: 3
        plugins:
          # …以下 persona / persistent-shell 各段照抄 cordis.patch.yml 出厂声明…
          - id: compaction
            name: cordis:group
            group: true
            isolate:
              compaction: true
              toolResultPruner: true
            config:
              - id: compaction-basic
                name: '@deepseek-ai/dsh-compaction-basic'
              - id: command-compact
                name: '@deepseek-ai/dsh-command-compact'
              - id: tool-result-pruner
                name: '@deepseek-ai/dsh-compaction-tool-result-pruner'
```

注意事项：

- profile 层同 id 整行替换 bundle 声明：**写了就必须写全**，漏抄任何一段等于删掉该段；
  改后用 `dsh --profile <p> --dump-config` 确认 `id: preset-minimal` 只有一份且来自 profile 层。
- 挂上 `command-compact` 后，宿主同名命令在位时 `/compact` 走宿主、通道接管自动退位；
  该分流在 minimal 上建议真机确认一次（无 `.feishu4dsh/compact/` 摘要文件生成即为走了宿主）。
- 自动压缩本身是额外的 summarize 模型调用；较新 dsh 上 minimal 系压缩失败会停发
  （上游 checkpoint 耐久性语义），opt-in 前请评估。

## SHE standalone gateway（独立进程）

SHE 模式不挂载 dsh bridge，也不需要 `/she` 前缀。普通文本直接作为
`GatewayMessageEvent` 进入 SHE；以 `/` 开头的输入作为 `GatewayCommandInvocation`
原文透传，具体命令与会话→agent 路由由 SHE 负责。

```sh
FEISHU4DSH_BACKEND=she \
FEISHU_APP_ID=cli_xxx FEISHU_APP_SECRET=xxx \
SHE_CONTROL_SOCKET=/run/user/1000/she/control.sock \
feishu4dsh-gateway
```

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `FEISHU4DSH_BACKEND` | `she` | 独立入口只接受 `she`；dsh 模式继续使用 dsh 插件 |
| `FEISHU4DSH_CONNECTOR_ID` | `feishu4dsh` | 稳定 connector 实例 id；多 App 必须唯一 |
| `FEISHU4DSH_INSTANCE_LABEL` | — | 状态中展示的实例标签 |
| `FEISHU_APP_ID` / `FEISHU_APP_SECRET` | — | 必填；只保存在 gateway 进程 |
| `FEISHU_DOMAIN` | `feishu` | `feishu` / `lark` |
| `FEISHU_CONNECTION_MODE` | `websocket` | `websocket` / `webhook` |
| `FEISHU_VERIFICATION_TOKEN` / `FEISHU_ENCRYPT_KEY` | — | webhook 模式 |
| `FEISHU_WEBHOOK_PORT` | `3081` | webhook 端口 |
| `FEISHU_REQUIRE_MENTION` | `true` | 群聊是否必须 @ 机器人 |
| `FEISHU_ALLOWED_OPEN_IDS` | 空 | 私聊 open_id 白名单，逗号分隔 |
| `FEISHU_ALLOWED_CHAT_IDS` | 空 | 群 chat_id 白名单，逗号分隔 |
| `FEISHU_APPROVERS` | 空 | 审批/管理操作 open_id 白名单，逗号分隔 |
| `SHE_CONTROL_SOCKET` | `$XDG_RUNTIME_DIR/she/control.sock` | control-plane Unix socket |
| `SHE_TOKEN_FILE` | `~/.config/she/token` | 可选 bearer token；存在时须 0600/0400 |
| `SHE_TIMEOUT_MS` | `30000` | gateway.v1 单次请求超时 |
| `SHE_APPROVAL_ACTOR_SECRET_FILE` | 未设置 | 可选审批 actor HMAC 共享密钥文件；设置后按 SHE 规则签名 resolve/cancel，文件须 0600/0400，异常时 fail closed |
| `SHE_CURSOR_FILE` | `$XDG_STATE_HOME/feishu4dsh/she-events.cursor` | 事件游标，0600 原子写 |
| `FEISHU4DSH_MAX_SEND_FILE_BYTES` | 20 MiB | SHE artifact 发送上限 |
| `FEISHU4DSH_MAX_INBOUND_ATTACHMENT_BYTES` | `10485760`（10 MiB） | 单个入站资源下载上限；默认与 SHE `SHE_ATTACHMENT_MAX_BYTES` 对齐 |
| `FEISHU4DSH_MAX_INBOUND_ATTACHMENT_TOTAL_BYTES` | `20971520`（20 MiB） | 单条消息所有入站附件总字节上限 |
| `FEISHU4DSH_MAX_INBOUND_ATTACHMENTS` | `10` | 单条消息最多处理的资源数 |
| `FEISHU4DSH_APPROVAL_TIMEOUT_MS` | 300000 | 群聊文件审批超时（fail-closed） |
| `FEISHU4DSH_HEALTH_PORT` | 未启用 | 可选 `127.0.0.1` 状态端口：`/health`（liveness）、`/status`（完整状态）、`/ready`（readiness） |
| `FEISHU4DSH_ENV_FILE` | 未设置 | 可选 0600 env 文件绝对路径；也可用 `--env-file <path>`。connector 自己读取，companion 只传路径 |
| `FEISHU4DSH_LOCALE` | `auto` | `auto` / `zh-CN` / `en-US` |
| `FEISHU4DSH_PROGRESS_MODE` | `collapse` | `collapse` / `compact` / `verbose`；SHE 任务进度呈现模式 |
| `FEISHU4DSH_PROGRESS_HISTORY_LIMIT` | `50` | 状态卡折叠区最多保留历史条数（>=1） |
| `FEISHU4DSH_PROGRESS_THROTTLE_MS` | `500` | 卡片更新最小间隔（>=0，建议 300–1000）；文本通道用于过程摘要节流 |
| `FEISHU4DSH_WORKER_TASK_DISPLAY` | `summary-only` | `summary-only` / `visible`；Worker 子任务最终正文/文件是否独立发送（visible 时带 `Worker:` 归属） |
| `FEISHU4DSH_TASK_STATE_DIR` | `$XDG_STATE_HOME/feishu4dsh/tasks` | TaskFoldState、审批卡片与普通卡片目标映射持久化目录，0600 JSON 原子写；审批映射位于 `approvals/`、普通卡片目标位于 `card-targets/` |

部署约束：

- 一个飞书 App / 机器人只能绑定一个后端：dsh 或 SHE；
- 不能同时运行 SHE 内置 Feishu gateway 与 feishu4dsh standalone gateway；
- 群聊 artifact 必须经 feishu4dsh 审批卡，超时按拒绝；
- SHE token、socket 和宿主绝对路径不会发送到飞书；
- 独立 gateway 调用 SHE `POST /v1/messages`；SHE 已实现 endpoint，并按
  conversation 建立独立 topic/task，返回 `taskId/topicId` 供 transport correlation；
- feishu4dsh 把 `taskId/topicId` 映射回原 RenderTarget，普通消息后续 task/artifact
  可回到原飞书会话；
- 多 agent/`/agent`/`/new` 与真机验收仍待后续；飞书与钉钉入站附件上传已实现（分别见下节与钉钉章节）。

### 飞书入站附件（SHE 直连）

收到图片/文件/音频/视频等资源消息时，connector 用 `messageId + fileKey` 调用飞书消息域资源接口
（`resource.type === 'image'` 用 `image`，其余用 `file`），按上限校验后上传到 SHE
`POST /v1/attachments`，再把返回的 `AttachmentRef[]` 放入 `GatewayMessageEvent.attachments` /
`GatewayCommandInvocation.attachments`。文本（含 `<file .../>`、`![image](...)` 占位符）保持原样；
带 `attachments` 时 SHE 不再按旧占位符规则拒绝。

- 单条消息先下载全部资源并校验数量/单文件/总量，再按原顺序上传；任一环节失败都不提交消息，
  而是向原会话发送包含阶段、文件名与原因的明确错误；
- 文件名只保留 basename，去 NUL/控制字符，最长截断到 120 字符并尽量保留扩展名；
  `mediaType` 按扩展名或文件头推断，无法判断时省略；
- 默认单文件 10 MiB 与 SHE `SHE_ATTACHMENT_MAX_BYTES` 对齐；需要更大文件时两侧同步调整。
  出站 `FEISHU4DSH_MAX_SEND_FILE_BYTES` 与入站限制相互独立；
- 旧 `@she/client` 不支持 `uploadAttachment` 时返回“当前 @she/client 不支持入站附件上传”，
  不会发送只有占位符的消息；文件字节不落 connector 磁盘、不写日志；
- SHE 侧把附件物化到沙箱只读 `/inbox/attachments/<taskId>/`（host workspace 为
  `.she/attachments/<taskId>/`），`/mailbox show <message-id>` 可查看附件引用；
- `file.inbound` capability 自此真实代表飞书 SHE backend 的入站文件上传；
- 钉钉方向：已通过同一共享管线接入入站 file/picture/audio/video/richText 回调，下载走
  机器人 `messageFiles/download`，上传仍走 `SheIntegrationRuntime.uploadAttachment()`；详见
  下方「钉钉 standalone gateway」章节。`file.inbound` / `image.inbound` 仅在 transport
  支持下载时声明。

兼容矩阵（当前联调基线）：

| feishu4dsh | @she/protocol | @she/client | gateway protocol | 备注 |
|---|---|---|---|---|
| 0.31.2 | 0.1.4 | 0.1.6 | `gateway.v1` | 当前；SHE `v0.1.6-packages.1`；钉钉入站 HTTP(S) 签名下载（HTTPS 优先/失败回退）与 `robotCode` AppKey 回退；不声明 `card.outbound`，任务过程 AI Card 保留 |
| 0.31.1 | 0.1.4 | 0.1.6 | `gateway.v1` | 已取代；不声明 `card.outbound`（通用卡片/回调未实现），任务过程 AI Card 保留 |
| 0.31.0 | 0.1.4 | 0.1.6 | `gateway.v1` | 已取代；钉钉 AI Card 受理回执/状态卡/DSH 流式刷新与文本自动降级（含 `card.outbound` 误报） |
| 0.30.2 | 0.1.4 | 0.1.6 | `gateway.v1` | 已取代；SHE `v0.1.6-packages.1`；飞书话题回复锚点 fail-closed、普通卡片目标持久化、钉钉 throttle 过程摘要、Worker 展示配置 |
| 0.30.1 | 0.1.4 | 0.1.6 | `gateway.v1` | 已取代；A2 目标路由/任务树、canonical `TaskTerminalEnvelope` helper、状态卡身份与 Worker 默认只更新状态卡；artifact 身份/Origin fail-closed |
| 0.30.0 | 0.1.3 | 0.1.5 | `gateway.v1` | 已取代；SHE `v0.1.5-packages.1`；任务目标路由/终态信封结构兼容层（新 packages 前） |
| 0.29.0 | 0.1.3 | 0.1.5 | `gateway.v1` | 已取代；SHE `v0.1.5-packages.1`；飞书 + 钉钉入站附件上传（`/v1/attachments`）；真实 `@she/client.uploadAttachment` 门禁 |
| 0.26.x | 0.1.2 | 0.1.3 | `gateway.v1` | SHE `v0.1.3-packages.1` 正式 tarball；事件流不再继承 30s HTTP timeout；task event fixtures、artifact kind/final、task.failed outcome |
| 0.25.x | 0.1.2 | 0.1.2 | `gateway.v1` | task event fixtures、artifact kind/final、task.failed outcome |
| 0.23.x–0.24.x | 0.1.1 | 0.1.2 | `gateway.v1` | SHE `v0.1.1-packages.1` tarball；原生 `client.message()` 与 `GatewayMessageResult` |

`@she/gateway-sdk` 不是本插件的运行时必需依赖；飞书平台原语通过稳定导出
`feishu4dsh/channel` 提供，standalone gateway 与 dsh 插件共用同一套
transport/cards/files/ACL 实现。

### connector 状态与 headless 运维（companion 托管）

`feishu4dsh-gateway` 设计为前台 headless 进程，不自行 daemonize、不打开浏览器、
不安装 systemd 服务。SHE companion、systemd user service 或 SSH 终端均可托管；
关闭 PWA 不会停止 connector。

状态端点（仅 `FEISHU4DSH_HEALTH_PORT` 配置后启用，且只绑定 `127.0.0.1`）：

| 端点 | 语义 | HTTP |
|---|---|---|
| `GET /health` | liveness：HTTP 服务本身存活 | 始终 200 |
| `GET /status` | 完整结构化状态；业务是否就绪看 body 的 `ok` | 始终 200 |
| `GET /ready` | readiness：`ok === true` 才就绪 | ready 200；否则 503 |

`/status` 的关键字段：`schema`、`ok`、`checkedAt`、`connector`、`channel`、
`version`、`connectorId`（可选）、`connectorInfo`（可选）、`process`、`transport`、
`platform`（通用别名）、`reconnecting`、`she`、`startupFailure`、`capabilities`。`ok` 只有在
进程已启动、飞书 transport 已连接且未处于 reconnecting、SHE runtime ready、
协议和必需能力均兼容时才为 true；不能把 `/health` 的 HTTP 200 当作飞书已连接。

boot 顺序为 status server 先启动、connector 后启动。配置了状态端口时，即使
SHE unavailable、协议不兼容或飞书连接失败，进程也会保持 status server 存活，
`/status` 返回 `ok:false`、`process.state=failed` 和结构化错误，companion 可读取后
决定 stop/restart；未配置状态端口时启动失败会以非 0 退出。

Headless CLI：

```sh
feishu4dsh-gateway --version
feishu4dsh-gateway --check-config
feishu4dsh-gateway --doctor-json
feishu4dsh-gateway --status-json
feishu4dsh-gateway --env-file ~/.config/feishu4dsh/feishu4dsh.env
```

`--check-config` 只解析校验配置并输出脱敏摘要，不连接飞书或 SHE；配置无效或
env 文件权限不安全时以非 0 退出。`--status-json` 优先查 loopback `/status`；
`--doctor-json` 只做只读检查，不返回任何 secret 值。

env 文件要求：

```sh
chmod 600 ~/.config/feishu4dsh/feishu4dsh.env
feishu4dsh-gateway --env-file ~/.config/feishu4dsh/feishu4dsh.env
```

显式 env 文件必须是绝对路径、普通文件，且不能被 group/world 读取；文件值优先于
继承的进程环境。缺少 `FEISHU4DSH_ENV_FILE` / `--env-file` 时保持原有 `process.env`
行为。状态、fatal 日志和 CLI 输出统一做 secret 脱敏。


## 钉钉 standalone gateway（SHE 模式）

钉钉 connector 与飞书 connector 共用 SHE client、事件流、cursor/snapshot、task/topic
关联、状态 server、脱敏和 env 文件规则。平台层负责 DingTalk Stream SDK、消息归一化、
`sessionWebhook` 回复、ACL 和平台能力；SHE 只接收结构化事件并返回 RenderIntent。

```sh
DINGTALK_CLIENT_ID=xxx \
DINGTALK_CLIENT_SECRET=xxx \
DINGTALK_CONNECTOR_ID=dingtalk-support \
SHE_CONTROL_SOCKET=/run/user/1000/she/control.sock \
dingtalk4dsh-gateway --env-file ~/.config/dingtalk4dsh/dingtalk4dsh.env
```

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `DINGTALK_CLIENT_ID` / `DINGTALK_CLIENT_SECRET` | — | 必填；只保存在 connector 进程 |
| `DINGTALK_ROBOT_CODE` | — | 机器人 code；出站文件、入站媒体下载与 AI 卡片投放使用，或使用 Stream 入站 payload 自带 robotCode；缺省回退 AppKey（`DINGTALK_CLIENT_ID`） |
| `DINGTALK_CONNECTOR_ID` | `dingtalk4dsh` | 稳定 connector 实例 id |
| `DINGTALK_INSTANCE_LABEL` | — | 状态展示标签 |
| `DINGTALK_REQUIRE_MENTION` | `true` | 群聊是否必须 @ 机器人 |
| `DINGTALK_ALLOWED_SENDER_IDS` | 空 | sender staff id 白名单，逗号分隔 |
| `DINGTALK_ALLOWED_CONVERSATION_IDS` | 空 | conversation id 白名单，逗号分隔 |
| `DINGTALK_HEALTH_PORT` | 未启用 | 可选 `127.0.0.1` 状态端口 |
| `DINGTALK4DSH_ENV_FILE` | 未设置 | 可选 0600 env 文件绝对路径；也可用 `--env-file` |
| `DINGTALK4DSH_PROGRESS_MODE` | `collapse` | `collapse` / `compact` / `verbose`；卡片为主，文本降级时按 throttle 发送过程摘要，终态发送紧凑状态摘要 |
| `DINGTALK4DSH_PROGRESS_HISTORY_LIMIT` | `50` | 折叠历史上限（>=1） |
| `DINGTALK4DSH_PROGRESS_THROTTLE_MS` | `2000` | 过程卡片/文本摘要节流（>=0）；同一任务按进度签名去重 |
| `DINGTALK4DSH_PROGRESS_MAX_SUMMARIES` | `6` | 每任务非终态文本摘要上限（>=1）；终态/needs_attention 不受限 |
| `DINGTALK4DSH_CARD_MODE` | `auto` | `auto` / `off`；auto 尝试原生 AI 卡片，失败自动降级文本 |
| `DINGTALK4DSH_CARD_TEMPLATE_ID` | 公开模板 `02fcf2f4-5e02-4a85-b672-46d1f715543e.schema` | 自定义 AI 卡片模板 ID（须支持 `msgContent`/`flowStatus`） |
| `DINGTALK4DSH_CARD_MAX_CONTENT_CHARS` | `8000` | 卡片正文长度上限（>=200） |
| `DINGTALK4DSH_CARD_STREAM_INTERVAL_MS` | `1000` | DSH 流式卡片刷新间隔（>=200，平台建议 >=800） |
| `DINGTALK4DSH_WORKER_TASK_DISPLAY` | `summary-only` | `summary-only` / `visible`；Worker 最终正文/文件是否独立发送；过程摘要始终带 Worker 归属 |
| `DINGTALK4DSH_TASK_STATE_DIR` | cursor 同目录 `tasks/` | TaskFoldState 持久化目录 |
| `DINGTALK_ALLOWED_DOWNLOAD_HOSTS` | `dingtalk.com,aliyuncs.com,alicdn.com` | 机器人签名下载 URL 的 host 白名单，逗号分隔；仅允许 HTTP(S) 且拒绝内嵌凭据，`http://` 优先升级 HTTPS |
| `DINGTALK4DSH_MAX_INBOUND_ATTACHMENT_BYTES` | `10485760`（10 MiB） | 单个入站媒体下载上限；与 SHE `SHE_ATTACHMENT_MAX_BYTES` 对齐 |
| `DINGTALK4DSH_MAX_INBOUND_ATTACHMENT_TOTAL_BYTES` | `20971520`（20 MiB） | 单条消息所有入站附件总字节上限 |
| `DINGTALK4DSH_MAX_INBOUND_ATTACHMENTS` | `10` | 单条消息最多处理的资源数 |
| `SHE_CONTROL_SOCKET` / `SHE_TOKEN_FILE` / `SHE_TIMEOUT_MS` | 同飞书 | SHE gateway.v1 连接 |
| `DINGTALK_SHE_CURSOR_FILE` | `$XDG_STATE_HOME/dingtalk4dsh/she-events.cursor` | 事件游标，0600 原子写 |

Headless CLI：

```sh
dingtalk4dsh-gateway --version
dingtalk4dsh-gateway --check-config --env-file ~/.config/dingtalk4dsh/dingtalk4dsh.env
dingtalk4dsh-gateway --doctor-json --env-file ~/.config/dingtalk4dsh/dingtalk4dsh.env
dingtalk4dsh-gateway --status-json --env-file ~/.config/dingtalk4dsh/dingtalk4dsh.env
```

能力：`text.inbound`、`text.outbound`、`markdown.outbound`；transport 支持入站媒体下载时
声明 `file.inbound`、`image.inbound`；artifactReader 与 `sendFile` 同时可用时声明
`file.outbound`。**不声明 `card.outbound`**：钉钉 AI Card 目前只用于内部任务进度状态卡
（`canUpdateTaskProgress` + `extensions.dingtalk.card='ai-card'`）；通用 `CardRenderIntent`
仍降级为文本，`TOPIC_CARD` 交互回调未实现。审批、图片出站、reaction 和主动推送仍不声明支持；收到不支持的
RenderIntent 时返回可读文本或明确错误，不静默丢弃。`sessionWebhook` 只在 connector 内存中
用于回复，不写入状态、日志、SHE 数据库或 agent prompt。

### 钉钉入站附件（SHE / DSH）

- `normalizeDingTalkRobotMessage()` 支持 `file`、`picture`/`image`、`audio`、`video` 和
  `richText` 回调，生成可读占位文本与有序 `resources`；`downloadCode` 作为不透明 `fileKey`；
- 下载通过企业机器人 `POST /v1.0/robot/messageFiles/download`（`robotCode` + access token）
  获取签名 URL 并流式读取；钉钉真实返回的 `downloadUrl` 可能是
  `http://*.oss-*.aliyuncs.com/...` 签名链接，因此优先升级为 HTTPS 下载、失败时回退原
  `http://` 链接；每一步（含重定向）都校验 host 白名单、拒绝内嵌凭据，执行 `maxBytes`
  上限，签名 URL 不写日志/状态；
- `robotCode` 解析顺序：入站 payload `robotCode` → `DINGTALK_ROBOT_CODE` → `DINGTALK_CLIENT_ID`
  （企业内部应用机器人 AppKey，与官方 SDK 一致）；
- 钉钉官方限制：群聊 @ 机器人不支持接收文件/语音/视频，仅人与机器人单聊支持文件；
- `resources` 随入站消息写入 0600 spool；SHE gateway 复用共享附件管线上传 SHE
  `/v1/attachments` 并把 `AttachmentRef[]` 放入 message/command 事件；DSH 通过
  `DingTalkDshPort` 映射 `resources` 并实现 `downloadResource()`；
- 失败（下载/限额/上传/旧 client 不支持）向原会话发明确错误，不提交只有占位符的消息；
- 真机前提：企业内部应用/机器人需具备机器人消息文件下载权限，实际租户回调字段需联调确认。

DingTalk 复用 SHE 任务折叠核心，并优先使用原生 AI 卡片（失败自动降级文本）：

- 普通消息被 SHE 受理后立即回执：卡片可用时创建初态任务卡（`✅ 消息已抵达…`），后续
  `task.accepted` 直接更新同一张卡；卡片不可用时发送一条短文本回执，并跳过随后重复的
  `task.accepted` 摘要；
- `task.accepted` / `task.progress` / `tool.call` / `artifact.created` 等状态更新：
  卡片模式下创建一张状态卡并按 `DINGTALK4DSH_PROGRESS_THROTTLE_MS` 更新，展示任务身份、
  状态/阶段、耗时、最近步骤与折叠历史；`flowStatus` 运行中为 `2`、完成 `3`、失败/取消/中断 `5`；
- 卡片 API 不可用或运行中失败（权限/模板/QPS）：当前事件立即回退为文本摘要，本进程后续
  保持文本模式；文本通道使用 `progressSignature` 去重 + throttle，且每个任务非终态摘要最多
  `DINGTALK4DSH_PROGRESS_MAX_SUMMARIES` 条；
- `agent.delta(channel=text)` 继续累积为最终正文，不逐 token 发送；DSH 模式在卡片可用时把
  流式正文每隔 `DINGTALK4DSH_CARD_STREAM_INTERVAL_MS` 刷新到同一张卡，卡片容量不足时保留
  头尾摘要并补发完整文本；
- 终态/needs_attention 立即更新卡片/发送紧凑状态摘要，最终正文只发送一次；
- Worker 任务过程摘要带 `Worker: <sourceAgentId> · ` 归属；最终正文/文件仍由
  `workerTaskDisplay` 控制（默认 `summary-only` 抑制）；
- final artifact 无文件能力时发送一次明确降级提示；
- 关闭时只 flush 待发送计时器，不重复发送已交付的终态文本；
- `DINGTALK4DSH_PROGRESS_MODE=verbose` 保留逐事件调试行为（仍受 Worker 可见性口径约束）；
- **能力边界**：AI Card 仅用于任务进度状态卡，不广告 `card.outbound`；通用 `CardRenderIntent` 仍转文本，
  SHE 在钉钉侧的交互式 `/model` 等卡片选择器保持禁用（连接器不会发出不可点击的按钮）。


### SHE 事件目标路由与终态展示（0.30.0 起，0.30.2 更新话题/卡片可靠性）

- 目标解析顺序：`taskTargets[taskId]` → `conversationTargets[connectorId, conversationKey]`
  → `parentTaskId/rootTaskId` 任务树继承 → 同 connector 唯一无冲突的 `topicId` 兼容回退；
- 同一 topic 对应多个窗口时 fail-closed，不猜测、不静默发到最后写入的窗口；
  无法路由的缓冲事件在 TTL/满时输出含事件身份的诊断；
- 无 `connectorId` 的 PWA/后台任务事件不回退到平台窗口；`accepted=false` 回执不写映射；
- 终态正文使用 SHE 任务身份与 terminal envelope（0.30.1 起委托 pinned `@she/protocol 0.1.4` canonical helper；缺失时同格式降级）：
  `任务已完成 · 任务编号 #<seq> · task <taskId> · <title>`，失败/取消/中断/等待补充信息替换状态词；
- 状态卡标题/正文含序号或回退引用、标题与完整 taskId；Worker 子任务默认只更新状态卡，
  不发送 standalone 最终正文/artifact；显式开启可见时才发送并带 `Worker: <id>` 归属。
- 飞书话题目标（`kind=thread` 或带 `threadId`）必须带 `replyTo.messageId`；缺失时抛
  `feishu_reply_anchor_missing` 并输出目标诊断，绝不静默退回群聊根区（文本/卡片/状态卡/文件/审批统一）；
- 普通卡片 `messageId → RenderTarget` 经 `card-target-store` 持久化，重启或 512 条缓存淘汰后仍可恢复；
  未知卡片或 chat 不匹配时拒绝向 SHE 提交群聊级 interaction，仅在点击卡片锚点做安全提示；

### 任务进度折叠（Feishu SHE 模式）

SHE 任务事件按 `taskId` 聚合；同一任务只创建一张状态卡。

- `task.accepted` / `task.progress` / `tool.call` / `agent.delta(reasoning)` /
  非 final artifact 进入同一张状态卡；
- 可见区显示当前状态、阶段、耗时、最近错误；
- 历史过程放入 `collapsible_panel`，默认折叠，最多保留
  `FEISHU4DSH_PROGRESS_HISTORY_LIMIT` 条；
- `agent.delta(channel=text)` 聚合为最终正文，不在运行中逐 delta 发消息；
- 终态正文首行使用统一任务身份 header，状态卡显示完整 taskId 与标题；
- `task.completed` 收口同一张卡；`task.failed.outcome` 映射
  failed/cancelled/interrupted/needs_attention；
- `needs_attention` 不是终态，后续 clarification progress 会继续更新同一张卡；
- 仅 `artifact.final=true`（或 `kind=report`、旧版无 kind/final 的 artifact）
  自动发送文件；`output/diff` 且非 final 只进入状态卡详情；
- final 正文和 final artifact 均做持久化幂等，重放/重连/重启不重复发送。

`compact` 模式不显示折叠历史，只显示简化状态和最终结果；`verbose` 保留旧版
逐事件调试行为，仅供排障。

## 入站事件 envelope（多 Connector）

每个平台适配器输出统一元数据；SHE backend 将其放入 gateway.v1 事件的顶层字段，
并同步一份到 `extensions.connector` 以兼容尚未升级的 SHE：

```json
{
  "schema": 1,
  "connectorId": "feishu-owner",
  "channel": "feishu",
  "eventId": "om_xxx",
  "eventType": "message",
  "occurredAt": 1790000000000,
  "capabilities": ["text.inbound", "text.outbound"],
  "replyTarget": { "platform": "feishu", "chatId": "oc_xxx", "messageId": "om_xxx" },
  "extensions": {
    "connector": {
      "connectorId": "feishu-owner",
      "channel": "feishu",
      "eventId": "om_xxx",
      "eventType": "message",
      "occurredAt": 1790000000000,
      "replyTarget": { "platform": "feishu", "chatId": "oc_xxx", "messageId": "om_xxx" }
    }
  }
}
```

`eventId` 在同一 connector 内唯一；`connectorId + channel` 是 SHE 身份/路由隔离键。
平台原始字段只进入 `extensions.<platform>`，不进入通用字段。

## 边界

SHE agent control plane（任务、agent/sandbox/broker、会话→agent 路由）在独立项目 `2611she`。本插件提供两种互斥部署模式：dsh 插件模式与 SHE standalone gateway 模式；不包含 `secretary*` 字段，不恢复 SHE 业务实现。
