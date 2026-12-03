/**
 * Platform-neutral text fallback for RenderIntent.
 *
 * Text-only channel adapters can reuse this to keep SHE output readable
 * without pretending that interactive cards, forms or file delivery are
 * supported. Platform adapters may override any intent they can render
 * natively (for example DingTalk action cards).
 * @module feishu4dsh/integrations/she/text-render
 */

import type { RenderIntent } from '@she/protocol'

export type SheTextRenderOutput =
  | { readonly kind: 'text'; readonly text: string; readonly markdown: boolean }
  | { readonly kind: 'unsupported'; readonly reason: string }

function cardText(intent: Extract<RenderIntent, { kind: 'card' }>): string {
  const lines: string[] = []
  if (intent.title !== undefined && intent.title !== '') lines.push(`**${intent.title}**`)
  if (intent.subtitle !== undefined && intent.subtitle !== '') lines.push(intent.subtitle)
  for (const block of intent.blocks) {
    if (block.type === 'text') {
      lines.push(block.text)
    } else if (block.type === 'fields') {
      lines.push(block.fields.map(field => `**${field.label}**：${field.value}`).join('\n'))
    } else if (block.type === 'list') {
      lines.push(block.items.map(item => {
        const marker = item.selected === true ? '✓' : '•'
        return `${marker} ${item.primary}${item.secondary === undefined ? '' : ` — ${item.secondary}`}`
      }).join('\n'))
    } else {
      lines.push('---')
    }
  }
  if (intent.actions !== undefined && intent.actions.length > 0) {
    lines.push(intent.actions.map(action => `[${action.label}]`).join(' '))
  }
  return lines.filter(line => line.trim() !== '').join('\n\n') || 'SHE'
}

/**
 * Convert one RenderIntent to plain text.
 *
 * Cards are flattened because their semantic text can be displayed without
 * platform-specific widgets. Forms, approvals and files are marked
 * unsupported: silently treating them as text would hide a capability loss.
 */
export function renderIntentAsText(intent: RenderIntent): SheTextRenderOutput {
  switch (intent.kind) {
    case 'text':
      return { kind: 'text', text: intent.text, markdown: intent.format === 'markdown' }
    case 'progress': {
      const parts = [intent.stage, intent.label, intent.detail].filter(
        (part): part is string => part !== undefined && part !== '',
      )
      return { kind: 'text', text: parts.join(' · ') || 'SHE progress', markdown: false }
    }
    case 'status': {
      const parts = [intent.status, intent.label, intent.detail].filter(
        (part): part is string => part !== undefined && part !== '',
      )
      return { kind: 'text', text: parts.join(' · '), markdown: false }
    }
    case 'card':
      return { kind: 'text', text: cardText(intent), markdown: true }
    case 'form':
      return {
        kind: 'unsupported',
        reason: `当前通道不支持 SHE 表单交互（${intent.title}）`,
      }
    case 'approval':
      return {
        kind: 'unsupported',
        reason: `当前通道不支持 SHE 审批交互（${intent.title}）`,
      }
    case 'file':
      return {
        kind: 'unsupported',
        reason: `当前通道不支持 SHE 文件发送（${intent.artifact.fileName}）`,
      }
    default: {
      const unknown = intent as { readonly kind?: unknown }
      return {
        kind: 'unsupported',
        reason: `unsupported RenderIntent kind: ${String(unknown.kind)}`,
      }
    }
  }
}
