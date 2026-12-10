import type {
  SheAnyApprovalView,
  SheGatewayApprovalEvent,
  ShePermissionApprovalView,
  SheTaskExecutionApprovalView,
} from '../src/integrations/she/index.js'

export const APPROVAL_NOW = 1_700_000_000_000

export const permissionApproval: ShePermissionApprovalView = {
  request: {
    approvalId: 'approval-permission-1',
    kind: 'permission',
    subject: { kind: 'permission', id: 'permission-1', version: 'request-hash-1' },
    context: { taskId: 'task-1', topicId: 'topic-1' },
    summary: 'Allow a network request from worker-1',
    risk: 'high',
    requestedBy: { kind: 'system', id: 'qwen-code-0' },
    requestedAt: APPROVAL_NOW,
    expiresAt: APPROVAL_NOW + 15 * 60_000,
    options: [
      { optionId: 'allow-once', effect: 'approve', scope: 'once', label: '允许本次' },
      { optionId: 'deny-once', effect: 'reject', scope: 'once', label: '拒绝本次' },
      { optionId: 'allow-session', effect: 'approve', scope: 'session', label: '本会话始终允许' },
      { optionId: 'cancel', effect: 'cancel', scope: 'once', label: '取消' },
    ],
    payload: {
      permissionId: 'permission-1',
      requestHash: 'request-hash-1',
      agentId: 'worker-1',
      agentSessionId: 'session-1',
      runtimeId: 'qwen-code-0',
      toolName: 'webfetch',
      action: { kind: 'network', toolName: 'webfetch', hosts: ['example.com'] },
      actionPreview: 'webfetch https://example.com',
    },
    policy: {
      decision: 'ask',
      ruleId: 'unknown-network',
      reason: 'Network action requires user approval.',
    },
  },
  status: 'pending',
  updatedAt: APPROVAL_NOW,
}

export const taskExecutionApproval: SheTaskExecutionApprovalView = {
  request: {
    approvalId: 'approval-task-1',
    kind: 'task_execution',
    subject: { kind: 'task_proposal', id: 'proposal-1', version: 'plan-v1', digest: 'sha256:abc' },
    context: { topicId: 'topic-1' },
    summary: 'Approve proposal plan v1',
    risk: 'medium',
    requestedBy: { kind: 'leader', id: 'leader-1', grantId: 'grant-1' },
    requestedAt: APPROVAL_NOW,
    options: [
      { optionId: 'approve', effect: 'approve', scope: 'once', label: '批准执行' },
      { optionId: 'reject', effect: 'reject', scope: 'once', label: '拒绝' },
      { optionId: 'cancel', effect: 'cancel', scope: 'once', label: '取消' },
    ],
    payload: {
      proposalId: 'proposal-1',
      planVersion: 1,
      goalSummary: 'Fix the login regression.',
      scopeSummary: 'Auth implementation only.',
      workTaskIds: ['work-1', 'work-2'],
      approvedBudget: { maxChildTasks: 3 },
    },
  },
  status: 'pending',
  updatedAt: APPROVAL_NOW,
}

export function approvalEvent(
  approval: SheAnyApprovalView,
  overrides: Partial<SheGatewayApprovalEvent> & Pick<SheGatewayApprovalEvent, 'type'> = { type: 'approval.requested' },
): SheGatewayApprovalEvent {
  return {
    eventId: `event-${approval.request.approvalId}-${overrides.type}`,
    sequence: 1,
    cursor: `cursor-${approval.request.approvalId}-${overrides.type}`,
    emittedAt: APPROVAL_NOW,
    approvalId: approval.request.approvalId,
    approvalKind: approval.request.kind,
    ...(approval.request.context?.taskId === undefined ? {} : { taskId: approval.request.context.taskId }),
    ...(approval.request.context?.topicId === undefined ? {} : { topicId: approval.request.context.topicId }),
    approval,
    ...overrides,
  } as SheGatewayApprovalEvent
}
