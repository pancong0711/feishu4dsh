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

/** Build reply-anchored send options from the original RenderTarget. */
export function optionsOf(target: RenderTarget): SendOptions {
  const messageId = target.replyTo?.messageId
  return messageId === undefined ? undefined : { replyTo: messageId, replyInThread: true }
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
