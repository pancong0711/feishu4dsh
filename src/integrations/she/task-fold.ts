/**
 * Pure task-progress fold model for the Feishu SHE gateway.
 *
 * SHE owns task semantics and emits platform-neutral task events. This module
 * groups one task's accepted/progress/tool/reasoning events into one bounded
 * display state, persists additive task identity, accumulates the final
 * textual answer, and selects final artifacts exactly once. It intentionally
 * knows nothing about Feishu APIs.
 * @module feishu4dsh/integrations/she/task-fold
 */

import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type {
  GatewayArtifactRef,
  GatewayTaskFailureOutcome,
  RenderTarget,
} from '@she/protocol'
import {
  buildTaskTerminalEnvelope,
  isTaskTerminalEnvelope,
  taskSeqFromRef,
  type SheTaskEvent,
  type TaskTerminalEnvelope,
  type TaskTerminalStatus,
} from './task-terminal.js'

export type TaskProgressMode = 'collapse' | 'compact' | 'verbose'

export type TaskFoldStatus =
  | 'accepted'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'interrupted'
  | 'needs_attention'

export type TaskFoldEntryKind =
  | 'accepted'
  | 'progress'
  | 'tool'
  | 'reasoning'
  | 'artifact'
  | 'user'
  | 'summary'

export interface TaskFoldEntry {
  readonly kind: TaskFoldEntryKind
  readonly sequence: number
  readonly emittedAt: number
  readonly text: string
}

export interface TaskFoldArtifactRecord {
  readonly id: string
  readonly fileName: string
  readonly bytes: number
  readonly kind?: 'report' | 'output' | 'diff'
  readonly caption?: string
  readonly final: boolean
  readonly eventId: string
  readonly sequence: number
}

export interface TaskFoldState {
  readonly schema: 1
  readonly taskId: string
  /** Optional Topic label; topic is not a routing or permission key. */
  readonly topicId?: string
  readonly target: RenderTarget
  readonly status: TaskFoldStatus
  readonly taskRef?: string
  readonly queuePosition?: number
  readonly currentStage?: string
  readonly acceptedAt: number
  readonly updatedAt: number
  readonly lastSequence: number
  readonly seenEventIds: readonly string[]
  readonly history: readonly TaskFoldEntry[]
  readonly text: string
  readonly summary?: string
  readonly latestError?: {
    readonly code: string
    readonly message: string
    readonly retryable: boolean
  }
  readonly artifacts: readonly TaskFoldArtifactRecord[]
  readonly statusCardMessageId?: string
  /** Set after bounded card-update retries; terminal fallback text is allowed. */
  readonly statusCardBroken?: boolean
  readonly finalTextSent: boolean
  readonly sentArtifactIds: readonly string[]
  /** Host-owned immutable task identity (additive schema-1 fields). */
  readonly title?: string
  readonly seq?: number
  readonly parentTaskId?: string
  readonly rootTaskId?: string
  readonly sourceAgentId?: string
  readonly sourceAgentRole?: 'coordinator' | 'worker'
  readonly resultPath?: string
  readonly connectorId?: string
  readonly principalId?: string
  readonly conversationKey?: string
  /** Canonical terminal display envelope, when this task has reached a lifecycle end. */
  readonly terminalEnvelope?: TaskTerminalEnvelope
}

export interface TaskFoldFinalArtifact {
  readonly artifact: GatewayArtifactRef
  readonly eventId: string
  readonly sequence: number
}

export interface TaskFoldResult {
  /** True when this event advanced task state. */
  readonly changed: boolean
  readonly state: TaskFoldState
  /** A status card should be created or refreshed. */
  readonly statusUpdate: boolean
  /** Text that must be sent once as the final visible body. */
  readonly finalText?: string
  /** Final artifacts that must be sent once, in event sequence order. */
  readonly finalArtifacts: readonly TaskFoldFinalArtifact[]
  /** Approval/interaction events must be surfaced immediately, not folded. */
  readonly immediateEvent?: SheTaskEvent
}

export interface ReduceTaskFoldOptions {
  readonly historyLimit?: number
  readonly now?: number
}

const DEFAULT_HISTORY_LIMIT = 50
const MAX_ENTRY_CHARS = 500
const MAX_SEEN_EVENT_IDS = 256

function textOf(value: string | undefined): string {
  return (value ?? '').replace(/\s+/g, ' ').trim()
}

function bounded(text: string): string {
  return text.length <= MAX_ENTRY_CHARS ? text : `${text.slice(0, MAX_ENTRY_CHARS - 1)}…`
}

function appendHistory(
  history: readonly TaskFoldEntry[],
  entry: TaskFoldEntry,
  limit: number,
): readonly TaskFoldEntry[] {
  const normalized = { ...entry, text: bounded(entry.text) }
  const last = history[history.length - 1]
  if (last !== undefined && last.kind === entry.kind && last.text === normalized.text) {
    return history
  }
  return [...history, normalized].slice(-limit)
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

function positiveSequence(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

function roleOf(value: unknown): 'coordinator' | 'worker' | undefined {
  return value === 'coordinator' || value === 'worker' ? value : undefined
}

/**
 * Interaction/approval events carry a UI title that is not the task title.
 * Only lifecycle/task-scoped events may seed or update the immutable title.
 */
function eventTaskTitle(event: SheTaskEvent): string | undefined {
  if (event.type === 'approval.requested'
    || event.type === 'approval.resolved'
    || event.type === 'interaction.requested') {
    return undefined
  }
  return nonEmptyString((event as { readonly title?: unknown }).title)
}

interface TaskIdentity {
  readonly topicId?: string
  readonly title?: string
  readonly seq?: number
  readonly parentTaskId?: string
  readonly rootTaskId?: string
  readonly sourceAgentId?: string
  readonly sourceAgentRole?: 'coordinator' | 'worker'
  readonly resultPath?: string
  readonly connectorId?: string
  readonly principalId?: string
  readonly conversationKey?: string
}

function identityOf(event: SheTaskEvent): TaskIdentity {
  const record = event as unknown as Record<string, unknown>
  return {
    ...(nonEmptyString(record.topicId) === undefined ? {} : { topicId: nonEmptyString(record.topicId) }),
    ...(eventTaskTitle(event) === undefined ? {} : { title: eventTaskTitle(event) }),
    ...(positiveSequence(record.seq) === undefined ? {} : { seq: positiveSequence(record.seq) }),
    ...(nonEmptyString(record.parentTaskId) === undefined ? {} : { parentTaskId: nonEmptyString(record.parentTaskId) }),
    ...(nonEmptyString(record.rootTaskId) === undefined ? {} : { rootTaskId: nonEmptyString(record.rootTaskId) }),
    ...(nonEmptyString(record.sourceAgentId) === undefined ? {} : { sourceAgentId: nonEmptyString(record.sourceAgentId) }),
    ...(roleOf(record.sourceAgentRole) === undefined ? {} : { sourceAgentRole: roleOf(record.sourceAgentRole) }),
    ...(nonEmptyString(record.resultPath) === undefined ? {} : { resultPath: nonEmptyString(record.resultPath) }),
    ...(nonEmptyString(record.connectorId) === undefined ? {} : { connectorId: nonEmptyString(record.connectorId) }),
    ...(nonEmptyString(record.principalId) === undefined ? {} : { principalId: nonEmptyString(record.principalId) }),
    ...(nonEmptyString(record.conversationKey) === undefined ? {} : { conversationKey: nonEmptyString(record.conversationKey) }),
  }
}

/** Fill only missing immutable identity fields; later events never overwrite them. */
function mergeIdentity(state: TaskFoldState, event: SheTaskEvent): TaskFoldState {
  const identity = identityOf(event)
  return {
    ...state,
    ...(state.topicId === undefined && identity.topicId !== undefined ? { topicId: identity.topicId } : {}),
    ...(state.title === undefined && identity.title !== undefined ? { title: identity.title } : {}),
    ...(state.seq === undefined && identity.seq !== undefined ? { seq: identity.seq } : {}),
    ...(state.parentTaskId === undefined && identity.parentTaskId !== undefined ? { parentTaskId: identity.parentTaskId } : {}),
    ...(state.rootTaskId === undefined && identity.rootTaskId !== undefined ? { rootTaskId: identity.rootTaskId } : {}),
    ...(state.sourceAgentId === undefined && identity.sourceAgentId !== undefined ? { sourceAgentId: identity.sourceAgentId } : {}),
    ...(state.sourceAgentRole === undefined && identity.sourceAgentRole !== undefined ? { sourceAgentRole: identity.sourceAgentRole } : {}),
    ...(state.resultPath === undefined && identity.resultPath !== undefined ? { resultPath: identity.resultPath } : {}),
    ...(state.connectorId === undefined && identity.connectorId !== undefined ? { connectorId: identity.connectorId } : {}),
    ...(state.principalId === undefined && identity.principalId !== undefined ? { principalId: identity.principalId } : {}),
    ...(state.conversationKey === undefined && identity.conversationKey !== undefined ? { conversationKey: identity.conversationKey } : {}),
  }
}

function clearTerminalEnvelope(state: TaskFoldState): TaskFoldState {
  if (state.terminalEnvelope === undefined) return state
  const { terminalEnvelope: _terminalEnvelope, ...rest } = state
  return rest
}

/** True for delegated Worker subtasks, which are hidden by default. */
export function isWorkerTaskIdentity(identity: {
  readonly parentTaskId?: string
  readonly sourceAgentRole?: 'coordinator' | 'worker'
}): boolean {
  return identity.parentTaskId !== undefined || identity.sourceAgentRole === 'worker'
}

function statusOfOutcome(outcome: GatewayTaskFailureOutcome): TaskFoldStatus {
  if (outcome === 'cancelled' || outcome === 'interrupted' || outcome === 'needs_attention') return outcome
  return 'failed'
}

function failureOutcome(event: Extract<SheTaskEvent, { type: 'task.failed' }>): GatewayTaskFailureOutcome {
  return event.outcome ?? 'failed'
}

function isTerminalFailure(event: Extract<SheTaskEvent, { type: 'task.failed' }>): boolean {
  return event.terminal ?? failureOutcome(event) !== 'needs_attention'
}

function terminalStatusOfFold(status: TaskFoldStatus): TaskTerminalStatus {
  switch (status) {
    case 'completed': return 'succeeded'
    case 'failed': return 'failed'
    case 'cancelled': return 'cancelled'
    case 'interrupted': return 'interrupted'
    case 'needs_attention': return 'needs_attention'
    default: return 'succeeded'
  }
}

function resolvedSequence(event: SheTaskEvent, state: TaskFoldState): number | undefined {
  return positiveSequence((event as { readonly seq?: unknown }).seq)
    ?? state.seq
    ?? taskSeqFromRef(state.taskRef)
}

function terminalEnvelopeFor(
  event: SheTaskEvent,
  state: TaskFoldState,
  status: TaskTerminalStatus,
  summary: string | undefined,
): TaskTerminalEnvelope {
  const incoming = (event as { readonly terminalEnvelope?: unknown }).terminalEnvelope
  if (isTaskTerminalEnvelope(incoming)) return incoming
  const seq = resolvedSequence(event, state)
  const title = eventTaskTitle(event) ?? state.title
  return buildTaskTerminalEnvelope({
    taskId: state.taskId,
    status,
    ...(title === undefined ? {} : { title }),
    ...(seq === undefined ? {} : { seq }),
    ...(state.parentTaskId === undefined ? {} : { parentTaskId: state.parentTaskId }),
    ...(state.rootTaskId === undefined ? {} : { rootTaskId: state.rootTaskId }),
    ...(state.sourceAgentId === undefined ? {} : { sourceAgentId: state.sourceAgentId }),
    ...(state.sourceAgentRole === undefined ? {} : { sourceAgentRole: state.sourceAgentRole }),
    ...(state.resultPath === undefined ? {} : { resultPath: state.resultPath }),
    ...(summary === undefined ? {} : { summary }),
  })
}

function artifactIsFinal(artifact: GatewayArtifactRef): boolean {
  if (artifact.final !== undefined) return artifact.final
  // Backward compatibility: pre-0.1.2 artifacts had no kind/final. They were
  // sent as final deliverables by the previous implementation; preserve that
  // behavior. New output/diff artifacts default to non-final.
  return artifact.kind === undefined || artifact.kind === 'report'
}

function unsentFinalArtifacts(state: TaskFoldState): readonly TaskFoldFinalArtifact[] {
  return state.artifacts
    .filter(artifact => artifact.final && !state.sentArtifactIds.includes(artifact.id))
    .sort((left, right) => left.sequence - right.sequence)
    .map(artifact => ({
      artifact: {
        id: artifact.id,
        taskId: state.taskId,
        fileName: artifact.fileName,
        bytes: artifact.bytes,
        ...(artifact.kind === undefined ? {} : { kind: artifact.kind }),
        ...(artifact.caption === undefined ? {} : { caption: artifact.caption }),
        final: artifact.final,
      },
      eventId: artifact.eventId,
      sequence: artifact.sequence,
    }))
}

function emptyState(
  event: SheTaskEvent,
  target: RenderTarget,
  now: number,
): TaskFoldState {
  const identity = identityOf(event)
  return {
    schema: 1,
    taskId: event.taskId,
    ...identity,
    target,
    status: 'accepted',
    acceptedAt: event.emittedAt,
    updatedAt: now,
    lastSequence: 0,
    seenEventIds: [],
    history: [],
    text: '',
    artifacts: [],
    finalTextSent: false,
    sentArtifactIds: [],
  }
}

/**
 * Reduce one SHE task event into folded state.
 *
 * `sequence` is authoritative for ordering; `eventId` is the idempotency key.
 * Events with an older/equal sequence or an already-seen eventId are ignored.
 */
export function reduceTaskFold(
  previous: TaskFoldState | undefined,
  event: SheTaskEvent,
  target: RenderTarget,
  options: ReduceTaskFoldOptions = {},
): TaskFoldResult {
  const now = options.now ?? Date.now()
  const historyLimit = options.historyLimit ?? DEFAULT_HISTORY_LIMIT
  if (previous !== undefined) {
    if (previous.seenEventIds.includes(event.eventId) || event.sequence <= previous.lastSequence) {
      return { changed: false, state: previous, statusUpdate: false, finalArtifacts: [] }
    }
  }
  const state = previous ?? emptyState(event, target, now)
  const seenEventIds = [...state.seenEventIds, event.eventId].slice(-MAX_SEEN_EVENT_IDS)
  const base = clearTerminalEnvelope({
    ...mergeIdentity(state, event),
    target: state.target ?? target,
    updatedAt: now,
    lastSequence: event.sequence,
    seenEventIds,
  })

  if (event.type === 'approval.requested' || event.type === 'approval.resolved' || event.type === 'interaction.requested') {
    return {
      changed: true,
      state: base,
      statusUpdate: false,
      finalArtifacts: [],
      immediateEvent: event,
    }
  }

  if (event.type === 'task.accepted') {
    return {
      changed: true,
      state: {
        ...base,
        status: 'accepted',
        taskRef: event.taskRef,
        queuePosition: event.queuePosition,
        history: appendHistory(base.history, {
          kind: 'accepted',
          sequence: event.sequence,
          emittedAt: event.emittedAt,
          text: `已接收，排队 #${String(event.queuePosition)}`,
        }, historyLimit),
      },
      statusUpdate: true,
      finalArtifacts: [],
    }
  }

  if (event.type === 'task.progress') {
    const label = textOf(event.label) || textOf(event.stage) || '执行中'
    const detail = textOf(event.detail)
    return {
      changed: true,
      state: {
        ...base,
        status: 'running',
        currentStage: label,
        history: appendHistory(base.history, {
          kind: 'progress',
          sequence: event.sequence,
          emittedAt: event.emittedAt,
          text: detail === '' ? label : `${label} · ${detail}`,
        }, historyLimit),
      },
      statusUpdate: true,
      finalArtifacts: [],
    }
  }

  if (event.type === 'tool.call') {
    const detail = textOf(event.detail)
    return {
      changed: true,
      state: {
        ...base,
        history: appendHistory(base.history, {
          kind: 'tool',
          sequence: event.sequence,
          emittedAt: event.emittedAt,
          text: `${event.toolName} · ${event.status}${detail === '' ? '' : ` · ${detail}`}`,
        }, historyLimit),
      },
      statusUpdate: true,
      finalArtifacts: [],
    }
  }

  if (event.type === 'agent.delta') {
    if (event.channel === 'text') {
      return {
        changed: true,
        state: { ...base, text: base.text + event.text },
        statusUpdate: false,
        finalArtifacts: [],
      }
    }
    return {
      changed: true,
      state: {
        ...base,
        history: appendHistory(base.history, {
          kind: 'reasoning',
          sequence: event.sequence,
          emittedAt: event.emittedAt,
          text: textOf(event.text) || '思考中',
        }, historyLimit),
      },
      statusUpdate: true,
      finalArtifacts: [],
    }
  }

  if (event.type === 'user.message') {
    return {
      changed: true,
      state: {
        ...base,
        history: appendHistory(base.history, {
          kind: 'user',
          sequence: event.sequence,
          emittedAt: event.emittedAt,
          text: bounded(textOf(event.text) || '用户消息'),
        }, historyLimit),
      },
      statusUpdate: false,
      finalArtifacts: [],
    }
  }

  if (event.type === 'artifact.created') {
    const artifact = event.artifact
    const final = artifactIsFinal(artifact)
    const known = base.artifacts.some(item => item.id === artifact.id)
    const record: TaskFoldArtifactRecord = {
      id: artifact.id,
      fileName: artifact.fileName,
      bytes: artifact.bytes,
      ...(artifact.kind === undefined ? {} : { kind: artifact.kind }),
      ...(artifact.caption === undefined ? {} : { caption: artifact.caption }),
      final,
      eventId: event.eventId,
      sequence: event.sequence,
    }
    const artifacts = known ? base.artifacts : [...base.artifacts, record]
    const next = {
      ...base,
      artifacts,
      history: appendHistory(base.history, {
        kind: 'artifact',
        sequence: event.sequence,
        emittedAt: event.emittedAt,
        text: `${final ? '最终文件' : '产物'}：${artifact.caption ?? artifact.fileName}`,
      }, historyLimit),
    }
    const terminal = next.status === 'completed'
      || next.status === 'failed'
      || next.status === 'cancelled'
      || next.status === 'interrupted'
    return {
      changed: true,
      state: next,
      statusUpdate: true,
      finalArtifacts: terminal ? unsentFinalArtifacts(next) : [],
    }
  }

  if (event.type === 'task.completed') {
    const summary = textOf(event.summary)
    const finalText = base.text.trim() === '' ? (summary === '' ? undefined : summary) : base.text
    const terminalEnvelope = terminalEnvelopeFor(event, base, 'succeeded', summary === '' ? undefined : summary)
    return {
      changed: true,
      state: {
        ...base,
        status: 'completed',
        terminalEnvelope,
        ...(summary === '' ? {} : { summary }),
        history: appendHistory(base.history, {
          kind: 'summary',
          sequence: event.sequence,
          emittedAt: event.emittedAt,
          text: '任务已完成',
        }, historyLimit),
      },
      statusUpdate: true,
      ...(finalText === undefined || base.finalTextSent ? {} : { finalText }),
      finalArtifacts: unsentFinalArtifacts(base),
    }
  }

  if (event.type === 'task.failed') {
    const outcome = failureOutcome(event)
    const terminal = isTerminalFailure(event)
    const error = {
      code: event.error.code,
      message: textOf(event.error.message) || event.error.code,
      retryable: event.error.retryable,
    }
    const status = statusOfOutcome(outcome)
    const shouldSendFinalText = terminal && !base.finalTextSent && base.text.trim() !== ''
    const terminalEnvelope = terminalEnvelopeFor(event, base, terminalStatusOfFold(status), base.summary)
    return {
      changed: true,
      state: {
        ...base,
        status,
        terminalEnvelope,
        latestError: error,
        history: appendHistory(base.history, {
          kind: 'summary',
          sequence: event.sequence,
          emittedAt: event.emittedAt,
          text: `任务${status === 'failed' ? '失败' : status === 'cancelled' ? '已取消' : status === 'interrupted' ? '已中断' : '等待补充信息'}：${error.message}`,
        }, historyLimit),
      },
      statusUpdate: true,
      ...(shouldSendFinalText ? { finalText: base.text } : {}),
      finalArtifacts: terminal ? unsentFinalArtifacts(base) : [],
    }
  }

  return { changed: false, state: previous ?? base, statusUpdate: false, finalArtifacts: [] }
}

/** Mark one final artifact as sent and persist that in fold state. */
export function markArtifactSent(state: TaskFoldState, artifact: GatewayArtifactRef): TaskFoldState {
  if (state.sentArtifactIds.includes(artifact.id)) return state
  return { ...state, sentArtifactIds: [...state.sentArtifactIds, artifact.id].slice(-256) }
}

/** Mark the final text as sent and persist that in fold state. */
export function markFinalTextSent(state: TaskFoldState): TaskFoldState {
  return state.finalTextSent ? state : { ...state, finalTextSent: true }
}

export type TaskFoldStore = {
  load(taskId: string): Promise<TaskFoldState | undefined>
  save(state: TaskFoldState): Promise<void>
}

/** In-memory store used by unit tests and non-persistent runtimes. */
export class MemoryTaskFoldStore implements TaskFoldStore {
  private readonly states = new Map<string, TaskFoldState>()

  async load(taskId: string): Promise<TaskFoldState | undefined> {
    return this.states.get(taskId)
  }

  async save(state: TaskFoldState): Promise<void> {
    this.states.set(state.taskId, state)
  }
}

/** File-backed task fold state: one 0600 JSON file per task, atomic writes. */
export class FileTaskFoldStore implements TaskFoldStore {
  constructor(private readonly directory: string) {}

  private pathOf(taskId: string): string {
    const digest = createHash('sha256').update(taskId).digest('hex')
    return join(this.directory, `${digest}.json`)
  }

  async load(taskId: string): Promise<TaskFoldState | undefined> {
    try {
      const parsed = JSON.parse(await readFile(this.pathOf(taskId), 'utf8')) as TaskFoldState
      return parsed.schema === 1 && parsed.taskId === taskId ? parsed : undefined
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      return undefined
    }
  }

  async save(state: TaskFoldState): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    const path = this.pathOf(state.taskId)
    const temp = `${path}.tmp`
    await writeFile(temp, `${JSON.stringify(state)}\n`, { mode: 0o600 })
    await rename(temp, path)
  }
}

/** Public, card-safe projection of one folded task. */
export function taskFoldView(state: TaskFoldState): {
  readonly taskId: string
  readonly topicId?: string
  readonly status: TaskFoldStatus
  readonly taskRef?: string
  readonly queuePosition?: number
  readonly currentStage?: string
  readonly acceptedAt: number
  readonly updatedAt: number
  readonly lastSequence: number
  readonly history: readonly TaskFoldEntry[]
  readonly summary?: string
  readonly latestError?: TaskFoldState['latestError']
  readonly artifactCount: number
  readonly finalArtifactCount: number
  readonly title?: string
  readonly seq?: number
  readonly parentTaskId?: string
  readonly rootTaskId?: string
  readonly sourceAgentId?: string
  readonly sourceAgentRole?: 'coordinator' | 'worker'
  readonly resultPath?: string
  readonly connectorId?: string
  readonly principalId?: string
  readonly conversationKey?: string
} {
  return {
    taskId: state.taskId,
    ...(state.topicId === undefined ? {} : { topicId: state.topicId }),
    status: state.status,
    ...(state.taskRef === undefined ? {} : { taskRef: state.taskRef }),
    ...(state.queuePosition === undefined ? {} : { queuePosition: state.queuePosition }),
    ...(state.currentStage === undefined ? {} : { currentStage: state.currentStage }),
    acceptedAt: state.acceptedAt,
    updatedAt: state.updatedAt,
    lastSequence: state.lastSequence,
    history: state.history,
    ...(state.summary === undefined ? {} : { summary: state.summary }),
    ...(state.latestError === undefined ? {} : { latestError: state.latestError }),
    artifactCount: state.artifacts.length,
    finalArtifactCount: state.artifacts.filter(artifact => artifact.final).length,
    ...(state.title === undefined ? {} : { title: state.title }),
    ...(state.seq === undefined ? {} : { seq: state.seq }),
    ...(state.parentTaskId === undefined ? {} : { parentTaskId: state.parentTaskId }),
    ...(state.rootTaskId === undefined ? {} : { rootTaskId: state.rootTaskId }),
    ...(state.sourceAgentId === undefined ? {} : { sourceAgentId: state.sourceAgentId }),
    ...(state.sourceAgentRole === undefined ? {} : { sourceAgentRole: state.sourceAgentRole }),
    ...(state.resultPath === undefined ? {} : { resultPath: state.resultPath }),
    ...(state.connectorId === undefined ? {} : { connectorId: state.connectorId }),
    ...(state.principalId === undefined ? {} : { principalId: state.principalId }),
    ...(state.conversationKey === undefined ? {} : { conversationKey: state.conversationKey }),
  }
}

export type TaskProgressView = ReturnType<typeof taskFoldView>
