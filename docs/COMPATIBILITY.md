# feishu4dsh / SHE 兼容矩阵

> 更新：2026-12-15 ｜ 当前连接器版本：`0.28.0`
> 机器可读声明：[`compatibility.json`](../compatibility.json)

## 1. 发布与依赖固定

feishu4dsh 独立发布，发布 tag 为 `connector-v<version>`，不与 SHE core /
companion 版本号绑定。连接器只通过公开的 `@she/protocol`、`@she/client` 与
`gateway.v1` 通信。

当前版本固定精确依赖（不使用 semver 范围）：

| package | version | source pin | SHA-256 |
|---|---|---|---|
| `@she/protocol` | `0.1.3` | SHE `v0.1.4-packages.1` GitHub Release tarball | `e5ab433c6e0212db07bfdba6fc4552e5cf1809625b54ab5f32e256e004509d0b` |
| `@she/client` | `0.1.4` | SHE `v0.1.4-packages.1` GitHub Release tarball | `79c1894ed2fe4fe139c796e768b73ee7c54241c36b24e7258cfbfeb9bbdf4dbf` |

`package.json` 与 `pnpm-lock.yaml` 均固定到上述不可变 tarball；发布快照同时提供
`compatibility.json` 与 `SHA256SUMS-feishu4dsh-<version>.txt`。

发布包必须由 `scripts/pack-connector-release.sh` 生成：先 `tsc -b` 产出 `lib/`，再
`npm pack`；`SHA256SUMS` 只允许写 tarball basename，禁止写入宿主
临时绝对路径。

## 2. 兼容矩阵

| feishu4dsh | `@she/client` | `@she/protocol` | gateway protocol | SHE packages release | 状态 / 能力 |
|---|---|---|---|---|---|
| `0.28.0` | `0.1.4` | `0.1.3` | `gateway.v1` | `v0.1.4-packages.1` | 当前；dsh `0.2.1-rc.2` 与 `0.3.0-rc.2` 双代适配（§7） |
| `0.27.3` | `0.1.4` | `0.1.3` | `gateway.v1` | `v0.1.4-packages.1` | 已取代；包含 `lib/` 的发布包，checksum 仅使用 basename |
| `0.27.2` | `0.1.4` | `0.1.3` | `gateway.v1` | `v0.1.4-packages.1` | 已撤回；tarball 缺 `lib/` 且 checksum 含临时绝对路径 |
| `0.27.0` | `0.1.3` | `0.1.2` | `gateway.v1` | `v0.1.3-packages.1` | 已取代；审批阶段 A/B，本地类型镜像 |
| `0.26.3` | `0.1.3` | `0.1.2` | `gateway.v1` | `v0.1.3-packages.1` | 旧版；DingTalk 可靠性/文件发送，无审批事件 |

## 3. SHE control-plane 契约

`0.28.0` 沿用已验证于 SHE `integration/approval-task-phase1 @ ca78b76` 的
SHE packages `v0.1.4-packages.1`。连接器依赖：

- `gateway.v1` handshake / health / snapshot / NDJSON events；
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

## 6. 验证边界

- `tsc -b`：通过；
- Vitest：**57 files / 579 tests**（0.27.3 发布基线为 552；R58–R81 累计新增 26 条 0.3 契约、流式、模型与门禁回归）；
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
