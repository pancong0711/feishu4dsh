/**
 * Task terminal display envelope compatibility layer.
 *
 * SHE owns the canonical task identity and terminal wording. The pinned
 * `@she/protocol` 0.1.4 package exports the canonical `task-terminal` helpers;
 * this module always delegates to them and retains the same-format fallback
 * only for mixed/older optional-package installations. The connector-specific
 * composition below preserves compact `task.report` pointers and Worker
 * attribution without mutating result files, transcripts or model output.
 * @module feishu4dsh/integrations/she/task-terminal
 */

import * as sheProtocol from '@she/protocol'
import type { GatewayMessageResult, GatewayTaskEvent } from '@she/protocol'

export const TASK_TERMINAL_TITLE_MAX_CHARS = 80
export const TASK_TERMINAL_FALLBACK_TITLE = '未命名任务'

export type TaskTerminalStatus =
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'interrupted'
  | 'needs_attention'

export interface TaskTerminalEnvelopeInput {
  readonly taskId: string
  readonly status: TaskTerminalStatus
  readonly title?: string
  readonly seq?: number
  readonly parentTaskId?: string
  readonly rootTaskId?: string
  readonly sourceAgentId?: string
  readonly sourceAgentRole?: 'coordinator' | 'worker'
  readonly resultPath?: string
  readonly summary?: string
}

export interface TaskTerminalEnvelope {
  readonly taskId: string
  readonly status: TaskTerminalStatus
  readonly statusLabel: string
  readonly headline: string
  readonly title: string
  readonly seq?: number
  readonly parentTaskId?: string
  readonly rootTaskId?: string
  readonly sourceAgentId?: string
  readonly sourceAgentRole?: 'coordinator' | 'worker'
  readonly resultPath?: string
  readonly summary?: string
}

/** Additive task identity fields carried by newer SHE gateway events. */
export interface SheTaskIdentityFields {
  readonly title?: string
  readonly seq?: number
  readonly parentTaskId?: string
  readonly rootTaskId?: string
  readonly resultPath?: string
  readonly sourceAgentId?: string
  readonly sourceAgentRole?: 'coordinator' | 'worker'
  readonly topicId?: string
  readonly connectorId?: string
  readonly principalId?: string
  readonly conversationKey?: string
  readonly terminalEnvelope?: TaskTerminalEnvelope
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never

/** Gateway task event with optional topic label and additive identity fields. */
export type SheTaskEvent = DistributiveOmit<GatewayTaskEvent, 'topicId'>
  & { readonly topicId?: string }
  & SheTaskIdentityFields

/** Gateway message acknowledgement with optional origin conversation key. */
export type SheMessageResultWithKey = GatewayMessageResult & {
  /** Principal-scoped task origin; newer SHE control planes return this. */
  readonly conversationKey?: string
}

type ProtocolTerminalHelpers = {
  readonly buildTaskTerminalEnvelope?: (input: TaskTerminalEnvelopeInput) => TaskTerminalEnvelope
  readonly taskTerminalMessageText?: (envelope: TaskTerminalEnvelope, body?: string) => string
  readonly normalizeTaskTerminalTitle?: (title?: string) => string
  readonly taskTerminalStatusLabel?: (status: TaskTerminalStatus) => string
}

const protocolTerminal = sheProtocol as unknown as ProtocolTerminalHelpers

const STATUS_LABELS: Readonly<Record<TaskTerminalStatus, string>> = {
  succeeded: '任务已完成',
  failed: '任务失败',
  cancelled: '任务已取消',
  interrupted: '任务已中断',
  needs_attention: '任务等待补充信息',
}

const TERMINAL_STATUSES = new Set<TaskTerminalStatus>([
  'succeeded',
  'failed',
  'cancelled',
  'interrupted',
  'needs_attention',
])

/** Human-readable status word shared with SHE protocol. */
export function taskTerminalStatusLabel(status: TaskTerminalStatus): string {
  const canonical = protocolTerminal.taskTerminalStatusLabel
  if (typeof canonical === 'function') return canonical(status)
  return STATUS_LABELS[status]
}

/** Single-line, bounded task title; empty input falls back to 未命名任务. */
export function normalizeTaskTerminalTitle(title?: string): string {
  const canonical = protocolTerminal.normalizeTaskTerminalTitle
  if (typeof canonical === 'function') return canonical(title)
  const normalized = (title ?? '').replace(/\s+/g, ' ').trim()
  if (normalized === '') return TASK_TERMINAL_FALLBACK_TITLE
  return Array.from(normalized).slice(0, TASK_TERMINAL_TITLE_MAX_CHARS).join('')
}

/** Build the canonical terminal envelope for one task lifecycle state. */
export function buildTaskTerminalEnvelope(input: TaskTerminalEnvelopeInput): TaskTerminalEnvelope {
  const canonical = protocolTerminal.buildTaskTerminalEnvelope
  if (typeof canonical === 'function') return canonical(input)
  const title = normalizeTaskTerminalTitle(input.title)
  const statusLabel = taskTerminalStatusLabel(input.status)
  const seq = input.seq !== undefined && Number.isSafeInteger(input.seq) && input.seq > 0
    ? input.seq
    : undefined
  const headline = `${statusLabel} · 任务编号 #${seq === undefined ? '?' : String(seq)} · task ${input.taskId} · ${title}`
  return {
    taskId: input.taskId,
    status: input.status,
    statusLabel,
    headline,
    title,
    ...(seq === undefined ? {} : { seq }),
    ...(input.parentTaskId === undefined ? {} : { parentTaskId: input.parentTaskId }),
    ...(input.rootTaskId === undefined ? {} : { rootTaskId: input.rootTaskId }),
    ...(input.sourceAgentId === undefined ? {} : { sourceAgentId: input.sourceAgentId }),
    ...(input.sourceAgentRole === undefined ? {} : { sourceAgentRole: input.sourceAgentRole }),
    ...(input.resultPath === undefined ? {} : { resultPath: input.resultPath }),
    ...(input.summary === undefined ? {} : { summary: input.summary }),
  }
}

/** Runtime validation for an envelope delivered by the SHE event stream. */
export function isTaskTerminalEnvelope(value: unknown): value is TaskTerminalEnvelope {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return typeof record.taskId === 'string'
    && typeof record.status === 'string'
    && TERMINAL_STATUSES.has(record.status as TaskTerminalStatus)
    && typeof record.statusLabel === 'string'
    && typeof record.headline === 'string'
    && typeof record.title === 'string'
    && (record.seq === undefined || typeof record.seq === 'number')
}

/** Prefix a visible terminal message with the canonical header exactly once. */
export function taskTerminalMessageText(envelope: TaskTerminalEnvelope, body?: string): string {
  const canonical = protocolTerminal.taskTerminalMessageText
  if (typeof canonical === 'function') return canonical(envelope, body)
  const detail = (body ?? '').trim()
  if (detail === '') return envelope.headline
  if (detail === envelope.headline || detail.startsWith(`${envelope.headline}\n`)) return detail
  return `${envelope.headline}\n${detail}`
}

/** Parse a numeric standalone task ref into a display sequence. */
export function taskSeqFromRef(taskRef: string | undefined): number | undefined {
  if (taskRef === undefined || !/^\d+$/.test(taskRef)) return undefined
  const value = Number(taskRef)
  return Number.isSafeInteger(value) && value > 0 ? value : undefined
}

function taskIdentityFromFirstLine(text: string): string | undefined {
  const firstLine = text.split('\n', 1)[0] ?? ''
  const match = /^\[task\s+([^\s\]]+)(?:\s+·\s+[^\]]*)?\]/.exec(firstLine)
  return match?.[1]
}

/**
 * Compose the terminal body without stacking duplicate task identities.
 *
 * `[task <same-id> · <title>]` report pointers are preserved verbatim because
 * SHE's compact `task.report` remains internal instruction text; only a
 * missing identity is added. `workerAgentId` is supplied only when the
 * product explicitly enables worker terminal visibility.
 */
export function composeTaskTerminalText(
  envelope: TaskTerminalEnvelope,
  body?: string,
  options: { readonly workerAgentId?: string } = {},
): string {
  const detail = (body ?? '').trim()
  const attributedHeadline = options.workerAgentId === undefined || options.workerAgentId === ''
    ? envelope.headline
    : `Worker: ${options.workerAgentId} · ${envelope.headline}`
  if (detail === '') return attributedHeadline
  if (detail === envelope.headline) return attributedHeadline
  if (detail.startsWith(`${envelope.headline}\n`)) {
    // Preserve an existing canonical header while still adding Worker
    // attribution when the product opted into visible subtask delivery.
    return `${attributedHeadline}${detail.slice(envelope.headline.length)}`
  }
  if (detail === attributedHeadline || detail.startsWith(`${attributedHeadline}\n`)) return detail
  if (taskIdentityFromFirstLine(detail) === envelope.taskId) return detail
  return taskTerminalMessageText({ ...envelope, headline: attributedHeadline }, detail)
}
