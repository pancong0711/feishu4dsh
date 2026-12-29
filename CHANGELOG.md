# Changelog

## 0.31.2 (2026-12-29)

**修复钉钉入站文件下载失败（真实 `http://` OSS 签名下载链接被硬性要求 HTTPS）**

- **根因**：钉钉 `POST /v1.0/robot/messageFiles/download` 真实返回的 `downloadUrl` 是
  `http://<bucket>.oss-*.aliyuncs.com/...` 签名链接（官方文档返回示例即为 `http://`），
  `DingTalkFileApi.validateDownloadUrl()` 却硬性要求 `https:`，导致钉钉入站文件/图片/音视频
  在下载阶段必报 `dingtalk_inbound_download_url_invalid`；纯文本与出站文件不受影响。
- **修复**：
  - 接受 HTTP(S) 签名链接（仍拒绝其它 scheme 与内嵌凭据），继续执行 host 白名单；
    `http://` 先升级 `https://` 下载，升级失败才回退原 `http://` 链接；
  - 改为手动跟随重定向并逐跳校验 host 白名单，避免重定向绕过 SSRF 边界；
  - 入站 `robotCode` 缺失时按 `DINGTALK_ROBOT_CODE` → `DINGTALK_CLIENT_ID`（AppKey）回退；
  - `docs/TROUBLESHOOTING.md` / `docs/CONFIG.md` 补充排障说明与钉钉群聊不支持收文件的平台限制。
- **测试**：新增 `http://` OSS 链接升级 HTTPS、HTTPS 失败回退 HTTP、非法 scheme/凭据、重定向到
  非白名单 host、`robotCode` clientId 回退以及真实 Stream 回调 + `DingTalkFileApi` + SHE 网关
  的端到端回归。
- 验证：`tsc -b` ✓；Vitest **67 files / 710 tests** ✓；去敏快照门禁通过。

## 0.31.1 (2026-12-28)

**修复钉钉 `card.outbound` 能力广告误报**

- **跨仓库兼容问题**：0.31.0 在 AI Card 可用时向 `descriptor.capabilities` 广告 `card.outbound`，但通用 `CardRenderIntent` 仍由 `renderIntentAsText()` 压成纯文本，且未实现 `TOPIC_CARD` 回调到 SHE interaction 的映射。SHE 按 `card.outbound` 启用交互式 `/model` 选择器后，钉钉用户会收到不可点击的文本选项并失去“不支持交互式选择器”的明确提示。
- **修复（方案 A）**：`DingTalkChannelAdapter` 不再广告 `card.outbound`；任务进度 AI Card 继续通过 `canUpdateTaskProgress` 与 `extensions.dingtalk.card='ai-card'` 工作，状态卡创建/更新、受理回执与失败文本回退不变；通用 `CardRenderIntent` 保持文本降级。
- **测试**：新增能力诚实性与通用卡片降级回归——卡片可用时能力集仅 `text.inbound/text.outbound/markdown.outbound`，通用 `CardRenderIntent` 只调用 `sendText` 不调用 `sendCard`；SHE 卡片模式集成测试断言 `gateway.status().capabilities` 不含 `card.outbound`。
- **文档**：`docs/CONFIG.md`、`docs/TROUBLESHOOTING.md`、`README.md`、`docs/ARCHITECTURE.md` 及去敏桩明确“AI Card 仅用于任务进度状态卡，不声明 `card.outbound`”。
- 依赖保持 SHE packages `v0.1.6-packages.1`（`@she/protocol 0.1.4` / `@she/client 0.1.6`）。
- 验证：`tsc -b` ✓；Vitest **67 files / 706 tests** ✓；去敏快照门禁通过。

## 0.31.0 (2026-12-28)

**钉钉原生 AI 卡片实时执行过程与受理回执**

- **根因修复**：钉钉适配器此前只有文本发送能力；DSH 模式 `stream()` 全量缓冲到结束才发，SHE 模式只能发 0.30.2 的节流文本摘要。现补齐钉钉 AI Card OpenAPI 客户端与状态更新链路，SDK 仍只负责 Stream 接入/回调。
- **AI Card API**：新增 `src/platforms/dingtalk/card-api.ts` / `card-render.ts`：token 获取与缓存、`POST /v1.0/card/instances/createAndDeliver`、`PUT /v1.0/card/instances`、`PUT /v1.0/card/streaming` 封装；群聊 `IM_GROUP` / 单聊 `IM_ROBOT` 投放、10 QPS 限流、`QpsLimit` 退避重试、Markdown 归一化与正文裁剪。
- **SHE 模式**：普通消息受理后立即回执（卡片初态或短文本）；`TaskFoldController` 与 `task.accepted` 串行协调，事件先到/回执先到均只产生一张卡或一条回执；状态卡按 `outTrackId` 单卡刷新（`flowStatus` 2→3/5）；卡片失败当前事件即回退文本摘要，本进程后续保持文本模式。
- **DSH 模式**：`DingTalkDshPort.stream()` 在卡片可用时按 `DINGTALK4DSH_CARD_STREAM_INTERVAL_MS` 节流刷新同一张卡并终态收口；超过卡片长度时保留头尾摘要并补发完整正文；卡片失败回退原缓冲后一次发送。
- **文本降级**：`DINGTALK4DSH_PROGRESS_THROTTLE_MS` 默认 `500 → 2000`；新增 `DINGTALK4DSH_PROGRESS_MAX_SUMMARIES`（默认 `6`）限制每任务非终态文本摘要，终态/`needs_attention` 不受限。
- **配置**：新增 `DINGTALK4DSH_CARD_MODE`、`DINGTALK4DSH_CARD_TEMPLATE_ID`、`DINGTALK4DSH_CARD_MAX_CONTENT_CHARS`、`DINGTALK4DSH_CARD_STREAM_INTERVAL_MS` 与 Cordis `dingtalkCard*` 四项；`--check-config` 摘要输出卡片开关/模板/上限（不输出 secret）。
- 依赖保持 SHE packages `v0.1.6-packages.1`（`@she/protocol 0.1.4` / `@she/client 0.1.6`）。
- 验证：`tsc -b` ✓；Vitest **67 files / 705 tests** ✓；去敏快照门禁通过。

## 0.30.2 (2026-12-27)

**飞书话题/普通卡片可靠性修复 + 钉钉过程摘要**

- **飞书话题出站锚点 fail-closed**：
  - 话题目标（`conversation.kind=thread` 或带 `threadId`）缺少 `replyTo.messageId` 时不再静默发到群聊根区，改为抛出 `feishu_reply_anchor_missing` 并输出完整目标诊断；
  - 渲染失败统一附加 `eventId/taskId/connectorId/principalId/conversationKey/conversationId/conversationKind/threadId/replyTo.*` 上下文；
  - 覆盖文本、卡片、状态卡、终态文件与审批卡发送路径。
- **普通卡片目标持久化**：
  - 新增 `SheCardTargetStore`（Memory/File，0600 原子写），持久化 `messageId → RenderTarget`；
  - 卡片重启或 512 条内存缓存淘汰后仍可恢复原话题目标；`renderImmediate` 表单卡片与首次状态卡也纳入记录；
  - 普通卡片点击恢复后校验 `chatId`，目标不可用或 chat 不匹配时拒绝向 SHE 提交群聊级 interaction，仅在点击卡片自身锚点做安全提示。
- **钉钉文本通道过程摘要**：
  - `TaskFoldController` 在 `canUpdateStatus=false` 时按进度签名去重并经 throttle 发送中途摘要，不再等全部 Worker 完成才有反馈；
  - 摘要带任务身份与最近 progress/tool/artifact 步骤；Worker 进度带 `Worker: <sourceAgentId> · ` 归属，最终正文/文件仍遵守 `workerTaskDisplay`；
  - 关闭时仅 flush 待发送计时器，避免重复发送已交付的终态文本。
- **配置**：新增 `FEISHU4DSH_WORKER_TASK_DISPLAY` / `DINGTALK4DSH_WORKER_TASK_DISPLAY`（`summary-only` / `visible`，默认 `summary-only`）。
- 依赖保持 SHE packages `v0.1.6-packages.1`（`@she/protocol 0.1.4` / `@she/client 0.1.6`）。
- 验证：`tsc -b` ✓；Vitest **66 files / 685 tests** ✓；去敏快照门禁通过。

## 0.30.1 (2026-12-25)

**SHE packages v0.1.6 收口 + Task Origin / artifact 身份加固**

- **依赖升级**：`@she/protocol 0.1.3 → 0.1.4`、`@she/client 0.1.5 → 0.1.6`，固定到 SHE
  `v0.1.6-packages.1` GitHub Release tarball；`package.json`、`pnpm-workspace.yaml` overrides、
  `pnpm-lock.yaml`、`compatibility.json`、`docs/COMPATIBILITY.md`、`docs/CONFIG.md` 同步
  URL / SHA-256 / lockfile integrity。
- **协议 helper 启用**：`@she/protocol 0.1.4` 已导出 canonical `TaskTerminalEnvelope`、
  `buildTaskTerminalEnvelope()`、`taskTerminalMessageText()`、标题/状态词 helper；
  `src/integrations/she/task-terminal.ts` 运行时委托公开 helper（保留同格式 fallback 以兼容旧包混装），
  `GatewayMessageResult.conversationKey` 与任务身份字段成为 pinned 类型；新增真实协议 helper 门禁。
- **任务路由加固（R86，随本版首次发布）**：精确 `taskTargets[taskId]` 与事件 Task Origin
  `conversationKey` 冲突时 fail-closed（`route_conflict` + 完整诊断）；无 `connectorId` 时
  `conversationKey` 仅在全局唯一命中，多命中按 `ambiguous_conversation` 拒绝；task/approval 诊断补
  `connectorId`/`principalId`；`verbose` 模式终态使用 canonical header，Worker 默认 `summary-only`、
  visible 时带 `Worker:` 归属。
- **artifact 身份/Origin 回归（R87）**：SHE `artifact.created` 已透传完整任务身份、hard scope 与
  Task Origin；新增 2 条 artifact-first 回归，确保 Worker 即使首事件是 artifact 也能被识别并路由到
  创建窗口，后续终态仍按 `summary-only` 抑制。
- 验证：`tsc -b` ✓；Vitest **64 files / 673 tests** ✓；去敏快照门禁（凭据/悬空引用、boot-smoke、
  快照内 typecheck/test/build）通过。

## 0.30.0 (2026-12-24)

**SHE 协同：A2 任务目标路由 + E1/E2 任务身份、终态信封与 Worker 子任务收口**

- **SHE 协同核实**：核对 SHE `feat/phase1-p0-runtime-hardening` 的协议字段、任务身份持久化、
  Gateway 事件映射、任务树授权、`task.report` 紧凑指针与 `conversationKey` 回执；契约一致后
  将需求单与实现记录复制入仓。
- **A2 目标路由（`src/integrations/she/runtime.ts`）**：
  - `taskTargets` → `conversationTargets[connectorId, conversationKey]` → `parentTaskId/rootTaskId`
    任务树继承 → 同 connector 唯一无冲突 `topicId` 兼容回退；
  - `topicTargets` 改为多窗口集合，后写不覆盖先写；同 topic 多窗口 fail-closed 并报含
    `eventId/taskId/topicId/parentTaskId/rootTaskId/conversationKey` 的诊断；
  - `accepted=false` 回执不写映射；PWA/后台无 `connectorId` 事件不做 topic 回退；
  - task 与 approval 共用解析器；事件先到缓冲，回执/父事件到达后 flush，重放去重；
  - 新增 `targetForConversation(connectorId, conversationKey)` 与多窗口 topic 歧义诊断测试。
- **E1 任务身份与终态信封**：
  - `TaskFoldState` schema 1 加法保存 `title/seq/parentTaskId/rootTaskId/sourceAgentId/sourceAgentRole/resultPath/connectorId/principalId/conversationKey`，`topicId` 可选；旧状态文件兼容；
  - `interaction.requested` / `approval.requested` 的 UI `title` 不覆盖任务标题；
  - 终态正文优先使用 SHE `terminalEnvelope`，缺失时构造同格式信封：
    `任务已完成 · 任务编号 #<seq> · task <taskId> · <title>`（失败/取消/中断/等待补充信息替换状态词）；
  - header 幂等；同 taskId 的 `[task <id> · <title>]` 指针与 `result:` 路径原样保留不重复身份。
- **E2 状态卡与 Worker 子任务**：
  - 状态卡标题 `任务编号 #<seq|taskRef|后8位> · <title> · <状态词>`；正文展示完整 taskId、标题、
    Parent/Root/Result path；状态卡更新失败 fallback 文本同口径；
  - Worker 子任务默认 `summary-only`：仅更新状态卡，不发送 standalone 最终正文/最终 artifact；
    显式 `workerTaskDisplay: 'visible'` 时加 `Worker: <sourceAgentId> · ` 归属；
  - 终态正文 / final artifact / 同 `eventId` 重放保持持久化幂等；Feishu + DingTalk 共享受益。
- **依赖说明**：SHE 工作树协议源码已含新字段但尚未发布新 packages release；本轮 `@she/protocol 0.1.3`
  / `@she/client 0.1.5` pin 暂保持 `v0.1.5-packages.1`，runtime 结构化读取加法字段，
  `task-terminal.ts` 在升级包后自动委托公开 helper；SHE 发包后再同步 lockfile/SHA/矩阵。
- 验证：`tsc -b` ✓；Vitest **64 files / 662 tests** ✓。

## 0.29.0 (2026-12-21)

**入站附件发布收口 + 钉钉入站文件/图片接入**

- **SHE 发布收口（F4D-REL-01..04）**：
  - `@she/client` 升级到 `0.1.5`、`@she/protocol` 重新固定到同一发布集的 `0.1.3` tarball（`v0.1.5-packages.1`，记录 SHA-256 与 lockfile integrity）；
  - 新增真实包门禁：直接导入依赖中的真实 `SheClient`，确认 `uploadAttachment` 存在，并通过 fake SHE UDS 完成 zip 上传 → `AttachmentRef` → `/v1/messages` 占位符文本 + 附件透传；
  - `package.json` / `compatibility.json` / 发布文档同步到 connector `0.29.0`，`/v1/attachments` 进入 required APIs；
  - 共享文件名归一化同时替换 `<>:"|?*` 为 `_`，与 SHE/broker 物化口径一致。
- **钉钉入站附件（复用共享管线）**：
  - `normalizeDingTalkRobotMessage()` 支持 `file` / `picture` / `audio` / `video` / `richText` 回调，归一化出 `<file key=.../>`、`![image](...)` 等占位文本与 `resources`；
  - `DingTalkFileApi.downloadMessageFile()` 通过 `POST /v1.0/robot/messageFiles/download` 获取签名下载 URL，强制 HTTPS + 下载域名白名单 + `robotCode`，流式读取并按 `maxBytes` 截断；签名 URL 不进入日志/错误文案；
  - 入站 spool 持久化 `resources`；SHE gateway 用共享限额/文件名/mediaType/下载→上传管线调用 `SheIntegrationRuntime.uploadAttachment()`，失败向原会话明确报错且不提交占位符消息；
  - DSH `DingTalkDshPort` 透传 `resources` 并实现 `downloadResource()`（按 messageId 关联 `robotCode`、受 `maxReceiveFileBytes` 限制）；
  - DingTalk adapter 在 transport 支持下载时声明 `file.inbound` + `image.inbound`；仍不声明卡片/审批/图片出站等未实现能力；
  - 新增配置：`DINGTALK4DSH_MAX_INBOUND_ATTACHMENT_BYTES`（10 MiB）、`DINGTALK4DSH_MAX_INBOUND_ATTACHMENT_TOTAL_BYTES`（20 MiB）、`DINGTALK4DSH_MAX_INBOUND_ATTACHMENTS`（10）、`DINGTALK_ALLOWED_DOWNLOAD_HOSTS`（默认 `dingtalk.com,aliyuncs.com,alicdn.com`）。
- **已知限制**：多附件上传中途失败时，SHE 尚无 `/v1/attachments` 删除 API，前序已上传字节可能成为无引用孤儿（不会提交半截消息，待 SHE TTL/清理任务处理）；DingTalk 入站媒体需真实租户开启机器人文件下载权限并联调。
- 验证：`tsc -b` ✓；Vitest **61 files / 632 tests** ✓。

## 0.28.1 (2026-12-15)

**dsh 0.3 真机复核修复：补丁层代际 `!!js` 门禁失效（R81）**

- **根因**：v0.28.0 把 list-agents 的代际判定写成 insert 行上的 `disabled: !!js`，但 cordis 4.2 下
  每个 Context（含 `ctx.root`）都是代理——未声明名的 SET 抛 `cannot set property "…" without provide`、
  GET 抛 `… without inject`，插件无法向 Loader 求值条目选项所用的 entry ctx 发布属性；同级条目又并发挂载。
  真机每次启动出现 `could not publish dshVersion=…` + `warning: 1 entry did not activate` +
  `disabled expression failed`，门禁从未生效（安全语义仍 fail-closed，但设计意图落空且污染日志）。
- **修复**：`cordis.patch.yml` 撤掉自有 insert 行与全部 `!!js` 表达式，恢复 v0.27.3 的**单条静态同名 disable**
  （0.2.x disable 落地→工具不可用；0.3 落空→仅一条已知告警，且上游本就删除该行与该子路径）。
  净行为与 v0.27.3 一致，两代均无抛错。
- `src/runtime.ts`：`publishDshVersion()` 改为「能写则写、写不进静默」，解析 `ctx.root` 失败时退回自身 ctx，
  并以读回校验判定成功；新增 `patchStaticDisableIds()`，`listAgentsRowDisabledFor/MountsFor/RegisteredFor`
  改为按补丁实际形态回答（当前恒为不挂载）；`classifyDshGeneration()` / `hostExportsListAgents()` 保留供 TS 侧使用。
- **新发布门禁**：`scripts/boot-smoke.sh` 用已安装宿主自身的 `composeEntries` 复现真实组合，断言①无会抛错的
  代际表达式、②无可挂载的 `list_agents` 行、③`not found` 类告警 ≤1；已并入 `scripts/publish-snapshot.sh check`。
- 测试：`dsh-plugin-compat` 增加 cordis 4.2 代理语义回归（fiber ctx 上 publish 不抛错、不告警）与真实 composer
  三态断言；`host-contract` 改为断言静态 disable + 无门控表达式。本机 0.2.1 与 0.3.0-rc.2 包树各
  **57 files / 579 tests** ✓；`boot-smoke` 对 0.2.1-rc.2（零告警）与 0.3.0-rc.2（仅一条已知告警）均通过。
- 文档：`docs/COMPATIBILITY.md` §7.1 改写为修复后的真实机制、§7.2 能力表更新；`docs/TROUBLESHOOTING.md` §11
  （主本+去敏桩）补充「不要改回 `!!js` 门」的原因与排查命令；开发指引与架构文档同步该口径。

## 0.28.0 (2026-12-15)

**dsh 0.3.0-rc.2 前瞻适配 + 发布前收口（本机宿主仍为 0.2.1-rc.2）**

- 模型选择双代适配：dsh 0.3 检测到 `agent.model.current()/select()` 时，`/model` 与 `/model effort`
  直接写入 Agent 自有选择，不再注册会被 0.3 固定路由校验拒绝的 `agent/request` 覆盖；0.2.1 继续走本地瀑布。
  宿主拒绝写入时回滚 pin 并按失败回执，`/status` 优先显示 Agent 记录的下一步选择（pre-turn pending 不再误标默认）。
- 实时流式适配：消费 `agent/assistant-stream` 帧渲染正文/思考增量，并与 `session/event` 共用串行队列；
  旧 `assistant/chunk` 仅保留为历史日志/夹具兼容。实时 usage 帧不再累加，避免与 `assistant/message.usage` 双计。
- bundle patch / preset 对账：`tool-subagent` 同带 `modelSelectionSettings`（0.2.1）与
  `modelSelection`/`modelDiscovery`（0.3），清理两代均不支持的 `backgroundMode`。
- **R80 A1（0.2.1 回归修复）**：恢复 host 层 `tool-subagent-list-agents` 的无条件 disable（并声明本包插件名），
  `list_agents` 重新不会泄漏进任何会话（含 `minimal`）；另加一条代际条件 insert
  `feishu4dsh-tool-subagent-list-agents`，其 `!!js` 同时读 `ctx.dshVersion` 与
  `ctx.listAgentsPluginAvailable`——≤0.2 与未知宿主一律不挂载，≥0.3 仅在宿主 manifest 确实导出
  `./list-agents` 时挂载（dsh 0.3.0-rc.2 已删除该导出，故仍不挂载；未来恢复则自动补回能力，无需改 bundle）。
  代价是 0.3 组合保留**一条**已知告警 `patch: entry "tool-subagent-list-agents" not found`
  （disable 落空，与历史上 `tool-ralph` 同类：不影响启动、组合结果与工具面），口径见
  `docs/COMPATIBILITY.md` §7.1 与 `docs/TROUBLESHOOTING.md` §11。
- 宿主代际探测：`runtime.apply()` 把 dsh 版本与该版本宿主的 `list-agents` 导出能力两键写入根上下文
  （`detectDshVersion`：`$FEISHU4DSH_DSH_VERSION` → profile 依赖图 → 本包依赖图 → 全局安装位置；
  `hostExportsListAgents` 只认与所报版本同一份宿主 manifest，可用 `$FEISHU4DSH_LIST_AGENTS_AVAILABLE` 覆盖）；
  非 semver 值拒绝并提示，任一解析失败时代际表达式走 fail-closed 分支并提示一次。
- 契约门禁：`host-contract` 支持 0.3 `dsh-session` 类型布局并校验 Agent model / assistant-stream /
  list-agents 成对条目；`dsh-plugin-compat` 校验 patch 中每个 `@deepseek-ai/*` 包/子路径可在真实宿主解析
  （0.3 上被禁的 `…/list-agents` 作为代际例外显式放行），并用**真实宿主** `applyEntryPatches`
  断言 disable / name-mismatch / missing-target 三种语义。
- **SHE 协同检查（2026-12-15 dsh 0.3.0-rc.2 升级 / dsh-web 下线）**：确认本轮 SHE 变更不改
  `gateway.v1`、`@she/protocol 0.1.3`、`@she/client 0.1.4` 与 connector 公开契约——**无需改 adapter 代码、
  无需为本次升级发版**；离线回归 11 files / 58 tests 通过。核查结论与待联调清单写入
  `docs/COMPATIBILITY.md` §5（F1–F5）。顺带把源码注释里指向宿主入口的措辞中性化（不再以
  `dsh-web` 作为 runtime 名称出现）；文档中保留的 `dsh-web-app` 均指 dsh 官方 bundle 包名，与被下线的服务无关。
- 版本：`0.27.3 → 0.28.0`（双代模型路由 + 实时流式属行为增强）；已发布：origin/main `383606f`、tag `connector-v0.28.0`，
  `compatibility.json` 兼容矩阵新增 0.28.0 行并把 0.27.3 标为 superseded。
- 验证：`tsc -b` ✓；本机 0.2.1 与 0.3.0-rc.2 包树各 **57 files / 579 tests** ✓；
  0.2.1 `--dump-config` 零告警、0.3 仅上述一条已知告警。本机全局 dsh 与 `~/feishu4dsh` 部署副本未改动，
  0.3 真机回归待宿主机升级后执行。

## 0.27.3 (2026-12-11)

**修复 connector release 打包缺陷**

- 修复发布 tarball 缺少 `lib/`：新增 `.npmignore`，避免 `.gitignore` 中的 `lib/`
  规则被 npm 继承；新增 `scripts/pack-connector-release.sh`，强制先构建再打包；
- 修复 checksum 文件使用临时绝对路径：`SHA256SUMS-feishu4dsh-0.27.3.txt` 只记录
  `feishu4dsh-0.27.3.tgz` basename；
- 发布包校验：必须存在 `lib/index.js`、`lib/gateway/main.js`、`lib/platforms/dingtalk/main.js`；
- 撤回 `0.27.2` release asset，使用 `connector-v0.27.3` 替代；
- 验证：`tsc -b` ✓，Vitest **57 files / 552 tests** ✓，tarball 内 `lib/` 文件数与入口校验 ✓。

## 0.27.2 (2026-12-10)

**合并发布：SHE 审批接入 + DingTalk 0.26.2/0.26.3 可靠性成果**

- 保留并发布 0.27.0/0.27.1 的 SHE 审批事件、卡片、resolve/cancel、HMAC actor 与
  SHE 正式 packages 0.1.4 接入；
- 合并已发布到远端的 DingTalk 0.26.2/0.26.3 成果：入站 spool/ACK、同会话 FIFO、
  sessionWebhook TTL/重试/分片、OpenAPI 文件发送、md→docx、Node HTTPS + curl 回退；
- 修复发布快照必须保留远端已有 DingTalk 能力的问题，避免 v0.27 快照回退 0.26.3；
- 验证：`tsc -b` ✓，Vitest **57 files / 552 tests** ✓。
- 依赖：`@she/protocol 0.1.3` / `@she/client 0.1.4`；新增 `compatibility.json`、
  `docs/COMPATIBILITY.md` 与独立 connector release tag `connector-v0.27.2`。

## 0.27.1 (2026-12-10)

**SHE 正式 packages 0.1.4 接入与审批类型收敛**

- `@she/protocol` 升级到 **0.1.3**、`@she/client` 升级到 **0.1.4**，来源为 SHE
  正式 Release `v0.1.4-packages.1`；
- `approval-types.ts` 从自维护 wire schema 收敛为 `@she/protocol` 类型 re-export，
  仅保留 connector 必需的运行时校验、terminal/status 排序；
- `approval-client.ts` 从手写 UDS HTTP/HMAC 迁移到 `@she/client` 的
  `approval()` / `resolveApproval()` / `cancelApproval()` 与 signed actor auth，
  保留 0600/0400 secret-file fail-closed 边界；
- 事件泵与卡片直接消费公开 `GatewayApprovalEvent` / canonical fixture；
- 兼容新版 protocol 的 task event 列表（`approval.resolved` 作为 immediate event，
  不再被 task fold 当作未知事件）；
- 验证：`tsc -b` ✓，审批提交树 Vitest **52 files / 520 tests** ✓；
  当前含未提交 DingTalk 改动的合并工作区为 **56 files / 547 tests**。

## 0.27.0 (2026-12-10)

**SHE 审批事件与飞书审批卡片接入**

- SHE 事件泵新增顶层 `type: "approval"` 事件，消费 `approval.requested/evaluated/
  resolved/cancelled/expired/reply_failed`，并推进共享 durable cursor；
- 新增 permission / task_execution 两类飞书审批卡；只展示 canonical once-scope
  的 approve/reject option，terminal 与提交中禁用按钮，`reply_failed` 明确失败；
- 新增审批动作客户端：调用 `/v1/approvals/:id/resolve|cancel`，冲突时 GET 最新
  approval 刷新原卡；支持 `SHE_APPROVAL_ACTOR_SECRET_FILE` HMAC actor 断言并 fail closed；
- `approvalId → Feishu target/messageId` 映射持久化到
  `FEISHU4DSH_TASK_STATE_DIR/approvals/`，重启后仍可更新/点击原卡；
- 事件先到与 message result 先到均支持 target 关联；无关联 target 只记录 warning；
- 新增审批卡片/客户端/runtime/持久化/ACL/重启恢复回归。
- 依赖边界：SHE control plane 需提供顶层 `type: "approval"` 事件与
  `/v1/approvals/:id/resolve|cancel`；当前发布版 `@she/protocol@0.1.2` /
  `@she/client@0.1.3` 尚未导出 approval 类型，connector 暂以 additive 结构镜像兼容，
  SHE 发布新包后再收敛为 re-export。
- 验证：`tsc -b` ✓，审批提交树 Vitest **52 files / 519 tests** ✓；当前含未提交 DingTalk 改动的合并工作区为 **56 files / 546 tests**。

## 0.26.3 (2026-12-04)

**DingTalk 可靠性、文件发送与回复网络加固**

- 入站可靠性：标准化消息先写入 0600 原子 spool，再 ACK；SHE/DSH 成功接收后删除，
  重启时恢复未完成消息；崩溃不再静默丢消息。
- 同会话 FIFO：同一 conversation 严格串行，不同 conversation 可并发；发送路径同样按
  会话串行并节流。
- sessionWebhook registry：入站生成稳定 `replyTargetId`，按 message/conversation 解析；
  默认 90 分钟保守 TTL，过期返回稳定 `dingtalk_session_webhook_expired`。
- webhook 安全：URL 只允许 HTTPS 可信 host（默认 `oapi.dingtalk.com`），错误信息不输出
  webhook 原文；成功发送清空旧错误。
- 发送可靠性：有限重试、429/5xx/网络错误分类、空/畸形响应失败、长文本按代码围栏安全分片。
- 文件发送：实现企业机器人媒体上传与群聊/单聊 `sampleFile` 发送；Markdown 报告本地转为
  DOCX；仅在 artifact reader 与发送能力可用时声明 `file.outbound`，失败时文字降级。
- 状态修正：启动失败/SHE unavailable 显示 `process.state=failed`，adapterId 固定
  `dingtalk4dsh`，DSH raw 移除 replyWebhook 并限制流式缓冲。
- 回复网络加固：文本 webhook POST 使用 Node HTTPS，失败自动回退系统 curl；curl 配置通过
  stdin 传入；网络错误展开 code/errno/syscall/hostname/address/port 与嵌套 cause；
  回复失败标记为传输错误而非 `SHE error`。
- 验证：tsc 通过，Vitest 52 files / 529 tests 通过。

## 0.26.2 (2026-12-04)

**DingTalk 回复网络错误诊断**

- 文本 sessionWebhook 回复改用 Node `https.request`，失败回退系统 `curl`；
- 网络错误展开嵌套 `cause`，回复失败不再误标为 `SHE error`；
- curl 配置通过 stdin 传入，webhook URL / access token 不进入进程 argv。

## 0.26.1 (2026-12-04)

**SHE client 0.1.3 升级**

- `@she/client` 从 0.1.2 升级到 **0.1.3**：
  - NDJSON 事件流不再继承普通 HTTP 请求的 30 秒总超时；
  - 长连接只由调用方 AbortSignal 控制，避免约 30 秒一次的 `aborted` 重连日志；
- `@she/protocol` 改用正式 Release tarball **0.1.2**；
- 依赖来源切换为 SHE 正式 packages Release `v0.1.3-packages.1`，移除本地 vendor 依赖；
- 现有 TaskFold/SHE gateway 代码无需接口改动，兼容性测试通过；
- 验证：`tsc -b` ✓，Vitest **48 files / 500 tests** ✓。

## 0.26.0 (2026-12-03)

**DingTalk SHE 任务进度折叠**

- 复用 Feishu 的 `TaskFoldState` / `TaskFoldController` / 持久化与事件幂等核心；
- 新增 `TaskFoldRenderer.canUpdateStatus`：DingTalk 首期文本能力不更新状态消息，
  只在终态发送一条紧凑状态摘要；Feishu 保持可更新状态卡；
- DingTalk adapter 新增 `renderTaskProgress` 文本 fallback；
- DingTalk connector 接入 `FileSheEventCursorStore` + `FileTaskFoldStore`；
- DingTalk 增加 `DINGTALK4DSH_PROGRESS_MODE` / `DINGTALK4DSH_PROGRESS_HISTORY_LIMIT`
  / `DINGTALK4DSH_PROGRESS_THROTTLE_MS` / `DINGTALK4DSH_TASK_STATE_DIR`；
- 一次正常任务最多发送：终态状态摘要一次、最终正文一次；中间 accepted/progress/tool
  不再逐条发消息；final artifact 在 DingTalk 无文件能力时明确降级；
- 为后续 WeChat/WeCom 复用同一 TaskFold core + 平台 renderer 留出边界。
- 验证：`tsc -b` ✓，Vitest **48 files / 500 tests** ✓。

## 0.25.0 (2026-12-03)

**SHE 任务进度折叠与回复目标**

- 升级 `@she/protocol` 到 0.1.2（本地 vendor tarball，待 SHE 正式 Release 后切换 URL）。
- 新增 `TaskFoldState` / `TaskFoldController`：按 `taskId` 聚合任务，`sequence` 排序、
  `eventId` 去重，未知 task 事件继续短期 buffer。
- 新增飞书任务状态卡：当前状态/阶段/耗时/错误可见，accepted/progress/tool/reasoning/
  非 final artifact 进折叠历史；同一任务只创建一张状态卡并 patch 更新。
- 最终正文按 SHE 冻结优先级处理：`agent.delta(text)` 聚合优先，`summary` 仅卡片收口，
  无正文时兜底；最终正文只发送一次。
- `task.failed.outcome` 映射 failed/cancelled/interrupted/needs_attention；
  `needs_attention` 保留非终态并继续接收后续 progress。
- `artifact.created` 支持 `kind/caption/final`：仅 final artifact 自动发送文件，
  非 final 进入状态卡；按 sequence 发送并按 artifact.id 持久化幂等。
- 新增 `FEISHU4DSH_PROGRESS_MODE=collapse|compact|verbose`、
  `FEISHU4DSH_PROGRESS_HISTORY_LIMIT`、`FEISHU4DSH_PROGRESS_THROTTLE_MS`、
  `FEISHU4DSH_TASK_STATE_DIR`；默认 collapse。
- TaskFoldState 与 SHE event cursor 持久化，重放/重启不重复创建卡片或重复发正文/文件。
- 验证：`tsc -b` ✓，Vitest **47 files / 497 tests** ✓。

## 0.24.2 (2026-12-03)

**dsh 插件兼容性加固**

- 全库审计 v0.21.1（本机运行版）→ v0.24.2：飞书 DSH 主路径的入口、配置、bridge、
  会话/工作区/模型/卡片/文件路径保持兼容；共有配置键值逐项一致。
- `@she/client`、`@she/protocol`、`dingtalk-stream` 移到 `optionalDependencies`：
  DSH 飞书插件即使这些可选依赖下载失败也可安装和启动；SHE/DingTalk 功能按需安装。
- 新增 `tests/dsh-plugin-compat.spec.ts`：插件公开入口、legacy profile 配置、
  默认 Feishu ChannelPort、依赖隔离和 runtime 根路径静态门禁。
- 隔离 smoke：移除 `@she/*` 与 `dingtalk-stream` 后插件根模块仍可 import；
  临时 DSH_HOME 使用真实 profile 跑 `--dump-config` 通过。
- 文档：内部兼容性审计记录已归档（不随发布快照）。
- 验证：`tsc -b` ✓，Vitest **44 files / 480 tests** ✓。

## 0.24.1 (2026-12-03)

**SHE 多 Connector 契约对齐补丁**

- 入站事件新增顶层 `replyTarget`（Feishu: chat/message/thread；DingTalk:
  conversation/message），同时写入 `extensions.connector.replyTarget`；
  不包含 DingTalk sessionWebhook 原文。
- DingTalk `--doctor-json` 增加 `dingtalk_sdk` 检查；SDK 缺失时返回稳定错误
  `dingtalk_sdk_missing`，不再等到启动阶段才发现。
- 钉钉 connector 继续以 SHE 文本闭环为当前重点；dingtalk4dsh DSH parity 暂缓，
  不在本轮扩大卡片/文件/审批范围。
- 验证：`tsc -b` ✓，Vitest **43 files / 476 tests** ✓。

## 0.24.0 (2026-12-03)

**多 Connector 基础 + 钉钉 DSH/SHE 双向复用**

- 新增 `src/connector/**` 平台中立契约：`ConnectorIdentity`、`ConnectorEventMeta`、
  统一 capability 集（含 `image.inbound` / `image.outbound`）和有界事件去重核心。
- 入站事件新增顶层 `schema/connectorId/channel/eventId/eventType/occurredAt/capabilities`，
  并同步到 `extensions.connector` 兼容旧 SHE；多 App 用 `connectorId + channel` 隔离。
- Feishu 与 DingTalk 均支持稳定 `connectorId` / `instanceLabel`；状态新增
  `connectorInfo`、`platform.lastEventAt`、`reconnecting`、`startupFailure`、
  `she.connected` / `she.lastHelloAt` 等 additive 字段。
- DingTalk 新增 DSH backend（`DingTalkDshPort`）：Stream Mode 文本入站映射为
  dsh `NormalizedMessage`，DSH 文本输出回落为钉钉单条消息；平台配置支持
  `channel: dingtalk`，飞书默认路径不变。
- DingTalk 新增 headless CLI / env 文件 / doctor / status-json、启动失败状态保留、
  ACL/mention/reject 与 sessionWebhook 回复路径；`sessionWebhook` 不离开 connector 进程。
- 抽取共享 `platforms/env-file` 与 `platforms/redaction`；钉钉与飞书共用 0600 env、
  secret 值脱敏和状态 server。
- 文档：README / CONFIG / ARCHITECTURE / TROUBLESHOOTING 与多 Connector 规划/实施记录。
- 验证：`tsc -b` ✓，Vitest **43 files / 475 tests** ✓。

## Unreleased (2026-11-27)

**R72：feishu4dsh 唯一飞书 gateway + SHE standalone 直连模式**

- 新增 standalone `feishu4dsh-gateway`：一个飞书 App 只绑定一个后端，SHE 模式下
  普通消息直接进入 SHE，不再要求 `/she` 前缀；斜杠输入原文透传为通用 command。
- 新增 `src/gateway/**`：SHE gateway 生命周期、普通消息/命令/卡片交互映射、
  RenderIntent 渲染、SHE 事件流、artifact 文件发送、群聊审批与 loopback health。
- 抽取可复用 `channel-core` 边界：`FeishuTransportConfig` 从 dsh `ResolvedConfig`
  解耦，`src/channel/core.ts` + `src/channel/index.ts` 可脱离 dsh 使用。
- 依赖收口到 SHE `v0.1.1-packages.1`：`@she/protocol` 0.1.1、`@she/client` 0.1.2；
  接入 `artifacts()` / `downloadArtifact()` 与原生 `client.message()`；`file` intent
  与 `artifact.created` 可发送真实文件，群聊仍走 feishu4dsh 审批卡和大小限制。
- 清理 dsh 插件里的 `/she` 产品入口、SHE 配置命名空间与 bridge 卡片回调分流；
  dsh 模式回归不变，普通用户不再看到 SHE 命令。
- 新增 direct-message 客户端兼容层 `POST /v1/messages`；SHE 侧已实现端点并返回
  `taskId/topicId`，feishu4dsh 将其关联回原 RenderTarget，普通消息后续 task/
  artifact 可回到原飞书会话。
- 删除 `SheGatewayMessageResult` 本地镜像与手写 `/v1/messages` 层，统一使用
  `@she/protocol@0.1.1` 的 `GatewayMessageResult` 与原生 `client.message()`；
  runtime 仍对回执做轻量校验，畸形/旧回执不伪造 accepted 或错误关联。
- 验证：`pnpm typecheck` ✓，Vitest **28 files / 427 tests** ✓，`pnpm build` ✓。

## 0.23.1 (2026-11-25)

**SHE 移除后功能对账与发布加固**

- 新增 `pnpm clean`，并让 `pnpm build` 先清理 `lib/tsconfig.tsbuildinfo`，避免增量构建残留已删除的 SHE 产物。
- 发布快照构建前清理 `lib/` 与 tsbuildinfo，确保快照测试与 npm 打包不会带入历史编译文件。
- channel-only 安装器补回 systemd 实际 `FragmentPath` 核对：发现由其他路径加载时 `--check` 报错、`--enable` 拒绝静默覆盖。
- `/info` 保持 channel-only，回归测试改为版本通配，避免下次发版因硬编码版本号误报。
- 与 v0.22.0 对账：核心 `adapter/acl/cards/files/host/sessions/workspaces/model-selection/session-* /util` 未改动；Config/BridgeHooks/Strings 仅删除 SHE 字段，新增 `cardActionFailed` 与 `infoChannelBody`；频道命令仅移除 `/she`。
- 验证：`pnpm install --frozen-lockfile` ✓，`tsc` ✓，Vitest **377/377** ✓，`pnpm build` ✓，构建产物无 `secretary`/`she` 目录。

## 0.23.0 (2026-11-25)

**破坏性边界变更：移除 SHE 业务，回归飞书 ↔ dsh 通道**

- 移除 `/she` 命令、SHE control-plane 接入、`src/secretary/`、`src/integrations/she/` 与 `@she/*` 依赖。
- 移除 `secretary*` / `she*` 配置、SHE 运行时装配、sandbox wizard、broker/sandbox 脚本与 service 示例。
- 删除 SHE 专项测试、文档与公开入口；SHE 改由独立项目 `2611she` 维护。
- `/info` 收敛为只读通道信息：插件版本、传输模式、当前工作区及 `dsh-feishu4dsh.service` 的状态/日志命令。
- `install-user-services.sh` 收敛为只管理 `dsh-feishu4dsh.service`，不再管理 broker。
- 保留飞书通道、dsh 会话/工作区/模型工具、卡片、文件审批、ACL、`/compact` 等全部通道能力。
- 验证：`tsc` ✓，Vitest **377/377**。

## 0.22.0 (2026-11-25)

**SHE 独立控制面薄接入（实验，默认关闭）**

- 新增 `she` 配置命名空间：`enabled` / `socketPath` / `tokenFile` / `timeoutMs`；默认 `enabled: false`，旧 `secretary*` `/she` 与普通飞书聊天完全保留。
- 新增 `src/integrations/she/`：config、client、gateway 映射、command 透传、RenderIntent renderer、NDJSON 事件泵、Feishu GatewayAdapter 等价实现与 runtime。
- 支持 health/hello、capability/协议协商、token 0600 校验、结构化不可用错误。
- 支持 RenderIntent → 文本/Markdown/交互卡片/原生表单/文件意图；表单 submit 与卡片按钮回调可回填 gateway.v1 interaction values，并保留线程内原 conversation。
- 事件泵支持 cursor 持久化原语、重复抑制、指数退避、`cursor_expired → /v1/snapshot` 恢复、task accepted/progress/completed/failed/artifact 里程碑。
- 新增默认关闭的 dsh 双轨开关：`she.enabled: true` 时 `/she` 走独立控制面；不可达时明确报错，不影响普通聊天。
- 依赖通过 SHE GitHub Release `v0.1.0-packages.1` tarball + pnpm overrides 锁定；正式 npm registry 发布后再切回 semver。
- 已知限制：`file` RenderIntent 目前等待 SHE 公开 artifact bytes API；cursor 文件 store 尚未配置化启用；旧 `src/secretary/` 仍保留。
- 验证：`tsc` ✓，Vitest **469/469**。

## 0.21.1 (2026-11-24)

**R70-a：dsh 与 broker 用户级服务一键安装**

- 新增 `scripts/install-user-services.sh`：
  - `--dry-run` 打印两个 user unit 与 systemctl 命令；
  - `--check` 只读核对 unit、systemd enabled/active、env 文件权限与 key、broker socket health；
  - `--enable` 写入 `~/.config/systemd/user/`、daemon-reload、enable --now，并对 broker 做 socket health check；
  - `--uninstall` 停用/删除 unit，保留 broker registry 与 sandbox 数据；
  - `--only channel|broker` 支持独立管理两个服务；
  - 所有模式先发现 `XDG_CONFIG_HOME` 与 systemd 实际 `FragmentPath`；已有不同 unit 或从其他路径加载时拒绝静默覆盖/遮蔽，需显式 `--replace` 并保留备份。
- 统一安装：
  - `dsh-feishu4dsh.service`
  - `feishu4dsh-sandbox-broker.service`
- 非 root；专用 sandbox 账户需以目标用户执行；文档明确当前 broker client 只支持同 Unix 账户布局。
- 补齐 installer/broker/onboarding/preflight/rootless/deploy 的 `--help`、注释与 docstring；更正 onboarding 中“broker 未实现”的过期说明。
- 新增 `pnpm services:install` / `pnpm services:check` 包装命令。
- 新增只读 `/info`：报告两个 user unit 的实际位置/enabled/active/linger，展示安装器路径、部署机 check/enable 命令、systemctl 加载/重启命令和宿主机 busctl 重启命令；不自动安装或重启。
- README/SECRETARY 与测试清单更新；全量测试 434/434。

## 0.21.0 (2026-11-24)

**R69：Sandbox Broker 与 sandbox 管理 MVP**

- 新增宿主侧 Unix-socket broker：`sandbox-broker.sh serve`；不监听 TCP/LAN。
- 新增固定 registry `~/.local/share/feishu4dsh/broker/registry.json` 与 0600 socket/audit。
- 新增 sandbox 命名：固定 `sbx-` 前缀；空 suffix 自动 `sbx-0001` 递增；用户可通过 `/she sandbox build --suffix` 或 onboarding 输入 suffix。
- `SandboxSpec` 新增 `role`、`mailbox.allowedCallers/allowedTargets` 与 `inbox`/`outbox` 固定路径；创建脚本挂载 `/inbox:ro`、`/outbox:rw`。
- 新增 broker API：main actor、list/info/stats、start/stop/restart/destroy、message inbox routing、next-name、descriptor 注册。
- 新增 `/she sandbox list|info|stats|start|stop|restart|destroy`（broker hook）。
- 通过 feishu4dsh 启动的 broker 默认登记 `main:<host>:<user>` 控制面 actor。
- 消息路由只允许 main/白名单 sender；fromOutbox 只允许源 sandbox outbox；拒绝绝对路径/`..`/symlink 逃逸。
- 新增 broker 单测（registry、生命周期、消息路由、Unix socket）与 sandbox inbox/outbox 回归；全量 427/427。

## 0.20.2 (2026-11-24)

**R66：开发环境检测与 pnpm 非 root 安装**

- 新增 `scripts/bootstrap-dev-env.sh`：
  - `--check` 只读检测 Node/pnpm/npm/corepack/node_modules/lib；
  - `--install-pnpm` 优先 corepack，必要时用户级 npm prefix 安装 pnpm；不使用 sudo。
- 不自动安装 Node/Docker/agent，不创建容器，不读取密钥。
- README/onboarding 测试清单补充首次 clone 的前置检查步骤。
- 新增局域网只读 artifact share 设计稿，明确其定位是“最小仓库/产物分发”，不替代可写 `/srv` 共享卷。
- 全量测试 422/422。

## 0.20.1 (2026-11-24)

**R65-a：onboarding 与安装包文档命令逐行说明**

- 安装包内 `README.md` 的执行顺序改成每条命令前带说明注释，并区分当前用户 / 专用账户路径。
- 终端 onboarding 生成的 `README.md` 新增“终端交互时你会看到什么”和“命令逐行说明”；每条命令前都有注释。
- 交互 CLI 增加每个目标/Agent 选项的 detail 说明、工具包说明、生成前摘要与“只生成不执行”提醒。
- 新增本轮真机测试清单文档，所有测试命令均有注释/说明。
- 全量测试 422/422。

## 0.20.0 (2026-11-23)

**R65：终端 sandbox onboarding**

- 新增 `pnpm sandbox:onboard`：首次 clone 后交互式介绍 sandbox/agent 管理模型，探测 Docker/rootless/目标账户，生成可审查的 onboarding kit。
- 生成固定目录 `~/.local/share/feishu4dsh/onboarding/<timestamp>-<sandbox>/`：README、manifest、preflight、root bootstrap、target-user rootless init、create/verify/destroy wrapper、完整 sandbox package 与 tools。
- 严格拆分权限：`10-bootstrap-host-root.sh` 唯一 root 脚本；`00/20/30/40/90` 非 root，必须由目标用户执行；不自动 sudo、不自动创建容器、不写密钥。
- 终端 CLI 支持交互模式与 `--yes` 非交互模式；支持 target/name/agent/image/tools/output 参数。
- 增加 `scripts/sandbox-rootless-init.sh`，rootless Docker 初始化与 hello-world 自检独立于 root bootstrap。
- `sandbox-bootstrap-host.sh` 新增 `--no-rootless-init`，用于 onboarding 的 root/rootless 两段式执行。
- 当前用户模式明确警告：用户仍可删除自己的 sandbox 数据；生产推荐专用 rootless 账户；固定 XDG 路径不放项目仓库。
- 全量测试 422/422。

## 0.19.4 (2026-11-23)

**R63-c：安装包发送后补操作说明**

- 安装包成功送达后，在同一话题/线程追加操作指南：解压、`host-preflight.sh`、CHECKSUMS、`create-sandbox.sh`、`verify-sandbox.sh`、`destroy-sandbox.sh`。
- 专用账户模式额外提示 `bootstrap-host.sh --dry-run`、正式执行与切换目标用户。
- 指南只在文件真正送达后发送；群聊审批被拒绝时不发送。
- 指南继续使用同一 `replyTo` 线程锚，避免操作说明落到聊天根。
- 回归测试覆盖文件锚点与操作指南；全量 419/419。

## 0.19.3 (2026-11-23)

**R63-b：sandbox 安装包回到原话题/线程**

- 真机 journal 确认向导四步全部成功，安装包在 20:14:21 已生成；问题出在最终确认卡后的现场文本、群聊文件审批卡与文件发送没有携带线程锚。
- 最终 build 现在把 `event.messageId` 作为 `replyTo` 传入 `buildAndSendSandboxPackage`，包完成文本、审批卡和最终文件均回复在向导所在线程/话题。
- 增加 package delivery 日志：生成名称、chatId、chatType、是否 anchored，便于真机定位。
- 回归测试固化 p2p 文件发送的 `{replyTo, replyInThread}` 锚点；全量 419/419。

## 0.19.2 (2026-11-23)

**R63-a：`/she sandbox` 改为逐步新卡片**

- 真机日志确认 card action 已到达、`currentDockerReady=true`、handler 未抛错，但原卡片的 `im.v1.message.patch` 在客户端没有可见刷新。
- 向导从“原地 patch 当前卡片”改为“发送下一步新卡片”：每次目标/Agent/工具步骤推进都发送一张新卡，并 retire 旧菜单；旧卡按钮点击只会得到 menu-gone 提示。
- 新卡优先作为原卡片消息的线程回复发送；失败则回退为普通聊天发送。
- 保留 current-user 预检 warning 后继续、updateCard 失败文本回退与 card action 诊断日志。
- 全量测试 419/419。

## 0.19.1 (2026-11-23)

**R63：修复 `/she sandbox` 目标账户卡片点击异常**

- 点击「当前用户」不再因 `currentDockerReady` 未通过而硬停：先显示 warning，然后继续进入 Agent 选择；真正执行前仍由 `host-preflight.sh` / `create-sandbox.sh` fail-closed。
- `refreshMenuCard()` 返回更新成功/失败；sandbox 向导更新失败时发送纯文本回退提示，不再静默。
- 增加 card action / sandbox wizard journal 诊断日志，便于区分“回调未到达、payload 未解码、updateCard 失败、处理函数抛错”。
- 新增 current-user 目标点击回归测试；全量测试 419/419。

## 0.19.0 (2026-11-23)

**`/she sandbox`：agent 沙箱供给面 MVP + 命令面合并**

- 交互式向导：专用 rootless 账户/当前用户 → agent（OpenCode / 空白 / Hermes/dsh 显式镜像 / 自定义）→ 工具包多选 → 确认生成；支持 `/she sandbox status` 只读预检和 `/she sandbox build --agent … --image …` 非交互路径。
- 固定路径：目标用户 `$HOME/.local/share/feishu4dsh/sandboxes/<name>/{workspace,home,cache,logs}`；仅 workspace/home/cache 三个叶子目录挂入容器；包输出固定 XDG 路径。
- 安装包：plan.json、host-preflight、bootstrap-host（专用账户 root）、create/verify/destroy、Dockerfile、CHECKSUMS；不含密钥，SHE 不执行 sudo/Docker。
- 安全：rootless Docker 优先、只读 rootfs、`cap-drop ALL`、`no-new-privileges`、独立网络、资源限制；禁止 Docker socket/host network/privileged；verify 用 docker inspect + 工作区写探针/rootfs 拒绝写探针。
- 空机器 onboarding：`scripts/sandbox-preflight.sh`（只读）与 `scripts/sandbox-bootstrap-host.sh`（root/dry-run/可选 Debian-Ubuntu Docker CE 安装）。
- 工具：core/node/python/build/data/search；用户态安装使用 /home/agent 下的 npm prefix、pip user、uv tool/cache。
- 配置：新增 `secretarySandboxBuilderUser`（默认 `feishu4dsh-sandbox`）。
- **R62 命令面合并**：`/she sandbox status` 统一输出主机预检 + descriptor/password/OpenCode/runtime 接入检查；`/she sandbox build` 成为唯一安装包生成入口；`need.ts` 删除旧 Dockerfile/compose/脚本生成器和 `needPackage` hook；`/she need` / `need verify` 保留兼容别名，`need package` 提示弃用并转交默认 OpenCode builder。
- 测试：419/419（新增 sandbox spec/package/preflight、命令解析、wizard 卡、bridge 向导打包与 onboarding 脚本门禁；R62 别名/状态合并回归）。

## 0.18.0 (2026-11-22)

**R60：`/she need` she-sandbox 执行面检测与无密钥交付包**

- **`/she need`**：只读检查频道侧运行时用户（不硬编码）、opencode-she 用户、subuid/subgid、linger、shared root、descriptor、password 文件、OpenCode health 与 runtime/repos/worktree 目录；不执行 sudo/Docker。
- **`/she need package`**：生成 `she_setup/she-sandbox-need-<id>.tar.gz`，包含 NEED.md、need.json、bootstrap-host.sh（宿主 root 一次性审查执行）、install-sandbox.sh（opencode-she 非 root）、verify.sh、Dockerfile、compose.yaml、CHECKSUMS；包内零密钥。
- **`/she need verify`**：验证 descriptor（schema/loopback/绝对路径）、OpenCode `/api/info` 与 runtime 路径；通过与失败均 fail-closed。
- **非硬编码**：频道侧用户从 `os.userInfo().username` / `id -un` 获取；安装包内 `CHANNEL_USER` 参数化。`opencode-she` 作为默认沙箱用户保留在配置中（可覆盖）。
- **descriptor 接入**：`/she init` 在缺少 bootstrap 状态时优先读取 `secretarySandboxDescriptor`，从中获得 service/runtime/model；descriptor 损坏时 fail-closed。
- **配置**：新增 `secretarySandboxUser`、`secretarySandboxDescriptor`。
- **测试**：409/409（/she need 解析、无密钥包生成、状态检测、bridge need 路由与安装包发送、配置默认值）。

## 0.17.0 (2026-11-22)

**R59：SHE init 生命周期收敛 + two-stage 结果回收**

- **init 收敛**：`/she init` 不再接受自定义名称，shadow repo 自动命名为 `<源仓库 basename>-shadow-repo`；同一 scope 只能初始化一次，重复调用拒绝并提示 `/she init update` 或 `/she init reset`。
- **`/she init update`**：要求无 queued/running 任务、shadow 主工作区干净且 origin 匹配；`git fetch --prune origin` + `git merge --ff-only @{u}`，不删除既有 worktree/branch。
- **`/she init reset`**：仅删除状态文件中的 scope 映射并停用当前内存 service，保留 shadow 目录；用于误初始化/切换源仓库。
- **`/she return <Task>`**：把 succeeded 任务结果复制到 `<project>/she_returns/<task-id>/`：REPORT.md、CHANGES.patch、changed-files/、new-files/、outputs/、manifest.json；不修改项目源码、不 stage、不 commit。
- **`/she accept <Task>`**：读取 return manifest，先 `git apply --check --binary`，再应用 patch、复制新文件，并且只 stage manifest affectedPaths；不 commit/push。语义是 `git apply + 文件复制 + git add`，不是单纯 git add。
- **安全**：所有 bundle 路径必须为项目内相对路径，拒绝绝对路径、`..`、symlink ancestor；项目写入仅限 manifest；`she_returns/` 永不被 stage；不破坏 dsh workspace sandbox。
- **帮助**：新增 init update/reset、return/accept 的中英帮助；`/she submit` 不再要求用户写报告路径（自动注入）。
- **测试**：407/407（新增 return/accept bundle、init update/reset、duplicate-init、路由/帮助回归）。

## 0.16.2 (2026-11-22)

**R58-a：`/she` 子命令帮助体系与 submit 提示词指南**

- **修复**：`/she init help` 不再被当成仓库名并创建 `repos/help`；`/she help <命令>`、`/<命令> --help|-h|help` 统一进入帮助分支，在解析动作前拦截。
- **帮助**：新增 init/doctor/submit/continue/list/status/report/stop/resume/rename/remove 的独立帮助文本（中英双语）；`/she help` 保留全局命令列表。
- **文档**：`docs/SECRETARY.md` 增加 `/she submit` 提示词写法：目标/范围/验收/禁止/报告路径，并强调路径与验收比长篇背景更重要。
- **代码注释**：补充 SheCommand、runtime init/doctor 结果类型与关键状态字段的 docstring。
- **测试**：402/402（新增 help 解析形式与 `/she init help` 不触发初始化的 bridge 回归）。

## 0.16.1 (2026-11-22)

**R58：`/she init` 一键初始化、持久状态文件与 `/she doctor`**

- **新能力**：审批人可在飞书执行 `/she init [名称]`，以当前绑定的 git workspace 为源，自动创建共享 shadow repo、SHE runtime/worktree、bot2603/opencode-she ACL；探测 OpenCode `/api/info` 后写入 0600 状态文件并在当前进程内启动 SHE。
- **状态文件**：默认 `~/.local/state/feishu4dsh/she-bootstrap.json`，只保存 runtime/shadow repo/loopback URL/passwordFile 路径与模型标识，不保存 provider key、HttpApi 密码或飞书 secret；原子写入、schema/loopback 校验、损坏 fail-closed。
- **自动恢复**：手工 `secretaryEnabled: true` 仍最高优先；否则 `secretaryAutoRestore`（默认 true）读取状态文件恢复 SHE，dsh 重启后无需再改 profile。
- **诊断**：新增 `/she doctor`，展示来源（manual/bootstrap/none）、状态文件、OpenCode health、runtime/worktree/repos 与当前 scope shadow repo。
- **作用域映射**：`/she init` 记录当前 scope 的 source→shadow repo；`/she submit` 自动使用 shadow repo，正常 dsh 会话工作区不被改写。
- **边界**：SHE 仍不管理 Docker/容器/provider 凭据；`/she init` 只做 bot2603 权限内的共享目录、ACL、shadow repo 与状态文件。
- **测试**：400/400（基线 391 + 9：init/doctor 解析、状态文件原子写入与损坏校验、bootstrap 自动恢复、init 权限拒绝、runtime init 的 shadow/runtime/state/scope 映射、bridge init/doctor 路由）。

## 0.16.0 (2026-11-19)

**R56：新增可选秘书子模块（SHE）——飞书任务确定性转交本机 OpenCode**

- **新能力**：默认关闭的 `/she submit|continue|list|status|report|stop|resume|topic rename/remove`；支持 Topic/Task 两级看板、同 Topic 严格串行、成功后自动推进、失败/中断/报告缺失暂停与 `/she resume` 恢复。
- **架构边界**：新增 `src/secretary/`（command/types/envelope/store/service/opencode/worktree/permissions/runtime），状态机与飞书通道解耦；`bridge.ts` 只增加薄命令适配和报告文件投递，不承载 SHE 状态。
- **持久化与恢复**：SQLite 保存 topics/tasks/attempts/artifacts/events/leases；数据库不存任务原文（只存 hash + 20 字摘录），排队等待 dispatch 的原文仅写入 0600 临时 spool，OpenCode 接收后删除；重启后队列可恢复。
- **执行器**：OpenCode HttpApi 适配器使用 HTTP Basic；session 固定 model/variant，按 Topic 复用；每 Topic 独立 git worktree；附件复制到 `.secretary/inbox/<task-id>/` 后只传相对路径；报告必须由 OpenCode 写到 `report_path`，SHE 只校验存在/大小并原样回传。
- **安全**：`secretaryEnabled` 默认 false；未启用不建库、不读 OpenCode 凭据、不启动 watcher；固定 permission ruleset 与提示词 forbidden 列表；不自动 commit/push/merge/deploy；群聊报告文件沿用审批。
- **G1 真机验证**：OpenCode `2.3.2`；Basic 鉴权通过；prompt 异步返回；同 session 多轮成功；outcome/busy/idle/message/diff schema 实测；项目内 git worktree 执行并落盘/回读报告。发现 OpenCode `location.directory` 对 `/tmp` 新目录返回 `LocationNotFoundError`，部署应使用项目可解析 worktree 根。
- **permission 负例验证**：permission 是 session 级且不改全局配置；`read` 的 `.env`/外部目录拒绝、`shell` 的 `git commit` 拒绝已真机通过。修正 action 名称 `bash`→`shell`、`task`→`subagent`；同时实测 `external_directory` 不约束 shell，shell 仍可写 worktree 外文件，故明确该规则集不是 OS 沙箱，强隔离需独立用户/容器/namespace。
- **测试**：391/391（基线 369 + 22：命令解析/信封/SQLite/service 串行与重启恢复/附件/worktree 路径/OpenCode HTTP mock/bridge `/she` 适配）。

## 0.15.4 (2026-11-19)

**R55：`/model effort` 状态机、持久化语义与能力/观测链加固**

- **真机结论**：精确键存在时 `/model effort high` 对 `opencode-go/deepseek-v4.1-flash` 已真实生效——journal 11:14:33 设置成功，11:14:41 / 11:20:30 两次 Feishu 请求头均为 `reasoningEffort: high`，assistant 含 reasoning；历史 62 次缺席主因是精确键缺失 + 旧排障文档把单次 provider 400 泛化。TROUBLESHOOTING §6 已重写为三层判定。
- **D1 历史 header 粘滞**：此前 selection fallback 会继承上一轮 `requestHeader.reasoningEffort`，而 `AgentModelSelection.current` 遇到 base 已有 effort 就跳过 `modelEfforts` → 同一会话 high 后改 low/default 永远不生效。修复为 fallback 只读路由身份（`readLoggedRoute` 剥离 effort），偏好表始终是 `/model effort` 的唯一来源。
- **D2 清档不持久化**：`/model effort default` 从内存 map 删除后，旧实现走 `settings.update({modelEfforts})`；宿主对 map 是 deep-merge，缺席 key 不会删除磁盘值，重启回魂。新增 settings `mutate/unset` 持久化路径（`writeModelEfforts`），删除 key 发显式 `unset`，其余键用 set 操作原子写入。
- **D3 持久化失败不再谎报**：hook 缺失或抛错时，回复追加「持久化不可用，仅当前进程生效」，journal 记录 `persisted=no`；成功才显示“按 provider/model 精确记住”。
- **D4 能力驱动档位**：宿主 `llm` 可达时接受其真实公布的任意档位（如 `medium`/`xhigh`），设置前预校验；`max` 不再跳过硬校验。`/model effort` 查看附带宿主支持档位。
- **D6 可观测性**：`/model`、`/status`、`/model effort` 分开显示“配置偏好”和“最近请求 header 实测”（value / 未携带 / 尚无记录 / 宿主不可用），避免“显示已设置、请求却没带”。
- **D7 安装器对齐**：本地 clone 的 `installAgentModelSelection` 补上 dsh 0.2.1 同款 `agent/pre-step` 模型切换 notice。
- **测试**：369/369（基线 359 + 10：R55-D1/D2/D3/D4/D6 五条 bridge 回归 + `readLoggedRoute`、真实 waterfall 注入、pre-step notice 三条模型选择单测 + settings mutate/unset 包装/写入两条持久化回归）。

## 0.15.3 (2026-10-24)

**R54：给两个出厂 preset 补上真实性门禁——`standard` 与 `minimal` 必须真的能组装**

- **背景**：R52（`subagent` 缺宿主行）与 R53（`{{cwd}}` 变量失效）是同一类缺陷——**preset 行照抄上游但漂移**，而且两个在本机都复现不了。复盘发现三道防线同时失守：本机 77 个通道会话里 70 个跑 `minimal`（`standard` 路径几乎零流量，最后 7 个 `standard` 会话都在 `{{cwd}}` 引入之前）；两个缺陷都发生在运行时（`agent/created` 与提示词组装期），`--dump-config` 组合期全绿；单测跑在手写桩上，既不加载真实 preset 也不调真实插值器。
- **新增门禁（无宿主，永远运行）**：patch 生效值（**剔除 YAML 注释**，否则说明里引用的坏写法会误伤）中出现的每个 `{{name}}` 必须是提示词循环真实提供的变量；`standard`/`minimal` 都必须声明非空 `persona.prefix` 且变量合法；`suffix` 一旦存在必须非空。
- **新增门禁（真实宿主可达时，否则自动 skip）**：把两个 preset 的 persona 交给真实 `dsh-system-prompt` 的 `renderPrompt` 渲染一遍——未注册变量当场抛错，与真机同一失败路径。
- **实测有效**：注入 R53 缺陷后 3 条新门禁全红（含真实宿主那条），恢复后全绿。
- **顺带核清的差异**：逐 id 对照上游 `presets/*.patch.yml` —— 我们 `standard` 缺的 `time-context`/`tool-schedule`/`tool-plugin-market` 是 web 控制台与定时能力（本项目未宣称），`minimal` 缺的 `tool-fs`/`compaction*` 是 R42 定稿的**有意设计**（省 token、README 已声明）；删除 `{{cwd}}` 也不丢工作目录信息——`dsh-working-directory` 是宿主层行，以 `interpolate: false` 的 user 上下文提供 cwd。故本轮**无需改动任何 preset 组合**。
- **测试**：359/359（基线 355 + 4）。

## 0.15.2 (2026-10-24)

**R53：修复每轮直接失败——persona 里的 `{{cwd}}` 变量在 dsh 0.2.1 已失效**

- **现象**：新会话第一轮就失败，报 `unknown prompt variable "{{cwd}}" in section "deployment:persona-suffix"; registered variables: provider, model`。用户真机反馈。
- **根因**：dsh 0.2.1 的提示词插值器是 **strict** 的——遇到未注册的 `{{name}}` 直接抛错，而它只注册 `provider` 与 `model`。当前目录已改由工作目录服务以 user 上下文提供，`cwd` 不再是提示词变量（上游 `dsh-system-prompt` README 已明确要求从 preset 的 `suffix` 字段移除该语句）。我们 preset `standard` 的 `persona` 里仍留着 0.2.0 时代的 `suffix: Your working directory is {{cwd}}.`，R41 迁移时整体照搬未复核；上游 0.2.1 的 `presets/standard.patch.yml` 只有 `prefix`，对照即知多了一行。
- **为什么表现为"整轮失败"**：插值发生在**提示词组装期**，即任何模型请求发出之前，所以跟模型、网络、额度都无关，换模型也不会好。
- **修复**：删掉该 `suffix` 行，保留 `prefix` 里的 `{{model}}`（合法变量）。工作目录信息不丢——由 `dsh-working-directory` 继续提供。
- **门禁**：`tests/bridge.spec.ts` 新增 R53——扫描 patch 的**生效值**（剔除 YAML 注释）里出现的全部 `{{var}}` 引用，只允许宿主真实注册的集合；已实测该断言在修复前红、修复后绿。
- **排障**：`docs/TROUBLESHOOTING.md` 新增章节，含不必等发版就地的热修步骤。
- **测试**：355/355（基线 354 + 1）。

## 0.15.1 (2026-10-21)

**R52：修复调 `subagent` 直接失败——`modelSelectionSettings` 缺少配套宿主行**

- **现象**：飞书侧让模型派子代理时本轮直接失败，报 `tool-subagent (@deepseek-ai/dsh-tool-subagent): tool-subagent: modelSelectionSettings requires @deepseek-ai/dsh-tool-subagent/model-selection-settings in the Host scope`。其他用户真机反馈。
- **根因**：preset `standard` 的 `subagent` 行照抄了 `dsh-web-app/cordis.patch.yml` 对应 preset 里的 `modelSelectionSettings: true`，但**漏抄了提供 `subagentModelSelection` 服务的宿主行**——dsh-web-app 把它放在自己的 `cordis.patch.yml`（不在 preset 内）。该项让 `dsh-tool-subagent` 在每个 `agent/created` 去宿主作用域取该服务，取不到就抛错，**整个子代理工具装不上**。
- **为什么长期没被发现**：校验点在 standing composition（`agent/created`）分支，所以 `dsh --dump-config` 组合全绿、服务启动也正常，只有第一次真正派子代理才炸；且宿主自带（`dsh-base`）的 `tool-subagent` 行并没开这个选项，问题自 R41（v0.10.0）preset 层接管宿主行之后才随版本上线。
- **修复**：`cordis.patch.yml` 补上宿主行 `- id: subagent-model-selection-settings / name: '@deepseek-ai/dsh-tool-subagent/model-selection-settings'`，位置与 dsh-web-app 一致（`agent-preset-registry` 之后、`preset-standard` 之前）。**保留子代理按设置限定可选模型的能力**：该设置默认 `enabled: false`，因此修复后子代理行为与之前完全一致，不会擅自放开选模型。
- **门禁**：`tests/bridge.spec.ts` 新增 R52——只要 patch 里出现 `modelSelectionSettings: true`，就必须同时存在该宿主行、且必须排在 `preset-standard` 之前（宿主层而非 preset 层）。已实测该断言在修复前红、修复后绿，避免"抄一半"再次漏网。
- **排障**：`docs/TROUBLESHOOTING.md` 新增 §9，含判定依据与**不必等发版**的就地热修步骤（往部署副本的 `cordis.patch.yml` 补同一行后重启）。
- **测试**：354/354（基线 353 + 1）。

## 0.15.0 (2026-10-21)

**R50：适配 dsh `0.2.1-rc.2`——四处宿主契约硬伤 + 三处能力退化 + 补上 `ask_user` 提问通道（R51）**

- **背景**：dsh 升级到 `0.2.1-rc.2` 后服务仍能启动并连上飞书，`typecheck`/`332` 单测也全绿——但**全部测试跑在手写宿主桩上**，桩把旧签名复制了一遍，真机四处契约漂移一条都没测出来。本版按「先对账、再修、再把对账钉进 CI」的顺序处理。
- **P0-1 `agent.cancel(cause: string)` → `cancel(cause: AgentCancelCause)`**：0.2.1 按 `cause.kind` 分支并对未知变体 `assertNever`。裸字符串让 `abortedCancelCause` 抛 `unreachable variant: undefined`，`turn/end` 的 `reason` 保持 `undefined` → 宿主 `Session.append` 判非 JSON 再次抛错 → **`turn/end` 永不落盘**，飞书侧流式卡停在"生成中"，会话日志留下未闭合 turn。三处调用（`/stop`、`/new`+`/mode`、`/session` 切换）统一改走 `hookCancel(reason)`（`{kind:'hook', reason}`）：宿主认识该变体，且原因原样写入 `turn/end.reason.reason`，审计不丢。
- **P0-2 `commands.execute` 新增第三参 `submittedAttachments`**：插件仍传三参 → `signal` 为 `undefined` → 实现首句 `signal.aborted` 抛 `TypeError`。standard 模式的 `/compact` 与 `/goal` 等宿主命令兜底全挂。改为 `(agent, line, [], signal)`。
- **P1-3 `archivedSessionIds` 方法 → 取值器**：`registryService.archivedSessionIds()` 抛 `TypeError`，被旧 `try/catch` 吞成 `undefined` → `archiveSupported=false` → **`/session archive` 一律回"当前部署不支持"**。改为按属性读取，并把读取结果拆成 `ok | unsupported | failed` 三态：读失败**响亮报错**（operator 日志 + 用户可见文案），不再伪装成"宿主不支持"。
- **P1-4 `observeSession()` 变成引用计数租约**：不 dispose 会让 prepared 观察缓存永不回收。两处调用（会话预设观测、代次新鲜度自检）改为 `try/finally` 调 `releaseObservation()`（`[Symbol.dispose]`，旧宿主无该符号时安全跳过）。
- **P1-5 `Session.events` 移除，只剩 `snapshotEvents()`**：`/status` 的轮次·步·Token 退化显示 `—`；R46 `/compact` 的"最近 N 轮原文"尾巴**静默变空**。新增 `sessionEvents(session)` 适配层（优先 `snapshotEvents()`，回退旧属性 `events`），两处读取统一走它。
- **P2-6 `turn/end` 词表 5→7**：补 `interrupted`（崩溃遗留 turn 的补收口）与 `forked`（fork 边界收口）。功能上压缩仍只认 `completed`（fail-closed 不变），但 R47 立的"词表漂移即红"门禁本身必须同步。
- **P2-7 patch 空指向**：`dsh-base` 0.2.1 已无 `tool-ralph` 宿主行，`disabled: true` 只剩启动告警 → 删除该 disable 行（preset `standard` 内的 `@deepseek-ai/dsh-tool-ralph` 保留）。
- **R51 `ask_user` 提问通道（原为缺口）**：`ask_user` 走**独立瀑布** `user-questions/request`，而插件此前只注册 `approval/request`——模型一提问就只能等宿主超时。现补齐：一张飞书**表单卡**（每题一个原生控件：单选 `select_static` / 多选 `checker`，外加"其他"文本输入）→ 提交按钮携带待答 token；`action.form_value` 从原始回调读取（SDK 归一化事件只留 `value/tag/name/option`，故通道开启 `includeRawEvent: true`）。答案批**每题恰好一条**（未答 = 空选择，宿主接受为跳过）；越权（非审批人/非原会话）拒答；超时或宿主撤回 → 卡片定格为超时并 `next()` 委托，绝不编造空答案。
- **门禁升级（本轮最重要的工程改动）**：`tests/host-contract.spec.ts` 从"只断言自家常量"扩成**双层对账**——(1) 内部：常量/比较字面量/fixture 词表/cancel 必须走 `hookCancel`/`execute` 必须四参/`archivedSessionIds` 不得调用/业务代码不得直读 `session.events`；(2) **对已安装宿主**：定位真实 `@deepseek-ai/dsh-*` 的 `.d.ts`，解析 `TurnEndReasonMap`、`AgentCancelCause`、`execute` 签名、`archivedSessionIds` getter、`snapshotEvents`、`SessionObservation extends Disposable`、`user-questions/request` 逐条比对；宿主不可达时自动 skip（保持独立构建）。
- **测试**：353/353（基线 332 + 21：host-contract 新增真实宿主 7 项 + 内部 4 项，bridge 新增 R50-a/b/c/d/d2 与 R51-a…e）。

## 0.14.0 (2026-10-12)

**R49：卡片正文溢出改为「多张卡依次流式」——消除中途静默与收口爆发**

- **根因（真机取证 `feishu-755ea2773268-r10`，journalctl --user）**：live reasoning 卡面在正文超单卡预算时走 R36-2「冻结头部 + 收口把全文一次性发」的旧阀；一个持续产出长正文的 turn 里，卡片冻住不再更新（观感"卡住"约 20 分钟），直到 `/stop`→finish 才由 `sendFallback`→R48 `sendLongMarkdown` 把整段切成多条无间隔连发（观感"突然弹一堆"）。真正问题是**延迟投递**，不是连发。
- **修复**：
  - `openCardReplyStream` 重写为「卡页序列 + 活动页」状态机：正文超预算即**滚动翻页**——当前卡定格为头 + 「▸ 接下页」提示，另起一张流式卡承接后续正文，全程边生成边可见；每张新卡都带**同一 `{replyTo, replyInThread:true}`**（复用 `anchorOptions`），全部留在话题内。
  - 分页边界复用 `splitWithCodeFences`（R48），代码围栏跨页闭合/重开、每页自洽。
  - 建卡动作单独频控：`CARD_ROLLOVER_MIN_CHARS=2000` + `CARD_ROLLOVER_MIN_INTERVAL_MS=1000` 双门，避免快速翻页撞飞书 API 限流。
  - 建新卡的 `port.send` 加与 R21/R22 同规格的**有界等待**（`replyFinishTimeoutMs`）：挂起的建卡不会 park `append`/turn/end；超时该页文本仍由 finish 兜底送达，内容恰好一次不丢。
  - `finish()` 只终态渲染活动页，**移除全文群发路径**。
  - 决策 #1：`CARD_STREAM_MAX_CHARS` 24000→28000（接近硬限、减少翻页）；#6：给降级路径 `sendLongMarkdown` 也加片间最小间隔（`SEND_CHUNK_MIN_INTERVAL_MS=300`，经 timing 旋钮 `sendChunkMinIntervalMs` 可在测试零化）。
- **测试**：332/332（基线 324 + R49 净增 8：R49-a…g 覆盖即时翻页/同锚/短回复不翻/围栏不破/降级带锚/建卡挂起不 park/节流；AC7 覆盖兜底片间节流；改写 R36-13 与 AC2 断言为滚动语义）。

## 0.13.0 (2026-10-12)

**R48：长回复分片丢话题锚修复——出站长文本改为「带锚分片」**

- **根因**：feishu4dsh 把超长文本整段交给 SDK（`port.send({ markdown })`），而 `@larksuiteoapi/node-sdk` 的 `sendMarkdown`/`sendText` 自动分片时只给第 0 片传 `replyTo`，第 1..N 片走 `message.create` → 落到聊天根、丢失话题锚。与 `sessionScope`、入站 `thread_id`、批合并、`binding.replyTo` 均无关。
- **修复**：
  - `src/util.ts` 新增 `splitWithCodeFences(text, limit)`（移植 SDK 同名列实现并加固）：**硬保证任一 chunk ≤ limit**（含超长单行硬换行；SDK 原版会漏掉这种行导致其再次分片丢锚），代码围栏跨片闭合/重开、每片自洽，优先在标题前断行。
  - `src/bridge.ts` 新增 `sendLongMarkdown()`：按 `MAX_CHUNK = 3000`（< SDK `DEFAULT_CHUNK_LIMIT` 3500，确保 SDK 不再二次分片）分片，**每一片共用同一 `{ replyTo, replyInThread: true }`**；某片失败逐片上报、不中断后续片。
  - 全部 5 处 `{ markdown }` 出站点统一改造：`safeSend` / `openReplyStream` 流降级兜底 ×2 / 卡片面 `sendFallback`（含 reasoning panel 兜底）。`replyTo === undefined` 三态语义原样保留（无锚不臆造锚）。
- **产品形态**：超长回复以「多条带锚回复」承载；卡片溢出 = 卡片头 + 带锚正文分片；思考过程全量输出。
- **测试**：324/324（新增 14：`splitWithCodeFences` 单测 9 + 确定性 property 测试 1 + R48 端到端 AC1/AC2/AC4/AC5/AC6 5；并修正 R36-13 旧断言「整段一条」为「多条带锚分片」）。

## 0.12.2 (2026-10-09)

**R47：`/compact` 收口词表修复（completed）——真机取证后的一次单词级止血 + 防再犯门禁 + 摘要卫生**

- **根因（真机实证 `feishu-755ea2773268-r7`）**：宿主 `TurnEndReasonMap` 的真实键集是 `completed / aborted / blocked / error / max-tokens`（+null），而本仓测试基建自早期起使用不存在的 `'complete'`；v0.12.1 的 A1「收紧」把判定锚在了测试假词表上 → 所有真实成功收口落入失败分支，`/compact` 在真机上从未成功（fail-closed 设计满分：会话无损、可重试，但功能达成度 0%）。
- **修复**：
  - F1：收口判定改 `kind === 'completed'`（经 `TURN_END_COMPLETED` 常量）；
  - F2：**契约对账门禁**（`tests/host-contract.spec.ts`）——src 中 reason.kind 比较字面量与 fixture 造载荷都必须落在宿主词表内，漂移即 CI 红；词表常量注明类型出处（dsh-session `TurnEndReasonMap`）；
  - F3：fixture 清扫——28 处 `{ kind: 'complete' }` → `'completed'`（涉及 R21–R46 各代测试）；
  - F4：**摘要卫生**——双语指令加硬约束「第一行必须是 `# ` 一级标题」；插件兜底 `normalizeCompactSummary()`：捕获文本从第一个 `# ` 标题起存档（模型 meta 思考泄漏不再污染摘要文件；无标题则原文照存）。
- **测试**：310/310（新增 6：R47-a 真实词表端到端 / R47-b `aborted` 仍判失败 / R47-c meta 前缀剥离 / host-contract ×3）。

## 0.12.1 (2026-10-08)

**R46 发布后审计修复：/compact 三处边界缺陷（全部为「用户消息/会话绝不静默丢失」性质）**

- **收口判定收紧**：只有 `turn/end.reason.kind === 'complete'` 才允许存档摘要并重置会话——被取消/中断收口（含 `reason:null`）可能只产出部分摘要，此前会误存半份上下文再清会话；现在一律按失败处理，原会话原样保留；
- **破坏性命令竞速**：压缩 pending 期间执行 `/new` `/stop` `/mode` `/session` `/cd` → 压缩立即按取消结算（不再空等 180s 超时），挂起消息**响亮丢弃**（明确回执条数，请用户重发），不再静默丢失；
- **opener 阶段失败兜底**：新会话建立失败 → 明确失败回执（含挂起消息数与重发指引），不再裸抛异常；
- **文档**：README 命令表补 `/compact`；TROUBLESHOOTING 新增 §7（minimal 长会话膨胀的处置优先级：/compact → /mode standard → 人工 SOP）。
- **测试**：304/304（+1：R46-g 破坏性命令取消结算与挂起消息响亮丢弃）。

## 0.12.0 (2026-10-08)

**R46：频道 `/compact [N] [问题]`——压缩上下文 · 存档摘要 · 开启新会话（minimal 不加任何插件）**

- **动机**：minimal 无压缩栈（R42 决议保其简约），长会话只能 `/new` 弃上下文；人工 SOP（总结→/new→带回）该自动化。方案定稿：**纯通道编排，零挂载、零常驻 token 成本**——压缩作为命令的副产品，不是模式的属性。
- **命令**：
  - `/compact`：旧历史由模型总结为交接摘要 → 插件写入 `<workspace>/.feishu4dsh/compact/<YYYYMMDD-HHMMSS>.md`（含时间戳/源会话/模式）→ 开新会话 → 摘要作为新会话首条材料注入；
  - `/compact N`：另把**最近 N 轮**「用户/助手」原文随开场注入（从会话日志轮次折叠重建，字符预算 6000，**从最新往旧花**，超支截断并注明全文所在）；
  - `/compact N <问题>`：新问题随行，新会话首轮即回答它。
- **归属**：standard（及任何挂了宿主压缩栈的 preset）中 `/compact` 仍走宿主命令运行时（compactNow）；通道仅在宿主缺失该命令的 preset（minimal）接管。R42 的「当前模式未提供」区不再列 compact（通道已提供，`/help` 频道区可发现）。
- **安全红线**：摘要未落文件前**绝不 reset**——摘要 turn 失败/超时（180s）/空输出 → 失败回执、原会话原样保留、可重试；压缩进行中到达的纯文本消息挂起并在新会话开场后自动转发（首条给提示），带附件的消息退回请用户稍后重发；其余斜杠命令期间照常可用。
- **其他**：压缩 turn 的输出照常渲染（透明可复核）；ACL 沿用管理面门控（群聊=审批人+管理员）；旧会话保留于会话注册表可 `/session` 切回（无损存档）。
- **测试**：303/303（新增 7：基线存档+N 尾带+失败保上下文 ×2（error/中断 null）+ standard 分流 + 忙拒绝 + hold 队列转发；R42-a/b 两条改口径至新语义）。

## 0.11.1 (2026-10-08)

**R45：turn/end 渲染链加固与上下文超限引导（AI 代码审核 P1–P4 打包）**

- **触发**：用户会话终态不渲染。审计日志实证 10-07 序列——`turn/end` 带 `reason:null`（dsh 0.2.0 中断 turn 收口形状）渲染链直接读 `reason.kind` 抛错；随后 `agent/inbox/spliced`（`removedCount:3, outcome:"canceled"`)把 3 条排队输入静默丢弃，用户侧毫无回执。
- **修复**：
  - **P1**：`TurnEndData.reason` 类型改可空，`turnErrorDetail()` 对 `null` 返回空——中断 turn 按无详情正常折叠收口，渲染管线不再 panic；
  - **P2**：`resetSessionScope` 补清该绑定的 `streamedTurns`（此前只有 `dispose` 全清，`/mode`/`/new` 半清留脏标记，恢复后的 turn 可能吞正文或误判重复）；
  - **P3**：宿主丢弃排队输入时给用户回执（双语）；通道自己发起的取消（`/stop`、`/session` 切换、preset 重置）已在调用 `cancel()` **之前**注册静默闸——宿主在 cancel 内同步 splice，注册晚了会输掉竞速——其丢弃不重复播报；闸板一次消费即失效，dispose 后回收未消费标记；
  - **P4**：`turn/end` 失败原因命中 `maximum context length` 时，在失败说明后追加引导（`/compact` 压缩本会话（标准模式组合）或 `/new` 开新会话）；与 R42 在 `/help` 中的「当前模式未提供」事前告知互补，不替代。
- **测试**：296/296（新增 4：R45-a 空安全收口 / R45-b `/new` 清流标记 / R45-c 自发丢弃回执+通道取消静默 / R45-d 超限引导追加）。R45-c 一并锁定了「静默闸必须先于 cancel 注册」的时序约定。

## 0.11.0 (2026-10-07)

**R44：修复 dsh 0.2.0 上的持久化断链（根）与 `/mode` 切换失效（果）**

- **问题**：升级 dsh 0.2.0 后，插件的全部运行态持久化**静默失效**——`/mode` 切换在内存里成功、却因指针落后于磁盘而撞回旧会话（会话预设首轮后锁定），用户看到「切换无效」；`/model` 清单增删、推理强度表、会话注册表的改动全部重启即丢，且日志里**没有任何报错**。
- **根因**：0.2.0 移除了 `settings.register(ns, schema, { base })`（插件的 settings 节即 profile patch 的 entry config，校验走插件自身 Config schema）。插件启动时调用它抛 TypeError，仅 cordis logger 可见（journald 不可见）；随后 `settingsScope = undefined` 让 7 个持久化 hook 全部变为 undefined，bridge 的可选链调用静默跳过——连 catch 都进不去，零失败上报。
- **修复**：
  - **A（根）**：runtime.ts 迁到 0.2.0 API——写经 `settings.update('feishu4dsh', patch)`（deep-merge，等价旧语义）；读 = entry config（R30 深冻结水合边界不变）；`src/config.ts` 把 8 个运行时状态字段标 `volatile`（0.2.0 只接受 volatile 路径写入；经构建产物核验 `meta.volatile === true` 8/8）。
  - **B（保险带）**：`/mode`//`/new` 的代次推进后核对目标 id 在磁盘上的新鲜度（`sessionQuery.observeSession` 成功=已存在 → 继续推进，有界 5 次）——持久化再出故障也能真正切出会话；与 R37 的 create 侧自愈分工互补。
  - **C（可观测）**：settings 服务不可用时通过运维通知明确告警（「持久化已禁用：/mode、/model 清单与推理强度、会话注册表的改动重启即丢」），不再静默。
- **测试**：292/292（新增 4：ns 包装 / 缺失告警 / volatile 元数据 / 撞车推进）。

## 0.10.2 (2026-10-07)

**R43：`/model del` 持久化修复 + 子命令防呆**

- **修复**：`/model del <provider>/<model>` 此前只改内存、不落盘——重启或配置重载后条目会回来（若之后恰好 auto-learn 过新模型，又会被顺带写回，表现为时好时坏）。现在删除成功即调用与 add 相同的持久化路径。R33 引入起即存在，非回归。
- **防呆**：
  - `/model remove` 成为 `del` 的别名（兼容习惯说法）；
  - 含空白的伪目标（如 `/model rm p/m`）在解析层被拒绝并回用法——不再 pin 出不存在的 `provider="remove p"`，也不再把它 auto-learn 进点选清单；
  - `/model del|remove` 无参数仍回用法提示。
- **测试**：288/288（新增 3：删除持久化断言收紧、`remove` 别名持久化、空白伪目标不 pin/不写清单；清理 R33 残留调试输出）。

## 0.10.1 (2026-10-07)

**R42：minimal 模式下的 `/compact` 可用性提示**

- **背景**：`/compact` 是宿主插件行（`dsh-command-compact` + `compaction-basic`），按 preset 挂载；`minimal` 刻意不含压缩栈（省 token 为该模式的设计目标），此前在 minimal 下输入 `/compact` 只会得到「未知命令」，用户无从得知"切模式即可用"。
- **变更**（仅 UX，不改任何 preset 组合）：
  - minimal 会话 `/help` 在宿主命令区后新增「**当前模式未提供**」区，列出 `/compact` 并提示 `/mode standard`（切换会开启新会话）；宿主实际已注册的同名命令会被过滤，避免重复；
  - minimal 会话直接输入 `/compact` 时回复同样的说明（含设计理由），不再回「未知命令」；
  - `standard` 行为不变（`/compact` 正常列出并可用）。
- **测试**：285/285（新增 2 条：minimal 的 `/help` 提示、`/compact` 直接调用提示）。

## 0.10.0 (2026-10-01)

**R41：迁移到 dsh 0.2.0-rc.2 的 Agent 预设机制（破坏性兼容断代）**

- **兼容底线**：要求 **dsh ≥ 0.2.0-rc.2**。dsh 0.2.0 把预设机制整体重做，本版与 v0.9.x（dsh 0.1.5 线）**不可混装**。
- **背景**：0.2.0 移除了 `@deepseek-ai/dsh-agent-presets`（内置 standard/minimal/cordis/ptc 预设目录 + roster 服务），改为 `@deepseek-ai/dsh-agent-preset-registry`（`agentPresets` 服务）**+ 每个预设一条 `@deepseek-ai/dsh-agent-preset` 声明行**（组合内联在 `plugins`），且 **dsh 不再内置任何预设**；配置载体由 `settings.yaml` 迁移到 per-profile `cordis.patch.yml`。升级后飞书入口曾报 `agent-presets: preset "minimal" not found (available: none)`，导致会话无法 resume/创建。
- **修复**：
  - 插件 bundle patch（`cordis.patch.yml`）改为挂 `agent-preset-registry` 行，并**出厂声明** `standard`（完整编码 Agent）与 `minimal`（仅持久 shell、无 runtime context 注入）两条预设；部署层 profile patch 可用同 id 覆盖声明，保留按部署定制的能力；
  - 宿主模型面工具行 disable 清单对齐 0.2.0 的 24 行：`workflow-worker-thread` → `workflow-ptc`（0.2.0 改名）、新增 `tool-plugin-manager`；
  - bridge 代码零改动：`agentPresets.mount` / `sessionQuery.observeSession` / `llm.resolveModelInfo` / `meta.agentPreset` 等契约在 0.2.0 形状兼容。
- **测试**：283/283（R38-g patch 断言升级为 0.2.0 口径：24 行 disable 精确相等、registry 行与两条声明在位、旧包与旧行 id 负断言）。

## 0.9.0 (2026-09-27)

**R38+R39：preset 真正生效（minimal 从未生效的修复）+ `/model effort` 预校验与精确键**

- **兼容底线（破坏性）**：要求 **dsh ≥ 0.1.5-rc.1**（0.1.4 及以下不可用）。本版插件 bundle patch 挂载宿主 `agent-presets` 名册并把宿主模型面工具行让位给 preset 层，更早的 dsh 既无名册也无该拆层语义。
- **R38：agent preset 由宿主真实挂载**（此前所有版本上，`/mode` 只是写会话头标签，standard/minimal 工具面从未变化）：
  - 插件 bundle patch（`cordis.patch.yml`）挂 `agent-presets` 名册（`default: standard`），并按 dsh-web-app 口径把 23 条宿主模型面工具行逐条 `disabled: true`（shell/fs/skills/jobs/goals/plan-mode/subagent 工具/workflow/ralph/todo/web/compaction 等）——工具与提示面改由 preset 组合提供；
  - 会话创建 setup **先 `agentPresets.mount(agentCtx, preset)` 再注册 agent 面行**（与 web 入口同构；preset 组合损坏时会话创建失败，不产出半装配会话）；
  - 恢复旧会话前经宿主 `sessionQuery.observeSession` 读取**会话真实 preset**（投影优先、会话头次之），读不到回退配置链路值；观察失败每进程仅一条运维提示；
  - `/status` 的"模式"一行从此反映实际挂载的组合。`standard` = 完整工具集；`minimal` = 仅持久 shell（无 fs/subagent/workflow，且无 runtime context 注入）。
- **R39：`/model effort` 设置前按模型能力预校验**（对照 dsh web `selectModel`）：
  - 设置前经宿主 `llm.resolveModelInfo` 校验档位：模型无 reasoning 能力、或档位不在支持列表（如 qwen3.8-flash 的 `high`）→ **当场双语报错并列出支持档位**，不再"设置成功、下一轮报 UNSUPPORTED_REASONING_EFFORT"；`default` 恒合法；宿主 llm 不可达时按现状写表（每进程一条降级提示）；
  - 设置/清除确认文案改显**精确 `provider/model` 键**（偏好按 provider/model 记住，同名模型跨 provider 各自独立）；
  - 修复 opencode-go 等模型 effort"设了没反应"（偏好键缺失所致，配置层恢复见部署说明）。
- **测试**：283/283（基线 271 + R38 新增 7 + R39 新增 5）。

## 0.8.1 (2026-09-14)

**R37：修复会话恢复失败的死循环（`session "..." already exists`）**

- **现象**：宿主升级后，部分升级前的旧会话每轮报「本轮执行失败：session "..." already exists」，与模型无关、重试无效，直到手动 `/new` 推进到全新会话。
- **根因**：会话恢复（resume）失败的第一因被通道层静默吞掉，兜底逻辑用**同一个 id** 新建会话；宿主会话存储已登记该 id（恢复半途失败的残留），新建必然撞车，且该 id 在进程存活期内永久不可用。
- **修复**：① 恢复失败的第一因现在会进入运维日志（兜底吞控制流不吞信息）；② 新建撞到"id 已占用"时自动推进到全新代际重试（与 `/new` 同机制，最多 3 次、单轮封顶 4 次创建），成功后告知用户「旧会话无法恢复，已自动开启新会话（旧记录可 `/session` 回看）」；③ 其他类型的创建错误原样抛出，不掩盖根因。
- **测试**：271/271（新增 5：首撞自愈+持久化+提示 / 连撞有界推进 / 耗尽如实报错 / 第一因上报 / 非占用错误不自愈）。

## 0.8.0 (2026-09-11)

**R36：飞书端思考过程（reasoning）可见——可折叠思考面板 + 过程行止血**

- **问题**：多数轮次模型只产出思考、不产出正文，而插件把 reasoning 整段丢弃（`bridge.ts` 只放行 `text-delta`），卡片又停在 SDK 默认英文占位 `Thinking...`、`step/start` 事件从未消费——用户全程只见静止的"正在处理"，主观感受是"卡死"。
- **阶段一（止血）**：流式占位改为本地化文案（`💭 正在思考…`，随 `locale` 切换）；推理期间卡片按 1.5s / 200 字节流更新过程行（`💭 思考中 · 第 3 步 · 已 12s · 工具 bash ×2`，**只统计字数与时长，不显示思考原文**）；一轮只有思考没有正文时，收口为 `💭 本轮只有思考：1,204 字 · 18s · 工具 bash ×2`，不再是"假死"观感。
- **阶段二（完整形态）**：回复卡片拆成两块——`collapsible_panel` **思考区**（reasoning 原文，流式增量更新）+ markdown **正文区**；轮末思考区收成一行 `💭 思考过程（N 字 · Xs）` 并**默认折叠保留**。新增配置 `showReasoning`（默认 `true`）与会话级命令 `/reasoning`（查看当前值与来源）/ `/reasoning on|off`（按 scope 覆盖并持久化，ACL 同 `/mode`）。**私聊默认展开、群聊默认折叠**；超长思考保留头尾并标注「已省略 N 字」。
- **工具调用细节**：维持原有取舍（不逐步刷屏，轮末聚合一行），仅把实时计数并入过程行。
- **降级**：`showReasoning: false`、`/reasoning off`、或传输不支持整卡流时，静默回到既有 Markdown 流式路径；`output: card` 不做 live 过程行，但收口卡片仍带折叠面板。`collapsible_panel` 需客户端 ≥ V7.9（更低版本面板体显示升级占位，正文不受影响）。
- **实现取舍**：未采用 SDK 的 `{card:{initial,producer}}` 流控制器——其内部定时 patch 失败会成为 unhandledRejection（对照 markdown 控制器缺少 `streamingFailed` 兜底），一次撤回/限流即可能终止宿主进程；改为「占位发送 + 桥层节流整卡 patch」，最终同样落到 `im.v1.message.patch`，视觉等价而失败有界。正文落账语义（`streamedTurns`）全程未被思考内容污染。
- **测试**：266/266（新增 28：阶段一 8 + 阶段二 20；含 6 组变异验证确认用例有捕获力）。

## 0.7.2 (2026-09-09)

**R34：修复 /model 下拉点选静默失效**

- **影响**：v0.7.0 起 `/model` 选择卡（下拉）点击后无任何反应，模型从未切换（确认卡也不出现）；文本命令 `/model <provider>/<model>` 不受影响。
- **根因**：飞书 `select_static` 下拉的卡片回调把选中项的值放在 `action.option`，而桥只解码 `action.value`（组件级 value，本卡为空串）→ 解析失败 → 静默丢弃。按钮类卡片（审批、/ws、/session、翻页）走 `action.value`，不受影响。
- **修复**：回调解码改为 `action.option` 优先（非空字符串时），否则回落 `action.value`。
- **顺带加固**：下拉选项的解析与渲染改为同一数据源（运行时清单）——此前渲染用运行时清单、解析用启动冻结副本，清单经 `/model add|del` 或自动学习变化后两者会错位，点击可能切到错误模型；已失效菜单的点击从静默改为回复提示（转发到其他聊天的失效卡仍静默）。
- **测试**：238/238（新增 3 条：下拉真实回调形态点击切换、清单同源解析、失效提示与静默边界；修复前还原验证 3 条全红）。

## 0.7.1 (2026-09-04)

**R33：点选卡配套——配置引导 · 清单管理 · send_file 归属修复**

- **配置引导**：`/model` 未配置 `modelCatalog` 时，状态文本附提示行（说明如何开启点选）；`/ws new` 未配置 `workspaceRoots` 的拒绝文案附配置示例。
- **点选清单管理**：`modelCatalog` 支持在飞书端维护——`/model add <provider>/<model>` / `/model del <provider>/<model>`（审批 ACL 同 `/model`，去重、上限 20、至少保留 1 条），修改持久化；**自动学习**：手输切换成功后该模型自动进入点选清单；选择卡上当前模型不在清单时显示「➕ 把当前模型加入清单」一键加入。
- **修复 send_file 偶发落错会话**：文件交付原按"注册工具时的聊天"路由（闭包快照），现改为**按调用会话实时解析**归属聊天——话题请求的文件必落话题所属聊天；无法识别归属的会话（如后台子任务会话）直接拒绝，不再误投；话题内锚缺失仍按既有语义降级到该聊天的根。
- 测试：234/234（新增 5：清单增删与持久化、空清单提示、自动学习、一键加入、未知会话拒发）。

## 0.7.0 (2026-09-02)

**R32：交互卡片选择器——/ws 点选进入 · /ws new 可视化新建 · /model 点选切换 · /session 点选切回**

- **`/ws`（点选进入）**：默认改为交互卡片——每个已注册工作区一个按钮（正文附名称→路径映射），当前工作区标 `✅`，点击即切换，不再需要手输 `/cd`。原文本列表保留为 `/ws list`。
- **`/ws new`（可视化新建）**：打开目录浏览卡——逐级进入子文件夹、翻页、⬆️ 上一级、✅ 就用这个目录（自动注册并切换）；`/ws new <名称>` 在当前浏览位置新建文件夹并进入。仅可在 `workspaceRoots` 配置的目录内浏览（安全默认，未配置则提示改用 `/ws add`），浏览与建目录均需审批 ACL。
- **`/model`（点选切换）**：状态文本之后追加模型选择卡（`select_static` 下拉 + 分页，每页 15 条）；当前会话生效模型标 `✅`；点击其他模型下一轮生效。清单来自新配置 `modelCatalog`（`provider/model` 列表，部署管理员维护）；未配置时 `/model` 行为与旧版一致。
- **`/session`（点选切回）**：文本列表后追加选择卡（同一套稳定编号，当前会话标 `✅`）；点击即切回——进行中的任务先停止（与 `/session <n>` 完全同语义）。
- **安全语义**：所有菜单点击都以**点击者身份**重查对应命令的 ACL（配置 `approvers` 时仅名单内可点），转发到别的会话的卡片一律拒绝；菜单卡 15 分钟自动失效并原地刷新为失效态；`/new` 与会话切换会清掉本会话的活菜单。
- **兜底**：`/cd`、`/ws add/remove`、`/ws list`、`/model <provider>/<model>` 全部保留——旧客户端下拉渲染异常时不影响任何既有用法。
- 测试：229/229（新增 17：菜单注册表/分页/编解码 8 项纯逻辑 + 点选切换、转发与 ACL 拒绝、浏览确认、建目录、无 roots 拒绝、模型点选与分页、会话点选切回、dispose 清理 9 条集成）。

## 0.6.1 (2026-09-02)

**修复：带会话数据的服务重启后，所有消息在回合启动前失败**

- **影响**：v0.6.0 起一旦在 `chatSessions` 已有持久化数据的情况下重启服务，每条飞书消息都会报「本轮执行失败」（日志 `read only property 'lastActiveAt'` / `not extensible`）；`/session` 列表、切换、重命名、归档同样不可用。
- **根因**：宿主（dsh-settings）下发的配置文档是**深度冻结**的（设计契约）；插件水合会话注册表时按引用采纳了冻结的配置对象图，而注册表的全部变更操作都是原地写入——首次「带着数据重启」即触发。
- **修复**：水合时在边界处重建注册表对象图（逐条浅拷贝；记录字段全为原始类型，拷贝完整），插件自有结构承担可变性；新增冻结金丝雀（异常时告警并 structuredClone 兜底）；持久化 agentKey 增加形状校验（`scope§workspace`），畸形残留键跳过并告警、不再永久滞留。
- **测试**：212/212（新增 4 条：深冻配置水合重建 / 畸形键跳过 / undefined 容错 / 桥层深冻配置端到端回归）。
- **升级建议**：受影响部署（v0.6.0 且曾重启过）更新后重启一次即可恢复；重启前残留的畸形 settings 键可顺手清理（不清理也不影响功能，插件会跳过并告警）。

## 0.6.0 (2026-08-28)

**R29：会话回溯与命名（/session）——把 TUI 的会话管理三件套轻量带进飞书**

- **`/session`**：列出当前话题 × 工作区的历史会话（自动标题 = `日期 + 首条消息首行≤12字`；全局稳定编号；默认隐藏已归档，`all` 含归档，当前会话永远可见）。
- **`/session <n>`**：切回旧会话——自动停止进行中任务、重指活跃代，下一条消息从旧上下文继续；**顺带修复存量缺陷**：重启后 generation 归零导致回到最初会话（活跃指针现持久化）。
- **`/session rename <标题>`**：重命名当前会话（用户标题为准），`/status` 会话行联动显示。
- **`/session archive <n>` / `archive old [天数]`**：归档会话——直调宿主 `workspaceRegistry.archiveSession`，与 dsh web **共用同一归档集合**（`~/.dsh/storages/workspace.json`）；`/new` 不自动归档；宿主缺该 API 时优雅降级。当前 dsh 无 unarchive，归档单向（通道 `all` 视图仍可切回）。
- **工作区分组修复**：通道创建/恢复会话后调用 `workspace.attachSession` 记账——此前通道从不记账，飞书会话在 dsh web 全部落入"未分组"；失败自动重试（resume 时自愈历史会话）。
- **归档边界**：通道侧仅可归档飞书端创建的会话（`feishu-` 前缀校验），dsh web 会话不受通道影响。
- 配置新增：`chatSessions` / `chatActiveGen`（运行时状态，勿手改）。测试 208/208（新增 18 条）。

## 0.5.0 (2026-08-27)

**R25–R28：话题锚修复 · /status 增强 · /mode 模式设置 · /model effort 推理强度**

- **R25（修复）**：`send_file` 的文件消息现跟随当前话题锚——私聊话题/群聊话题内不再落聊天根；群聊审批卡与文件共用同一锚；锚缺失降级落根不报错。（此前文件是全插件唯一不带锚的输出路径）
- **R26**：`/status` 新增「模式 / 推理强度 / 轮次·步 / Token 累计」四行，粒度行双语（如「按话题（chat-thread）」）；统计直接读 dsh 会话日志（`session.events`），重启恢复不归零；旧宿主优雅降级「—」；新模块 `session-stats.ts`（与每轮摘要共用同一累加函数，统一口径）。耗时类指标（LLM/工具/TTFT/tok-s）待核实 dsh 日志时间戳后二期跟进。
- **R27**：新增 `/mode`——查看/设置会话模式（standard/minimal，`AGENT_PRESETS` 清单可扩展）；按 scope 持久化（`chatPresets`），部署默认 `agentPreset: standard`；**设置即开启新会话**（`resume()` 不能换预设）；与 `/new` 共用重开逻辑，模型 pin 与工作区保留。
- **R28**：`/model effort`——按模型设置推理强度（`default/low/high/max`；`default` = 请求不携带 `reasoning_effort`，即模型内置行为）；偏好按 `provider/model` 全局持久化（`modelEfforts`），调整即更新该模型默认；`/model` 总览与 `/status` 显示生效强度及来源（模型偏好 / 会话实测 / 默认）。
- 命令面：`/help` 新增 `/mode`；`/model`、`/status` 描述更新。新增配置：`agentPreset` / `chatPresets` / `modelEfforts`（后两者为运行时状态，勿手改）。
- 测试：190/190（R25 回归 3 + R26 6 + R27 6 + R28 9）。

## 0.4.4 (2026-08-27)

**R24：用户消息资源改用 message-scoped API 下载**

- **修复**：用户通过飞书发送的图片/文件下载一律 400（`im.v1.image.get` 仅限机器人自传资源，实测 `234008 not resource sender`）——现优先走消息域接口 `messages/{message_id}/resources/{file_key}`（`rawClient.im.v1.messageResource.get`），字节经 `bufferFromStream` 收集；消息域不可用（bot 自传/卡片资源等场景）时回退旧接口并保留运维日志。
- **落盘策略不变**：仍写 `<会话绑定工作区>/.feishu4dsh/inbox/<createTime-hash>/<文件名>`，随回复附路径提示。

## 0.4.3 (2026-08-27)

**兼容性修复：撤下 dsh-std 阶段 1 双轨产物**

- **影响**：装有 `@dsh-std/adapter-dsh` 的宿主在安装本插件后启动失败——标准清单声明的入口是阶段 1 占位实现，不满足适配层的 `defineFacet(...)` 对象契约（默认导出需为含 `activate/deactivate?/snapshot?` 的 FacetModule）。legacy 路径不受任何影响。
- **修复**：从发布面整体移除 `dsh-plugin.json`、标准入口与其配套校验脚本/CI 步骤；待真实实现经 spike 验证后再随新版本回归。
- **建议**：使用本插件无需安装任何 dsh-std 包；此前因该问题移除过 adapter-dsh 的部署可直接恢复正常配置。

## Unreleased

**R17：提权/发文件审批卡片跟随来源话题**

- **修复**：`approval/request` 与群聊 `send_file` 审批卡片此前硬编码裸发到聊天根，不进话题；现改为锚定**发起申请的会话当前轮的入站消息**（`{replyTo, replyInThread: true}`），与普通回复同规则。
- **防错锚定**：仅当发起会话是该聊天的当前会话且存在本轮锚点时才进话题；`/cd`、`/new` 后旧会话迟到的审批保持原落点（聊天根），不会锚进错误话题。
- 测试：新增 R17-a/R17-b 回归，共 **148/148** 通过。

**R18：飞书会话默认 standard 预设**

- 飞书通道新建会话显式使用 `standard` agent 预设（完整工具集：fs/search/subagent/workflow），不再继承部署默认的 `minimal`；"需求文档 → 后台 subagent 执行"协作自此可在飞书跑通。既有会话不受影响，`/new` 或新话题后生效。
- 发布脚本悬空引用扫描加固：内部文档名匹配不再要求 `.md` 后缀（修复一处历史提法漏检）。
- 新增后台任务协作手册（需求文档 → subagent 执行 → 验收的完整流程与模板）。

## 0.4.2 (2026-08-26)

**R16：`/new` 语义收敛——只开新会话**

- **变更**：`/new` 现在只清空当前工作区的会话上下文（generation +1 换新 sessionId）；不再清除该会话的 `/model` pin，工作区绑定保持不变（此前也未重置）。模型 pin 由 bridge 持有（`state.selections`），跨会话重开保留并自动装回新 agent。
- **迁移**：此前可借 `/new` 清除 pin 回到部署默认模型；如需指回请显式 `/model <provider>/<model>`。`/model default`（把当前选择存为部署默认）语义不变。
- 测试：新增回归「`/new` keeps the `/model` pin into the fresh session」，共 **146/146** 通过。

## 0.4.1 (2026-08-25)

**R13：私聊话题回复归属修复（入站批合并）**

- **修复**：私聊中创建话题后，dsh 的回答落到私聊根而不进话题。根因是飞书 SDK 入站**600ms 文本批合并**（`mergeBatch` 取批次最后一条的 messageId/threadId）——话题消息与相邻主界面消息同时到达时丢失 thread_id。修复：`channelOptions` 增加 `safety.batch.text.delayMs: 0` 关闭批合并窗口（`chatQueue.enabled` 只能串行不能关闭该窗口）；新增 `tests/adapter.spec.ts` 回归。

**R14：中文路径兼容加固（写权限误申请）**

- **修复**：含中文（全角空格 U+3000 / 多余空格 / NFC 变体）的工作区路径导致 dsh 「明明有写权限却反复申请写权限」且 feishu4dsh 无任何异常提示。
  - `src/workspaces.ts`：新增 `normalizeWorkspacePath`（NFC + 逐段剥离全部 Unicode 空白，含 U+3000）；`canonicalPath` / `resolveWorkspaceDirectory` 回退前先尝试规范化拼写（覆盖任意层级，不再只处理末段 ASCII 空格）。
  - `src/bridge.ts`：绑定工作区时若配置拼写被规范化，**报告异常**并**回写 canonical 路径**自愈（dsh 沙箱 workspace-write 写权限根 = 会话 header.cwd，回写后新会话以正确 cwd 创建，沙箱根与 `/status` 对齐）。
  - workspaces 测试新增 R14 九项。

## 0.4.0 (2026-08-25)

**R12：远程仓库管理定稿 + CI 修复 + 版本发布**

- **远程同步边界二次定稿（模型 A）**：GitHub 仅发布测试过、去敏的白名单快照；主仓 main 为内部全量权威，解除对 origin 的 upstream 跟踪，**不得直接 push 主仓到远程**。
- **沉淀 git 管理经验**：「全量 / 去敏 / 远程」三个仓库的职责与同步规则定稿，含本次事故教训与后续约定。
- **CI 修复**：`pnpm-workspace.yaml` 的 `allowBuilds` 由占位符改为 `protobufjs: true`，修复 `pnpm install` 报 `[ERR_PNPM_IGNORED_BUILDS] Ignored build scripts: protobufjs@7.6.5` 导致每次 push 后 CI 全红的问题。
- 文档去敏：`docs/CONFIG.md` 移除对内部规格「R11 规格 §0」的悬空引用，改为指向公开的 TROUBLESHOOTING §3。

**R11：模型/工作区切换加固**

- **完成 R10-d（默认工作区兜底）**：默认工作区本身失效（目录被删/手改配置/空串）时，`ensureBinding` 三级兜底——坏值 → 默认工作区 → 守护进程 cwd，逐级控制台告警；`/status` 显示的工作区与 Agent 实际可写目录保证一致，不再出现「落到宿主自身目录」的紊乱复发入口。
- **`/cd` 接入 ACL 门控**：与 `/ws add`、`/model` 一致——配置 `approvers` 时仅名单内可切换，未配置时由会话驱动者操作；无权时回复 `cdNoPermission` 文案。配置了 `approvers` 的群聊为有意收紧。
- **并发去重**：`ensureAgent` 以 in-flight promise 合并同一 agentKey 的并发创建，紧邻消息不再可能对同一 sessionId 双建 agent；`dispose` 会先等 in-flight 创建落地再统一释放。
- **旧会话尾事件抑制**：`/cd`（或 `/new`）后，前一会话迟到的输出/摘要/错误不再混入当前回复流；审批卡片路由不受影响。
- 明确结论并写入文档：模型与工作区切换均无需 `/new`，且 `/new` 会清除该会话的模型 pin。
- 测试：新增 R11-a/b/c/d/e 五项回归，共 **134/134** 通过。

**R10：工作区路径校验与控制台兼容性更新**

- 工作区路径校验与规范化：`/cd`、`/ws add` 之外进入的工作区路径（含 `chatWorkspaces` / 新话题继承）使用前会校验为真实存在的目录；含错误空格（如 `20260730 - 示例目录`）或指向不存在目录的路径，会回退默认工作区并告警，避免 `/status` 显示的工作区与 Agent 实际沙盒目录不一致。
- 版本兼容：文档从 dsh `0.1.0-rc.6` 更正为当前实际验证的 dsh `0.1.1-rc.2`。

## 0.3.0 (2026-08-19)

**手机侧管理工作区**：不必再改配置文件重启，直接在飞书里添加/移除可用工作区。

- 新增 `/ws add <路径>`：把一个已存在的目录登记为可用工作区（含存在性/目录校验），之后即可 `/cd` 进入；`/ws` 列表中可见；经 settings 持久化，重启保留。
- 新增 `/ws remove <名称或路径>`：移除 `/ws add` 添加的工作区；默认与宿主注册的工作区受保护不可移除。
- **权限门控**：`/ws add`/`/ws remove` 沿用审批 ACL——配置了 `approvers` 时仅名单内可操作；未配置时由会话驱动者操作（私聊即本人）。群聊建议配置 `approvers`。
- `cdNotAllowed` 提示同步指引「可用 /ws add 添加」。
- **修复（Bugfix）**：新建 Agent 时未向 `agents.create()`/`agents.resume()` 传入 `agentOptions`（默认 provider/model），导致飞书会话报 `agent "..." has no provider/model`。现改为读取 `agentDefaultModel.currentSelection()` 作为 `agentOptions` 传入（`bridge.ensureAgent`）。详见 `docs/TROUBLESHOOTING.md` §1。
- 测试：工作区区 6 项 + 修复 2 项（默认模型传入 / 无默认服务降级），共 **91/91** 通过。

## 0.2.1 (2026-08-19)

**`/help` 命令分组与来源标识**：此前频道命令与 dsh 宿主命令混排、来源不清。现在按「feishu4dsh 频道命令 / dsh 宿主命令」分组输出，每条命令说明后附来源标识（`[频道]` / `[dsh]`），一眼可辨命令归属。`/status` 描述同步更新为「会话 / 当前工作区 / 模型」。测试 83/83 通过。

## 0.2.0 (2026-08-19)

**多工作区支持**：此前所有会话共用同一个 `workspace`；现在会话身份升级为 **(scope × workspace × generation)**，可以在飞书（含手机端）里为每个聊天切换工作区。

- 新增 `/ws`：列出可用工作区（默认 + 宿主 `workspaceRegistry` 注册项），标记当前/默认。
- 新增 `/cd <名称或路径>`：切换当前会话的工作区；目标须为默认、已注册或位于 `workspaceRoots` 之内，否则拒绝（fail-safe）。
- `/status` 增强：输出会话 id、会话粒度、当前工作区（名称+路径）与模型。
- 切换经 settings `chatWorkspaces` 持久化，重启后恢复；切回原工作区时复用其会话、不串上下文。
- 新模块 `src/workspaces.ts`（纯函数：目录构建 / 合法性校验 / `/cd` 解析）；`src/sessions.ts` 按 (scope×workspace) 生成 agentKey / sessionId。
- `host.ts` 新增 `workspaceRegistry` 契约；`config.ts` 新增 `workspaceRoots` / `chatWorkspaces`。
- 测试：新增 workspaces 单测与 bridge 工作区切换集成测试，共 **82/82** 通过。

## 0.1.1 (2026-08-19)

- **重命名**：`dsh-feishu-channel` → **`feishu4dsh`**（npm 包名、Cordis 插件名、settings 命名空间、日志前缀、运行时收件箱目录 `.feishu4dsh/` 同步更新）。
- 新增 `docs/PUBLISHING.md`（发布到 GitHub / npm 的操作指南）与 `.github/workflows/ci.yml`。

## 0.1.0 (2026-08-19)

首个可工作版本（developer preview，对齐 dsh `0.1.0-rc.6`）。

- Cordis 插件骨架（`plugin.yaml` 等价为 package.json 的 `dsh.bundle.patch` + `cordis.patch.yml`）
- WebSocket / Webhook 双传输（基于官方 SDK `LarkChannel`）
- 会话映射：chat / chat-thread / chat-sender 三种作用域；重启可恢复；`/new` 重置
- 回复渲染：`stream` 流式（SDK markdown stream）与 `card` 聚合两种模式；流式去重
- 工具审批卡片：允许/拒绝按钮、转发拦截、超时 fail-closed、审批人名单
- 出站 `send_file` 工具：私聊直发、群聊逐次审批卡片
- 入站媒体收件箱（`.feishu4dsh/inbox/`）：文件名清洗、大小上限、路径注记
- 路径安全：词法包含 + realpath 双段校验，失败文案不泄露宿主绝对路径
- 授权收窄：sender/group 白名单 + approvers；启动时打印可达范围
- 中英双语文案（`locale: auto/zh-CN/en-US`）
- 57 项单元测试全绿
