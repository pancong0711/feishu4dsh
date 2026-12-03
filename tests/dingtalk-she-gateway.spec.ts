import { describe, expect, it } from 'vitest'
import {
  CHANNEL_CAPABILITIES_V1,
  GATEWAY_V1_FIXTURES,
  makeCapabilitySet,
  type GatewayCommandInvocation,
  type GatewayHealth,
  type GatewayMessageEvent,
  type GatewayServerEvent,
  type GatewaySnapshot,
  type GatewayWelcome,
  type RenderTarget,
} from '@she/protocol'
import type { SheRuntimeClient } from '../src/integrations/she/index.js'
import {
  DingTalkSheGateway,
  type DingTalkInboundMessage,
  type DingTalkTransport,
} from '../src/platforms/dingtalk/index.js'
import type { DingTalkGatewayConfig } from '../src/platforms/dingtalk/index.js'

class FakeDingTalkTransport implements DingTalkTransport {
  connected = false
  startCalls = 0
  sent: Array<{ target: RenderTarget; text: string; markdown: boolean }> = []
  private handler: ((message: DingTalkInboundMessage) => void) | undefined

  async start(onMessage: (message: DingTalkInboundMessage) => void): Promise<void> {
    this.startCalls += 1
    this.handler = onMessage
    this.connected = true
  }

  async stop(): Promise<void> {
    this.connected = false
    this.handler = undefined
  }

  emit(message: DingTalkInboundMessage): void {
    this.handler?.(message)
  }

  async sendText(target: RenderTarget, text: string, markdown: boolean): Promise<{ messageId: string }> {
    this.sent.push({ target, text, markdown })
    return { messageId: `dt-${String(this.sent.length)}` }
  }

  status() {
    return {
      connected: this.connected,
      lastError: null,
      lastInboundAt: null,
      reconnecting: false,
    }
  }
}

function health(): GatewayHealth {
  return {
    status: 'ok',
    service: 'she-control-plane',
    version: '0.3.1',
    protocolVersion: 'gateway.v1',
    capabilities: makeCapabilitySet(CHANNEL_CAPABILITIES_V1),
    checkedAt: 1,
  }
}

function welcome(): GatewayWelcome {
  return {
    protocolVersion: 'gateway.v1',
    serverVersion: '0.3.1',
    capabilities: makeCapabilitySet(CHANNEL_CAPABILITIES_V1),
  }
}

function fakeClient() {
  const messages: GatewayMessageEvent[] = []
  const commands: GatewayCommandInvocation[] = []
  const client: SheRuntimeClient = {
    health: async () => health(),
    hello: async () => welcome(),
    message: async message => {
      messages.push(message)
      return { accepted: true, requestId: message.requestId, taskId: 'task-1', topicId: 'topic-1' }
    },
    command: async command => {
      commands.push(command)
      return {
        accepted: true,
        requestId: command.requestId,
        taskId: 'task-1',
        topicId: 'topic-1',
        commandResult: {
          renderIntents: [{
            kind: 'text',
            renderId: 'cmd:1',
            sequence: 1,
            format: 'markdown',
            text: 'SHE help',
          }],
        },
      }
    },
    interaction: async interaction => ({ accepted: true, interactionId: interaction.interactionId }),
    events: async function* (options): AsyncIterable<GatewayServerEvent> {
      await new Promise<void>(resolve => {
        if (options.signal?.aborted) resolve()
        else options.signal?.addEventListener('abort', () => resolve(), { once: true })
      })
    },
    snapshot: async (): Promise<GatewaySnapshot> => GATEWAY_V1_FIXTURES.snapshot,
    close: async () => undefined,
  }
  return { client, messages, commands }
}

function config(overrides: Partial<DingTalkGatewayConfig['dingtalk']> = {}): DingTalkGatewayConfig {
  return {
    connector: 'dingtalk4dsh',
    connectorId: 'dingtalk-test',
    instanceLabel: 'Test DingTalk bot',
    dingtalk: {
      clientId: 'id',
      clientSecret: 'secret',
      requireMention: true,
      senderAllowlist: [],
      conversationAllowlist: [],
      ...overrides,
    },
    she: {
      enabled: true,
      socketPath: '/tmp/she.sock',
      tokenFile: '/tmp/she.token',
      timeoutMs: 1_000,
    },
    cursorFile: '/tmp/dingtalk-cursor',
  }
}

function message(overrides: Partial<DingTalkInboundMessage> = {}): DingTalkInboundMessage {
  return {
    messageId: 'msg-1',
    conversationId: 'cid-1',
    conversationType: 'group',
    senderId: 'staff-1',
    text: 'hello SHE',
    mentionedBot: true,
    ...overrides,
  }
}

async function waitFor(check: () => boolean, timeoutMs = 1_000): Promise<void> {
  const startedAt = Date.now()
  while (!check()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error('waitFor timeout')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

async function startGateway(overrides: Partial<DingTalkGatewayConfig['dingtalk']> = {}) {
  const transport = new FakeDingTalkTransport()
  const she = fakeClient()
  const gateway = new DingTalkSheGateway({
    config: config(overrides),
    version: 'test',
    report: () => undefined,
    transport,
    createClient: async () => she.client,
  })
  const started = await gateway.start()
  expect(started.ok).toBe(true)
  return { transport, she, gateway }
}

describe('DingTalk SHE gateway', () => {
  it('forwards ordinary messages without /she and exposes structured health', async () => {
    const { transport, she, gateway } = await startGateway()
    transport.emit(message())
    await waitFor(() => she.messages.length === 1)
    expect(she.messages[0]).toMatchObject({
      kind: 'message',
      text: 'hello SHE',
      conversation: { id: 'dingtalk:cid-1', kind: 'group' },
      connectorId: 'dingtalk-test',
      channel: 'dingtalk',
      eventType: 'message',
      capabilities: expect.arrayContaining(['text.inbound', 'text.outbound']),
      extensions: { connector: { connectorId: 'dingtalk-test', channel: 'dingtalk' } },
    })
    expect(gateway.health()).toMatchObject({
      schema: 1,
      ok: true,
      connector: 'dingtalk4dsh',
      channel: 'dingtalk',
      displayName: 'DingTalk',
      version: 'test',
      process: { state: 'running' },
      transport: { connected: true },
      connectorId: 'dingtalk-test',
      connectorInfo: { id: 'dingtalk-test', channel: 'dingtalk', version: 'test' },
      platform: { connected: true, reconnecting: false },
      reconnecting: false,
      she: { reachable: true, connected: true, state: 'ready', serverVersion: '0.3.1' },
    })
    await gateway.stop()
    expect(gateway.health().ok).toBe(false)
  })

  it('passes slash commands through and renders text results to DingTalk', async () => {
    const { transport, she, gateway } = await startGateway()
    transport.emit(message({ messageId: 'msg-2', text: '/help' }))
    await waitFor(() => she.commands.length === 1)
    await waitFor(() => transport.sent.length === 1)
    expect(she.commands[0]?.rawCommand).toBe('/help')
    expect(transport.sent[0]).toMatchObject({ text: 'SHE help', markdown: true })
    await gateway.stop()
  })

  it('enforces group mention and sender/conversation allowlists', async () => {
    const { transport, she, gateway } = await startGateway({ senderAllowlist: ['staff-1'] })
    transport.emit(message({ mentionedBot: false }))
    transport.emit(message({ messageId: 'msg-3', senderId: 'staff-2' }))
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(she.messages).toHaveLength(0)
    await gateway.stop()
  })
})
