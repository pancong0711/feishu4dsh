/**
 * DingTalk channel primitives.
 *
 * The transport boundary deliberately exposes normalized messages rather than
 * DingTalk SDK objects. This keeps the SHE integration and RenderIntent
 * mapping testable without the official SDK or a live tenant.
 * @module feishu4dsh/platforms/dingtalk/types
 */

export type DingTalkConversationType = 'single' | 'group'

/** Inbound media descriptor normalized from a DingTalk robot callback. */
export type DingTalkInboundResourceType = 'image' | 'file' | 'audio' | 'video' | 'sticker'

/** One media resource carried by an inbound DingTalk message. */
export interface DingTalkInboundResource {
  readonly type: DingTalkInboundResourceType
  /** Opaque DingTalk `downloadCode` used by the robot messageFiles/download API. */
  readonly fileKey: string
  readonly fileName?: string
  readonly durationMs?: number
}

/** Options for downloading one inbound DingTalk resource. */
export interface DingTalkResourceDownloadOptions {
  /** Robot code from the inbound message payload; falls back to transport config. */
  readonly robotCode?: string
  /** Hard byte cap enforced while reading the download stream. */
  readonly maxBytes?: number
  readonly signal?: AbortSignal
}

/** One inbound DingTalk robot message after transport normalization. */
export interface DingTalkInboundMessage {
  readonly messageId: string
  readonly conversationId: string
  readonly conversationType: DingTalkConversationType
  readonly senderId: string
  readonly senderName?: string
  readonly text: string
  /** Media resources carried by the callback, in original order. */
  readonly resources?: readonly DingTalkInboundResource[]
  readonly mentionedBot: boolean
  readonly robotCode?: string
  readonly createAt?: number
  /** Kept internal to the transport; never serialized into gateway.v1. */
  readonly replyWebhook?: string
  /** Opaque connector-owned reply target; safe for SHE/DSH metadata. */
  readonly replyTargetId?: string
}

/** Platform-neutral outbound target reusable by SHE and future dsh adapters. */
export interface DingTalkSendTarget {
  readonly conversationId: string
  readonly conversationType?: DingTalkConversationType
  /** Actor/user id used as the single-chat receiver. */
  readonly senderId?: string
  readonly robotCode?: string
  readonly replyToMessageId?: string
  /** Preferred stable connector-owned target id. */
  readonly replyTargetId?: string
}

/** File primitive consumed by DingTalk enterprise-robot OpenAPI. */
export interface DingTalkOutboundFile {
  readonly fileName: string
  readonly bytes: Uint8Array
  readonly contentType?: string
}

/**
 * DingTalk AI Card lifecycle status used by the public `msgContent` template.
 * 1 PROCESSING / 2 INPUTING / 3 FINISHED / 4 EXECUTING / 5 FAILED.
 */
export type DingTalkCardFlowStatus = '1' | '2' | '3' | '4' | '5'

/** Native AI Card activation mode for the DingTalk connector. */
export type DingTalkCardMode = 'auto' | 'off'

/** Content and lifecycle state for one native AI Card create/update. */
export interface DingTalkCardContentInput {
  readonly content: string
  readonly flowStatus?: DingTalkCardFlowStatus
}

/** Outbound DingTalk primitives consumed by the SHE adapter. */
export interface DingTalkRenderPort {
  sendText(
    target: DingTalkSendTarget,
    text: string,
    markdown: boolean,
  ): Promise<{ readonly messageId?: string } | void>
  /** Optional native file delivery through enterprise-robot OpenAPI. */
  sendFile?(
    target: DingTalkSendTarget,
    file: DingTalkOutboundFile,
  ): Promise<{ readonly messageId?: string } | void>
  /** Optional native AI Card create+deliver; messageId is the card outTrackId. */
  sendCard?(
    target: DingTalkSendTarget,
    input: DingTalkCardContentInput,
  ): Promise<{ readonly messageId?: string } | void>
  /** Optional native AI Card update keyed by the outTrackId returned from sendCard. */
  updateCard?(messageId: string, input: DingTalkCardContentInput): Promise<void>
}

export interface DingTalkTransportStatus {
  readonly connected: boolean
  readonly lastError: string | null
  readonly lastInboundAt: number | null
  readonly reconnecting: boolean
}

/** Transport lifecycle and inbound callback used by the connector runtime. */
export interface DingTalkTransport extends DingTalkRenderPort {
  start(onMessage: (message: DingTalkInboundMessage) => void | Promise<void>): Promise<void>
  /** Register a recovered durable message without waiting for a new callback. */
  registerInbound?(message: DingTalkInboundMessage): void
  stop(): Promise<void>
  status(): DingTalkTransportStatus
  /** Download one inbound media resource by its opaque downloadCode. */
  downloadResource?(
    fileKey: string,
    options?: DingTalkResourceDownloadOptions,
  ): Promise<Buffer>
}
