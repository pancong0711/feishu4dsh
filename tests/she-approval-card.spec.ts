import { describe, expect, it } from 'vitest'
import { APPROVAL_WIRE_FIXTURES } from '@she/protocol'
import {
  actionableApprovalOptions,
  approvalCanCancel,
  approvalCard,
  parseSheApprovalCardAction,
  isSheAnyApprovalView,
} from '../src/integrations/she/index.js'
import { permissionApproval, taskExecutionApproval } from './she-approval-fixtures.js'

interface CardShape {
  header?: { title?: { content?: string }; template?: string }
  elements?: Array<{
    tag?: string
    text?: { content?: string }
    elements?: Array<{ content?: string }>
    actions?: Array<{ text?: { content?: string }; value?: unknown; disabled?: boolean }>
  }>
}

function cardText(value: object): string {
  return JSON.stringify(value)
}

function buttons(value: object): Array<{ label: string; value: unknown; disabled?: boolean }> {
  const parsed = value as CardShape
  return (parsed.elements ?? [])
    .flatMap(element => element.actions ?? [])
    .map(action => ({
      label: action.text?.content ?? '',
      value: action.value,
      ...(action.disabled === undefined ? {} : { disabled: action.disabled }),
    }))
}

describe('SHE approval card', () => {
  it('renders a visually distinct permission card from canonical once options only', () => {
    const output = approvalCard(permissionApproval)
    expect(cardText(output)).toContain('工具权限审批')
    expect(cardText(output)).toContain('webfetch')
    expect(cardText(output)).toContain('https://example.com')
    expect(cardText(output)).toContain('unknown-network')
    expect(cardText(output)).toContain('qwen-code-0')
    expect(buttons(output).map(button => button.label)).toEqual(['允许本次', '拒绝本次', '取消审批'])
    expect(buttons(output).map(button => button.value)).toEqual([
      { kind: 'she-approval', approvalId: 'approval-permission-1', decision: 'approve', optionId: 'allow-once' },
      { kind: 'she-approval', approvalId: 'approval-permission-1', decision: 'reject', optionId: 'deny-once' },
      { kind: 'she-approval', approvalId: 'approval-permission-1', decision: 'cancel' },
    ])
    expect(cardText(output)).not.toContain('本会话始终允许')
  })

  it('renders task execution fields separately and disables terminal cards', () => {
    const pending = approvalCard(taskExecutionApproval)
    expect(cardText(pending)).toContain('任务执行审批')
    expect(cardText(pending)).toContain('proposal-1')
    expect(cardText(pending)).toContain('Fix the login regression.')
    expect(buttons(pending)).toHaveLength(3)

    const resolved = approvalCard({
      ...taskExecutionApproval,
      status: 'approved',
      resolution: {
        approvalId: 'approval-task-1',
        decision: 'approve',
        optionId: 'approve',
        resolvedBy: { kind: 'user', id: 'feishu:ou_admin' },
        resolvedAt: 1_700_000_010_000,
        reason: 'looks good',
      },
    })
    expect(cardText(resolved)).toContain('已批准')
    expect(cardText(resolved)).toContain('feishu:ou_admin')
    expect(cardText(resolved)).toContain('looks good')
    expect(buttons(resolved)).toEqual([])
  })

  it('shows submitting state with disabled canonical buttons', () => {
    const output = approvalCard(permissionApproval, { submitting: true, notice: 'working' })
    expect(buttons(output)).toHaveLength(3)
    expect(buttons(output).every(button => button.disabled === true)).toBe(true)
    expect(cardText(output)).toContain('正在提交审批结果')
    expect(cardText(output)).toContain('working')
  })

  it('derives actionability only from once-scoped canonical options', () => {
    expect(actionableApprovalOptions(permissionApproval).map(option => option.optionId))
      .toEqual(['allow-once', 'deny-once'])
    expect(approvalCanCancel(permissionApproval)).toBe(true)
    const noOnce = {
      ...permissionApproval,
      request: {
        ...permissionApproval.request,
        options: permissionApproval.request.options.filter(option => option.scope === 'session'),
      },
    }
    expect(actionableApprovalOptions(noOnce)).toEqual([])
    expect(approvalCanCancel(noOnce)).toBe(false)
    expect(cardText(approvalCard(noOnce))).toContain('当前没有可提交的单次审批选项')
  })

  it('renders the canonical SHE permission and task_execution fixtures', () => {
    expect(isSheAnyApprovalView(APPROVAL_WIRE_FIXTURES.permissionHighRisk)).toBe(true)
    expect(isSheAnyApprovalView(APPROVAL_WIRE_FIXTURES.taskExecution)).toBe(true)
    const permission = approvalCard(APPROVAL_WIRE_FIXTURES.permissionHighRisk)
    expect(cardText(permission)).toContain('approval-permission-fixture-1')
    expect(buttons(permission).map(button => button.value)).toEqual([
      { kind: 'she-approval', approvalId: 'approval-permission-fixture-1', decision: 'approve', optionId: 'allow' },
      { kind: 'she-approval', approvalId: 'approval-permission-fixture-1', decision: 'reject', optionId: 'deny' },
    ])
    const task = approvalCard(APPROVAL_WIRE_FIXTURES.taskExecution)
    expect(cardText(task)).toContain('proposal-fixture-1')
    expect(buttons(task)).toHaveLength(3)
  })

  it('parses only approval action payloads', () => {
    expect(parseSheApprovalCardAction({
      kind: 'she-approval',
      approvalId: 'a1',
      decision: 'approve',
      optionId: 'o1',
    })).toEqual({
      kind: 'she-approval',
      approvalId: 'a1',
      decision: 'approve',
      optionId: 'o1',
    })
    expect(parseSheApprovalCardAction({
      kind: 'she-approval',
      approvalId: 'a1',
      decision: 'cancel',
    })).toEqual({ kind: 'she-approval', approvalId: 'a1', decision: 'cancel' })
    expect(parseSheApprovalCardAction({ kind: 'approval', token: 't' })).toBeUndefined()
    expect(parseSheApprovalCardAction({ kind: 'she-approval', approvalId: 'a1', decision: 'approve' })).toBeUndefined()
  })
})
