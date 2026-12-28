/**
 * Optional SHE runtime orchestration.
 *
 * Owns one client/adapter/event-pump lifecycle but no dsh session state and no
 * SHE business state. Start is explicitly opt-in; every failure is isolated so
 * ordinary Feishu chat continues to work when SHE is absent.
 * @module feishu4dsh/integrations/she/runtime
 */

import type {
  GatewayCommandInvocation,
  GatewayCommandResult,
  GatewayInboundEvent,
  GatewayInteractionResponse,
  GatewayInteractionResult,
  GatewayMessageEvent,
  GatewayMessageResult,
  GatewaySnapshot,
  GatewayTaskEvent,
  ArtifactListItem,
  AttachmentRef,
  RenderIntent,
  RenderTarget,
} from '@she/protocol'
import type { SheClient } from '@she/client'
import type { FeishuRenderPort, SheApprovalRenderOptions, SheGatewayAdapter } from './adapter.js'
import {
  approvalCanCancel,
  type SheApprovalCardAction,
} from './approval-card.js'
import { feishuApprovalActor, SheApprovalApiError, type SheApprovalActionClient } from './approval-client.js'
import { chatIdOf } from './feishu-port.js'
import {
  MemorySheApprovalCardStore,
  type SheApprovalCardRecord,
  type SheApprovalCardStore,
} from './approval-store.js'
import {
  MemorySheCardTargetStore,
  type SheCardTargetStore,
} from './card-target-store.js'
import {
  approvalStatusRank,
  type SheAnyApprovalView,
  type SheApprovalStatus,
  type SheGatewayApprovalEvent,
  type SheServerEvent,
} from './approval-types.js'
import {
  createSheClient,
  probeSheClient,
  type SheProbeClient,
  type SheProbeFailure,
  type SheProbeOptions,
  type SheProbeSuccess,
} from './client.js'
import {
  commandInvocationFromFeishu,
  interactionResponseFromFeishu,
  messageEventFromFeishu,
  type FeishuSheCommandInput,
  type FeishuSheInteractionInput,
  type FeishuSheMessageInput,
} from './gateway.js'
import { normalizeSheCommandText } from './commands.js'
import { renderTaskEvent } from './render.js'
import {
  MemorySheEventCursorStore,
  pumpSheEvents,
  type SheEventCursorStore,
} from './events.js'
import type { SheIntegrationConfig } from './config.js'
import { InboundAttachmentError } from '../../attachments.js'
import type { SheAttachmentUploadInput } from './inbound-attachments.js'
import {
  isWorkerTaskIdentity,
  MemoryTaskFoldStore,
  type TaskFoldState,
  type TaskFoldStore,
  type TaskProgressMode,
} from './task-fold.js'
import { TaskFoldController, type TaskFoldRenderer } from './task-fold-controller.js'
import { taskProgressFallbackText } from './task-progress-card.js'
import {
  buildTaskTerminalEnvelope,
  composeTaskTerminalText,
  isTaskTerminalEnvelope,
  taskSeqFromRef,
  type SheMessageResultWithKey,
  type SheTaskEvent,
  type TaskTerminalEnvelope,
  type TaskTerminalStatus,
} from './task-terminal.js'
import {
  connectorIdOf,
  conversationKeyOf,
  optionalSequence,
  optionalString,
} from './protocol-compat.js'

/** Worker subtask terminal/visibility policy. */
export type WorkerTaskDisplay = 'summary-only' | 'visible'

/** Full public SHE client surface consumed by the runtime. */
export interface SheRuntimeClient extends SheProbeClient {
  /** Ordinary direct-chat message; optional until SHE publishes /v1/messages. */
  message?(message: GatewayMessageEvent, signal?: AbortSignal): Promise<GatewayMessageResult>
  command(command: GatewayCommandInvocation, signal?: AbortSignal): Promise<GatewayCommandResult>
  interaction(
    interaction: GatewayInteractionResponse,
    signal?: AbortSignal,
  ): Promise<GatewayInteractionResult>
  events(options: { readonly cursor?: string; readonly signal?: AbortSignal }): AsyncIterable<SheServerEvent>
  snapshot(signal?: AbortSignal): Promise<GatewaySnapshot>
  artifacts?(taskId: string, signal?: AbortSignal): Promise<readonly ArtifactListItem[]>
  downloadArtifact?(artifactId: string, signal?: AbortSignal): Promise<{
    readonly bytes: Uint8Array
    readonly contentType?: string
    readonly contentDisposition?: string
  }>
  /**
   * Upload one inbound attachment and receive the server-issued AttachmentRef.
   * Optional until @she/client exposes `/v1/attachments` upload support.
   */
  uploadAttachment?(input: SheAttachmentUploadInput): Promise<AttachmentRef>
  close(): Promise<void>
}

export type SheRuntimeState = 'stopped' | 'disabled' | 'starting' | 'ready' | 'unavailable'

export interface SheRuntimeStartFailure {
  readonly ok: false
  readonly state: 'disabled' | 'unavailable'
  readonly failure: SheProbeFailure
}

export interface SheRuntimeStartSuccess {
  readonly ok: true
  readonly state: 'ready'
  readonly probe: SheProbeSuccess
}

export type SheRuntimeStartResult = SheRuntimeStartFailure | SheRuntimeStartSuccess

export interface SheIntegrationRuntimeOptions {
  readonly config: SheIntegrationConfig
  readonly adapter: SheGatewayAdapter
  readonly createClient?: (config: SheIntegrationConfig) => Promise<SheRuntimeClient>
  readonly cursorStore?: SheEventCursorStore
  readonly requiredCapabilities?: SheProbeOptions['requiredCapabilities']
  readonly reconnectBaseMs?: number
  readonly reconnectMaxMs?: number
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>
  readonly onError?: (error: unknown) => void
  readonly onSnapshot?: (snapshot: GatewaySnapshot) => Promise<void> | void
  /** How long an uncorrelated task event waits for taskId/topicId mapping. */
  readonly pendingTaskEventTtlMs?: number
  /** Hard cap on buffered task events to bound memory during correlation races. */
  readonly pendingTaskEventLimit?: number
  /** Progress presentation mode; default collapse. */
  readonly progressMode?: TaskProgressMode
  /**
   * Worker subtask terminal visibility. Default `summary-only` suppresses
   * standalone Worker final text/artifacts so only the root/Coordinator reply
   * reaches the user. `visible` adds explicit Worker attribution instead.
   */
  readonly workerTaskDisplay?: WorkerTaskDisplay
  /** Durable task fold state; defaults to in-memory for tests. */
  readonly taskFoldStore?: TaskFoldStore
  readonly taskFoldHistoryLimit?: number
  readonly taskFoldThrottleMs?: number
  /** Max non-terminal text summaries per task (0 = unlimited). */
  readonly taskFoldMaxTextSummaries?: number
  /** Durable approvalId→Feishu message mapping; defaults to in-memory. */
  readonly approvalCardStore?: SheApprovalCardStore
  /** Durable rendered card messageId→RenderTarget mapping; defaults to in-memory. */
  readonly cardTargetStore?: SheCardTargetStore
  /** Public approval resolve/cancel API; absent disables interactive actions. */
  readonly approvalActions?: SheApprovalActionClient
  /** How long an unroutable approval event waits for a task/topic mapping. */
  readonly approvalEventTtlMs?: number
  /** Hard cap on buffered approval events. */
  readonly approvalEventLimit?: number
}

/** One Feishu approval button click after ACL/conversation validation. */
export interface FeishuSheApprovalActionInput {
  readonly senderId: string
  readonly senderName?: string
  readonly chatId: string
  readonly messageId: string
  readonly action: SheApprovalCardAction
}

/** Result of forwarding one approval card action to the SHE approval API. */
export type SheApprovalActionResult =
  | {
      readonly ok: true
      readonly state: 'resolved' | 'cancelled'
      readonly approval: SheAnyApprovalView
    }
  | {
      readonly ok: false
      readonly code: string
      readonly message: string
      readonly approval?: SheAnyApprovalView
    }

function failure(
  code: SheProbeFailure['code'],
  message: string,
  retryable = false,
): SheProbeFailure {
  return { ok: false, code, message, retryable }
}

/**
 * Validate the runtime shape of GatewayMessageResult before it can create a
 * correlation. @she/client performs protocol typing but not deep runtime
 * validation; this keeps malformed responses from poisoning target maps.
 */
function validMessageResult(value: unknown): SheMessageResultWithKey {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('invalid GatewayMessageResult from SHE: expected an object')
  }
  const record = value as Record<string, unknown>
  if (typeof record.accepted !== 'boolean' || typeof record.requestId !== 'string') {
    throw new Error('invalid GatewayMessageResult from SHE: accepted/requestId missing')
  }
  if (record.taskId !== undefined && typeof record.taskId !== 'string') {
    throw new Error('invalid GatewayMessageResult from SHE: taskId must be a string')
  }
  if (record.topicId !== undefined && typeof record.topicId !== 'string') {
    throw new Error('invalid GatewayMessageResult from SHE: topicId must be a string')
  }
  if (record.conversationKey !== undefined && typeof record.conversationKey !== 'string') {
    throw new Error('invalid GatewayMessageResult from SHE: conversationKey must be a string')
  }
  return {
    accepted: record.accepted,
    requestId: record.requestId,
    ...(typeof record.taskId === 'string' ? { taskId: record.taskId } : {}),
    ...(typeof record.topicId === 'string' ? { topicId: record.topicId } : {}),
    ...(typeof record.conversationKey === 'string' && record.conversationKey !== ''
      ? { conversationKey: record.conversationKey }
      : {}),
  }
}

function targetOf(event: GatewayInboundEventLike): RenderTarget {
  return {
    conversation: event.conversation,
    ...(event.replyTo === undefined ? {} : { replyTo: event.replyTo }),
  }
}

/** Structural subset shared by all gateway inbound events. */
type GatewayInboundEventLike = GatewayInboundEvent

const TARGET_MAP_LIMIT = 512
const TOPIC_WINDOW_LIMIT = 16
const TREE_LINK_LIMIT = 2_048
const TREE_WALK_LIMIT = 32

interface SheTargetContext {
  readonly taskId?: string
  readonly parentTaskId?: string
  readonly rootTaskId?: string
  readonly topicId?: string
  readonly connectorId?: string
  readonly principalId?: string
  readonly conversationKey?: string
}

interface TopicTargetRecord {
  readonly target: RenderTarget
  readonly connectorId?: string
}

interface TaskTreeLink {
  readonly parentTaskId?: string
  readonly rootTaskId?: string
}

type TargetResolutionIssue =
  | 'ambiguous_topic'
  | 'ambiguous_conversation'
  | 'route_conflict'
  | 'unmapped'

interface TargetResolution {
  readonly target?: RenderTarget
  readonly issue?: TargetResolutionIssue
}

interface PendingTaskEvent {
  readonly event: SheTaskEvent
  readonly timer: ReturnType<typeof setTimeout>
}

interface PendingApprovalEvent {
  readonly event: SheGatewayApprovalEvent
  readonly timer: ReturnType<typeof setTimeout>
}

/** Composite key for principal-scoped SHE conversation correlation. */
function conversationTargetKey(connectorId: string | undefined, conversationKey: string): string {
  return `${connectorId ?? ''}\u0000${conversationKey}`
}

function taskTargetContext(event: SheTaskEvent): SheTargetContext {
  const record = event as unknown as Record<string, unknown>
  return {
    taskId: event.taskId,
    ...(optionalString(record.parentTaskId) === undefined ? {} : { parentTaskId: optionalString(record.parentTaskId) }),
    ...(optionalString(record.rootTaskId) === undefined ? {} : { rootTaskId: optionalString(record.rootTaskId) }),
    ...(optionalString(record.topicId) === undefined ? {} : { topicId: optionalString(record.topicId) }),
    ...(optionalString(record.connectorId) === undefined ? {} : { connectorId: optionalString(record.connectorId) }),
    ...(optionalString(record.principalId) === undefined ? {} : { principalId: optionalString(record.principalId) }),
    ...(conversationKeyOf(event) === undefined ? {} : { conversationKey: conversationKeyOf(event) }),
  }
}

function approvalTargetContext(event: SheGatewayApprovalEvent): SheTargetContext {
  const taskId = event.taskId ?? event.approval.request.context?.taskId
  const topicId = event.topicId ?? event.approval.request.context?.topicId
  return {
    ...(taskId === undefined ? {} : { taskId }),
    ...(topicId === undefined ? {} : { topicId }),
    ...(optionalString(event.connectorId) === undefined ? {} : { connectorId: optionalString(event.connectorId) }),
    ...(optionalString(event.principalId) === undefined ? {} : { principalId: optionalString(event.principalId) }),
    ...(conversationKeyOf(event) === undefined ? {} : { conversationKey: conversationKeyOf(event) }),
  }
}

function taskDiagnostic(event: SheTaskEvent): string {
  const context = taskTargetContext(event)
  return [
    `eventId=${event.eventId}`,
    `taskId=${event.taskId}`,
    `topicId=${context.topicId ?? '-'}`,
    `parentTaskId=${context.parentTaskId ?? '-'}`,
    `rootTaskId=${context.rootTaskId ?? '-'}`,
    `connectorId=${context.connectorId ?? '-'}`,
    `principalId=${context.principalId ?? '-'}`,
    `conversationKey=${context.conversationKey ?? '-'}`,
  ].join(' ')
}

function approvalDiagnostic(event: SheGatewayApprovalEvent): string {
  const context = approvalTargetContext(event)
  return [
    `eventId=${event.eventId}`,
    `approvalId=${event.approvalId}`,
    `taskId=${context.taskId ?? '-'}`,
    `topicId=${context.topicId ?? '-'}`,
    `connectorId=${context.connectorId ?? '-'}`,
    `principalId=${context.principalId ?? '-'}`,
    `conversationKey=${context.conversationKey ?? '-'}`,
  ].join(' ')
}

function terminalStatusOfState(status: TaskFoldState['status']): TaskTerminalStatus {
  switch (status) {
    case 'completed': return 'succeeded'
    case 'failed': return 'failed'
    case 'cancelled': return 'cancelled'
    case 'interrupted': return 'interrupted'
    case 'needs_attention': return 'needs_attention'
    default: return 'succeeded'
  }
}

function taskTerminalEnvelopeForEvent(event: SheTaskEvent): TaskTerminalEnvelope {
  const record = event as unknown as Record<string, unknown>
  const incoming = record.terminalEnvelope
  if (isTaskTerminalEnvelope(incoming)) return incoming
  const status: TaskTerminalStatus = event.type === 'task.failed'
    ? event.outcome === 'cancelled'
      ? 'cancelled'
      : event.outcome === 'interrupted'
        ? 'interrupted'
        : event.outcome === 'needs_attention'
          ? 'needs_attention'
          : 'failed'
    : 'succeeded'
  const title = optionalString(record.title)
  const seq = optionalSequence(record.seq)
  const parentTaskId = optionalString(record.parentTaskId)
  const rootTaskId = optionalString(record.rootTaskId)
  const sourceAgentId = optionalString(record.sourceAgentId)
  const sourceAgentRole = record.sourceAgentRole === 'coordinator' || record.sourceAgentRole === 'worker'
    ? record.sourceAgentRole
    : undefined
  const resultPath = optionalString(record.resultPath)
  const summary = optionalString(record.summary)
  return buildTaskTerminalEnvelope({
    taskId: event.taskId,
    status,
    ...(title === undefined ? {} : { title }),
    ...(seq === undefined ? {} : { seq }),
    ...(parentTaskId === undefined ? {} : { parentTaskId }),
    ...(rootTaskId === undefined ? {} : { rootTaskId }),
    ...(sourceAgentId === undefined ? {} : { sourceAgentId }),
    ...(sourceAgentRole === undefined ? {} : { sourceAgentRole }),
    ...(resultPath === undefined ? {} : { resultPath }),
    ...(summary === undefined ? {} : { summary }),
  })
}

function workerEventIdentity(event: SheTaskEvent): {
  readonly worker: boolean
  readonly sourceAgentId?: string
} {
  const record = event as unknown as Record<string, unknown>
  const sourceAgentId = optionalString(record.sourceAgentId)
  return {
    worker: optionalString(record.parentTaskId) !== undefined || record.sourceAgentRole === 'worker',
    ...(sourceAgentId === undefined ? {} : { sourceAgentId }),
  }
}

function taskTerminalEnvelopeForState(state: TaskFoldState): TaskTerminalEnvelope {
  if (isTaskTerminalEnvelope(state.terminalEnvelope)) return state.terminalEnvelope
  const seq = state.seq ?? taskSeqFromRef(state.taskRef)
  return buildTaskTerminalEnvelope({
    taskId: state.taskId,
    status: terminalStatusOfState(state.status),
    ...(state.title === undefined ? {} : { title: state.title }),
    ...(seq === undefined ? {} : { seq }),
    ...(state.parentTaskId === undefined ? {} : { parentTaskId: state.parentTaskId }),
    ...(state.rootTaskId === undefined ? {} : { rootTaskId: state.rootTaskId }),
    ...(state.sourceAgentId === undefined ? {} : { sourceAgentId: state.sourceAgentId }),
    ...(state.sourceAgentRole === undefined ? {} : { sourceAgentRole: state.sourceAgentRole }),
    ...(state.resultPath === undefined ? {} : { resultPath: state.resultPath }),
    ...(state.summary === undefined ? {} : { summary: state.summary }),
  })
}

function approvalStatusForEvent(event: SheGatewayApprovalEvent): SheApprovalStatus {
  if (event.type === 'approval.cancelled') return 'cancelled'
  if (event.type === 'approval.expired') return 'expired'
  if (event.type === 'approval.reply_failed') return 'reply_failed'
  if (event.type === 'approval.resolved') return event.decision === 'approve' ? 'approved' : 'denied'
  return event.approval.status
}

function approvalForEvent(event: SheGatewayApprovalEvent): SheAnyApprovalView {
  const status = approvalStatusForEvent(event)
  if (event.approval.status === status) return event.approval
  return { ...event.approval, status }
}

function errorIntent(requestId: string, error: unknown): {
  kind: 'text'
  renderId: string
  sequence: number
  format: 'plain'
  text: string
} {
  return {
    kind: 'text',
    renderId: `${requestId}:error`,
    sequence: 1,
    format: 'plain',
    text: `SHE is unavailable: ${error instanceof Error ? error.message : String(error)}`,
  }
}

interface RenderDiagnosticContext {
  readonly eventId?: string
  readonly taskId?: string
  readonly connectorId?: string
  readonly principalId?: string
  readonly conversationKey?: string
}

/** Append task/target context to a render failure without dropping its code. */
function renderErrorWithContext(
  error: unknown,
  target: RenderTarget,
  context: RenderDiagnosticContext = {},
): Error {
  const base = error instanceof Error ? error : new Error(String(error))
  const detail = [
    `eventId=${context.eventId ?? '-'}`,
    `taskId=${context.taskId ?? '-'}`,
    `connectorId=${context.connectorId ?? '-'}`,
    `principalId=${context.principalId ?? '-'}`,
    `conversationKey=${context.conversationKey ?? '-'}`,
    `conversationId=${target.conversation.id}`,
    `conversationKind=${target.conversation.kind}`,
    `conversationThreadId=${target.conversation.threadId ?? target.replyTo?.threadId ?? '-'}`,
    `replyTo.messageId=${target.replyTo?.messageId ?? '-'}`,
    `replyTo.threadId=${target.replyTo?.threadId ?? '-'}`,
  ].join(' ')
  const wrapped = new Error(`${base.message} (${detail})`, { cause: error })
  wrapped.name = base.name
  const code = typeof error === 'object' && error !== null
    ? (error as { code?: unknown }).code
    : undefined
  if (typeof code === 'string') (wrapped as Error & { code?: string }).code = code
  return wrapped
}

function renderContextOfTaskEvent(event: SheTaskEvent): RenderDiagnosticContext {
  const context = taskTargetContext(event)
  return {
    eventId: event.eventId,
    taskId: event.taskId,
    ...(context.connectorId === undefined ? {} : { connectorId: context.connectorId }),
    ...(context.principalId === undefined ? {} : { principalId: context.principalId }),
    ...(context.conversationKey === undefined ? {} : { conversationKey: context.conversationKey }),
  }
}

/**
 * Lifecycle owner for one SHE connection.
 *
 * `start()` resolves ready once health/hello negotiation succeeds. The event
 * pump then runs in the background until `stop()` or an unrecoverable failure.
 */
export class SheIntegrationRuntime {
  private stateValue: SheRuntimeState = 'stopped'
  private lastErrorValue: unknown
  private lastTransitionAtValue = Date.now()
  private client: SheRuntimeClient | undefined
  private probeValue: SheProbeSuccess | undefined
  private abortController: AbortController | undefined
  private pumpPromise: Promise<void> | undefined
  private snapshotValue: GatewaySnapshot | undefined
  private readonly cursorStore: SheEventCursorStore
  /** Card message id -> original target, used to preserve thread/conversation on clicks. */
  private readonly renderedTargets = new Map<string, RenderTarget>()
  /** Exact taskId -> render target, established only by accepted receipts/inheritance. */
  private readonly taskTargets = new Map<string, RenderTarget>()
  /** Principal-scoped (connectorId, conversationKey) -> target correlation. */
  private readonly conversationTargets = new Map<string, RenderTarget>()
  /**
   * Topic -> all known windows. Topic is only a compatibility label; a topic
   * shared by multiple windows is ambiguous and never silently picks one.
   */
  private readonly topicTargets = new Map<string, Map<string, TopicTargetRecord>>()
  /** taskId -> parent/root links used to resolve delegated subtree events. */
  private readonly taskTreeLinks = new Map<string, TaskTreeLink>()
  /** Artifacts already sent or represented as text, so event+RenderIntent do not duplicate. */
  private readonly deliveredArtifacts = new Set<string>()
  /** Task events that arrived before a target could be resolved safely. */
  private readonly pendingTaskEvents = new Map<string, PendingTaskEvent>()
  private readonly pendingTaskEventTtlMs: number
  private readonly pendingTaskEventLimit: number
  /** Approval id -> rendered card mapping; durable when configured by the gateway. */
  private readonly approvalCards = new Map<string, SheApprovalCardRecord>()
  private readonly pendingApprovalEvents = new Map<string, PendingApprovalEvent>()
  private readonly approvalActionsInFlight = new Set<string>()
  private readonly approvalCardStore: SheApprovalCardStore
  private readonly cardTargetStore: SheCardTargetStore
  private readonly pendingApprovalEventTtlMs: number
  private readonly pendingApprovalEventLimit: number
  private readonly progressMode: TaskProgressMode
  private readonly workerTaskDisplay: WorkerTaskDisplay
  private readonly foldController: TaskFoldController | undefined

  constructor(private readonly options: SheIntegrationRuntimeOptions) {
    this.cursorStore = options.cursorStore ?? new MemorySheEventCursorStore()
    this.pendingTaskEventTtlMs = options.pendingTaskEventTtlMs ?? 30_000
    this.pendingTaskEventLimit = options.pendingTaskEventLimit ?? 256
    this.approvalCardStore = options.approvalCardStore ?? new MemorySheApprovalCardStore()
    this.cardTargetStore = options.cardTargetStore ?? new MemorySheCardTargetStore()
    this.pendingApprovalEventTtlMs = options.approvalEventTtlMs ?? 30_000
    this.pendingApprovalEventLimit = options.approvalEventLimit ?? 256
    this.progressMode = options.progressMode ?? 'collapse'
    this.workerTaskDisplay = options.workerTaskDisplay ?? 'summary-only'
    if (this.progressMode !== 'verbose') {
      const adapter = this.options.adapter
      const renderer: TaskFoldRenderer = {
        get canUpdateStatus(): boolean {
          return adapter.canUpdateTaskProgress === true
        },
        renderStatus: async (target, view, mode, messageId) => {
          if (this.options.adapter.renderTaskProgress === undefined) {
            throw new Error('adapter does not implement task progress rendering')
          }
          try {
            const receipt = await this.options.adapter.renderTaskProgress(target, view, mode, messageId)
            if (messageId === undefined && receipt.messageId !== undefined) {
              await this.rememberCardTarget(receipt.messageId, target)
            }
            return receipt
          } catch (error) {
            throw renderErrorWithContext(error, target, {
              taskId: view.taskId,
              ...(view.connectorId === undefined ? {} : { connectorId: view.connectorId }),
              ...(view.principalId === undefined ? {} : { principalId: view.principalId }),
              ...(view.conversationKey === undefined ? {} : { conversationKey: view.conversationKey }),
            })
          }
        },
        renderFallbackStatus: async (target, view) => {
          try {
            await this.options.adapter.render(target, {
              kind: 'text',
              renderId: `task:${view.taskId}:status-fallback`,
              sequence: view.lastSequence,
              format: 'plain',
              text: taskProgressFallbackText(view),
            })
          } catch (error) {
            throw renderErrorWithContext(error, target, {
              taskId: view.taskId,
              ...(view.connectorId === undefined ? {} : { connectorId: view.connectorId }),
              ...(view.principalId === undefined ? {} : { principalId: view.principalId }),
              ...(view.conversationKey === undefined ? {} : { conversationKey: view.conversationKey }),
            })
          }
        },
        renderFinalText: async (target, text, state) => {
          const worker = isWorkerTaskIdentity(state)
          if (worker && this.workerTaskDisplay !== 'visible') return
          const envelope = taskTerminalEnvelopeForState(state)
          const renderedText = composeTaskTerminalText(
            envelope,
            text,
            worker ? { workerAgentId: state.sourceAgentId ?? 'worker' } : {},
          )
          try {
            await this.options.adapter.render(target, {
              kind: 'text',
              renderId: `task:${state.taskId}:final-text`,
              sequence: state.lastSequence,
              format: 'markdown',
              text: renderedText,
            })
          } catch (error) {
            throw renderErrorWithContext(error, target, {
              taskId: state.taskId,
              ...(state.connectorId === undefined ? {} : { connectorId: state.connectorId }),
              ...(state.principalId === undefined ? {} : { principalId: state.principalId }),
              ...(state.conversationKey === undefined ? {} : { conversationKey: state.conversationKey }),
            })
          }
        },
        renderFinalArtifact: async (target, delivery, state) => {
          const worker = isWorkerTaskIdentity(state)
          if (worker && this.workerTaskDisplay !== 'visible') return
          const baseCaption = delivery.artifact.caption ?? delivery.artifact.fileName
          try {
            await this.options.adapter.render(target, {
              kind: 'file',
              renderId: `task:${delivery.eventId}:artifact`,
              sequence: delivery.sequence,
              artifact: delivery.artifact,
              caption: worker
                ? `Worker: ${state.sourceAgentId ?? 'worker'} · ${baseCaption}`
                : baseCaption,
              approval: 'channel-policy',
            })
          } catch (error) {
            throw renderErrorWithContext(error, target, {
              eventId: delivery.eventId,
              taskId: state.taskId,
              ...(state.connectorId === undefined ? {} : { connectorId: state.connectorId }),
              ...(state.principalId === undefined ? {} : { principalId: state.principalId }),
              ...(state.conversationKey === undefined ? {} : { conversationKey: state.conversationKey }),
            })
          }
        },
        renderImmediate: async (event, target) => {
          const intent = renderTaskEvent(event as unknown as GatewayTaskEvent)
          if (intent !== undefined) {
            await this.renderAndRemember(target, intent, renderContextOfTaskEvent(event))
          }
        },
      }
      this.foldController = new TaskFoldController({
        store: options.taskFoldStore ?? new MemoryTaskFoldStore(),
        renderer,
        mode: this.progressMode,
        ...(options.taskFoldHistoryLimit === undefined ? {} : { historyLimit: options.taskFoldHistoryLimit }),
        ...(options.taskFoldThrottleMs === undefined ? {} : { throttleMs: options.taskFoldThrottleMs }),
        ...(options.taskFoldMaxTextSummaries === undefined ? {} : { maxTextStatusUpdates: options.taskFoldMaxTextSummaries }),
        onError: error => this.options.onError?.(error),
      })
    } else {
      this.foldController = undefined
    }
  }

  get state(): SheRuntimeState {
    return this.stateValue
  }

  get lastError(): unknown {
    return this.lastErrorValue
  }

  get lastTransitionAt(): number {
    return this.lastTransitionAtValue
  }

  get probe(): SheProbeSuccess | undefined {
    return this.probeValue
  }

  /** True when the active SHE client can upload inbound attachments. */
  get supportsAttachmentUpload(): boolean {
    return typeof this.client?.uploadAttachment === 'function'
  }

  /**
   * Fail fast when the active client cannot upload attachments.
   *
   * Exposed so gateways can reject before downloading resource bytes. The
   * same check guards `uploadAttachment()`.
   */
  assertAttachmentUploadSupported(): void {
    if (this.client === undefined) {
      throw new InboundAttachmentError({
        code: 'attachment_upload_unavailable',
        phase: 'upload',
        detail: 'SHE runtime is not ready',
      })
    }
    if (typeof this.client.uploadAttachment !== 'function') {
      throw new InboundAttachmentError({
        code: 'attachment_upload_unsupported',
        phase: 'upload',
        detail: '当前 @she/client 不支持入站附件上传（需要 @she/client 0.1.4+ 与 SHE /v1/attachments）',
      })
    }
  }

  /**
   * Upload one inbound attachment through the active public client.
   *
   * Never degrades to placeholder text: an unsupported client or an unready
   * runtime raises a structured InboundAttachmentError that the gateway can
   * surface in the originating conversation.
   */
  async uploadAttachment(input: SheAttachmentUploadInput): Promise<AttachmentRef> {
    this.assertAttachmentUploadSupported()
    const client = this.client
    if (client?.uploadAttachment === undefined) {
      // assertAttachmentUploadSupported above guarantees this is unreachable.
      throw new InboundAttachmentError({
        code: 'attachment_upload_unsupported',
        phase: 'upload',
        detail: '当前 @she/client 不支持入站附件上传',
      })
    }
    return await client.uploadAttachment(input)
  }

  get lastSnapshot(): GatewaySnapshot | undefined {
    return this.snapshotValue
  }

  /** Number of task events waiting for a task/topic target correlation. */
  get pendingTaskEventCount(): number {
    return this.pendingTaskEvents.size
  }

  /** Number of approval events waiting for a task/topic target correlation. */
  get pendingApprovalEventCount(): number {
    return this.pendingApprovalEvents.size
  }

  /** Start only when explicitly enabled; never throws for expected failures. */
  async start(): Promise<SheRuntimeStartResult> {
    if (this.stateValue === 'ready') {
      if (this.probeValue === undefined) throw new Error('SHE runtime is ready without a probe')
      return { ok: true, state: 'ready', probe: this.probeValue }
    }
    if (!this.options.config.enabled) {
      this.stateValue = 'disabled'
      this.lastTransitionAtValue = Date.now()
      return { ok: false, state: 'disabled', failure: failure('disabled', 'SHE integration is disabled') }
    }
    if (this.stateValue === 'starting') throw new Error('SHE runtime is already starting')
    this.stateValue = 'starting'
    this.lastTransitionAtValue = Date.now()

    let client: SheRuntimeClient | undefined
    try {
      client = await (this.options.createClient?.(this.options.config) ?? createSheClient(this.options.config))
      const probe = await probeSheClient(client, {
        ...(this.options.requiredCapabilities === undefined
          ? {}
          : { requiredCapabilities: this.options.requiredCapabilities }),
      })
      if (!probe.ok) {
        await client.close().catch(() => undefined)
        this.stateValue = 'unavailable'
        this.lastErrorValue = probe
        this.lastTransitionAtValue = Date.now()
        this.options.onError?.(probe)
        return { ok: false, state: 'unavailable', failure: probe }
      }
      this.client = client
      this.probeValue = probe
      await this.options.adapter.start({ onInbound: event => this.dispatchInbound(event) })
      const controller = new AbortController()
      this.abortController = controller
      this.pumpPromise = pumpSheEvents({
        client,
        signal: controller.signal,
        cursorStore: this.cursorStore,
        sink: {
          render: async (target, intent) => { await this.renderAndRemember(target, intent) },
          task: async event => { await this.handleTaskEvent(event) },
          approval: async event => { await this.handleApprovalEvent(event) },
          snapshot: async snapshot => {
            this.snapshotValue = snapshot
            await this.options.onSnapshot?.(snapshot)
          },
          error: async error => {
            this.lastErrorValue = error
            this.options.onError?.(error)
          },
        },
        ...(this.options.reconnectBaseMs === undefined ? {} : { reconnectBaseMs: this.options.reconnectBaseMs }),
        ...(this.options.reconnectMaxMs === undefined ? {} : { reconnectMaxMs: this.options.reconnectMaxMs }),
        ...(this.options.sleep === undefined ? {} : { sleep: this.options.sleep }),
        onError: error => this.options.onError?.(error),
      }).catch(error => { this.options.onError?.(error) })
      this.stateValue = 'ready'
      this.lastErrorValue = undefined
      this.lastTransitionAtValue = Date.now()
      return { ok: true, state: 'ready', probe }
    } catch (error) {
      await client?.close().catch(() => undefined)
      this.client = undefined
      this.stateValue = 'unavailable'
      this.lastErrorValue = error
      this.lastTransitionAtValue = Date.now()
      const result = failure('internal', error instanceof Error ? error.message : String(error))
      this.options.onError?.(result)
      return { ok: false, state: 'unavailable', failure: result }
    }
  }

  /** Forward a Feishu `/she ...` message. Returns false for non-SHE text. */
  async handleFeishuText(input: Omit<FeishuSheCommandInput, 'rawCommand'> & { readonly text: string }): Promise<boolean> {
    const rawCommand = normalizeSheCommandText(input.text)
    if (rawCommand === undefined) return false
    await this.dispatchInbound(commandInvocationFromFeishu({ ...input, rawCommand }))
    return true
  }

  /** Original target for a rendered card, when still in the process cache. */
  targetForMessage(messageId: string | undefined): RenderTarget | undefined {
    return messageId === undefined ? undefined : this.renderedTargets.get(messageId)
  }

  /**
   * Resolve an ordinary card's original target across process-local cache
   * eviction and connector restarts. Missing records stay undefined so the
   * caller can fail closed instead of degrading to a chat-level target.
   */
  async targetForMessageDurable(messageId: string | undefined): Promise<RenderTarget | undefined> {
    if (messageId === undefined) return undefined
    const cached = this.renderedTargets.get(messageId)
    if (cached !== undefined) return cached
    let record
    try {
      record = await this.cardTargetStore.load(messageId)
    } catch (error) {
      this.options.onError?.(new Error(
        `failed to load rendered card target for ${messageId}: ${error instanceof Error ? error.message : String(error)}`,
      ))
      return undefined
    }
    if (record === undefined) return undefined
    this.rememberRenderedTarget(messageId, record.target)
    return record.target
  }

  /**
   * Resolve an approval card's original target after a process restart.
   * The durable mapping is loaded lazily and the message→target cache is
   * repopulated so subsequent normal card actions also work.
   */
  async targetForApprovalMessage(
    approvalId: string,
    messageId: string | undefined,
  ): Promise<RenderTarget | undefined> {
    let record = this.approvalCards.get(approvalId)
    if (record === undefined) record = await this.approvalCardStore.load(approvalId)
    if (record === undefined) return undefined
    if (messageId !== undefined && record.messageId !== messageId) return undefined
    this.approvalCards.set(approvalId, record)
    if (record.messageId !== undefined) {
      this.rememberRenderedTarget(record.messageId, record.target)
    }
    return record.target
  }

  /** Original target remembered from one taskId (diagnostics and tests). */
  targetForTask(taskId: string): RenderTarget | undefined {
    return this.taskTargets.get(taskId)
  }

  /** Original target remembered from one topicId, only when unambiguous. */
  targetForTopic(topicId: string): RenderTarget | undefined {
    const bucket = this.topicTargets.get(topicId)
    if (bucket === undefined) return undefined
    const distinct = new Map<string, RenderTarget>()
    for (const record of bucket.values()) {
      distinct.set(record.target.conversation.id, record.target)
    }
    if (distinct.size !== 1) return undefined
    return distinct.values().next().value
  }

  /** Target correlated by (connectorId, principal-scoped conversationKey). */
  targetForConversation(connectorId: string | undefined, conversationKey: string): RenderTarget | undefined {
    return this.conversationTargets.get(conversationTargetKey(connectorId, conversationKey))
  }

  /**
   * Forward one ordinary Feishu message to SHE. This is the direct SHE mode:
   * no `/she` prefix and no local agent routing. The text is opaque to
   * feishu4dsh; SHE owns command parsing and conversation→agent binding.
   */
  async handleFeishuMessage(input: FeishuSheMessageInput): Promise<void> {
    await this.dispatchInbound(messageEventFromFeishu(input))
  }

  /** Forward a Feishu card/form action to SHE. */
  async handleFeishuInteraction(input: FeishuSheInteractionInput): Promise<void> {
    const renderedTarget = input.messageId === undefined
      ? undefined
      : this.renderedTargets.get(input.messageId)
    await this.dispatchInbound(interactionResponseFromFeishu(input, renderedTarget))
  }

  /** Dispatch one already-mapped gateway inbound event. */
  async dispatchInbound(event: GatewayInboundEvent): Promise<boolean> {
    const client = this.client
    if (client === undefined) throw new Error('SHE runtime is not ready')
    const target = targetOf(event)
    const connectorId = connectorIdOf(event)
    const requestId = (event as { readonly requestId?: string }).requestId ?? 'unknown'
    // Record the inbound conversation before calling SHE so an event that races
    // ahead of the HTTP receipt can still resolve if it carries conversationKey.
    this.rememberConversationTarget(connectorId, event.conversation.id, target)
    try {
      if (event.kind === 'command') {
        const result = await client.command(event)
        await this.renderResult(target, result, connectorId)
        return true
      }
      if (event.kind === 'interaction') {
        const result = await client.interaction(event)
        await this.renderResult(target, result, connectorId)
        return true
      }
      if (event.kind === 'message') {
        if (client.message === undefined) {
          throw new Error('SHE client does not expose direct messages (/v1/messages); upgrade @she/client or enable the SHE message service')
        }
        const result = validMessageResult(await client.message(event))
        await this.renderResult(target, result, connectorId)
        await this.renderAcceptedReceipt(target, result)
        if (result.accepted
          && result.taskId === undefined
          && result.topicId === undefined
          && result.conversationKey === undefined) {
          this.options.onError?.(new Error(
            'SHE accepted the message without taskId/topicId/conversationKey; later task events cannot be correlated to this Feishu conversation',
          ))
        }
        return true
      }
      await this.options.adapter.render(target, {
        kind: 'text',
        renderId: `${requestId}:unsupported`,
        sequence: 1,
        format: 'plain',
        text: 'This Feishu message type is not supported by SHE gateway.v1.',
      })
      return true
    } catch (error) {
      this.lastErrorValue = error
      await this.renderAndRemember(target, errorIntent(requestId, error)).catch(() => undefined)
      this.options.onError?.(error)
      return false
    }
  }

  async stop(): Promise<void> {
    this.abortController?.abort()
    this.clearPendingTaskEvents()
    this.clearPendingApprovalEvents()
    this.approvalActionsInFlight.clear()
    await this.pumpPromise?.catch(() => undefined)
    this.pumpPromise = undefined
    this.abortController = undefined
    await this.foldController?.stop().catch(() => undefined)
    await this.options.adapter.stop().catch(() => undefined)
    const client = this.client
    this.client = undefined
    await client?.close().catch(() => undefined)
    this.stateValue = 'stopped'
    this.lastTransitionAtValue = Date.now()
  }

  /** Route or buffer one additive SHE approval event using the shared resolver. */
  private async handleApprovalEvent(event: SheGatewayApprovalEvent): Promise<void> {
    const context = approvalTargetContext(event)
    const resolution = this.resolveTarget(context)
    if (resolution.target === undefined) {
      this.reportResolutionIssue('approval', event, resolution.issue)
      this.bufferApprovalEvent(event)
      return
    }
    const target = resolution.target
    if (context.taskId !== undefined) this.rememberTarget(this.taskTargets, context.taskId, target)
    if (context.conversationKey !== undefined) {
      this.rememberConversationTarget(context.connectorId, context.conversationKey, target)
    }
    await this.renderApprovalEvent(event, target)
    await this.flushPendingApprovalEvents()
    await this.flushPendingTaskEvents()
  }

  private bufferApprovalEvent(event: SheGatewayApprovalEvent): void {
    if (this.pendingApprovalEvents.has(event.eventId)) return
    if (this.pendingApprovalEvents.size >= this.pendingApprovalEventLimit) {
      this.options.onError?.(new Error(
        `SHE approval event dropped: pending approval buffer is full (${approvalDiagnostic(event)})`,
      ))
      return
    }
    const timer = setTimeout(() => {
      const pending = this.pendingApprovalEvents.get(event.eventId)
      if (pending === undefined) return
      this.pendingApprovalEvents.delete(event.eventId)
      this.options.onError?.(new Error(
        `SHE approval event has no correlated Feishu RenderTarget after ${String(this.pendingApprovalEventTtlMs)}ms; not sending a card (${approvalDiagnostic(event)})`,
      ))
    }, this.pendingApprovalEventTtlMs)
    timer.unref?.()
    this.pendingApprovalEvents.set(event.eventId, { event, timer })
  }

  private clearPendingApprovalEvents(): void {
    for (const pending of this.pendingApprovalEvents.values()) clearTimeout(pending.timer)
    this.pendingApprovalEvents.clear()
  }

  private async flushPendingApprovalEvents(): Promise<void> {
    let progressed = true
    while (progressed) {
      progressed = false
      for (const [key, pending] of [...this.pendingApprovalEvents.entries()]) {
        if (!this.pendingApprovalEvents.has(key)) continue
        const context = approvalTargetContext(pending.event)
        const target = this.resolveTarget(context).target
        if (target === undefined) continue
        clearTimeout(pending.timer)
        this.pendingApprovalEvents.delete(key)
        if (context.taskId !== undefined) this.rememberTarget(this.taskTargets, context.taskId, target)
        if (context.conversationKey !== undefined) {
          this.rememberConversationTarget(context.connectorId, context.conversationKey, target)
        }
        await this.renderApprovalEvent(pending.event, target)
        progressed = true
      }
    }
  }

  /**
   * Validate one button action against the canonical approval view and submit
   * it through the public approval API. Local state only gates duplicate
   * clicks; the card is refreshed from the server after conflict/success.
   */
  async handleFeishuApprovalAction(input: FeishuSheApprovalActionInput): Promise<SheApprovalActionResult> {
    const { action } = input
    let record = this.approvalCards.get(action.approvalId)
    if (record === undefined) record = await this.approvalCardStore.load(action.approvalId)
    if (record === undefined) {
      return { ok: false, code: 'not_found', message: 'approval card mapping not found' }
    }
    this.approvalCards.set(action.approvalId, record)
    if (record.messageId === undefined || record.messageId !== input.messageId) {
      return { ok: false, code: 'invalid_action', message: 'approval card does not belong to this message' }
    }
    if (chatIdOf(record.target) !== input.chatId) {
      return { ok: false, code: 'invalid_action', message: 'approval card action came from a different Feishu chat' }
    }
    let approval = record.approval
    if (approval === undefined) {
      if (this.options.approvalActions === undefined) {
        return { ok: false, code: 'unavailable', message: 'SHE approval action client is not configured' }
      }
      try {
        approval = await this.options.approvalActions.getApproval(action.approvalId)
      } catch (error) {
        return {
          ok: false,
          code: error instanceof SheApprovalApiError ? error.code : 'internal',
          message: error instanceof Error ? error.message : String(error),
        }
      }
    }
    if (approval.status !== 'pending') {
      try {
        record = await this.renderApprovalRecord(record.target, approval, {
          eventId: `action:${action.approvalId}:terminal-refresh`,
          sequence: record.lastSequence ?? 0,
          messageId: record.messageId,
        })
      } catch (error) {
        this.options.onError?.(error)
      }
      return { ok: false, code: 'not_pending', message: 'approval is no longer pending', approval }
    }
    if (this.options.approvalActions === undefined) {
      return { ok: false, code: 'unavailable', message: 'SHE approval action client is not configured', approval }
    }
    if (action.decision === 'cancel') {
      if (!approvalCanCancel(approval)) {
        return { ok: false, code: 'invalid_option', message: 'approval has no canonical once-scoped cancel option', approval }
      }
    } else {
      const option = approval.request.options.find(candidate =>
        candidate.optionId === action.optionId
        && candidate.scope === 'once'
        && candidate.effect === action.decision)
      if (option === undefined) {
        return { ok: false, code: 'invalid_option', message: 'approval option is not a canonical once-scoped option', approval }
      }
    }
    if (this.approvalActionsInFlight.has(action.approvalId)) {
      return { ok: false, code: 'duplicate_action', message: 'approval action is already in flight', approval }
    }
    this.approvalActionsInFlight.add(action.approvalId)
    const sequence = (record.lastSequence ?? 0) + 1
    try {
      // Disable buttons before the network call. A failed patch is logged but
      // must not prevent an otherwise valid server-side decision.
      try {
        await this.renderApprovalRecord(record.target, approval, {
          eventId: `action:${action.approvalId}:submitting:${String(sequence)}`,
          sequence,
          messageId: record.messageId,
          submitting: true,
        })
      } catch (error) {
        this.options.onError?.(error)
      }
      const actor = feishuApprovalActor(input.senderId)
      let updated: SheAnyApprovalView
      try {
        updated = action.decision === 'cancel'
          ? await this.options.approvalActions.cancelApproval(action.approvalId, {}, actor)
          : await this.options.approvalActions.resolveApproval(
              action.approvalId,
              {
                decision: action.decision,
                ...(action.optionId === undefined ? {} : { optionId: action.optionId }),
              },
              actor,
            )
      } catch (error) {
        if (error instanceof SheApprovalApiError && error.code === 'conflict') {
          try {
            const latest = await this.options.approvalActions.getApproval(action.approvalId)
            await this.renderApprovalRecord(record.target, latest, {
              eventId: `action:${action.approvalId}:conflict-refresh:${String(sequence)}`,
              sequence,
              messageId: record.messageId,
              notice: '审批状态已在其他端更新，已从 SHE 刷新。',
            })
            return { ok: false, code: 'conflict', message: error.message, approval: latest }
          } catch (refreshError) {
            this.options.onError?.(refreshError)
          }
        }
        try {
          await this.renderApprovalRecord(record.target, approval, {
            eventId: `action:${action.approvalId}:error:${String(sequence)}`,
            sequence,
            messageId: record.messageId,
            notice: `审批操作失败：${error instanceof Error ? error.message : String(error)}`,
          })
        } catch (renderError) {
          this.options.onError?.(renderError)
        }
        return {
          ok: false,
          code: error instanceof SheApprovalApiError ? error.code : 'internal',
          message: error instanceof Error ? error.message : String(error),
          approval,
        }
      }
      try {
        await this.renderApprovalRecord(record.target, updated, {
          eventId: `action:${action.approvalId}:${updated.status}:${String(sequence)}`,
          sequence,
          messageId: record.messageId,
        })
      } catch (error) {
        this.options.onError?.(error)
      }
      return {
        ok: true,
        state: action.decision === 'cancel' ? 'cancelled' : 'resolved',
        approval: updated,
      }
    } finally {
      this.approvalActionsInFlight.delete(action.approvalId)
    }
  }

  /** Create or patch one approval card and persist the delivery mapping. */
  private async renderApprovalEvent(event: SheGatewayApprovalEvent, target: RenderTarget): Promise<void> {
    const approval = approvalForEvent(event)
    let record = this.approvalCards.get(event.approvalId)
    if (record === undefined) record = await this.approvalCardStore.load(event.approvalId)
    if (record?.lastEventId === event.eventId) return
    if (record?.lastStatus !== undefined) {
      const currentRank = approvalStatusRank(record.lastStatus)
      const incomingRank = approvalStatusRank(approval.status)
      if (currentRank > 0 && incomingRank === 0) return
      if (currentRank > 0 && incomingRank > 0
        && record.lastSequence !== undefined && event.sequence < record.lastSequence) return
    }
    await this.renderApprovalRecord(target, approval, {
      eventId: event.eventId,
      sequence: event.sequence,
      ...(record?.messageId === undefined ? {} : { messageId: record.messageId }),
    })
  }

  private async renderApprovalRecord(
    target: RenderTarget,
    approval: SheAnyApprovalView,
    options: SheApprovalRenderOptions,
  ): Promise<SheApprovalCardRecord> {
    let receipt: { readonly messageId?: string } | undefined
    const renderContext = {
      eventId: options.eventId,
      ...(approval.request.context?.taskId === undefined ? {} : { taskId: approval.request.context.taskId }),
    }
    try {
      if (this.options.adapter.renderApproval !== undefined) {
        receipt = await this.options.adapter.renderApproval(target, approval, options)
      } else if (options.messageId === undefined) {
        const rendered = await this.options.adapter.render(target, {
          kind: 'text',
          renderId: `approval:${approval.request.approvalId}`,
          sequence: options.sequence,
          format: 'markdown',
          text: [
            `SHE approval ${approval.request.approvalId}`,
            approval.request.kind,
            approval.request.summary,
            approval.status,
          ].join(' · '),
        })
        receipt = { ...(rendered.messageId === undefined ? {} : { messageId: rendered.messageId }) }
      } else {
        receipt = { messageId: options.messageId }
      }
    } catch (error) {
      throw renderErrorWithContext(error, target, renderContext)
    }
    const messageId = options.messageId ?? receipt?.messageId
    const record: SheApprovalCardRecord = {
      schema: 1,
      approvalId: approval.request.approvalId,
      target,
      ...(messageId === undefined ? {} : { messageId }),
      ...(options.messageId !== undefined && options.eventId.startsWith('action:')
        ? {}
        : { lastEventId: options.eventId }),
      lastSequence: options.sequence,
      lastStatus: approval.status,
      updatedAt: Date.now(),
      approval,
    }
    // Action-driven patch ids are local UI states, not stream events. Keep the
    // last real stream event id so a replay can still be recognized.
    const prior = this.approvalCards.get(approval.request.approvalId)
    const stored = options.eventId.startsWith('action:') && prior?.lastEventId !== undefined
      ? { ...record, lastEventId: prior.lastEventId }
      : record
    this.approvalCards.set(stored.approvalId, stored)
    try {
      await this.approvalCardStore.save(stored)
    } catch (error) {
      this.options.onError?.(new Error(
        `failed to persist approval card mapping for ${stored.approvalId}: ${error instanceof Error ? error.message : String(error)}`,
      ))
    }
    if (messageId !== undefined) this.rememberRenderedTarget(messageId, target)
    return stored
  }

  /**
   * Resolve an explicit conversationKey. With a connectorId the key must
   * match exactly. Without one, only a single stored conversationKey match is
   * accepted; duplicates fail closed instead of guessing across connectors.
   */
  private conversationTargetFor(context: SheTargetContext): {
    readonly target?: RenderTarget
    readonly ambiguous?: boolean
  } {
    if (context.conversationKey === undefined) return {}
    if (context.connectorId !== undefined) {
      const exact = this.conversationTargets.get(
        conversationTargetKey(context.connectorId, context.conversationKey),
      )
      return exact === undefined ? {} : { target: exact }
    }
    const suffix = `\u0000${context.conversationKey}`
    let matched: RenderTarget | undefined
    let count = 0
    for (const [key, target] of this.conversationTargets) {
      if (!key.endsWith(suffix)) continue
      count += 1
      if (matched === undefined) matched = target
    }
    if (count === 1 && matched !== undefined) return { target: matched }
    return count > 1 ? { ambiguous: true } : {}
  }

  /**
   * Strict target resolution order:
   * exact taskId -> conversationKey -> task-tree inheritance -> unique,
   * conflict-free topic compatibility fallback. Topic fallback requires an
   * event connectorId that matches a registered window; PWA/background events
   * without connector identity never fall back to a Feishu window.
   *
   * A cheap local cache must never override immutable Task Origin: when the
   * exact taskTargets entry and the origin conversationKey point at different
   * windows, resolution fails closed with a diagnostic instead of guessing.
   */
  private resolveTarget(context: SheTargetContext): TargetResolution {
    const conversation = this.conversationTargetFor(context)
    if (context.taskId !== undefined) {
      const exact = this.taskTargets.get(context.taskId)
      if (exact !== undefined) {
        // Task Origin is immutable. A stale taskTargets cache must never
        // silently override a different origin conversationKey, and a
        // conflicting mapping must fail closed instead of picking a window.
        if (conversation.target !== undefined
          && conversation.target.conversation.id !== exact.conversation.id) {
          return { issue: 'route_conflict' }
        }
        return { target: exact }
      }
    }
    if (conversation.ambiguous === true) return { issue: 'ambiguous_conversation' }
    if (conversation.target !== undefined) return { target: conversation.target }

    const queue: string[] = []
    const visited = new Set<string>()
    const push = (taskId: string | undefined): void => {
      if (taskId === undefined || taskId === '' || visited.has(taskId)) return
      visited.add(taskId)
      queue.push(taskId)
    }
    push(context.parentTaskId)
    push(context.rootTaskId)
    if (context.taskId !== undefined) {
      const link = this.taskTreeLinks.get(context.taskId)
      push(link?.parentTaskId)
      push(link?.rootTaskId)
    }
    let steps = 0
    while (queue.length > 0 && steps < TREE_WALK_LIMIT) {
      const candidate = queue.shift()
      if (candidate === undefined) break
      const inherited = this.taskTargets.get(candidate)
      if (inherited !== undefined) {
        if (context.taskId !== undefined) {
          this.rememberTarget(this.taskTargets, context.taskId, inherited)
        }
        return { target: inherited }
      }
      const link = this.taskTreeLinks.get(candidate)
      push(link?.parentTaskId)
      push(link?.rootTaskId)
      steps += 1
    }

    // Topic is only a legacy compatibility label. It is never authoritative,
    // and multiple distinct windows for one topic fail closed as ambiguous.
    if (context.topicId !== undefined && context.connectorId !== undefined) {
      const bucket = this.topicTargets.get(context.topicId)
      if (bucket !== undefined) {
        const matches = new Map<string, RenderTarget>()
        for (const record of bucket.values()) {
          if (record.connectorId === context.connectorId) {
            matches.set(record.target.conversation.id, record.target)
          }
        }
        if (matches.size === 1) return { target: matches.values().next().value }
        if (matches.size > 1) return { issue: 'ambiguous_topic' }
      }
    }
    return { issue: 'unmapped' }
  }

  /** Record a task-tree edge observed on any task event. */
  private rememberTaskTree(event: SheTaskEvent): void {
    const parentTaskId = optionalString((event as unknown as Record<string, unknown>).parentTaskId)
    const rootTaskId = optionalString((event as unknown as Record<string, unknown>).rootTaskId)
    if (parentTaskId === undefined && rootTaskId === undefined) return
    const existing = this.taskTreeLinks.get(event.taskId)
    const next: TaskTreeLink = {
      ...(existing?.parentTaskId === undefined ? {} : { parentTaskId: existing.parentTaskId }),
      ...(existing?.rootTaskId === undefined ? {} : { rootTaskId: existing.rootTaskId }),
      ...(parentTaskId === undefined ? {} : { parentTaskId }),
      ...(rootTaskId === undefined ? {} : { rootTaskId }),
    }
    this.taskTreeLinks.delete(event.taskId)
    this.taskTreeLinks.set(event.taskId, next)
    while (this.taskTreeLinks.size > TREE_LINK_LIMIT) {
      const oldest = this.taskTreeLinks.keys().next()
      if (oldest.done === true) break
      this.taskTreeLinks.delete(oldest.value)
    }
  }

  private reportResolutionIssue(
    kind: 'task' | 'approval',
    event: SheTaskEvent | SheGatewayApprovalEvent,
    issue: TargetResolutionIssue | undefined,
  ): void {
    if (issue === undefined || issue === 'unmapped') return
    const task = kind === 'task' ? event as SheTaskEvent : undefined
    const approval = kind === 'approval' ? event as SheGatewayApprovalEvent : undefined
    const context = task !== undefined ? taskTargetContext(task) : approvalTargetContext(approval!)
    const diagnostic = task !== undefined ? taskDiagnostic(task) : approvalDiagnostic(approval!)
    if (issue === 'ambiguous_topic') {
      this.options.onError?.(new Error(
        `SHE ${kind} event cannot use ambiguous topic ${context.topicId ?? '-'}: multiple Feishu RenderTargets share this topic; refusing to guess (${diagnostic})`,
      ))
      return
    }
    if (issue === 'ambiguous_conversation') {
      this.options.onError?.(new Error(
        `SHE ${kind} event has multiple Feishu RenderTargets for conversationKey; refusing to guess (${diagnostic})`,
      ))
      return
    }
    this.options.onError?.(new Error(
      `SHE ${kind} event has conflicting exact task target and task-origin conversationKey; refusing to guess (${diagnostic})`,
    ))
  }

  /** Resolve a target now, or buffer the event until a safe mapping arrives. */
  private async handleTaskEvent(event: GatewayTaskEvent): Promise<void> {
    const taskEvent = event as unknown as SheTaskEvent
    this.rememberTaskTree(taskEvent)
    const context = taskTargetContext(taskEvent)
    const resolution = this.resolveTarget(context)
    if (resolution.target === undefined) {
      this.reportResolutionIssue('task', taskEvent, resolution.issue)
      this.bufferTaskEvent(taskEvent)
      return
    }
    const target = resolution.target
    this.rememberTarget(this.taskTargets, taskEvent.taskId, target)
    if (context.conversationKey !== undefined) {
      this.rememberConversationTarget(context.connectorId, context.conversationKey, target)
    }
    await this.processTaskEventWithTarget(taskEvent, target)
    await this.flushPendingTaskEvents()
    await this.flushPendingApprovalEvents()
  }

  /** Fold/render one task event after a target has been accepted. */
  private async processTaskEventWithTarget(event: SheTaskEvent, target: RenderTarget): Promise<void> {
    if (this.progressMode !== 'verbose' && this.foldController !== undefined) {
      await this.foldController.accept(event, target)
      return
    }
    await this.renderVerboseTaskEventForTarget(event, target)
  }

  /**
   * Render one task event once a target is known (legacy verbose mode).
   *
   * Verbose mode keeps per-event debug output, but terminal wording and the
   * Worker summary-only policy still follow the same contract as folded mode:
   * Worker final text/artifacts are suppressed by default and, when visible,
   * carry explicit Worker attribution.
   */
  private async renderVerboseTaskEventForTarget(event: SheTaskEvent, target: RenderTarget): Promise<void> {
    const worker = workerEventIdentity(event)
    const renderContext = renderContextOfTaskEvent(event)
    if (event.type === 'artifact.created') {
      if (!(worker.worker && this.workerTaskDisplay !== 'visible')
        && !this.deliveredArtifacts.has(event.artifact.id)) {
        const baseCaption = event.artifact.fileName
        await this.renderAndRemember(target, {
          kind: 'file',
          renderId: `task:${event.eventId}:artifact`,
          sequence: event.sequence,
          artifact: event.artifact,
          caption: worker.worker
            ? `Worker: ${worker.sourceAgentId ?? 'worker'} · ${baseCaption}`
            : baseCaption,
          approval: 'channel-policy',
        }, renderContext)
      }
    } else if (event.type === 'task.completed' || event.type === 'task.failed') {
      if (!(worker.worker && this.workerTaskDisplay !== 'visible')) {
        const envelope = taskTerminalEnvelopeForEvent(event)
        const record = event as unknown as Record<string, unknown>
        const rawBody = event.type === 'task.completed'
          ? optionalString(record.summary)
          : event.error.message
        const text = composeTaskTerminalText(
          envelope,
          rawBody,
          worker.worker ? { workerAgentId: worker.sourceAgentId ?? 'worker' } : {},
        )
        await this.renderAndRemember(target, {
          kind: 'text',
          renderId: `task:${event.eventId}:final`,
          sequence: event.sequence,
          format: 'markdown',
          text,
        }, renderContext)
      }
    } else {
      const intent = renderTaskEvent(event as unknown as GatewayTaskEvent)
      if (intent !== undefined) await this.renderAndRemember(target, intent, renderContext)
    }
    await this.options.adapter.onTaskEvent?.(event as unknown as GatewayTaskEvent)
  }

  private bufferTaskEvent(event: SheTaskEvent): void {
    const key = `${event.taskId}:${event.eventId}`
    if (this.pendingTaskEvents.has(key)) return
    if (this.pendingTaskEvents.size >= this.pendingTaskEventLimit) {
      const oldest = this.pendingTaskEvents.keys().next()
      if (oldest.done !== true) {
        const dropped = this.pendingTaskEvents.get(oldest.value)
        if (dropped !== undefined) {
          clearTimeout(dropped.timer)
          this.pendingTaskEvents.delete(oldest.value)
          this.options.onError?.(new Error(
            `SHE task event buffer full; dropped buffered event (${taskDiagnostic(dropped.event)})`,
          ))
        }
      }
    }
    const timer = setTimeout(() => {
      this.pendingTaskEvents.delete(key)
      const prefix = event.type === 'artifact.created'
        ? `SHE artifact ${event.artifact.fileName}`
        : 'SHE task event'
      this.options.onError?.(new Error(
        `${prefix} has no correlated Feishu RenderTarget after ${String(this.pendingTaskEventTtlMs)}ms; refusing to send (${taskDiagnostic(event)})`,
      ))
    }, this.pendingTaskEventTtlMs)
    timer.unref?.()
    this.pendingTaskEvents.set(key, { event, timer })
  }

  /** Flush buffered task events once safe mappings/task-tree links appear. */
  private async flushPendingTaskEvents(): Promise<void> {
    let progressed = true
    while (progressed) {
      progressed = false
      for (const [key, pending] of [...this.pendingTaskEvents.entries()]) {
        if (!this.pendingTaskEvents.has(key)) continue
        const context = taskTargetContext(pending.event)
        const target = this.resolveTarget(context).target
        if (target === undefined) continue
        clearTimeout(pending.timer)
        this.pendingTaskEvents.delete(key)
        this.rememberTarget(this.taskTargets, pending.event.taskId, target)
        if (context.conversationKey !== undefined) {
          this.rememberConversationTarget(context.connectorId, context.conversationKey, target)
        }
        await this.processTaskEventWithTarget(pending.event, target)
        progressed = true
      }
    }
  }

  private clearPendingTaskEvents(): void {
    for (const pending of this.pendingTaskEvents.values()) clearTimeout(pending.timer)
    this.pendingTaskEvents.clear()
  }

  /**
   * Emit a user-visible receipt as soon as SHE accepts an ordinary message.
   *
   * The receipt is coordinated with the per-task fold queue so an event that
   * races ahead of the HTTP result and the receipt can never create two
   * status cards or two accepted summaries.
   */
  private async renderAcceptedReceipt(target: RenderTarget, result: GatewayMessageResult): Promise<void> {
    if (!result.accepted || result.taskId === undefined) return
    const adapter = this.options.adapter
    if (adapter.renderAcceptedReceipt === undefined) return
    const taskId = result.taskId
    try {
      const create = async () => await adapter.renderAcceptedReceipt!(target, {
        requestId: result.requestId,
        taskId,
      })
      if (this.foldController !== undefined) {
        await this.foldController.noteAcceptedReceipt(taskId, create)
      } else {
        await create()
      }
    } catch (error) {
      this.options.onError?.(error)
    }
  }

  private async renderResult(
    target: RenderTarget,
    result: GatewayCommandResult | GatewayInteractionResult | GatewayMessageResult,
    connectorId?: string,
  ): Promise<void> {
    const accepted = result.accepted === true
    if (accepted) {
      if ('taskId' in result && result.taskId !== undefined) {
        this.rememberTarget(this.taskTargets, result.taskId, target)
      }
      if ('topicId' in result && result.topicId !== undefined) {
        this.rememberTopicTarget(result.topicId, connectorId, target)
      }
      const conversationKey = (result as { readonly conversationKey?: unknown }).conversationKey
      if (typeof conversationKey === 'string' && conversationKey !== '') {
        this.rememberConversationTarget(connectorId, conversationKey, target)
      }
    }
    const renderIntents = 'commandResult' in result ? result.commandResult?.renderIntents ?? [] : []
    for (const intent of renderIntents) {
      await this.renderAndRemember(target, intent)
    }
    if (accepted) {
      await this.flushPendingTaskEvents()
      await this.flushPendingApprovalEvents()
    }
  }

  private rememberTarget(map: Map<string, RenderTarget>, key: string, target: RenderTarget): void {
    if (key === '') return
    map.set(key, target)
    while (map.size > TARGET_MAP_LIMIT) {
      const oldest = map.keys().next()
      if (oldest.done === true) break
      map.delete(oldest.value)
    }
  }

  private rememberConversationTarget(
    connectorId: string | undefined,
    conversationKey: string,
    target: RenderTarget,
  ): void {
    if (conversationKey === '') return
    this.rememberTarget(this.conversationTargets, conversationTargetKey(connectorId, conversationKey), target)
  }

  private rememberTopicTarget(
    topicId: string,
    connectorId: string | undefined,
    target: RenderTarget,
  ): void {
    if (topicId === '') return
    let bucket = this.topicTargets.get(topicId)
    if (bucket === undefined) {
      bucket = new Map<string, TopicTargetRecord>()
      this.topicTargets.set(topicId, bucket)
      while (this.topicTargets.size > TARGET_MAP_LIMIT) {
        const oldest = this.topicTargets.keys().next()
        if (oldest.done === true) break
        this.topicTargets.delete(oldest.value)
      }
    }
    const windowKey = `${connectorId ?? ''}\u0000${target.conversation.id}`
    if (bucket.has(windowKey)) bucket.delete(windowKey)
    bucket.set(windowKey, {
      target,
      ...(connectorId === undefined ? {} : { connectorId }),
    })
    while (bucket.size > TOPIC_WINDOW_LIMIT) {
      const oldest = bucket.keys().next()
      if (oldest.done === true) break
      bucket.delete(oldest.value)
    }
  }

  private rememberRenderedTarget(messageId: string, target: RenderTarget): void {
    this.renderedTargets.delete(messageId)
    this.renderedTargets.set(messageId, target)
    while (this.renderedTargets.size > 512) {
      const oldest = this.renderedTargets.keys().next()
      if (oldest.done === true) break
      this.renderedTargets.delete(oldest.value)
    }
  }

  /** Persist a card target; persistence failure must not turn into a chat-root send. */
  private async rememberCardTarget(messageId: string, target: RenderTarget): Promise<void> {
    this.rememberRenderedTarget(messageId, target)
    try {
      await this.cardTargetStore.save({
        schema: 1,
        messageId,
        target,
        updatedAt: Date.now(),
      })
    } catch (error) {
      this.options.onError?.(new Error(
        `failed to persist rendered card target for ${messageId}: ${error instanceof Error ? error.message : String(error)}`,
      ))
    }
  }

  private async renderAndRemember(
    target: RenderTarget,
    intent: RenderIntent,
    context?: RenderDiagnosticContext,
  ): Promise<void> {
    let receipt
    try {
      receipt = await this.options.adapter.render(target, intent)
    } catch (error) {
      throw renderErrorWithContext(error, target, context)
    }
    if (intent.kind === 'file') {
      this.deliveredArtifacts.add(intent.artifact.id)
      while (this.deliveredArtifacts.size > 512) {
        const oldest = this.deliveredArtifacts.values().next()
        if (oldest.done === true) break
        this.deliveredArtifacts.delete(oldest.value)
      }
    }
    if (receipt.messageId === undefined) return
    if (intent.kind === 'card' || intent.kind === 'form' || intent.kind === 'approval') {
      await this.rememberCardTarget(receipt.messageId, target)
    } else {
      this.rememberRenderedTarget(receipt.messageId, target)
    }
  }
}

export type { FeishuRenderPort }
export type { SheClient, GatewayTaskEvent, GatewayInboundEvent }
