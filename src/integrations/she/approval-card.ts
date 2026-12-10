/**
 * Feishu approval-card projection for SHE's top-level approval stream.
 *
 * Approval facts always come from `SheAnyApprovalView`; this module only
 * decides how those facts are displayed and which canonical once-options may
 * be submitted. It never invents option ids and never treats local card state
 * as authoritative.
 * @module feishu4dsh/integrations/she/approval-card
 */

import { card, markdownElement, noteElement, type CardButton, type CardTemplate } from '../../cards.js'
import type {
  SheAnyApprovalView,
  SheApprovalDecision,
  SheApprovalOptionView,
  SheApprovalStatus,
} from './approval-types.js'

export interface SheApprovalCardAction {
  readonly kind: 'she-approval'
  readonly approvalId: string
  readonly decision: SheApprovalDecision | 'cancel'
  readonly optionId?: string
}

export interface SheApprovalCardOptions {
  readonly locale?: 'zh-CN' | 'en-US'
  /** True while an action is in flight; buttons stay disabled. */
  readonly submitting?: boolean
  /** Explicit failure/processing note shown in the card. */
  readonly notice?: string
}

type Locale = NonNullable<SheApprovalCardOptions['locale']>

const LABELS = {
  'zh-CN': {
    permissionTitle: '工具权限审批',
    taskTitle: '任务执行审批',
    summary: '摘要',
    risk: '风险',
    status: '状态',
    tool: '工具',
    actionKind: '动作类型',
    actionPreview: '动作预览',
    command: '命令',
    path: '路径',
    hosts: '目标主机',
    policy: '策略',
    runtime: '运行时',
    agent: 'Agent',
    requestedBy: '申请人',
    expiresAt: '过期时间',
    proposal: '提案',
    goal: '目标',
    scope: '范围',
    planVersion: '计划版本',
    workTasks: '工作任务',
    budget: '预算',
    resolution: '处理结果',
    reason: '原因',
    submitting: '正在提交审批结果，请勿重复点击…',
    unavailableOptions: '当前没有可提交的单次审批选项。',
    sessionOnly: '会话级授权暂不支持，仅展示单次选项。',
    cancel: '取消审批',
    approvalId: '审批 ID',
    unknown: '未知',
  },
  'en-US': {
    permissionTitle: 'Tool permission approval',
    taskTitle: 'Task execution approval',
    summary: 'Summary',
    risk: 'Risk',
    status: 'Status',
    tool: 'Tool',
    actionKind: 'Action kind',
    actionPreview: 'Action preview',
    command: 'Command',
    path: 'Path',
    hosts: 'Hosts',
    policy: 'Policy',
    runtime: 'Runtime',
    agent: 'Agent',
    requestedBy: 'Requested by',
    expiresAt: 'Expires at',
    proposal: 'Proposal',
    goal: 'Goal',
    scope: 'Scope',
    planVersion: 'Plan version',
    workTasks: 'Work tasks',
    budget: 'Budget',
    resolution: 'Resolution',
    reason: 'Reason',
    submitting: 'Submitting approval decision; do not click again…',
    unavailableOptions: 'No canonical once-scoped decision option is available.',
    sessionOnly: 'Session-wide grants are not supported; only once-scoped options are shown.',
    cancel: 'Cancel approval',
    approvalId: 'Approval ID',
    unknown: 'unknown',
  },
} as const

const STATUS_TEXT: Record<SheApprovalStatus, { zh: string; en: string }> = {
  pending: { zh: '待审批', en: 'Pending' },
  approved: { zh: '已批准', en: 'Approved' },
  denied: { zh: '已拒绝', en: 'Denied' },
  expired: { zh: '已过期', en: 'Expired' },
  cancelled: { zh: '已取消', en: 'Cancelled' },
  reply_failed: { zh: '回复失败', en: 'Reply failed' },
}

const RISK_TEXT = {
  low: { zh: '低', en: 'Low' },
  medium: { zh: '中', en: 'Medium' },
  high: { zh: '高', en: 'High' },
  critical: { zh: '严重', en: 'Critical' },
} as const

function labels(locale: Locale): { readonly [K in keyof typeof LABELS['zh-CN']]: string } {
  return LABELS[locale]
}

function bounded(value: unknown, max = 1_200): string {
  const text = typeof value === 'string' ? value : String(value ?? '')
  const cleaned = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim()
  return cleaned.length <= max ? cleaned : `${cleaned.slice(0, max - 1)}…`
}

function line(label: string, value: unknown): string {
  const text = bounded(value)
  return text === '' ? '' : `**${label}**: ${text}`
}

function joinedLines(lines: readonly string[]): string {
  return lines.filter(value => value !== '').join('\n')
}

function statusText(status: SheApprovalStatus, locale: Locale): string {
  return STATUS_TEXT[status][locale === 'zh-CN' ? 'zh' : 'en']
}

function riskText(risk: SheAnyApprovalView['request']['risk'], locale: Locale): string {
  return RISK_TEXT[risk][locale === 'zh-CN' ? 'zh' : 'en']
}

function principalText(principal: SheAnyApprovalView['request']['requestedBy']): string {
  return principal.kind === 'leader'
    ? `${principal.kind}:${principal.id} (grant ${principal.grantId})`
    : principal.kind === 'policy'
      ? `${principal.kind}:${principal.id} (rule ${principal.ruleId})`
      : `${principal.kind}:${principal.id}`
}

function optionLabel(option: SheApprovalOptionView): string {
  return bounded(option.label, 80) || option.optionId
}

function templateOf(approval: SheAnyApprovalView): CardTemplate {
  if (approval.status === 'approved') return 'green'
  if (approval.status === 'denied' || approval.status === 'reply_failed') return 'red'
  if (approval.status === 'expired' || approval.status === 'cancelled') return 'grey'
  if (approval.request.risk === 'critical') return 'red'
  return approval.request.kind === 'permission' ? 'orange' : 'blue'
}

/** Canonical once-scoped options the connector may submit. */
export function actionableApprovalOptions(
  approval: SheAnyApprovalView,
): readonly SheApprovalOptionView[] {
  return approval.request.options.filter(option =>
    option.scope === 'once'
    && (option.effect === 'approve' || option.effect === 'reject')
    && option.optionId.trim() !== '')
}

/** Whether a cancel operation is represented by a canonical once option. */
export function approvalCanCancel(approval: SheAnyApprovalView): boolean {
  return approval.request.options.some(option =>
    option.scope === 'once' && option.effect === 'cancel' && option.optionId.trim() !== '')
}

function actionButton(
  label: string,
  value: SheApprovalCardAction,
  style: CardButton['style'],
  disabled: boolean,
): object {
  return {
    tag: 'button',
    text: { tag: 'plain_text', content: bounded(label, 80) },
    type: style ?? 'default',
    value,
    ...(disabled ? { disabled: true } : {}),
  }
}

function actionRows(
  approval: SheAnyApprovalView,
  options: {
    readonly submitting: boolean
    readonly locale: Locale
  },
): object[] {
  if (approval.status !== 'pending') return []
  const interactive = !options.submitting
  const copy = labels(options.locale)
  const buttons = actionableApprovalOptions(approval).map(option => actionButton(
    optionLabel(option),
    {
      kind: 'she-approval',
      approvalId: approval.request.approvalId,
      decision: option.effect === 'approve' ? 'approve' : 'reject',
      optionId: option.optionId,
    },
    option.effect === 'approve' ? 'primary' : 'danger',
    !interactive,
  ))
  if (approvalCanCancel(approval)) {
    buttons.push(actionButton(
      copy.cancel,
      { kind: 'she-approval', approvalId: approval.request.approvalId, decision: 'cancel' },
      'default',
      !interactive,
    ))
  }
  return buttons.length === 0 ? [] : [{ tag: 'action', actions: buttons }]
}

function detailLines(approval: SheAnyApprovalView, locale: Locale): string[] {
  const copy = labels(locale)
  const request = approval.request
  const lines: string[] = [
    line(copy.summary, request.summary),
    line(copy.risk, riskText(request.risk, locale)),
    line(copy.status, statusText(approval.status, locale)),
  ]
  if (request.kind === 'permission') {
    const payload = request.payload
    lines.push(
      line(copy.tool, payload.toolName),
      line(copy.actionKind, payload.action.kind),
      line(copy.actionPreview, payload.actionPreview),
      line(copy.command, payload.action.command),
      line(copy.path, payload.action.path),
      line(copy.hosts, payload.action.hosts?.join(', ')),
      line(copy.runtime, payload.runtimeId),
      line(copy.agent, payload.agentId),
    )
    if (request.policy !== undefined) {
      lines.push(line(
        copy.policy,
        `${request.policy.decision} · ${request.policy.ruleId} · ${request.policy.reason}`,
      ))
    }
  } else {
    const payload = request.payload
    lines.push(
      line(copy.proposal, payload.proposalId),
      line(copy.goal, payload.goalSummary),
      line(copy.scope, payload.scopeSummary),
      line(copy.planVersion, payload.planVersion ?? request.subject.version),
      line(copy.workTasks, payload.workTaskIds?.join(', ')),
      line(copy.budget, payload.approvedBudget === undefined
        ? undefined
        : JSON.stringify(payload.approvedBudget)),
    )
  }
  lines.push(
    line(copy.requestedBy, principalText(request.requestedBy)),
    line(copy.expiresAt, request.expiresAt === undefined ? undefined : new Date(request.expiresAt).toISOString()),
  )
  if (approval.resolution !== undefined) {
    lines.push(line(
      copy.resolution,
      `${approval.resolution.decision} · ${principalText(approval.resolution.resolvedBy)}`,
    ))
    lines.push(line(copy.reason, approval.resolution.reason))
  }
  return lines
}

/**
 * Build one Feishu approval card.
 *
 * The action area is derived exclusively from canonical once-scoped options.
 * Terminal and in-flight cards keep every button disabled.
 */
export function approvalCard(
  approval: SheAnyApprovalView,
  options: SheApprovalCardOptions = {},
): object {
  const locale = options.locale ?? 'zh-CN'
  const copy = labels(locale)
  const title = approval.request.kind === 'permission' ? copy.permissionTitle : copy.taskTitle
  const status = statusText(approval.status, locale)
  const elements: object[] = [
    markdownElement(joinedLines(detailLines(approval, locale))),
  ]
  if (options.notice !== undefined && options.notice.trim() !== '') {
    elements.push(noteElement(bounded(options.notice, 600)))
  }
  if (options.submitting === true) {
    elements.push(noteElement(copy.submitting))
  }
  if (approval.status === 'pending' && actionableApprovalOptions(approval).length === 0) {
    elements.push(noteElement(copy.unavailableOptions))
    if (approval.request.options.some(option => option.scope === 'session')) {
      elements.push(noteElement(copy.sessionOnly))
    }
  }
  elements.push(...actionRows(approval, { submitting: options.submitting === true, locale }))
  elements.push(noteElement(`${copy.approvalId}: ${bounded(approval.request.approvalId, 160)} · ${status}`))
  return card({ title: `${title} · ${status}`, template: templateOf(approval) }, elements)
}

/** Decode an approval button value. Unknown/foreign payloads return undefined. */
export function parseSheApprovalCardAction(value: unknown): SheApprovalCardAction | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (record.kind !== 'she-approval' || typeof record.approvalId !== 'string' || record.approvalId === '') {
    return undefined
  }
  const decision = record.decision
  if (decision !== 'approve' && decision !== 'reject' && decision !== 'cancel') return undefined
  const optionId = record.optionId
  if (decision === 'cancel') {
    return { kind: 'she-approval', approvalId: record.approvalId, decision }
  }
  if (typeof optionId !== 'string' || optionId === '') return undefined
  return {
    kind: 'she-approval',
    approvalId: record.approvalId,
    decision,
    optionId,
  }
}
