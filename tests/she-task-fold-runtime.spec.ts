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
import {
  FeishuSheAdapter,
  SheIntegrationRuntime,
  type FeishuRenderPort,
  type SheRuntimeClient,
} from '../src/integrations/she/index.js'
import { MemoryTaskFoldStore } from '../src/integrations/she/task-fold.js'

const baseConfig = {
  enabled: true,
  socketPath: '/tmp/she.sock',
  tokenFile: '/tmp/she.token',
  timeoutMs: 1_000,
}

function health(): GatewayHealth {
  return {
    status: 'ok',
    service: 'she-control-plane',
    version: '0.1.2',
    protocolVersion: GATEWAY_PROTOCOL_VERSION,
    capabilities: makeCapabilitySet(CHANNEL_CAPABILITIES_V1),
    checkedAt: 1,
  }
}

function welcome(): GatewayWelcome {
  return {
    protocolVersion: GATEWAY_PROTOCOL_VERSION,
    serverVersion: '0.1.2',
    capabilities: makeCapabilitySet(CHANNEL_CAPABILITIES_V1),
  }
}

function renderPort() {
  const state = {
    texts: [] as string[],
    cards: [] as object[],
    cardUpdates: [] as { messageId: string; card: object }[],
    files: [] as string[],
    cardSeq: 0,
  }
  const port: FeishuRenderPort = {
    sendText: async (_target, text) => { state.texts.push(text) },
    sendCard: async (_target, cardObject) => {
      state.cards.push(cardObject)
      state.cardSeq += 1
      return { messageId: `card-${String(state.cardSeq)}` }
    },
    updateCard: async (messageId, cardObject) => {
      state.cardUpdates.push({ messageId, card: cardObject })
    },
    sendFile: async (_target, artifact) => {
      state.files.push(artifact.fileName)
      return { messageId: `file-${String(state.files.length)}` }
    },
  }
  return { port, state }
}

function fakeClient(events: readonly GatewayServerEvent[]): SheRuntimeClient {
  return {
    health: async () => health(),
    hello: async () => welcome(),
    command: async command => ({
      accepted: true,
      requestId: command.requestId,
      taskId: 'task-fixture-1',
      topicId: 'topic-fixture-1',
    }),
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

describe('SHE task progress folding runtime', () => {
  it('uses one status card, sends final text once and final artifact once', async () => {
    const fixtures = GATEWAY_V1_FIXTURES.taskEvents
    const events: GatewayServerEvent[] = [
      { type: 'task', event: fixtures[0]! },
      { type: 'task', event: fixtures[1]! },
      { type: 'task', event: fixtures[2]! },
      { type: 'task', event: fixtures[3]! },
      { type: 'task', event: GATEWAY_V1_FIXTURES.artifactEvent },
      { type: 'task', event: GATEWAY_V1_FIXTURES.completedEvent },
      // Replay one event with the same id; fold state must ignore it.
      { type: 'task', event: GATEWAY_V1_FIXTURES.completedEvent },
    ]
    const output = renderPort()
    const adapter = new FeishuSheAdapter({
      version: 'test',
      port: output.port,
      artifactReader: async () => ({ bytes: Buffer.from('report') }),
    })
    const runtime = new SheIntegrationRuntime({
      config: baseConfig,
      adapter,
      createClient: async () => fakeClient(events),
      progressMode: 'collapse',
      taskFoldStore: new MemoryTaskFoldStore(),
      taskFoldThrottleMs: 0,
    })
    await expect(runtime.start()).resolves.toMatchObject({ ok: true, state: 'ready' })
    await runtime.dispatchInbound({
      kind: 'command',
      requestId: 'req-fold',
      actor: { id: 'u1', kind: 'user' },
      conversation: { id: 'c1', kind: 'dm' },
      rawCommand: '/task',
    })
    await waitFor(() => output.state.files.length === 1 && output.state.texts.includes('The final answer is streamed through agent.delta(text).'))
    expect(output.state.cards).toHaveLength(1)
    expect(output.state.cardUpdates.length).toBeGreaterThan(0)
    expect(output.state.texts.filter(text => text === 'The final answer is streamed through agent.delta(text).')).toHaveLength(1)
    expect(output.state.files).toEqual(['report-fixture-1.md'])
    await runtime.stop()
  })

  it('renders approval requests immediately without folding them into the status card', async () => {
    const events: GatewayServerEvent[] = [
      { type: 'task', event: GATEWAY_V1_FIXTURES.taskEvents[0]! },
      { type: 'task', event: GATEWAY_V1_FIXTURES.approvalEvent },
    ]
    const output = renderPort()
    const runtime = new SheIntegrationRuntime({
      config: baseConfig,
      adapter: new FeishuSheAdapter({
        version: 'test',
        port: output.port,
      }),
      createClient: async () => fakeClient(events),
      progressMode: 'collapse',
      taskFoldStore: new MemoryTaskFoldStore(),
      taskFoldThrottleMs: 0,
    })
    await expect(runtime.start()).resolves.toMatchObject({ ok: true, state: 'ready' })
    await runtime.dispatchInbound({
      kind: 'command',
      requestId: 'req-approval',
      actor: { id: 'u1', kind: 'user' },
      conversation: { id: 'c1', kind: 'dm' },
      rawCommand: '/task',
    })
    await waitFor(() => output.state.cards.length >= 2)
    const serialized = JSON.stringify(output.state.cards)
    expect(serialized).toContain('Allow a network request from worker-1')
    await runtime.stop()
  })
})
