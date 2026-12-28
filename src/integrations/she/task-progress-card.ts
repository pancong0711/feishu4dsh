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
import { normalizeTaskTerminalTitle } from './task-terminal.js'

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

function taskNumberLabel(view: TaskProgressView): string {
  if (view.seq !== undefined) return `#${String(view.seq)}`
  if (view.taskRef !== undefined && view.taskRef !== '') return `#${view.taskRef}`
  return `#${view.taskId.slice(-8)}`
}

function taskTitle(view: TaskProgressView): string {
  return `任务编号 ${taskNumberLabel(view)} · ${normalizeTaskTerminalTitle(view.title)} · ${statusLabel(view.status)}`
}

function identityLines(view: TaskProgressView): string[] {
  return [
    `**task：**\`${view.taskId}\``,
    `**标题：**${normalizeTaskTerminalTitle(view.title)}`,
    ...(view.seq === undefined ? [] : [`**任务编号：**#${String(view.seq)}`]),
    ...(view.taskRef === undefined || view.taskRef === '' ? [] : [`**任务引用：**#${view.taskRef}`]),
    ...(view.parentTaskId === undefined ? [] : [`**Parent：**\`${view.parentTaskId}\``]),
    ...(view.rootTaskId === undefined ? [] : [`**Root：**\`${view.rootTaskId}\``]),
    ...(view.resultPath === undefined || view.resultPath === '' ? [] : [`**Result path：**\`${view.resultPath}\``]),
  ]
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
  elements.push(markdownElement(identityLines(view).join('\n')))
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



/**
 * Platform-neutral Markdown projection of one folded task for native cards
 * (DingTalk AI Card). It keeps the same identity/status/elapsed/error semantics
 * as the Feishu card without depending on any Feishu card JSON shape.
 */
export function taskProgressCardMarkdown(
  view: TaskProgressView,
  mode: Exclude<TaskProgressMode, 'verbose'>,
): string {
  const stage = terminalStatus(view.status) ? undefined : stageLabel(view.currentStage)
  const identity = [
    `**task：** \`${view.taskId}\``,
    `**标题：** ${normalizeTaskTerminalTitle(view.title)}`,
    ...(view.seq === undefined ? [] : [`**任务编号：** #${String(view.seq)}`]),
    ...(view.taskRef === undefined || view.taskRef === '' ? [] : [`**任务引用：** #${view.taskRef}`]),
    ...(view.parentTaskId === undefined ? [] : [`**Parent：** \`${view.parentTaskId}\``]),
    ...(view.rootTaskId === undefined ? [] : [`**Root：** \`${view.rootTaskId}\``]),
    ...(view.resultPath === undefined || view.resultPath === '' ? [] : [`**Result path：** \`${view.resultPath}\``]),
  ].join(' · ')
  const statusLine = [
    `**状态：** ${statusLabel(view.status)}`,
    ...(stage === undefined ? [] : [`**阶段：** ${stage}`]),
    ...(view.queuePosition === undefined ? [] : [`**排队：** #${String(view.queuePosition)}`]),
    `**已耗时：** ${elapsedText(view)}`,
  ].join(' · ')
  const sections: string[] = [
    `### ${taskTitle(view)}`,
    identity,
    statusLine,
  ]
  if (view.summary !== undefined && view.summary !== '') {
    sections.push(`**摘要：** ${view.summary}`)
  }
  if (view.latestError !== undefined) {
    sections.push(`**错误：** ${view.latestError.message}`)
  }
  if (mode === 'collapse' && view.history.length > 0) {
    const recent = view.history.slice(-12)
    const lines = recent.map(entry => `- ${entry.text}`)
    const omitted = view.history.length - recent.length
    if (omitted > 0) lines.push(`- …另有 ${String(omitted)} 条过程记录`)
    sections.push(['**过程记录：**', ...lines].join('\n'))
  }
  if (view.artifactCount > 0) {
    sections.push(view.finalArtifactCount > 0
      ? `**产物：** 已生成 ${String(view.artifactCount)} 个，其中 ${String(view.finalArtifactCount)} 个为最终输出`
      : `**产物：** 已生成 ${String(view.artifactCount)} 个过程产物`)
  }
  return sections.join('\n\n')
}

/** One concise text fallback when the status card cannot be updated. */
export function taskProgressFallbackText(view: TaskProgressView): string {
  const stage = terminalStatus(view.status) ? undefined : stageLabel(view.currentStage)
  return [
    `任务编号 ${taskNumberLabel(view)} · task ${view.taskId} · ${normalizeTaskTerminalTitle(view.title)}：${statusLabel(view.status)}`,
    ...(view.queuePosition === undefined ? [] : [`排队 #${String(view.queuePosition)}`]),
    ...(stage === undefined ? [] : [`阶段：${stage}`]),
    `已耗时：${elapsedText(view)}`,
    ...(view.latestError === undefined ? [] : [`错误：${view.latestError.message}`]),
  ].join(' · ')
}

/**
 * Concise mid-task text for text-only channels (DingTalk). Unlike the terminal
 * fallback, it includes the most recent observable step (progress/tool/artifact)
 * so a long-running task does not stay silent until completion.
 */
export function taskProgressNoticeText(view: TaskProgressView): string {
  const base = taskProgressFallbackText(view)
  if (terminalStatus(view.status) || view.status === 'needs_attention') return base
  const latest = view.history[view.history.length - 1]
  if (latest === undefined || latest.text === '') return base
  return `${base} · 最近：${latest.text}`
}
