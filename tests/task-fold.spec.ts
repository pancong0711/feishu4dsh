import { describe, expect, it } from 'vitest'
import { GATEWAY_V1_FIXTURES, type GatewayTaskEvent, type RenderTarget } from '@she/protocol'
import {
  FileTaskFoldStore,
  MemoryTaskFoldStore,
  markArtifactSent,
  markFinalTextSent,
  reduceTaskFold,
  taskFoldView,
} from '../src/integrations/she/task-fold.js'
import { taskProgressCard, taskProgressFallbackText } from '../src/integrations/she/task-progress-card.js'
import { mkdtemp, rm } from 'node:fs/promises'
import { stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const target: RenderTarget = {
  conversation: { id: 'chat-1', kind: 'dm' },
  replyTo: { messageId: 'message-1' },
}

function fixture(index: number): GatewayTaskEvent {
  return GATEWAY_V1_FIXTURES.taskEvents[index]!
}

const artifactEvent = GATEWAY_V1_FIXTURES.artifactEvent
const completedEvent = GATEWAY_V1_FIXTURES.completedEvent
const failedEvent = GATEWAY_V1_FIXTURES.failedEvent

describe('task fold reducer', () => {
  it('folds one task into one state and accumulates final text', () => {
    let state = reduceTaskFold(undefined, fixture(0), target, { now: 10 }).state
    state = reduceTaskFold(state, fixture(1), target, { now: 20 }).state
    state = reduceTaskFold(state, fixture(2), target, { now: 30 }).state
    state = reduceTaskFold(state, fixture(3), target, { now: 40 }).state
    state = reduceTaskFold(state, artifactEvent, target, { now: 50 }).state
    const completed = reduceTaskFold(state, completedEvent, target, { now: 60 })

    expect(completed.state.taskId).toBe('task-fixture-1')
    expect(completed.state.status).toBe('completed')
    expect(completed.state.currentStage).toBe('Executing')
    expect(completed.finalText).toBe('The final answer is streamed through agent.delta(text).')
    expect(completed.finalArtifacts).toHaveLength(1)
    expect(completed.finalArtifacts[0]?.artifact.kind).toBe('report')
    expect(completed.state.history.map(entry => entry.kind)).toEqual([
      'accepted', 'progress', 'tool', 'artifact', 'summary',
    ])
  })

  it('deduplicates eventId and ignores stale sequences', () => {
    const accepted = reduceTaskFold(undefined, fixture(0), target, { now: 10 }).state
    const duplicate = reduceTaskFold(accepted, fixture(0), target, { now: 20 })
    expect(duplicate.changed).toBe(false)
    const stale = reduceTaskFold(accepted, {
      ...fixture(1),
      sequence: 0,
    }, target, { now: 20 })
    expect(stale.changed).toBe(false)
    const next = reduceTaskFold(accepted, fixture(1), target, { now: 20 })
    expect(next.changed).toBe(true)
    expect(next.state.lastSequence).toBe(2)
  })

  it('merges repeated progress text and tolerates unknown stages', () => {
    const accepted = reduceTaskFold(undefined, fixture(0), target).state
    const first = reduceTaskFold(accepted, {
      ...fixture(1),
      stage: 'future-stage',
      label: 'Future',
      detail: 'still working',
    }, target)
    const duplicate = reduceTaskFold(first.state, {
      ...fixture(1),
      eventId: 'progress-2',
      sequence: 3,
      stage: 'future-stage',
      label: 'Future',
      detail: 'still working',
    }, target)
    expect(duplicate.state.currentStage).toBe('Future')
    expect(duplicate.state.history.filter(entry => entry.kind === 'progress')).toHaveLength(1)
  })

  it('keeps needs_attention open and continues after clarification progress', () => {
    const accepted = reduceTaskFold(undefined, fixture(0), target).state
    const needs = reduceTaskFold(accepted, {
      ...failedEvent,
      outcome: 'needs_attention',
      terminal: false,
      error: { code: 'internal', message: 'need input', retryable: true },
    }, target)
    expect(needs.state.status).toBe('needs_attention')
    const resumed = reduceTaskFold(needs.state, {
      ...fixture(1),
      eventId: 'progress-after-clarify',
      sequence: 12,
      stage: 'running',
      label: 'Resumed',
    }, target)
    expect(resumed.state.status).toBe('running')
    expect(resumed.state.history.some(entry => entry.text.includes('Resumed'))).toBe(true)
  })

  it('maps cancelled and sends final text at most once', () => {
    let state = reduceTaskFold(undefined, fixture(0), target).state
    state = reduceTaskFold(state, fixture(2), target).state
    const failed = reduceTaskFold(state, {
      ...failedEvent,
      outcome: 'cancelled',
      terminal: true,
    }, target)
    expect(failed.state.status).toBe('cancelled')
    expect(failed.finalText).toBe('The final answer is streamed through agent.delta(text).')
    const marked = markFinalTextSent(failed.state)
    expect(reduceTaskFold(marked, {
      ...failedEvent,
      eventId: 'event-cancelled-replay',
      sequence: 11,
    }, target).finalText).toBeUndefined()
  })

  it('marks final artifact delivery exactly once', () => {
    const accepted = reduceTaskFold(undefined, fixture(0), target).state
    const artifact = reduceTaskFold(accepted, artifactEvent, target)
    expect(artifact.finalArtifacts).toHaveLength(0)
    const completed = reduceTaskFold(artifact.state, completedEvent, target)
    expect(completed.finalArtifacts).toHaveLength(1)
    const marked = markArtifactSent(completed.state, completed.finalArtifacts[0]!.artifact)
    const replay = reduceTaskFold(marked, {
      ...completedEvent,
      eventId: 'task-completed-replay',
      sequence: 10,
    }, target)
    expect(replay.finalArtifacts).toHaveLength(0)
  })

  it('persists fold state to a 0600-backed file store', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'task-fold-'))
    try {
      const store = new FileTaskFoldStore(dir)
      const state = reduceTaskFold(undefined, fixture(0), target, { now: 10 }).state
      await store.save(state)
      expect(await store.load(state.taskId)).toMatchObject({
        taskId: state.taskId,
        lastSequence: 1,
        status: 'accepted',
      })
      const files = await import('node:fs/promises').then(fs => fs.readdir(dir))
      expect(files).toHaveLength(1)
      const info = await stat(join(dir, files[0]!))
      expect(info.mode & 0o077).toBe(0)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('task progress card', () => {
  const state = reduceTaskFold(undefined, fixture(0), target, { now: 10 }).state
  const view = taskFoldView(state)

  it('renders a collapsed history panel and a compact variant', () => {
    const collapsed = taskProgressCard(view, 'collapse') as { elements: Array<{ tag?: string }> }
    const compact = taskProgressCard(view, 'compact') as { elements: Array<{ tag?: string }> }
    expect(collapsed.elements.some(element => element.tag === 'collapsible_panel')).toBe(true)
    expect(compact.elements.some(element => element.tag === 'collapsible_panel')).toBe(false)
  })

  it('builds a stable fallback line', () => {
    expect(taskProgressFallbackText(view)).toContain('已接收')
    expect(taskProgressFallbackText(view)).toContain('排队')
  })

  it('keeps the in-memory store independent', async () => {
    const store = new MemoryTaskFoldStore()
    await store.save(state)
    expect((await store.load(state.taskId))?.taskId).toBe(state.taskId)
  })
})
