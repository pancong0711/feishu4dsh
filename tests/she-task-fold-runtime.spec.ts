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
    fileCaptions: [] as string[],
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
    sendFile: async (_target, artifact, _bytes, caption) => {
      state.files.push(artifact.fileName)
      state.fileCaptions.push(caption ?? '')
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
    await waitFor(() => output.state.files.length === 1
      && output.state.texts.some(text => text.startsWith('任务已完成 · 任务编号 #? · task task-fixture-1 · 未命名任务\n')))
    expect(output.state.cards).toHaveLength(1)
    expect(output.state.cardUpdates.length).toBeGreaterThan(0)
    const finalTexts = output.state.texts.filter(text => text.startsWith('任务已完成 · '))
    expect(finalTexts).toHaveLength(1)
    expect(finalTexts[0]).toContain('The final answer is streamed through agent.delta(text).')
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

describe('SHE task terminal envelope and Worker visibility (E1/E2)', () => {
  function taskEventWith(base: Record<string, unknown>, extra: Record<string, unknown>): GatewayServerEvent {
    return { type: 'task', event: { ...base, ...extra } as never }
  }

  function terminalEvents(overrides: {
    readonly title?: string
    readonly seq?: number
    readonly parentTaskId?: string
    readonly rootTaskId?: string
    readonly sourceAgentId?: string
    readonly sourceAgentRole?: 'coordinator' | 'worker'
    readonly completed?: Record<string, unknown>
  } = {}): GatewayServerEvent[] {
    const identity = {
      ...(overrides.title === undefined ? {} : { title: overrides.title }),
      ...(overrides.seq === undefined ? {} : { seq: overrides.seq }),
      ...(overrides.parentTaskId === undefined ? {} : { parentTaskId: overrides.parentTaskId }),
      ...(overrides.rootTaskId === undefined ? {} : { rootTaskId: overrides.rootTaskId }),
      ...(overrides.sourceAgentId === undefined ? {} : { sourceAgentId: overrides.sourceAgentId }),
      ...(overrides.sourceAgentRole === undefined ? {} : { sourceAgentRole: overrides.sourceAgentRole }),
    }
    return [
      taskEventWith(GATEWAY_V1_FIXTURES.taskEvents[0]!, { ...identity, eventId: 'evt-accepted-identity', sequence: 1 }),
      taskEventWith(GATEWAY_V1_FIXTURES.taskEvents[2]!, { ...identity, eventId: 'evt-delta-identity', sequence: 2 }),
      taskEventWith(GATEWAY_V1_FIXTURES.completedEvent, {
        ...identity,
        eventId: 'evt-completed-identity',
        sequence: 3,
        ...(overrides.completed ?? {}),
      }),
    ]
  }

  it('renders the canonical completed header, complete taskId card and misses title fallback', async () => {
    const output = renderPort()
    const runtime = new SheIntegrationRuntime({
      config: baseConfig,
      adapter: new FeishuSheAdapter({ version: 'test', port: output.port }),
      createClient: async () => fakeClient(terminalEvents({ title: '迁移脚本', seq: 7 })),
      progressMode: 'collapse',
      taskFoldStore: new MemoryTaskFoldStore(),
      taskFoldThrottleMs: 0,
    })
    await runtime.start()
    await runtime.dispatchInbound({
      kind: 'command', requestId: 'req-terminal', actor: { id: 'u1', kind: 'user' },
      conversation: { id: 'c1', kind: 'dm' }, rawCommand: '/task',
    })
    const expectedHeader = '任务已完成 · 任务编号 #7 · task task-fixture-1 · 迁移脚本'
    await waitFor(() => output.state.texts.some(text => text.startsWith(`${expectedHeader}\n`)))
    const finalTexts = output.state.texts.filter(text => text.startsWith('任务已完成 · '))
    expect(finalTexts).toHaveLength(1)
    expect(finalTexts[0]).toBe(`${expectedHeader}\nThe final answer is streamed through agent.delta(text).`)
    const cardJson = JSON.stringify(output.state.cards)
    expect(cardJson).toContain('任务编号 #7 · 迁移脚本 ·')
    expect(cardJson).toContain("**task：**`task-fixture-1`")
    await runtime.stop()
  })

  it('prefers the host terminalEnvelope and never duplicates an existing canonical header', async () => {
    const envelope = {
      taskId: 'task-fixture-1',
      status: 'succeeded',
      statusLabel: '任务已完成',
      headline: '任务已完成 · 任务编号 #42 · task task-fixture-1 · 宿主信封标题',
      title: '宿主信封标题',
      seq: 42,
    }
    const output = renderPort()
    const events = [
      taskEventWith(GATEWAY_V1_FIXTURES.taskEvents[0]!, { title: '迁移脚本', seq: 7, eventId: 'e1', sequence: 1 }),
      {
        type: 'task',
        event: {
          ...GATEWAY_V1_FIXTURES.taskEvents[2]!,
          eventId: 'e2',
          sequence: 2,
          text: `${envelope.headline}\n正文内容`,
        },
      } as GatewayServerEvent,
      {
        type: 'task',
        event: {
          ...GATEWAY_V1_FIXTURES.completedEvent,
          eventId: 'e3',
          sequence: 3,
          terminalEnvelope: envelope,
        },
      } as GatewayServerEvent,
    ]
    const runtime = new SheIntegrationRuntime({
      config: baseConfig,
      adapter: new FeishuSheAdapter({ version: 'test', port: output.port }),
      createClient: async () => fakeClient(events),
      progressMode: 'collapse',
      taskFoldStore: new MemoryTaskFoldStore(),
      taskFoldThrottleMs: 0,
    })
    await runtime.start()
    await runtime.dispatchInbound({
      kind: 'command', requestId: 'req-envelope', actor: { id: 'u1', kind: 'user' },
      conversation: { id: 'c1', kind: 'dm' }, rawCommand: '/task',
    })
    await waitFor(() => output.state.texts.some(text => text.includes('宿主信封标题')))
    const finalTexts = output.state.texts.filter(text => text.includes('宿主信封标题'))
    expect(finalTexts).toHaveLength(1)
    expect(finalTexts[0]).toBe(`${envelope.headline}\n正文内容`)
    expect(finalTexts[0]!.split(envelope.headline).length - 1).toBe(1)
    await runtime.stop()
  })

  it.each([
    ['failed', '任务失败', 'failed', true],
    ['cancelled', '任务已取消', 'cancelled', true],
    ['interrupted', '任务已中断', 'interrupted', true],
  ] as const)('renders %s terminal status with the canonical status word', async (outcome, statusWord, fixtureOutcome, terminal) => {
    const output = renderPort()
    const events = terminalEvents({ title: '迁移脚本', seq: 7 }).slice(0, 2)
    events.push(taskEventWith(GATEWAY_V1_FIXTURES.failedEvent, {
      title: '迁移脚本',
      seq: 7,
      eventId: `evt-${outcome}`,
      sequence: 3,
      outcome: fixtureOutcome,
      terminal,
    }))
    const runtime = new SheIntegrationRuntime({
      config: baseConfig,
      adapter: new FeishuSheAdapter({ version: 'test', port: output.port }),
      createClient: async () => fakeClient(events),
      progressMode: 'collapse',
      taskFoldStore: new MemoryTaskFoldStore(),
      taskFoldThrottleMs: 0,
    })
    await runtime.start()
    await runtime.dispatchInbound({
      kind: 'command', requestId: `req-${outcome}`, actor: { id: 'u1', kind: 'user' },
      conversation: { id: 'c1', kind: 'dm' }, rawCommand: '/task',
    })
    const expected = `${statusWord} · 任务编号 #7 · task task-fixture-1 · 迁移脚本`
    await waitFor(() => output.state.texts.some(text => text.startsWith(`${expected}\n`)))
    expect(output.state.texts.filter(text => text.startsWith(`${statusWord} · `))).toHaveLength(1)
    await runtime.stop()
  })

  it('shows needs_attention in the status card without sending a terminal reply', async () => {
    const output = renderPort()
    const events = terminalEvents({ title: '迁移脚本', seq: 7 }).slice(0, 2)
    events.push(taskEventWith(GATEWAY_V1_FIXTURES.failedEvent, {
      title: '迁移脚本',
      seq: 7,
      eventId: 'evt-needs-attention',
      sequence: 3,
      outcome: 'needs_attention',
      terminal: false,
      error: { code: 'internal', message: '请补充目标目录', retryable: true },
    }))
    const runtime = new SheIntegrationRuntime({
      config: baseConfig,
      adapter: new FeishuSheAdapter({ version: 'test', port: output.port }),
      createClient: async () => fakeClient(events),
      progressMode: 'collapse',
      taskFoldStore: new MemoryTaskFoldStore(),
      taskFoldThrottleMs: 0,
    })
    await runtime.start()
    await runtime.dispatchInbound({
      kind: 'command', requestId: 'req-attention', actor: { id: 'u1', kind: 'user' },
      conversation: { id: 'c1', kind: 'dm' }, rawCommand: '/task',
    })
    await waitFor(() => JSON.stringify({ cards: output.state.cards, updates: output.state.cardUpdates }).includes('等待补充信息'))
    expect(output.state.texts.some(text => text.startsWith('任务等待补充信息 · '))).toBe(false)
    await runtime.stop()
  })

  it('suppresses Worker standalone final text and artifacts by default while updating its status card', async () => {
    const output = renderPort()
    const events = terminalEvents({
      title: '迁移脚本',
      seq: 7,
      parentTaskId: 'task-root-1',
      rootTaskId: 'task-root-1',
      sourceAgentId: 'worker-1',
      sourceAgentRole: 'worker',
    })
    events.splice(2, 0, taskEventWith(GATEWAY_V1_FIXTURES.artifactEvent, {
      title: '迁移脚本',
      seq: 7,
      parentTaskId: 'task-root-1',
      rootTaskId: 'task-root-1',
      sourceAgentId: 'worker-1',
      sourceAgentRole: 'worker',
      eventId: 'evt-worker-artifact',
      sequence: 3,
    }))
    events[3] = { ...events[3]!, event: { ...(events[3] as { event: object }).event, sequence: 4 } } as GatewayServerEvent
    const runtime = new SheIntegrationRuntime({
      config: baseConfig,
      adapter: new FeishuSheAdapter({ version: 'test', port: output.port, artifactReader: async () => ({ bytes: Buffer.from('data') }) }),
      createClient: async () => fakeClient(events),
      progressMode: 'collapse',
      taskFoldStore: new MemoryTaskFoldStore(),
      taskFoldThrottleMs: 0,
    })
    await runtime.start()
    await runtime.dispatchInbound({
      kind: 'command', requestId: 'req-worker-hidden', actor: { id: 'u1', kind: 'user' },
      conversation: { id: 'c1', kind: 'dm' }, rawCommand: '/task',
    })
    await waitFor(() => JSON.stringify(output.state.cards).includes('task-fixture-1'))
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(output.state.texts.some(text => text.startsWith('任务已完成 · '))).toBe(false)
    expect(output.state.files).toHaveLength(0)
    const cardJson = JSON.stringify(output.state.cards)
    expect(cardJson).toContain("**task：**`task-fixture-1`")
    await runtime.stop()
  })

  it('shows Worker attribution when workerTaskDisplay is explicitly visible', async () => {
    const output = renderPort()
    const events = terminalEvents({
      title: '迁移脚本',
      seq: 7,
      parentTaskId: 'task-root-1',
      rootTaskId: 'task-root-1',
      sourceAgentId: 'worker-1',
      sourceAgentRole: 'worker',
    })
    events.splice(2, 0, taskEventWith(GATEWAY_V1_FIXTURES.artifactEvent, {
      title: '迁移脚本',
      seq: 7,
      parentTaskId: 'task-root-1',
      rootTaskId: 'task-root-1',
      sourceAgentId: 'worker-1',
      sourceAgentRole: 'worker',
      eventId: 'evt-worker-visual-artifact',
      sequence: 3,
    }))
    events[3] = { ...events[3]!, event: { ...(events[3] as { event: object }).event, sequence: 4 } } as GatewayServerEvent
    const runtime = new SheIntegrationRuntime({
      config: baseConfig,
      adapter: new FeishuSheAdapter({ version: 'test', port: output.port, artifactReader: async () => ({ bytes: Buffer.from('data') }) }),
      createClient: async () => fakeClient(events),
      progressMode: 'collapse',
      workerTaskDisplay: 'visible',
      taskFoldStore: new MemoryTaskFoldStore(),
      taskFoldThrottleMs: 0,
    })
    await runtime.start()
    await runtime.dispatchInbound({
      kind: 'command', requestId: 'req-worker-visible', actor: { id: 'u1', kind: 'user' },
      conversation: { id: 'c1', kind: 'dm' }, rawCommand: '/task',
    })
    const expected = 'Worker: worker-1 · 任务已完成 · 任务编号 #7 · task task-fixture-1 · 迁移脚本'
    await waitFor(() => output.state.texts.some(text => text.startsWith(expected)))
    await waitFor(() => output.state.files.length === 1)
    expect(output.state.texts.filter(text => text.startsWith(expected)).length).toBeGreaterThanOrEqual(1)
    expect(output.state.fileCaptions[0]).toContain('Worker: worker-1 · ')
    await runtime.stop()
  })

  it('preserves a compact task.report pointer without stacking a second identity', async () => {
    const report = [
      '[task task-fixture-1 · 迁移脚本]',
      'status: completed',
      'result: /shared/worker-1/projects/ws-1/tasks/task-fixture-1/result.md',
    ].join('\n')
    const output = renderPort()
    const events = [
      taskEventWith(GATEWAY_V1_FIXTURES.taskEvents[0]!, { title: '迁移脚本', seq: 7, eventId: 'e-report-1', sequence: 1 }),
      taskEventWith(GATEWAY_V1_FIXTURES.taskEvents[2]!, { title: '迁移脚本', seq: 7, eventId: 'e-report-2', sequence: 2, text: report }),
      taskEventWith(GATEWAY_V1_FIXTURES.completedEvent, { title: '迁移脚本', seq: 7, eventId: 'e-report-3', sequence: 3 }),
    ]
    const runtime = new SheIntegrationRuntime({
      config: baseConfig,
      adapter: new FeishuSheAdapter({ version: 'test', port: output.port }),
      createClient: async () => fakeClient(events),
      progressMode: 'collapse',
      taskFoldStore: new MemoryTaskFoldStore(),
      taskFoldThrottleMs: 0,
    })
    await runtime.start()
    await runtime.dispatchInbound({
      kind: 'command', requestId: 'req-report', actor: { id: 'u1', kind: 'user' },
      conversation: { id: 'c1', kind: 'dm' }, rawCommand: '/task',
    })
    await waitFor(() => output.state.texts.some(text => text.includes('result: /shared/worker-1')))
    const finalText = output.state.texts.find(text => text.includes('result: /shared/worker-1'))!
    expect(finalText).toBe(report)
    expect(finalText.match(/\[task /g)).toHaveLength(1)
    expect(finalText).toContain('result: /shared/worker-1/projects/ws-1/tasks/task-fixture-1/result.md')
    await runtime.stop()
  })

  it('keeps Worker summary-only suppression in verbose mode', async () => {
    const output = renderPort()
    let processed = 0
    const events = terminalEvents({
      title: '迁移脚本',
      seq: 7,
      parentTaskId: 'task-root-1',
      rootTaskId: 'task-root-1',
      sourceAgentId: 'worker-verbose-1',
      sourceAgentRole: 'worker',
    })
    events.splice(2, 0, taskEventWith(GATEWAY_V1_FIXTURES.artifactEvent, {
      title: '迁移脚本',
      seq: 7,
      parentTaskId: 'task-root-1',
      rootTaskId: 'task-root-1',
      sourceAgentId: 'worker-verbose-1',
      sourceAgentRole: 'worker',
      eventId: 'evt-verbose-worker-artifact',
      sequence: 3,
    }))
    events[3] = { ...events[3]!, event: { ...(events[3] as { event: object }).event, sequence: 4 } } as GatewayServerEvent
    const runtime = new SheIntegrationRuntime({
      config: baseConfig,
      adapter: new FeishuSheAdapter({
        version: 'test',
        port: output.port,
        artifactReader: async () => ({ bytes: Buffer.from('data') }),
        onTaskEvent: () => { processed += 1 },
      }),
      createClient: async () => fakeClient(events),
      progressMode: 'verbose',
    })
    await runtime.start()
    await runtime.dispatchInbound({
      kind: 'command', requestId: 'req-verbose-worker-hidden', actor: { id: 'u1', kind: 'user' },
      conversation: { id: 'c1', kind: 'dm' }, rawCommand: '/task',
    })
    await waitFor(() => processed >= 4)
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(output.state.texts.some(text => text.startsWith('任务已完成 · ') || text.startsWith('Worker: '))).toBe(false)
    expect(output.state.files).toHaveLength(0)
    await runtime.stop()
  })

  it('uses the canonical terminal header and Worker attribution in verbose mode', async () => {
    const output = renderPort()
    const events = terminalEvents({
      title: '迁移脚本',
      seq: 7,
      parentTaskId: 'task-root-1',
      rootTaskId: 'task-root-1',
      sourceAgentId: 'worker-verbose-2',
      sourceAgentRole: 'worker',
    })
    events.splice(2, 0, taskEventWith(GATEWAY_V1_FIXTURES.artifactEvent, {
      title: '迁移脚本',
      seq: 7,
      parentTaskId: 'task-root-1',
      rootTaskId: 'task-root-1',
      sourceAgentId: 'worker-verbose-2',
      sourceAgentRole: 'worker',
      eventId: 'evt-verbose-worker-visible-artifact',
      sequence: 3,
    }))
    events[3] = { ...events[3]!, event: { ...(events[3] as { event: object }).event, sequence: 4 } } as GatewayServerEvent
    const runtime = new SheIntegrationRuntime({
      config: baseConfig,
      adapter: new FeishuSheAdapter({
        version: 'test',
        port: output.port,
        artifactReader: async () => ({ bytes: Buffer.from('data') }),
      }),
      createClient: async () => fakeClient(events),
      progressMode: 'verbose',
      workerTaskDisplay: 'visible',
    })
    await runtime.start()
    await runtime.dispatchInbound({
      kind: 'command', requestId: 'req-verbose-worker-visible', actor: { id: 'u1', kind: 'user' },
      conversation: { id: 'c1', kind: 'dm' }, rawCommand: '/task',
    })
    const expected = 'Worker: worker-verbose-2 · 任务已完成 · 任务编号 #7 · task task-fixture-1 · 迁移脚本'
    await waitFor(() => output.state.texts.some(text => text.startsWith(expected)))
    await waitFor(() => output.state.files.length === 1)
    expect(output.state.fileCaptions[0]).toContain('Worker: worker-verbose-2 · ')
    await runtime.stop()
  })

  it('uses the canonical terminal header for a coordinator completion in verbose mode', async () => {
    const output = renderPort()
    const runtime = new SheIntegrationRuntime({
      config: baseConfig,
      adapter: new FeishuSheAdapter({ version: 'test', port: output.port }),
      createClient: async () => fakeClient(terminalEvents({ title: '迁移脚本', seq: 7 })),
      progressMode: 'verbose',
    })
    await runtime.start()
    await runtime.dispatchInbound({
      kind: 'command', requestId: 'req-verbose-coordinator', actor: { id: 'u1', kind: 'user' },
      conversation: { id: 'c1', kind: 'dm' }, rawCommand: '/task',
    })
    const expected = '任务已完成 · 任务编号 #7 · task task-fixture-1 · 迁移脚本'
    await waitFor(() => output.state.texts.some(text => text.startsWith(expected)))
    await runtime.stop()
  })

  it('classifies a Worker from artifact identity when artifact is the first event', async () => {
    const output = renderPort()
    const events: GatewayServerEvent[] = [
      taskEventWith(GATEWAY_V1_FIXTURES.artifactEvent, {
        eventId: 'evt-artifact-first-worker',
        sequence: 1,
        title: '产物任务',
        seq: 8,
        parentTaskId: 'task-root-1',
        rootTaskId: 'task-root-1',
        sourceAgentId: 'worker-artifact-only',
        sourceAgentRole: 'worker',
      }),
      taskEventWith(GATEWAY_V1_FIXTURES.completedEvent, {
        eventId: 'evt-artifact-first-complete',
        sequence: 2,
        summary: 'done',
      }),
    ]
    const runtime = new SheIntegrationRuntime({
      config: baseConfig,
      adapter: new FeishuSheAdapter({
        version: 'test',
        port: output.port,
        artifactReader: async () => ({ bytes: Buffer.from('data') }),
      }),
      createClient: async () => fakeClient(events),
      progressMode: 'collapse',
      taskFoldStore: new MemoryTaskFoldStore(),
      taskFoldThrottleMs: 0,
    })
    await runtime.start()
    await runtime.dispatchInbound({
      kind: 'command', requestId: 'req-artifact-first-worker', actor: { id: 'u1', kind: 'user' },
      conversation: { id: 'c1', kind: 'dm' }, rawCommand: '/task',
    })
    await waitFor(() => output.state.cardUpdates.some(item => JSON.stringify(item.card).includes('已完成')))
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(output.state.texts.some(text => text.startsWith('任务已完成 · '))).toBe(false)
    expect(output.state.files).toHaveLength(0)
    const cardJson = JSON.stringify(output.state.cards)
    expect(cardJson).toContain("**task：**`task-fixture-1`")
    expect(cardJson).toContain('产物任务')
    expect(cardJson).toContain('#8')
    await runtime.stop()
  })
})
