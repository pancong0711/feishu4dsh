import { describe, expect, it } from 'vitest'
import { DingTalkDshPort, cardTextFallback } from '../src/platforms/dingtalk/dsh-port.js'
import type { DingTalkInboundMessage, DingTalkTransport, DingTalkTransportStatus } from '../src/platforms/dingtalk/index.js'
import type { Authorization } from '../src/acl.js'

class FakeDingTalkTransport implements DingTalkTransport {
  private onMessage: ((message: DingTalkInboundMessage) => void) | undefined
  readonly sent: { target: { conversationId: string; replyToMessageId?: string }; text: string; markdown: boolean }[] = []
  connected = false

  async start(onMessage: (message: DingTalkInboundMessage) => void): Promise<void> {
    this.onMessage = onMessage
    this.connected = true
  }
  async stop(): Promise<void> {
    this.onMessage = undefined
    this.connected = false
  }
  emit(message: DingTalkInboundMessage): void {
    this.onMessage?.(message)
  }
  async sendText(target: { conversationId: string; replyToMessageId?: string }, text: string, markdown: boolean): Promise<void> {
    this.sent.push({ target, text, markdown })
  }
  status(): DingTalkTransportStatus {
    return { connected: this.connected, lastError: null, lastInboundAt: null, reconnecting: false }
  }
}

function auth(input: Partial<Authorization> = {}): Authorization {
  return {
    directSenders: input.directSenders ?? new Set<string>(),
    groups: input.groups ?? new Set<string>(),
    approvers: input.approvers ?? new Set<string>(),
  }
}

function inbound(overrides: Partial<DingTalkInboundMessage> = {}): DingTalkInboundMessage {
  return {
    messageId: 'm1',
    conversationId: 'c1',
    conversationType: 'single',
    senderId: 'u1',
    text: 'hello',
    mentionedBot: true,
    ...overrides,
  }
}

describe('DingTalk DSH port', () => {
  it('maps text inbound to NormalizedMessage and sends text outbound', async () => {
    const transport = new FakeDingTalkTransport()
    const port = new DingTalkDshPort({
      connectorId: 'dingtalk-owner',
      transport,
      authorization: auth(),
      requireMention: true,
    })
    const messages: unknown[] = []
    port.on('message', message => { messages.push(message) })
    await port.connect()
    transport.emit(inbound())
    expect(messages).toHaveLength(1)
    expect(messages[0]).toMatchObject({
      messageId: 'm1',
      chatId: 'c1',
      chatType: 'p2p',
      senderId: 'u1',
      content: 'hello',
    })
    await port.send('c1', { text: 'reply' }, { replyTo: 'm1' })
    expect(transport.sent[0]).toEqual({
      target: { conversationId: 'c1', replyToMessageId: 'm1' },
      text: 'reply',
      markdown: false,
    })
    await port.disconnect()
  })

  it('rejects unmentioned group messages and disallowed senders', async () => {
    const transport = new FakeDingTalkTransport()
    const port = new DingTalkDshPort({
      connectorId: 'dingtalk-owner',
      transport,
      authorization: auth({ directSenders: new Set(['allowed']) }),
      requireMention: true,
    })
    const rejected: unknown[] = []
    port.on('reject', event => { rejected.push(event) })
    await port.connect()
    transport.emit(inbound({ conversationId: 'g1', conversationType: 'group', mentionedBot: false }))
    transport.emit(inbound({ senderId: 'blocked' }))
    expect(rejected).toEqual([
      { messageId: 'm1', chatId: 'g1', senderId: 'u1', reason: 'no_mention' },
      { messageId: 'm1', chatId: 'c1', senderId: 'blocked', reason: 'sender_not_allowed' },
    ])
    await port.disconnect()
  })

  it('downgrades cards to readable text and streams one final message', async () => {
    const transport = new FakeDingTalkTransport()
    const port = new DingTalkDshPort({
      connectorId: 'dingtalk-owner',
      transport,
      authorization: auth(),
      requireMention: false,
    })
    await port.connect()
    await port.send('c1', { card: { title: 'Approval', elements: [{ text: 'Allow?' }] } })
    expect(transport.sent[0]?.text).toContain('Approval')
    expect(transport.sent[0]?.text).toContain('Allow?')
    await port.stream('c1', {
      markdown: async controller => {
        await controller.append('part-1 ')
        await controller.append('part-2')
      },
    })
    expect(transport.sent[1]).toMatchObject({ text: 'part-1 part-2', markdown: true })
    await port.disconnect()
  })

  it('extracts readable text from nested card payloads', () => {
    expect(cardTextFallback({ header: { title: { content: 'Title' } }, body: { text: 'Body' } }))
      .toBe('Title\nBody')
  })
})
