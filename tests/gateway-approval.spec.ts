import { describe, expect, it } from 'vitest'
import type { RenderTarget } from '@she/protocol'
import type { ChannelPort, SendInput } from '../src/adapter.js'
import { FeishuFileApprovalBroker } from '../src/gateway/approval.js'
import { strings } from '../src/strings.js'

interface SentRecord {
  readonly to: string
  readonly input: SendInput
  readonly options?: unknown
}

function fakePort() {
  const sent: SentRecord[] = []
  const updates: Array<{ messageId: string; card: object }> = []
  return {
    sent,
    updates,
    port: {
      async send(to: string, input: SendInput, options?: unknown) {
        sent.push({ to, input, options })
        return { messageId: `msg-${String(sent.length)}`, createTime: Date.now() }
      },
      async updateCard(messageId: string, card: object) {
        updates.push({ messageId, card })
      },
    } as unknown as Pick<ChannelPort, 'send' | 'updateCard'>,
  }
}

async function waitFor(check: () => boolean, timeoutMs = 1_000): Promise<void> {
  const startedAt = Date.now()
  while (!check()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error('waitFor timeout')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

function target(chatId: string, chatType: 'p2p' | 'group'): RenderTarget {
  return {
    conversation: {
      id: chatId,
      kind: chatType === 'group' ? 'group' : 'dm',
      extensions: { feishu: { chatId, chatType } },
    },
    replyTo: { messageId: 'om-source' },
  }
}

function broker(
  port: ReturnType<typeof fakePort>,
  overrides: Partial<ConstructorParameters<typeof FeishuFileApprovalBroker>[0]> = {},
) {
  return new FeishuFileApprovalBroker({
    port: port.port,
    authorization: { directSenders: new Set(), groups: new Set(), approvers: new Set() },
    copy: strings('zh-CN'),
    timeoutMs: 1_000,
    maxBytes: 100,
    ...overrides,
  })
}

describe('standalone SHE file approval', () => {
  it('sends a DM artifact without an approval card', async () => {
    const output = fakePort()
    const instance = broker(output)
    await instance.deliver(
      target('oc_dm', 'p2p'),
      { id: 'a1', fileName: 'report.md', bytes: 6 },
      Buffer.from('report'),
      'done',
      'channel-policy',
    )
    expect(output.sent).toHaveLength(2)
    expect(output.sent[0]?.input).toMatchObject({ file: { fileName: 'report.md' } })
    expect(output.sent[1]?.input).toEqual({ text: 'done' })
    instance.dispose()
  })

  it('requires group approval, settles the card and sends after approve', async () => {
    const output = fakePort()
    const instance = broker(output)
    const delivery = instance.deliver(
      target('oc_group', 'group'),
      { id: 'a1', fileName: 'report.md', bytes: 6 },
      Buffer.from('report'),
      undefined,
      'channel-policy',
    )
    await waitFor(() => output.sent.length === 1)
    const card = output.sent[0]?.input as { card?: { elements?: Array<{ tag?: string; actions?: Array<{ value?: unknown }> }> } }
    const value = card.card?.elements?.find(element => element.tag === 'action')?.actions?.[0]?.value
    expect(value).toMatchObject({ kind: 'file-send', decision: 'approve' })
    expect(instance.handleCardAction({
      messageId: 'msg-1',
      chatId: 'oc_group',
      operator: { openId: 'ou_user', name: 'User' },
      action: { value, tag: 'button' },
    })).toBe(true)
    await delivery
    expect(output.updates).toHaveLength(1)
    expect(output.sent.some(record => 'file' in record.input)).toBe(true)
    instance.dispose()
  })

  it('fails closed on timeout and never sends the file', async () => {
    const output = fakePort()
    const instance = broker(output, { timeoutMs: 20 })
    await instance.deliver(
      target('oc_group', 'group'),
      { id: 'a1', fileName: 'report.md', bytes: 6 },
      Buffer.from('report'),
      undefined,
      'channel-policy',
    )
    expect(output.sent.some(record => 'file' in record.input)).toBe(false)
    expect(output.sent.at(-1)?.input).toEqual({ text: 'SHE file send was not approved.' })
    expect(output.updates).toHaveLength(1)
    instance.dispose()
  })

  it('fails closed for a thread target without a reply message anchor', async () => {
    const output = fakePort()
    const instance = broker(output)
    const threadTarget: RenderTarget = {
      conversation: {
        id: 'oc_group:omt_1',
        kind: 'thread',
        parentId: 'oc_group',
        threadId: 'omt_1',
        extensions: { feishu: { chatId: 'oc_group', chatType: 'group' } },
      },
      replyTo: { threadId: 'omt_1' },
    }
    await expect(instance.deliver(
      threadTarget,
      { id: 'a1', fileName: 'report.md', bytes: 6 },
      Buffer.from('report'),
      'done',
      'never',
    )).rejects.toMatchObject({ code: 'feishu_reply_anchor_missing' })
    expect(output.sent).toEqual([])
    instance.dispose()
  })

  it('rejects oversized artifacts before asking for approval', async () => {
    const output = fakePort()
    const instance = broker(output, { maxBytes: 3 })
    await expect(instance.deliver(
      target('oc_group', 'group'),
      { id: 'a1', fileName: 'report.md', bytes: 6 },
      Buffer.from('report'),
      undefined,
      'channel-policy',
    )).rejects.toThrow('over the 3 B limit')
    expect(output.sent).toEqual([])
    instance.dispose()
  })
})
