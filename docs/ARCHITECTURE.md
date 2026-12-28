# 架构设计：把 Hermes 飞书适配器的思路移植到 dsh

## 1. 出发点

共享会话中的结论是：Hermes Agent 的飞书官方支持是 **MIT 许可**、且以**独立平台适配器**（`gateway/platforms/feishu.py` + `plugins/platforms/feishu/adapter.py`）形态存在的能力模块——WebSocket/Webhook 双模式、多消息类型、交互卡片与按钮回调、去重、限流、@提及控制。它可以被提取、移植到其他 AI Agent，关键工作是补一层**对接层（胶水代码）**：

1. **接收事件**：从适配器拿到标准化消息事件；
2. **调用 Agent**：转成目标 Agent 能理解的输入并驱动执行；
3. **发送回复**：把 Agent 输出经由适配器接口送回 IM。

本仓库把这条路线在 **DeepSeek Harness（dsh）** 上落地，实现 **dsh Agent 以飞书机器人的形态工作**。同时，同一套飞书通道代码也可作为 standalone gateway 接入独立 SHE control plane；两种部署模式互斥：一个飞书 App 只绑定一个后端。

与直接复制 Hermes Python 代码不同，dsh 是 TypeScript/Cordis 运行时，且飞书官方 Node SDK（`@larksuiteoapi/node-sdk` 1.73+）已内置与 Hermes 传输层同级的通道能力 `LarkChannel`。因此移植策略是：

> **传输层复用官方 SDK 的 `LarkChannel`（等价于 Hermes `gateway/platforms/feishu.py`），原创实现对接层（等价于移植所需的胶水代码），宿主契约集中在 `src/host.ts`。**

## 2. 分层架构

```
┌─────────────────────────────────────────────────────────────┐
│ 飞书开放平台（应用 / 事件订阅 / 卡片回调）                     │
└───────────────▲───────────────────────────┬─────────────────┘
                │ WebSocket 长连接 / Webhook │ OpenAPI
┌───────────────┴───────────────┐   ┌───────▼─────────────────┐
│ @larksuiteoapi/node-sdk        │   │ 发送 / 流式 / 卡片更新 /  │
│  LarkChannel（传输层）          │   │ 上传下载 / Reaction       │
│  · 事件去重 · 同聊天串行队列     │   └───────▲─────────────────┘
│  · 白名单/@提及策略 · 限流重试   │           │
└───────────────▲───────────────┘           │
                │ NormalizedMessage /        │ ChannelPort（窄接口）
                │ CardActionEvent / Reject   │
┌───────────────┴───────────────────────────┴─────────────────┐
│ bridge.ts（对接层 / 胶水）                                    │
│  · 会话映射 scopeKey → sessionId → AgentLedger               │
│  · 入站媒体 → 收件箱/附件块      · 回复流（stream/card）       │
│  · 斜杠命令派发                 · 审批瀑布应答（卡片+超时）     │
│  · send_file 出站（群聊审批卡）  · i18n 文案                   │
└───────────────▲───────────────────────────▲─────────────────┘
                │ agents / session/event /   │ Context
                │ approval/request           │
┌───────────────┴───────────────────────────┴─────────────────┐
│ dsh 宿主（Cordis 组合）：agents 注册表 · session 日志 ·        │
│ tools · commands · settings · attachments · llm …            │
└─────────────────────────────────────────────────────────────┘
```

## 2.1 两种运行模式

```text
dsh 模式（channel: feishu | dingtalk）：
平台 ⇄ PlatformAdapter ⇄ ChannelPort ⇄ src/bridge.ts ⇄ dsh host

SHE 模式（standalone gateway）：
飞书 ⇄ FeishuChannelCore ⇄ FeishuSHEAdapter        ┐
钉钉 ⇄ DingTalk Stream   ⇄ DingTalkSHEAdapter      ├⇄ gateway.v1 ⇄ SHE
                                                    ┘
```

SHE 模式不加载 `src/bridge.ts`、`src/host.ts` 或 Cordis/dsh 宿主；普通消息
直接作为 `GatewayMessageEvent` 转给 SHE，斜杠输入作为 opaque command 透传。
SHE 负责 conversation → agent 路由与所有命令语义，feishu4dsh 不解析 `/she`。

### 2.2 多 Connector 分层（2026-12-03）

```text
Platform Adapters
  Feishu / DingTalk（后续 WeCom/WeChat）
        ↓
Connector Core
  ConnectorIdentity / ConnectorEvent / 能力集 / 去重 / 状态
        ├─ DSH backend：ChannelPort/bridge → dsh host
        └─ SHE backend：@she/protocol/gateway.v1 → SHE
```

- `src/connector/**` 定义平台中立的 `ConnectorIdentity`、`ConnectorEventMeta`、
  capability 集与有界去重核心；不 import dsh，也不 import `@she/client`。
- 平台适配器持有 SDK、secret、transport、平台入站归一化和平台渲染。
- DSH backend 以 `ChannelPort` 为边界；SHE backend 以 `@she/protocol` 为边界。
- 入站事件带顶层 `connectorId/channel/eventId/eventType/occurredAt/capabilities`，
  并同步到 `extensions.connector` 以兼容旧 SHE protocol。
- `connectorId + channel` 是多 App 隔离键；`actor.id` 只在同一 connector 内唯一。
- SHE 任务事件按 `taskId` 折叠为一张状态卡；`sequence` 排序、`eventId` 去重，
  `agent.delta(text)` 聚合为最终正文，final artifact 与最终正文持久化幂等。
- 事件目标解析严格按 `taskTargets[taskId] → conversationTargets[connectorId,conversationKey]`
  → `parentTaskId/rootTaskId` 任务树继承 → 同 connector 唯一无冲突 topic 回退；
  `topicId` 不是权威路由键，多窗口共享主题时 fail-closed 并输出带事件身份的诊断。
- `TaskFoldState` 持久化 `title/seq/parentTaskId/rootTaskId/sourceAgentId/sourceAgentRole/resultPath`
  等宿主身份；终态正文优先使用 SHE `TaskTerminalEnvelope`，缺失时由公开同格式 helper 降级。
  状态卡显示完整 taskId；Worker 子任务默认 summary-only（仅状态卡，不单独发正文/artifact）。
- SHE 顶层 `approval` 事件单独渲染权限/任务执行审批卡；按钮只提交 canonical
  once option，点击经 ACL 与原生会话校验后调用公开 resolve/cancel API，原卡随
  `approvalId` 持久化映射 patch。审批事实源始终是 SHE，connector 不维护状态机。

## 3. 模块职责

| 模块 | 职责 | 对应 Hermes 概念 |
|---|---|---|
| `src/adapter.ts` | 组装 `LarkChannel`、webhook 端点，暴露窄接口 `ChannelPort` | `gateway/platforms/feishu.py` 的传输职责 |
| `src/connector/**` | 平台中立 connector 契约：identity、event envelope、capability 集和有界去重；不依赖平台 SDK/dsh/SHE | 通用 connector core |
| `src/attachments.ts` | 平台中立入站附件管线：数量/单文件/总量上限、文件名安全归一化、mediaType 推断、先全量下载再按序上传的结构化错误；飞书与钉钉共用 | 通用入站媒体处理 |
| `src/channel/capabilities.ts` | 平台无关的 channel capability 声明、能力协商 helper 与文本降级；不 import Feishu SDK/dsh/control-plane | 通用 platform capability 契约 |
| `src/channel/core.ts` | 可复用 Feishu channel-core：`FeishuTransportConfig` + ACL → `ChannelPort`/`Authorization`；dsh 插件与 SHE standalone gateway 共用 | 平台通道核心 |
| `src/gateway/**` | standalone `feishu4dsh-gateway`：SHE 模式入口、普通消息/命令直传、飞书入站附件下载→SHE 上传、卡片交互、RenderIntent、artifact 文件审批与 health | 外置 control-plane gateway |
| `src/channel/index.ts` | 飞书通道能力的稳定 facade：capability、入站/出站类型、ACL、卡片、文件安全原语；不暴露 dsh/control-plane 业务状态 | 通用 channel capability 层 |
| `src/bridge.ts` | 对接层：消息↔会话↔Agent、回复渲染、审批、命令、媒体、工作区切换 | 移植指南中的「胶水代码层」 |
| `src/sessions.ts` | 会话身份 **(scope × workspace × generation)** → 确定性 agentKey/sessionId；`/new` 代数递增 | Hermes 的会话隔离/话题隔离 |
| `src/workspaces.ts` | 工作区目录构建、`/cd` 解析与准入校验（纯函数） | —（dsh 写限制特有） |
| `src/acl.ts` | 部署级授权：发送人/群收窄、审批人名单 | Hermes 白名单与 group policy |
| `src/cards.ts` | 卡片 JSON 构建与动作载荷编解码（纯函数） | Hermes 交互卡片与按钮回调 |
| `src/files.ts` | 收件箱落地、出站路径校验、`send_file` 工具 | Hermes 文件收发与安全边界 |
| `src/config.ts` | schemastery 配置 schema + 解析（默认值/下限） | Hermes 平台配置段 |
| `src/strings.ts` | zh-CN/en-US 渠道文案 | Hermes 本地化 |
| `src/model-selection.ts` | 模型选择/展示纯逻辑：pin→会话→默认三级解析、effort 组合、`/model` 目标解析；dsh 0.2.x 的 `system-prompt/assemble`/`agent/request`/`agent/pre-step` 安装器与 dsh 0.3 的 `agent.model.select()` 写入/notice 适配（R7/R8/R28/R55/R58） | — |
| `src/session-registry.ts` | `/session` 注册表：登记/自动标题/切回/归档候选；水合时重建宿主冻结配置（R29/R30） | — |
| `src/session-stats.ts` | 会话统计纯逻辑：轮/步/Token 累计（R26，与每轮摘要同口径） | — |
| `src/card-menu.ts` | 交互菜单纯逻辑：菜单注册表（每 scope×kind 一张活卡/TTL）、分页、四类选择卡构建（R32） | Hermes 交互卡片 |
| `src/host.ts` | dsh 宿主服务的窄契约（唯一适配面） | —（dsh 特有） |
| `src/runtime.ts` | Cordis `apply`：bootstrap、settings、端口装配、拆卸 | —（dsh 特有） |
| `src/integrations/she/**` | SHE `gateway.v1` 适配库：config/client、消息/命令/交互映射、入站附件上传桥（`inbound-attachments`）、RenderIntent→飞书、artifact、事件 cursor/快照恢复、任务树/conversationKey 目标路由、任务进度折叠与终态信封（`task-fold*` / `task-terminal` / `protocol-compat`）、普通消息受理回执与状态卡协调、审批事件/卡片/动作（`approval-*`）；只依赖 `@she/protocol`/`@she/client` 与公开 HTTP 契约，不承载 SHE 业务状态 | 外置 control-plane channel adapter |
| `src/platforms/dingtalk/**` | DingTalk Stream Mode 平台层：SDK、文本/文件/图片/音视频/富文本消息归一化、入站 `messageFiles/download`（robotCode + host 白名单 + 流式限额）、耐久入站 spool/同会话 FIFO、TTL sessionWebhook target registry、机器人 OpenAPI 文件上传/发送、AI Card OpenAPI（createAndDeliver/update + QPS 退避 + 文本自动降级；仅任务进度卡，不声明 `card.outbound`）、DSH 流式卡片与缓冲回退、SHE adapter（复用共享附件管线）、DSH ChannelPort（`downloadResource`）、headless CLI/status；SessionWebhook 原文不进入 SHE | 钉钉平台 adapter |

## 4. 能力映射：Hermes 飞书适配器 → 本插件

| Hermes 适配器能力 | 本插件实现位置 | 备注 |
|---|---|---|
| WebSocket（推荐） | `adapter.ts`：`transport: 'websocket'` | 官方 SDK WSClient，含重连保活 |
| Webhook | `adapter.ts`：`createWebhookEndpoint` | node:http + `adaptDefault`，自动应答 challenge |
| 事件去重（重复推送） | SDK `safety.dedup` | 默认 TTL+LRU |
| 限流 | SDK 发送管线的退避重试 | `outbound.retry` |
| @提及控制 | SDK `policy.requireMention` | 未 @ 的消息被 `reject` 事件报出 |
| 群策略 / 白名单 | SDK `policy` + `acl.ts` 审批人 | 传输层与桥层双道收窄 |
| 多消息类型（文本/图片/文件/音频） | `bridge.collectMedia` + `files.storeInboundFile` | 图片可转模型附件块 |
| 连续消息合并 | SDK `chatQueue`（同聊天串行）+ Agent 收件箱 | 保持发言归属，不做跨发送人合并 |
| 交互卡片 + 按钮回调 | `cards.ts` + `bridge.handleCardAction` | approval / file-send 两类动作 |
| 审批卡（Allow/Deny，超时拒绝） | `bridge.answerApproval` + `waitForCardDecision` | fail-closed，默认 300s |
| 长文本拆分 | SDK `outbound.textChunkLimit` | 默认开启 |
| 打字状态/过程展示 | `bridge.renderSessionEvent` 过程行（节流） | 路线图：原生思考过程 API |
| 斜杠命令 | `bridge.runCommand` + 宿主 `commands.execute` | 未知命令回退宿主 |
| 本地化 | `strings.ts` | auto/zh-CN/en-US |
| 会话恢复 | `bridge.ensureAgent`：resume 失败则 create | `/new` 递增代数换 sessionId |
| —（Hermes 无对应） | **多工作区 `/ws` + `/cd`**：`workspaces.ts` 准入校验、会话按工作区分身、settings 持久化 | dsh 写限制场景的补强，详见 §7 |

## 5. 对接层契约（dsh 宿主面）

dsh 的服务 API 在预览期会变化，因此宿主契约**收敛在 `src/host.ts` 的结构化窄类型**里（不 import 宿主源码包，保证自包含构建）。桥层只依赖这些形状：

- **`ctx.agents`（必需，`inject: ['agents']`）**：`resume/create → { agent, dispose }`；`agent.followup(message)` 驱动回合、`agent.cancel(cause)`、`agent.session.id`。**`cause` 自 dsh 0.2.1 起是结构化联合**（`{kind:'user'|'parent'|'hook'+reason|'disposed'}`），宿主对未知变体 `assertNever`——插件统一用 `hookCancel(reason)`（R50 P0-1）。**模型路由 R58 双代**：0.2.x 走 setup 中安装的 `system-prompt/assemble` + `agent/request` 瀑布；0.3 的 Agent 自持 `model.current()/select()`，步骤选择在 prompt 组装前已固定，`agent/request` 瀑布只允许调整控制项、改动 provider/model/effort 会直接抛错——因此桥层检测到 `agent.model.select` 时只写该 API，并仅保留 `agent/pre-step` 的换模型 notice。
- **`ctx.on('session/event')` + `ctx.on('agent/assistant-stream')`**：落账事件（`turn/start`、`assistant/message`、`tool/call`、`turn/end` 等）驱动最终状态；实时正文/思考增量经 `agent/assistant-stream` 帧进入同一渲染队列（dsh 0.2.1+；`assistant/chunk` 仅作为旧日志/夹具兼容路径）。`turn/end.reason.kind` 的宿主词表 0.2.1 起为 7 个（新增 `interrupted` / `forked`，仅 `completed` 允许压缩存档）。
- **`ctx.on('approval/request')` 瀑布**：权限提问。只回答**本通道拥有的** Agent（`sessionScopes` 查得到），其余一律 `next()` 交给下一个应答者——这保证多通道共存时不抢答。
- **`ctx.on('user-questions/request')` 瀑布（R51）**：`ask_user` 的结构化提问，是**独立瀑布**、不走审批。回答方式同上（只答本通道的会话），渲染为一张表单卡（单选/多选/自由文本），提交回完整的"每题一条"答案批；超时或宿主撤回则 `next()` 委托，绝不编造空答案。表单值来自回调的 `action.form_value`，因此通道开启 `includeRawEvent: true`。
- **会话日志读取（R50 P1-5）**：`Session` 在 0.2.1 起只暴露 `snapshotEvents()`（旧的 `events` 属性已移除）。桥层一律经 `sessionEvents(session)` 适配层读取（优先 accessor、回退旧属性），`/status` 统计与 `/compact` 原文尾巴共用这一处。
- **可选服务**（缺省则降级，不阻塞启动）：`tools`（注册 `send_file`）、`commands`（宿主斜杠命令；0.2.1 起签名是 `execute(agent, line, submittedAttachments, signal)`，通道传空附件批）、`attachments`（图片附件化）、`settings`（持久化配置段与工作区选择）、`workspaceRegistry`（列举/注册工作区，供 `/ws` `/cd`；`archivedSessionIds` 自 0.2.1 起是**取值器**，读到异常必须报错而不是谎报"不支持"）、`agentDefaultModel`（`/status` 展示）、`loader`（等待组合完成）。
- **预设与模型能力服务（R38/R39/R41/R58，可选）**：`agentPresets`（`mount(agentCtx, presetId)` 在 agent setup 里把预设组合挂到该会话 scope——preset 由 `agent-preset-registry` + 每预设一条 `@deepseek-ai/dsh-agent-preset` 声明提供，插件 bundle patch 出厂声明 `standard`/`minimal`，部署层可按 id 覆盖）、`sessionQuery`（`observeSession(id)` 读会话投影的真实 preset，resume 按真值挂载、读不到回退链路值；0.2.1 起返回的是**引用计数租约**，调用方必须 `releaseObservation()`，否则 prepared 缓存永不回收）、`llm`（`resolveModelInfo(provider, model)` 读模型能力；R55 起 `/model effort` 以宿主真实档位为准、不再对 `max` 跳过校验）、`agentDefaultModel`（0.3 的 `saveSelection` 接收完整 `ModelSelection`）。`settings` 的 `update` 对 map 是深合并，删除 `modelEfforts` 精确键必须走 `mutate` 的 `unset`（R55）。
- **宿主代际探测（R80 A1 → R81）**：`runtime.apply()` 尝试把 dsh 版本与该版本宿主的 `list-agents` 导出能力写入根上下文（解析顺序 `$FEISHU4DSH_DSH_VERSION` → profile 依赖图 → 本包依赖图 → 常见全局位置；非 semver 拒绝并提示一次）。**但 cordis 4.2 下这条发布不是补丁层的判定输入**：每个 Context（含 `ctx.root`）都是代理，未声明名的读写一律抛错，Loader 又在同级条目并发挂载期间就对条目选项求值，因此 bundle patch 里的 `!!js` 代际门无法生效（真机表现为 `disabled expression failed` + `warning: 1 entry did not activate`）。R81 起 `list_agents` 由**一条静态同名 disable** 处理，探测函数只服务 TS 侧决策与诊断；写入失败时保持静默。原因与验证见 `docs/COMPATIBILITY.md` §7.1、`scripts/boot-smoke.sh`。
- **宿主配置只读契约（R30）**：`dsh-settings` 对下发的配置节**深度冻结**（`deepFreeze`，设计行为而非事故）——凡从 `config.*` 读入桥内工作状态的对象图（如 `chatSessions` 的会话注册表），水合时必须在边界处**重建**（逐条浅拷贝/克隆，见 `hydrateSessionRegistry`），绝不按引用采纳；可变性由插件自有结构承担。持久化键还须过形状校验（agentKey = `scope§workspace`，见 `isAgentKey`）。
- **会话单写入方假设（长期目标 R31）**：桥层的事件渲染、每 agentKey 单句柄与审批路由均以「通道独占驱动所建会话」为前提；宿主契约未暴露会话归属/活动排他（`HostSession` 仅 id/events/requestHeader），无法检测或拒绝外部（如 dsh web）驱动同一会话——双写入方会串扰渲染乃至损坏会话日志。当前以文档约定规避，根治待上游能力或回合发起方过滤。

入站消息 → Agent 的映射（**会话 = scope × workspace × generation**）：

```
NormalizedMessage ──► scopeKey(sessionScope) ──┐
                                                │
                 binding.workspacePath（/cd 切换）├─► agentKey = scopeKey § workspacePath
                                                │
                 generation（/new 递增）────────┘
                                                ▼
                  sessionId = hash(scopeKey @ workspacePath) + 可选 -rN
                                                ▼
                  AgentLedger[agentKey] ─► resume 或 create(cwd = workspacePath)
                                                ▼
   media 收集（inbox / 附件块 / note）→ HostUserMessage ─► agent.followup
```

回复渲染的关键决策：**以「是否已流式输出」去重**——实时 `agent/assistant-stream` 的 `text-delta` 帧（旧宿主的 `assistant/chunk` 同路径）流入回复流并标记该 binding 已流式；随后的 `assistant/message` 是同内容的落账记录，跳过，避免回复出现两次。实时 `usage` 帧不再累加（以落账 `assistant/message.usage` 为准，避免双计）。`turn/end` 收口流；错误原因并入流尾。

## 6. 安全设计要点

- **审批 fail-closed**：计时器到期未点击 → 按拒绝处理并更新卡片为超时态；宿主 `request.signal` 中止同样按拒绝收口。
- **卡片绑定原聊天**：载荷携带 `chatId`，转发到其他聊天的点击只回一句提示，不产生任何副作用。
- **出站路径双段校验**（`files.resolveOutboundFile`）：
  1. 词法包含检查先行——即使目标不存在，`../x` 也会被明确报为 `outside_workspace`（注入指令的典型形态必须留痕）；
  2. `realpath` 后对规范工作区二次包含检查——`<ws>/link → /etc/shadow` 会在 realpath 段被拦下；
  3. 给人/给模型看的失败文案只说工作区内相对位置，绝不出现宿主绝对路径。
- **群聊出站必审批**：私聊直发、群聊每次弹卡片，且不提供关闭项。
- **授权只收窄**：`mayApprove` 在配置了 `approvers` 时**仅**名单内可决策；未配置时由会话驱动者决策。
- **工作区切换准入**：`/cd` 拒绝默认/已注册/`workspaceRoots` 之外的一切路径，`workspaceRoots` 为空时只信任默认与已注册工作区（fail-safe）。

## 7. 与 Hermes 实现的取舍差异

| 差异 | 原因 |
|---|---|
| 传输层不复制 Python 代码，而用官方 Node SDK 的 `LarkChannel` | dsh 是 Node/TS 运行时；官方 SDK 已提供同级安全管线，复制反而引入维护债 |
| 不做「扫码一键建应用」onboarding | 保持依赖面最小；手动建应用流程已文档化（FEISHU-SETUP.md）；扫码属于后续 feishu4dsh/独立 onboarding 工作 |
| 未实现文档评论回复、会议邀请自动加入 | 属于 Hermes 高级功能，列入后续版本目标 |
| `output: 'stream'` 默认走 Markdown 流式，思考内容另用 `collapsible_panel` 折叠面板（R36，卡片承载） | 兼容旧客户端：`message_cot` 原生思考消息在路线图；卡片方案不依赖宿主新能力（reasoning 已随会话日志落账） |
| 单机器人实例 | 多实例与 @ 交接（bot peers/hops）在路线图 |

## 8. 多工作区设计（v0.2.0 / v0.3.0）

**背景**：dsh 把写操作限制在 Agent 会话的工作区内。此前插件所有聊天共用同一个 `workspace` 配置，无法在手机飞书里换目录。本版把会话身份升级为 **(scope × workspace × generation)**，并支持在聊天侧（含手机）直接登记可用工作区。

**关键点**：
- **切换=换会话，不是搬家**：`/cd` 改变 binding 的 `workspacePath`，下一条消息就驱动**新工作区的那个会话**（`agentKey = scopeKey § workspacePath`）。原工作区的会话仍保留在 `AgentLedger`，`/cd` 回去即复用，**互不串上下文**。
- **准入即安全**（`workspaces.resolveCdTarget`）：目标须为默认工作区、`workspaceRegistry` 已注册项、`/ws add` 添加项、或在 `workspaceRoots` 前缀内；`workspaceRoots` 为空时只信任默认与已注册/已添加——任意路径不可达。相对路径按默认工作区的**父目录**解析，便于切换兄弟项目。
- **手机侧登记（v0.3.0）**：`/ws add <绝对路径>` 把一个已存在目录登记为可用工作区（realpath + 目录校验），`/ws remove` 移除；二者沿用**审批 ACL** 门控（配置 `approvers` 时仅名单内可操作），每次操作控制台留痕。添加项与 `/cd` 选择都持久化到 settings（`userWorkspaces` / `chatWorkspaces`）。
- **持久化**：`/cd`、`/ws add/remove` 分别经 `hooks.onWorkspaceChange` / `onUserWorkspacesChange` 写入 settings，重启后恢复；宿主持久层不可用时降级为「进程内存」。
- **登记**：切换与建会话时尽力调用 `workspaceRegistry.create`，让 `/ws` 对所有聊天可见（失败不阻塞）。
- **`/status`** 输出当前会话 id、scope、工作区名称+路径与模型，是工作区状态的单一查询入口。

**边界已知**：切换发生在回合之间；若一个回合正在旧工作区写入，`/cd` 会先收口当前流再换目录，不做跨工作区的原子迁移。

## 9. 测试策略

- **纯逻辑模块**（config/sessions/workspaces/acl/cards/files/util/strings）全部无网络单测；
- **bridge 集成测试**用 `FakePort` + `fakeHost`：文本回合、流式去重、失败回合、审批点击/超时 fail-closed/跨会话委托/转发拦截、命令（help/new/stop/status/ws/cd/ws add/ws remove/未知）、媒体落盘、工作区切换/添加/移除与持久化、会话复用、帮助来源标识、默认模型传入/降级——**91 项全部通过**；
- 真实链路验证（需要飞书应用凭据）：按 README 挂载后在飞书发消息回归。


## 10. 与独立 SHE 项目的边界

SHE agent control plane（任务队列、agent/sandbox/broker、会话→agent 路由）在独立项目
`2611she`。feishu4dsh 是唯一飞书 gateway，提供两个互斥部署模式：

```text
dsh 模式：飞书 ⇄ feishu4dsh dsh-plugin ⇄ dsh
SHE 模式：飞书 ⇄ feishu4dsh-gateway ⇄ gateway.v1 ⇄ SHE
```

两种模式共享 `src/adapter.ts` + `src/channel/core.ts` 的 transport/cards/files/ACL
实现，但 SHE 模式不加载 `bridge.ts`/`host.ts`/dsh runtime。SHE 模式普通消息直接
进入 SHE，由 SHE 决定会话→agent 路由和命令语义；feishu4dsh 不内置 SHE 状态机、
broker、sandbox 管理或 agent 调度。

### SHE connector 进程边界（2026-12-02）

`feishu4dsh-gateway` 是前台 headless connector：SHE companion 负责 spawn、重启、
停止、日志归属和升级编排，connector 不自行 daemonize/服务化。飞书 App Secret
只由 connector 读取，companion 最多保存 env 文件路径。loopback 状态端点固定为
`/health`（liveness）、`/status`（完整状态，业务就绪看 `ok`）和 `/ready`
（readiness）；SHE 不得仅凭 `/health` 的 HTTP 200 判断已连接。状态契约由
`src/platforms/connector-status.ts` 提供，飞书与钉钉 connector 共用。
