/**
 * DingTalk implementation of the platform-neutral SHE channel adapter.
 *
 * The adapter maps normalized DingTalk messages to gateway.v1 and renders the
 * text subset of RenderIntent. Interactive cards, forms, approvals and files
 * are explicitly reported as unsupported until a native DingTalk renderer is
 * added; they are never silently dropped.
 * @module feishu4dsh/platforms/dingtalk/adapter
 */

import {
  makeCapabilitySet,
  type RenderIntent,
  type RenderTarget,
} from '@she/protocol'
import type {
  SheGatewayAdapter,
  SheGatewayInboundSink,
  SheRenderReceipt,
} from '../../integrations/she/adapter.js'
import type { ConnectorCapability } from '../../connector/capabilities.js'
import { taskProgressFallbackText } from '../../integrations/she/task-progress-card.js'
import type { TaskProgressMode, TaskProgressView } from '../../integrations/she/task-fold.js'
import { renderIntentAsText } from '../../integrations/she/text-render.js'
import {
  commandInvocationFromDingTalk,
  contextFromDingTalkMessage,
  messageEventFromDingTalk,
} from './gateway.js'
import type { DingTalkInboundMessage, DingTalkRenderPort, DingTalkSendTarget } from './types.js'

export interface DingTalkChannelAdapterOptions {
  readonly version: string
  /** Stable connector-instance id; included in every inbound event. */
  readonly connectorId?: string
  readonly instanceLabel?: string
  readonly port: DingTalkRenderPort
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
  return {
    conversationId,
    ...(replyToMessageId === undefined ? {} : { replyToMessageId }),
  }
}

const DINGTALK_CAPABILITIES: readonly ConnectorCapability[] = [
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

  constructor(private readonly options: DingTalkChannelAdapterOptions) {
    this.now = options.now ?? Date.now
    this.descriptor = {
      adapterId: options.connectorId ?? 'dingtalk4dsh',
      displayName: 'DingTalk',
      version: options.version,
      capabilities: makeCapabilitySet(DINGTALK_CAPABILITIES),
      extensions: {
        dingtalk: { transport: 'stream' },
        ...(options.connectorId === undefined ? {} : { connectorId: options.connectorId }),
      },
    }
  }

  async start(sink: SheGatewayInboundSink): Promise<void> {
    this.sink = sink
  }

  /** Map and dispatch one normalized DingTalk message. */
  async dispatchInbound(message: DingTalkInboundMessage): Promise<void> {
    const sink = this.sink
    if (sink === undefined) throw new Error('DingTalk channel adapter is not started')
    const context = contextFromDingTalkMessage(message, {
      ...(this.options.connectorId === undefined ? {} : { connectorId: this.options.connectorId }),
      connectorVersion: this.options.version,
      ...(this.options.instanceLabel === undefined ? {} : { instanceLabel: this.options.instanceLabel }),
      capabilities: DINGTALK_CAPABILITIES,
    })
    if (message.text.trim().startsWith('/')) {
      await sink.onInbound(commandInvocationFromDingTalk({
        ...context,
        rawCommand: message.text.trim(),
      }))
      return
    }
    await sink.onInbound(messageEventFromDingTalk({
      ...context,
      text: message.text,
    }))
  }

  async render(target: RenderTarget, intent: RenderIntent): Promise<SheRenderReceipt> {
    const output = renderIntentAsText(intent)
    let delivered: { readonly messageId?: string } | void
    if (output.kind === 'text') {
      delivered = await this.options.port.sendText(sendTargetOf(target), output.text, output.markdown)
    } else {
      delivered = await this.options.port.sendText(
        sendTargetOf(target),
        `SHE 当前无法在钉钉上展示该内容：${output.reason}`,
        false,
      )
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
   * Text-only task progress fallback.
   *
   * The shared fold controller calls this only for terminal / needs_attention
   * states when `canUpdateTaskProgress=false`; intermediate events remain in
   * memory instead of becoming individual chat messages.
   */
  async renderTaskProgress(
    target: RenderTarget,
    view: TaskProgressView,
    _mode: Exclude<TaskProgressMode, 'verbose'>,
  ): Promise<SheRenderReceipt> {
    const delivered = await this.options.port.sendText(
      sendTargetOf(target),
      taskProgressFallbackText(view),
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
