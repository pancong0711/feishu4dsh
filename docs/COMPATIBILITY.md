# feishu4dsh / SHE 兼容矩阵

> 更新：2026-12-29 ｜ 当前连接器版本：`0.31.2`
> 机器可读声明：[`compatibility.json`](../compatibility.json)

## 1. 发布与依赖固定

feishu4dsh 独立发布，发布 tag 为 `connector-v<version>`，不与 SHE core /
companion 版本号绑定。连接器只通过公开的 `@she/protocol`、`@she/client` 与
`gateway.v1` 通信。

当前版本固定精确依赖（不使用 semver 范围）：

| package | version | source pin | SHA-256 |
|---|---|---|---|
| `@she/protocol` | `0.1.4` | SHE `v0.1.6-packages.1` GitHub Release tarball | `6456df3b787dca58f83e7aaec8d03913ea7944615cfcee4dcde72fe87bcd6f40` |
| `@she/client` | `0.1.6` | SHE `v0.1.6-packages.1` GitHub Release tarball | `ece643b6367fb1ed06f02cc218854ff1ef4e5b54eedd5a6aaeb56c4720e51cec` |

`package.json`、`pnpm-workspace.yaml` overrides 与 `pnpm-lock.yaml` 均固定到上述不可变
tarball；发布快照同时提供 `compatibility.json` 与 `SHA256SUMS-feishu4dsh-<version>.txt`。

> 2026-12-25：SHE 已发布 `v0.1.6-packages.1`（`@she/protocol 0.1.4` / `@she/client 0.1.6`，
> 同批 dev release `0.8.64-dev.1`）。`0.30.1` 完成 pin/lockfile/兼容矩阵升级；任务身份字段、
> `GatewayMessageResult.conversationKey` 与 `TaskTerminalEnvelope` helper 现由 pinned 协议直接
> 提供，`src/integrations/she/task-terminal.ts` 委托公开 helper 并保留同格式 fallback 兼容旧包混装。

> 2026-12-27：`0.30.2` 修复 2026-12-27 连接核查报告的 feishu4dsh 侧 P0/P1 项：飞书话题目标缺
> `replyTo.messageId` 时 fail-closed 并输出结构化诊断；普通卡片目标经 `card-target-store` 持久化，
> 重启/缓存淘汰后可恢复，未知卡片拒绝降级为群聊级 SHE interaction；钉钉文本通道按签名去重 +
> throttle 发送过程摘要，并新增 `FEISHU4DSH_WORKER_TASK_DISPLAY` / `DINGTALK4DSH_WORKER_TASK_DISPLAY`。

> 2026-12-28：`0.31.0` 补齐钉钉端实时执行过程：新增 AI Card OpenAPI 客户端
> （`createAndDeliver` / `update`、QPS 退避、正文裁剪）；普通消息受理后立即回执并把
> `outTrackId` 交给任务折叠控制器复用；SHE 模式状态卡单卡刷新、DSH 模式 `stream()` 节流刷新
> 同一张卡；卡片权限/模板/QPS 不可用时自动回退 throttle 文本摘要。新增
> `DINGTALK4DSH_CARD_{MODE,TEMPLATE_ID,MAX_CONTENT_CHARS,STREAM_INTERVAL_MS}` 与
> `DINGTALK4DSH_PROGRESS_MAX_SUMMARIES`，文本摘要节流默认调整为 2000ms。

> 2026-12-28：`0.31.1` 修复跨仓库兼容误报：SHE 按 `card.outbound` 启用交互式卡片选择器，
> 而钉钉通用 `CardRenderIntent` 仍降级文本且未实现 `TOPIC_CARD` 回调；`0.31.1` 不再声明
> `card.outbound`，任务进度 AI Card 仍通过 `canUpdateTaskProgress` 与
> `extensions.dingtalk.card='ai-card'` 工作。

> 2026-12-29：`0.31.2` 修复钉钉入站文件下载：真实 `downloadUrl` 为 `http://*.oss-*.aliyuncs.com/...`
> 时不再被旧版 HTTPS-only 校验拒绝，改为优先升级 HTTPS、失败回退原 HTTP；重定向改为手动逐跳校验
> host 白名单；入站 `robotCode` 缺失时回退 `DINGTALK_CLIENT_ID`（AppKey）。

发布包必须由 `scripts/pack-connector-release.sh` 生成：先 `tsc -b` 产出 `lib/`，再
`npm pack`；`SHA256SUMS` 只允许写 tarball basename，禁止写入宿主
临时绝对路径。

## 2. 兼容矩阵

| feishu4dsh | `@she/client` | `@she/protocol` | gateway protocol | SHE packages release | 状态 / 能力 |
|---|---|---|---|---|---|
| `0.31.2` | `0.1.6` | `0.1.4` | `gateway.v1` | `v0.1.6-packages.1` | 当前；钉钉入站 HTTP(S) 签名下载（HTTPS 优先/失败回退）与 `robotCode` AppKey 回退；不声明 `card.outbound`，任务进度 AI Card 保留 |
| `0.31.1` | `0.1.6` | `0.1.4` | `gateway.v1` | `v0.1.6-packages.1` | 已取代；不声明 `card.outbound`（通用卡片/回调未实现），任务进度 AI Card 保留 |
| `0.31.0` | `0.1.6` | `0.1.4` | `gateway.v1` | `v0.1.6-packages.1` | 已取代；钉钉 AI Card 受理回执、SHE 状态卡单卡刷新、DSH 流式卡片、失败自动回退文本摘要；含 `card.outbound` 误报 |
| `0.30.2` | `0.1.6` | `0.1.4` | `gateway.v1` | `v0.1.6-packages.1` | 已取代；飞书话题回复锚点 fail-closed、普通卡片目标持久化与安全降级、钉钉 throttle 过程摘要、Worker 展示配置 |
| `0.30.1` | `0.1.6` | `0.1.4` | `gateway.v1` | `v0.1.6-packages.1` | 已取代；SHE packages pin 升级、canonical `TaskTerminalEnvelope` helper、Task Origin 冲突 fail-closed、artifact 身份/Origin 与 artifact-first Worker 回归 |
| `0.30.0` | `0.1.5` | `0.1.3` | `gateway.v1` | `v0.1.5-packages.1` | 已取代；任务目标路由/任务树继承、终态信封与状态卡完整身份、Worker 子任务默认抑制；新控制面加法字段结构兼容 |
| `0.29.0` | `0.1.5` | `0.1.3` | `gateway.v1` | `v0.1.5-packages.1` | 已取代；飞书 + 钉钉入站附件上传（`/v1/attachments`）；dsh 双代适配 |
| `0.28.1` | `0.1.4` | `0.1.3` | `gateway.v1` | `v0.1.4-packages.1` | 已取代；无真实 `@she/client.uploadAttachment`，入站附件在运行时明确报不支持 |
| `0.28.0` | `0.1.4` | `0.1.3` | `gateway.v1` | `v0.1.4-packages.1` | 已取代；dsh `0.2.1-rc.2` 与 `0.3.0-rc.2` 双代适配（§7） |
| `0.27.3` | `0.1.4` | `0.1.3` | `gateway.v1` | `v0.1.4-packages.1` | 已取代；包含 `lib/` 的发布包，checksum 仅使用 basename |
| `0.27.2` | `0.1.4` | `0.1.3` | `gateway.v1` | `v0.1.4-packages.1` | 已撤回；tarball 缺 `lib/` 且 checksum 含临时绝对路径 |
| `0.27.0` | `0.1.3` | `0.1.2` | `gateway.v1` | `v0.1.3-packages.1` | 已取代；审批阶段 A/B，本地类型镜像 |
| `0.26.3` | `0.1.3` | `0.1.2` | `gateway.v1` | `v0.1.3-packages.1` | 旧版；DingTalk 可靠性/文件发送，无审批事件 |

## 3. SHE control-plane 契约

`0.31.2` 使用 SHE packages `v0.1.6-packages.1`（`@she/client 0.1.6` / `@she/protocol 0.1.4`；
任务身份、Terminal helper、共享工作区与 Sandbox 事务类型同步到该发布集）。连接器依赖：

- `gateway.v1` handshake / health / snapshot / NDJSON events；
- 入站附件上传：
  - `POST /v1/attachments?fileName=<name>&mediaType=<type>`，body 为原始字节；
  - 返回服务端签发的 `AttachmentRef`，连接器放入 `GatewayMessageEvent.attachments` /
    `GatewayCommandInvocation.attachments`；
- 任务事件身份/终态字段（SHE 控制面 2026-12-24 起，`@she/protocol 0.1.4` 已公开类型）：
  - `title/seq/parentTaskId/rootTaskId/resultPath/sourceAgentId/sourceAgentRole` 与 `workspaceId/teamGroupId/agentSessionId`；
  - `task.completed` / `task.failed` 的 `terminalEnvelope`（canonical `TaskTerminalEnvelope`）；
  - `GatewayMessageResult.conversationKey`（principal-scoped Origin）；
  - `artifact.created` 同样携带完整任务身份与 Origin；
  - `topicId` 为可选标签，仅用于唯一无冲突的兼容回退；connector 对缺失字段向后兼容；
- 顶层 `type: "approval"` 事件：
  - `approval.requested`
  - `approval.evaluated`
  - `approval.resolved`
  - `approval.cancelled`
  - `approval.expired`
  - `approval.reply_failed`
- 审批 API：
  - `GET /v1/approvals/:approvalId`
  - `POST /v1/approvals/:approvalId/resolve`
  - `POST /v1/approvals/:approvalId/cancel`
- signed actor headers（可选启用）：
  - actor kind `user`
  - actor id `feishu:<open_id>`
  - HMAC-SHA256 canonical payload
  - `SHE_APPROVAL_ACTOR_SECRET_FILE` 两侧共享，0600/0400

## 4. 升级与回滚

- 升级连接器时必须同时升级到表中固定的 `@she/client` / `@she/protocol` tarball；
- SHE 不应在运行时自动解析 mutable npm tag，只安装经校验的 connector release 资产；
- `0.29.0` 起入站附件依赖 `@she/client 0.1.5+` 与 SHE `/v1/attachments`；回滚到 `0.28.x`
  时文件消息会返回明确的“当前 @she/client 不支持入站附件上传”，不会静默发占位符；
- `0.28.0`（含 `0.27.x`）的审批卡片映射存储在 `FEISHU4DSH_TASK_STATE_DIR/approvals/`，回滚到
  `0.26.x` 会保留该目录但审批能力不生效，不影响普通消息与 DingTalk 历史状态；
- 回滚前先停止 connector，避免旧版本读取新版审批事件游标后继续写入。

## 5. SHE 协同检查（2026-12-15 dsh 0.3.0-rc.2 升级 / dsh-web 下线）

SHE 侧本轮变更（sandbox 内 dsh `0.2.2-rc.5 → 0.3.0-rc.2`、下线 `dsh-web` recipe 与 Web adapter）
不触碰 `gateway.v1`，因此 feishu4dsh **无需改 connector 代码、无需为本次升级发版**。协同结论：

| 检查项 | 结果 | 依据 |
|---|---|---|
| F1 无 `dsh-web` / sandbox recipe 硬编码 | ✅ 通过 | `src/**`（含 `src/gateway/**`、`src/integrations/she/**`、`src/platforms/dingtalk/**`）零命中；connector 不创建/选择 recipe、不做 runtime 名称映射或帮助文案；对外只按服务端返回展示 |
| F2 gateway.v1 契约未变 | ✅ 通过 | `compatibility.json` 仍为 `gatewayProtocol=gateway.v1`、`@she/protocol 0.1.3`、`@she/client 0.1.4`（tarball pin + SHA256 不变）；依赖的 `/v1/messages`、`/v1/events`、`/v1/snapshot`、`/v1/health`、`/v1/hello`、`/v1/approvals/:id{,/resolve,/cancel}` 全部在册 |
| F3 同一 connector 版本联调回归 | 🚧 离线部分已过 | 离线套件（SHE 边界/gateway/事件/审批/TaskFold/release pin）**11 files / 58 tests** 全过；真机 hello→消息→事件流→审批一轮需 SHE 侧变更后联调（见 §5.1） |
| F4 capability 驱动降级 | ✅ 通过 | 握手以 `/v1/hello` 的 `protocolVersion` + `capabilities` 为准（`missingCapabilities`），Agent/runtime 一律取服务端返回，不假设某个 runtime 存在；少返回一个 Agent 自然按「无此 Agent」处理，无需新增错误分支 |
| F5 发布与 pin 协同 | ⏸ 不适用本轮 | 本次 dsh 升级不触发 connector 发版；若后续因其他需求发版，仍需按 §1 提供不可变 tarball + basename-only `SHA256SUMS` + `@she/*` 版本声明，SHE 侧再更新 companion pin |

保留说明：文档/CHANGELOG/cordis.patch.yml 注释中出现的 `dsh-web-app` 指 **dsh 官方 bundle 包名**
（preset/disable 清单的上游参考），与被下线的 `dsh-web` 服务无关，不构成 runtime 绑定。

### 5.1 待联调记录（SHE 侧变更合入后执行）

| 检查项 | 结果 | 备注 |
|---|---|---|
| `/v1/hello` 握手与 capability 协商 | 待联调 | 期望与升级前一致 |
| 普通消息 → Task → 事件流 → 最终回复 | 待联调 | |
| `/list`、`/status` 等直接命令 | 待联调 | |
| TaskFold 与 `RenderTarget` / `taskId`+`topicId` 关联 | 待联调 | |
| 顶层 `type=approval` 事件 + resolve/cancel | 待联调 | actor 断言 `feishu:<open_id>` HMAC-SHA256 |
| DingTalk 分支同契约回归 | 待联调 | 可选 |

### 5.2 A2/E1/E2 协同（2026-12-24）

上游需求与实施记录保存在内部工作单中（不进入发布快照）；以下为对接公开口与验收结果。

| 检查项 | 结果 | 依据 |
|---|---|---|
| SHE 侧协议/事件字段与 helper | ✅ 已核实 | `packages/protocol/src/gateway.ts`、`task-terminal.ts`；control-plane 映射与任务树授权 |
| 目标路由 A2 | ✅ 已实现 | `taskTargets → conversationTargets → 任务树 → 唯一无冲突 topic 回退`；多窗口/无 connectorId PWA fail-closed + 诊断 |
| 任务身份/终态 E1 | ✅ 已实现 | `TaskFoldState` schema-1 加法字段；`terminalEnvelope` 优先 + 同格式 fallback；状态卡/fallback 含完整 taskId |
| Worker 子任务 E2 | ✅ 已实现 | 默认 `summary-only` 抑制 standalone 正文/artifact；显式 visible 时带 `Worker:` 归属；事件/artifact 幂等 |
| 跨平台回归 | ✅ 通过 | Feishu + DingTalk 共享 runtime/task-fold；67 files / 710 tests |
| 新 packages pin | ✅ 已升级 | `0.30.1/0.30.2/0.31.0/0.31.1/0.31.2` pin 到 SHE `v0.1.6-packages.1`（`@she/protocol 0.1.4` / `@she/client 0.1.6`），`package.json` / `pnpm-workspace.yaml` / `pnpm-lock.yaml` / `compatibility.json` 一致 |

## 6. 验证边界

- `tsc -b`：通过；
- Vitest：**67 files / 710 tests**（0.31.2；含 A2 目标路由、E1/E2 终态渲染、canonical protocol helper 门禁、artifact 身份/Origin、话题锚点 fail-closed、卡片目标持久化、钉钉入站 HTTP(S) 下载/重定向校验、钉钉 AI Card 状态卡/回执/DSH 流式/文本降级，以及 `card.outbound` 能力广告诚实性回归）；
- **boot 级门禁**：`bash scripts/boot-smoke.sh`（用已安装宿主自身的 `composeEntries` 复现真实组合，断言无抛错的代际表达式、无可挂载的 `list_agents` 行、`not found` 类告警 ≤1）；已并入 `publish-snapshot.sh check`。
- approval 专项使用 SHE 公开 approval fixtures 与真实 UDS HMAC header 兼容回归；
- 真实 Feishu App + SHE control plane + agent runtime 联调仍需在两侧发布环境中执行；
  验收项以 CHANGELOG 与 connector release notes 为准。

## 7. dsh 宿主兼容（R58/R79/R80/R81 双代适配）

| dsh 宿主 | 状态 | 说明 |
|---|---|---|
| `0.2.1-rc.2` | 已验证（含 boot smoke） | 模型切换走 `system-prompt/assemble` + `agent/request` 瀑布；`list_agents` 表面与 v0.27.3 一致；组合零告警 |
| `0.3.0-rc.2` | 已真机部署 + R81 修复 | Model 路由改由 Agent 自持 `model.current()/select()`；实时增量走 `agent/assistant-stream`；补丁层不再放 `!!js` 代际门（§7.1） |

同一发布包同时兼容两代：桥层按 `agent.model.select` 是否可用选择 Model 写入路径；bundle patch 同时保留
0.2.1 的 `modelSelectionSettings` 与 0.3 的 `modelSelection`/`modelDiscovery` 配置键。宿主 `.d.ts` 契约门禁可用
`FEISHU4DSH_DSH_PACKAGES=<解包后的 @deepseek-ai 目录> vitest run` 在升级前对 0.3 发布包运行。

### 7.1 `list_agents` 的抑制口径（R80 A1 → R81 真机修正）

dsh 0.2.1 的 `dsh-base` 带 host 层 `tool-subagent-list-agents` 行
（插件 `@deepseek-ai/dsh-tool-subagent-control/list-agents`，模型面工具 `list_agents`）。
v0.27.3 用 bundle 层的 disable 把它压掉，因此该工具对所有会话（含语义为「仅持久 shell」的
`minimal`）不可用。dsh 0.3.0-rc.2 同时删除了该行与该包的 `./list-agents` 子路径导出。

**R81 结论：补丁层不做代际判定，只保留一条静态同名 disable。** 两条 loader 事实决定了这一点：

1. **补丁目标按 id 静态解析**：`applyEntryPatches`（cordis-plugin-include / dsh-app-boot）先查 id、
   之后才求值任何 `!!js`，所以普通 `- id: ... / disabled:` 覆盖根本无法条件化；
2. **条目选项在 Loader 自己的 entry ctx 上求值**：`_resolveDisabled` → `with (ctx) { eval(expr) }`，
   而 cordis 4.2 下每个 Context（含 `ctx.root`）都是代理——未声明名的 SET 抛
   `cannot set property "…" without provide`、GET 抛 `… without inject`，插件无法向该作用域发布属性；
   加之同级条目并发挂载，即使能写也不保证求值时已存在。

v0.28.0 曾在 insert 行上放 `!!js` 代际表达式，真机（dsh 0.3.0-rc.2）表现为每次启动：

```
feishu4dsh: could not publish dshVersion=0.3.0-rc.2; …
dsh: warning: 1 entry did not activate
feishu4dsh-tool-subagent-list-agents (…): disabled expression failed: cannot get property "dshVersion" without inject
```

即门禁从未生效、只留下噪声（安全语义仍是 fail-closed，但设计意图落空）。再插一条自有 id 的行同样无效：
顶层 `- insert:` 需要锚点 id 存在，否则又是一条告警。

**当前口径**：

| 宿主 | base 行 | 本包 disable | 结果 |
|---|---|---|---|
| dsh ≤0.2.x | 存在且同名 | 落地生效 | `list_agents` 不可用（与 v0.27.3 完全一致） |
| dsh 0.3.0-rc.2 | 已被上游删除 | 落空 → **一条已知告警** | `list_agents` 不可用（上游本就删了行与导出） |

`runtime.classifyDshGeneration()` / `hostExportsListAgents()` / `publishDshVersion()` 仍保留，用于 TS 侧判定与诊断：
版本解析顺序 `$FEISHU4DSH_DSH_VERSION` → `$DSH_HOME/profiles/$DSH_PROFILE/node_modules/@deepseek-ai/dsh[-app-boot]/package.json`
→ 本包依赖图 → 常见全局位置；非 semver 值拒绝并提示一次。在 cordis 4.2 profile 下写入被静默忽略
（不再逐次启动告警），因为已无任何补丁表达式依赖它。**若将来 loader 提供真正的运行时启用能力，再考虑恢复代际门。**

**已知可接受告警（仅此一条）**：dsh 0.3 组合出现
`dsh: [feishu4dsh] patch: entry "tool-subagent-list-agents" not found`——与本仓历史上的 `tool-ralph` 落空同类，
不影响启动、组合结果与工具面。删除这条 disable 会让 0.2.1 重新泄漏 `list_agents`，故必须保留
（见 `docs/TROUBLESHOOTING.md` §11）。

**发布门禁**：`scripts/boot-smoke.sh` 用**已安装宿主自己的** `composeEntries` 复现真实组合，断言
①无会抛错的代际表达式、②无可挂载的 `list_agents` 行、③`not found` 类告警不超过这一条；
已并入 `scripts/publish-snapshot.sh check`。

### 7.2 能力差异一览

| 能力 | dsh 0.2.1 | dsh 0.3.0-rc.2 |
|---|---|---|
| `list_agents` 工具 | 不可用（base 行被静态 disable，同 v0.27.3） | 不可用（上游删除该行与 `./list-agents` 导出；本包也不再插自有行） |
| 会话内模型切换 | `system-prompt/assemble` + `agent/request` 瀑布 | `agent.model.select()`（覆盖瀑布会被宿主拒绝） |
| 实时正文/思考增量 | `agent/assistant-stream`（旧日志另有 `assistant/chunk`） | `agent/assistant-stream` |
| 子代理模型选择配置键 | `modelSelectionSettings` | `modelSelection` / `modelDiscovery` |


## 8. 0.29.0 入站附件发布收口与钉钉接入（2026-12-21）

- **F4D-REL-01**：`@she/client` 切换到 `0.1.5`、`@she/protocol` 重新固定到同一
  `v0.1.5-packages.1` 发布集，`package.json` / `pnpm-lock.yaml` / `compatibility.json` 三处一致；
- **F4D-REL-02**：connector 版本提升到 `0.29.0`，release tag `connector-v0.29.0`；
  实际发布资产由 `scripts/pack-connector-release.sh` 生成；
- **F4D-REL-03**：`tests/she-client.spec.ts` 增加真实包门禁——导入依赖中的真实
  `SheClient`，确认 `uploadAttachment` 存在，并通过 fake SHE UDS 完成
  zip 上传 → `AttachmentRef` → `/v1/messages` 占位符文本 + 附件透传；
- **F4D-REL-04**：README / CONFIG / TROUBLESHOOTING 已移除“飞书入站附件未实现”的旧限制；
- **钉钉入站**：在同一共享管线（`src/attachments.ts` + `src/integrations/she/inbound-attachments.ts`）
  上接通 `DingTalkStreamTransport` → `DingTalkFileApi.downloadMessageFile()` → SHE 上传；
  `file.inbound` / `image.inbound` 仅在 transport 支持下载时声明。
- 验证：`tsc -b` ✓；`vitest run` **61 files / 632 tests** ✓；真实 `@she/client 0.1.5`
  `uploadAttachment` 门禁通过。真实钉钉租户权限/回调格式仍待真机联调。

## 9. 0.30.1 SHE packages v0.1.6 收口（2026-12-25）

- SHE 已发布 dev `0.8.64-dev.1` 与 packages `v0.1.6-packages.1`；connector 固定
  `@she/protocol 0.1.4` / `@she/client 0.1.6`，同步 `package.json`、`pnpm-workspace.yaml`
  overrides、`pnpm-lock.yaml` integrity 与 `compatibility.json`；
- `task-terminal.ts` 运行时委托 pinned `@she/protocol` 的 canonical helper，新增真实包 helper 门禁；
- 合入 R86 路由冲突/歧义 fail-closed、verbose 终态与 Worker 口径，以及 R87 artifact-first
  Worker 身份/Origin 回归；
- 验证：`tsc -b` ✓；Vitest **64 files / 673 tests** ✓；快照门禁与 release tarball 见发布资产。

## 10. 0.30.2 飞书话题/卡片可靠性与钉钉过程摘要（2026-12-27）

- **飞书话题出站锚点**：`feishu-port.ts` 对 `conversation.kind=thread` 或带 `threadId` 的目标强制要求
  `replyTo.messageId`；缺失时抛 `feishu_reply_anchor_missing` 并输出
  `conversationId/conversationKind/conversationThreadId/replyTo.*/chatId/chatType/options=none`，
  不再静默发送到群聊根区；runtime 渲染错误追加 `eventId/taskId/connectorId/principalId/conversationKey` 上下文。
- **普通卡片目标持久化**：新增 `SheCardTargetStore`（Memory/File，0600 原子写），
  `renderAndRemember` 对 card/form/approval 及首次状态卡记录 `messageId → RenderTarget`；
  `targetForMessageDurable()` 跨重启和 512 条内存淘汰恢复；未知卡片或 chat 不匹配时只记录诊断并在
  点击卡片锚点安全提示，不向 SHE 提交群聊级 interaction。
- **钉钉过程摘要**：`TaskFoldController` 对 `canUpdateStatus=false` 按 `progressSignature` 去重并经
  throttle 发送中途摘要；`taskProgressNoticeText()` 附最近 progress/tool/artifact 步骤；
  Worker 摘要带 `Worker: <id>` 归属，最终正文/文件仍受 `workerTaskDisplay` 控制；关闭时只 flush
  待发送计时器，避免重复终态文本。
- **配置**：`FEISHU4DSH_WORKER_TASK_DISPLAY` / `DINGTALK4DSH_WORKER_TASK_DISPLAY`
  （`summary-only` / `visible`，默认 `summary-only`，非法值启动失败）。
- 验证：`tsc -b` ✓；Vitest **66 files / 685 tests** ✓；去敏快照门禁与 release tarball 见发布资产。

## 11. 0.31.0 钉钉 AI 卡片实时执行过程（2026-12-28）

- **API 客户端**：`card-api.ts` 封装企业应用 token、`POST /v1.0/card/instances/createAndDeliver`、
  `PUT /v1.0/card/instances` 与 `PUT /v1.0/card/streaming`；群聊 `IM_GROUP` / 单聊 `IM_ROBOT`
  投放模型、10 QPS 限流、`QpsLimit` 2s 退避重试与错误脱敏；`card-render.ts` 负责 Markdown
  归一化、正文裁剪（默认 8000）与 `flowStatus` 映射。
- **SHE 模式**：普通消息受理后立即回执（卡片初态或短文本）；`TaskFoldController` 的
  `noteAcceptedReceipt()` 与 `accept()` 使用同 taskId 串行队列，事件先到/回执先到均不重复建卡；
  状态卡创建后按 `outTrackId` 刷新，运行中 `flowStatus=2`、完成 `3`、失败/取消/中断 `5`；
  卡片创建/更新失败当前事件即回退文本摘要，本进程后续保持文本模式。
- **DSH 模式**：`DingTalkDshPort.stream()` 在卡片可用时创建一张卡并按
  `DINGTALK4DSH_CARD_STREAM_INTERVAL_MS`（默认 1000ms）节流刷新，终态收口；正文超过卡片上限时
  保留头尾摘要并补发完整 Markdown；卡片失败回退原缓冲后一次发送。
- **文本降级**：`DINGTALK4DSH_PROGRESS_THROTTLE_MS` 默认 2000ms；
  `DINGTALK4DSH_PROGRESS_MAX_SUMMARIES` 默认 6，限制每任务非终态文本摘要，终态不受限。
- 配置：`DINGTALK4DSH_CARD_MODE`（`auto`/`off`）、`DINGTALK4DSH_CARD_TEMPLATE_ID`、
  `DINGTALK4DSH_CARD_MAX_CONTENT_CHARS`、`DINGTALK4DSH_CARD_STREAM_INTERVAL_MS`，以及 Cordis
  `dingtalkCard*` 四项；`--check-config` 摘要同步且不输出 secret。
- 验证：`tsc -b` ✓；Vitest **67 files / 705 tests** ✓；真实钉钉租户卡片权限/模板/单聊群聊 E2E
  与 QPS/长度实测仍待真机验证。

## 12. 0.31.1 钉钉 `card.outbound` 能力广告修复（2026-12-28）

- **问题**：0.31.0 在卡片模式可用时声明 `card.outbound`，但通用 `CardRenderIntent` 仍被
  `renderIntentAsText()` 压成文本，且没有 `TOPIC_CARD` 回调到 SHE interaction 的映射。SHE
  command-service 按 `card.outbound` 启用交互式 `/model` 选择器，导致钉钉用户收到不可点击的
  文本按钮并失去明确的“不支持”提示。
- **修复（方案 A）**：`DingTalkChannelAdapter` 不再广告 `card.outbound`；任务进度 AI Card 仍由
  `canUpdateTaskProgress` 与 `extensions.dingtalk.card='ai-card'` 表达，状态卡创建/更新、受理
  回执与文本回退不变；通用卡片渲染与 `TOPIC_CARD` 回调待后续独立需求实现后再恢复能力广告。
- **测试**：卡片可用时能力集仅 `text.inbound/text.outbound/markdown.outbound`；通用
  `CardRenderIntent` 断言只调用 `sendText`、不调用 `sendCard`；SHE 卡片模式集成测试断言
  `gateway.status().capabilities` 不含 `card.outbound`。
- 验证：`tsc -b` ✓；Vitest **67 files / 706 tests** ✓；去敏快照门禁通过。

## 13. 0.31.2 钉钉入站 HTTP 签名下载链接修复（2026-12-29）

- **根因**：钉钉 `POST /v1.0/robot/messageFiles/download` 真实返回的 `downloadUrl` 为
  `http://*.oss-*.aliyuncs.com/...` 签名链接，旧版 `validateDownloadUrl()` 硬性要求 `https:`，
  导致入站文件在下载阶段即报 `dingtalk_inbound_download_url_invalid`。
- **修复**：接受 HTTP(S) 签名链接（仍拒绝其它 scheme、内嵌凭据与白名单外 host）；`http://`
  优先升级为 HTTPS，失败才回退原链接；重定向改为 `redirect: 'manual'` 最多 5 跳并逐跳校验；
  入站 `robotCode` 解析顺序为 payload → `DINGTALK_ROBOT_CODE` → `DINGTALK_CLIENT_ID`。
- **测试**：新增 HTTP→HTTPS 升级、HTTPS 失败回退 HTTP、非法 scheme/凭据/重定向 SSRF、
  `robotCode` 回退及真实 Stream 回调端到端下载回归。
- 验证：`tsc -b` ✓；Vitest **67 files / 710 tests** ✓；去敏快照门禁通过。
