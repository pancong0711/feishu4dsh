import { describe, expect, it } from 'vitest'
import type { AttachmentRef } from '@she/protocol'
import {
  commandInvocationFromDingTalk,
  contextFromDingTalkMessage,
  conversationFromDingTalk,
  messageEventFromDingTalk,
} from '../src/platforms/dingtalk/index.js'
import type { DingTalkInboundMessage } from '../src/platforms/dingtalk/index.js'

const base = {
  senderId: 'staff-1',
  senderName: 'Alice',
  conversationId: 'cid-group-1',
  conversationType: 'group' as const,
  messageId: 'msg-1',
  robotCode: 'robot-1',
}

const inbound: DingTalkInboundMessage = {
  messageId: 'msg-1',
  conversationId: 'cid-group-1',
  conversationType: 'group',
  senderId: 'staff-1',
  senderName: 'Alice',
  text: 'hello SHE',
  mentionedBot: true,
  robotCode: 'robot-1',
  replyWebhook: 'https://oapi.dingtalk.com/robot/send?access_token=redacted',
  replyTargetId: 'dt-target:1',
}

describe('DingTalk -> SHE gateway mapping', () => {
  it('maps stable conversation, actor and reply metadata without leaking webhook', () => {
    const message = messageEventFromDingTalk({
      ...base,
      requestId: 'req-1',
      text: 'hello SHE',
    })
    expect(message).toMatchObject({
      kind: 'message',
      requestId: 'req-1',
      idempotencyKey: 'dingtalk:message:msg-1',
      text: 'hello SHE',
      actor: { id: 'staff-1', kind: 'user', displayName: 'Alice' },
      conversation: { id: 'dingtalk:cid-group-1', kind: 'group' },
      replyTo: { messageId: 'msg-1' },
      extensions: {
        dingtalk: {
          conversationId: 'cid-group-1',
          conversationType: 'group',
          messageId: 'msg-1',
          robotCode: 'robot-1',
        },
      },
    })
    expect(JSON.stringify(message)).not.toContain('access_token')
  })

  it('keeps slash commands opaque and uses the same conversation identity', () => {
    const command = commandInvocationFromDingTalk({
      ...base,
      requestId: 'req-2',
      rawCommand: '/status task-1',
    })
    expect(command).toMatchObject({
      kind: 'command',
      rawCommand: '/status task-1',
      conversation: { id: 'dingtalk:cid-group-1', kind: 'group' },
      idempotencyKey: 'dingtalk:message:msg-1',
    })
  })

  it('passes server-issued attachments through without claiming platform media support', () => {
    const attachments: readonly AttachmentRef[] = [{
      id: 'att-1',
      fileName: 'project.zip',
      mediaType: 'application/zip',
      bytes: 42,
      source: 'upload',
    }]
    expect(messageEventFromDingTalk({ ...base, requestId: 'req-att', text: 'file', attachments }))
      .toMatchObject({ attachments })
    expect(commandInvocationFromDingTalk({ ...base, requestId: 'req-cmd-att', rawCommand: '/submit', attachments }))
      .toMatchObject({ attachments })
  })

  it('maps direct chats to dm and builds context from normalized inbound messages', () => {
    expect(conversationFromDingTalk({ ...base, conversationType: 'single' })).toMatchObject({
      id: 'dingtalk:cid-group-1',
      kind: 'dm',
    })
    expect(contextFromDingTalkMessage(inbound)).toMatchObject({
      senderId: 'staff-1',
      senderName: 'Alice',
      conversationId: 'cid-group-1',
      conversationType: 'group',
      messageId: 'msg-1',
      robotCode: 'robot-1',
    })
  })
})
