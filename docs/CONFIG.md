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
| `dingtalkRobotCode` | — | 钉钉机器人 code；原生卡片/主动推送后续使用 |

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
| `FEISHU4DSH_APPROVAL_TIMEOUT_MS` | 300000 | 群聊文件审批超时（fail-closed） |
| `FEISHU4DSH_HEALTH_PORT` | 未启用 | 可选 `127.0.0.1` 状态端口：`/health`（liveness）、`/status`（完整状态）、`/ready`（readiness） |
| `FEISHU4DSH_ENV_FILE` | 未设置 | 可选 0600 env 文件绝对路径；也可用 `--env-file <path>`。connector 自己读取，companion 只传路径 |
| `FEISHU4DSH_LOCALE` | `auto` | `auto` / `zh-CN` / `en-US` |
| `FEISHU4DSH_PROGRESS_MODE` | `collapse` | `collapse` / `compact` / `verbose`；SHE 任务进度呈现模式 |
| `FEISHU4DSH_PROGRESS_HISTORY_LIMIT` | `50` | 状态卡折叠区最多保留历史条数（>=1） |
| `FEISHU4DSH_PROGRESS_THROTTLE_MS` | `500` | 卡片更新最小间隔（>=0，建议 300–1000） |
| `FEISHU4DSH_TASK_STATE_DIR` | `$XDG_STATE_HOME/feishu4dsh/tasks` | TaskFoldState 与审批卡片映射持久化目录，0600 JSON 原子写；审批映射位于其 `approvals/` 子目录 |

部署约束：

- 一个飞书 App / 机器人只能绑定一个后端：dsh 或 SHE；
- 不能同时运行 SHE 内置 Feishu gateway 与 feishu4dsh standalone gateway；
- 群聊 artifact 必须经 feishu4dsh 审批卡，超时按拒绝；
- SHE token、socket 和宿主绝对路径不会发送到飞书；
- 独立 gateway 调用 SHE `POST /v1/messages`；SHE 已实现 endpoint，并按
  conversation 建立独立 topic/task，返回 `taskId/topicId` 供 transport correlation；
- feishu4dsh 把 `taskId/topicId` 映射回原 RenderTarget，普通消息后续 task/artifact
  可回到原飞书会话；
- 多 agent/`/agent`/`/new`、入站媒体 attachment upload 与真机验收仍待后续。

兼容矩阵（当前联调基线）：

| feishu4dsh | @she/protocol | @she/client | gateway protocol | 备注 |
|---|---|---|---|---|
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
| `DINGTALK_ROBOT_CODE` | — | 机器人 code；首期文本不依赖，后续主动推送/卡片使用 |
| `DINGTALK_CONNECTOR_ID` | `dingtalk4dsh` | 稳定 connector 实例 id |
| `DINGTALK_INSTANCE_LABEL` | — | 状态展示标签 |
| `DINGTALK_REQUIRE_MENTION` | `true` | 群聊是否必须 @ 机器人 |
| `DINGTALK_ALLOWED_SENDER_IDS` | 空 | sender staff id 白名单，逗号分隔 |
| `DINGTALK_ALLOWED_CONVERSATION_IDS` | 空 | conversation id 白名单，逗号分隔 |
| `DINGTALK_HEALTH_PORT` | 未启用 | 可选 `127.0.0.1` 状态端口 |
| `DINGTALK4DSH_ENV_FILE` | 未设置 | 可选 0600 env 文件绝对路径；也可用 `--env-file` |
| `DINGTALK4DSH_PROGRESS_MODE` | `collapse` | `collapse` / `compact` / `verbose`；DingTalk 文本首期只发终态摘要 |
| `DINGTALK4DSH_PROGRESS_HISTORY_LIMIT` | `50` | 折叠历史上限（>=1） |
| `DINGTALK4DSH_PROGRESS_THROTTLE_MS` | `500` | 状态更新节流（>=0） |
| `DINGTALK4DSH_TASK_STATE_DIR` | cursor 同目录 `tasks/` | TaskFoldState 持久化目录 |
| `SHE_CONTROL_SOCKET` / `SHE_TOKEN_FILE` / `SHE_TIMEOUT_MS` | 同飞书 | SHE gateway.v1 连接 |
| `DINGTALK_SHE_CURSOR_FILE` | `$XDG_STATE_HOME/dingtalk4dsh/she-events.cursor` | 事件游标，0600 原子写 |

Headless CLI：

```sh
dingtalk4dsh-gateway --version
dingtalk4dsh-gateway --check-config --env-file ~/.config/dingtalk4dsh/dingtalk4dsh.env
dingtalk4dsh-gateway --doctor-json --env-file ~/.config/dingtalk4dsh/dingtalk4dsh.env
dingtalk4dsh-gateway --status-json --env-file ~/.config/dingtalk4dsh/dingtalk4dsh.env
```

首期能力：`text.inbound`、`text.outbound`、`markdown.outbound`。卡片、文件、审批、
图片、reaction 和主动推送不声明支持；收到不支持的 RenderIntent 时返回可读文本或明确
错误，不静默丢弃。`sessionWebhook` 只在 connector 内存中用于回复，不写入状态、日志、
SHE 数据库或 agent prompt。

DingTalk 同样复用 SHE 任务折叠核心，但首期文本能力不支持消息更新，因此：

- accepted/progress/tool/reasoning 只进入内存 TaskFoldState，不逐条发消息；
- 终态发送一条紧凑状态摘要；
- 最终正文只发送一次；
- final artifact 无文件能力时发送一次明确降级提示；
- `DINGTALK4DSH_PROGRESS_MODE=verbose` 保留逐事件调试行为。


### 任务进度折叠（Feishu SHE 模式）

SHE 任务事件按 `taskId` 聚合；同一任务只创建一张状态卡。

- `task.accepted` / `task.progress` / `tool.call` / `agent.delta(reasoning)` /
  非 final artifact 进入同一张状态卡；
- 可见区显示当前状态、阶段、耗时、最近错误；
- 历史过程放入 `collapsible_panel`，默认折叠，最多保留
  `FEISHU4DSH_PROGRESS_HISTORY_LIMIT` 条；
- `agent.delta(channel=text)` 聚合为最终正文，不在运行中逐 delta 发消息；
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
