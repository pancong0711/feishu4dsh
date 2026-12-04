/**
 * Feishu card builder for one folded task-progress state.
 *
 * Presentation is local to feishu4dsh: SHE supplies semantic task events only.
 * @module feishu4dsh/integrations/she/task-progress-card
 */

import {
  card,
  collapsiblePanel,
  markdownElement,
  noteElement,
  type CardTemplate,
} from '../../channel/index.js'
import type { TaskProgressMode, TaskProgressView } from './task-fold.js'

function statusLabel(status: TaskProgressView['status']): string {
  switch (status) {
    case 'accepted': return '已接收'
    case 'running': return '执行中'
    case 'completed': return '已完成'
    case 'failed': return '失败'
    case 'cancelled': return '已取消'
    case 'interrupted': return '已中断'
    case 'needs_attention': return '等待补充信息'
  }
}

function terminalStatus(status: TaskProgressView['status']): boolean {
  return status === 'completed'
    || status === 'failed'
    || status === 'cancelled'
    || status === 'interrupted'
}

function stageLabel(stage: string | undefined): string | undefined {
  if (stage === undefined || stage === '') return undefined
  switch (stage) {
    case 'queued': return '排队中'
    case 'dispatching': return '准备执行'
    case 'submitted': return '已提交'
    case 'running': return '执行中'
    case 'claimed': return '已领取'
    default: return stage
  }
}

function templateFor(status: TaskProgressView['status']): CardTemplate {
  switch (status) {
    case 'completed': return 'green'
    case 'failed': return 'red'
    case 'cancelled':
    case 'interrupted':
    case 'needs_attention': return 'orange'
    default: return 'blue'
  }
}

function elapsedText(view: TaskProgressView): string {
  const milliseconds = Math.max(0, view.updatedAt - view.acceptedAt)
  const seconds = Math.floor(milliseconds / 1_000)
  if (seconds < 60) return `${String(seconds)} 秒`
  const minutes = Math.floor(seconds / 60)
  const remainder = seconds % 60
  return `${String(minutes)} 分 ${String(remainder)} 秒`
}

function taskTitle(view: TaskProgressView): string {
  const ref = view.taskRef === undefined || view.taskRef === ''
    ? view.taskId.slice(-8)
    : `#${view.taskRef}`
  return `任务 ${ref} · ${statusLabel(view.status)}`
}

function historyText(view: TaskProgressView): string {
  return view.history.map(entry => `- ${entry.text}`).join('\n')
}

/**
 * Build one Feishu status card.
 *
 * - `collapse`: current state visible, history in a collapsible panel.
 * - `compact`: one concise status line, no history panel.
 * - `verbose` is intentionally not routed here (legacy per-event mode).
 */
export function taskProgressCard(view: TaskProgressView, mode: Exclude<TaskProgressMode, 'verbose'>): object {
  const elements: object[] = []
  const stage = terminalStatus(view.status) ? undefined : stageLabel(view.currentStage)
  const statusLine = [
    `**状态：**${statusLabel(view.status)}`,
    ...(stage === undefined ? [] : [`**阶段：**${stage}`]),
    `**已耗时：**${elapsedText(view)}`,
  ].join('  ·  ')
  elements.push(markdownElement(statusLine))

  if (view.summary !== undefined && view.summary !== '') {
    elements.push(noteElement(`摘要：${view.summary}`))
  }
  if (view.latestError !== undefined) {
    elements.push(noteElement(`错误：${view.latestError.message}`))
  }
  if (mode === 'collapse' && view.history.length > 0) {
    elements.push(collapsiblePanel({
      title: `过程记录（${String(view.history.length)}）`,
      content: historyText(view),
      expanded: false,
    }))
  }
  if (view.artifactCount > 0) {
    elements.push(noteElement(
      view.finalArtifactCount > 0
        ? `已生成 ${String(view.artifactCount)} 个产物，其中 ${String(view.finalArtifactCount)} 个为最终输出`
        : `已生成 ${String(view.artifactCount)} 个过程产物`,
    ))
  }
  return card(
    { title: taskTitle(view), template: templateFor(view.status) },
    elements,
  )
}


/** One concise text fallback when the status card cannot be updated. */
export function taskProgressFallbackText(view: TaskProgressView): string {
  const stage = terminalStatus(view.status) ? undefined : stageLabel(view.currentStage)
  return [
    `任务 ${view.taskRef === undefined ? view.taskId.slice(-8) : `#${view.taskRef}`}：${statusLabel(view.status)}`,
    ...(view.queuePosition === undefined ? [] : [`排队 #${String(view.queuePosition)}`]),
    ...(stage === undefined ? [] : [`阶段：${stage}`]),
    `已耗时：${elapsedText(view)}`,
    ...(view.latestError === undefined ? [] : [`错误：${view.latestError.message}`]),
  ].join(' · ')
}
