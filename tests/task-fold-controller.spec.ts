import { describe, expect, it } from 'vitest'
import { GATEWAY_V1_FIXTURES, type GatewayTaskEvent, type RenderTarget } from '@she/protocol'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  FileTaskFoldStore,
  MemoryTaskFoldStore,
  type TaskProgressView,
  type TaskFoldFinalArtifact,
} from '../src/integrations/she/task-fold.js'
import { TaskFoldController, type TaskFoldRenderer } from '../src/integrations/she/task-fold-controller.js'
import { taskProgressFallbackText } from '../src/integrations/she/task-progress-card.js'

const target: RenderTarget = { conversation: { id: 'chat-1', kind: 'dm' } }
const events = GATEWAY_V1_FIXTURES.taskEvents
const artifactEvent = GATEWAY_V1_FIXTURES.artifactEvent
const completedEvent = GATEWAY_V1_FIXTURES.completedEvent
const failedEvent = GATEWAY_V1_FIXTURES.failedEvent
const interactionEvent = GATEWAY_V1_FIXTURES.interactionEvent
const approvalEvent = GATEWAY_V1_FIXTURES.approvalEvent
const approvalResolvedEvent = GATEWAY_V1_FIXTURES.approvalResolvedEvent

function renderer() {
  const statuses: TaskProgressView[] = []
  const finals: string[] = []
  const artifacts: string[] = []
  const immediate: string[] = []
  let nextCard = 0
  const impl: TaskFoldRenderer = {
    canUpdateStatus: true,
    async renderStatus(_target, view) {
      statuses.push(view)
      nextCard += 1
      return { messageId: `card-${String(nextCard)}` }
    },
    async renderFinalText(_target, text) {
      finals.push(text)
    },
    async renderFinalArtifact(_target, delivery: TaskFoldFinalArtifact) {
      artifacts.push(delivery.artifact.fileName)
    },
    async renderImmediate(event: GatewayTaskEvent) {
      immediate.push(event.type)
    },
  }
  return { impl, statuses, finals, artifacts, immediate }
}

describe('task fold controller', () => {
  it('folds status updates, sends final text once and final artifact once', async () => {
    const output = renderer()
    const controller = new TaskFoldController({
      store: new MemoryTaskFoldStore(),
      renderer: output.impl,
      mode: 'collapse',
      throttleMs: 100_000,
      maxStatusAttempts: 1,
    })

    await controller.accept(events[0]!, target)
    await controller.accept(events[1]!, target)
    await controller.accept(events[2]!, target)
    await controller.accept(artifactEvent!, target)
    expect(output.statuses).toHaveLength(1)
    expect(output.finals).toEqual([])
    expect(output.artifacts).toEqual([])

    await controller.accept(completedEvent!, target)
    await controller.flushStatus('task-fixture-1')
    expect(output.statuses.length).toBeGreaterThanOrEqual(2)
    expect(output.finals).toEqual(['The final answer is streamed through agent.delta(text).'])
    expect(output.artifacts).toEqual(['report-fixture-1.md'])
    expect(output.statuses.at(-1)?.status).toBe('completed')

    // Replaying the same events must not send anything again.
    for (const event of [events[0]!, events[2]!, artifactEvent!, completedEvent!]) {
      await controller.accept({ ...event, sequence: event.sequence + 100, eventId: `${event.eventId}-replay` }, target)
    }
    await controller.flushStatus('task-fixture-1')
    expect(output.finals).toEqual(['The final answer is streamed through agent.delta(text).'])
    expect(output.artifacts).toEqual(['report-fixture-1.md'])
    await controller.stop()
  })

  it('routes approval and interaction events immediately instead of folding them', async () => {
    const output = renderer()
    const controller = new TaskFoldController({
      store: new MemoryTaskFoldStore(),
      renderer: output.impl,
      mode: 'collapse',
      throttleMs: 100_000,
      maxStatusAttempts: 1,
    })
    await controller.accept(events[0]!, target)
    await controller.accept(interactionEvent, target)
    await controller.accept(approvalEvent, target)
    await controller.accept(approvalResolvedEvent, target)
    expect(output.immediate).toEqual([
      'interaction.requested',
      'approval.requested',
      'approval.resolved',
    ])
    await controller.stop()
  })

  it('shows needs_attention and resumes on later progress', async () => {
    const output = renderer()
    const controller = new TaskFoldController({
      store: new MemoryTaskFoldStore(),
      renderer: output.impl,
      mode: 'collapse',
      throttleMs: 100_000,
      maxStatusAttempts: 1,
    })
    await controller.accept(events[0]!, target)
    await controller.accept({
      ...failedEvent!,
      eventId: 'needs-attention',
      sequence: 2,
      outcome: 'needs_attention',
      terminal: false,
      error: { code: 'internal', message: 'need input', retryable: true },
    }, target)
    await controller.flushStatus('task-fixture-1')
    expect(output.statuses.at(-1)?.status).toBe('needs_attention')
    await controller.accept({
      ...events[1]!,
      eventId: 'resume-progress',
      sequence: 3,
      label: 'Resumed',
    }, target)
    await controller.flushStatus('task-fixture-1')
    expect(output.statuses.at(-1)?.status).toBe('running')
    await controller.stop()
  })

  it('falls back to one terminal status text with full identity when card updates keep failing', async () => {
    let statusAttempts = 0
    let fallbacks = 0
    let fallbackView: TaskProgressView | undefined
    const controller = new TaskFoldController({
      store: new MemoryTaskFoldStore(),
      renderer: {
        canUpdateStatus: true,
        async renderStatus() {
          statusAttempts += 1
          throw new Error('patch failed')
        },
        async renderFallbackStatus(_target, view) {
          fallbacks += 1
          fallbackView = view
        },
        async renderFinalText() {},
        async renderFinalArtifact() {},
        async renderImmediate() {},
      },
      mode: 'collapse',
      throttleMs: 100_000,
      maxStatusAttempts: 1,
    })
    await controller.accept({ ...events[0]!, title: '迁移脚本', seq: 7 } as typeof events[number], target)
    await controller.accept({ ...completedEvent!, title: '迁移脚本', seq: 7 } as typeof events[number], target)
    expect(statusAttempts).toBe(2)
    expect(fallbacks).toBe(1)
    expect(fallbackView).toMatchObject({ taskId: 'task-fixture-1', title: '迁移脚本', seq: 7, status: 'completed' })
    expect(taskProgressFallbackText(fallbackView!)).toContain('任务编号 #7 · task task-fixture-1 · 迁移脚本：已完成')
    await controller.stop()
  })
})


describe('task fold restart idempotency', () => {
  it('does not resend final text or artifact after a fresh controller restarts', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'task-fold-controller-'))
    const store = new FileTaskFoldStore(dir)
    try {
      const first = renderer()
      const controller1 = new TaskFoldController({
        store,
        renderer: first.impl,
        mode: 'collapse',
        throttleMs: 100_000,
        maxStatusAttempts: 1,
      })
      for (const event of [events[0]!, events[2]!, artifactEvent!, completedEvent!]) {
        await controller1.accept(event, target)
      }
      await controller1.flushStatus('task-fixture-1')
      expect(first.finals).toHaveLength(1)
      expect(first.artifacts).toHaveLength(1)
      await controller1.stop()

      const second = renderer()
      const controller2 = new TaskFoldController({
        store,
        renderer: second.impl,
        mode: 'collapse',
        throttleMs: 100_000,
        maxStatusAttempts: 1,
      })
      await controller2.accept({
        ...completedEvent!,
        eventId: 'event-fixture-completed-replay',
        sequence: 20,
      }, target)
      await controller2.flushStatus('task-fixture-1')
      expect(second.finals).toEqual([])
      expect(second.artifacts).toEqual([])
      await controller2.stop()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})


describe('task fold controller without status update capability', () => {
  it('emits an initial summary and a terminal summary for text-only channels', async () => {
    const statuses: TaskProgressView[] = []
    const finals: string[] = []
    const controller = new TaskFoldController({
      store: new MemoryTaskFoldStore(),
      renderer: {
        canUpdateStatus: false,
        async renderStatus(_target, view) {
          statuses.push(view)
        },
        async renderFinalText(_target, text) {
          finals.push(text)
        },
        async renderFinalArtifact() {},
        async renderImmediate() {},
      },
      mode: 'collapse',
      throttleMs: 100_000,
      maxStatusAttempts: 1,
    })
    await controller.accept(events[0]!, target)
    expect(statuses).toHaveLength(1)
    expect(statuses[0]?.status).toBe('accepted')
    await controller.accept(events[1]!, target)
    await controller.accept(events[2]!, target)
    // The mid-task summary is coalesced behind the throttle timer, not sent
    // as a burst for every event.
    expect(statuses).toHaveLength(1)
    await controller.accept(completedEvent!, target)
    expect(statuses).toHaveLength(2)
    expect(statuses[1]?.status).toBe('completed')
    expect(finals).toHaveLength(1)
    await controller.stop()
  })

  it('sends a throttled mid-task summary when progress and tool events change', async () => {
    const statuses: TaskProgressView[] = []
    const controller = new TaskFoldController({
      store: new MemoryTaskFoldStore(),
      renderer: {
        canUpdateStatus: false,
        async renderStatus(_target, view) {
          statuses.push(view)
        },
        async renderFinalText() {},
        async renderFinalArtifact() {},
        async renderImmediate() {},
      },
      mode: 'collapse',
      throttleMs: 1,
      maxStatusAttempts: 1,
    })
    await controller.accept(events[0]!, target)
    expect(statuses).toHaveLength(1)
    await controller.accept(events[1]!, target)
    await new Promise(resolve => setTimeout(resolve, 15))
    expect(statuses).toHaveLength(2)
    expect(statuses[1]?.status).toBe('running')
    expect(statuses[1]?.currentStage).toBe('Executing')

    await controller.accept(events[3]!, target)
    await new Promise(resolve => setTimeout(resolve, 15))
    expect(statuses).toHaveLength(3)
    expect(statuses[2]?.history.at(-1)?.text).toContain('shell')
    await controller.stop()
  })
})

describe('task fold controller text budget and accepted receipts', () => {
  it('caps non-terminal text summaries while always delivering the terminal status', async () => {
    const statuses: TaskProgressView[] = []
    const controller = new TaskFoldController({
      store: new MemoryTaskFoldStore(),
      renderer: {
        canUpdateStatus: false,
        async renderStatus(_target, view) {
          statuses.push(view)
        },
        async renderFinalText() {},
        async renderFinalArtifact() {},
        async renderImmediate() {},
      },
      mode: 'collapse',
      throttleMs: 100_000,
      maxStatusAttempts: 1,
      maxTextStatusUpdates: 2,
    })
    await controller.accept(events[0]!, target)
    await controller.accept({ ...events[1]!, eventId: 'progress-1', sequence: 2, detail: 'step one' }, target)
    await controller.flushStatus('task-fixture-1')
    expect(statuses.map(view => view.status)).toEqual(['accepted', 'running'])

    await controller.accept({ ...events[1]!, eventId: 'progress-2', sequence: 3, detail: 'step two' }, target)
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(statuses.map(view => view.status)).toEqual(['accepted', 'running'])

    await controller.accept(completedEvent!, target)
    expect(statuses.map(view => view.status)).toEqual(['accepted', 'running', 'completed'])
    await controller.stop()
  })

  it('injects an accepted receipt card id so the first task event updates the same card', async () => {
    const calls: Array<{ readonly status: string; readonly messageId?: string }> = []
    const controller = new TaskFoldController({
      store: new MemoryTaskFoldStore(),
      renderer: {
        canUpdateStatus: true,
        async renderStatus(_target, view, _mode, messageId) {
          calls.push({ status: view.status, ...(messageId === undefined ? {} : { messageId }) })
          return { messageId: messageId ?? 'new-card' }
        },
        async renderFinalText() {},
        async renderFinalArtifact() {},
        async renderImmediate() {},
      },
      mode: 'collapse',
      throttleMs: 100_000,
      maxStatusAttempts: 1,
    })
    await controller.noteAcceptedReceipt('task-fixture-1', async () => ({
      mode: 'card' as const,
      messageId: 'receipt-card',
    }))
    await controller.accept(events[0]!, target)
    await controller.flushStatus('task-fixture-1')
    expect(calls).toEqual([{ status: 'accepted', messageId: 'receipt-card' }])
    await controller.stop()
  })

  it('does not create a receipt when a task event already established the card', async () => {
    let receiptCreated = 0
    const controller = new TaskFoldController({
      store: new MemoryTaskFoldStore(),
      renderer: {
        canUpdateStatus: true,
        async renderStatus() { return { messageId: 'event-card' } },
        async renderFinalText() {},
        async renderFinalArtifact() {},
        async renderImmediate() {},
      },
      mode: 'collapse',
      throttleMs: 100_000,
      maxStatusAttempts: 1,
    })
    await controller.accept(events[0]!, target)
    await controller.noteAcceptedReceipt('task-fixture-1', async () => {
      receiptCreated += 1
      return { mode: 'card' as const, messageId: 'receipt-card' }
    })
    expect(receiptCreated).toBe(0)
    await controller.stop()
  })

  it('suppresses the accepted summary after a text receipt but still sends the next progress', async () => {
    const statuses: TaskProgressView[] = []
    const controller = new TaskFoldController({
      store: new MemoryTaskFoldStore(),
      renderer: {
        canUpdateStatus: false,
        async renderStatus(_target, view) { statuses.push(view) },
        async renderFinalText() {},
        async renderFinalArtifact() {},
        async renderImmediate() {},
      },
      mode: 'collapse',
      throttleMs: 100_000,
      maxStatusAttempts: 1,
    })
    await controller.noteAcceptedReceipt('task-fixture-1', async () => ({ mode: 'text' as const }))
    await controller.accept(events[0]!, target)
    expect(statuses).toEqual([])
    await controller.accept({ ...events[1]!, eventId: 'after-receipt-progress', sequence: 2 }, target)
    await controller.flushStatus('task-fixture-1')
    expect(statuses).toHaveLength(1)
    expect(statuses[0]?.status).toBe('running')
    await controller.stop()
  })
})
