import { afterEach, describe, expect, it } from 'vitest'
import {
  CHANNEL_CAPABILITIES_V1,
  GATEWAY_PROTOCOL_VERSION,
  makeCapabilitySet,
  type GatewayHealth,
  type GatewayMessageResult,
  type GatewaySnapshot,
  type GatewayWelcome,
} from '@she/protocol'
import {
  FeishuSheAdapter,
  SheApprovalApiError,
  SheIntegrationRuntime,
  type FeishuRenderPort,
  type SheApprovalActionClient,
  type SheServerEvent,
  type SheRuntimeClient,
} from '../src/integrations/she/index.js'
import { permissionApproval, approvalEvent } from './she-approval-fixtures.js'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map(cleanup => cleanup()))
})

function health(): GatewayHealth {
  return {
    status: 'ok',
    service: 'she-control-plane',
    version: 'test',
    protocolVersion: GATEWAY_PROTOCOL_VERSION,
    capabilities: makeCapabilitySet(CHANNEL_CAPABILITIES_V1),
    checkedAt: 1,
  }
}

function welcome(): GatewayWelcome {
  return {
    protocolVersion: GATEWAY_PROTOCOL_VERSION,
    serverVersion: 'test',
    capabilities: makeCapabilitySet(CHANNEL_CAPABILITIES_V1),
  }
}

class EventQueue {
  private readonly values: SheServerEvent[] = []
  private wake: (() => void) | undefined

  push(value: SheServerEvent): void {
    this.values.push(value)
    this.wake?.()
    this.wake = undefined
  }

  async shift(signal: AbortSignal): Promise<SheServerEvent | undefined> {
    while (!signal.aborted) {
      const value = this.values.shift()
      if (value !== undefined) return value
      await new Promise<void>(resolve => {
        this.wake = resolve
        signal.addEventListener('abort', resolve, { once: true })
        setTimeout(resolve, 5)
      })
    }
    return undefined
  }
}

function fakeClient(queue: EventQueue, taskId = 'task-1', topicId = 'topic-1'): SheRuntimeClient {
  return {
    health: async () => health(),
    hello: async () => welcome(),
    message: async (message): Promise<GatewayMessageResult> => ({
      accepted: true,
      requestId: message.requestId,
      taskId,
      topicId,
    }),
    command: async () => ({ accepted: true, requestId: 'command' }),
    interaction: async input => ({ accepted: true, interactionId: input.interactionId }),
    async *events(options): AsyncIterable<SheServerEvent> {
      while (!options.signal?.aborted) {
        const value = await queue.shift(options.signal ?? new AbortController().signal)
        if (value === undefined) return
        yield value
      }
    },
    snapshot: async (): Promise<GatewaySnapshot> => ({
      cursor: 'snapshot-cursor',
      tasks: [],
      topics: [],
    } as unknown as GatewaySnapshot),
    close: async () => undefined,
  }
}

function renderPort(): FeishuRenderPort & {
  readonly cards: object[]
  readonly updates: Array<{ messageId: string; card: object }>
} {
  const state = { cards: [] as object[], updates: [] as Array<{ messageId: string; card: object }> }
  return {
    sendText: async () => undefined,
    sendCard: async (_target, cardObject) => {
      state.cards.push(cardObject)
      return { messageId: `approval-card-${String(state.cards.length)}` }
    },
    updateCard: async (messageId, cardObject) => {
      state.updates.push({ messageId, card: cardObject })
    },
    get cards() { return state.cards },
    get updates() { return state.updates },
  }
}

interface FakeActions extends SheApprovalActionClient {
  readonly resolved: Array<{ approvalId: string; decision: string; optionId?: string; actorId: string }>
  readonly cancelled: Array<{ approvalId: string; actorId: string }>
  readonly fetched: string[]
}

function fakeActions(options: {
  readonly resolvedView?: typeof permissionApproval
  readonly conflictOnce?: boolean
} = {}): FakeActions {
  const resolved: FakeActions['resolved'] = []
  const cancelled: FakeActions['cancelled'] = []
  const fetched: FakeActions['fetched'] = []
  let conflict = options.conflictOnce === true
  return {
    resolved,
    cancelled,
    fetched,
    async getApproval(approvalId) {
      fetched.push(approvalId)
      return options.resolvedView ?? permissionApproval
    },
    async resolveApproval(approvalId, input, actor) {
      if (conflict) {
        conflict = false
        throw new SheApprovalApiError('approval already changed', 'conflict')
      }
      resolved.push({
        approvalId,
        decision: input.decision,
        ...(input.optionId === undefined ? {} : { optionId: input.optionId }),
        actorId: actor.id,
      })
      return options.resolvedView ?? {
        ...permissionApproval,
        status: input.decision === 'approve' ? 'approved' : 'denied',
        resolution: {
          approvalId,
          decision: input.decision,
          optionId: input.optionId ?? '',
          resolvedBy: { kind: 'user', id: actor.id },
          resolvedAt: 2,
        },
      }
    },
    async cancelApproval(approvalId, _input, actor) {
      cancelled.push({ approvalId, actorId: actor.id })
      return {
        ...permissionApproval,
        status: 'cancelled',
      }
    },
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 1_000): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for condition')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

const baseConfig = {
  enabled: true,
  socketPath: '/tmp/she.sock',
  tokenFile: '/tmp/she.token',
  timeoutMs: 1_000,
}

async function startedRuntime(input: {
  readonly queue: EventQueue
  readonly actions: SheApprovalActionClient
  readonly errors?: unknown[]
  readonly approvalEventTtlMs?: number
}): Promise<{
  readonly runtime: SheIntegrationRuntime
  readonly port: ReturnType<typeof renderPort>
}> {
  const port = renderPort()
  const runtime = new SheIntegrationRuntime({
    config: baseConfig,
    adapter: new FeishuSheAdapter({ version: 'test', port }),
    createClient: async () => fakeClient(input.queue),
    approvalActions: input.actions,
    approvalEventTtlMs: input.approvalEventTtlMs ?? 1_000,
    ...(input.errors === undefined ? {} : { onError: error => input.errors?.push(error) }),
  })
  await expect(runtime.start()).resolves.toMatchObject({ ok: true, state: 'ready' })
  return { runtime, port }
}

describe('SHE approval runtime', () => {
  it('renders an approval card and resolves only the canonical once option', async () => {
    const queue = new EventQueue()
    const actions = fakeActions()
    const { runtime, port } = await startedRuntime({ queue, actions })
    await runtime.handleFeishuMessage({
      senderId: 'ou_user',
      chatId: 'chat-1',
      chatType: 'group',
      messageId: 'msg-1',
      text: 'run it',
    })
    queue.push({ type: 'approval', event: approvalEvent(permissionApproval) })
    await waitFor(() => port.cards.length === 1)
    expect(JSON.stringify(port.cards[0])).toContain('工具权限审批')
    expect(runtime.targetForMessage('approval-card-1')?.conversation.id).toBe('chat-1')

    const result = await runtime.handleFeishuApprovalAction({
      senderId: 'ou_admin',
      chatId: 'chat-1',
      messageId: 'approval-card-1',
      action: {
        kind: 'she-approval',
        approvalId: permissionApproval.request.approvalId,
        decision: 'approve',
        optionId: 'allow-once',
      },
    })
    expect(result.ok).toBe(true)
    expect(actions.resolved).toEqual([{
      approvalId: 'approval-permission-1',
      decision: 'approve',
      optionId: 'allow-once',
      actorId: 'feishu:ou_admin',
    }])
    // One patch disables buttons before the API call and one patch applies
    // the canonical server response.
    expect(port.updates.length).toBeGreaterThanOrEqual(2)
    expect(port.updates.every(update => update.messageId === 'approval-card-1')).toBe(true)
    expect(JSON.stringify(port.updates.at(-1)?.card)).toContain('已批准')
    expect(JSON.stringify(port.updates.at(-1)?.card)).not.toContain('allow-session')
    await runtime.stop()
  })

  it('patches the original card on resolved and reply_failed stream events', async () => {
    const queue = new EventQueue()
    const actions = fakeActions()
    const { runtime, port } = await startedRuntime({ queue, actions })
    await runtime.handleFeishuMessage({
      senderId: 'ou_user', chatId: 'chat-1', chatType: 'group', messageId: 'msg-1', text: 'run',
    })
    queue.push({ type: 'approval', event: approvalEvent(permissionApproval) })
    await waitFor(() => port.cards.length === 1)
    const denied = {
      ...permissionApproval,
      status: 'denied' as const,
      resolution: {
        approvalId: permissionApproval.request.approvalId,
        decision: 'reject' as const,
        optionId: 'deny-once',
        resolvedBy: { kind: 'user' as const, id: 'feishu:ou_owner' },
        resolvedAt: 5,
      },
    }
    queue.push({
      type: 'approval',
      event: approvalEvent(denied, {
        type: 'approval.resolved',
        eventId: 'approval-resolved-1',
        sequence: 2,
        cursor: 'cursor-resolved-1',
        decision: 'reject',
      }),
    })
    await waitFor(() => port.updates.length >= 1)
    expect(JSON.stringify(port.updates.at(-1)?.card)).toContain('已拒绝')
    expect(JSON.stringify(port.updates.at(-1)?.card)).toContain('feishu:ou_owner')
    expect(port.updates.at(-1)?.messageId).toBe('approval-card-1')

    queue.push({
      type: 'approval',
      event: approvalEvent(permissionApproval, {
        type: 'approval.reply_failed',
        eventId: 'approval-reply-failed-1',
        sequence: 3,
        cursor: 'cursor-reply-failed-1',
      }),
    })
    await waitFor(() => JSON.stringify(port.updates.at(-1)?.card).includes('回复失败'))
    expect(port.updates.at(-1)?.messageId).toBe('approval-card-1')
    await runtime.stop()
  })

  it('rejects non-canonical options without calling the API', async () => {
    const queue = new EventQueue()
    const actions = fakeActions()
    const { runtime, port } = await startedRuntime({ queue, actions })
    await runtime.handleFeishuMessage({
      senderId: 'ou_user', chatId: 'chat-1', chatType: 'group', messageId: 'msg-1', text: 'run',
    })
    queue.push({ type: 'approval', event: approvalEvent(permissionApproval) })
    await waitFor(() => port.cards.length === 1)
    const result = await runtime.handleFeishuApprovalAction({
      senderId: 'ou_admin',
      chatId: 'chat-1',
      messageId: 'approval-card-1',
      action: {
        kind: 'she-approval',
        approvalId: permissionApproval.request.approvalId,
        decision: 'approve',
        optionId: 'allow-session',
      },
    })
    expect(result).toMatchObject({ ok: false, code: 'invalid_option' })
    expect(actions.resolved).toEqual([])
    await runtime.stop()
  })

  it('refreshes from GET /v1/approvals on conflict without retrying a different decision', async () => {
    const queue = new EventQueue()
    const approved = {
      ...permissionApproval,
      status: 'approved' as const,
      resolution: {
        approvalId: permissionApproval.request.approvalId,
        decision: 'approve' as const,
        optionId: 'allow-once',
        resolvedBy: { kind: 'user' as const, id: 'feishu:ou_other' },
        resolvedAt: 3,
      },
    }
    const actions = fakeActions({ conflictOnce: true, resolvedView: approved })
    const { runtime, port } = await startedRuntime({ queue, actions })
    await runtime.handleFeishuMessage({
      senderId: 'ou_user', chatId: 'chat-1', chatType: 'group', messageId: 'msg-1', text: 'run',
    })
    queue.push({ type: 'approval', event: approvalEvent(permissionApproval) })
    await waitFor(() => port.cards.length === 1)
    const result = await runtime.handleFeishuApprovalAction({
      senderId: 'ou_admin',
      chatId: 'chat-1',
      messageId: 'approval-card-1',
      action: {
        kind: 'she-approval',
        approvalId: permissionApproval.request.approvalId,
        decision: 'reject',
        optionId: 'deny-once',
      },
    })
    expect(result).toMatchObject({ ok: false, code: 'conflict' })
    expect(actions.fetched).toEqual(['approval-permission-1'])
    expect(actions.resolved).toEqual([])
    expect(JSON.stringify(port.updates.at(-1)?.card)).toContain('已批准')
    await runtime.stop()
  })

  it('buffers an event-first approval until the message result maps its task target', async () => {
    const queue = new EventQueue()
    const actions = fakeActions()
    const { runtime, port } = await startedRuntime({ queue, actions })
    queue.push({ type: 'approval', event: approvalEvent(permissionApproval) })
    await waitFor(() => runtime.pendingApprovalEventCount === 1)
    expect(port.cards).toEqual([])
    await runtime.handleFeishuMessage({
      senderId: 'ou_user', chatId: 'chat-1', chatType: 'group', messageId: 'msg-1', text: 'run',
    })
    await waitFor(() => port.cards.length === 1)
    expect(runtime.pendingApprovalEventCount).toBe(0)
    await runtime.stop()
  })

  it('warns and never sends when an approval cannot be correlated', async () => {
    const queue = new EventQueue()
    const actions = fakeActions()
    const errors: unknown[] = []
    const { runtime, port } = await startedRuntime({
      queue,
      actions,
      errors,
      approvalEventTtlMs: 20,
    })
    queue.push({ type: 'approval', event: approvalEvent(permissionApproval) })
    await waitFor(() => errors.some(error => String(error).includes('no correlated Feishu RenderTarget')))
    expect(port.cards).toEqual([])
    await runtime.stop()
  })
})
