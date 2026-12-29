# 开发历史（HISTORY）

> 本文档面向仓库访客：说明这个项目是如何开发的、版本如何演进、以及为什么 git 历史呈现为「快照式」。逐条变更明细见 [CHANGELOG.md](CHANGELOG.md)。

## 一、这个项目是怎么开发的

本项目的全部代码与文档由 **DeepSeek Harness（dsh）Agent 会话协作**完成，人类所有者负责提需求、做决策与最终把关：

1. **需求先落文档**：每个可交付需求写成工作单（目标 / 改动边界 / 验收标准），无单不派工；
2. **后台子任务实施**：主会话把工作单派给后台 subagent 执行，会话保持畅通；
3. **评审与门禁**：主会话逐行评审 diff，并独立复核三道门禁——严格类型检查（`noUncheckedIndexedAccess`）、全量单测（vitest，离线不触网）、构建产物；
4. **回归纪律**：修任何 bug 必须同时固化一条覆盖该 bug 的回归测试；通道行为用假端口（FakePort）离线验证。

工程数据的一个切面：首版约 80 项测试，迭代至今 **400+ 项**，几乎每个版本都伴随新增强化与回归。

## 二、版本里程碑

| 版本 | 日期 | 主题 |
|---|---|---|
| 0.31.2 | 2026-12-29 | **钉钉入站 HTTP 签名下载链接修复**：接受 HTTP(S) 签名下载 URL，`http://` 优先升级 HTTPS、失败回退原链接，重定向手动逐跳校验 host 白名单；`robotCode` 缺省回退 `DINGTALK_CLIENT_ID`（AppKey）；67 files / 710 tests |
| 0.31.1 | 2026-12-28 | **钉钉 `card.outbound` 能力广告修复**：通用 `CardRenderIntent` 与 `TOPIC_CARD` 回调未实现前不声明 `card.outbound`，避免 SHE 在钉钉启用不可点击的交互式选择器；任务进度 AI Card 仍通过 `canUpdateTaskProgress` 与 `extensions.dingtalk.card='ai-card'` 工作；67 files / 706 tests |
| 0.31.0 | 2026-12-28 | **钉钉 AI 卡片实时执行过程**：AI Card OpenAPI 客户端（createAndDeliver/update、QPS 退避、正文裁剪）、SHE 受理回执与单卡状态刷新、DSH 流式卡片、卡片失败自动回退文本摘要、摘要预算/默认节流调整；67 files / 705 tests |
| 0.30.2 | 2026-12-27 | **飞书话题/卡片可靠性与钉钉过程摘要**：话题目标缺 `replyTo.messageId` fail-closed + 完整诊断；普通卡片目标持久化（Memory/File）、重启/512 淘汰恢复、未知卡片拒绝降级；钉钉文本通道去重+throttle 过程摘要与 Worker 归属，新增 Worker 展示配置；66 files / 685 tests |
| 0.30.1 | 2026-12-25 | **SHE packages v0.1.6 收口**：`@she/protocol 0.1.4` / `@she/client 0.1.6`（`v0.1.6-packages.1`）pin 与 lockfile 升级，启用 canonical TaskTerminalEnvelope helper；合入 Task Origin 冲突 fail-closed、artifact 身份/Origin 与 artifact-first Worker 回归；64 files / 673 tests |
| 0.30.0 | 2026-12-24 | **SHE 协同 A2/E1/E2**：事件目标路由（`taskTargets → conversationTargets → 任务树 → 唯一无冲突 topic`，多窗口 fail-closed）、任务身份/终态信封、状态卡完整 taskId、Worker 子任务默认 summary-only 与显式归属；新增 3 个测试文件，64 files / 662 tests |
| 0.29.0 | 2026-12-21 | **入站附件发布收口 + 钉钉入站媒体**：`@she/client 0.1.5` / `@she/protocol 0.1.3`（v0.1.5-packages.1）真实包上传门禁；DingTalk file/picture/audio/video/richText 回调归一化、`messageFiles/download`（robotCode + host allowlist + 流式限额）、spool resources、SHE 共享上传管线、DSH `downloadResource`、`file.inbound`/`image.inbound` capability 与配置；61 files / 632 tests |
| 0.28.1 | 2026-12-15 | **dsh 0.3 真机修复（R81）**：撤掉补丁层 `!!js` 代际门（cordis 4.2 context 代理使插件无法发布、真机每启动报 `disabled expression failed` + `1 entry did not activate`），`list_agents` 回到单条静态同名 disable（行为同 v0.27.3）；`publishDshVersion` 静默容错；新增 `scripts/boot-smoke.sh` 并并入发布门禁；57 files / 579 tests |
| 0.28.0 | 2026-12-15 | **dsh 0.3 双代适配（前瞻）**：Agent 自持 `model.current()/select()` 写入路径 + `agent/assistant-stream` 实时渲染；`list_agents` 改为「无条件 disable + 代际条件 insert」成对口径（修 0.2.1 泄漏、0.3 零挂载缺失子路径）；宿主版本/能力探测与契约门禁（真实 `applyEntryPatches` + 0.3 `.d.ts`）；57 files / 579 tests |
| 0.27.3 | 2026-12-11 | **修复发布打包**：tarball 纳入 `lib/`；checksum 去除临时绝对路径；新增强制构建/打包脚本；撤回 0.27.2 资产 |
| 0.27.2 | 2026-12-10 | **合并发布**：SHE 审批接入 + SHE packages 0.1.4 + DingTalk 0.26.2/0.26.3 可靠性/文件发送/网络加固；发布快照不回退远端已有能力；57 files / 552 tests |
| 0.27.1 | 2026-12-10 | **SHE 正式 packages 0.1.4**：protocol 0.1.3 / client 0.1.4；approval 类型收敛为公开 re-export，approval client 迁移到官方 signed actor API；task-level approval.resolved 作为 immediate event；审批提交树 52 files / 520 tests |
| 0.27.0 | 2026-12-10 | **SHE 审批事件与飞书审批卡片**：消费顶层 approval 流、permission/task_execution 卡、canonical once 按钮、resolve/cancel + HMAC actor、冲突刷新、持久化卡片映射与重启恢复；审批提交树 52 files / 519 tests |
| 0.26.3 | 2026-12-04 | **DingTalk 可靠性与文件发送**：入站 spool/ACK、会话 FIFO、webhook TTL/重试/分片、OpenAPI 文件发送与 md→docx、Node HTTPS + curl 回复回退；52 files / 529 tests |
| 0.26.1 | 2026-12-04 | **SHE client 0.1.3 升级**：NDJSON 事件流移除 30s HTTP 总超时；`@she/protocol` 0.1.2 改用正式 packages Release tarball；TaskFold/SHE gateway 兼容性回归；48 files / 500 tests |
| 0.26.0 | 2026-12-03 | **DingTalk 任务进度折叠**：复用 TaskFold core，DingTalk 文本终态状态摘要 + 最终正文、cursor/task state 持久化、artifact 明确降级；48 files / 500 tests |
| 0.25.0 | 2026-12-03 | **SHE 任务进度折叠**：`@she/protocol` 0.1.2、TaskFoldState/Controller、单状态卡折叠历史、最终正文优先级、final artifact 幂等、outcome/needs_attention、progressMode 与持久化恢复；47 files / 497 tests |
| 0.24.2 | 2026-12-03 | **dsh 插件兼容性加固**：v0.21.1→v0.24.2 全库审计、legacy 配置逐项一致、可选依赖隔离、无 SHE/DingTalk 依赖根入口 smoke、真实 profile `--dump-config`；44 files / 480 tests |
| 0.24.1 | 2026-12-03 | **SHE 契约对齐补丁**：入站 replyTarget、extensions.connector.replyTarget、DingTalk SDK doctor 检查；当前重点为 SHE 文本闭环，dingtalk4dsh DSH parity 暂缓；43 files / 476 tests |
| 0.24.0 | 2026-12-03 | **多 Connector 基础 + 钉钉 DSH/SHE 复用**：平台中立 ConnectorEvent/Identity/Capability/去重、connectorId/channel 隔离、统一 status additive 字段、钉钉 DSH ChannelPort 与 headless CLI/env/status、飞书默认不变；43 files / 475 tests |
| Unreleased | 2026-11-27 | **R72 唯一飞书 gateway + SHE 直连模式**：channel-core 抽取、standalone `feishu4dsh-gateway`、普通消息无需 `/she`、artifact/file 审批发送、SHE packages.1（protocol 0.1.1/client 0.1.2）；SHE `/v1/messages` 与 message→task/topic 回执关联已完成；多 agent 路由另列 |
| 0.23.1 | 2026-11-25 | **SHE 移除后对账**：清理构建残留、发布快照清理 lib、安装器恢复 FragmentPath 核对、`/info` 回归去硬编码；核心飞书 ↔ dsh 文件未变，377/377 |
| 0.23.0 | 2026-11-25 | **移除 SHE 业务**：`/she`、secretary、control-plane client、sandbox/broker 脚本与 `@she/*` 依赖迁出 feishu4dsh；只保留飞书 ↔ dsh 通道；`/info` 与安装器收敛；377/377 |
| 0.22.0 | 2026-11-25 | **SHE 独立控制面薄接入（实验，默认关闭）**：`she` 配置、health/hello、/she 透传、RenderIntent/表单/按钮回调、NDJSON 事件泵与 cursor/snapshot 恢复、task 里程碑、默认关闭双轨开关；SHE 不可达不影响普通聊天；469/469 |
| 0.1.0 | 2026-08-19 | 首个可用版本：WebSocket/Webhook 双传输、三种会话作用域（chat/chat-thread/chat-sender）、流式与聚合两种回复渲染 |
| 0.1.1 | 2026-08-19 | 更名 `feishu4dsh`；接入 CI |
| 0.2.0 | 2026-08-19 | **多工作区**：会话身份升级为 scope × workspace × generation，`/ws` `/cd` 手机端切换并持久化 |
| 0.2.1 | 2026-08-19 | `/help` 按来源分组标识（频道命令 / 宿主命令） |
| 0.3.0 | 2026-08-19 | 手机侧管理工作区（`/ws add/remove` + ACL 门控）；修复 Agent 默认模型注入 |
| 0.4.0 | 2026-08-25 | **切换链路加固**：默认工作区三级兜底、`/cd` 权限门控、并发创建去重、旧会话尾事件抑制；发布模型定稿 |
| 0.4.1 | 2026-08-25 | 私聊话题回复归属修复（入站批合并丢 thread_id）；中文路径兼容加固（全角空格 U+3000 规范化 + 配置自愈回写） |
| 0.4.2 | 2026-08-26 | `/new` 语义收敛（只开新会话，保留模型 pin）；审批卡片跟随来源话题；新会话默认完整工具集预设 |
| 0.4.3 | 2026-08-27 | 撤下 dsh-std 阶段 1 双轨产物（外部宿主启动失败修复），恢复单轨直至真实 adapter 验证 |
| 0.4.4 | 2026-08-27 | 用户消息资源改用 message-scoped API 下载（修复用户图片/文件 400） |
| 0.5.0 | 2026-08-28 | **体验对齐 dsh web**：`/status` 会话统计（模式 / 推理强度 / 轮次·步 / Token 累计）；修复 send_file 落聊天根；`/mode` 模式设置；`/model effort` 按模型推理强度 |
| 0.6.0 | 2026-08-28 | **会话管理（TUI 三件套）**：`/session` 列表 / 切回 / 重命名 / 归档（与 dsh web 共用归档集合）；修复重启后会话归零与"未分组"两项存量缺陷；启动版本日志 |
| 0.6.1 | 2026-09-02 | **修复带数据重启后全部会话操作抛错**：宿主深度冻结配置被按引用水合 → 水合边界重建注册表对象图 + agentKey 形状校验 + 冻结金丝雀 |
| 0.7.0 | 2026-09-02 | **交互卡片选择器**：/ws 点选进入 · /ws new 目录浏览新建 · /model 下拉分页点选 · /session 点选切回；点击以点击者身份过 ACL，文本命令全保留兜底 |
| 0.7.1 | 2026-09-04 | **点选卡配套**：/model 清单可在飞书端增删（add/del/自动学习/一键加入）+ 配置引导文案 + send_file 改按调用会话解析归属（修复偶发落错会话） |
| 0.7.2 | 2026-09-09 | **修复 /model 下拉点选静默失效**：select_static 回调改读 `action.option` 解码；点选解析与渲染同源；失效卡补提示 |
| 0.8.0 | 2026-09-11 | **思考过程可见**：回复卡片新增可折叠的 reasoning 面板（流式）+ 过程行止血（占位本地化、步数/耗时/工具计数）+ `showReasoning` 与 `/reasoning on\|off` 开关；私聊展开、群聊折叠 |
| 0.8.1 | 2026-09-14 | **修复会话恢复失败死循环**：恢复失败第一因进运维日志；新建撞"id 已占用"自动推进代际自愈（有界）并告知用户 |
| 0.9.0 | 2026-09-27 | **preset 真正生效 + effort 预校验**：agent preset 由宿主名册真实挂载（/mode 从此改变实际工具面；要求 dsh ≥ 0.1.5-rc.1）+ `/model effort` 按模型能力当场校验、确认文案显精确 provider/model 键 |
| 0.10.0 | 2026-10-01 | **迁移 dsh 0.2.0 预设机制**：`dsh-agent-presets` → `agent-preset-registry` + 出厂声明 standard/minimal（0.2.0 不再内置预设）；disable 清单对齐 24 行（`workflow-ptc` / `tool-plugin-manager`）；配置载体迁 per-profile patch |
| 0.10.1 | 2026-10-07 | **minimal 命令提示（R42）**：minimal 下 `/help` 列出 `/compact` 并提示 `/mode standard` 切换；直接调用 `/compact` 给出同样说明（保 minimal 省 token 的语义，不动 preset 组合） |
| 0.10.2 | 2026-10-07 | **R43 `/model del` 持久化修复 + 防呆**：删除即时落盘（此前重启后条目回来）；`remove` 成为 `del` 别名；带空白的伪目标回用法、不再 pin/写清单 |
| 0.11.0 | 2026-10-07 | **R44 持久化断链修复**：dsh 0.2.0 移除 `settings.register` 致 7 个持久化 hook 静默死亡（/mode 切换失效的根因）；迁 `settings.update` API + 运行时字段 volatile + 代次新鲜度核对 + 不可用告警 |
| 0.11.1 | 2026-10-08 | **R45 渲染链加固**：`turn/end reason:null` 空安全（0.2.0 中断收口不再抛错）；reset 补清 streamedTurns；宿主丢弃排队输入发回执（通道取消静默闸）；context-length 失败追加 `/compact`/`/new` 引导 |
| 0.12.0 | 2026-10-08 | **R46 频道 /compact**：minimal 零挂载的上下文压缩——摘要存档（.feishu4dsh/compact/，带时间戳）+ 新会话开场注入摘要与最近 N 轮原文（可附新问题）；standard 保持宿主 /compact；失败保上下文红线；挂起队列转发 |
| 0.12.1 | 2026-10-08 | **R46 审计修复**：/compact 收口判定收紧为 complete（取消/中断不再误存部分摘要）；pending 期间破坏性命令即时取消结算+挂起消息响亮丢弃；opener 失败兜底；README/TROUBLESHOOTING 补 /compact 口径 |
| 0.12.2 | 2026-10-09 | **R47 收口词表修复**：宿主真实键集是 `completed` 而 fixture 用了不存在的 `complete`，v0.12.1 收紧判定误锚假词表致 /compact 真机从未成功；修复+契约对账门禁（词表漂移 CI 红）+摘要卫生（meta 前缀剥离） |
| 0.13.0 | 2026-10-12 | **R48 长回复分片丢话题锚修复**：dsh 出站长文本整段交 SDK，而 SDK 分片只给首片带 `replyTo`，后续片落到聊天根；改为桥接层「带锚分片」（每片共用同一 `replyTo`）并移植加固分片器，确保任一片不超 SDK 阈值 |
| 0.14.0 | 2026-10-12 | **R49 卡片溢出多卡依次流式**：live reasoning 卡正文超预算不再"冻结头部+收口一次性群发全文"（导致中途静默、`/stop` 时集中爆发），改为滚动翻页续写、每张新卡带同一话题锚、建卡频控、收口只终态渲染 |
| 0.15.0 | 2026-10-21 | **R50 适配 dsh 0.2.1-rc.2**：四处宿主契约硬伤（cancel 结构化原因、`execute` 四参、归档集变取值器、观察租约）+ 三处退化（`session.events` 移除、`turn/end` 词表 5→7、patch 空指向）；R51 补 `ask_user` 表单卡通道；`host-contract` 升级为真实宿主 `.d.ts` 双层对账 |
| 0.15.1 | 2026-10-21 | **R52 子代理恢复可用**：preset `standard` 的 `subagent` 行开了 `modelSelectionSettings` 却漏抄提供该服务的宿主行，导致飞书侧一调子代理就报 `… requires @deepseek-ai/dsh-tool-subagent/model-selection-settings in the Host scope`（组合期不报、运行期才炸）；补齐宿主行并加配对回归门禁，保留子代理选模型能力 |
| 0.15.2 | 2026-10-24 | **R53 修复每轮直接失败**：preset persona 残留 0.2.0 时代的 `suffix: Your working directory is {{cwd}}.`，而 dsh 0.2.1 的提示词插值器只注册 `provider`/`model` 且对未知变量严格抛错（组装期、任何模型请求之前），删该行并加变量白名单门禁 |
| 0.15.3 | 2026-10-24 | **R54 preset 真实性门禁**：R52/R53 同类缺陷本机均复现不了（70/77 会话跑 minimal、`standard` 路径零流量，且缺陷在运行时非组合期、单测跑手写桩）；补两条防线——patch 生效值里的 `{{var}}` 必须在宿主注册集合内、两个 preset 的 persona 交给真实 `renderPrompt` 渲染（宿主不可达自动 skip）；逐 id 对账上游 preset 确认其余差异均为有意设计 |
| 0.15.4 | 2026-11-19 | **R55 effort 生命周期加固**：真机确认精确键存在时 opencode-go/deepseek-v4.1-flash high 已生效；修复历史 header effort 粘滞（改档/清档不生效）、`default` 清键被 settings deep-merge 保留（重启回魂）、持久化失败仍谎报成功；档位改为宿主能力驱动且不再放过 `max`；`/status` 分列偏好与最近请求实测；本地安装器补齐 dsh 同款模型切换 notice |
| 0.21.1 | 2026-11-24 | **R70-a user service 安装/检查**：`install-user-services.sh --dry-run/--check/--enable/--uninstall` 管理独立的 dsh-feishu4dsh 与 sandbox-broker user service，先发现实际 unit 位置再按需写入、支持 `--only`/`--replace`、env 文件与 socket health 检查、`pnpm services:check`；新增只读 `/info` 服务帮助；非 root、同账户边界写入帮助与文档；434/434 |
| 0.21.0 | 2026-11-24 | **R69 Sandbox Broker MVP**：Unix socket broker、固定 registry、sbx- 命名/自动编号、role/inbox/outbox、main actor、list/info/stats/start/stop/restart/destroy、消息路由；427/427 |
| 0.20.2 | 2026-11-24 | **R66 dev-env bootstrap**：`bootstrap-dev-env.sh --check/--install-pnpm` 检测 Node/pnpm/npm/corepack/lib，非 root 安装 pnpm；新增 LAN artifact share 设计基线；422/422 |
| 0.20.1 | 2026-11-24 | **R65-a onboarding/安装包文档逐行说明**：README 每条命令带用途注释；交互 CLI 增加选项 detail、确认说明；新增本轮测试清单（每命令带说明）；422/422 |
| 0.20.0 | 2026-11-23 | **R65 终端 sandbox onboarding**：`pnpm sandbox:onboard` 交互式介绍/检测/生成 XDG onboarding kit；root bootstrap、target-user rootless init、create/verify/destroy 分脚本；显式 root 警告与当前用户误删风险；422/422 |
| 0.19.4 | 2026-11-23 | **R63-c 安装包操作指南**：文件送达后在同一线程补解压/预检/校验/创建/验证/销毁步骤；专用账户模式补 bootstrap；群聊审批拒绝时不发送；419/419 |
| 0.19.3 | 2026-11-23 | **R63-b sandbox 包话题锚修复**：向导生成包后，完成文本/群聊审批卡/文件发送统一以最终确认卡 messageId 为 replyTo，回到原线程；增加 package delivery 日志；419/419 |
| 0.19.2 | 2026-11-23 | **R63-a `/she sandbox` 逐步新卡片**：服务端日志确认 click 已到达且 handler 未抛错，但原卡片 patch 在客户端不可见；改为每步发送新卡并 retire 旧菜单，优先线程回复发送、失败回退普通发送；419/419 |
| 0.19.1 | 2026-11-23 | **R63 `/she sandbox` 目标账户点击修复**：current-user 预检未通过时改为 warning 后继续；卡片更新失败发送文本回退；补齐 card action/wizard 诊断日志；419/419 |
| 0.19.0 | 2026-11-23 | **R61/R62 agent sandbox 供给面**：`/she sandbox` 交互式目标账户/agent/工具选择，固定 XDG 路径、最小叶子挂载、只读 rootfs/cap-drop/no-new-privileges、无 Docker socket 的无密钥安装包；空机器 preflight/bootstrap 脚本；`/she need` 并入 `sandbox status`，删除旧安装包生成器，`need` 仅保留兼容别名；418/418 |
| 0.18.0 | 2026-11-22 | **R60 `/she need`**：执行面只读检测 + 无密钥 she-sandbox 交付包（host bootstrap/non-root install/verify/Dockerfile/compose）；频道侧用户运行时获取；descriptor 接入 init；409/409 |
| 0.17.0 | 2026-11-22 | **R59 SHE init 生命周期与结果回收**：init 确定性命名且单 scope 一次，`init update/reset` 管理 shadow 基线；`return` 生成 she_returns 结果包（report/patch/changed/new/outputs/manifest），`accept` apply+stage 不 commit；407/407 |
| 0.16.2 | 2026-11-22 | **R58-a `/she` 帮助体系**：`/she help <命令>` 与 `/<命令> --help|-h|help` 在动作解析前拦截，修复 `/she init help` 误建 `repos/help`；补 10 个子命令中英帮助与 submit 提示词模板；402/402 |
| 0.16.1 | 2026-11-22 | **R58 SHE 一键初始化**：`/she init` 创建 shadow repo/runtime/ACL 与 0600 bootstrap 状态文件，当前进程即时启动；重启自动恢复；`/she doctor` 诊断来源/health/路径/scope 映射；SHE 仍不管理容器或 provider 凭据 |
| 0.16.0 | 2026-11-19 | **R56 SHE 秘书子模块**：默认关闭的 `/she` 任务入口，把用户原文按固定信封转交本机 OpenCode；Topic/Task + SQLite + 串行队列/watcher + 独立 worktree + session 复用 + 报告回传 + 重启恢复；G1 真机验证 Basic 鉴权、异步 prompt、多轮 session、message/diff 与报告落盘；permission 负例验证并修正 shell action 名称，同时确认 external_directory 不约束 shell、强写隔离需 OS 沙箱 |

## 三、当前方向

- **SHE standalone gateway**：feishu4dsh 作为唯一飞书 gateway，standalone 进程通过 gateway.v1 直连 SHE；SHE 负责普通消息→agent 路由（真机闭环待 SHE `/v1/messages` 与部署窗口）；
- **后台任务工作流**：在飞书话题里派发后台子任务，汇报自动回到发起话题——"需求文档 → 后台执行 → 话题内验收"的闭环协作；
- **回复投递可靠性**：线程锚定与输出流活性持续加固，保证长任务场景下回复不丢、不串、不迟滞；
- **社区 dsh-std 互操作标准适配**（跟进中）：已完成兼容性调研；阶段试点因外部宿主启动问题曾撤下（见 CHANGELOG 0.4.3），待以真实 adapter 验证后恢复标准发布面；
- **体验持续对齐**：以 dsh web 为参照（`/status` 统计、`/mode`、`/model effort`），向 TUI 借鉴会话管理三件套（`/session` 列表 / 切回 / 重命名 / 归档），把两类界面的长处逐步带进飞书；点击式选择卡已落地（R32：`/ws` `/model` `/session` 点选 + `/ws new` 浏览新建），待真机复核后继续打磨。
- **通道与 web 的会话互斥边界（长期）**：一个宿主会话只应有单一写入方，但宿主暂无归属声明/排他能力——web 误驱动 `feishu-*` 会话会串扰输出甚至损坏会话日志（v0.6.0 起通道会话在 web 可见后敞口变大）。当前以文档约定规避（README 安全边界 / 排障手册对应章节），根治待上游单写入方锁或插件侧回合发起方过滤。

## 四、发布模型：为什么 git 历史这么短

本仓库的公开形态是**刻意设计**的结果，采用「三层仓库」模型：

```
内部全量主仓（本地 main）
        │  白名单快照：源码 / 测试 / CI / 用户面文档
        ▼
去敏快照仓 ──完整测试通过后──> 公开远程 origin/main（force-push 单提交覆盖）
```

- 公开远程只接收**测试过的去敏快照**：内部过程文档、运行环境细节一律不出本地；
- 每次发布以**单提交 force-push** 覆盖远程 main——这是设计行为而非事故，历史不留内部内容；
- 每个 `published-snapshot-*` tag 对应一次完整验证过的发布。

因此：**追踪项目演进请以本文档 + [CHANGELOG.md](CHANGELOG.md) 为准，不要依赖 commit 历史。**

## License

[MIT](LICENSE)。非官方社区项目，与 DeepSeek、字节跳动、飞书、Lark 无从属/授权/背书关系。
