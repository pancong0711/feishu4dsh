import { describe, expect, it } from 'vitest'
import {
  CHANNEL_CAPABILITIES_V1,
  GATEWAY_V1_FIXTURES,
  GATEWAY_PROTOCOL_VERSION,
  makeCapabilitySet,
  type GatewayHealth,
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
import { MemoryTaskFoldStore } from '../src/integrations/she/task-fold.js'

class FakeDingTalkTransport implements DingTalkTransport {
  connected = false
  readonly sent: Array<{ target: RenderTarget; text: string; markdown: boolean }> = []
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
  async sendText(target: RenderTarget, text: string, markdown: boolean): Promise<{ messageId: string }> {
    this.sent.push({ target, text, markdown })
    return { messageId: `dt-${String(this.sent.length)}` }
  }
  status() {
    return { connected: this.connected, lastError: null, lastInboundAt: null, reconnecting: false }
  }
}

function health(): GatewayHealth {
  return {
    status: 'ok', service: 'she-control-plane', version: '0.3.66',
    protocolVersion: GATEWAY_PROTOCOL_VERSION,
    capabilities: makeCapabilitySet(CHANNEL_CAPABILITIES_V1), checkedAt: 1,
  }
}

function welcome(): GatewayWelcome {
  return {
    protocolVersion: GATEWAY_PROTOCOL_VERSION,
    serverVersion: '0.3.66',
    capabilities: makeCapabilitySet(CHANNEL_CAPABILITIES_V1),
  }
}

function config(): DingTalkGatewayConfig {
  return {
    connector: 'dingtalk4dsh',
    connectorId: 'dingtalk-fold',
    instanceLabel: 'DingTalk Fold',
    dingtalk: {
      clientId: 'client-id',
      clientSecret: ['client', 'secret'].join('-'),
      requireMention: false,
      senderAllowlist: [],
      conversationAllowlist: [],
    },
    she: {
      enabled: true,
      socketPath: '/tmp/she.sock',
      tokenFile: '/tmp/she.token',
      timeoutMs: 1_000,
    },
    cursorFile: '/tmp/dingtalk-fold/she-events.cursor',
    taskStateDir: '/tmp/dingtalk-fold/tasks',
    progressMode: 'collapse',
    progressHistoryLimit: 50,
    progressThrottleMs: 0,
  }
}

function fakeClient(events: readonly GatewayServerEvent[]): SheRuntimeClient {
  return {
    health: async () => health(),
    hello: async () => welcome(),
    message: async message => ({
      accepted: true,
      requestId: message.requestId,
      taskId: 'task-fixture-1',
      topicId: 'topic-fixture-1',
    }),
    command: async command => ({ accepted: true, requestId: command.requestId }),
    interaction: async input => ({ accepted: true, interactionId: input.interactionId }),
    async *events(options): AsyncIterable<GatewayServerEvent> {
      for (const event of events) {
        if (options.signal?.aborted) return
        yield event
      }
      await new Promise<void>(resolve => {
        if (options.signal?.aborted) resolve()
        else options.signal?.addEventListener('abort', () => resolve(), { once: true })
      })
    },
    snapshot: async (): Promise<GatewaySnapshot> => GATEWAY_V1_FIXTURES.snapshot,
    close: async () => undefined,
  }
}

async function waitFor(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const started = Date.now()
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timeout')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

describe('DingTalk task progress folding', () => {
  it('sends only one terminal status summary and one final text for a completed task', async () => {
    const events: GatewayServerEvent[] = [
      { type: 'task', event: GATEWAY_V1_FIXTURES.taskEvents[0]! },
      { type: 'task', event: GATEWAY_V1_FIXTURES.taskEvents[1]! },
      { type: 'task', event: GATEWAY_V1_FIXTURES.taskEvents[2]! },
      { type: 'task', event: GATEWAY_V1_FIXTURES.completedEvent },
    ]
    const transport = new FakeDingTalkTransport()
    const gateway = new DingTalkSheGateway({
      config: config(),
      version: 'test',
      report: () => undefined,
      transport,
      createClient: async () => fakeClient(events),
      taskFoldStore: new MemoryTaskFoldStore(),
    })
    await expect(gateway.start()).resolves.toMatchObject({ ok: true, state: 'ready' })
    transport.emit({
      messageId: 'msg-1',
      conversationId: 'cid-1',
      conversationType: 'single',
      senderId: 'staff-1',
      text: 'hello',
      mentionedBot: true,
    })
    await waitFor(() => transport.sent.some(item => item.text.includes('任务编号 #1.1'))
      && transport.sent.some(item => item.text.startsWith('任务已完成 · 任务编号 #? · task task-fixture-1 · 未命名任务\n')))
    const statusMessages = transport.sent.filter(item => item.text.includes('任务编号 #1.1'))
    expect(statusMessages).toHaveLength(1)
    expect(statusMessages[0]?.text).toContain('已完成')
    const finalMessages = transport.sent.filter(item => item.text.startsWith('任务已完成 · 任务编号 #? · task task-fixture-1 · 未命名任务\n'))
    expect(finalMessages).toHaveLength(1)
    expect(finalMessages[0]?.text).toContain('The final answer is streamed through agent.delta(text).')
    expect(transport.sent.some(item => item.text.includes('Executing'))).toBe(false)
    await gateway.stop()
  })

  it('suppresses Worker standalone final text in the default summary-only mode and shows full identity on status text', async () => {
    const identity = {
      title: '迁移脚本',
      seq: 7,
      parentTaskId: 'task-root-1',
      rootTaskId: 'task-root-1',
      sourceAgentId: 'worker-1',
      sourceAgentRole: 'worker' as const,
    }
    const events: GatewayServerEvent[] = [
      { type: 'task', event: { ...GATEWAY_V1_FIXTURES.taskEvents[0]!, ...identity } },
      { type: 'task', event: { ...GATEWAY_V1_FIXTURES.taskEvents[2]!, ...identity } },
      { type: 'task', event: { ...GATEWAY_V1_FIXTURES.completedEvent, ...identity } },
    ]
    const transport = new FakeDingTalkTransport()
    const gateway = new DingTalkSheGateway({
      config: config(),
      version: 'test',
      report: () => undefined,
      transport,
      createClient: async () => fakeClient(events),
      taskFoldStore: new MemoryTaskFoldStore(),
    })
    await expect(gateway.start()).resolves.toMatchObject({ ok: true, state: 'ready' })
    transport.emit({
      messageId: 'msg-worker',
      conversationId: 'cid-worker',
      conversationType: 'single',
      senderId: 'staff-1',
      text: 'hello worker',
      mentionedBot: true,
    })
    await waitFor(() => transport.sent.some(item => item.text.includes('任务编号 #7')))
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(transport.sent.some(item => item.text.includes('task task-fixture-1'))).toBe(true)
    expect(transport.sent.some(item => item.text.includes('迁移脚本'))).toBe(true)
    expect(transport.sent.some(item => item.text.startsWith('任务已完成 · '))).toBe(false)
    expect(transport.sent.some(item => item.text.includes('The final answer is streamed through agent.delta(text).'))).toBe(false)
    await gateway.stop()
  })
})
