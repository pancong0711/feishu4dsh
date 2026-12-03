import { describe, expect, it } from 'vitest'
import {
  CHANNEL_CAPABILITIES_V1,
  GATEWAY_PROTOCOL_VERSION,
  GATEWAY_V1_FIXTURES,
  makeCapabilitySet,
  type GatewayHealth,
  type GatewayInteractionResponse,
  type GatewayMessageEvent,
  type GatewayServerEvent,
  type GatewaySnapshot,
  type GatewayWelcome,
} from '@she/protocol'
import type { FeishuPort, SendInput } from '../src/adapter.js'
import { resolveAuthorization } from '../src/acl.js'
import type { FeishuChannelCore } from '../src/channel/index.js'
import type { SheGatewayConfig } from '../src/gateway/config.js'
import { SheGateway } from '../src/gateway/she-gateway.js'
import type { SheRuntimeClient } from '../src/integrations/she/index.js'

interface SentRecord {
  readonly to: string
  readonly input: SendInput
  readonly options?: unknown
}

class FakeFeishuPort {
  readonly sent: SentRecord[] = []
  readonly updates: Array<{ messageId: string; card: object }> = []
  readonly listeners = new Map<string, Array<(...args: unknown[]) => void>>()
  connected = false

  async connect(): Promise<void> { this.connected = true }
  async disconnect(): Promise<void> { this.connected = false }
  get botIdentity(): undefined { return undefined }
  on(name: string, handler: (...args: unknown[]) => void): () => void {
    const list = this.listeners.get(name) ?? []
    list.push(handler)
    this.listeners.set(name, list)
    return () => {
      this.listeners.set(name, (this.listeners.get(name) ?? []).filter(item => item !== handler))
    }
  }
  async send(to: string, input: SendInput, options?: unknown) {
    this.sent.push({ to, input, options })
    return { messageId: `msg-${String(this.sent.length)}`, createTime: Date.now() }
  }
  async updateCard(messageId: string, card: object): Promise<void> {
    this.updates.push({ messageId, card })
  }
  emit(name: string, payload: unknown): void {
    for (const handler of this.listeners.get(name) ?? []) handler(payload)
  }
}

function health(): GatewayHealth {
  return {
    status: 'ok',
    service: 'she-control-plane',
    version: '0.3.1',
    protocolVersion: GATEWAY_PROTOCOL_VERSION,
    capabilities: makeCapabilitySet(CHANNEL_CAPABILITIES_V1),
    checkedAt: 1,
  }
}

function welcome(): GatewayWelcome {
  return {
    protocolVersion: GATEWAY_PROTOCOL_VERSION,
    serverVersion: '0.3.1',
    capabilities: makeCapabilitySet(CHANNEL_CAPABILITIES_V1),
  }
}

function fakeClient() {
  const messages: GatewayMessageEvent[] = []
  const commands: string[] = []
  const interactions: GatewayInteractionResponse[] = []
  let closed = false
  const client: SheRuntimeClient = {
    health: async () => health(),
    hello: async () => welcome(),
    message: async message => {
      messages.push(message)
      return { accepted: true, requestId: message.requestId, taskId: 'task-message', topicId: 'topic-message' }
    },
    command: async command => {
      commands.push(command.rawCommand)
      return {
        accepted: true,
        requestId: command.requestId,
        taskId: 'task-1',
        topicId: 'topic-1',
        commandResult: { renderIntents: [GATEWAY_V1_FIXTURES.renderIntents[0]!] },
      }
    },
    interaction: async interaction => {
      interactions.push(interaction)
      return {
        accepted: true,
        interactionId: interaction.interactionId,
        commandResult: { renderIntents: [GATEWAY_V1_FIXTURES.renderIntents[0]!] },
      }
    },
    async *events(options): AsyncIterable<GatewayServerEvent> {
      await new Promise<void>(resolve => {
        if (options.signal?.aborted) resolve()
        else options.signal?.addEventListener('abort', () => resolve(), { once: true })
      })
    },
    snapshot: async (): Promise<GatewaySnapshot> => GATEWAY_V1_FIXTURES.snapshot,
    downloadArtifact: async () => ({ bytes: Buffer.from('report') }),
    close: async () => { closed = true },
  }
  return {
    client,
    messages,
    commands,
    interactions,
    get closed() { return closed },
  }
}

function config(): SheGatewayConfig {
  return {
    backend: 'she',
    connectorId: 'feishu-test',
    instanceLabel: 'Test Feishu bot',
    feishu: {
      appId: 'cli_test',
      appSecret: 'secret',
      domain: 'feishu',
      connectionMode: 'websocket',
      webhookPort: 3081,
      requireMention: false,
      senderAllowlist: [],
      groupAllowlist: [],
      approvers: [],
      locale: 'zh-CN',
      maxSendFileBytes: 20 * 1024 * 1024,
      approvalTimeoutMs: 10_000,
    },
    she: {
      enabled: true,
      socketPath: '/tmp/she-control.sock',
      tokenFile: '/tmp/she-token',
      timeoutMs: 1_000,
    },
    cursorFile: '/tmp/she-cursor',
  }
}

function message(text: string): Record<string, unknown> {
  return {
    messageId: `om_${Math.random().toString(36).slice(2, 8)}`,
    chatId: 'oc_chat',
    chatType: 'group',
    senderId: 'ou_user',
    senderName: 'User',
    content: text,
    rawContentType: 'text',
    resources: [],
    mentions: [],
    mentionAll: false,
    mentionedBot: true,
    createTime: Date.now(),
    threadId: 'omt_thread',
  }
}

async function waitFor(check: () => boolean, timeoutMs = 1_000): Promise<void> {
  const startedAt = Date.now()
  while (!check()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error('waitFor timeout')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

function gatewayFor(client: SheRuntimeClient) {
  const feishu = new FakeFeishuPort()
  const core = {
    port: feishu as unknown as FeishuPort,
    authorization: resolveAuthorization({ senderAllowlist: [], groupAllowlist: [], approvers: [] }),
  } satisfies FeishuChannelCore
  const gateway = new SheGateway({
    config: config(),
    version: 'test',
    report: () => undefined,
    core,
    createClient: async () => client,
  })
  return { feishu, gateway }
}

async function startGateway() {
  const she = fakeClient()
  const { feishu, gateway } = gatewayFor(she.client)
  const started = await gateway.start()
  expect(started.ok).toBe(true)
  return { feishu, she, gateway }
}

describe('standalone feishu4dsh → SHE gateway', () => {
  it('forwards an ordinary message without requiring /she', async () => {
    const { feishu, she, gateway } = await startGateway()
    feishu.emit('message', message('hello SHE'))
    await waitFor(() => she.messages.length === 1)
    expect(she.messages[0]).toMatchObject({
      kind: 'message',
      text: 'hello SHE',
      actor: { id: 'ou_user', kind: 'user' },
      conversation: { id: 'oc_chat:omt_thread', kind: 'thread', parentId: 'oc_chat' },
      connectorId: 'feishu-test',
      channel: 'feishu',
      eventType: 'message',
      capabilities: expect.arrayContaining(['text.inbound', 'text.outbound']),
      extensions: { connector: { connectorId: 'feishu-test', channel: 'feishu' } },
    })
    await gateway.stop()
  })

  it('passes slash input through as an opaque command and renders the result', async () => {
    const { feishu, she, gateway } = await startGateway()
    feishu.emit('message', message('/agent opencode'))
    await waitFor(() => she.commands.length === 1)
    expect(she.commands).toEqual(['/agent opencode'])
    await waitFor(() => feishu.sent.length > 0)
    expect(feishu.sent[0]?.input).toEqual({ markdown: 'SHE is healthy.' })
    await gateway.stop()
  })

  it('forwards card/form interactions with the original conversation', async () => {
    const { feishu, she, gateway } = await startGateway()
    feishu.emit('message', message('register chat'))
    await waitFor(() => she.messages.length === 1)
    feishu.emit('cardAction', {
      messageId: 'om_card',
      chatId: 'oc_chat',
      operator: { openId: 'ou_user', name: 'User' },
      action: {
        value: {
          she: {
            interactionId: 'int-form',
            actionId: 'submit',
            fields: [{ id: 'notes', name: 'f0', type: 'text' }],
          },
        },
        tag: 'button',
      },
      raw: { action: { form_value: { f0: 'hello' } } },
    })
    await waitFor(() => she.interactions.length === 1)
    expect(she.interactions[0]).toMatchObject({
      interactionId: 'int-form',
      values: { notes: 'hello' },
      conversation: { id: 'oc_chat', kind: 'group' },
    })
    await gateway.stop()
  })

  it('reports health and closes cleanly', async () => {
    const { gateway, she } = await startGateway()
    expect(gateway.health()).toMatchObject({
      schema: 1,
      ok: true,
      connector: 'feishu4dsh',
      channel: 'feishu',
      displayName: 'Feishu/Lark',
      version: 'test',
      process: { state: 'running' },
      transport: { connected: true, lastInboundAt: null },
      she: { reachable: true, connected: true, state: 'ready', protocolVersion: 'gateway.v1', serverVersion: '0.3.1' },
      connectorId: 'feishu-test',
      connectorInfo: { id: 'feishu-test', channel: 'feishu', version: 'test' },
      platform: { connected: true, reconnecting: false },
      reconnecting: false,
      backend: 'she',
      feishuConnected: true,
      sheState: 'ready',
      sheVersion: '0.3.1',
    })
    await gateway.stop()
    expect(gateway.health().ok).toBe(false)
    expect(she.closed).toBe(true)
  })

  it('reports transport disconnected before start and no secrets in status', async () => {
    const she = fakeClient()
    const { gateway } = gatewayFor(she.client)
    const status = gateway.status()
    expect(status).toMatchObject({
      ok: false,
      process: { state: 'stopped' },
      transport: { connected: false },
      she: { reachable: false, state: 'stopped' },
    })
    expect(JSON.stringify(status)).not.toContain('secret')
  })

  it('reports SHE protocol incompatibility without claiming ready', async () => {
    const she = fakeClient()
    const incompatible: SheRuntimeClient = {
      ...she.client,
      hello: async () => ({ ...welcome(), protocolVersion: 'gateway.v2' as 'gateway.v1' }),
    }
    const { gateway } = gatewayFor(incompatible)
    const started = await gateway.start()
    expect(started.ok).toBe(false)
    const status = gateway.status()
    expect(status.ok).toBe(false)
    expect(status.she.state).toBe('unavailable')
    expect(status.she.lastError).toMatchObject({ code: 'protocol_mismatch' })
    await gateway.stop()
  })

  it('drops readiness while Feishu is reconnecting and recovers afterwards', async () => {
    const { feishu, gateway } = await startGateway()
    feishu.emit('reconnecting')
    expect(gateway.status()).toMatchObject({
      ok: false,
      transport: { connected: false, reconnecting: true },
    })
    feishu.emit('reconnected')
    expect(gateway.status()).toMatchObject({
      ok: true,
      transport: { connected: true, reconnecting: false },
    })
    await gateway.stop()
  })

  it('reports missing SHE capabilities as not ready', async () => {
    const she = fakeClient()
    const limited: SheRuntimeClient = {
      ...she.client,
      hello: async () => ({
        ...welcome(),
        capabilities: makeCapabilitySet(['text.inbound']),
      }),
    }
    const { gateway } = gatewayFor(limited)
    const started = await gateway.start()
    expect(started.ok).toBe(true)
    expect(gateway.status()).toMatchObject({
      ok: false,
      she: { lastError: { code: 'she_capability_missing', retryable: false } },
    })
    await gateway.stop()
  })
})
