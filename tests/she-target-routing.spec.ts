import { describe, expect, it } from 'vitest'
import {
  CHANNEL_CAPABILITIES_V1,
  GATEWAY_PROTOCOL_VERSION,
  GATEWAY_V1_FIXTURES,
  makeCapabilitySet,
  type GatewayHealth,
  type GatewayTaskEvent,
  type GatewayWelcome,
  type GatewayServerEvent,
  type GatewaySnapshot,
  type RenderTarget,
} from '@she/protocol'
import {
  FeishuSheAdapter,
  SheIntegrationRuntime,
  type FeishuRenderPort,
  type SheRuntimeClient,
} from '../src/integrations/she/index.js'
import { MemoryTaskFoldStore } from '../src/integrations/she/task-fold.js'
import { approvalEvent, permissionApproval } from './she-approval-fixtures.js'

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
    version: '0.3.66',
    protocolVersion: GATEWAY_PROTOCOL_VERSION,
    capabilities: makeCapabilitySet(CHANNEL_CAPABILITIES_V1),
    checkedAt: 1,
  }
}

function welcome(): GatewayWelcome {
  return {
    protocolVersion: GATEWAY_PROTOCOL_VERSION,
    serverVersion: '0.3.66',
    capabilities: makeCapabilitySet(CHANNEL_CAPABILITIES_V1),
  }
}

class EventQueue {
  private readonly items: GatewayServerEvent[] = []
  private readonly waiters: Array<() => void> = []

  push(event: GatewayServerEvent): void {
    this.items.push(event)
    for (const waiter of this.waiters.splice(0)) waiter()
  }

  async *stream(signal?: AbortSignal): AsyncIterable<GatewayServerEvent> {
    while (!signal?.aborted) {
      if (this.items.length === 0) {
        await new Promise<void>(resolve => {
          const onAbort = (): void => {
            const index = this.waiters.indexOf(waiter)
            if (index >= 0) this.waiters.splice(index, 1)
            resolve()
          }
          const waiter = (): void => {
            signal?.removeEventListener('abort', onAbort)
            resolve()
          }
          this.waiters.push(waiter)
          signal?.addEventListener('abort', onAbort, { once: true })
        })
      }
      while (this.items.length > 0 && !signal?.aborted) {
        const next = this.items.shift()
        if (next !== undefined) yield next
      }
    }
  }
}

function recordingPort() {
  const state = {
    texts: [] as Array<{ target: RenderTarget; text: string }>,
    cards: [] as Array<{ target: RenderTarget; card: object }>,
    files: [] as Array<{ target: RenderTarget; fileName: string; caption?: string }>,
    updates: [] as Array<{ messageId: string; card: object }>,
    seq: 0,
  }
  const port: FeishuRenderPort = {
    sendText: async (target, text) => {
      state.texts.push({ target, text })
      state.seq += 1
      return { messageId: `text-${String(state.seq)}` }
    },
    sendCard: async (target, card) => {
      state.cards.push({ target, card })
      state.seq += 1
      return { messageId: `card-${String(state.seq)}` }
    },
    updateCard: async (messageId, card) => {
      state.updates.push({ messageId, card })
    },
    sendFile: async (target, artifact, _bytes, caption) => {
      state.files.push({ target, fileName: artifact.fileName, ...(caption === undefined ? {} : { caption }) })
      state.seq += 1
      return { messageId: `file-${String(state.seq)}` }
    },
  }
  return { port, state }
}

function fakeClient(
  queue: EventQueue,
  message: (input: Parameters<NonNullable<SheRuntimeClient['message']>>[0]) => Promise<unknown>,
): SheRuntimeClient {
  return {
    health: async () => health(),
    hello: async () => welcome(),
    message: async input => await message(input) as Awaited<ReturnType<NonNullable<SheRuntimeClient['message']>>>,
    command: async command => ({ accepted: true, requestId: command.requestId }),
    interaction: async input => ({ accepted: true, interactionId: input.interactionId }),
    async *events(options): AsyncIterable<GatewayServerEvent> {
      yield * queue.stream(options.signal)
    },
    snapshot: async (): Promise<GatewaySnapshot> => GATEWAY_V1_FIXTURES.snapshot,
    close: async () => undefined,
  }
}

async function waitFor(check: () => boolean, timeoutMs = 1_000): Promise<void> {
  const started = Date.now()
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timeout')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

function taskEvent(overrides: Record<string, unknown>): GatewayServerEvent {
  return {
    type: 'task',
    event: {
      ...GATEWAY_V1_FIXTURES.taskEvents[1]!,
      ...overrides,
    } as unknown as GatewayTaskEvent,
  }
}

async function startRuntime(input: {
  readonly queue: EventQueue
  readonly message: (input: Parameters<NonNullable<SheRuntimeClient['message']>>[0]) => Promise<unknown>
  readonly errors?: unknown[]
  readonly pendingTaskEventTtlMs?: number
  readonly workerTaskDisplay?: 'summary-only' | 'visible'
}) {
  const output = recordingPort()
  const runtime = new SheIntegrationRuntime({
    config: baseConfig,
    adapter: new FeishuSheAdapter({ version: 'test', port: output.port }),
    createClient: async () => fakeClient(input.queue, input.message),
    taskFoldStore: new MemoryTaskFoldStore(),
    taskFoldThrottleMs: 0,
    ...(input.errors === undefined ? {} : { onError: error => input.errors?.push(error) }),
    ...(input.pendingTaskEventTtlMs === undefined ? {} : { pendingTaskEventTtlMs: input.pendingTaskEventTtlMs }),
    ...(input.workerTaskDisplay === undefined ? {} : { workerTaskDisplay: input.workerTaskDisplay }),
  })
  await expect(runtime.start()).resolves.toMatchObject({ ok: true, state: 'ready' })
  return { runtime, output }
}

describe('SHE target routing (A2)', () => {
  it('routes a Worker child event through its parent tree to window A, never the other topic window', async () => {
    const queue = new EventQueue()
    const { runtime, output } = await startRuntime({
      queue,
      message: async message => {
        if (message.conversation.id.startsWith('chat-a')) {
          return {
            accepted: true,
            requestId: message.requestId,
            taskId: 'task-root-a',
            topicId: 'topic-shared',
            conversationKey: 'conv-a',
          }
        }
        return {
          accepted: true,
          requestId: message.requestId,
          taskId: 'task-root-b',
          topicId: 'topic-shared',
          conversationKey: 'conv-b',
        }
      },
    })

    await runtime.handleFeishuMessage({
      senderId: 'u1', chatId: 'chat-a', chatType: 'group', threadId: 'thread-a', messageId: 'm-a',
      connectorId: 'feishu-owner', text: 'root A',
    })
    await runtime.handleFeishuMessage({
      senderId: 'u1', chatId: 'chat-b', chatType: 'group', threadId: 'thread-b', messageId: 'm-b',
      connectorId: 'feishu-owner', text: 'root B',
    })
    expect(runtime.targetForTask('task-root-a')?.conversation.id).toBe('chat-a:thread-a')
    expect(runtime.targetForTask('task-root-b')?.conversation.id).toBe('chat-b:thread-b')
    expect(runtime.targetForTopic('topic-shared')).toBeUndefined()

    queue.push(taskEvent({
      type: 'task.completed',
      eventId: 'event-child-completed',
      sequence: 7,
      taskId: 'task-child-a',
      parentTaskId: 'task-root-a',
      rootTaskId: 'task-root-a',
      topicId: 'topic-shared',
      connectorId: 'feishu-owner',
      title: '迁移脚本',
      seq: 7,
      sourceAgentId: 'worker-1',
      sourceAgentRole: 'worker',
      summary: '迁移脚本已完成',
    }))
    await waitFor(() => runtime.targetForTask('task-child-a')?.conversation.id === 'chat-a:thread-a')
    await waitFor(() => output.state.cards.length >= 1)
    expect(output.state.cards.every(item => item.target.conversation.id === 'chat-a:thread-a')).toBe(true)
    expect(output.state.texts.filter(item => item.target.conversation.id === 'chat-b:thread-b')).toHaveLength(0)
    // Default summary-only suppresses a Worker standalone final message.
    expect(output.state.texts.some(item => item.text.startsWith('任务已完成 · '))).toBe(false)
    await runtime.stop()
  })

  it('fails closed with diagnostics when one topic maps to multiple windows', async () => {
    const queue = new EventQueue()
    const errors: unknown[] = []
    const { runtime, output } = await startRuntime({
      queue,
      errors,
      message: async message => ({
        accepted: true,
        requestId: message.requestId,
        taskId: message.conversation.id.startsWith('chat-a') ? 'task-a' : 'task-b',
        topicId: 'topic-shared',
      }),
    })
    await runtime.handleFeishuMessage({
      senderId: 'u1', chatId: 'chat-a', chatType: 'group', threadId: 'thread-a', messageId: 'm-a',
      connectorId: 'feishu-owner', text: 'A',
    })
    await runtime.handleFeishuMessage({
      senderId: 'u1', chatId: 'chat-b', chatType: 'group', threadId: 'thread-b', messageId: 'm-b',
      connectorId: 'feishu-owner', text: 'B',
    })

    queue.push(taskEvent({
      type: 'task.progress',
      eventId: 'event-ambiguous',
      sequence: 4,
      taskId: 'task-unmapped',
      topicId: 'topic-shared',
      connectorId: 'feishu-owner',
      stage: 'running',
      label: 'still working',
    }))
    await waitFor(() => errors.length > 0)
    const messages = errors.map(error => String(error))
    expect(messages.some(message =>
      message.includes('ambiguous topic topic-shared')
      && message.includes('eventId=event-ambiguous')
      && message.includes('taskId=task-unmapped')
      && message.includes('parentTaskId=-')
      && message.includes('rootTaskId=-')
      && message.includes('conversationKey=-'))).toBe(true)
    expect(output.state.cards).toHaveLength(0)
    expect(output.state.texts).toHaveLength(0)
    expect(runtime.targetForTask('task-unmapped')).toBeUndefined()
    expect(runtime.pendingTaskEventCount).toBe(1)
    await runtime.stop()
  })

  it('does not fall back to a Feishu topic for a PWA/background event without connectorId', async () => {
    const queue = new EventQueue()
    const errors: unknown[] = []
    const { runtime, output } = await startRuntime({
      queue,
      errors,
      pendingTaskEventTtlMs: 10,
      message: async message => ({
        accepted: true,
        requestId: message.requestId,
        taskId: 'task-feishu',
        topicId: 'topic-shared',
      }),
    })
    await runtime.handleFeishuMessage({
      senderId: 'u1', chatId: 'chat-a', chatType: 'group', threadId: 'thread-a', messageId: 'm-a',
      connectorId: 'feishu-owner', text: 'A',
    })
    queue.push(taskEvent({
      type: 'task.progress',
      eventId: 'event-pwa',
      sequence: 5,
      taskId: 'task-pwa',
      topicId: 'topic-shared',
      stage: 'running',
      label: 'background task',
    }))
    await waitFor(() => errors.some(error => String(error).includes('taskId=task-pwa')))
    expect(output.state.cards).toHaveLength(0)
    expect(output.state.texts).toHaveLength(0)
    expect(runtime.targetForTask('task-pwa')).toBeUndefined()
    expect(errors.map(error => String(error)).some(message =>
      message.includes('taskId=task-pwa') && message.includes('topicId=topic-shared'))).toBe(true)
    await runtime.stop()
  })

  it('resolves events by owner and user connector conversationKey mappings', async () => {
    const queue = new EventQueue()
    const { runtime } = await startRuntime({
      queue,
      message: async message => {
        if (message.connectorId === 'feishu-owner') {
          return {
            accepted: true,
            requestId: message.requestId,
            taskId: 'task-owner-receipt',
            conversationKey: 'owner-scoped-conv',
          }
        }
        return {
          accepted: true,
          requestId: message.requestId,
          taskId: 'task-user-receipt',
          conversationKey: 'principal:user-1:scoped',
        }
      },
    })
    await runtime.handleFeishuMessage({
      senderId: 'u1', chatId: 'chat-owner', chatType: 'group', threadId: 't1', messageId: 'm1',
      connectorId: 'feishu-owner', text: 'owner message',
    })
    await runtime.handleFeishuMessage({
      senderId: 'u2', chatId: 'chat-user', chatType: 'p2p', messageId: 'm2',
      connectorId: 'feishu-user', text: 'user message',
    })
    expect(runtime.targetForConversation('feishu-owner', 'owner-scoped-conv')?.conversation.id)
      .toBe('chat-owner:t1')
    expect(runtime.targetForConversation('feishu-user', 'principal:user-1:scoped')?.conversation.id)
      .toBe('chat-user')

    queue.push(taskEvent({
      type: 'task.progress', eventId: 'event-owner-conv', sequence: 2, taskId: 'task-by-owner-conv',
      connectorId: 'feishu-owner', conversationKey: 'owner-scoped-conv', topicId: 'topic-owner', stage: 'running',
    }))
    queue.push(taskEvent({
      type: 'task.progress', eventId: 'event-user-conv', sequence: 3, taskId: 'task-by-user-conv',
      connectorId: 'feishu-user', conversationKey: 'principal:user-1:scoped', topicId: 'topic-user', stage: 'running',
    }))
    await waitFor(() => runtime.targetForTask('task-by-owner-conv')?.conversation.id === 'chat-owner:t1'
      && runtime.targetForTask('task-by-user-conv')?.conversation.id === 'chat-user')
    await runtime.stop()
  })

  it('never writes correlation maps for accepted:false receipts', async () => {
    const queue = new EventQueue()
    const { runtime } = await startRuntime({
      queue,
      message: async message => ({
        accepted: false,
        requestId: message.requestId,
        taskId: 'task-rejected',
        topicId: 'topic-rejected',
        conversationKey: 'rejected-key',
      }),
    })
    await runtime.handleFeishuMessage({
      senderId: 'u1', chatId: 'chat-rejected', chatType: 'group', messageId: 'm-r',
      connectorId: 'feishu-owner', text: 'nope',
    })
    expect(runtime.targetForTask('task-rejected')).toBeUndefined()
    expect(runtime.targetForTopic('topic-rejected')).toBeUndefined()
    expect(runtime.targetForConversation('feishu-owner', 'rejected-key')).toBeUndefined()
    expect(runtime.targetForConversation('feishu-owner', 'chat-rejected')).toBeDefined()
    await runtime.stop()
  })

  it('buffers an event that arrives before the HTTP receipt, flushes once, and ignores replay', async () => {
    const queue = new EventQueue()
    let resolveMessage: ((value: unknown) => void) | undefined
    let messageCalled = false
    const { runtime, output } = await startRuntime({
      queue,
      message: async () => {
        messageCalled = true
        return await new Promise(resolve => { resolveMessage = resolve })
      },
    })
    const pendingMessage = runtime.handleFeishuMessage({
      senderId: 'u1', chatId: 'chat-race', chatType: 'group', threadId: 'thread-race', messageId: 'm-race',
      connectorId: 'feishu-owner', text: 'race',
    })
    await waitFor(() => messageCalled)
    const completed = taskEvent({
      type: 'task.completed',
      eventId: 'event-race-complete',
      sequence: 3,
      taskId: 'task-race',
      topicId: 'topic-race',
      connectorId: 'feishu-owner',
      title: '竞态任务',
      seq: 9,
      summary: 'done',
    })
    queue.push(completed)
    await waitFor(() => runtime.pendingTaskEventCount === 1)

    resolveMessage?.({
      accepted: true,
      requestId: 'req-race',
      taskId: 'task-race',
      topicId: 'topic-race',
      conversationKey: 'race-conversation',
    })
    await pendingMessage
    await waitFor(() => output.state.texts.some(item => item.text.startsWith('任务已完成 · 任务编号 #9 · task task-race · 竞态任务')))
    expect(output.state.texts.filter(item => item.text.startsWith('任务已完成 · '))).toHaveLength(1)

    queue.push(completed)
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(output.state.texts.filter(item => item.text.startsWith('任务已完成 · '))).toHaveLength(1)
    await runtime.stop()
  })

  it('routes approval events through the same task-tree resolver', async () => {
    const queue = new EventQueue()
    const { runtime, output } = await startRuntime({
      queue,
      message: async message => ({
        accepted: true,
        requestId: message.requestId,
        taskId: 'task-root-approval',
        topicId: 'topic-shared',
      }),
    })
    await runtime.handleFeishuMessage({
      senderId: 'u1', chatId: 'chat-a', chatType: 'group', threadId: 'thread-a', messageId: 'm-a',
      connectorId: 'feishu-owner', text: 'root',
    })
    queue.push(taskEvent({
      type: 'task.accepted',
      eventId: 'event-child-accepted',
      sequence: 2,
      taskId: 'task-child-approval',
      parentTaskId: 'task-root-approval',
      rootTaskId: 'task-root-approval',
      connectorId: 'feishu-owner',
      taskRef: '2',
      queuePosition: 1,
    }))
    await waitFor(() => runtime.targetForTask('task-child-approval')?.conversation.id === 'chat-a:thread-a')

    queue.push({
      type: 'approval',
      event: approvalEvent(permissionApproval, {
        type: 'approval.requested',
        eventId: 'approval-child-requested',
        sequence: 3,
        taskId: 'task-child-approval',
        connectorId: 'feishu-owner',
        conversationKey: 'child-conversation',
      }),
    })
    await waitFor(() => output.state.cards.some(item => JSON.stringify(item.card).includes('工具权限审批')))
    const approvalCard = output.state.cards.find(item => JSON.stringify(item.card).includes('Allow a network request'))
    expect(approvalCard?.target.conversation.id).toBe('chat-a:thread-a')
    await runtime.stop()
  })

  it('keeps new-session descendant tasks, artifacts and approvals on the current window', async () => {
    const queue = new EventQueue()
    const { runtime, output } = await startRuntime({
      queue,
      message: async message => ({
        accepted: true,
        requestId: message.requestId,
        taskId: message.text === 'new session' ? 'task-new-session' : 'task-old-session',
        topicId: 'topic-shared',
        conversationKey: `conv:${message.conversation.id}`,
      }),
    })
    const window = {
      senderId: 'u1', chatId: 'chat-current', chatType: 'group', threadId: 'thread-current',
      messageId: 'm-current', connectorId: 'feishu-owner',
    }
    await runtime.handleFeishuMessage({ ...window, text: 'old session' })
    await runtime.handleFeishuMessage({ ...window, messageId: 'm-current-2', text: 'new session' })

    queue.push(taskEvent({
      type: 'task.progress',
      eventId: 'event-new-child-progress',
      sequence: 4,
      taskId: 'task-new-child',
      parentTaskId: 'task-new-session',
      rootTaskId: 'task-new-session',
      connectorId: 'feishu-owner',
      conversationKey: 'conv:chat-current:thread-current',
      stage: 'running',
      label: 'child running',
    }))
    await waitFor(() => runtime.targetForTask('task-new-child')?.conversation.id === 'chat-current:thread-current')

    queue.push(taskEvent({
      type: 'artifact.created',
      eventId: 'event-new-child-artifact',
      sequence: 5,
      taskId: 'task-new-child',
      parentTaskId: 'task-new-session',
      rootTaskId: 'task-new-session',
      connectorId: 'feishu-owner',
      artifact: { id: 'artifact-new-child', taskId: 'task-new-child', fileName: 'report.md', bytes: 4, final: true },
    }))
    await new Promise(resolve => setTimeout(resolve, 20))
    // Worker artifacts are suppressed by default in summary-only mode.
    expect(output.state.files).toHaveLength(0)
    expect(output.state.cards.every(item => item.target.conversation.id === 'chat-current:thread-current')).toBe(true)

    queue.push({
      type: 'approval',
      event: approvalEvent(permissionApproval, {
        type: 'approval.requested',
        eventId: 'approval-new-child',
        sequence: 6,
        taskId: 'task-new-child',
        connectorId: 'feishu-owner',
        conversationKey: 'conv:chat-current:thread-current',
      }),
    })
    await waitFor(() => output.state.cards.some(item => JSON.stringify(item.card).includes('工具权限审批')))
    expect(output.state.cards.every(item => item.target.conversation.id === 'chat-current:thread-current')).toBe(true)
    await runtime.stop()
  })
})
