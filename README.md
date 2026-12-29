# feishu4dsh · 飞书 / Lark / 钉钉通道 gateway

面向 dsh / SHE 的多平台通道层：飞书消息、话题、卡片、文件与审批在飞书侧完成；
钉钉提供 Stream Mode 双向消息、原生 AI 卡片过程刷新、入站文件/图片接收与出站文件发送。飞书仍是默认平台，钉钉通过显式配置启用。

> **边界说明**：SHE agent control plane（任务队列、agent/sandbox/broker）在独立项目
> `2611she`，SHE 自己负责会话→agent 路由与命令语义。feishu4dsh 只做平台通道。

## 部署形态

```text
DSH 模式（默认飞书）：
飞书/Lark  ⇄  feishu4dsh  ⇄  dsh agent/session

DSH 模式（可选钉钉）：
钉钉 Stream ⇄  feishu4dsh（channel: dingtalk） ⇄  dsh agent/session

SHE 模式（standalone gateway）：
飞书/Lark 或钉钉 Stream ⇄  对应 connector  ⇄  gateway.v1  ⇄  SHE control plane
```

- 飞书和钉钉共用 connector envelope、能力协商、状态、脱敏和 SHE backend；
- 一个 connector 实例只绑定一个平台应用/机器人，一个进程只运行一个活跃平台；
- DSH 入口默认 `channel: feishu`，现有用户升级后行为不变；
- SHE 模式不需要 dsh，也没有 `/she` 前缀；普通消息直接进入 SHE。

## dsh 模式快速开始

```sh
# 专用 profile（推荐）：首次会自动以 dsh-base 初始化 profile，再挂载本插件
dsh plugin --profile feishu4dsh add feishu4dsh
```

默认飞书配置：

```yaml
channel: feishu       # 默认值；现有部署可省略
appId: cli_xxx
appSecret: xxx
sessionScope: chat-thread
requireMention: true
connectorId: feishu-owner   # 多 App 时必填且唯一
```

可选钉钉配置：

```yaml
channel: dingtalk
connectorId: dingtalk-support
dingtalkClientId: xxx
dingtalkClientSecret: xxx
dingtalkRobotCode: xxx
sessionScope: chat-thread
requireMention: true
```

或按 [docs/FEISHU-SETUP.md](docs/FEISHU-SETUP.md) 创建飞书自建应用，把凭据写入 dsh profile patch / 环境文件。

### 部署为 user service

```sh
mkdir -p ~/.config/feishu4dsh
# 写入 FEISHU_APP_ID=... 与 FEISHU_APP_SECRET=... 后：
chmod 600 ~/.config/feishu4dsh/feishu4dsh.env

# 只打印 unit 和命令，不修改系统
bash scripts/install-user-services.sh --dry-run

# 只读检查 unit / env / systemd 状态
bash scripts/install-user-services.sh --check

# 确认后安装并启用 dsh-feishu4dsh.service
bash scripts/install-user-services.sh --enable
```

安装器只管理 `dsh-feishu4dsh.service`，不安装 Docker/agent，不使用 sudo，也不管理任何 SHE 服务。

## 主要能力

| 能力 | 说明 |
|---|---|
| 双传输 | WebSocket（默认，带重连）/ Webhook |
| 多消息 | 文本、图片、文件/音视频（落入工作区收件箱） |
| 回复 | `stream` 流式 / `card` 聚合；过程行、Token 摘要、可折叠 reasoning |
| 协作卡片 | 工具/出站文件审批，超时按拒绝（fail-closed） |
| 结构化提问 | `ask_user` 表单卡：单选/多选/自由文本，越权与超时 fail-closed |
| 会话隔离 | chat / chat-thread / chat-sender 三种粒度，重启恢复 |
| 会话管理 | `/session` 列表、切回、重命名、归档 |
| 模式 | `standard` / `minimal`，`/mode` 切换 |
| 多工作区 | `/ws` 点选、`/ws new` 浏览器、`/cd` 切换并持久化 |
| 模型 | `/model` 切换、清单增删与点选、`/model effort` |
| 上下文压缩 | `/compact [N] [问题]` |
| 授权 | 发送人/群白名单、审批人名单（只收窄） |
| 文件 | DSH：入站 `inbox/`；`send_file` 出站，群聊逐次审批。SHE：飞书/钉钉入站附件下载后上传到 SHE 并物化到沙箱，超限/失败明确报错；钉钉出站文件受 sampleFile 格式约束 |
| 服务信息 | `/info` 只读展示插件版本、传输、工作区与 service/journal 命令 |
| i18n | `locale: auto` 自动跟随读者语言 |
| SHE 直连模式 | standalone `feishu4dsh-gateway`：普通消息直传 SHE、事件游标/快照恢复、RenderIntent/卡片/审批/artifact 文件；消费 SHE 顶层审批事件并支持权限/任务执行审批卡与 resolve/cancel；任务事件按 `taskId → conversationKey → 任务树 → 唯一无冲突 topic 回退` 路由，多窗口同 topic 时 fail-closed 并报诊断；不需要 `/she` |
| 任务进度折叠 | SHE 任务按 taskId 聚合；Feishu 用可更新状态卡，DingTalk 优先原生 AI 卡片单卡刷新（失败自动回退节流文本摘要）；终态正文带 `任务已完成 · 任务编号 #<seq> · task <id> · <title>` 头，状态卡含完整 taskId/标题/Parent/Root/Result path；Worker 子任务默认只更新状态卡不单独弹出；最终正文/final artifact 各发送一次 |
| 多平台选择 | `channel: feishu`（默认）/ `channel: dingtalk`；同一套 connector identity、capability、状态和 DSH/SHE backend |
| 钉钉通道 | DSH 与 SHE 均可接入 DingTalk Stream Mode；文本/Markdown 双向、AI 卡片任务过程刷新与回执、入站文件/图片/音视频与出站文件；不声明通用 `card.outbound`，交互式选择器/审批/图片出站仍明确降级 |

## SHE 模式快速开始

先启动 SHE control plane，然后配置环境变量并运行 standalone gateway：

```sh
export FEISHU_APP_ID=cli_xxx
export FEISHU_APP_SECRET=xxx
export SHE_CONTROL_SOCKET="${XDG_RUNTIME_DIR:-$HOME/.local/run}/she/control.sock"
export SHE_TOKEN_FILE="$HOME/.config/she/token"   # 可选，存在时须 0600/0400
export SHE_APPROVAL_ACTOR_SECRET_FILE="$HOME/.config/she/approval-actor.secret"  # 可选，审批 HMAC

feishu4dsh-gateway
```

- 普通文本 → SHE `GatewayMessageEvent`，直接进入 SHE；
- SHE 顶层 `approval` 事件 → 飞书权限/任务执行审批卡；按钮只提交 canonical once option，
  点击后按真实 `feishu:<open_id>` actor 调用 resolve/cancel（配置 HMAC 密钥时签名）；
- 0.31.2：修复钉钉入站文件下载——真实 `http://` OSS 签名链接不再被 HTTPS-only 校验拒绝；
  优先升级 HTTPS 下载、失败回退原 HTTP，重定向改为手动逐跳校验 host 白名单；入站 `robotCode`
  缺省回退 `DINGTALK_CLIENT_ID`（AppKey）；
- 0.31.1：修正钉钉能力广告——通用卡片渲染与 `TOPIC_CARD` 回调实现前不声明 `card.outbound`，
  避免 SHE 在钉钉启用不可点击的交互式选择器；任务过程 AI 卡片（受理回执、SHE 状态卡、
  DSH 流式刷新、失败自动回退文本摘要）保持不变；保持 dsh `0.2.1-rc.2` / `0.3.0-rc.2`
  双代适配与 SHE packages `v0.1.6-packages.1`（`@she/protocol 0.1.4` / `@she/client 0.1.6`）；
  详见 `docs/CONFIG.md`；
- 任务目标路由优先 `taskTargets → conversationTargets`，再沿 `parentTaskId/rootTaskId` 继承；
  `topicId` 只作唯一无冲突时的兼容回退，同 topic 多窗口或 PWA/后台事件不会被猜窗发送；
- 终态正文/状态卡消费 SHE 任务身份与 `TaskTerminalEnvelope`（0.30.1 起委托 pinned `@she/protocol` helper，缺失时同格式降级）；
  Worker 子任务默认 `summary-only`，不把子任务原文当无归属回复发到用户窗口；详见 `docs/CONFIG.md`；
- 以 `/` 开头的输入 → 原文作为 `GatewayCommandInvocation` 透传，具体命令由 SHE 定义；
- 不再使用 `/she` 作为入口；
- 一个飞书 App 只能运行一个后端，不能同时启动 SHE 内置 gateway 与 feishu4dsh；
- SHE 已提供 `/v1/messages`、conversation → topic/task 路由与 message 回执；
  feishu4dsh 用 `taskId/topicId` 把后续 task/artifact 事件关联回原飞书会话；
  剩余多 agent/`/agent`/`/new` 与真机验收，详见 [docs/CONFIG.md](docs/CONFIG.md)；
- 飞书与钉钉入站均支持文本、斜杠命令与文件/图片/音视频附件：connector 下载平台资源字节，
  按计数/单文件/总量上限校验后上传 SHE，并把 `AttachmentRef[]` 带入 message/command 事件；
  任一失败都会回明确错误，不发送只有占位符的消息。默认单文件 10 MiB、总量 20 MiB、最多 10 个，
  与 SHE `SHE_ATTACHMENT_MAX_BYTES` 对齐；详见 [docs/CONFIG.md](docs/CONFIG.md)。

状态与 headless 运维：

```sh
feishu4dsh-gateway --check-config --env-file ~/.config/feishu4dsh/feishu4dsh.env
feishu4dsh-gateway --doctor-json --env-file ~/.config/feishu4dsh/feishu4dsh.env
```

任务进度呈现默认 `collapse`，可用 `FEISHU4DSH_PROGRESS_MODE=compact|verbose` 调整；
TaskFoldState 与事件 cursor 持久化，重放/重启不会重复创建状态卡或重复发送最终正文/文件。
终态消息首位统一为 `任务已完成 · 任务编号 #<seq> · task <taskId> · <title>`（失败/取消/中断/等待补充信息替换状态词）；
状态卡正文含完整 taskId、标题、Parent/Root/Result path。子任务默认不单独发送终态正文或文件，
只更新状态卡；如需显式展示，可由 runtime 打开 `workerTaskDisplay: 'visible'`，输出会带 `Worker: <id>` 归属。

配置 `FEISHU4DSH_HEALTH_PORT` 后，connector 只绑定 `127.0.0.1` 并提供：

- `/health`：liveness，HTTP 200 仅代表进程活着；
- `/status`：完整结构化状态，业务是否就绪看 `ok`；
- `/ready`：readiness，未就绪返回 503。

connector 设计为 companion/systemd 托管的前台 headless 进程，不自行 daemonize、不打开浏览器。

## 钉钉 connector（首期）

仓库内提供两条复用同一平台层的路径：

```text
DSH:  dingtalk Stream ⇄ DingTalkDshPort ⇄ dsh bridge/agent
SHE:  dingtalk Stream ⇄ DingTalkSHEAdapter ⇄ gateway.v1 ⇄ SHE
```

SHE standalone：

```sh
pnpm build
set -a; . ~/.config/dingtalk4dsh/dingtalk4dsh.env; set +a
dingtalk4dsh-gateway
# 可选 loopback 状态：http://127.0.0.1:<DINGTALK_HEALTH_PORT>/health
```

DSH profile：把 `channel` 设为 `dingtalk`，并配置 `dingtalkClientId` /
`dingtalkClientSecret` / `dingtalkRobotCode`。飞书默认路径不变。

钉钉声明 `text.inbound`、`text.outbound`、`markdown.outbound`；当 transport 支持入站下载时
额外声明 `file.inbound`、`image.inbound`（`file`/`picture`/`audio`/`video`/`richText` 回调经
`POST /v1.0/robot/messageFiles/download` 下载并复用共享附件管线上传 SHE / 落 DSH inbox），
artifactReader + `sendFile` 可用时声明 `file.outbound`。卡片、审批、图片出站、reaction 和
主动推送仍会明确降级或报 unsupported，不会伪装为已支持。入站媒体下载强制 HTTPS + host
白名单（`DINGTALK_ALLOWED_DOWNLOAD_HOSTS`）并受单文件/总量/数量上限约束。
`sessionWebhook` 只保存在 connector 进程内，不进入 SHE 数据库、日志或 agent prompt。

## 安全边界（要点）

- 白名单/审批人只收窄，不放行；
- 审批超时 fail-closed；
- 出站文件做词法 + realpath 校验，防 symlink 逃逸；
- 入站文件统一进入 `<workspace>/.feishu4dsh/inbox/`；钉钉下载 URL 强制 HTTPS + host 白名单并限制大小，签名 URL 不落日志；
- 群聊出站文件必须审批；
- 工作区切换只允许默认/已注册/`workspaceRoots` 内路径；
- 不在 dsh web 中驱动飞书通道创建的 `feishu-*` 会话（单写入方约定）。

## 开发

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm build
```

## 文档

- [架构](docs/ARCHITECTURE.md)
- [配置](docs/CONFIG.md)
- [飞书应用设置](docs/FEISHU-SETUP.md)
- [故障排查](docs/TROUBLESHOOTING.md)
- [SHE 兼容矩阵](docs/COMPATIBILITY.md)
- [发布流程](docs/PUBLISHING.md)
- [文档索引](docs/README.md)

## 版本与兼容性

要求 dsh `>= 0.2.1-rc.2`（Cordis `^4.0.1`）与飞书 SDK `^1.73.0`；同一发布包已前瞻适配 dsh `0.3.0-rc.2`（Agent 自持 `model.current()/select()`、实时 `agent/assistant-stream`、0.3 preset 工具面）。dsh 处于预览期，升级后请回归；宿主契约收敛在 `src/host.ts`。

## License

MIT
