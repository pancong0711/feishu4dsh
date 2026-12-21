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
  MemoryTaskFoldStore,
  type TaskFoldStore,
  type TaskProgressMode,
} from './task-fold.js'
import { TaskFoldController, type TaskFoldRenderer } from './task-fold-controller.js'
import { taskProgressFallbackText } from './task-progress-card.js'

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
  /** Durable task fold state; defaults to in-memory for tests. */
  readonly taskFoldStore?: TaskFoldStore
  readonly taskFoldHistoryLimit?: number
  readonly taskFoldThrottleMs?: number
  /** Durable approvalId→Feishu message mapping; defaults to in-memory. */
  readonly approvalCardStore?: SheApprovalCardStore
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
function validMessageResult(value: unknown): GatewayMessageResult {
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
  return {
    accepted: record.accepted,
    requestId: record.requestId,
    ...(typeof record.taskId === 'string' ? { taskId: record.taskId } : {}),
    ...(typeof record.topicId === 'string' ? { topicId: record.topicId } : {}),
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

interface PendingTaskEvent {
  readonly event: GatewayTaskEvent
  readonly timer: ReturnType<typeof setTimeout>
}

interface PendingApprovalEvent {
  readonly event: SheGatewayApprovalEvent
  readonly timer: ReturnType<typeof setTimeout>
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

function approvalTargetContext(event: SheGatewayApprovalEvent): {
  readonly taskId?: string
  readonly topicId?: string
} {
  const taskId = event.taskId ?? event.approval.request.context?.taskId
  const topicId = event.topicId ?? event.approval.request.context?.topicId
  return {
    ...(taskId === undefined ? {} : { taskId }),
    ...(topicId === undefined ? {} : { topicId }),
  }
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
  private readonly taskTargets = new Map<string, RenderTarget>()
  private readonly topicTargets = new Map<string, RenderTarget>()
  /** Artifacts already sent or represented as text, so event+RenderIntent do not duplicate. */
  private readonly deliveredArtifacts = new Set<string>()
  /** Task events that arrived before their message/command HTTP result mapped a target. */
  private readonly pendingTaskEvents = new Map<string, PendingTaskEvent>()
  private readonly pendingTaskEventTtlMs: number
  private readonly pendingTaskEventLimit: number
  /** Approval id -> rendered card mapping; durable when configured by the gateway. */
  private readonly approvalCards = new Map<string, SheApprovalCardRecord>()
  private readonly pendingApprovalEvents = new Map<string, PendingApprovalEvent>()
  private readonly approvalActionsInFlight = new Set<string>()
  private readonly approvalCardStore: SheApprovalCardStore
  private readonly pendingApprovalEventTtlMs: number
  private readonly pendingApprovalEventLimit: number
  private readonly progressMode: TaskProgressMode
  private readonly foldController: TaskFoldController | undefined

  constructor(private readonly options: SheIntegrationRuntimeOptions) {
    this.cursorStore = options.cursorStore ?? new MemorySheEventCursorStore()
    this.pendingTaskEventTtlMs = options.pendingTaskEventTtlMs ?? 30_000
    this.pendingTaskEventLimit = options.pendingTaskEventLimit ?? 256
    this.approvalCardStore = options.approvalCardStore ?? new MemorySheApprovalCardStore()
    this.pendingApprovalEventTtlMs = options.approvalEventTtlMs ?? 30_000
    this.pendingApprovalEventLimit = options.approvalEventLimit ?? 256
    this.progressMode = options.progressMode ?? 'collapse'
    if (this.progressMode !== 'verbose') {
      const renderer: TaskFoldRenderer = {
        canUpdateStatus: this.options.adapter.canUpdateTaskProgress === true,
        renderStatus: async (target, view, mode, messageId) => {
          if (this.options.adapter.renderTaskProgress === undefined) {
            throw new Error('adapter does not implement task progress rendering')
          }
          return await this.options.adapter.renderTaskProgress(target, view, mode, messageId)
        },
        renderFallbackStatus: async (target, view) => {
          await this.options.adapter.render(target, {
            kind: 'text',
            renderId: `task:${view.taskId}:status-fallback`,
            sequence: view.lastSequence,
            format: 'plain',
            text: taskProgressFallbackText(view),
          })
        },
        renderFinalText: async (target, text, state) => {
          await this.options.adapter.render(target, {
            kind: 'text',
            renderId: `task:${state.taskId}:final-text`,
            sequence: state.lastSequence,
            format: 'markdown',
            text,
          })
        },
        renderFinalArtifact: async (target, delivery) => {
          await this.options.adapter.render(target, {
            kind: 'file',
            renderId: `task:${delivery.eventId}:artifact`,
            sequence: delivery.sequence,
            artifact: delivery.artifact,
            caption: delivery.artifact.caption ?? delivery.artifact.fileName,
            approval: 'channel-policy',
          })
        },
        renderImmediate: async (event, target) => {
          const intent = renderTaskEvent(event)
          if (intent !== undefined) await this.options.adapter.render(target, intent)
        },
      }
      this.foldController = new TaskFoldController({
        store: options.taskFoldStore ?? new MemoryTaskFoldStore(),
        renderer,
        mode: this.progressMode,
        ...(options.taskFoldHistoryLimit === undefined ? {} : { historyLimit: options.taskFoldHistoryLimit }),
        ...(options.taskFoldThrottleMs === undefined ? {} : { throttleMs: options.taskFoldThrottleMs }),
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

  /** Original target for a rendered card, when this runtime sent it. */
  targetForMessage(messageId: string | undefined): RenderTarget | undefined {
    return messageId === undefined ? undefined : this.renderedTargets.get(messageId)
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
      this.renderedTargets.set(record.messageId, record.target)
      while (this.renderedTargets.size > 512) {
        const oldest = this.renderedTargets.keys().next()
        if (oldest.done === true) break
        this.renderedTargets.delete(oldest.value)
      }
    }
    return record.target
  }

  /** Original target remembered from one taskId (diagnostics and tests). */
  targetForTask(taskId: string): RenderTarget | undefined {
    return this.taskTargets.get(taskId)
  }

  /** Original target remembered from one topicId (diagnostics and tests). */
  targetForTopic(topicId: string): RenderTarget | undefined {
    return this.topicTargets.get(topicId)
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
    const requestId = (event as { readonly requestId?: string }).requestId ?? 'unknown'
    try {
      if (event.kind === 'command') {
        const result = await client.command(event)
        await this.renderResult(target, result)
        return true
      }
      if (event.kind === 'interaction') {
        const result = await client.interaction(event)
        await this.renderResult(target, result)
        return true
      }
      if (event.kind === 'message') {
        if (client.message === undefined) {
          throw new Error('SHE client does not expose direct messages (/v1/messages); upgrade @she/client or enable the SHE message service')
        }
        const result = validMessageResult(await client.message(event))
        await this.renderResult(target, result)
        if (result.accepted && result.taskId === undefined && result.topicId === undefined) {
          this.options.onError?.(new Error(
            'SHE accepted the message without taskId/topicId; later task events cannot be correlated to this Feishu conversation',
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

  /** Route or buffer one additive SHE approval event. */
  private async handleApprovalEvent(event: SheGatewayApprovalEvent): Promise<void> {
    const context = approvalTargetContext(event)
    const target = this.taskTargets.get(context.taskId ?? '')
      ?? this.topicTargets.get(context.topicId ?? '')
    if (target === undefined) {
      this.bufferApprovalEvent(event)
      return
    }
    await this.renderApprovalEvent(event, target)
  }

  private bufferApprovalEvent(event: SheGatewayApprovalEvent): void {
    if (this.pendingApprovalEvents.has(event.eventId)) return
    if (this.pendingApprovalEvents.size >= this.pendingApprovalEventLimit) {
      this.options.onError?.(new Error(
        `SHE approval event ${event.eventId} (${event.approvalId}) dropped: pending approval buffer is full`,
      ))
      return
    }
    const timer = setTimeout(() => {
      const pending = this.pendingApprovalEvents.get(event.eventId)
      if (pending === undefined) return
      this.pendingApprovalEvents.delete(event.eventId)
      this.options.onError?.(new Error(
        `SHE approval event ${event.eventId} (${event.approvalId}) has no correlated Feishu RenderTarget after ${String(this.pendingApprovalEventTtlMs)}ms; not sending a card`,
      ))
    }, this.pendingApprovalEventTtlMs)
    timer.unref?.()
    this.pendingApprovalEvents.set(event.eventId, { event, timer })
  }

  private clearPendingApprovalEvents(): void {
    for (const pending of this.pendingApprovalEvents.values()) clearTimeout(pending.timer)
    this.pendingApprovalEvents.clear()
  }

  private async flushPendingApprovalEvents(taskId: string | undefined, topicId: string | undefined): Promise<void> {
    if (taskId === undefined && topicId === undefined) return
    for (const [key, pending] of this.pendingApprovalEvents) {
      const context = approvalTargetContext(pending.event)
      if ((taskId !== undefined && context.taskId === taskId)
        || (topicId !== undefined && context.topicId === topicId)) {
        clearTimeout(pending.timer)
        this.pendingApprovalEvents.delete(key)
        await this.handleApprovalEvent(pending.event)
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
    if (messageId !== undefined) {
      this.renderedTargets.set(messageId, target)
      while (this.renderedTargets.size > 512) {
        const oldest = this.renderedTargets.keys().next()
        if (oldest.done === true) break
        this.renderedTargets.delete(oldest.value)
      }
    }
    return stored
  }

  /** Resolve a target now, or buffer the event until a result maps task/topic. */
  private async handleTaskEvent(event: GatewayTaskEvent): Promise<void> {
    const target = this.taskTargets.get(event.taskId) ?? this.topicTargets.get(event.topicId)
    if (target === undefined) {
      this.bufferTaskEvent(event)
      return
    }
    if (this.progressMode !== 'verbose' && this.foldController !== undefined) {
      await this.foldController.accept(event, target)
      return
    }
    await this.renderVerboseTaskEventForTarget(event, target)
  }

  /** Render one task event once a target is known (legacy verbose mode). */
  private async renderVerboseTaskEventForTarget(event: GatewayTaskEvent, target: RenderTarget): Promise<void> {
    if (event.type === 'artifact.created' && !this.deliveredArtifacts.has(event.artifact.id)) {
      await this.renderAndRemember(target, {
        kind: 'file',
        renderId: `task:${event.eventId}:artifact`,
        sequence: event.sequence,
        artifact: event.artifact,
        caption: event.artifact.fileName,
        approval: 'channel-policy',
      })
    } else {
      const intent = renderTaskEvent(event)
      if (intent !== undefined) await this.renderAndRemember(target, intent)
    }
    await this.options.adapter.onTaskEvent?.(event)
  }

  private bufferTaskEvent(event: GatewayTaskEvent): void {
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
            `SHE task event buffer full; dropped ${dropped.event.eventId} for task ${dropped.event.taskId}`,
          ))
        }
      }
    }
    const timer = setTimeout(() => {
      this.pendingTaskEvents.delete(key)
      if (event.type === 'artifact.created') {
        this.options.onError?.(new Error(
          `SHE artifact ${event.artifact.fileName} has no correlated Feishu RenderTarget; message result lacked taskId/topicId or event arrived before it`,
        ))
      }
    }, this.pendingTaskEventTtlMs)
    timer.unref?.()
    this.pendingTaskEvents.set(key, { event, timer })
  }

  /** Flush buffered task events once one result reveals its task/topic target. */
  private async flushPendingTaskEvents(taskId: string | undefined, topicId: string | undefined): Promise<void> {
    if (taskId === undefined && topicId === undefined) return
    const matches = [...this.pendingTaskEvents.entries()].filter(([, pending]) =>
      (taskId !== undefined && pending.event.taskId === taskId)
      || (topicId !== undefined && pending.event.topicId === topicId))
    for (const [key, pending] of matches) {
      clearTimeout(pending.timer)
      this.pendingTaskEvents.delete(key)
      const target = this.taskTargets.get(pending.event.taskId)
        ?? this.topicTargets.get(pending.event.topicId)
      if (target === undefined) continue
      await this.handleTaskEvent(pending.event)
    }
  }

  private clearPendingTaskEvents(): void {
    for (const pending of this.pendingTaskEvents.values()) clearTimeout(pending.timer)
    this.pendingTaskEvents.clear()
  }

  private async renderResult(
    target: RenderTarget,
    result: GatewayCommandResult | GatewayInteractionResult | GatewayMessageResult,
  ): Promise<void> {
    if ('taskId' in result && result.taskId !== undefined) {
      this.rememberTaskTarget(this.taskTargets, result.taskId, target)
    }
    if ('topicId' in result && result.topicId !== undefined) {
      this.rememberTaskTarget(this.topicTargets, result.topicId, target)
    }
    const renderIntents = 'commandResult' in result ? result.commandResult?.renderIntents ?? [] : []
    for (const intent of renderIntents) {
      await this.renderAndRemember(target, intent)
    }
    await this.flushPendingTaskEvents(
      'taskId' in result ? result.taskId : undefined,
      'topicId' in result ? result.topicId : undefined,
    )
    await this.flushPendingApprovalEvents(
      'taskId' in result ? result.taskId : undefined,
      'topicId' in result ? result.topicId : undefined,
    )
  }

  private rememberTaskTarget(map: Map<string, RenderTarget>, key: string, target: RenderTarget): void {
    map.set(key, target)
    while (map.size > 512) {
      const oldest = map.keys().next()
      if (oldest.done === true) break
      map.delete(oldest.value)
    }
  }

  private async renderAndRemember(target: RenderTarget, intent: RenderIntent): Promise<void> {
    const receipt = await this.options.adapter.render(target, intent)
    if (intent.kind === 'file') {
      this.deliveredArtifacts.add(intent.artifact.id)
      while (this.deliveredArtifacts.size > 512) {
        const oldest = this.deliveredArtifacts.values().next()
        if (oldest.done === true) break
        this.deliveredArtifacts.delete(oldest.value)
      }
    }
    if (receipt.messageId === undefined) return
    this.renderedTargets.set(receipt.messageId, target)
    while (this.renderedTargets.size > 512) {
      const oldest = this.renderedTargets.keys().next()
      if (oldest.done === true) break
      this.renderedTargets.delete(oldest.value)
    }
  }
}

export type { FeishuRenderPort }
export type { SheClient, GatewayTaskEvent, GatewayInboundEvent }
