import { describe, expect, it } from 'vitest'
import { messageEventFromFeishu } from '../src/integrations/she/gateway.js'
import { commandInvocationFromDingTalk, messageEventFromDingTalk } from '../src/platforms/dingtalk/gateway.js'

describe('connector event mapping', () => {
  it('adds connectorId/channel/eventId to Feishu messages and extensions', () => {
    const event = messageEventFromFeishu({
      connectorId: 'feishu-owner',
      connectorVersion: '0.23.1',
      instanceLabel: 'Owner bot',
      eventId: 'om_event_1',
      occurredAt: 1234,
      capabilities: ['text.inbound', 'text.outbound'],
      senderId: 'ou_test',
      chatId: 'oc_test',
      chatType: 'group',
      messageId: 'om_message_1',
      text: 'hello',
      requestId: 'req-1',
    })
    expect(event).toMatchObject({
      connectorId: 'feishu-owner',
      channel: 'feishu',
      eventId: 'om_event_1',
      eventType: 'message',
      occurredAt: 1234,
      replyTarget: { platform: 'feishu', chatId: 'oc_test', messageId: 'om_message_1' },
      extensions: {
        connector: {
          connectorId: 'feishu-owner',
          channel: 'feishu',
          eventId: 'om_event_1',
        },
      },
    })
  })

  it('adds the same envelope to DingTalk messages and commands', () => {
    const base = {
      connectorId: 'dingtalk-support',
      connectorVersion: '0.23.1',
      eventId: 'msg-1',
      occurredAt: 5678,
      capabilities: ['text.inbound', 'text.outbound'] as const,
      senderId: 'staff-1',
      conversationId: 'cid-1',
      conversationType: 'single' as const,
      messageId: 'msg-1',
    }
    const message = messageEventFromDingTalk({ ...base, text: 'hello' })
    expect(message).toMatchObject({
      connectorId: 'dingtalk-support',
      channel: 'dingtalk',
      eventId: 'msg-1',
      eventType: 'message',
      occurredAt: 5678,
      replyTarget: { platform: 'dingtalk', conversationId: 'cid-1', messageId: 'msg-1' },
    })
    const command = commandInvocationFromDingTalk({ ...base, rawCommand: '/help' })
    expect(command).toMatchObject({
      connectorId: 'dingtalk-support',
      channel: 'dingtalk',
      eventId: 'msg-1',
      eventType: 'command',
    })
  })
})
