/**
 * Plugin configuration: the schemastery schema the host resolves, and the
 * plain-object form every runtime module consumes.
 * @module feishu4dsh/config
 */

import Schema from '@deepseek-ai/schemastery'

/**
 * Agent presets (dsh `agentPreset` values) this channel can set via `/mode`
 * (R27). Single source of truth: the config schema's union and the command's
 * validation both read this list — extend here when dsh ships more presets.
 * User-defined presets are a future work item (D2): the structure, not the
 * surface, is what ships now.
 */
export const AGENT_PRESETS = ['standard', 'minimal'] as const

/**
 * R44: mark a config field as runtime-writable. The dsh 0.2.0 settings service
 * only accepts writes under `volatile`-marked schema paths; our pinned
 * schemastery 3.18.1 lacks the typed `.volatile()` helper (3.18.4 has it), so
 * the marker goes through `.extra('volatile', true)` with a key cast — the same
 * runtime shape (`schema.meta.volatile === true`), which is all
 * `dsh-settings`' `isVolatilePath` reads.
 */
function runtimeWritable<S>(schema: S): S {
  return (schema as { extra(key: string, value: boolean): S }).extra('volatile', true)
}
export type AgentPreset = (typeof AGENT_PRESETS)[number]

/**
 * `/reasoning` scope overrides (R36 stage two). Single source of truth: the
 * command's validation and the config sanitizer both read this list.
 */
export const REASONING_CHOICES = ['on', 'off'] as const
export type ReasoningChoice = (typeof REASONING_CHOICES)[number]

export const CHANNELS = ['feishu', 'dingtalk'] as const
export type ChannelKind = (typeof CHANNELS)[number]

/** Resolved plugin configuration, one instance per mounted row. */
export interface Config {
  /** Active platform. Feishu remains the default for backward compatibility. */
  channel?: ChannelKind
  /** Stable connector-instance id used by multi-App SHE routing. */
  connectorId?: string
  /** Human-facing connector label; never a secret. */
  instanceLabel?: string
  /** Feishu/Lark app id (`cli_...`). */
  appId?: string
  /** Feishu/Lark app secret. */
  appSecret?: string
  /** Tenant domain: `feishu` (default) or `lark`. */
  domain?: 'feishu' | 'lark'
  /** Transport: `websocket` long connection (default) or `webhook`. */
  connectionMode?: 'websocket' | 'webhook'
  /** Webhook verification token (webhook mode only). */
  verificationToken?: string
  /** Webhook encrypt key (webhook mode only). */
  encryptKey?: string
  /** Local listen port for the webhook transport. */
  webhookPort?: number
  /** Working directory the agent session starts in. */
  workspace?: string
  /** Directory prefixes `/cd` may enter; empty = only trusted workspaces. */
  workspaceRoots?: string[]
  /** Runtime map of scopeKey → workspace path; managed by `/cd`, not edited by hand. */
  chatWorkspaces?: Record<string, string>
  /** Runtime list of workspace paths added via `/ws add`; managed, not hand-edited. */
  userWorkspaces?: string[]
  /** Session granularity. */
  sessionScope?: 'chat' | 'chat-thread' | 'chat-sender'
  /** Deployment-default agentPreset for NEW sessions (R27). */
  agentPreset?: string
  /** Runtime map of scopeKey → preset override; managed by `/mode`, not hand-edited. */
  chatPresets?: Record<string, string>
  /** Runtime map of `provider/model` → reasoning-effort preference; managed by `/model effort` (R28). */
  modelEfforts?: Record<string, string>
  /** Deployment-curated model list for the `/model` picker (R32); entries are `provider/model`. */
  modelCatalog?: string[]
  /** Runtime session registry (agentKey → records); managed by `/session` (R29), not hand-edited. */
  chatSessions?: Record<string, unknown[]>
  /** Runtime map of agentKey → active generation; the `/session <n>` pointer (R29). */
  chatActiveGen?: Record<string, number>
  /** Group chats need an @ mention to trigger the bot. */
  requireMention?: boolean
  /** How one turn renders in the chat. */
  output?: 'stream' | 'card'
  /** Show tool-call process lines while a turn runs. */
  showProcess?: boolean
  /**
   * Deployment default for showing the model's reasoning (R36 stage two):
   * `true` renders the turn's reasoning in a collapsible panel of the reply
   * card, `false` keeps the pre-R36 behaviour (reasoning never rendered).
   * A scope override set with `/reasoning on|off` wins over this default.
   */
  showReasoning?: boolean
  /** Runtime map of scopeKey → `/reasoning` override (`on` | `off`); managed by the command, not hand-edited. */
  chatReasoning?: Record<string, string>
  /** Inbound files land in `<workspace>/.feishu4dsh/inbox/`. */
  receiveFiles?: boolean
  /** Largest single inbound file accepted. */
  maxReceiveFileBytes?: number
  /** Largest total inbound media bytes accepted per message. */
  maxMessageReceiveBytes?: number
  /** Also save inbound images to the workspace inbox. */
  saveImagesToInbox?: boolean
  /** Deliver inbound images to the model (needs a vision-capable route). */
  attachImages?: boolean
  /** Let the agent send workspace files back to the chat. */
  sendFiles?: boolean
  /** Largest single outbound file accepted. */
  maxSendFileBytes?: number
  /** How long an approval card waits before failing closed, in ms. */
  approvalTimeoutMs?: number
  /** UI copy: follow the reader's Feishu language, or pin one. */
  locale?: 'auto' | 'zh-CN' | 'en-US'
  /** Sender open_ids allowed to DM; empty serves anyone the app can see. */
  senderAllowlist?: string[]
  /** Group chat_ids allowed; empty serves any group. */
  groupAllowlist?: string[]
  /** open_ids that may click approve/deny; empty lets the chat driver decide. */
  approvers?: string[]
  /** DingTalk robot Client ID / AppKey. */
  dingtalkClientId?: string
  /** DingTalk robot Client Secret / AppSecret. */
  dingtalkClientSecret?: string
  /** DingTalk robot code for native cards / proactive sends. */
  dingtalkRobotCode?: string
  /** DingTalk native AI Card mode: auto (fallback to text) or off. */
  dingtalkCardMode?: 'auto' | 'off'
  /** Optional custom DingTalk AI Card template id. */
  dingtalkCardTemplateId?: string
  /** Maximum characters rendered inside one DingTalk AI Card snapshot. */
  dingtalkCardMaxContentChars?: number
  /** Throttle for DSH streaming card refreshes, in ms. */
  dingtalkCardStreamIntervalMs?: number

}

/** The schemastery schema exported as the Cordis plugin `Config`. */
export const Config = Schema.object({
  channel: Schema.union([...CHANNELS]).default('feishu'),
  connectorId: Schema.string(),
  instanceLabel: Schema.string(),
  appId: Schema.string(),
  appSecret: Schema.string().role('secret'),
  domain: Schema.union(['feishu', 'lark']).default('feishu'),
  connectionMode: Schema.union(['websocket', 'webhook']).default('websocket'),
  verificationToken: Schema.string().role('secret'),
  encryptKey: Schema.string().role('secret'),
  webhookPort: Schema.number().default(3081),
  workspace: Schema.string(),
  workspaceRoots: Schema.array(String).default([]),
  // Hidden runtime state managed by `/cd`; kept `any` so the schema's
  // inferred type stays portable (no dependency on cosmokit's Dict).
  chatWorkspaces: runtimeWritable(Schema.any().default({}).hidden()),
  // Hidden runtime state managed by `/ws add` / `/ws remove`.
  userWorkspaces: runtimeWritable(Schema.array(String).default([]).hidden()),
  sessionScope: Schema.union(['chat', 'chat-thread', 'chat-sender']).default('chat'),
  agentPreset: Schema.union([...AGENT_PRESETS]).default('standard'),
  chatPresets: runtimeWritable(Schema.any().default({}).hidden()),
  modelEfforts: runtimeWritable(Schema.any().default({}).hidden()),
  modelCatalog: runtimeWritable(Schema.array(String).default([])),
  chatSessions: runtimeWritable(Schema.any().default({}).hidden()),
  chatActiveGen: runtimeWritable(Schema.any().default({}).hidden()),
  requireMention: Schema.boolean().default(true),
  output: Schema.union(['stream', 'card']).default('stream'),
  showProcess: Schema.boolean().default(true),
  showReasoning: Schema.boolean().default(true),
  chatReasoning: runtimeWritable(Schema.any().default({}).hidden()),
  receiveFiles: Schema.boolean().default(true),
  maxReceiveFileBytes: Schema.number().default(20 * 1024 * 1024),
  maxMessageReceiveBytes: Schema.number().default(1024 * 1024 * 1024),
  saveImagesToInbox: Schema.boolean().default(true),
  attachImages: Schema.boolean().default(false),
  sendFiles: Schema.boolean().default(true),
  maxSendFileBytes: Schema.number().default(20 * 1024 * 1024),
  approvalTimeoutMs: Schema.number().default(300_000),
  locale: Schema.union(['auto', 'zh-CN', 'en-US']).default('auto'),
  senderAllowlist: Schema.array(String).default([]),
  groupAllowlist: Schema.array(String).default([]),
  approvers: Schema.array(String).default([]),
  dingtalkClientId: Schema.string(),
  dingtalkClientSecret: Schema.string().role('secret'),
  dingtalkRobotCode: Schema.string(),
  dingtalkCardMode: Schema.union(['auto', 'off']).default('auto'),
  dingtalkCardTemplateId: Schema.string(),
  dingtalkCardMaxContentChars: Schema.number().default(8_000),
  dingtalkCardStreamIntervalMs: Schema.number().default(1_000),

})

/** Whether both credential fields are present and non-empty. */
export function hasCredentials(config: Config): config is Config & { appId: string; appSecret: string } {
  return typeof config.appId === 'string' && config.appId !== ''
    && typeof config.appSecret === 'string' && config.appSecret !== ''
}

/** Whether the selected platform has the credentials its transport needs. */
export function hasChannelCredentials(config: Config): boolean {
  if (config.channel === 'dingtalk') {
    return typeof config.dingtalkClientId === 'string' && config.dingtalkClientId !== ''
      && typeof config.dingtalkClientSecret === 'string' && config.dingtalkClientSecret !== ''
  }
  return hasCredentials(config)
}

/**
 * Normalize a Cordis-resolved config into the plain form the runtime reads:
 * apply schema defaults for anything missing, trim list entries, and pin
 * numbers to sane lower bounds.
 * @param config - validated plugin configuration.
 * @returns the runtime view with every field present.
 */
export function resolveConfig(config: Config): Required<Config> {
  const numberAtLeast = (value: number | undefined, minimum: number, fallback: number): number => {
    if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
    return value >= minimum ? value : minimum
  }
  // A non-positive size is not a tuning choice; fall back to the default.
  const sizeOrDefault = (value: number | undefined, fallback: number): number =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
  // R33 hardening: hand-edited settings sometimes write a scalar where a
  // list belongs (`modelCatalog: a/b c/d`) — accept it as a one-entry list
  // instead of throwing during bootstrap (which would take the whole bot
  // down). Empty entries still drop out.
  const cleanList = (value: string[] | string | undefined): string[] => {
    const raw = value === undefined ? [] : Array.isArray(value) ? value : [value]
    return raw.map(item => String(item).trim()).filter(item => item !== '')
  }
  // NOTE (R10): this only trims leading/trailing whitespace and drops empty
  // entries. It intentionally does NOT check that a path names a real
  // directory or normalize stray internal spaces (e.g. `20260730 - 示例目录`):
  // the runtime validates every workspace path against the filesystem when a
  // binding is built (`bridge.ensureBinding`) and falls back to the default
  // workspace for invalid ones, so a bad saved value can never desync
  // `/status` from the Agent's real sandbox directory.
  const cleanStringMap = (value: Record<string, string> | undefined): Record<string, string> => {
    const out: Record<string, string> = {}
    for (const [key, path] of Object.entries(value ?? {})) {
      const trimmedPath = String(path).trim()
      if (key.trim() !== '' && trimmedPath !== '') out[key] = trimmedPath
    }
    return out
  }
  // R36-2: `/reasoning` overrides are a closed vocabulary; a hand-edited
  // settings file must never inject a third state the bridge cannot render.
  const cleanReasoningMap = (value: Record<string, string> | undefined): Record<string, string> => {
    const out: Record<string, string> = {}
    for (const [key, choice] of Object.entries(value ?? {})) {
      const trimmed = String(choice).trim()
      if (key.trim() !== '' && (REASONING_CHOICES as readonly string[]).includes(trimmed)) out[key] = trimmed
    }
    return out
  }
  return {
    channel: config.channel ?? 'feishu',
    connectorId: config.connectorId ?? '',
    instanceLabel: config.instanceLabel ?? '',
    appId: config.appId ?? '',
    appSecret: config.appSecret ?? '',
    domain: config.domain ?? 'feishu',
    connectionMode: config.connectionMode ?? 'websocket',
    verificationToken: config.verificationToken ?? '',
    encryptKey: config.encryptKey ?? '',
    webhookPort: numberAtLeast(config.webhookPort, 1, 3081),
    workspace: config.workspace ?? process.cwd(),
    workspaceRoots: cleanList(config.workspaceRoots),
    chatWorkspaces: cleanStringMap(config.chatWorkspaces),
    chatPresets: cleanStringMap(config.chatPresets),
    chatReasoning: cleanReasoningMap(config.chatReasoning),
    modelEfforts: cleanStringMap(config.modelEfforts),
    modelCatalog: cleanList(config.modelCatalog),
    chatSessions: (config.chatSessions ?? {}) as NonNullable<Config['chatSessions']>,
    chatActiveGen: Object.fromEntries(
      Object.entries(config.chatActiveGen ?? {})
        .map(([key, gen]) => [key.trim(), Number.isFinite(gen) ? gen : 0]),
    ),
    agentPreset: config.agentPreset ?? 'standard',
    userWorkspaces: cleanList(config.userWorkspaces),
    sessionScope: config.sessionScope ?? 'chat',
    requireMention: config.requireMention ?? true,
    output: config.output ?? 'stream',
    showProcess: config.showProcess ?? true,
    showReasoning: config.showReasoning ?? true,
    receiveFiles: config.receiveFiles ?? true,
    maxReceiveFileBytes: sizeOrDefault(config.maxReceiveFileBytes, 20 * 1024 * 1024),
    maxMessageReceiveBytes: sizeOrDefault(config.maxMessageReceiveBytes, 1024 * 1024 * 1024),
    saveImagesToInbox: config.saveImagesToInbox ?? true,
    attachImages: config.attachImages ?? false,
    sendFiles: config.sendFiles ?? true,
    maxSendFileBytes: sizeOrDefault(config.maxSendFileBytes, 20 * 1024 * 1024),
    approvalTimeoutMs: numberAtLeast(config.approvalTimeoutMs, 10_000, 300_000),
    locale: config.locale ?? 'auto',
    senderAllowlist: cleanList(config.senderAllowlist),
    groupAllowlist: cleanList(config.groupAllowlist),
    approvers: cleanList(config.approvers),
    dingtalkClientId: config.dingtalkClientId ?? '',
    dingtalkClientSecret: config.dingtalkClientSecret ?? '',
    dingtalkRobotCode: config.dingtalkRobotCode ?? '',
    dingtalkCardMode: config.dingtalkCardMode ?? 'auto',
    dingtalkCardTemplateId: config.dingtalkCardTemplateId ?? '',
    dingtalkCardMaxContentChars: numberAtLeast(config.dingtalkCardMaxContentChars, 200, 8_000),
    dingtalkCardStreamIntervalMs: numberAtLeast(config.dingtalkCardStreamIntervalMs, 200, 1_000),

  }
}

export type ResolvedConfig = Required<Config>
