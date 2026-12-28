import { createServer, type ServerResponse } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CHANNEL_CAPABILITIES_V1,
  makeCapabilitySet,
  type GatewayHealth,
  type GatewayMessageEvent,
  type GatewayServerEvent,
  type GatewayWelcome,
  type RenderTarget,
} from '@she/protocol'
import {
  DingTalkSheGateway,
  type DingTalkInboundMessage,
  type DingTalkTransport,
} from '../src/platforms/dingtalk/index.js'
import type { DingTalkGatewayConfig } from '../src/platforms/dingtalk/index.js'

class FakeDingTalkTransport implements DingTalkTransport {
  connected = false
  sent: Array<{ target: { conversationId: string; replyToMessageId?: string }; text: string; markdown: boolean }> = []
  private handler: ((message: DingTalkInboundMessage) => void) | undefined

  async start(onMessage: (message: DingTalkInboundMessage) => void): Promise<void> {
    this.connected = true
    this.handler = onMessage
  }
  async stop(): Promise<void> {
    this.connected = false
    this.handler = undefined
  }
  emit(message: DingTalkInboundMessage): void {
    this.handler?.(message)
  }
  async sendText(target: { conversationId: string; replyToMessageId?: string }, text: string, markdown: boolean) {
    this.sent.push({ target, text, markdown })
    return { messageId: `dt-${String(this.sent.length)}` }
  }
  status() {
    return { connected: this.connected, lastError: null, lastInboundAt: null, reconnecting: false }
  }
}

const health = (): GatewayHealth => ({
  status: 'ok',
  service: 'she-control-plane',
  version: '0.3.1',
  protocolVersion: 'gateway.v1',
  capabilities: makeCapabilitySet(CHANNEL_CAPABILITIES_V1),
  checkedAt: 1,
})
const welcome = (): GatewayWelcome => ({
  protocolVersion: 'gateway.v1',
  serverVersion: '0.3.1',
  capabilities: makeCapabilitySet(CHANNEL_CAPABILITIES_V1),
})

function config(socketPath: string, cursorFile: string): DingTalkGatewayConfig {
  return {
    connector: 'dingtalk4dsh',
    dingtalk: {
      clientId: 'id',
      clientSecret: 'secret',
      requireMention: false,
      senderAllowlist: [],
      conversationAllowlist: [],
    },
    she: { enabled: true, socketPath, tokenFile: join(tmpdir(), 'missing-she-token'), timeoutMs: 2_000 },
    cursorFile,
  }
}

async function waitFor(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const startedAt = Date.now()
  while (!check()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error('waitFor timeout')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

describe('DingTalk → SHE gateway over real Unix socket client', () => {
  const cleanup: Array<() => Promise<void> | void> = []
  afterEach(async () => {
    for (const item of cleanup.splice(0).reverse()) await item()
  })

  it('runs a text message through @she/client and renders the SHE event back to the DingTalk transport', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dingtalk-she-uds-'))
    cleanup.push(() => rm(dir, { recursive: true, force: true }))
    const socketPath = join(dir, 'control.sock')
    let eventResponse: ServerResponse | undefined
    let resolveEventReady: (() => void) | undefined
    const eventReady = new Promise<void>(resolve => { resolveEventReady = resolve })
    let received: GatewayMessageEvent | undefined
    let receivedTarget: RenderTarget | undefined

    const server = createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on('data', chunk => chunks.push(Buffer.from(chunk)))
      request.on('end', () => {
        const bodyText = Buffer.concat(chunks).toString('utf8')
        if (request.method === 'GET' && request.url === '/v1/health') {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify(health()))
          return
        }
        if (request.method === 'POST' && request.url === '/v1/hello') {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify(welcome()))
          return
        }
        if (request.method === 'POST' && request.url === '/v1/messages') {
          const envelope = JSON.parse(bodyText) as { message: GatewayMessageEvent }
          received = envelope.message
          receivedTarget = {
            conversation: envelope.message.conversation,
            ...(envelope.message.replyTo === undefined ? {} : { replyTo: envelope.message.replyTo }),
          }
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({
            ok: true,
            value: {
              accepted: true,
              requestId: envelope.message.requestId,
              taskId: 'task-dingtalk-1',
              topicId: 'topic-dingtalk-1',
            },
          }))
          const event: GatewayServerEvent = {
            type: 'render',
            target: receivedTarget,
            render: {
              kind: 'text',
              renderId: 'render-dingtalk-1',
              sequence: 1,
              format: 'markdown',
              text: 'SHE reply to DingTalk',
            },
          }
          eventResponse?.write(`${JSON.stringify(event)}\n`)
          return
        }
        if (request.method === 'GET' && request.url?.startsWith('/v1/events')) {
          response.writeHead(200, { 'content-type': 'application/x-ndjson', connection: 'keep-alive' })
          eventResponse = response
          resolveEventReady?.()
          return
        }
        response.writeHead(404, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, error: { code: 'not_found', message: 'not found', retryable: false } }))
      })
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(socketPath, () => resolve())
    })
    cleanup.push(() => new Promise<void>(resolve => server.close(() => resolve())))

    const transport = new FakeDingTalkTransport()
    const gateway = new DingTalkSheGateway({
      config: config(socketPath, join(dir, 'cursor')),
      version: 'test',
      report: () => undefined,
      transport,
    })
    const started = await gateway.start()
    expect(started.ok).toBe(true)
    await eventReady

    transport.emit({
      messageId: 'dt-msg-1',
      conversationId: 'cid-1',
      conversationType: 'group',
      senderId: 'staff-1',
      text: 'hello from DingTalk',
      mentionedBot: true,
    })
    await waitFor(() => received !== undefined)
    await waitFor(() => transport.sent.some(item => item.text === 'SHE reply to DingTalk'))
    expect(received).toMatchObject({
      kind: 'message',
      text: 'hello from DingTalk',
      conversation: { id: 'dingtalk:cid-1', kind: 'group' },
    })
    expect(receivedTarget).toBeDefined()
    const reply = transport.sent.find(item => item.text === 'SHE reply to DingTalk')
    expect(reply).toMatchObject({
      target: { conversationId: 'cid-1', replyToMessageId: 'dt-msg-1' },
      text: 'SHE reply to DingTalk',
      markdown: true,
    })
    expect(transport.sent.some(item => item.text.includes('消息已抵达'))).toBe(true)
    await gateway.stop()
    eventResponse?.end()
  })
})
