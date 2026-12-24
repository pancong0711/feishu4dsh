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

describe('task fold identity and status card (E1/E2)', () => {
  const identity = {
    title: '迁移脚本',
    seq: 7,
    parentTaskId: 'task-parent-1',
    rootTaskId: 'task-root-1',
    sourceAgentId: 'worker-1',
    sourceAgentRole: 'worker' as const,
    resultPath: '/shared/worker-1/projects/ws-1/tasks/task-fixture-1/result.md',
    connectorId: 'feishu-owner',
    principalId: 'ou_principal_1',
    conversationKey: 'chat-1:thread-1',
    topicId: 'topic-1',
  }

  function identified(base: GatewayTaskEvent, extra: Record<string, unknown>): GatewayTaskEvent {
    return { ...base, ...extra } as unknown as GatewayTaskEvent
  }

  it('persists and exposes additive identity fields, merging them only when missing', () => {
    let state = reduceTaskFold(undefined, identified(fixture(0), identity), target, { now: 10 }).state
    state = reduceTaskFold(state, identified(fixture(1), { seq: 99, title: '后写标题', eventId: 'progress-2', sequence: 2 }), target, { now: 20 }).state
    const view = taskFoldView(state)
    expect(view).toMatchObject({
      taskId: 'task-fixture-1',
      title: '迁移脚本',
      seq: 7,
      parentTaskId: 'task-parent-1',
      rootTaskId: 'task-root-1',
      sourceAgentId: 'worker-1',
      sourceAgentRole: 'worker',
      resultPath: identity.resultPath,
      connectorId: 'feishu-owner',
      principalId: 'ou_principal_1',
      conversationKey: 'chat-1:thread-1',
      topicId: 'topic-1',
    })
  })

  it('never lets interaction or approval titles overwrite the task title', () => {
    const accepted = reduceTaskFold(undefined, identified(fixture(0), { title: '真实任务标题', seq: 3 }), target, { now: 10 }).state
    const interaction = GATEWAY_V1_FIXTURES.interactionEvent
    const approval = GATEWAY_V1_FIXTURES.approvalEvent
    const afterInteraction = reduceTaskFold(accepted, identified(interaction, {
      eventId: 'interaction-2',
      sequence: 2,
      title: '交互标题不应成为任务标题',
    }), target, { now: 20 }).state
    const afterApproval = reduceTaskFold(afterInteraction, identified(approval, {
      eventId: 'approval-3',
      sequence: 3,
      title: '审批标题不应成为任务标题',
    }), target, { now: 30 }).state
    expect(taskFoldView(afterApproval).title).toBe('真实任务标题')
    expect(taskFoldView(afterApproval).seq).toBe(3)
  })

  it('works when topicId is absent and keeps old schema-1 state readable', () => {
    const noTopic = identified(fixture(0), { topicId: undefined })
    const state = reduceTaskFold(undefined, noTopic, target, { now: 10 }).state
    expect(state.topicId).toBeUndefined()
    expect(taskFoldView(state).topicId).toBeUndefined()

    const legacy = JSON.parse(JSON.stringify(state)) as Record<string, unknown>
    for (const key of ['title', 'seq', 'parentTaskId', 'rootTaskId', 'sourceAgentId', 'sourceAgentRole', 'resultPath', 'connectorId', 'principalId', 'conversationKey']) {
      delete legacy[key]
    }
    const next = reduceTaskFold(legacy as unknown as typeof state, identified(fixture(1), {
      eventId: 'legacy-progress',
      sequence: 2,
      title: '旧状态补齐标题',
      seq: 12,
    }), target, { now: 20 })
    expect(next.changed).toBe(true)
    expect(taskFoldView(next.state)).toMatchObject({ title: '旧状态补齐标题', seq: 12, status: 'running' })
  })

  it('builds the canonical terminal envelope with seq/title fallbacks from taskRef', () => {
    let state = reduceTaskFold(undefined, identified(fixture(0), {
      taskRef: '7',
      title: undefined,
      seq: undefined,
      topicId: undefined,
    }), target, { now: 10 }).state
    state = reduceTaskFold(state, identified(completedEvent, {
      eventId: 'completed-fallback',
      sequence: 2,
      title: undefined,
      seq: undefined,
    }), target, { now: 20 }).state
    expect(state.terminalEnvelope?.headline).toBe(
      '任务已完成 · 任务编号 #7 · task task-fixture-1 · 未命名任务',
    )
  })

  it('renders status card title/body and fallback with full task identity and result path', () => {
    let state = reduceTaskFold(undefined, identified(fixture(0), identity), target, { now: 10 }).state
    state = reduceTaskFold(state, identified(fixture(1), {
      eventId: 'progress-complete',
      sequence: 2,
      stage: 'running',
      label: '执行中',
    }), target, { now: 20 }).state
    state = reduceTaskFold(state, identified(completedEvent, {
      eventId: 'completed-card',
      sequence: 3,
      title: '迁移脚本',
      seq: 7,
    }), target, { now: 30 }).state
    const view = taskFoldView(state)
    const cardJson = JSON.stringify(taskProgressCard(view, 'collapse'))
    expect(cardJson).toContain('任务编号 #7 · 迁移脚本 · 已完成')
    expect(cardJson).toContain('**task：**')
    expect(cardJson).toContain('task-fixture-1')
    expect(cardJson).toContain('**Parent：**')
    expect(cardJson).toContain('**Root：**')
    expect(cardJson).toContain('**Result path：**')
    expect(cardJson).toContain(identity.resultPath)
    const fallback = taskProgressFallbackText(view)
    expect(fallback).toContain('任务编号 #7')
    expect(fallback).toContain('task task-fixture-1')
    expect(fallback).toContain('迁移脚本')
    expect(fallback).toContain('已完成')
  })
})
