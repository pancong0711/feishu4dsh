/**
 * Narrow local contracts for the DSH host services and events this plugin
 * consumes.
 *
 * Keeping structural copies (instead of importing host source packages) lets
 * the package build self-contained: a composed DSH profile supplies the real
 * implementations at runtime. Field shapes mirror `@deepseek-ai/dsh-agent`,
 * `@deepseek-ai/dsh-session`, and `@deepseek-ai/dsh-user-approval` as of
 * dsh 0.1.0-rc.6 (R38 additions mirror `@deepseek-ai/dsh-agent-presets` and
 * `@deepseek-ai/dsh-session-query` as of dsh 0.1.5-rc.1; the 0.3.0 contract
 * adds agent-owned `model.current()/select()` and the live
 * `agent/assistant-stream` event).
 * @module feishu4dsh/host
 */

import type { Context } from '@deepseek-ai/cordis'

/* ------------------------------------------------------------------ */
/* Session log events                                                  */
/* ------------------------------------------------------------------ */

/** One immutable entry in the host session log; narrowed via the guards below. */
export interface HostSessionEvent {
  readonly type: string
  readonly data: unknown
}

/** The live session a host agent drives; only the identity and log are read. */
export interface HostSession {
  /** The session id shared by the agent registry and session log. */
  readonly id: string
  /**
   * The session log as a plain property. Hosts up to `0.2.0` expose it this
   * way; `0.2.1` removed the getter and kept only
   * {@link HostSession.snapshotEvents}.
   */
  readonly events?: readonly HostSessionEvent[]
  /**
   * The session log accessor of `0.2.1+`: a frozen detached array of every
   * committed event (from `@deepseek-ai/dsh-session` `Session.snapshotEvents`).
   * Read through {@link sessionEvents} so both host generations work.
   */
  snapshotEvents?(): readonly HostSessionEvent[]
  /**
   * The routing header of the session's most recent model request, as the
   * host logs it; absent on older hosts or before any turn.
   */
  readonly requestHeader?: () => { config?: HostRequestHeaderConfig } | undefined
}

/** One model request's provider/model routing header (subset). */
export interface HostRequestHeaderConfig {
  readonly provider?: string
  readonly model?: string
  readonly reasoningEffort?: unknown
}

/**
 * A concrete provider/model pair, as per-agent model selection carries it.
 * `reasoningEffort` stays open for now; the field slot is reserved.
 */
export interface HostModelSelection {
  provider: string
  model: string
  reasoningEffort?: unknown
}

/** The agent-owned model choice API introduced by dsh 0.3. */
export interface HostAgentModel {
  /**
   * Resolve the choice for the next step: a recorded pending/last-used
   * selection, otherwise the Agent's live options.
   */
  current(): HostModelSelection | undefined
  /**
   * Replace the next step's complete provider/model/effort selection. The
   * host appends a `model/selection` log event and treats it as authoritative;
   * dsh 0.3 rejects `agent/request` waterfall attempts to override it.
   */
  select(selection: HostModelSelection): void
}

/**
 * One live assistant-stream publication from `agent/assistant-stream`.
 * Mirrors `@deepseek-ai/dsh-agent` `AssistantStreamFrame` (dsh 0.2.1+); the
 * chunks are process-local, not committed `session/event` records.
 */
export type HostAssistantStreamFrame =
  | {
    readonly type: 'start'
    readonly attemptId: string
    readonly revision: number
    readonly turn: number
    readonly step: number
  }
  | {
    readonly type: 'chunk'
    readonly attemptId: string
    readonly revision: number
    readonly index: number
    readonly time: number
    readonly chunk: {
      readonly type: string
      readonly text?: string
      readonly usage?: TokenUsageData
    }
  }
  | {
    readonly type: 'end'
    readonly attemptId: string
    readonly revision: number
    readonly index: number
    readonly outcome:
      | { readonly kind: 'committed'; readonly eventType: 'assistant/message' | 'assistant/attempt'; readonly seq: number }
      | { readonly kind: 'abandoned' }
  }

/** Token accounting for one model call (cache fields optional). */
export interface TokenUsageData {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly cacheReadTokens?: number
  readonly cacheWriteTokens?: number
  readonly reasoningTokens?: number
}

/** The `assistant/message` payload: the assembled answer of one step. */
export interface AssistantMessageData {
  readonly turn: number
  readonly message: {
    readonly content: readonly { readonly type: string; readonly text?: string }[]
  }
  readonly usage?: TokenUsageData
}

/** The `assistant/chunk` payload: one raw assistant stream chunk. */
export interface AssistantChunkData {
  readonly turn: number
  /**
   * `text-delta` is rendered as reply text; `reasoning-delta` is consumed for
   * COUNTERS only (R36) — its text never reaches the wire; every other chunk
   * type is ignored.
   */
  readonly chunk: {
    readonly type: string
    readonly text?: string
    readonly usage?: TokenUsageData
  }
}

/** The `turn/start` payload. */
export interface TurnStartData {
  readonly turn: number
}

/** The `step/start` payload: one agent step boundary inside a turn (R36). */
export interface StepStartData {
  readonly turn: number
  readonly step: number
}

/**
 * The host's turn-close vocabulary (R47 contract). Source of truth:
 * `@deepseek-ai/dsh-session` types — `TurnEndReasonMap` keys: `completed`,
 * `aborted`, `blocked`, `error`, `max-tokens` (0.2.0 may also hand back a
 * `null` reason for materialized interrupted closes). Comparing against any
 * string outside this set is a bug; the `host-contract` spec enforces it.
 */
export const TURN_END_KINDS = [
  'completed',
  'aborted',
  'blocked',
  'error',
  'max-tokens',
  /**
   * `0.2.1` additions. `interrupted` is the crash-orphaned closer the host
   * appends when a stored log's last turn never ended (or that session-query
   * synthesizes on cold reads); `forked` closes a turn left open at a fork
   * boundary. Neither is ever produced live by the loop, and both must fail
   * closed for compaction exactly like any other non-`completed` close.
   */
  'interrupted',
  'forked',
] as const
/** A clean successful close — the ONLY one compaction may archive under (R47 F1). */
export const TURN_END_COMPLETED: (typeof TURN_END_KINDS)[number] = 'completed'

/** The `turn/end` payload. */
export interface TurnEndData {
  readonly turn: number
  /**
   * dsh 0.2.0 may hand back `null` here — a turn the HOST could not finish
   * (e.g. the process died mid-turn and a later materialize closed it) used
   * to emit a reason object; the null shape exists since 0.2.0 (the 2026-10-07
   * rendering case). Treat as an interrupted close.
   */
  readonly reason: {
    readonly kind: string
    readonly error?: { readonly code?: string; readonly message?: string }
  } | null
}

/** The `tool/call` payload: one model-requested tool invocation. */
export interface ToolCallData {
  readonly turn: number
  readonly callId: string
  readonly name: string
  /** Raw arguments JSON as produced by the model (unparsed, untrusted). */
  readonly arguments: string
}

/** The `user/message` payload: a message object a turn consumed. */
export interface UserMessageEventData {
  readonly id?: string
}

export function isAssistantMessageEvent(
  event: HostSessionEvent,
): event is HostSessionEvent & { readonly data: AssistantMessageData } {
  return event.type === 'assistant/message'
}

export function isAssistantChunkEvent(
  event: HostSessionEvent,
): event is HostSessionEvent & { readonly data: AssistantChunkData } {
  return event.type === 'assistant/chunk'
}

export function isTurnStartEvent(
  event: HostSessionEvent,
): event is HostSessionEvent & { readonly data: TurnStartData } {
  return event.type === 'turn/start'
}

export function isStepStartEvent(
  event: HostSessionEvent,
): event is HostSessionEvent & { readonly data: StepStartData } {
  return event.type === 'step/start'
}

export function isTurnEndEvent(
  event: HostSessionEvent,
): event is HostSessionEvent & { readonly data: TurnEndData } {
  return event.type === 'turn/end'
}

export function isToolCallEvent(
  event: HostSessionEvent,
): event is HostSessionEvent & { readonly data: ToolCallData } {
  return event.type === 'tool/call'
}

export function isUserMessageEvent(
  event: HostSessionEvent,
): event is HostSessionEvent & { readonly data: UserMessageEventData } {
  return event.type === 'user/message'
}

/** Join the text blocks of a committed assistant message. */
export function assistantText(data: AssistantMessageData): string {
  return data.message.content
    .filter(block => block.type === 'text' && block.text !== undefined && block.text !== '')
    .map(block => block.text)
    .join('')
}

/** Render a failed turn's reason as one operator-readable line. */
export function turnErrorDetail(data: TurnEndData): string {
  // Null-safe: a `null` reason is the interrupted close (see the type note).
  if (data.reason === null || data.reason.kind !== 'error') return ''
  const error = data.reason.error
  return error === undefined ? '' : `${error.code ?? 'error'}: ${error.message ?? ''}`.trimEnd()
}

/** Read the session log through either host generation (`events` ⇄ `snapshotEvents`). */
export function sessionEvents(session: HostSession | undefined): readonly HostSessionEvent[] | undefined {
  if (session === undefined) return undefined
  if (typeof session.snapshotEvents === 'function') {
    try {
      return session.snapshotEvents()
    } catch {
      // A disposed/detached session is "no log available", not a reason to
      // fail the whole status render — fall through to the legacy property.
    }
  }
  return session.events
}

/* ------------------------------------------------------------------ */
/* Agents                                                              */
/* ------------------------------------------------------------------ */

/** Durable metadata for one stored image, from {@link HostAttachments.saveImage}. */
export interface HostImageRef {
  readonly attachmentId: string
  readonly mediaType: string
  readonly bytes: number
  readonly width: number
  readonly height: number
  readonly name?: string
}

/** One model-facing content block this plugin produces. */
export type HostContentBlock =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly attachment: HostImageRef }

/** A user-role message accepted by {@link HostAgent.followup}. */
export interface HostUserMessage {
  /** Stable message identity; a fresh UUID per message. */
  readonly id: string
  readonly role: 'user'
  readonly content: readonly HostContentBlock[]
  /** Producer tag: chat input is a direct human prompt. */
  readonly source: { readonly kind: 'user' }
}

/** What one image must satisfy to be stored. */
export interface HostImageLimits {
  readonly maxImageBytes: number
  readonly maxImagesPerMessage: number
  readonly maxMessageImageBytes: number
  readonly mediaTypes: readonly string[]
}

/** The `attachments` store (subset of the host `AttachmentStore`). */
export interface HostAttachments {
  readonly imageLimits: HostImageLimits
  saveImage(input: { data: Uint8Array; mediaType: string; name?: string }): Promise<HostImageRef>
}

/**
 * Why an agent driver was cancelled, mirroring the host `AgentCancelCause`
 * union (`@deepseek-ai/dsh-session`): `user` | `parent` | `hook` | `disposed`.
 * The host switches on `kind` and `assertNever`s anything else, so it is a
 * closed set — never pass a bare string.
 */
export type HostAgentCancelCause =
  | { readonly kind: 'user' }
  | { readonly kind: 'parent' }
  | { readonly kind: 'hook'; readonly reason: string }
  | { readonly kind: 'disposed' }

/**
 * The cause every channel-initiated stop uses (`/stop`, `/new`, `/mode`,
 * `/session` switch): the host writes `reason` verbatim into the durable
 * `turn/end.reason`, so the operator keeps the human-readable "why" while the
 * variant stays one the host understands.
 * @param reason - one-line operator-readable cause.
 * @returns the cancel cause to hand to `agent.cancel`.
 */
export function hookCancel(reason: string): HostAgentCancelCause {
  return { kind: 'hook', reason }
}

/** Public live-agent handle (subset of the host `Agent` interface). */
export interface HostAgent {
  readonly id: string
  readonly session: HostSession
  /**
   * Agent-owned durable model selection (dsh 0.3+). Absent on older hosts,
   * where the channel installs its own `agent/request` waterfall instead.
   */
  readonly model?: HostAgentModel
  /** Queue an ordinary follow-up turn and wake the driver. */
  followup(message: HostUserMessage): void
  /**
   * Clear queued work and abort the active turn; a no-op when idle.
   * `0.2.1` typed the argument: the host switches on `cause.kind` and an
   * unknown variant trips its `assertNever`, leaving the turn unclosed (the
   * R50 P0-1 incident). Channel-initiated stops therefore answer with
   * {@link HOOK_CANCEL} so the operator-readable reason survives in
   * `turn/end.reason.reason` while the kind stays inside the host union.
   */
  cancel(cause: HostAgentCancelCause): void
  /** Resolve once the agent has no running task; absent on older hosts. */
  whenIdle?(): Promise<void>
  /**
   * Run one non-turn task from the agent's true idle phase. Throws
   * synchronously when a turn or another maintenance task owns the agent,
   * which is what makes channel-issued commands safe: every command appends
   * to the session log, and the log takes one writer.
   */
  runMaintenance?<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T>
}

/** An owned agent plus its teardown capability, from `agents.create()`. */
export interface HostAgentHandle {
  readonly agent: HostAgent
  dispose(): Promise<void>
}

/**
 * Creation-time composition callback. Both dsh 0.2.1 and 0.3 invoke it as
 * `(agentCtx, agent)`; the second argument is optional here so hand-written
 * host fakes that only model the older shape keep compiling.
 */
export type HostAgentSetup = (agentCtx: Context, agent?: HostAgent) => Promise<void> | void

/** Per-agent provider/model/effort routing accepted by the registry. */
export interface HostAgentOptions {
  readonly provider?: string | undefined
  readonly model?: string | undefined
  /** Adapter-owned effort; dsh 0.3 also carries it on ModelSelection. */
  readonly reasoningEffort?: unknown
}

/** The `agents` registry service (subset of the host `AgentRegistry`). */
export interface HostAgentRegistry {
  /** Reopen a persisted session as a live agent, replaying its history. */
  resume(options: {
    readonly resumeSessionId: string
    readonly agentOptions?: HostAgentOptions
    readonly setup?: HostAgentSetup
  }): Promise<HostAgentHandle>
  create(options: {
    readonly sessionId: string
    readonly meta?: { readonly cwd?: string; readonly agentPreset?: string }
    readonly agentOptions?: HostAgentOptions
    readonly setup?: HostAgentSetup
  }): Promise<HostAgentHandle>
  /** Look up a live agent by session id. */
  get?(sessionId: string): HostAgent | undefined
}

/** One command this deployment offers, from {@link HostCommands.list}. */
export interface HostCommandDescriptor {
  /** Lowercase name without the leading slash. */
  readonly name: string
  readonly description: string
}

/** One settled command execution. */
export interface HostCommandExecution {
  readonly result:
    | { readonly kind: 'success'; readonly text?: string }
    | { readonly kind: 'error'; readonly text: string }
}

/**
 * The `commands` runtime: slash commands dispatched WITHOUT a model turn,
 * which is why a chat must route them here instead of letting the model
 * read a literal `/clear` as prose.
 */
export interface HostCommands {
  list(agent: HostAgent): readonly HostCommandDescriptor[]
  /**
   * Run one complete slash-command line. Resolves `undefined` when the
   * syntax or name does not resolve, which distinguishes an unknown command
   * from one that ran and failed.
   */
  execute(
    agent: HostAgent,
    line: string,
    /**
     * Attachments submitted alongside the command (`0.2.1+`); this channel
     * never forwards chat attachments into a host command, so it passes `[]`.
     */
    submittedAttachments: readonly unknown[],
    signal: AbortSignal,
  ): Promise<HostCommandExecution | undefined>
}

/** The `tools` registry as per-agent composition uses it. */
export interface HostTools {
  /** Register a monotonic execution guard; returning a string denies. */
  guard(guard: (execution: { readonly name: string }) => string | undefined): () => void
  /** Register a tool definition, returning its disposer. */
  register?(definition: object): () => void
}

/** The `systemPrompt` assembler, as per-agent composition uses it. */
export interface HostSystemPrompt {
  /** Register one ordered prompt section in the calling context's scope. */
  section(section: { name: string; order: number; text: string }): () => void
}

/* ------------------------------------------------------------------ */
/* Models, settings, loader                                            */
/* ------------------------------------------------------------------ */

/** The `agentDefaultModel` service. */
export interface HostDefaultModel {
  currentSelection(): HostAgentOptions
  /**
   * Persist a new deployment-wide default; absent on older hosts, in which
   * case `/model default` degrades to "not supported".
   */
  saveSelection?(selection: HostModelSelection | HostAgentOptions): Promise<void> | void
}

/**
 * Optional host-provided legacy per-agent model-selection installer, kept for
 * older/deployment-local compositions that expose it as a Cordis service.
 * Real dsh 0.2.1/0.3 do NOT expose `installModelSelection` as a service; the
 * channel uses the 0.3 agent-owned `model.select()` path or its own scoped
 * waterfall fallback instead.
 */
export interface HostInstallModelSelection {
  (agentCtx: Context, selection: {
    current: HostModelSelection | undefined
    assembled: unknown
  }): () => void
}

/**
 * The `agentPresets` roster service (R38; subset of
 * `@deepseek-ai/dsh-agent-presets`): composes a preset's standing plugin
 * subtree under a per-agent scope context. Optional — a host/entry without
 * the `agent-presets` roster row provides no such service, and the channel
 * degrades to plain `setup` registration instead (D1 compat floor note: on
 * such hosts the preset mechanism cannot take effect at all, because the
 * bundle patch's disabled host tool rows have no preset layer to replace
 * them; dsh ≥ 0.1.5-rc.1 provides it).
 */
export interface HostAgentPresets {
  /**
   * Join every registration/listener of one preset's composition to the
   * calling agent's scope context. Call from the agent factory's `setup`;
   * a rejection rolls the agent creation back (mirrors the web entrance's
   * `composeAgent`).
   */
  mount(agentCtx: Context, id?: string): Promise<unknown>
}

/**
 * The agentPreset projection values of one observed session, mirrored from
 * `@deepseek-ai/dsh-session-projection`. `null` models the host's explicit
 * "no value" marker; an absent key models an older host without the
 * `agentPreset` projection.
 */
export interface HostSessionPresetValues {
  readonly agentPreset?: string | null
}

/** One observed cold session, narrowed from the host `sessionQuery` service. */
export interface HostSessionObservation {
  /** Immutable session identity metadata (subset). */
  readonly header: { readonly agentPreset?: string | null }
  /**
   * Exact projection baseline of the observation; the durable agent preset
   * record lives here, not on the header. Optional — absent when the host
   * mounts no projection registry or observation options exclude projections.
   */
  readonly projections?: { readonly values: HostSessionPresetValues }
  /**
   * `0.2.1` hands out a *lease*: the observation holds one reference into the
   * query engine's prepared-session cache and the cache only evicts when the
   * count returns to zero (`@deepseek-ai/dsh-session-query` `SessionObservation
   * extends Disposable`). Callers MUST release it; this channel's
   * {@link releaseObservation} does that for both host generations.
   */
  retain?(): HostSessionObservation
  readonly [Symbol.dispose]?: () => void
}

/**
 * Release one observation lease, tolerating both host generations (the
 * pre-`0.2.1` observation has no disposer and needs none).
 * @param observation - the lease returned by `sessionQuery.observeSession`.
 */
export function releaseObservation(observation: HostSessionObservation | undefined): void {
  if (observation === undefined) return
  try {
    observation[Symbol.dispose]?.()
  } catch {
    // A lease that refuses disposal (already released, engine gone) must not
    // take the caller's command down with it.
  }
}

/**
 * The host `sessionQuery` service as per-agent composition consumes it
 * (subset of `@deepseek-ai/dsh-session-query`). Optional: older hosts lack
 * it (before the projection registry existed), and callers degrade to the
 * channel's preset chain when it is absent or fails.
 */
export interface HostSessionQuery {
  /** One exact immutable observation of a session without publishing it. */
  observeSession(sessionId: string): Promise<HostSessionObservation>
}

/** One workspace record (subset of the host `Workspace` entity). */
export interface HostWorkspace {
  readonly id: string
  /** The record's canonical (realpath) directory. */
  readonly path: string
  /**
   * Account one session under this workspace. Validates the session header's
   * cwd against {@link path}, so a session created with that exact value
   * attaches and one created with an uncanonicalized variant is rejected.
   * This accounting is what dsh web uses to GROUP sessions under a
   * workspace -- without it sessions land in the ungrouped bucket. Optional:
   * absent on older hosts, where grouping is simply unavailable.
   */
  attachSession?(id: string): Promise<unknown>
}

/**
 * The `workspaceRegistry` service (subset of the host registry). Grouping is
 * accounted, not derived. Listing is optional so a deployment composing an
 * older registry still boots; `/ws` then lists only what this channel knows.
 */
export interface HostWorkspaceRegistry {
  /** The record for a canonical path, or undefined when none is registered. */
  resolveByPath(path: string): Promise<HostWorkspace | undefined>
  /** Register a workspace for a directory; at most one record per canonical path. */
  create(path: string, title?: string): Promise<HostWorkspace>
  /** Every registered workspace; absent on older registries. */
  list?(): readonly HostWorkspace[]
  /**
   * The registry-global archive set (R29; dsh ≥ 0.1.1-rc.2): session ids the
   * web UI hides everywhere. Sessions themselves are untouched on disk.
   * Absent on older hosts — archive commands then degrade to "unsupported".
   *
   * A **property**, not a method: dsh `0.2.1` replaced the method with
   * `get archivedSessionIds()` (`@deepseek-ai/dsh-workspace`). Calling it as a
   * function throws, and a swallowed throw used to masquerade as "this host
   * has no archiving" (the R50 P1-3 incident) — read it as a value and let
   * genuine failures surface.
   */
  readonly archivedSessionIds?: readonly string[]
  /**
   * Durably add one session id to the archive set. Idempotent for already
   * archived ids; throws for ids that are neither live nor in persistence.
   * No unarchive exists upstream yet — the set is one-way by design.
   */
  archiveSession?(sessionId: string): Promise<void>
}

/**
 * One selectable reasoning-effort level of a model, as the host `llm`
 * service reports it (R39; subset of `@deepseek-ai/dsh-llm`
 * `LlmReasoningEffortInfo`). `id` is the wire value (host enum id such as
 * `low`/`high`/`xhigh` — the plugin's owner enumeration including its
 * `default` RESET value is a plugin-side concept, not this).
 */
export interface HostReasoningEffort {
  readonly id: string
  readonly name: string
}

/**
 * One model's reasoning-effort capability (R39; subset of
 * `@deepseek-ai/dsh-llm` `LlmModelReasoningInfo`). Absent on models without
 * ANY reasoning capability — the host drops the field entirely then.
 */
export interface HostReasoningCapability {
  /** Supported effort wire ids in adapter-preferred display order. */
  readonly efforts: readonly HostReasoningEffort[]
  /** Effort the adapter materializes when the request carries none. */
  readonly defaultEffort?: string | undefined
}

/**
 * The `llm` service (R39), narrowed to the exact-route model capability the
 * channel reads for effort pre-validation. On web/selectModel paths this is
 * the same object story that `resolveCallConfig` validates against. A
 * preflight throws (e.g. `UNSUPPORTED_REASONING_EFFORT` / unknown provider)
 * or the service is absent on older hosts — callers degrade to the historical
 * write-through behaviour in every such case.
 */
export interface HostLlm {
  /** Resolve and validate one exact provider/model route's metadata. */
  resolveModelInfo(provider: string, model: string, signal?: AbortSignal): Promise<{
    readonly provider: string
    readonly id: string
    readonly name: string
    readonly inputModalities?: readonly string[] | undefined
    readonly context?: { readonly contextWindow: number } | undefined
    /** Absent ⇒ this model has no reasoning-effort capability at all. */
    readonly reasoning?: HostReasoningCapability | undefined
  }>
}

/** The Cordis loader service; awaited so agents never see a half-grown tree. */
export interface HostLoader {
  await(): Promise<unknown>
}

/** One field edit accepted by the dsh settings `mutate` API. */
export type HostSettingsPathOp =
  | { readonly op: 'set'; readonly path: readonly string[]; readonly value: unknown }
  | { readonly op: 'unset'; readonly path: readonly string[] }

/**
 * The `settings` user-settings service (dsh ≥ 0.2.0; `register` no longer
 * exists). `update` deep-merges object maps, so removing one map key requires
 * `mutate` with an `unset` operation rather than omitting the key.
 */
export interface HostSettings {
  update(ns: string, patch: object, expectedRevision?: number): Promise<unknown>
  mutate(ns: string, ops: readonly HostSettingsPathOp[], expectedRevision?: number): Promise<unknown>
}

/* ------------------------------------------------------------------ */
/* Approvals                                                           */
/* ------------------------------------------------------------------ */

/** The host services this plugin reads through `host.get(...)` by name. */
declare module '@deepseek-ai/cordis' {
  interface Context {
    /** The per-agent preset roster and mount capability (R38). */
    agentPresets?: HostAgentPresets
    /** Point observations over cold sessions (R38, dsh ≥ 0.1.5-rc.1). */
    sessionQuery?: HostSessionQuery
    /** Exact-route model capability queries (R39, effort pre-validation). */
    llm?: HostLlm
  }
}

/** Closed outcome of a host approval question; `'allowed-once'` is the only grant. */
export type HostApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'

/** Readonly same-process permission question. */
export interface HostApprovalRequest {
  /** The agent on whose behalf the question is asked; routes the question. */
  readonly agent: HostAgent
  /** The tool the question is about. */
  readonly toolName: string
  /** The exact tool call being decided, when the asker has one. */
  readonly callId?: string
  /** The asker's human-readable explanation of why it is asking. */
  readonly reason?: string
  /** Aborting withdraws the question; a late answer is discarded. */
  readonly signal?: AbortSignal
}

/* ------------------------------------------------------------------ */
/* User questions (ask_user)                                           */
/* ------------------------------------------------------------------ */

/** One selectable answer the model offered for a question. */
export interface HostQuestionOption {
  readonly label: string
  readonly description?: string
}

/**
 * One question of an `ask_user` request (subset of
 * `@deepseek-ai/dsh-user-questions` `AskUserQuestionItem`).
 */
export interface HostQuestionItem {
  /** Stable caller-provided id, echoed back in the answer. */
  readonly id: string
  readonly question: string
  /** Supporting detail rendered with the question but kept out of labels. */
  readonly detail?: string
  /** Short heading/group label. */
  readonly header?: string
  /** Choices a UI can render as a menu; absent asks for free text only. */
  readonly options?: readonly HostQuestionOption[]
  /** Whether more than one option may be selected. Defaults to single-select. */
  readonly multiSelect?: boolean
}

/** One question's answer: selected option labels plus optional free text. */
export interface HostQuestionAnswerItem {
  readonly id: string
  readonly selected: readonly string[]
  readonly custom?: string
}

/** The human's answer batch; the host requires one item per question. */
export interface HostQuestionAnswer {
  readonly answers: readonly HostQuestionAnswerItem[]
}

/**
 * The `user-questions/request` payload (subset of
 * `@deepseek-ai/dsh-user-questions` `AskUserQuestionRequestEvent`). Note the
 * *separate* waterfall: `ask_user` never travels over `approval/request`, so a
 * channel that only answers approvals leaves every question to the host's
 * `NO_PROVIDER` fallback (the R51 gap this contract closes).
 */
export interface HostQuestionRequest {
  readonly questions: readonly HostQuestionItem[]
  /** The asking agent; absent only for agentless host callers. */
  readonly agent?: HostAgent
  /** Aborting withdraws the question; the answer is then discarded. */
  readonly signal?: AbortSignal
  /**
   * Timed-wait identity: a foreground ask claims its card under `callId` and
   * the host's own countdown decides when the request goes pending.
   */
  readonly wait?: { readonly callId: string; readonly timed?: boolean }
}

/* ------------------------------------------------------------------ */
/* Cordis declaration merging                                          */
/* ------------------------------------------------------------------ */

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** The host agent registry; required via `inject`. */
    agents: HostAgentRegistry
  }
  interface Events {
    /** Durable session facts broadcast by the host session store. */
    'session/event'(session: HostSession, event: HostSessionEvent): void
    /** Waterfall permission question; answer only for owned agents, else `next()`. */
    'approval/request'(
      request: HostApprovalRequest,
      next: () => Promise<HostApprovalOutcome>,
    ): Promise<HostApprovalOutcome>
    /**
     * Waterfall structured-question channel (`ask_user`, dsh ≥ 0.1.x): the
     * channel renders the questions as one Feishu form card and returns the
     * batch; `next()` delegates to the next answerer (host `NO_PROVIDER`).
     */
    'user-questions/request'(
      request: HostQuestionRequest,
      next: () => Promise<HostQuestionAnswer>,
    ): Promise<HostQuestionAnswer>
    /** Process-local assistant stream frames (dsh 0.2.1+); never persisted. */
    'agent/assistant-stream'(payload: {
      readonly agent: HostAgent
      readonly frame: HostAssistantStreamFrame
    }): void
  }
}
