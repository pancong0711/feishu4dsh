/**
 * Feishu implementation of the gateway adapter boundary.
 *
 * This is intentionally structural and small enough to stay independent of the
 * optional `@she/gateway-sdk` package. It translates RenderIntent values into
 * channel sends and forwards inbound events to the configured sink.
 * @module feishu4dsh/integrations/she/adapter
 */

import {
  CHANNEL_CAPABILITIES_V1,
  makeCapabilitySet,
  type ArtifactRef,
  type CapabilitySet,
  type ExtensionBag,
  type GatewayInboundEvent,
  type GatewayTaskEvent,
  type RenderIntent,
  type RenderTarget,
} from '@she/protocol'
import { renderIntent } from './render.js'
import { approvalCard } from './approval-card.js'
import type { SheAnyApprovalView } from './approval-types.js'
import { taskProgressCard } from './task-progress-card.js'
import type { TaskProgressMode, TaskProgressView } from './task-fold.js'

/** Inbound command/interaction sink supplied by the integration runtime. */
export interface SheGatewayInboundSink {
  /** `false` means the event was not durably forwarded and may be retried. */
  onInbound(event: GatewayInboundEvent): Promise<void | boolean>
}

/** User-visible receipt for one accepted ordinary message. */
export interface SheAcceptedReceipt {
  readonly mode: 'card' | 'text'
  readonly messageId?: string
}

export interface SheAcceptedReceiptInput {
  readonly requestId: string
  readonly taskId: string
}

/** Delivery receipt for one rendered intent. */
export interface SheRenderReceipt {
  readonly renderId: string
  readonly sequence: number
  readonly deliveredAt: number
  readonly messageId?: string
}

/** Structural equivalent of @she/gateway-sdk's GatewayAdapter. */
export interface SheGatewayAdapter {
  readonly descriptor: {
    readonly adapterId: string
    readonly displayName: string
    readonly version: string
    readonly capabilities: CapabilitySet
    readonly extensions?: ExtensionBag
  }
  start(sink: SheGatewayInboundSink): Promise<void>
  render(target: RenderTarget, intent: RenderIntent): Promise<SheRenderReceipt>
  onTaskEvent?(event: GatewayTaskEvent): Promise<void>
  /** Render or patch one SHE approval card; absent adapters may text-fallback. */
  renderApproval?(
    target: RenderTarget,
    approval: SheAnyApprovalView,
    options: SheApprovalRenderOptions,
  ): Promise<SheRenderReceipt>
  /** True when renderTaskProgress can patch an existing status message. */
  readonly canUpdateTaskProgress?: boolean
  /** Optional immediate 'message arrived' receipt after SHE accepts a message. */
  renderAcceptedReceipt?(
    target: RenderTarget,
    receipt: SheAcceptedReceiptInput,
  ): Promise<SheAcceptedReceipt | void>
  /** Optional platform-specific task status card (Feishu implements this). */
  renderTaskProgress?(
    target: RenderTarget,
    view: TaskProgressView,
    mode: Exclude<TaskProgressMode, 'verbose'>,
    messageId?: string,
  ): Promise<SheRenderReceipt>
  stop(): Promise<void>
}

/** Channel operations the adapter needs; the bridge injects the real Feishu port. */
export interface FeishuRenderPort {
  sendText(
    target: RenderTarget,
    text: string,
    markdown: boolean,
  ): Promise<{ readonly messageId?: string } | void>
  sendCard(
    target: RenderTarget,
    cardObject: object,
  ): Promise<{ readonly messageId?: string } | void>
  updateCard?(
    messageId: string,
    cardObject: object,
  ): Promise<void>
  sendFile?(
    target: RenderTarget,
    artifact: ArtifactRef,
    bytes: Uint8Array,
    caption: string | undefined,
    approval: 'channel-policy' | 'always' | 'never',
  ): Promise<{ readonly messageId?: string } | void>
}

/** Read one SHE artifact's bytes through the public control-plane API. */
export type FeishuArtifactReader = (
  artifact: ArtifactRef,
  signal?: AbortSignal,
) => Promise<{ readonly bytes: Uint8Array; readonly contentType?: string }>

/** Stable inputs for one approval card create/patch. */
export interface SheApprovalRenderOptions {
  readonly eventId: string
  readonly sequence: number
  readonly messageId?: string
  readonly submitting?: boolean
  readonly notice?: string
}

export interface FeishuSheAdapterOptions {
  readonly version: string
  readonly port: FeishuRenderPort
  readonly artifactReader?: FeishuArtifactReader
  readonly onTaskEvent?: (event: GatewayTaskEvent) => Promise<void> | void
  readonly locale?: 'zh-CN' | 'en-US'
  readonly now?: () => number
}

/** Feishu-side adapter implementation used by the optional SHE runtime. */
export class FeishuSheAdapter implements SheGatewayAdapter {
  readonly descriptor: SheGatewayAdapter['descriptor']
  readonly canUpdateTaskProgress = true
  private sink: SheGatewayInboundSink | undefined
  private readonly now: () => number

  constructor(private readonly options: FeishuSheAdapterOptions) {
    this.now = options.now ?? Date.now
    this.descriptor = {
      adapterId: 'feishu4dsh',
      displayName: 'Feishu/Lark',
      version: options.version,
      capabilities: makeCapabilitySet(CHANNEL_CAPABILITIES_V1),
      extensions: { feishu: { transport: 'websocket-or-webhook' } },
    }
  }

  async start(sink: SheGatewayInboundSink): Promise<void> {
    this.sink = sink
  }

  /** Called by the Feishu bridge when a command/interaction arrives. */
  async dispatchInbound(event: GatewayInboundEvent): Promise<void> {
    if (this.sink === undefined) throw new Error('SHE gateway adapter is not started')
    await this.sink.onInbound(event)
  }

  async render(target: RenderTarget, intent: RenderIntent): Promise<SheRenderReceipt> {
    const output = renderIntent(intent)
    let delivered: { readonly messageId?: string } | void
    switch (output.kind) {
      case 'text':
        delivered = await this.options.port.sendText(target, output.text, output.markdown)
        break
      case 'card':
        delivered = await this.options.port.sendCard(target, output.card)
        break
      case 'file':
        if (this.options.port.sendFile !== undefined && this.options.artifactReader !== undefined) {
          try {
            const downloaded = await this.options.artifactReader(output.artifact)
            delivered = await this.options.port.sendFile(
              target,
              output.artifact,
              downloaded.bytes,
              output.caption,
              output.approval,
            )
          } catch (error) {
            delivered = await this.options.port.sendText(
              target,
              `SHE artifact ${output.artifact.fileName} could not be delivered: ${error instanceof Error ? error.message : String(error)}`,
              false,
            )
          }
        } else {
          delivered = await this.options.port.sendText(
            target,
            `SHE artifact ${output.artifact.fileName} cannot be delivered: artifact download or Feishu file sending is not configured.`,
            false,
          )
        }
        break
      case 'unsupported':
        delivered = await this.options.port.sendText(target, `SHE: ${output.reason}`, false)
        break
    }
    return {
      renderId: intent.renderId,
      sequence: intent.sequence,
      deliveredAt: this.now(),
      ...(delivered?.messageId === undefined ? {} : { messageId: delivered.messageId }),
    }
  }

  async onTaskEvent(event: GatewayTaskEvent): Promise<void> {
    await this.options.onTaskEvent?.(event)
  }

  async renderApproval(
    target: RenderTarget,
    approval: SheAnyApprovalView,
    options: SheApprovalRenderOptions,
  ): Promise<SheRenderReceipt> {
    const cardObject = approvalCard(approval, {
      ...(this.options.locale === undefined ? {} : { locale: this.options.locale }),
      ...(options.submitting === undefined ? {} : { submitting: options.submitting }),
      ...(options.notice === undefined ? {} : { notice: options.notice }),
    })
    if (options.messageId !== undefined && this.options.port.updateCard !== undefined) {
      await this.options.port.updateCard(options.messageId, cardObject)
      return {
        renderId: `approval:${approval.request.approvalId}`,
        sequence: options.sequence,
        deliveredAt: this.now(),
        messageId: options.messageId,
      }
    }
    const delivered = await this.options.port.sendCard(target, cardObject)
    return {
      renderId: `approval:${approval.request.approvalId}`,
      sequence: options.sequence,
      deliveredAt: this.now(),
      ...(delivered?.messageId === undefined ? {} : { messageId: delivered.messageId }),
    }
  }

  async renderTaskProgress(
    target: RenderTarget,
    view: TaskProgressView,
    mode: Exclude<TaskProgressMode, 'verbose'>,
    messageId?: string,
  ): Promise<SheRenderReceipt> {
    const cardObject = taskProgressCard(view, mode)
    if (messageId !== undefined) {
      if (this.options.port.updateCard === undefined) {
        throw new Error('Feishu render port cannot update an existing task status card')
      }
      await this.options.port.updateCard(messageId, cardObject)
      return {
        renderId: `task:${view.taskId}:status`,
        sequence: view.lastSequence,
        deliveredAt: this.now(),
        messageId,
      }
    }
    const delivered = await this.options.port.sendCard(target, cardObject)
    return {
      renderId: `task:${view.taskId}:status`,
      sequence: view.lastSequence,
      deliveredAt: this.now(),
      ...(delivered?.messageId === undefined ? {} : { messageId: delivered.messageId }),
    }
  }

  async stop(): Promise<void> {
    this.sink = undefined
  }
}
