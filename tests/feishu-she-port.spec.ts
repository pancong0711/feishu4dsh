import { describe, expect, it } from 'vitest'
import {
  GATEWAY_V1_FIXTURES,
  type RenderTarget,
} from '@she/protocol'
import type { ChannelPort, SendInput } from '../src/adapter.js'
import {
  FeishuReplyAnchorError,
  createFeishuSheRenderPort,
  optionsOf,
  requiresThreadAnchor,
} from '../src/integrations/she/feishu-port.js'
import { FeishuSheAdapter } from '../src/integrations/she/adapter.js'
import { reduceTaskFold, taskFoldView } from '../src/integrations/she/task-fold.js'

interface SentRecord {
  readonly to: string
  readonly input: SendInput
  readonly options?: unknown
}

function fakePort() {
  const sent: SentRecord[] = []
  return {
    sent,
    port: {
      async send(to: string, input: SendInput, options?: unknown) {
        sent.push({ to, input, options })
        return { messageId: `om_${String(sent.length)}`, createTime: 1 }
      },
      async updateCard() {},
    } as unknown as Pick<ChannelPort, 'send'>,
  }
}

function threadTarget(withMessage: boolean): RenderTarget {
  return {
    conversation: {
      id: 'oc_group:omt_1',
      kind: 'thread',
      parentId: 'oc_group',
      threadId: 'omt_1',
      extensions: { feishu: { chatId: 'oc_group', chatType: 'group' } },
    },
    replyTo: {
      ...(withMessage ? { messageId: 'om_source_1' } : {}),
      threadId: 'omt_1',
    },
  }
}

describe('Feishu SHE outbound reply anchors', () => {
  it('fails closed when a thread target has no replyTo.messageId', () => {
    const target = threadTarget(false)
    expect(requiresThreadAnchor(target)).toBe(true)
    expect(() => optionsOf(target)).toThrow(FeishuReplyAnchorError)
    try {
      optionsOf(target)
    } catch (error) {
      expect(error).toBeInstanceOf(FeishuReplyAnchorError)
      const issue = (error as FeishuReplyAnchorError).issue
      expect(issue).toMatchObject({
        code: 'feishu_reply_anchor_missing',
        conversationId: 'oc_group:omt_1',
        conversationKind: 'thread',
        conversationThreadId: 'omt_1',
        replyToThreadId: 'omt_1',
        chatId: 'oc_group',
        chatType: 'group',
        options: 'none',
      })
      expect(String(error)).toContain('replyTo.messageId=-')
      expect(String(error)).toContain('conversationId=oc_group:omt_1')
    }
  })

  it('uses the original message as replyTo for thread targets and leaves chat targets unanchored', () => {
    expect(optionsOf(threadTarget(true))).toEqual({ replyTo: 'om_source_1', replyInThread: true })
    const group: RenderTarget = {
      conversation: { id: 'oc_group', kind: 'group', extensions: { feishu: { chatId: 'oc_group', chatType: 'group' } } },
    }
    expect(requiresThreadAnchor(group)).toBe(false)
    expect(optionsOf(group)).toBeUndefined()
  })

  it('refuses text, card and task-status sends for anchorless thread targets without touching the port', async () => {
    const fake = fakePort()
    const port = createFeishuSheRenderPort(fake.port)
    const target = threadTarget(false)
    await expect(port.sendText(target, 'hello', false)).rejects.toMatchObject({
      code: 'feishu_reply_anchor_missing',
    })
    await expect(port.sendCard(target, { header: {} })).rejects.toMatchObject({
      code: 'feishu_reply_anchor_missing',
    })
    const adapter = new FeishuSheAdapter({ version: 'test', port })
    const state = reduceTaskFold(undefined, GATEWAY_V1_FIXTURES.taskEvents[0]!, target, { now: 1 }).state
    await expect(adapter.renderTaskProgress(target, taskFoldView(state), 'collapse')).rejects.toMatchObject({
      code: 'feishu_reply_anchor_missing',
    })
    expect(fake.sent).toHaveLength(0)
  })

  it('sends text and cards with the restored message anchor when available', async () => {
    const fake = fakePort()
    const port = createFeishuSheRenderPort(fake.port)
    const target = threadTarget(true)
    await port.sendText(target, 'hello', false)
    await port.sendCard(target, { header: {} })
    expect(fake.sent).toHaveLength(2)
    expect(fake.sent[0]).toMatchObject({
      to: 'oc_group',
      options: { replyTo: 'om_source_1', replyInThread: true },
    })
    expect(fake.sent[1]?.options).toEqual({ replyTo: 'om_source_1', replyInThread: true })
  })
})
