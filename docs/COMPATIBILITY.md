# feishu4dsh / SHE 兼容矩阵

> 更新：2026-12-10 ｜ 当前连接器版本：`0.27.3`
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
`npm pack`；`SHA256SUMS` 只允许写 tarball basename，禁止写入 `/tmp/...` 等宿主
临时绝对路径。

## 2. 兼容矩阵

| feishu4dsh | `@she/client` | `@she/protocol` | gateway protocol | SHE packages release | 状态 / 能力 |
|---|---|---|---|---|---|
| `0.27.3` | `0.1.4` | `0.1.3` | `gateway.v1` | `v0.1.4-packages.1` | 当前；包含 `lib/` 的发布包，checksum 仅使用 basename |
| `0.27.2` | `0.1.4` | `0.1.3` | `gateway.v1` | `v0.1.4-packages.1` | 已撤回；tarball 缺 `lib/` 且 checksum 含临时绝对路径 |
| `0.27.0` | `0.1.3` | `0.1.2` | `gateway.v1` | `v0.1.3-packages.1` | 已取代；审批阶段 A/B，本地类型镜像 |
| `0.26.3` | `0.1.3` | `0.1.2` | `gateway.v1` | `v0.1.3-packages.1` | 旧版；DingTalk 可靠性/文件发送，无审批事件 |

## 3. SHE control-plane 契约

`0.27.3` 已验证于 SHE `integration/approval-task-phase1 @ ca78b76` 与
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
- `0.27.3` 的审批卡片映射存储在 `FEISHU4DSH_TASK_STATE_DIR/approvals/`，回滚到
  `0.26.x` 会保留该目录但审批能力不生效，不影响普通消息与 DingTalk 历史状态；
- 回滚前先停止 connector，避免旧版本读取新版审批事件游标后继续写入。

## 5. 验证边界

- `tsc -b`：通过；
- Vitest：**57 files / 552 tests**；
- approval 专项使用 SHE 公开 approval fixtures 与真实 UDS HMAC header 兼容回归；
- 真实 Feishu App + SHE control plane + agent runtime 联调仍需在两侧发布环境中执行；
  验收项以 CHANGELOG 与 connector release notes 为准。
