import { describe, expect, it } from 'vitest'
import { GATEWAY_V1_FIXTURES, makeCapabilitySet } from '@she/protocol'
import { resolveAuthorization } from '../src/acl.js'
import type { GatewayInboundEvent, RenderTarget } from '@she/protocol'
import {
  DingTalkChannelAdapter,
  type DingTalkInboundMessage,
  type DingTalkRenderPort,
} from '../src/platforms/dingtalk/index.js'
import { reduceTaskFold, taskFoldView } from '../src/integrations/she/task-fold.js'

function target(): RenderTarget {
  return {
    conversation: {
      id: 'dingtalk:cid-1',
      kind: 'group',
      extensions: { dingtalk: { conversationId: 'cid-1' } },
    },
    replyTo: { messageId: 'msg-1' },
  }
}

function port(): DingTalkRenderPort & { sent: Array<{ text: string; markdown: boolean }> } {
  const state: Array<{ text: string; markdown: boolean }> = []
  return {
    get sent() { return state },
    async sendText(_target, text, markdown) {
      state.push({ text, markdown })
      return { messageId: `dt-${String(state.length)}` }
    },
  }
}

const inbound: DingTalkInboundMessage = {
  messageId: 'msg-1',
  conversationId: 'cid-1',
  conversationType: 'group',
  senderId: 'staff-1',
  text: 'hello SHE',
  mentionedBot: true,
}

describe('DingTalkChannelAdapter', () => {
  it('declares only text/markdown capabilities', () => {
    const adapter = new DingTalkChannelAdapter({ version: 'test', port: port() })
    expect(adapter.descriptor).toMatchObject({
      adapterId: 'dingtalk4dsh',
      displayName: 'DingTalk',
      capabilities: makeCapabilitySet(['text.inbound', 'text.outbound', 'markdown.outbound']),
    })
  })

  it('dispatches ordinary messages and slash commands as distinct gateway events', async () => {
    const adapter = new DingTalkChannelAdapter({ version: 'test', port: port() })
    const events: GatewayInboundEvent[] = []
    await adapter.start({ onInbound: async event => { events.push(event) } })
    await adapter.dispatchInbound(inbound)
    await adapter.dispatchInbound({ ...inbound, messageId: 'msg-2', text: '/help' })
    expect(events.map(event => event.kind)).toEqual(['message', 'command'])
    expect(events[0]).toMatchObject({ text: 'hello SHE', conversation: { id: 'dingtalk:cid-1' } })
    expect(events[1]).toMatchObject({ rawCommand: '/help' })
    await adapter.stop()
  })

  it('renders text and flattens semantic cards, but reports unsupported interactions', async () => {
    const output = port()
    const adapter = new DingTalkChannelAdapter({ version: 'test', port: output, now: () => 123 })
    const textReceipt = await adapter.render(target(), {
      kind: 'text', renderId: 'r1', sequence: 1, format: 'markdown', text: '**hello**',
    })
    expect(textReceipt).toMatchObject({ renderId: 'r1', sequence: 1, deliveredAt: 123, messageId: 'dt-1' })
    expect(output.sent[0]).toEqual({ text: '**hello**', markdown: true })

    await adapter.render(target(), {
      kind: 'card', renderId: 'r2', sequence: 2, title: 'SHE help',
      blocks: [{ type: 'text', text: 'Available commands' }],
    })
    expect(output.sent[1]?.markdown).toBe(true)
    expect(output.sent[1]?.text).toContain('SHE help')

    await adapter.render(target(), {
      kind: 'approval', renderId: 'r3', sequence: 3, interactionId: 'i1', title: 'Approve file',
    })
    expect(output.sent[2]?.text).toContain('不支持 SHE 审批交互')
  })
})


describe('DingTalk task progress fallback', () => {
  it('sends one compact text status without claiming card update capability', async () => {
    const output = port()
    const adapter = new DingTalkChannelAdapter({ version: 'test', port: output, now: () => 456 })
    const state = reduceTaskFold(undefined, GATEWAY_V1_FIXTURES.taskEvents[0]!, target(), { now: 10 }).state
    const receipt = await adapter.renderTaskProgress(target(), taskFoldView(state), 'collapse')
    expect(adapter.canUpdateTaskProgress).toBe(false)
    expect(receipt).toMatchObject({ deliveredAt: 456, messageId: 'dt-1' })
    expect(output.sent[0]).toMatchObject({ markdown: false })
    expect(output.sent[0]?.text).toContain('任务 #1.1')
    expect(output.sent[0]?.text).toContain('已接收')
    expect(output.sent[0]?.text).toContain('排队 #1')
  })
})
