# 故障排查手册（Troubleshooting）

本手册收录 feishu4dsh 在真实部署中遇到过的故障、**问题根源**与**修复方法**，供后续排查与回归参考。每一条记录尽量包含：现象 → 定位 → 根因 → 修复 → 验证。

---

## 1. 飞书回复报错：`has no provider/model`

### 1.1 现象

在飞书（含手机端）向机器人发消息，机器人回错误：

```
agent "feishu-<sessionId>" has no provider/model: set AgentOptions.provider and AgentOptions.model or supply both via the agent/request waterfall
```

- 会话日志（`~/.dsh/sessions/.../session.jsonl.zstd`）里每个回合都以 `turn/end` 的 `reason.kind === "error"` 结束，没有任何 `request/header` 写出（即模型请求从未发出）。
- 同一部署下，**CLI（headless）与 Web（host-apiproxy）运行正常**，唯独**飞书（feishu4dsh）**新建的会话失败。
- 曾经正常工作的旧会话（同一部署早期建立）可正常使用，而**服务重启后新建的会话**失败。

### 1.2 定位过程

1. 先确认 LLM 配置本身没问题：`~/.dsh/settings.yaml` 中 `agent-default-model`（`provider: opencode-go`）与 `llm-pi-ai.providers.opencode-go`（含 `apiKeyEnv: OPENCODE_GO_API_KEY`、模型列表）均有效。
2. 用 headless 在相同工作目录实测一次模型调用，成功（说明 LLM 配置、凭据、模型路由都健康）。
3. 对比各入口创建 Agent 时**是否显式提供 provider/model**：

| 入口 | 创建时传入 `agentOptions: {provider, model}` | setup 中 `installModelSelection` |
|---|---|---|
| **headless**（`dsh-headless`） | ✅ 读取 `agentDefaultModel.currentSelection()` 传入 | ✅ |
| **Web**（`dsh-host-apiproxy`） | ✅ 同上 | ✅ |
| **飞书**（`feishu4dsh`） | ❌ 未传 | ❌ |

4. 查看框架源码（`dsh-agent-loop/lib/index.js`）`buildRequest`：

   - 请求配置的**种子**来自 `AgentOptions.provider/model`：
     ```js
     const route = { provider: this.options.provider ?? "", model: this.options.model ?? "" }
     ```
   - 随后进入 `agent/request` 瀑布；若没有任何监听者补上 provider/model，则：
     ```js
     if (!proposedConfig.provider || !proposedConfig.model)
       throw new Error(`agent "${this.id}" has no provider/model: …`)
     ```
   - `provider/model` 的默认值只能来自两条途径之一：**① 创建 Agent 时显式传入 `agentOptions`**，或 **② setup 中 `installModelSelection(...)` 注册的瀑布监听者**（从 `agentDefaultModel.currentSelection()` 取值）。

   feishu4dsh 两条途径都缺失，因此新建的 Agent 完全没有可用的 provider/model 种子。

### 1.3 问题根源（Root Cause）

**feishu4dsh 在 `bridge.ts` 的 `ensureAgent()` 创建/恢复 Agent 时，没有把默认的 provider/model 传入 `agents.create()` / `agents.resume()`。**

- feishu4dsh 只读 `agentDefaultModel` 用于 `/status` 展示（`modelLine`），却没有在 Agent 生命周期里把它交给运行时。
- dsh 框架**不会**（当前版本）自动为任何入口注入默认模型——headless 与 Web 都会主动读取 `agentDefaultModel.currentSelection()` 并传入，而 feishu4dsh 遗漏了这一环。
- 因此这是一个 **feishu4dsh 插件缺陷**，而非部署/配置问题：即使 `settings.yaml` 完全正确，飞书新建会话仍会失败。

### 1.4 修复方法（Fix）

在 `src/bridge.ts` 中：

1. 新增 `defaultModelOf(env)`，读取 `agentDefaultModel` 服务并把当前选择作为 `HostAgentOptions` 返回（服务缺失或读取失败时安全降级为空对象）：
   ```ts
   /** The deployment's current default provider/model selection, if advertised. */
   function defaultModelOf(env: BridgeEnv): HostAgentOptions {
     const defaults = env.host.get('agentDefaultModel') as HostDefaultModel | undefined
     if (defaults === undefined) return {}
     try {
       return defaults.currentSelection()
     } catch {
       return {}
     }
   }
   ```

2. 在 `ensureAgent()` 中把返回的 `agentOptions` 同时传给 `resume` 与 `create`：
   ```ts
   const agentOptions = defaultModelOf(env)   // ← 关键补丁
   try {
     handle = await env.host.agents.resume({ resumeSessionId: sessionId, agentOptions, setup })
   } catch {
     handle = await env.host.agents.create({
       sessionId,
       meta: binding.workspacePath === '' ? undefined : { cwd: binding.workspacePath },
       agentOptions,                          // ← 关键补丁
       setup,
     })
   }
   ```

3. 在 `host.ts` 的宿主契约里补充 `agentOptions`（`HostAgentOptions`）与 `resume/create` 的可选参数——插件保持自包含，仅依赖结构型窄契约，不 import 宿主源码包。

> 说明：官方 headless 与 Web 还额外调用 `installModelSelection()`（支持会话内模型切换）。feishu4dsh 当前**没有** `/model` 切换命令，采用「显式传入 `agentOptions`」这个最贴合现状、且与 `/status` 同数据源的最小修复即可；若未来增加模型切换能力，再补充 `installModelSelection`。

### 1.5 验证（Verification）

- **构建**：`npm run build`（`tsc -b`）通过，无类型错误。
- **单测**：新增 2 项桥层测试
  - 有 `agentDefaultModel` 服务时，新建 Agent 的 `agentOptions` 应为默认 `{provider, model}`；
  - 无 `agentDefaultModel` 服务时，`agentOptions` 安全降级为 `{}` 不抛错。
  - 合计 **91/91 通过**（原 89 + 新增 2）。
- **服务回归**：`systemctl --user restart dsh-feishu4dsh` 后服务 `active (running)`，飞书长连接正常（`connected as <机器人名>`），启动日志无新增错误。
- **真人回归**：重启后在飞书（含手机端）发送新消息，新建会话应能正常驱动默认模型返回回复；可用 `/status` 确认模型为部署默认模型。

---

## 附：如何复现 / 自检

- 若怀疑是同类问题，先在 CLI 用相同 `settings.yaml` 实测一次：
  ```bash
  cd <工作目录> && dsh --profile headless "hi"
  ```
  CLI 正常而飞书失败 → 大概率是 feishu4dsh 未向 Agent 传入默认模型（本手册 §1 所述）。
- 用 `dsh --profile feishu4dsh --dump-config` 可确认组合后的插件树；但注意默认 `agent-default-model` 的组合值是 `deepseek-official`，**用户层覆盖（settings.yaml 的 `agent-default-model`）在运行时由 settings 服务加载**，`--dump-config` 不反映它，需以实际运行行为为准。

---

## 2. 飞书话题会话“卡住”/长时间无回复

### 2.1 现象

- 手机飞书话题里给机器人发消息后，机器人长时间没有新消息；
- 服务本身 `active (running)`，WebSocket 连接正常；
- 会话日志里最后事件不是错误，而是 `tool/call`、`tool-workflow/agent-start`、`llm/retry-started` 等。

### 2.2 常见根因：同步长任务工具（如 `workflow`）阻塞了当前 turn

dsh 的某些工具（例如 `workflow`）会同步等待全部子任务完成才返回结果。期间：

- 主 Agent 的当前 turn 处于“等待工具结果”状态；
- feishu4dsh 只有在实时 `agent/assistant-stream` 帧（dsh 0.2.1+；旧日志为 `assistant/chunk`）、落账 `assistant/message` 或 `turn/end` 时才会向飞书输出；
- 工具执行中的中间进度不会主动推到飞书。

因此飞书侧看起来“卡住”，实际后台仍在工作。

### 2.3 如何判断

```bash
# 服务健康
systemctl --user status dsh-feishu4dsh

# 看最近会话日志是否还在推进
cd ~/.dsh/sessions
# 找到对应 session.jsonl.zstd，查看最后事件类型
zstd -dc <session>/session.jsonl.zstd | tail -5
```

如果看到：

- `tool/call` / `tool/result` 交替出现；
- `tool-workflow/agent-start` / `tool-workflow/agent-end` 数量持续增加；
- `llm/retry-started` 后仍有后续 `assistant/message`（或实时流式帧）；

说明任务仍在执行，不是死锁。

### 2.4 处理建议

- **立即停止**：在对应飞书话题里发送 `/stop`，可中断当前 turn；
- **长期避免**：长任务应改用 dsh 后台 `subagent` / `job`，让主会话先回复“已开始”，完成后通过通知再汇报；
- **不要**因为“看起来卡住”频繁重启服务，否则会中断正在执行的长任务。

### 2.5 典型实例

- 某会话正在运行 `workflow` 工具做批量图片转录，大量视觉子 Agent 长时间运行；
- 日志显示子任务持续推进（agent-start / agent-end 交替出现）；
- 服务 CPU/内存正常，属于**长时间同步工具调用**导致的“假卡住”。

---

## 3. 切换模型/工作区“不生效”，或工作区落到用户根目录

### 3.1 先记住两条结论（R11）

1. **切换不需要 `/new`**：`/model` 在下一轮 turn 生效；`/cd` 后下一条消息即进入新工作区会话。`/new` 只清空当前工作区的**上下文**，模型 pin 与工作区绑定都不受影响。
2. **模型 pin 按「会话 × 工作区」各自记忆**：`/cd` 到别的工作区后生效的是那个会话自己的模型（pin → 该会话日志 → 部署默认）。用 `/status` 核实当前值，属设计行为而非 bug。

### 3.2 现象：`/status` 显示的工作区与 Agent 实际读写目录不一致（如落在守护进程的启动目录）

排查顺序：

```bash
# 看服务日志有无路径校验告警
journalctl --user -u dsh-feishu4dsh -n 200 | grep 'not a real directory'
```

- 告警形如 `workspace '<坏路径>' for scope ... fell back to default '…'` → `chatWorkspaces` / 新话题继承的值失效，按提示补正后重启；
- 告警形如 `... (default '…' is not real either); using the daemon working directory '…' — fix the 'workspace' setting` → **配置里的默认 `workspace` 本身失效**（目录被删/改名/手改出错/空串），Agent 已兜底到守护进程 cwd，请尽快把 `workspace` 改为真实存在的目录并重启。

R11 之后 `binding.workspacePath` 恒为真实存在的目录，`/status` 显示 ≡ Agent 实际沙盒目录；若仍见不一致，请先确认运行的是包含该修复的插件版本。

### 3.3 现象：群聊里 `/cd` 提示「无权切换工作区」

R11 起 `/cd` 与 `/ws add`、`/model` 共用审批 ACL：配置了 `approvers` 时仅名单内成员可切换。让名单内成员执行，或调整 `approvers` 配置。
## 4. dsh web 打开/驱动飞书通道会话——输出错乱，甚至飞书端无法继续（单写入方约定）

**结论先行**：一个宿主会话只应有单一写入方。**请不要在 dsh web 中打开 `feishu-*` 前缀的会话并发送消息**——那会让 web 与飞书通道同时驱动同一会话。

### 4.1 为什么危险

- 桥层按「会话归属」而非「回合发起方」渲染事件：web 发起的回合会被当成聊天自己的输出流进群聊卡片，聚合摘要/Token 口径随之错位；
- 通道假定每会话单句柄：两端各跑一轮时流互相抢占、审批路由串扰；
- 最重后果：交错写同一会话日志触发上游封存竞态（end-seed / seq 撞号）→ **会话日志损坏，飞书端此后每条消息都失败**，需换新会话或处置损坏会话目录才能恢复。
- 敞口背景：v0.6.0 起通道会话会记账到工作区分组（修复 web「未分组」），`feishu-*` 会话因此在 web 列表可见可点——可见 ≠ 可安全双驱动。

### 4.2 症状速查

| 表现 | 判断 |
|---|---|
| 话题里出现"没头没尾"的回复/摘要数字异常 | 疑似 web 侧同会话有回合在跑 |
| `/new` 之前每条消息都报错、且日志见会话写入冲突痕迹 | 会话日志可能已损坏 |
| 群聊/私聊突然持续无响应，仅该话题受影响 | 先排除本条（换 `/new` 验证） |

### 4.3 处置与预防

1. **止血**：受影响话题执行 `/new` 开新会话；确认飞书端恢复后，旧会话仅作历史查阅；
2. **预防**：web 侧浏览历史请避免向 `feishu-*` 会话发送任何消息；需要长任务请在飞书话题内直接派活（后台 subagent 汇报自动回话题）；
3. **根治**：属宿主能力缺口（无会话归属/单写入方锁），插件侧无法单独设护栏——已登记为**长期修复目标 R31**（核查与方案候选见内部工作单），并在 README 安全边界处公示本约定。

## 5. preset「不生效」：`/mode` 切了模式，实际工具集不变（R38）

**现象**：`/mode minimal` + 新会话后，会话头记录 `agentPreset: minimal`，但模型实际拿到的工具集仍是全量（`request/header` 工具数恒定不变，如 26 个），minimal 也能调用 fs/subagent。

**判定**：`request/header` 是权威记录（飞书 `/status` 的"模式"一行来自插件自记的 `sessionPresets`，只说明**打算挂载什么**，不说明宿主实际装配了什么）。preset 要真正生效须三个条件同时成立，逐层排查：

| 层 | 排查点 | 缺失时的表现 |
|---|---|---|
| ① 注册表与声明 | 宿主组合里必须同时有 `agent-preset-registry` 行（`dsh-web-app` 同款）与目标 preset 的 `@deepseek-ai/dsh-agent-preset` 声明行（插件 API ≥ v0.10.0 出厂声明 `standard`/`minimal`；dsh ≤ 0.1.5 是旧 `dsh-agent-presets` 包，语义不同） | 无 registry → 无 `agentPresets` 服务，setup 跳过 mount；有 registry 无声明 → `Unknown agent preset: <id>`（0.2.0 文案）/ `available: none` |
| ② mount | 入口必须在 agent setup 里调用 `agentPresets.mount(agentCtx, presetId)`（旧版插件 (< v0.9.0) 从未调用） | 会话头有标签、agent 却未加入任何 preset——dsh 会打 `published without joining an agent preset` 告警 |
| ③ 宿主行让位 | 宿主模型面工具行（tool-bash/tool-fs/tool-subagent/tool-workflow/tool-goal/plan-mode 等）必须 `disabled: true` 让位给 preset 层 | 宿主行仍启用时工具面恒为宿主全量，preset 挂载与否都看不出差别 |

**处置**：①③都在插件 bundle patch（`cordis.patch.yml`，R38 起；R41 迁 0.2.0 口径）内——确认部署副本的该文件已同步（对照 `@deepseek-ai/dsh-web-app/cordis.patch.yml` 的 disabled 清单，0.2.0 为 24 条）；②升级插件 ≥ v0.10.0（dsh 0.2.0 线）/ v0.9.0（dsh 0.1.5 线，二者不可混装）。dsh `0.2.0-rc.2` 起预设不再内置，缺声明即报 `Unknown agent preset`。

## 6. `/model effort` 设置后不生效，或请求 400

**先分清三层，不要直接归因于 provider：**

1. **偏好层**：`/model effort` 是否显示了完整 `provider/model` 精确键，journal 是否有
   `reasoning effort for <provider>/<model> set to <level> ... (persisted=yes)`；
2. **请求层**：该会话下一次 `request/header.config.reasoningEffort` 是否等于目标档位；
3. **wire/provider 层**：请求带 effort 后是否报
   `native reasoning control reasoning_effort is not allowed`（或同类 400）。

`/model effort` 无参查看现在会同时显示偏好、最近请求实测值、宿主支持档位，可先据此
判断断在哪一层。若 journal 显示 `persisted=no`，说明只改了内存，重启会丢失。

**关于 `opencode-go` 的旧结论已修正（R55，2026-11-19 真机）**：
`opencode-go/deepseek-v4.1-flash` 在请求头携带 `reasoningEffort: high` 时成功完成并
产生 reasoning；历史 62 次该路由请求头缺席的主因是精确键缺失，而不是整个 provider
拒绝参数。不要再按“opencode-go 一定拒绝”统一清除偏好。

**处置**：

- 精确键缺失：确认当前模型用 `/model` 显示为 `provider/model`，再执行
  `/model effort <level>`；查看反馈与 journal 的 `persisted=yes`；
- 设置成功但下轮 header 不改：升级到包含 R55 修复的版本（历史 header effort 粘滞、
  `default` 清键 deep-merge 复活两个缺陷已修）；旧版可临时切模型/开新会话解除粘滞；
- 确实出现 400：这是**具体模型/具体网关时点**问题。执行 `/model effort default`
  清除该精确键（R55 起会持久化 unset），并记录 provider、model、请求时间与错误原文；
  换模型/通道验证，不要泛化为整个 provider。

## 7. 调 `subagent` 报 `modelSelectionSettings requires … in the Host scope`

**现象**：让模型派子代理（`subagent` / `subagent_fork`）时本轮直接失败，报：

```
tool-subagent (@deepseek-ai/dsh-tool-subagent): tool-subagent: modelSelectionSettings
requires @deepseek-ai/dsh-tool-subagent/model-selection-settings in the Host scope
```

**判定**：这是**插件 bundle patch 缺行**，不是宿主 bug。preset `standard` 的 `subagent`
行开了 `modelSelectionSettings`，但提供 `subagentModelSelection` 服务的**宿主行**
（`@deepseek-ai/dsh-tool-subagent/model-selection-settings`）没有一起挂上。

坑点在于**组合期不报、运行期才炸**：该校验发生在每个 `agent/created` 的 standing
composition 分支，所以 `dsh --dump-config` 全绿、服务也能正常 `connected as …`，
只有真正派子代理那一次才失败。

**处置**：升级 feishu4dsh 到含本修复的版本（v0.15.1+）。急用可就地热修——在部署副本
`~/.dsh/profiles/<profile>/cordis.patch.yml` 的 `- insert:` 段里补：

```yaml
    - id: subagent-model-selection-settings
      name: '@deepseek-ai/dsh-tool-subagent/model-selection-settings'
```

然后 `dsh --profile <profile> --dump-config | grep subagent-model-selection-settings`
确认该行出现在 `preset-standard` **之前**（宿主层），再重启服务。该设置默认
`enabled: false`，所以补上后子代理行为与之前一致，不会擅自放开选模型。

## 8. 每轮直接失败：`unknown prompt variable "{{cwd}}"`（升级 dsh 后）

**现象**：新会话第一轮就失败，日志/回复里是：

```
unknown prompt variable "{{cwd}}" in section "deployment:persona-suffix";
registered variables: provider, model
```

**原因**：dsh 0.2.1 的提示词插值器只注册 `provider` 和 `model` 两个变量，
`cwd` **不再提供**（当前目录改由工作目录服务以 user 上下文注入）。persona 里残留
`Your working directory is {{cwd}}.` 这类写法时，**提示词组装阶段**就抛错——
发生在任何模型请求之前，所以是"整轮直接失败"，跟模型、网络都无关。

**处置**：升级 feishu4dsh 到 v0.15.2+（已删除该行）。急用可就地热修——打开部署副本
`~/.dsh/profiles/<profile>/cordis.patch.yml`，找到 `preset-standard` 里的 `persona`，
**删掉 `suffix:` 那一行**，只保留 `prefix`（`{{model}}` 是合法变量，不要删）：

```yaml
          - id: persona
            name: '@deepseek-ai/dsh-persona'
            config:
              prefix: You are a coding agent powered by the {{model}} model.
```

重启服务即可。删掉这行不会丢失工作目录信息：dsh 的工作目录服务会另外提供当前目录。

## 9. 升级 dsh 0.3 后出现 `patch: entry "tool-subagent-list-agents" not found`

**现象**：宿主机升到 dsh `0.3.0-rc.2` 后启动日志多出一行
`dsh: [feishu4dsh] patch: entry "tool-subagent-list-agents" not found`，但服务照常
`bootstrap` → `connected`，功能正常。

**判定**：**已知可接受告警**。dsh 0.2.1 的 `dsh-base` 带 host 层 `tool-subagent-list-agents`
行（模型面工具 `list_agents`），插件必须禁用它，否则 `list_agents` 会泄漏进所有会话
（含语义为「仅持久 shell」的 `minimal`）；dsh 0.3.0-rc.2 已删除该行与该包的
`./list-agents` 子路径，于是禁用补丁在 0.3 上落空并留下这一条告警——与历史上
`tool-ralph` 落空同类，不影响启动、组合结果与工具面。

**处置**：无需处理，也不要删这行 disable（会让 0.2.1 重新泄漏）。同一位置**不要**改用
`!!js` 代际表达式：cordis 4.2 的 context 代理对未声明名一律抛错，插件无法向 Loader 求值
条目选项所用的作用域发布属性，只会带来 `disabled expression failed` +
`warning: 1 entry did not activate` 的噪声。若确实不接受这条告警，只在 profile 层对本包条目做
同 id 覆盖，不要修改部署副本里的 bundle patch（升级会被覆盖）。详见 `docs/COMPATIBILITY.md` §7.1。
## SHE 入站附件：文件没有进入沙箱 / 报“connector 没有上传附件内容”

**现象**：飞书里给机器人发送 zip / 图片等文件后，SHE 回复
“检测到平台附件占位符，但 connector 没有上传附件内容”，或 Agent 说沙箱里找不到文件。

**先看 connector 的明确错误**：修复后的 `feishu4dsh-gateway` 不会把只有占位符的消息交给 SHE；
下载、限额、上传或 client 能力不足都会直接在原会话回一条错误。

| 现象/错误 | 判定 | 处理 |
|---|---|---|
| `当前 @she/client 不支持入站附件上传` | 运行环境里的 `@she/client` 过旧（缺 `uploadAttachment`） | 升级到包含 `/v1/attachments` 上传的 `@she/client` 与 connector 版本；`--version` / `--check-config` 核对 |
| `文件大小 ... 超过单文件上限 ...` | 超过 `FEISHU4DSH_MAX_INBOUND_ATTACHMENT_BYTES` | 调大 connector 的单文件上限，并同步调大 SHE `SHE_ATTACHMENT_MAX_BYTES`；两侧默认均为 10 MiB |
| `附件总大小 ... 超过上限 ...` | 单条消息总量超过 `FEISHU4DSH_MAX_INBOUND_ATTACHMENT_TOTAL_BYTES` | 减少同条消息附件数量/大小，或同步调整两侧上限 |
| `附件数量超过上限` | 单条消息资源数超过 `FEISHU4DSH_MAX_INBOUND_ATTACHMENTS` | 拆分成多条消息发送 |
| `下载附件失败（...）` | 飞书消息域资源接口失败：`im:resource` 权限、资源被撤回、消息 ID 缺失等 | 确认应用已开通 `im:resource` 与消息读取权限并已发布；让用户重发文件；查看 connector 日志中的具体 API 错误 |
| `上传附件失败（invalid_request: ...）` | SHE 拒绝上传（超限、文件名/类型非法、token/权限等） | 保留错误里的 code/message；核对两侧大小上限、SHE token 权限与 connectorId 绑定 |
| 无报错但 Agent 找不到文件 | connector 上传成功，问题在 SHE 沙箱物化或 Agent 未读 prompt 路径 | 看 Agent prompt 的 `[SHE task attachments]` 路径应为沙箱只读 `/inbox/attachments/<taskId>/<hash-fileName>`（host workspace 为 `.she/attachments/<taskId>/<fileName>`）；用 `/mailbox show <message-id>` 确认附件引用；再查 SHE 任务日志的 attachment materializer / broker `inbox-files` |
| 沙箱内文件 SHA-256 与上传文件不一致 | 平台侧下载/转码异常或物化链路问题 | 对照 connector 上传日志（不打印字节）、SHE `$SHE_HOME/state/attachments/` 的 sha256 与沙箱内 `sha256sum` 结果，逐段定位 |

补充：

- 文件字节只在 connector 内存中短暂停留，不写入 connector 磁盘、不进入日志或状态接口；
- 钉钉入站附件已接入同一共享管线（见下方「钉钉入站附件排障」），失败同样明确回告原会话；
- 测试/排障可用 `--check-config` 查看脱敏后的 `inboundAttachments` 数值（不输出凭据）。

## SHE connector 状态矩阵（feishu4dsh standalone）

| 现象 | 判定 | 处理 |
|---|---|---|
| `/health` 200，`/status.ok=false` | 进程活着，但飞书或 SHE 未就绪 | 读 `/status` 的 `transport` / `she.lastError`，不要当成已连接 |
| `/ready` 503 | 未就绪 | 看 `/status` 分项；修复后重试 |
| `process.state=running`，`transport.connected=false` | 飞书长连接未建立/重连中 | 检查 App ID/Secret、机器人能力和网络 |
| `she.state=unavailable` | SHE socket/token/health/hello 失败 | 检查 socket、token 权限、协议版本和 SHE 服务 |
| `she.lastError.code=protocol_mismatch` | gateway.v1/能力不兼容 | 升级两侧到兼容矩阵版本 |
| `status endpoint not enabled` | 未设置 `FEISHU4DSH_HEALTH_PORT` | 这不是 connector 不健康；按需配置状态端口 |
| env 文件权限错误 | `config_file_insecure` | `chmod 600 <env-file>`，再 `--check-config` |
| 需要无浏览器诊断 | SSH/systemd 场景 | `--check-config` / `--doctor-json` / `--status-json` |
| 发文件后报“connector 没有上传附件内容”或沙箱无文件 | 旧 connector / 限额 / 下载上传失败 | 见上节「SHE 入站附件」；升级后 connector 会回明确错误而不是只发占位符 |

companion 托管时只传 env 文件路径；connector 前台运行，关闭 PWA 不影响连接。

## 钉钉 connector 常见问题（首期）

| 现象 | 判定 | 处理 |
|---|---|---|
| 启动报 `dingtalk-stream is not installed` | 可选 SDK 未安装 | 在 connector 运行环境执行 `pnpm install --frozen-lockfile`，确认 optional dependency `dingtalk-stream` 已装入 |
| `DINGTALK_CLIENT_ID and DINGTALK_CLIENT_SECRET are required` | env 文件或进程环境缺凭据 | `dingtalk4dsh-gateway --check-config --env-file <path>`；确认文件为 0600 |
| 群聊消息无响应 | 默认要求 @ 机器人 | 在群里 @ 机器人，或显式设置 `DINGTALK_REQUIRE_MENTION=false`；不要绕过平台 ACL |
| `DingTalk reply webhook is unavailable for this target` | 收到消息后未保存 sessionWebhook，或回复目标已过期 | 重新在会话中发消息触发新回调；首期不做 OpenAPI 主动推送 |
| `DingTalk text connector does not support card updates` | DSH 显式 `output: card` 路径调用通用卡片接口；默认 `output: stream` 已走 AI Card 流式刷新 | 将 DSH `output` 保持 `stream`（默认）；钉钉任务过程卡不需要 `output: card` |
| 日志 `AI Card unavailable, falling back to text`，只有文本过程摘要 | 卡片权限/模板/投放目标不可用，或 `DINGTALK4DSH_CARD_MODE=off` | 检查钉钉应用互动卡片/AI 卡片权限、模板 ID、`robotCode` 与单聊/群聊目标；修复后重启 connector。自动降级路径会保留最终正文，不会丢消息 |
| `dingtalk_card_target_unsupported` | 单聊缺 `senderId` 或群聊缺 `conversationId`，或 `robotCode` 为空 | 确认入站消息携带发送者/会话身份；配置 `DINGTALK_ROBOT_CODE` 或让 Stream payload 自带 robotCode |
| `dingtalk_card_create_failed` / `dingtalk_card_update_failed` / `dingtalk_card_rate_limited` | 卡片模板不可用、无投放权限、QPS 限流或实例已失效 | 先用 `--check-config` 核对 `cardMode`/`cardTemplateId`；查 connector 日志中的上游 message；QPS 限流会自动退避 2s 重试一次 |
| 状态中 `ok=false` 且 `she.lastError.code=she_capability_missing` | SHE 缺少 connector 必需能力 | 升级 SHE 或 connector；不要只看 HTTP 200 |
| 多钉钉机器人路由串线 | 多个实例用了相同 `DINGTALK_CONNECTOR_ID` | 每个机器人实例配置唯一 `DINGTALK_CONNECTOR_ID`，且一实例一进程 |
| env 文件权限不安全 | `config_file_insecure` | `chmod 600 <env-file>` 后重试 |

钉钉 `sessionWebhook` 是临时回复通道，不进入 SHE 数据库/日志/prompt。当前能力：
`text.inbound`、`text.outbound`、`markdown.outbound`；transport 支持入站下载时声明
`file.inbound`、`image.inbound`；artifactReader + sendFile 可用时声明 `file.outbound`。**不声明 `card.outbound`**：AI Card 目前只用于任务进度状态卡；通用卡片渲染与 `TOPIC_CARD` 回调未实现。

## 钉钉入站附件排障

| 现象/错误 | 判定 | 处理 |
|---|---|---|
| 收不到用户发的文件/图片，或用户只收到占位符 | connector 版本过旧 / 未收到媒体回调 | 升级到含钉钉入站附件的版本；确认钉钉应用已订阅机器人消息回调且机器人具备消息文件读取/下载权限 |
| `当前 @she/client 不支持入站附件上传` | connector 内真实 `@she/client` 低于 0.1.5 | 升级 connector 到 0.29.0+，确认安装包内 `@she/client` 为 0.1.5；`--version` 与启动日志核对 |
| `dingtalk_inbound_robot_code_missing` | 入站回调未携带 `robotCode`，且未配置 `DINGTALK_ROBOT_CODE`，clientId 也为空 | 在 env 文件配置 `DINGTALK_ROBOT_CODE` 并重启；企业内部应用机器人未配置时会回退使用 `DINGTALK_CLIENT_ID`（AppKey） |
| `dingtalk_inbound_download_host_not_allowed` | 钉钉返回的签名下载 URL host 不在白名单 | 确认是钉钉官方域名（默认 `dingtalk.com,aliyuncs.com,alicdn.com`）；如企业使用其它官方域，仅将其加入 `DINGTALK_ALLOWED_DOWNLOAD_HOSTS`，不要放开任意 host 或关闭 HTTPS |
| `dingtalk_inbound_download_url_invalid`（且钉钉返回 `http://...aliyuncs.com/...`） | 旧版把钉钉真实返回的 `http://` OSS 签名下载链接硬性判为非法 | 升级到包含该修复的 connector；修复后优先把 `http://` 升级为 HTTPS 下载，HTTPS 失败才回退原 `http://` 链接，并继续校验 host 白名单、拒绝内嵌凭据与非法重定向 |
| 群聊发文件后 agent 完全收不到、也没有错误提示 | 钉钉官方限制：群聊 @ 机器人不支持接收文件/语音/视频，仅人与机器人单聊支持文件 | 让用户在与机器人的单聊中发送文件；这不是 connector 可绕过的限制 |
| `dingtalk_inbound_file_too_large` / 超单文件/总量/数量上限 | 超过 `DINGTALK4DSH_MAX_INBOUND_ATTACHMENT_*` | 调整 connector 上限并同步 SHE `SHE_ATTACHMENT_MAX_BYTES`；默认两侧均为 10 MiB |
| `dingtalk_inbound_download_failed` | `downloadCode` 过期（消息过旧/重启后恢复 spool）、缺少机器人文件下载权限、网络问题 | 让用户重新发送文件；检查应用权限、网络与 connector 日志中的上游 code/message |
| 上传失败（`invalid_request`/超时/401/403/413/500） | 同飞书：SHE 限额、token、connectorId 绑定或网络 | 保留错误中的 code/message；核对 SHE token 权限与两侧限额 |
| 下载/上传成功但 DSH Agent 找不到文件 | DSH 路径的 inbox 落盘或 `maxReceiveFileBytes` 限制 | 查 bridge 日志与工作区 `.feishu4dsh/inbox/`；确认 `receiveFiles` 与 `maxReceiveFileBytes` |
| 错误提示没发到钉钉会话 | 回复用 `sessionWebhook` 已过期，或会话不可回复 | 查看 connector 日志的 `inbound attachment error could not be sent` / `dingtalk_session_webhook_expired`；让用户重新发消息 |

补充：钉钉签名下载 URL 与 access token 只存在于 connector 内存，不写入日志、状态、SHE 或
agent prompt；入站资源描述（`downloadCode`）仅写入 0600 spool 以支持重启恢复。

## SHE 任务进度折叠排障

| 现象 | 判定 | 处理 |
|---|---|---|
| 仍逐条收到 accepted/progress 消息 | 当前为 `verbose` 模式或运行旧版本 | 检查 `FEISHU4DSH_PROGRESS_MODE`；应为 `collapse` 或 `compact`，并确认启动日志版本 |
| 状态卡没有更新 | 飞书卡片 patch 权限/消息状态问题 | 查看 connector 日志中的 `feishu_card_update_failed`；更新失败达到上限后会退化为一条终态文本 |
| 最终正文重复出现 | 多个 connector 实例或 TaskFoldState 被删除 | 确认同一 connectorId 只运行一个进程；保留 `FEISHU4DSH_TASK_STATE_DIR`，不要手工清空 |
| final 文件重复发送 | TaskFoldState/artifact 幂等状态丢失 | 检查 `FEISHU4DSH_TASK_STATE_DIR` 是否可写、是否每次使用同一目录 |
| `needs_attention` 后没有继续更新 | 任务已进入非终态但后续事件未到 | 检查 SHE 是否在同一 taskId 上发送了 clarification 后的 progress |
| 消息串到其他飞书话题/窗口 | 0.30.0 之前按全局 `topicTargets[topicId]` 回退，后写窗口覆盖先写 | 升级 connector；日志出现 `ambiguous topic` 时说明同 topic 有多个窗口，connector 已 fail-closed 停止猜窗。核对事件 `connectorId`/`conversationKey` 与任务树 `parentTaskId/rootTaskId` |
| PWA/后台任务消息出现在飞书窗口 | 旧版把 `topicId` 当路由键 | 0.30.0 起无 `connectorId` 的事件不做 topic 回退；若仍出现，检查是否配置了外部 connector 注入的同 `connectorId` 事件 |
| Worker 子任务回复未单独出现 | 0.30.0 默认 `workerTaskDisplay=summary-only` | 设计行为：子任务只更新状态卡，正文/artifact 由根任务或 Coordinator 汇总；需显式开启 `workerTaskDisplay: 'visible'` 才带 `Worker: <id>` 单独发送 |
| 飞书话题回复落入群聊根区 / 日志出现 `feishu_reply_anchor_missing` | 话题 RenderTarget 缺少 `replyTo.messageId`；0.30.2 起 connector 改为 fail-closed | 检查入站消息的 `messageId`/`threadId`、SHE 事件中的 `conversationKey` 与 connector 日志里的 `conversationId/threadId/replyTo.*`；确认升级到 0.30.2+。connector 不会再静默发到根区 |
| 点击普通卡片提示“SHE 交互上下文已失效” / 日志 `card interaction ... rejected` | 卡片目标未持久化、进程重启且状态目录被清理，或 `chatId` 不匹配 | 保留 `FEISHU4DSH_TASK_STATE_DIR/card-targets/`；让用户重新发送命令生成新卡片。connector 已拒绝把该点击降级为群聊级 SHE 交互 |
| 钉钉运行期间没有过程消息 | 运行旧版本、仍在文本模式且节流过大，或进度模式/事件源配置异常 | 升级到含 AI 卡片与受理回执的版本；默认 `DINGTALK4DSH_PROGRESS_THROTTLE_MS=2000` 并最多发 6 条非终态文本摘要。检查 connector 日志中的卡片回退与 `DINGTALK4DSH_PROGRESS_MODE` |
| 钉钉过程摘要过多 | 任务事件密集、卡片不可用且 `DINGTALK4DSH_PROGRESS_THROTTLE_MS` / `DINGTALK4DSH_PROGRESS_MAX_SUMMARIES` 配置过松 | 调大 `DINGTALK4DSH_PROGRESS_THROTTLE_MS`（默认 2000）或调小 `DINGTALK4DSH_PROGRESS_MAX_SUMMARIES`（默认 6）；同一任务按进度签名去重，但多个 Worker 各自产生摘要 |
| Worker 最终正文/文件未单独出现 | 默认 `workerTaskDisplay=summary-only` | 设计行为：Worker 进度摘要仍会显示并带 `Worker:` 归属，但最终正文/artifact 由根任务/Coordinator 汇总；需显式设置 `FEISHU4DSH_WORKER_TASK_DISPLAY=visible` 或 `DINGTALK4DSH_WORKER_TASK_DISPLAY=visible` |
| 终态消息没有任务头或标题显示 `未命名任务` | 上游事件缺 `title/seq/terminalEnvelope`，或运行旧 connector | 升级两侧；缺少 `title` 按规范回退 `未命名任务`，缺少 `seq` 显示 `#?`。检查 SHE 任务是否持久化了标题与 seq |
| 未知 stage 导致任务中断 | 不应发生 | connector 必须原样显示未知 stage；若中断请报 bug |
| `FEISHU4DSH_PROGRESS_MODE` 启动失败 | 配置值非法 | 只允许 `collapse` / `compact` / `verbose` |
| `FEISHU4DSH_WORKER_TASK_DISPLAY` / `DINGTALK4DSH_WORKER_TASK_DISPLAY` 启动失败 | 配置值非法 | 只允许 `summary-only` / `visible` |
| `DINGTALK4DSH_CARD_MODE` 启动失败 | 配置值非法 | 只允许 `auto` / `off` |
| `DINGTALK4DSH_CARD_MAX_CONTENT_CHARS` / `DINGTALK4DSH_CARD_STREAM_INTERVAL_MS` 启动失败 | 数值低于下限 | 正文上限须 `>=200`（默认 8000）；流式刷新间隔须 `>=200`（默认 1000，平台建议 >=800） |
| `DINGTALK4DSH_PROGRESS_MAX_SUMMARIES` 启动失败 | 配置值非法 | 须为 `>=1` 的整数（默认 6） |
| 钉钉只收到 `/model` 选项文本、没有可点击选择器 | 预期行为：连接器不声明 `card.outbound` | 当前 AI Card 仅用于任务进度状态卡；通用 `CardRenderIntent` 尚未原生渲染、`TOPIC_CARD` 回调未实现，待实现后再启用交互式选择器 |

