/**
 * Feishu-to-gateway.v1 mapping.
 *
 * Only channel metadata (chat/message/thread ids) travels in extensions.
 * Task/queue/session state remains owned by SHE.
 * @module feishu4dsh/integrations/she/gateway
 */

import { randomUUID } from 'node:crypto'
import type {
  ActorRef,
  AttachmentRef,
  ConversationRef,
  GatewayCommandInvocation,
  GatewayInteractionResponse,
  GatewayMessageEvent,
  InteractionValue,
  RenderTarget,
  ReplyContext,
} from '@she/protocol'
import type { ConnectorCapability } from '../../connector/capabilities.js'
import {
  connectorEventMeta,
  connectorExtensionOf,
  newConnectorEventId,
  type ConnectorEventMeta,
  type ConnectorIdentity,
} from '../../connector/types.js'

export type FeishuChatType = 'p2p' | 'group'

/** Trusted context the bridge already resolved for one inbound message. */
export interface FeishuSheContext {
  /** Stable connector-instance id; required for multi-App SHE routing. */
  readonly connectorId?: string
  readonly connectorVersion?: string
  readonly instanceLabel?: string
  readonly eventId?: string
  readonly occurredAt?: number
  readonly capabilities?: readonly ConnectorCapability[]
  readonly senderId: string
  readonly senderName?: string
  readonly chatId: string
  readonly chatType: FeishuChatType
  readonly messageId?: string
  readonly threadId?: string
  readonly workspaceKey?: string
}

export interface FeishuSheCommandInput extends FeishuSheContext {
  readonly rawCommand: string
  /** Server-issued inbound attachments to submit with the command. */
  readonly attachments?: readonly AttachmentRef[]
  /** Injection seam for tests; production defaults to randomUUID(). */
  readonly requestId?: string
  readonly idempotencyKey?: string
}

export interface FeishuSheMessageInput extends FeishuSheContext {
  readonly text: string
  /** Server-issued inbound attachments to submit with the message. */
  readonly attachments?: readonly AttachmentRef[]
  /** Injection seam for tests; production defaults to randomUUID(). */
  readonly requestId?: string
  readonly idempotencyKey?: string
}

export interface FeishuSheInteractionInput extends FeishuSheContext {
  readonly interactionId: string
  readonly values: Readonly<Record<string, InteractionValue>>
  readonly requestId?: string
}

function feishuExtensions(input: FeishuSheContext): Readonly<Record<string, unknown>> {
  return {
    feishu: {
      chatId: input.chatId,
      chatType: input.chatType,
      ...(input.messageId === undefined ? {} : { messageId: input.messageId }),
      ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
    },
  }
}

/** Include an attachments array only when the caller supplied one. */
function attachmentsOf(input: {
  readonly attachments?: readonly AttachmentRef[]
}): { readonly attachments?: readonly AttachmentRef[] } {
  return input.attachments === undefined ? {} : { attachments: input.attachments }
}

/** Identity contributed by one connector instance, when configured. */
function connectorIdentityOf(input: FeishuSheContext): ConnectorIdentity | undefined {
  if (input.connectorId === undefined || input.connectorId.trim() === '') return undefined
  return {
    id: input.connectorId,
    channel: 'feishu',
    version: input.connectorVersion ?? 'unknown',
    ...(input.instanceLabel === undefined ? {} : { instanceLabel: input.instanceLabel }),
  }
}

/** Attach top-level connector metadata plus the transitional extension copy. */
function withConnectorMeta<T extends { readonly extensions?: Readonly<Record<string, unknown>> }>(
  event: T,
  input: FeishuSheContext,
  eventType: 'message' | 'command' | 'interaction',
  fallbackEventId: string,
): T & Partial<ConnectorEventMeta> {
  const identity = connectorIdentityOf(input)
  if (identity === undefined) return event
  const meta = connectorEventMeta({
    identity,
    eventId: input.eventId,
    occurredAt: input.occurredAt,
    ...(input.capabilities === undefined ? {} : { capabilities: input.capabilities }),
  }, eventType, fallbackEventId)
  const replyTarget = {
    platform: 'feishu',
    chatId: input.chatId,
    ...(input.messageId === undefined ? {} : { messageId: input.messageId }),
    ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
  }
  return {
    ...event,
    schema: meta.schema,
    connectorId: meta.connectorId,
    channel: meta.channel,
    eventId: meta.eventId,
    eventType: meta.eventType,
    occurredAt: meta.occurredAt,
    capabilities: meta.capabilities,
    replyTarget,
    extensions: {
      ...event.extensions,
      ...connectorExtensionOf(meta, identity, replyTarget),
    },
  }
}

/** Map one Feishu sender to an SHE actor ref. */
export function actorFromFeishu(input: FeishuSheContext): ActorRef {
  return {
    id: input.senderId,
    kind: 'user',
    ...(input.senderName === undefined ? {} : { displayName: input.senderName }),
    extensions: feishuExtensions(input),
  }
}

/** Map one Feishu chat/thread to an SHE conversation ref. */
export function conversationFromFeishu(input: FeishuSheContext): ConversationRef {
  if (input.threadId !== undefined && input.threadId !== '') {
    return {
      id: `${input.chatId}:${input.threadId}`,
      kind: 'thread',
      parentId: input.chatId,
      threadId: input.threadId,
      extensions: feishuExtensions(input),
    }
  }
  return {
    id: input.chatId,
    kind: input.chatType === 'p2p' ? 'dm' : 'group',
    extensions: feishuExtensions(input),
  }
}

/** Preserve Feishu's reply/thread anchors for outbound renders. */
export function replyContextFromFeishu(input: FeishuSheContext): ReplyContext | undefined {
  if (input.messageId === undefined && input.threadId === undefined) return undefined
  return {
    ...(input.messageId === undefined ? {} : { messageId: input.messageId }),
    ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
  }
}

/** Build one idempotent gateway command invocation from a Feishu message. */
export function commandInvocationFromFeishu(input: FeishuSheCommandInput): GatewayCommandInvocation {
  const event: GatewayCommandInvocation = {
    kind: 'command',
    requestId: input.requestId ?? randomUUID(),
    ...(input.idempotencyKey === undefined
      ? input.messageId === undefined ? {} : { idempotencyKey: `feishu:message:${input.messageId}` }
      : { idempotencyKey: input.idempotencyKey }),
    actor: actorFromFeishu(input),
    conversation: conversationFromFeishu(input),
    ...(input.workspaceKey === undefined ? {} : { workspaceKey: input.workspaceKey }),
    ...(replyContextFromFeishu(input) === undefined ? {} : { replyTo: replyContextFromFeishu(input) }),
    rawCommand: input.rawCommand,
    ...attachmentsOf(input),
    extensions: feishuExtensions(input),
  }
  return withConnectorMeta(event, input, 'command', input.messageId ?? newConnectorEventId())
}

/** Build one ordinary gateway message event from a Feishu message.
 *
 * No SHE command semantics or agent routing are applied here: the text is
 * forwarded as-is and the conversation identity is preserved for SHE's own
 * chat/thread → agent binding.
 */
export function messageEventFromFeishu(input: FeishuSheMessageInput): GatewayMessageEvent {
  const event: GatewayMessageEvent = {
    kind: 'message',
    requestId: input.requestId ?? randomUUID(),
    ...(input.idempotencyKey === undefined
      ? input.messageId === undefined ? {} : { idempotencyKey: `feishu:message:${input.messageId}` }
      : { idempotencyKey: input.idempotencyKey }),
    actor: actorFromFeishu(input),
    conversation: conversationFromFeishu(input),
    ...(input.workspaceKey === undefined ? {} : { workspaceKey: input.workspaceKey }),
    ...(replyContextFromFeishu(input) === undefined ? {} : { replyTo: replyContextFromFeishu(input) }),
    text: input.text,
    ...attachmentsOf(input),
    extensions: feishuExtensions(input),
  }
  return withConnectorMeta(event, input, 'message', input.messageId ?? newConnectorEventId())
}

/** Build one gateway interaction response from a Feishu card action.
 *
 * `renderedTarget` is the target the card was originally rendered for. It is
 * preferred over the callback's reduced chat metadata so a thread-scoped card
 * still answers in the original conversation.
 */
export function interactionResponseFromFeishu(
  input: FeishuSheInteractionInput,
  renderedTarget?: RenderTarget,
): GatewayInteractionResponse {
  const event: GatewayInteractionResponse = {
    kind: 'interaction',
    requestId: input.requestId ?? randomUUID(),
    actor: actorFromFeishu(input),
    conversation: renderedTarget?.conversation ?? conversationFromFeishu(input),
    ...(renderedTarget?.replyTo === undefined
      ? replyContextFromFeishu(input) === undefined ? {} : { replyTo: replyContextFromFeishu(input) }
      : { replyTo: renderedTarget.replyTo }),
    interactionId: input.interactionId,
    values: input.values,
    extensions: feishuExtensions(input),
  }
  return withConnectorMeta(event, input, 'interaction', input.interactionId)
}
