# 配置参考

feishu4dsh 的配置由 Cordis profile patch / settings 提供，凭据建议通过环境文件注入。字段分为传输、会话、工作区、输出、审批与文案几类。

## 传输与凭据

| 字段 | 默认 | 说明 |
|---|---|---|
| `appId` | — | 飞书/Lark 自建应用 App ID |
| `appSecret` | — | 飞书/Lark App Secret；建议放 systemd EnvironmentFile |
| `domain` | `feishu` | `feishu` 或 `lark` |
| `connectionMode` | `websocket` | `websocket` 长连接或 `webhook` |
| `verificationToken` | — | webhook 模式校验 token |
| `encryptKey` | — | webhook 模式加密 key |
| `webhookPort` | `3081` | webhook 监听端口 |
| `requireMention` | `true` | 群聊是否必须 @ 机器人 |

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

> `!!js` 表示配置解析期求值；单感叹号 `!js` 语义不同，勿混用。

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
| `SHE_CURSOR_FILE` | `$XDG_STATE_HOME/feishu4dsh/she-events.cursor` | 事件游标，0600 原子写 |
| `FEISHU4DSH_MAX_SEND_FILE_BYTES` | 20 MiB | SHE artifact 发送上限 |
| `FEISHU4DSH_APPROVAL_TIMEOUT_MS` | 300000 | 群聊文件审批超时（fail-closed） |
| `FEISHU4DSH_HEALTH_PORT` | 未启用 | 可选 `127.0.0.1` 状态端口：`/health`（liveness）、`/status`（完整状态）、`/ready`（readiness） |
| `FEISHU4DSH_ENV_FILE` | 未设置 | 可选 0600 env 文件绝对路径；也可用 `--env-file <path>`。connector 自己读取，companion 只传路径 |
| `FEISHU4DSH_LOCALE` | `auto` | `auto` / `zh-CN` / `en-US` |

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
| 0.23.x+ | 0.1.1 | 0.1.2 | `gateway.v1` | SHE `v0.1.1-packages.1` tarball；原生 `client.message()` 与正式 `GatewayMessageResult` |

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
`version`、`process`、`transport`、`she`、`capabilities`。`ok` 只有在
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

## 边界

SHE agent control plane（任务、agent/sandbox/broker、会话→agent 路由）在独立项目 `2611she`。本插件提供两种互斥部署模式：dsh 插件模式与 SHE standalone gateway 模式；不包含 `secretary*` 字段，不恢复 SHE 业务实现。
