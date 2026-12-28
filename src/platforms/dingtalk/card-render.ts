/**
 * Pure rendering helpers for DingTalk AI Card content.
 *
 * DingTalk's AI Card Markdown renderer does not treat a bare `\n` as a visual
 * line break outside block syntax. This module keeps rendering deterministic
 * and testable without any network or SDK dependency.
 * @module feishu4dsh/platforms/dingtalk/card-render
 */

import type { DingTalkCardFlowStatus } from './types.js'

/** Public AI template documented by DingTalk and verified by third-party E2E. */
export const DEFAULT_DINGTALK_CARD_TEMPLATE_ID = '02fcf2f4-5e02-4a85-b672-46d1f715543e.schema'

export const DEFAULT_DINGTALK_CARD_MAX_CONTENT_CHARS = 8_000
export const DEFAULT_DINGTALK_CARD_STREAM_INTERVAL_MS = 1_000

const FENCE_PATTERN = /^\s{0,3}```/
const BLOCK_START_PATTERN = /^(\s{0,3}(?:[-*+]|\d+[.)])[ ])|(\s{0,3}\|)|(\s{0,3}#{1,6}\s)|(\s{0,3}>)/

/**
 * Normalize Markdown for DingTalk AI Card `msgContent`.
 *
 * - CRLF/CR → LF;
 * - inside fenced code blocks, preserve newlines untouched;
 * - block-list/heading/table/quote lines keep their structural newlines;
 * - other single newlines become `<br>` so text actually wraps visually.
 */
export function normalizeDingTalkCardMarkdown(input: string): string {
  const normalized = input.replace(/\r\n?/g, '\n')
  if (normalized === '') return ''
  const lines = normalized.split('\n')
  const out: string[] = []
  let inFence = false
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    const isFence = FENCE_PATTERN.test(line)
    const nextInFence: boolean = isFence ? !inFence : inFence
    if (index === lines.length - 1) {
      out.push(line)
      break
    }
    const next = lines[index + 1] ?? ''
    const keepNewline = inFence
      || nextInFence
      || isFence
      || line === ''
      || next === ''
      || FENCE_PATTERN.test(next)
      || BLOCK_START_PATTERN.test(line)
      || BLOCK_START_PATTERN.test(next)
    out.push(`${line}${keepNewline ? '\n' : '<br>'}`)
    inFence = nextInFence
  }
  return out.join('')
}

export interface ClippedDingTalkCardContent {
  readonly text: string
  readonly clipped: boolean
}

/** Bound one card snapshot to a safe character budget, keeping head and tail. */
export function clipDingTalkCardContent(input: string, maxChars: number): ClippedDingTalkCardContent {
  const limit = Math.max(200, Math.floor(maxChars))
  if (input.length <= limit) return { text: input, clipped: false }
  const marker = '\n\n…（内容过长，已截断）…\n\n'
  const available = Math.max(0, limit - marker.length)
  const headLength = Math.ceil(available * 0.72)
  const tailLength = Math.max(0, available - headLength)
  const tail = tailLength > 0 ? input.slice(-tailLength) : ''
  return {
    text: `${input.slice(0, headLength)}${marker}${tail}`.slice(0, limit),
    clipped: true,
  }
}

/** Map a task lifecycle state onto the public AI Card flow status. */
export function flowStatusForTaskStatus(
  status: 'accepted' | 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted' | 'needs_attention',
): DingTalkCardFlowStatus {
  switch (status) {
    case 'completed': return '3'
    case 'failed':
    case 'cancelled':
    case 'interrupted': return '5'
    case 'accepted':
    case 'running':
    case 'needs_attention':
    default: return '2'
  }
}
