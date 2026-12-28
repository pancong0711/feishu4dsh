import { describe, expect, it } from 'vitest'
import { DingTalkDshPort, cardTextFallback } from '../src/platforms/dingtalk/dsh-port.js'
import type { DingTalkCardContentInput, DingTalkInboundMessage, DingTalkResourceDownloadOptions, DingTalkTransport, DingTalkTransportStatus } from '../src/platforms/dingtalk/index.js'
import type { Authorization } from '../src/acl.js'

class FakeDingTalkTransport implements DingTalkTransport {
  private onMessage: ((message: DingTalkInboundMessage) => void) | undefined
  readonly sent: { target: { conversationId: string; replyToMessageId?: string }; text: string; markdown: boolean }[] = []
  readonly sentFiles: { target: Record<string, unknown>; fileName: string; bytes: Uint8Array }[] = []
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
  async sendFile(target: Record<string, unknown>, file: { fileName: string; bytes: Uint8Array }): Promise<void> {
    this.sentFiles.push({ target, fileName: file.fileName, bytes: file.bytes })
  }
  async downloadResource(_fileKey: string, _options?: DingTalkResourceDownloadOptions): Promise<Buffer> {
    throw new Error('not implemented in fake')
  }
  status(): DingTalkTransportStatus {
    return { connected: this.connected, lastError: null, lastInboundAt: null, reconnecting: false }
  }
}


class CardFakeDingTalkTransport extends FakeDingTalkTransport {
  readonly cards: Array<{ content: string; flowStatus?: string }> = []
  readonly updates: Array<{ id: string; content: string; flowStatus?: string }> = []
  failCards = false

  async sendCard(
    _target: Record<string, unknown>,
    input: DingTalkCardContentInput,
  ): Promise<{ messageId: string }> {
    if (this.failCards) throw new Error('card API unavailable')
    this.cards.push({
      content: input.content,
      ...(input.flowStatus === undefined ? {} : { flowStatus: input.flowStatus }),
    })
    return { messageId: 'card-1' }
  }

  async updateCard(messageId: string, input: DingTalkCardContentInput): Promise<void> {
    if (this.failCards) throw new Error('card API unavailable')
    this.updates.push({
      id: messageId,
      content: input.content,
      ...(input.flowStatus === undefined ? {} : { flowStatus: input.flowStatus }),
    })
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
    const messages: Array<Record<string, unknown>> = []
    port.on('message', message => { messages.push(message as Record<string, unknown>) })
    await port.connect()
    transport.emit(inbound({ replyWebhook: 'https://oapi.dingtalk.com/robot/send?access_token=secret' }))
    expect(messages).toHaveLength(1)
    expect(messages[0]).toMatchObject({
      messageId: 'm1',
      chatId: 'c1',
      chatType: 'p2p',
      senderId: 'u1',
      content: 'hello',
    })
    expect(messages[0]?.raw).not.toHaveProperty('replyWebhook')
    await port.send('c1', { text: 'reply' }, { replyTo: 'm1' })
    expect(transport.sent[0]).toEqual({
      target: { conversationId: 'c1', conversationType: 'single', senderId: 'u1', replyToMessageId: 'm1' },
      text: 'reply',
      markdown: false,
    })
    await port.disconnect()
  })

  it('routes DSH file sends through the transport with inbound sender/robot metadata', async () => {
    const transport = new FakeDingTalkTransport()
    const port = new DingTalkDshPort({
      connectorId: 'dingtalk-owner',
      transport,
      authorization: auth(),
      requireMention: false,
    })
    await port.connect()
    transport.emit(inbound({ robotCode: 'robot-1' }))
    await port.send('c1', { file: { source: Buffer.from('pdf'), fileName: 'report.pdf' } })
    expect(transport.sentFiles).toHaveLength(1)
    expect(transport.sentFiles[0]).toMatchObject({
      target: {
        conversationId: 'c1',
        conversationType: 'single',
        senderId: 'u1',
        robotCode: 'robot-1',
      },
      fileName: 'report.pdf',
    })
    expect(Buffer.from(transport.sentFiles[0]!.bytes).toString()).toBe('pdf')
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

  it('caps the degraded streaming buffer instead of growing without bound', async () => {
    const transport = new FakeDingTalkTransport()
    const port = new DingTalkDshPort({
      connectorId: 'dingtalk-owner',
      transport,
      authorization: auth(),
      requireMention: false,
      streamBufferMaxChars: 5,
    })
    await port.connect()
    await expect(port.stream('c1', {
      markdown: async controller => {
        await controller.append('123')
        await controller.append('456')
      },
    })).rejects.toMatchObject({ code: 'dingtalk_stream_buffer_limit' })
    expect(transport.sent).toEqual([])
    await port.disconnect()
  })

  it('extracts readable text from nested card payloads', () => {
    expect(cardTextFallback({ header: { title: { content: 'Title' } }, body: { text: 'Body' } }))
      .toBe('Title\nBody')
  })


  it('normalizes inbound resources and downloads them with message robotCode', async () => {
    const transport = new FakeDingTalkTransport()
    const downloads: Array<{ fileKey: string; options?: DingTalkResourceDownloadOptions }> = []
    transport.downloadResource = async (fileKey, options) => {
      downloads.push({ fileKey, ...(options === undefined ? {} : { options }) })
      return Buffer.from('downloaded-file')
    }
    const port = new DingTalkDshPort({
      connectorId: 'dingtalk-owner',
      transport,
      authorization: auth(),
      requireMention: false,
      maxInboundDownloadBytes: 64,
    })
    const messages: Array<Record<string, unknown>> = []
    port.on('message', message => { messages.push(message as Record<string, unknown>) })
    await port.connect()
    transport.emit(inbound({
      messageId: 'm-file',
      robotCode: 'robot-1',
      text: '<file key="dc-1" name="project.zip"/>',
      resources: [{ type: 'file', fileKey: 'dc-1', fileName: 'project.zip' }],
    }))
    expect(messages[0]).toMatchObject({
      messageId: 'm-file',
      content: '<file key="dc-1" name="project.zip"/>',
      resources: [{ type: 'file', fileKey: 'dc-1', fileName: 'project.zip' }],
    })
    await expect(port.downloadResource('dc-1', 'file', 'm-file')).resolves.toEqual(Buffer.from('downloaded-file'))
    expect(downloads).toEqual([{
      fileKey: 'dc-1',
      options: { robotCode: 'robot-1', maxBytes: 64 },
    }])
    await port.disconnect()
  })

  it('fails clearly when the DingTalk transport cannot download inbound media', async () => {
    const transport = new FakeDingTalkTransport()
    transport.downloadResource = undefined
    const port = new DingTalkDshPort({
      connectorId: 'dingtalk-owner',
      transport,
      authorization: auth(),
      requireMention: false,
    })
    await port.connect()
    await expect(port.downloadResource('dc-1', 'file', 'm1'))
      .rejects.toMatchObject({ code: 'dingtalk_inbound_download_unavailable' })
    await port.disconnect()
  })
})


describe('DingTalk DSH progressive card streaming', () => {
  it('streams chunks into one AI Card and finalizes it on completion', async () => {
    const transport = new CardFakeDingTalkTransport()
    const port = new DingTalkDshPort({
      connectorId: 'dingtalk-owner',
      transport,
      authorization: auth(),
      requireMention: false,
      cardStreaming: true,
      cardStreamIntervalMs: 10,
      cardMaxContentChars: 8_000,
    })
    await port.connect()
    transport.emit(inbound())
    const result = await port.stream('c1', {
      markdown: async controller => {
        await controller.append('hello ')
        await controller.append('world')
        await new Promise(resolve => setTimeout(resolve, 25))
      },
    })
    expect(result.messageId).toBe('card-1')
    expect(transport.cards).toHaveLength(1)
    expect(transport.updates.length).toBeGreaterThanOrEqual(1)
    expect(transport.updates.some(update =>
      update.flowStatus === '2' && update.content.includes('hello world'))).toBe(true)
    expect(transport.updates.at(-1)).toMatchObject({ flowStatus: '3' })
    expect(transport.updates.at(-1)?.content).toContain('hello world')
    expect(transport.sent).toEqual([])
    await port.disconnect()
  })

  it('clips an oversized card and sends the complete body as one text message', async () => {
    const transport = new CardFakeDingTalkTransport()
    const port = new DingTalkDshPort({
      connectorId: 'dingtalk-owner',
      transport,
      authorization: auth(),
      requireMention: false,
      cardStreaming: true,
      cardStreamIntervalMs: 10,
      cardMaxContentChars: 200,
    })
    await port.connect()
    transport.emit(inbound())
    const body = `HEAD-${'x'.repeat(400)}-TAIL`
    await port.stream('c1', {
      markdown: async controller => {
        await controller.append(body)
      },
    })
    expect(transport.cards).toHaveLength(1)
    expect(transport.cards[0]!.content.length).toBeLessThanOrEqual(200)
    expect(transport.cards[0]!.content).toContain('内容过长')
    expect(transport.sent).toHaveLength(1)
    expect(transport.sent[0]?.text).toBe(body)
    expect(transport.sent[0]?.markdown).toBe(true)
    await port.disconnect()
  })

  it('falls back to the buffered final text when AI Card creation fails', async () => {
    const transport = new CardFakeDingTalkTransport()
    transport.failCards = true
    const port = new DingTalkDshPort({
      connectorId: 'dingtalk-owner',
      transport,
      authorization: auth(),
      requireMention: false,
      cardStreaming: true,
      cardStreamIntervalMs: 10,
    })
    await port.connect()
    transport.emit(inbound())
    await port.stream('c1', {
      markdown: async controller => {
        await controller.append('part-1 ')
        await controller.append('part-2')
      },
    })
    expect(transport.cards).toEqual([])
    expect(transport.updates).toEqual([])
    expect(transport.sent).toHaveLength(1)
    expect(transport.sent[0]).toMatchObject({ text: 'part-1 part-2', markdown: true })
    await port.disconnect()
  })
})
