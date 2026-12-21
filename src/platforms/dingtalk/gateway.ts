/**
 * DingTalk message/command mapping to gateway.v1.
 *
 * Only DingTalk routing metadata travels in `extensions.dingtalk`. SHE task,
 * session and agent state remains owned by SHE.
 * @module feishu4dsh/platforms/dingtalk/gateway
 */

import { randomUUID } from 'node:crypto'
import type {
  ActorRef,
  AttachmentRef,
  ConversationRef,
  GatewayCommandInvocation,
  GatewayMessageEvent,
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
import type { DingTalkInboundMessage } from './types.js'

export interface DingTalkSheContext {
  readonly connectorId?: string
  readonly connectorVersion?: string
  readonly instanceLabel?: string
  readonly eventId?: string
  readonly occurredAt?: number
  readonly capabilities?: readonly ConnectorCapability[]
  readonly senderId: string
  readonly senderName?: string
  readonly conversationId: string
  readonly conversationType: 'single' | 'group'
  readonly messageId?: string
  readonly robotCode?: string
  readonly replyTargetId?: string
}

function dingTalkExtensions(input: DingTalkSheContext): Readonly<Record<string, unknown>> {
  return {
    dingtalk: {
      conversationId: input.conversationId,
      conversationType: input.conversationType,
      senderId: input.senderId,
      ...(input.messageId === undefined ? {} : { messageId: input.messageId }),
      ...(input.robotCode === undefined ? {} : { robotCode: input.robotCode }),
      ...(input.replyTargetId === undefined ? {} : { replyTargetId: input.replyTargetId }),
    },
  }
}

function connectorIdentityOf(input: DingTalkSheContext): ConnectorIdentity | undefined {
  if (input.connectorId === undefined || input.connectorId.trim() === '') return undefined
  return {
    id: input.connectorId,
    channel: 'dingtalk',
    version: input.connectorVersion ?? 'unknown',
    ...(input.instanceLabel === undefined ? {} : { instanceLabel: input.instanceLabel }),
  }
}

function withConnectorMeta<T extends { readonly extensions?: Readonly<Record<string, unknown>> }>(
  event: T,
  input: DingTalkSheContext,
  eventType: 'message' | 'command',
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
    platform: 'dingtalk',
    conversationId: input.conversationId,
    ...(input.messageId === undefined ? {} : { messageId: input.messageId }),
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

export function actorFromDingTalk(input: DingTalkSheContext): ActorRef {
  return {
    id: input.senderId,
    kind: 'user',
    ...(input.senderName === undefined ? {} : { displayName: input.senderName }),
    extensions: dingTalkExtensions(input),
  }
}

export function conversationFromDingTalk(input: DingTalkSheContext): ConversationRef {
  return {
    id: `dingtalk:${input.conversationId}`,
    kind: input.conversationType === 'single' ? 'dm' : 'group',
    extensions: dingTalkExtensions(input),
  }
}

export function replyContextFromDingTalk(input: DingTalkSheContext): ReplyContext | undefined {
  return input.messageId === undefined ? undefined : { messageId: input.messageId }
}

export interface DingTalkMessageInput extends DingTalkSheContext {
  readonly text: string
  /** Server-issued inbound attachments supplied by the SHE gateway. */
  readonly attachments?: readonly AttachmentRef[]
  readonly requestId?: string
  readonly idempotencyKey?: string
}

export interface DingTalkCommandInput extends DingTalkSheContext {
  readonly rawCommand: string
  /** Server-issued inbound attachments supplied by the SHE gateway. */
  readonly attachments?: readonly AttachmentRef[]
  readonly requestId?: string
  readonly idempotencyKey?: string
}

function attachmentsOf(input: {
  readonly attachments?: readonly AttachmentRef[]
}): { readonly attachments?: readonly AttachmentRef[] } {
  return input.attachments === undefined ? {} : { attachments: input.attachments }
}

function idempotencyKeyOf(input: DingTalkSheContext): string | undefined {
  return input.messageId === undefined ? undefined : `dingtalk:message:${input.messageId}`
}

export function messageEventFromDingTalk(input: DingTalkMessageInput): GatewayMessageEvent {
  const replyTo = replyContextFromDingTalk(input)
  const event: GatewayMessageEvent = {
    kind: 'message',
    requestId: input.requestId ?? randomUUID(),
    ...(input.idempotencyKey === undefined
      ? idempotencyKeyOf(input) === undefined ? {} : { idempotencyKey: idempotencyKeyOf(input) as string }
      : { idempotencyKey: input.idempotencyKey }),
    actor: actorFromDingTalk(input),
    conversation: conversationFromDingTalk(input),
    ...(replyTo === undefined ? {} : { replyTo }),
    text: input.text,
    ...attachmentsOf(input),
    extensions: dingTalkExtensions(input),
  }
  return withConnectorMeta(event, input, 'message', input.messageId ?? newConnectorEventId())
}

export function commandInvocationFromDingTalk(input: DingTalkCommandInput): GatewayCommandInvocation {
  const replyTo = replyContextFromDingTalk(input)
  const event: GatewayCommandInvocation = {
    kind: 'command',
    requestId: input.requestId ?? randomUUID(),
    ...(input.idempotencyKey === undefined
      ? idempotencyKeyOf(input) === undefined ? {} : { idempotencyKey: idempotencyKeyOf(input) as string }
      : { idempotencyKey: input.idempotencyKey }),
    actor: actorFromDingTalk(input),
    conversation: conversationFromDingTalk(input),
    ...(replyTo === undefined ? {} : { replyTo }),
    rawCommand: input.rawCommand,
    ...attachmentsOf(input),
    extensions: dingTalkExtensions(input),
  }
  return withConnectorMeta(event, input, 'command', input.messageId ?? newConnectorEventId())
}

/** Build reusable mapping context from one normalized inbound message. */
export function contextFromDingTalkMessage(
  message: DingTalkInboundMessage,
  identity: {
    readonly connectorId?: string
    readonly connectorVersion?: string
    readonly instanceLabel?: string
    readonly capabilities?: readonly ConnectorCapability[]
  } = {},
): DingTalkSheContext {
  return {
    ...identity,
    eventId: message.messageId,
    ...(message.createAt === undefined ? {} : { occurredAt: message.createAt }),
    senderId: message.senderId,
    ...(message.senderName === undefined ? {} : { senderName: message.senderName }),
    conversationId: message.conversationId,
    conversationType: message.conversationType,
    messageId: message.messageId,
    ...(message.robotCode === undefined ? {} : { robotCode: message.robotCode }),
    ...(message.replyTargetId === undefined ? {} : { replyTargetId: message.replyTargetId }),
  }
}
