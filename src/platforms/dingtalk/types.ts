/**
 * DingTalk channel primitives.
 *
 * The transport boundary deliberately exposes normalized messages rather than
 * DingTalk SDK objects. This keeps the SHE integration and RenderIntent
 * mapping testable without the official SDK or a live tenant.
 * @module feishu4dsh/platforms/dingtalk/types
 */

export type DingTalkConversationType = 'single' | 'group'

/** One inbound DingTalk robot text message after transport normalization. */
export interface DingTalkInboundMessage {
  readonly messageId: string
  readonly conversationId: string
  readonly conversationType: DingTalkConversationType
  readonly senderId: string
  readonly senderName?: string
  readonly text: string
  readonly mentionedBot: boolean
  readonly robotCode?: string
  readonly createAt?: number
  /** Kept internal to the transport; never serialized into gateway.v1. */
  readonly replyWebhook?: string
}

/** Platform-neutral outbound target reusable by SHE and future dsh adapters. */
export interface DingTalkSendTarget {
  readonly conversationId: string
  readonly replyToMessageId?: string
}

/** Outbound DingTalk primitives consumed by the SHE adapter. */
export interface DingTalkRenderPort {
  sendText(
    target: DingTalkSendTarget,
    text: string,
    markdown: boolean,
  ): Promise<{ readonly messageId?: string } | void>
}

export interface DingTalkTransportStatus {
  readonly connected: boolean
  readonly lastError: string | null
  readonly lastInboundAt: number | null
  readonly reconnecting: boolean
}

/** Transport lifecycle and inbound callback used by the connector runtime. */
export interface DingTalkTransport extends DingTalkRenderPort {
  start(onMessage: (message: DingTalkInboundMessage) => void): Promise<void>
  stop(): Promise<void>
  status(): DingTalkTransportStatus
}
