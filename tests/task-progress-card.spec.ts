import { describe, expect, it } from 'vitest'
import { GATEWAY_V1_FIXTURES, type GatewayTaskEvent, type RenderTarget } from '@she/protocol'
import { reduceTaskFold, taskFoldView } from '../src/integrations/she/task-fold.js'
import { taskProgressCard, taskProgressFallbackText } from '../src/integrations/she/task-progress-card.js'

const target: RenderTarget = { conversation: { id: 'chat-1', kind: 'group' } }
const BASE_NOW = 1_700_000_000_000

function event(base: GatewayTaskEvent, extra: Record<string, unknown>): GatewayTaskEvent {
  return { ...base, ...extra } as unknown as GatewayTaskEvent
}

function completedView(extra: Record<string, unknown>) {
  let state = reduceTaskFold(undefined, event(GATEWAY_V1_FIXTURES.taskEvents[0]!, extra), target, { now: BASE_NOW + 1_000 }).state
  state = reduceTaskFold(state, event(GATEWAY_V1_FIXTURES.completedEvent, {
    ...extra,
    eventId: 'event-card-completed',
    sequence: 2,
  }), target, { now: BASE_NOW + 13_000 }).state
  return taskFoldView(state)
}

describe('task progress card identity', () => {
  it('shows seq, title, status and full taskId in title/body', () => {
    const view = completedView({
      taskId: 'task-card-123456',
      title: '迁移脚本',
      seq: 7,
      parentTaskId: 'task-parent',
      rootTaskId: 'task-root',
      resultPath: '/shared/worker-1/projects/ws-1/tasks/task-card-123456/result.md',
    })
    const cardObject = taskProgressCard(view, 'collapse')
    const serialized = JSON.stringify(cardObject)
    expect(serialized).toContain('任务编号 #7 · 迁移脚本 · 已完成')
    expect(serialized).toContain('**task：**`task-card-123456`')
    expect(serialized).toContain('**标题：**迁移脚本')
    expect(serialized).toContain('**Parent：**`task-parent`')
    expect(serialized).toContain('**Root：**`task-root`')
    expect(serialized).toContain('**Result path：**`/shared/worker-1/projects/ws-1/tasks/task-card-123456/result.md`')
  })

  it('falls back to 未命名任务 and taskRef/last-8 while retaining full taskId', () => {
    const noSeq = completedView({ taskId: 'task-card-123456', taskRef: '9.2', title: undefined, seq: undefined })
    const cardNoSeq = JSON.stringify(taskProgressCard(noSeq, 'compact'))
    expect(cardNoSeq).toContain('任务编号 #9.2 · 未命名任务 · 已完成')
    expect(cardNoSeq).toContain('**task：**`task-card-123456`')

    const noTitleOrRef = completedView({ taskId: 'task-card-123456', taskRef: undefined, title: undefined, seq: undefined })
    const cardNoRef = JSON.stringify(taskProgressCard(noTitleOrRef, 'compact'))
    expect(cardNoRef).toContain('任务编号 #d-123456 · 未命名任务 · 已完成')
    expect(cardNoRef).toContain('**task：**`task-card-123456`')
  })

  it('builds a terminal fallback line with seq, full taskId, title and status word', () => {
    const view = completedView({
      taskId: 'task-card-123456',
      title: '迁移脚本',
      seq: 7,
      parentTaskId: 'task-parent',
      rootTaskId: 'task-root',
    })
    const fallback = taskProgressFallbackText(view)
    expect(fallback).toContain('任务编号 #7')
    expect(fallback).toContain('task task-card-123456')
    expect(fallback).toContain('迁移脚本：已完成')
    expect(fallback).toContain('已耗时：13 秒')
    expect(fallback).not.toContain('undefined')
  })
})
