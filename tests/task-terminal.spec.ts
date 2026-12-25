import { describe, expect, it } from 'vitest'
import * as sheProtocol from '@she/protocol'
import {
  buildTaskTerminalEnvelope,
  composeTaskTerminalText,
  normalizeTaskTerminalTitle,
  taskTerminalMessageText,
  taskTerminalStatusLabel,
} from '../src/integrations/she/task-terminal.js'

describe('task terminal envelope compatibility', () => {
  it('maps all five canonical status words and seq fallback', () => {
    expect(taskTerminalStatusLabel('succeeded')).toBe('任务已完成')
    expect(taskTerminalStatusLabel('failed')).toBe('任务失败')
    expect(taskTerminalStatusLabel('cancelled')).toBe('任务已取消')
    expect(taskTerminalStatusLabel('interrupted')).toBe('任务已中断')
    expect(taskTerminalStatusLabel('needs_attention')).toBe('任务等待补充信息')
    const envelope = buildTaskTerminalEnvelope({
      taskId: 'task-123',
      status: 'succeeded',
      title: '  迁移\n脚本  ',
      seq: 7,
    })
    expect(envelope.headline).toBe('任务已完成 · 任务编号 #7 · task task-123 · 迁移 脚本')
    expect(normalizeTaskTerminalTitle('')).toBe('未命名任务')
    expect(Array.from(normalizeTaskTerminalTitle('长'.repeat(100)))).toHaveLength(80)
    expect(buildTaskTerminalEnvelope({ taskId: 'task-1', status: 'failed' }).headline)
      .toBe('任务失败 · 任务编号 #? · task task-1 · 未命名任务')
  })

  it('adds the canonical shell header exactly once', () => {
    const envelope = buildTaskTerminalEnvelope({
      taskId: 'task-1', status: 'succeeded', title: '迁移脚本', seq: 3,
    })
    const once = taskTerminalMessageText(envelope, '正文')
    expect(once).toBe(`${envelope.headline}\n正文`)
    expect(taskTerminalMessageText(envelope, once)).toBe(once)
  })

  it('preserves a same-task compact task.report pointer without stacking identity', () => {
    const envelope = buildTaskTerminalEnvelope({
      taskId: 'task-1', status: 'succeeded', title: '迁移脚本', seq: 3,
    })
    const report = [
      '[task task-1 · 迁移脚本]',
      'status: completed',
      'result: /shared/worker-1/projects/ws-1/tasks/task-1/result.md',
    ].join('\n')
    expect(composeTaskTerminalText(envelope, report)).toBe(report)
  })

  it('adds Worker attribution before the canonical headline when visible', () => {
    const envelope = buildTaskTerminalEnvelope({
      taskId: 'task-1', status: 'succeeded', title: '迁移脚本', seq: 3,
    })
    const body = `正文`
    expect(composeTaskTerminalText(envelope, body, { workerAgentId: 'worker-1' }))
      .toBe(`Worker: worker-1 · ${envelope.headline}\n${body}`)
    expect(composeTaskTerminalText(envelope, `${envelope.headline}\n${body}`, { workerAgentId: 'worker-1' }))
      .toBe(`Worker: worker-1 · ${envelope.headline}\n${body}`)
  })

  it('delegates to the pinned @she/protocol canonical task-terminal helpers', () => {
    expect(typeof sheProtocol.buildTaskTerminalEnvelope).toBe('function')
    expect(typeof sheProtocol.normalizeTaskTerminalTitle).toBe('function')
    expect(typeof sheProtocol.taskTerminalMessageText).toBe('function')
    expect(typeof sheProtocol.taskTerminalStatusLabel).toBe('function')

    const input = {
      taskId: 'task-canonical-1',
      status: 'succeeded' as const,
      title: '  迁移\n脚本  ',
      seq: 12,
      parentTaskId: 'task-root',
      sourceAgentId: 'worker-1',
      sourceAgentRole: 'worker' as const,
    }
    const canonical = sheProtocol.buildTaskTerminalEnvelope(input)
    expect(buildTaskTerminalEnvelope(input)).toEqual(canonical)
    expect(taskTerminalMessageText(canonical, '正文')).toBe(
      sheProtocol.taskTerminalMessageText(canonical, '正文'),
    )
    expect(normalizeTaskTerminalTitle('  迁移\n脚本  ')).toBe(
      sheProtocol.normalizeTaskTerminalTitle('  迁移\n脚本  '),
    )
    expect(taskTerminalStatusLabel('needs_attention')).toBe(
      sheProtocol.taskTerminalStatusLabel('needs_attention'),
    )
  })
})
