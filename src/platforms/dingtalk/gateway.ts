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
  ConversationRef,
  GatewayCommandInvocation,
  GatewayMessageEvent,
  ReplyContext,
} from '@she/protocol'
import type { DingTalkInboundMessage } from './types.js'

export interface DingTalkSheContext {
  readonly senderId: string
  readonly senderName?: string
  readonly conversationId: string
  readonly conversationType: 'single' | 'group'
  readonly messageId?: string
  readonly robotCode?: string
}

function dingTalkExtensions(input: DingTalkSheContext): Readonly<Record<string, unknown>> {
  return {
    dingtalk: {
      conversationId: input.conversationId,
      conversationType: input.conversationType,
      ...(input.messageId === undefined ? {} : { messageId: input.messageId }),
      ...(input.robotCode === undefined ? {} : { robotCode: input.robotCode }),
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
  readonly requestId?: string
  readonly idempotencyKey?: string
}

export interface DingTalkCommandInput extends DingTalkSheContext {
  readonly rawCommand: string
  readonly requestId?: string
  readonly idempotencyKey?: string
}

function idempotencyKeyOf(input: DingTalkSheContext): string | undefined {
  return input.messageId === undefined ? undefined : `dingtalk:message:${input.messageId}`
}

export function messageEventFromDingTalk(input: DingTalkMessageInput): GatewayMessageEvent {
  const replyTo = replyContextFromDingTalk(input)
  return {
    kind: 'message',
    requestId: input.requestId ?? randomUUID(),
    ...(input.idempotencyKey === undefined
      ? idempotencyKeyOf(input) === undefined ? {} : { idempotencyKey: idempotencyKeyOf(input) as string }
      : { idempotencyKey: input.idempotencyKey }),
    actor: actorFromDingTalk(input),
    conversation: conversationFromDingTalk(input),
    ...(replyTo === undefined ? {} : { replyTo }),
    text: input.text,
    extensions: dingTalkExtensions(input),
  }
}

export function commandInvocationFromDingTalk(input: DingTalkCommandInput): GatewayCommandInvocation {
  const replyTo = replyContextFromDingTalk(input)
  return {
    kind: 'command',
    requestId: input.requestId ?? randomUUID(),
    ...(input.idempotencyKey === undefined
      ? idempotencyKeyOf(input) === undefined ? {} : { idempotencyKey: idempotencyKeyOf(input) as string }
      : { idempotencyKey: input.idempotencyKey }),
    actor: actorFromDingTalk(input),
    conversation: conversationFromDingTalk(input),
    ...(replyTo === undefined ? {} : { replyTo }),
    rawCommand: input.rawCommand,
    extensions: dingTalkExtensions(input),
  }
}

/** Build reusable mapping context from one normalized inbound message. */
export function contextFromDingTalkMessage(message: DingTalkInboundMessage): DingTalkSheContext {
  return {
    senderId: message.senderId,
    ...(message.senderName === undefined ? {} : { senderName: message.senderName }),
    conversationId: message.conversationId,
    conversationType: message.conversationType,
    messageId: message.messageId,
    ...(message.robotCode === undefined ? {} : { robotCode: message.robotCode }),
  }
}
