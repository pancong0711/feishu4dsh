/**
 * Adapt the existing Feishu ChannelPort to the SHE render port.
 *
 * This module owns target translation and outbound send calls. Artifact bytes
 * come from the injected downloader in the adapter; the actual file delivery
 * callback is supplied by the runtime that owns the approval policy.
 * @module feishu4dsh/integrations/she/feishu-port
 */

import type { RenderTarget } from '@she/protocol'
import type { ChannelPort } from '../../adapter.js'
import type { FeishuRenderPort } from './adapter.js'

type SendOptions = Parameters<ChannelPort['send']>[2]

/** Metadata carried in a RenderTarget's feishu extension bag. */
export interface FeishuRenderTargetMeta {
  readonly chatId?: string
  readonly chatType?: 'p2p' | 'group'
}

function feishuMeta(target: RenderTarget): FeishuRenderTargetMeta {
  const extensions = target.conversation.extensions
  const feishu = extensions?.feishu
  if (typeof feishu !== 'object' || feishu === null || Array.isArray(feishu)) return {}
  const record = feishu as { chatId?: unknown; chatType?: unknown }
  return {
    ...(typeof record.chatId === 'string' && record.chatId !== '' ? { chatId: record.chatId } : {}),
    ...(record.chatType === 'p2p' || record.chatType === 'group' ? { chatType: record.chatType } : {}),
  }
}

/** Resolve the Feishu chat id for one outbound RenderTarget. */
export function chatIdOf(target: RenderTarget): string {
  return feishuMeta(target).chatId ?? target.conversation.parentId ?? target.conversation.id
}

/** Resolve the Feishu chat kind when the inbound mapper recorded it. */
export function chatTypeOf(target: RenderTarget): 'p2p' | 'group' | undefined {
  return feishuMeta(target).chatType
}

/** Diagnostic payload for a thread-scoped target that lacks a reply anchor. */
export interface FeishuReplyAnchorIssue {
  readonly code: 'feishu_reply_anchor_missing'
  readonly conversationId: string
  readonly conversationKind: string
  readonly parentId?: string
  readonly conversationThreadId?: string
  readonly replyToMessageId?: string
  readonly replyToThreadId?: string
  readonly chatId: string
  readonly chatType?: 'p2p' | 'group'
  readonly options: 'none'
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

/**
 * True when a RenderTarget belongs to a Feishu thread. Such targets must carry
 * a message anchor; sending them with `options=undefined` would fall back to
 * the chat root.
 */
export function requiresThreadAnchor(target: RenderTarget): boolean {
  return target.conversation.kind === 'thread'
    || nonEmpty(target.conversation.threadId) !== undefined
    || nonEmpty(target.replyTo?.threadId) !== undefined
}

/** Build a complete, log-safe diagnostic for a missing reply anchor. */
export function replyAnchorIssueOf(target: RenderTarget): FeishuReplyAnchorIssue {
  const meta = feishuMeta(target)
  return {
    code: 'feishu_reply_anchor_missing',
    conversationId: target.conversation.id,
    conversationKind: target.conversation.kind,
    ...(target.conversation.parentId === undefined ? {} : { parentId: target.conversation.parentId }),
    ...(nonEmpty(target.conversation.threadId) === undefined ? {} : { conversationThreadId: nonEmpty(target.conversation.threadId) }),
    ...(nonEmpty(target.replyTo?.messageId) === undefined ? {} : { replyToMessageId: nonEmpty(target.replyTo?.messageId) }),
    ...(nonEmpty(target.replyTo?.threadId) === undefined ? {} : { replyToThreadId: nonEmpty(target.replyTo?.threadId) }),
    chatId: chatIdOf(target),
    ...(meta.chatType === undefined ? {} : { chatType: meta.chatType }),
    options: 'none',
  }
}

export function formatReplyAnchorIssue(issue: FeishuReplyAnchorIssue): string {
  return [
    `code=${issue.code}`,
    `conversationId=${issue.conversationId}`,
    `conversationKind=${issue.conversationKind}`,
    `parentId=${issue.parentId ?? '-'}`,
    `conversationThreadId=${issue.conversationThreadId ?? '-'}`,
    `replyTo.messageId=${issue.replyToMessageId ?? '-'}`,
    `replyTo.threadId=${issue.replyToThreadId ?? '-'}`,
    `chatId=${issue.chatId}`,
    `chatType=${issue.chatType ?? '-'}`,
    `options=${issue.options}`,
  ].join(' ')
}

/**
 * Fail-closed error for a thread target without a message anchor. The
 * connector deliberately refuses to send instead of dropping into the chat
 * root; a threadId alone is not a valid Feishu replyTo message id.
 */
export class FeishuReplyAnchorError extends Error {
  readonly code = 'feishu_reply_anchor_missing' as const
  readonly issue: FeishuReplyAnchorIssue

  constructor(target: RenderTarget) {
    const issue = replyAnchorIssueOf(target)
    super(`Feishu thread target is missing replyTo.messageId; refusing to send to the chat root (${formatReplyAnchorIssue(issue)})`)
    this.name = 'FeishuReplyAnchorError'
    this.issue = issue
  }
}

/**
 * Build reply-anchored send options from the original RenderTarget.
 *
 * Non-thread chat/DM targets may omit an anchor and create a new message in
 * that conversation. Thread targets without `replyTo.messageId` fail closed
 * with a structured diagnostic instead of silently sending to the chat root.
 */
export function optionsOf(target: RenderTarget): SendOptions {
  const messageId = nonEmpty(target.replyTo?.messageId)
  if (messageId !== undefined) return { replyTo: messageId, replyInThread: true }
  if (requiresThreadAnchor(target)) throw new FeishuReplyAnchorError(target)
  return undefined
}

/** File delivery hook owned by the runtime's approval policy. */
export type FeishuFileDelivery = (
  target: RenderTarget,
  artifact: import('@she/protocol').ArtifactRef,
  bytes: Uint8Array,
  caption: string | undefined,
  approval: 'channel-policy' | 'always' | 'never',
) => Promise<{ readonly messageId?: string } | void>

export interface FeishuSheRenderPortOptions {
  /** When present, file RenderIntents can be delivered through this hook. */
  readonly deliverFile?: FeishuFileDelivery
}

/** Build the channel-side render port used by FeishuSheAdapter. */
export function createFeishuSheRenderPort(
  port: Pick<ChannelPort, 'send'>,
  options: FeishuSheRenderPortOptions = {},
): FeishuRenderPort {
  return {
    async sendText(target, text, markdown) {
      const sent = await port.send(
        chatIdOf(target),
        markdown ? { markdown: text } : { text },
        optionsOf(target),
      )
      return sent.messageId === undefined ? undefined : { messageId: sent.messageId }
    },
    async sendCard(target, cardObject) {
      const sent = await port.send(
        chatIdOf(target),
        { card: cardObject },
        optionsOf(target),
      )
      return sent.messageId === undefined ? undefined : { messageId: sent.messageId }
    },
    ...(options.deliverFile === undefined ? {} : {
      async sendFile(target, artifact, bytes, caption, approval) {
        return await options.deliverFile?.(target, artifact, bytes, caption, approval)
      },
    }),
  }
}
