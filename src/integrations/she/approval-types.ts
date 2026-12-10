/**
 * Approval wire compatibility layer.
 *
 * The public `@she/protocol` package now owns the approval schema. This module
 * keeps the connector's existing `She*` aliases as a thin re-export boundary
 * and retains only connector-local runtime validation + status ordering that
 * the protocol package intentionally does not export.
 * @module feishu4dsh/integrations/she/approval-types
 */

import type {
  AnyApprovalView,
  ApprovalContextView,
  ApprovalDecisionView,
  ApprovalKindView,
  ApprovalOptionEffectView,
  ApprovalOptionScopeView,
  ApprovalOptionView,
  ApprovalPayloadView,
  ApprovalPolicyEvaluationView,
  ApprovalPrincipalView,
  ApprovalResolutionView,
  ApprovalRiskView,
  ApprovalStatusView,
  ApprovalView,
  GatewayApprovalEvent,
  GatewayApprovalServerEvent,
  GatewayServerEvent,
  PermissionActionKindView,
  PermissionActionView,
  PermissionApprovalPayloadView,
  PermissionApprovalView,
  TaskExecutionApprovalPayloadView,
  TaskExecutionApprovalView,
} from '@she/protocol'

export type SheApprovalKind = ApprovalKindView
export type SheApprovalRisk = ApprovalRiskView
export type SheApprovalStatus = ApprovalStatusView
export type SheApprovalOptionEffect = ApprovalOptionEffectView
export type SheApprovalOptionScope = ApprovalOptionScopeView
export type SheApprovalDecision = ApprovalDecisionView
export type SheApprovalOptionView = ApprovalOptionView
export type SheApprovalPrincipalView = ApprovalPrincipalView
export type SheApprovalContextView = ApprovalContextView
export type SheApprovalPolicyEvaluationView = ApprovalPolicyEvaluationView
export type SheTaskExecutionApprovalPayloadView = TaskExecutionApprovalPayloadView
export type ShePermissionActionKind = PermissionActionKindView
export type ShePermissionActionView = PermissionActionView
export type ShePermissionApprovalPayloadView = PermissionApprovalPayloadView
export type SheApprovalView<
  TKind extends SheApprovalKind = SheApprovalKind,
  TPayload extends ApprovalPayloadView = ApprovalPayloadView,
> = ApprovalView<TKind, TPayload>
export type SheApprovalResolutionView = ApprovalResolutionView
export type SheTaskExecutionApprovalView = TaskExecutionApprovalView
export type ShePermissionApprovalView = PermissionApprovalView
export type SheAnyApprovalView = AnyApprovalView
export type SheGatewayApprovalEvent = GatewayApprovalEvent
export type SheGatewayApprovalEventType = GatewayApprovalEvent['type']
export type SheApprovalServerEvent = GatewayApprovalServerEvent
export type SheServerEvent = GatewayServerEvent

const APPROVAL_KINDS = new Set<SheApprovalKind>(['permission', 'task_execution'])
const APPROVAL_RISKS = new Set<SheApprovalRisk>(['low', 'medium', 'high', 'critical'])
const APPROVAL_STATUSES = new Set<SheApprovalStatus>([
  'pending',
  'approved',
  'denied',
  'expired',
  'cancelled',
  'reply_failed',
])
const APPROVAL_EVENT_TYPES = new Set<SheGatewayApprovalEventType>([
  'approval.requested',
  'approval.evaluated',
  'approval.resolved',
  'approval.cancelled',
  'approval.expired',
  'approval.reply_failed',
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

/**
 * Runtime validation for an approval view before it is rendered.
 *
 * The event source is trusted, but malformed objects must not reach card
 * builders or action handlers as if they were valid approvals.
 */
export function isSheAnyApprovalView(value: unknown): value is SheAnyApprovalView {
  if (!isRecord(value) || !isRecord(value.request)) return false
  const request = value.request
  if (!isNonEmptyString(request.approvalId) || !APPROVAL_KINDS.has(request.kind as SheApprovalKind)) return false
  if (!APPROVAL_RISKS.has(request.risk as SheApprovalRisk)) return false
  if (!APPROVAL_STATUSES.has(value.status as SheApprovalStatus)) return false
  if (!isNonEmptyString(request.summary)) return false
  if (typeof request.requestedAt !== 'number' || !isRecord(request.requestedBy)) return false
  if (!isRecord(request.payload)) return false
  if (!Array.isArray(request.options)) return false
  for (const option of request.options) {
    if (!isRecord(option) || !isNonEmptyString(option.optionId) || !isNonEmptyString(option.label)) return false
    if (!['approve', 'reject', 'cancel', 'unknown'].includes(String(option.effect))) return false
    if (!['once', 'session'].includes(String(option.scope))) return false
  }
  if (request.kind === 'permission') {
    if (!isNonEmptyString(request.payload.toolName)
      || !isNonEmptyString(request.payload.runtimeId)
      || !isNonEmptyString(request.payload.actionPreview)
      || !isRecord(request.payload.action)
      || !isNonEmptyString(request.payload.action.kind)
      || !isNonEmptyString(request.payload.action.toolName)) return false
  } else if (!isNonEmptyString(request.payload.proposalId)) {
    return false
  }
  return true
}

/** Whether one object is a top-level additive approval stream event. */
export function isSheApprovalServerEvent(value: unknown): value is SheApprovalServerEvent {
  if (!isRecord(value) || value.type !== 'approval' || !isRecord(value.event)) return false
  const event = value.event
  if (!isNonEmptyString(event.eventId) || typeof event.sequence !== 'number') return false
  if (!isNonEmptyString(event.cursor) || !isNonEmptyString(event.approvalId)) return false
  if (!APPROVAL_KINDS.has(event.approvalKind as SheApprovalKind)) return false
  if (!APPROVAL_EVENT_TYPES.has(event.type as SheGatewayApprovalEventType)) return false
  if (event.type === 'approval.resolved'
    && event.decision !== 'approve' && event.decision !== 'reject') return false
  if (!isSheAnyApprovalView(event.approval)) return false
  return event.approval.request.approvalId === event.approvalId
    && event.approval.request.kind === event.approvalKind
}

/** Terminal states no longer accept buttons and must not regress to pending. */
export function isSheApprovalTerminal(status: SheApprovalStatus): boolean {
  return status !== 'pending'
}

/** Stable ordering used to ignore stale replayed events. */
export function approvalStatusRank(status: SheApprovalStatus): number {
  switch (status) {
    case 'pending': return 0
    case 'approved': return 1
    case 'denied': return 1
    case 'cancelled': return 1
    case 'expired': return 1
    case 'reply_failed': return 1
  }
}
