/**
 * DingTalk implementation of the platform-neutral SHE channel adapter.
 *
 * The adapter maps normalized DingTalk messages (including inbound media
 * resources uploaded to SHE) to gateway.v1 and renders the supported subset of
 * RenderIntent. Interactive cards, forms, approvals and unsupported outbound
 * media are explicitly reported as unsupported; they are never silently
 * dropped.
 * @module feishu4dsh/platforms/dingtalk/adapter
 */

import {
  makeCapabilitySet,
  type ArtifactRef,
  type AttachmentRef,
  type RenderIntent,
  type RenderTarget,
} from '@she/protocol'
import type {
  SheGatewayAdapter,
  SheGatewayInboundSink,
  SheRenderReceipt,
} from '../../integrations/she/adapter.js'
import type { ConnectorCapability } from '../../connector/capabilities.js'
import { taskProgressFallbackText, taskProgressNoticeText } from '../../integrations/she/task-progress-card.js'
import { isWorkerTaskIdentity, type TaskProgressMode, type TaskProgressView } from '../../integrations/she/task-fold.js'
import { renderIntentAsText } from '../../integrations/she/text-render.js'
import {
  commandInvocationFromDingTalk,
  contextFromDingTalkMessage,
  messageEventFromDingTalk,
} from './gateway.js'
import type { DingTalkInboundMessage, DingTalkRenderPort, DingTalkSendTarget } from './types.js'

/** Read one SHE artifact through the control-plane client. */
export type DingTalkArtifactReader = (
  artifact: ArtifactRef,
  signal?: AbortSignal,
) => Promise<{ readonly bytes: Uint8Array; readonly contentType?: string }>

export interface DingTalkChannelAdapterOptions {
  readonly version: string
  /** Stable connector-instance id; included in every inbound event. */
  readonly connectorId?: string
  readonly instanceLabel?: string
  readonly port: DingTalkRenderPort
  readonly artifactReader?: DingTalkArtifactReader
  /** True when the transport can download inbound robot media (file.inbound). */
  readonly supportsInboundMedia?: boolean
  readonly onTaskEvent?: SheGatewayAdapter['onTaskEvent']
  readonly now?: () => number
}

/** Capabilities honestly advertised by the initial text connector. */
function sendTargetOf(target: RenderTarget): DingTalkSendTarget {
  const extensions = target.conversation.extensions?.dingtalk
  const dingtalk = typeof extensions === 'object' && extensions !== null && !Array.isArray(extensions)
    ? extensions as Record<string, unknown>
    : undefined
  const rawConversationId = typeof dingtalk?.conversationId === 'string' && dingtalk.conversationId !== ''
    ? dingtalk.conversationId
    : target.conversation.id.startsWith('dingtalk:')
      ? target.conversation.id.slice('dingtalk:'.length)
      : target.conversation.id
  const conversationId = rawConversationId
  const replyToMessageId = target.replyTo?.messageId
  const replyTargetId = typeof dingtalk?.replyTargetId === 'string' && dingtalk.replyTargetId !== ''
    ? dingtalk.replyTargetId
    : undefined
  const conversationType = dingtalk?.conversationType === 'single' || dingtalk?.conversationType === 'group'
    ? dingtalk.conversationType
    : undefined
  const senderId = typeof dingtalk?.senderId === 'string' && dingtalk.senderId !== '' ? dingtalk.senderId : undefined
  const robotCode = typeof dingtalk?.robotCode === 'string' && dingtalk.robotCode !== '' ? dingtalk.robotCode : undefined
  return {
    conversationId,
    ...(conversationType === undefined ? {} : { conversationType }),
    ...(senderId === undefined ? {} : { senderId }),
    ...(robotCode === undefined ? {} : { robotCode }),
    ...(replyToMessageId === undefined ? {} : { replyToMessageId }),
    ...(replyTargetId === undefined ? {} : { replyTargetId }),
  }
}

const DINGTALK_BASE_CAPABILITIES: readonly ConnectorCapability[] = [
  'text.inbound',
  'text.outbound',
  'markdown.outbound',
]

export class DingTalkChannelAdapter implements SheGatewayAdapter {
  readonly descriptor: SheGatewayAdapter['descriptor']
  /** DingTalk first phase only sends text; it cannot patch a status message. */
  readonly canUpdateTaskProgress = false
  private sink: SheGatewayInboundSink | undefined
  private readonly now: () => number
  private readonly capabilities: readonly ConnectorCapability[]

  constructor(private readonly options: DingTalkChannelAdapterOptions) {
    this.now = options.now ?? Date.now
    this.capabilities = [
      ...DINGTALK_BASE_CAPABILITIES,
      ...(options.supportsInboundMedia === true ? ['file.inbound' as const, 'image.inbound' as const] : []),
      ...(options.artifactReader !== undefined && options.port.sendFile !== undefined
        ? ['file.outbound' as const]
        : []),
    ]
    this.descriptor = {
      adapterId: 'dingtalk4dsh',
      displayName: 'DingTalk',
      version: options.version,
      capabilities: makeCapabilitySet(this.capabilities),
      extensions: {
        dingtalk: { transport: 'stream' },
        ...(options.connectorId === undefined ? {} : { connectorId: options.connectorId }),
      },
    }
  }

  async start(sink: SheGatewayInboundSink): Promise<void> {
    this.sink = sink
  }

  /** Map and dispatch one normalized DingTalk message with optional upload refs. */
  async dispatchInbound(
    message: DingTalkInboundMessage,
    attachments?: readonly AttachmentRef[],
  ): Promise<boolean> {
    const sink = this.sink
    if (sink === undefined) throw new Error('DingTalk channel adapter is not started')
    const context = contextFromDingTalkMessage(message, {
      ...(this.options.connectorId === undefined ? {} : { connectorId: this.options.connectorId }),
      connectorVersion: this.options.version,
      ...(this.options.instanceLabel === undefined ? {} : { instanceLabel: this.options.instanceLabel }),
      capabilities: this.capabilities,
    })
    if (message.text.trim().startsWith('/')) {
      return await sink.onInbound(commandInvocationFromDingTalk({
        ...context,
        rawCommand: message.text.trim(),
        ...(attachments === undefined ? {} : { attachments }),
      })) !== false
    }
    return await sink.onInbound(messageEventFromDingTalk({
      ...context,
      text: message.text,
      ...(attachments === undefined ? {} : { attachments }),
    })) !== false
  }

  async render(target: RenderTarget, intent: RenderIntent): Promise<SheRenderReceipt> {
    let delivered: { readonly messageId?: string } | void
    if (intent.kind === 'file' && this.options.artifactReader !== undefined && this.options.port.sendFile !== undefined) {
      try {
        const downloaded = await this.options.artifactReader(intent.artifact)
        delivered = await this.options.port.sendFile(sendTargetOf(target), {
          fileName: intent.artifact.fileName,
          bytes: downloaded.bytes,
          ...(downloaded.contentType === undefined ? {} : { contentType: downloaded.contentType }),
        })
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        delivered = await this.options.port.sendText(
          sendTargetOf(target),
          `SHE 文件 ${intent.artifact.fileName} 发送失败：${reason}`,
          false,
        )
      }
    } else {
      const output = renderIntentAsText(intent)
      if (output.kind === 'text') {
        delivered = await this.options.port.sendText(sendTargetOf(target), output.text, output.markdown)
      } else {
        delivered = await this.options.port.sendText(
          sendTargetOf(target),
          `SHE 当前无法在钉钉上展示该内容：${output.reason}`,
          false,
        )
      }
    }
    return {
      renderId: intent.renderId,
      sequence: intent.sequence,
      deliveredAt: this.now(),
      ...(delivered?.messageId === undefined ? {} : { messageId: delivered.messageId }),
    }
  }

  async onTaskEvent(event: Parameters<NonNullable<SheGatewayAdapter['onTaskEvent']>>[0]): Promise<void> {
    await this.options.onTaskEvent?.(event)
  }

  /**
   * Text-only task progress output.
   *
   * DingTalk cannot patch a status card, so the shared fold controller sends
   * throttled mid-task summaries here (a terminal fallback for completed
   * tasks). Each summary keeps task identity, current status and the latest
   * observable step; Worker tasks carry explicit attribution while final
   * Worker text/files still obey `workerTaskDisplay`.
   */
  async renderTaskProgress(
    target: RenderTarget,
    view: TaskProgressView,
    _mode: Exclude<TaskProgressMode, 'verbose'>,
  ): Promise<SheRenderReceipt> {
    const terminal = view.status === 'completed'
      || view.status === 'failed'
      || view.status === 'cancelled'
      || view.status === 'interrupted'
      || view.status === 'needs_attention'
    const base = terminal ? taskProgressFallbackText(view) : taskProgressNoticeText(view)
    const text = isWorkerTaskIdentity(view)
      ? `Worker: ${view.sourceAgentId ?? 'worker'} · ${base}`
      : base
    const delivered = await this.options.port.sendText(
      sendTargetOf(target),
      text,
      false,
    )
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
