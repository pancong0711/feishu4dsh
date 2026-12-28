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
  it('declares only text/markdown capabilities and keeps the adapter id stable', () => {
    const adapter = new DingTalkChannelAdapter({ version: 'test', connectorId: 'dingtalk-owner', port: port() })
    expect(adapter.descriptor).toMatchObject({
      adapterId: 'dingtalk4dsh',
      displayName: 'DingTalk',
      capabilities: makeCapabilitySet(['text.inbound', 'text.outbound', 'markdown.outbound']),
      extensions: { connectorId: 'dingtalk-owner' },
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

  it('advertises inbound media only when the transport can download it and passes attachments through', async () => {
    const adapter = new DingTalkChannelAdapter({
      version: 'test',
      port: port(),
      supportsInboundMedia: true,
    })
    expect(adapter.descriptor.capabilities.values).toEqual(expect.arrayContaining(['file.inbound', 'image.inbound']))
    const events: GatewayInboundEvent[] = []
    await adapter.start({ onInbound: async event => { events.push(event) } })
    const attachments = [{
      id: 'att-1',
      fileName: 'project.zip',
      mediaType: 'application/zip',
      bytes: 12,
      source: 'upload' as const,
    }]
    await adapter.dispatchInbound(inbound, attachments)
    expect(events[0]).toMatchObject({ kind: 'message', attachments })
    await adapter.stop()
  })

  it('advertises file.outbound and sends file RenderIntents through the render port', async () => {
    const files: Array<{ fileName: string; bytes: Uint8Array; contentType?: string }> = []
    const adapter = new DingTalkChannelAdapter({
      version: 'test',
      port: {
        async sendText() { return undefined },
        async sendFile(_target, file) {
          files.push(file)
          return { messageId: 'file-1' }
        },
      },
      artifactReader: async () => ({ bytes: Buffer.from('artifact'), contentType: 'text/markdown' }),
      now: () => 789,
    })
    expect(adapter.descriptor.capabilities.values).toContain('file.outbound')
    await adapter.start({ onInbound: async () => true })
    const receipt = await adapter.render(target(), {
      kind: 'file',
      renderId: 'file-render-1',
      sequence: 4,
      artifact: { id: 'artifact-1', fileName: 'report.md', bytes: 8, mediaType: 'text/markdown' },
      caption: 'report',
      approval: 'channel-policy',
    })
    expect(receipt).toEqual({
      renderId: 'file-render-1',
      sequence: 4,
      deliveredAt: 789,
      messageId: 'file-1',
    })
    expect(files).toEqual([{
      fileName: 'report.md',
      bytes: Buffer.from('artifact'),
      contentType: 'text/markdown',
    }])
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
    expect(output.sent[0]?.text).toContain('任务编号 #1.1')
    expect(output.sent[0]?.text).toContain('task task-fixture-1')
    expect(output.sent[0]?.text).toContain('未命名任务')
    expect(output.sent[0]?.text).toContain('已接收')
    expect(output.sent[0]?.text).toContain('排队 #1')
  })
})

describe('DingTalk AI Card task progress', () => {
  function cardPort() {
    const sent: Array<{ text: string; markdown: boolean }> = []
    const cards: Array<{
      op: 'create' | 'update'
      id?: string
      content: string
      flowStatus?: string
    }> = []
    let failCards = false
    const port: DingTalkRenderPort = {
      async sendText(_target, text, markdown) {
        sent.push({ text, markdown })
        return { messageId: `txt-${String(sent.length)}` }
      },
      async sendCard(_target, input) {
        if (failCards) throw new Error('card permission denied')
        cards.push({ op: 'create', content: input.content, ...(input.flowStatus === undefined ? {} : { flowStatus: input.flowStatus }) })
        return { messageId: 'card-1' }
      },
      async updateCard(messageId, input) {
        if (failCards) throw new Error('card update denied')
        cards.push({
          op: 'update',
          id: messageId,
          content: input.content,
          ...(input.flowStatus === undefined ? {} : { flowStatus: input.flowStatus }),
        })
      },
    }
    return {
      port,
      sent,
      cards,
      fail: () => { failCards = true },
    }
  }

  it('does not advertise card.outbound while still updating one status card by messageId', async () => {
    const output = cardPort()
    const adapter = new DingTalkChannelAdapter({ version: 'test', port: output.port, now: () => 999 })
    expect(adapter.canUpdateTaskProgress).toBe(true)
    // Status cards are internal progress rendering, not the generic
    // interactive card capability SHE uses to enable pickers/buttons.
    expect(adapter.descriptor.capabilities.values).toEqual(expect.arrayContaining([
      'text.inbound',
      'text.outbound',
      'markdown.outbound',
    ]))
    expect(adapter.descriptor.capabilities.values).toHaveLength(3)
    expect(adapter.descriptor.capabilities.values).not.toContain('card.outbound')
    expect(adapter.descriptor.extensions?.dingtalk).toMatchObject({ card: 'ai-card' })

    const accepted = reduceTaskFold(undefined, GATEWAY_V1_FIXTURES.taskEvents[0]!, target(), { now: 10 }).state
    const first = await adapter.renderTaskProgress(target(), taskFoldView(accepted), 'collapse')
    expect(first).toMatchObject({ messageId: 'card-1', deliveredAt: 999 })
    expect(output.cards[0]).toMatchObject({ op: 'create', flowStatus: '2' })
    expect(output.cards[0]?.content).toContain('task-fixture-1')
    expect(output.cards[0]?.content).toContain('已接收')

    const completed = reduceTaskFold(accepted, GATEWAY_V1_FIXTURES.completedEvent, target(), { now: 20 }).state
    const second = await adapter.renderTaskProgress(target(), taskFoldView(completed), 'collapse', 'card-1')
    expect(second).toMatchObject({ messageId: 'card-1' })
    expect(output.cards[1]).toMatchObject({ op: 'update', id: 'card-1', flowStatus: '3' })
    expect(output.sent).toEqual([])
  })

  it('degrades generic CardRenderIntent to text and never calls sendCard', async () => {
    const output = cardPort()
    const adapter = new DingTalkChannelAdapter({ version: 'test', port: output.port, now: () => 42 })
    expect(adapter.descriptor.capabilities.values).not.toContain('card.outbound')
    const receipt = await adapter.render(target(), {
      kind: 'card',
      renderId: 'model-picker-1',
      sequence: 3,
      title: '选择 Team Agent 模型',
      blocks: [{ type: 'list', items: [{ primary: 'model-a', secondary: '默认' }] }],
      actions: [{ id: 'pick-model-a', label: '选择 model-a', value: 'model-a' }],
    })
    expect(receipt).toMatchObject({ renderId: 'model-picker-1', sequence: 3, deliveredAt: 42 })
    expect(output.cards).toEqual([])
    expect(output.sent).toHaveLength(1)
    expect(output.sent[0]).toMatchObject({ markdown: true })
    expect(output.sent[0]?.text).toContain('选择 Team Agent 模型')
    expect(output.sent[0]?.text).toContain('[选择 model-a]')
  })

  it('falls back to text once when card creation fails and stays in text mode', async () => {
    const output = cardPort()
    output.fail()
    const adapter = new DingTalkChannelAdapter({ version: 'test', port: output.port })
    const accepted = reduceTaskFold(undefined, GATEWAY_V1_FIXTURES.taskEvents[0]!, target(), { now: 10 }).state
    const receipt = await adapter.renderTaskProgress(target(), taskFoldView(accepted), 'collapse')
    expect(receipt.messageId).toBe('txt-1')
    expect(output.cards).toHaveLength(0)
    expect(output.sent).toHaveLength(1)
    expect(output.sent[0]?.text).toContain('已接收')
    expect(adapter.canUpdateTaskProgress).toBe(false)

    await adapter.renderTaskProgress(target(), taskFoldView(accepted), 'collapse')
    expect(output.sent).toHaveLength(2)
    expect(output.cards).toHaveLength(0)
  })

  it('sends an immediate card or text receipt depending on card availability', async () => {
    const card = cardPort()
    const cardAdapter = new DingTalkChannelAdapter({ version: 'test', port: card.port })
    await expect(cardAdapter.renderAcceptedReceipt(target(), {
      requestId: 'req-1',
      taskId: 'task-9',
    })).resolves.toEqual({ mode: 'card', messageId: 'card-1' })
    expect(card.cards[0]?.content).toContain('消息已抵达')
    expect(card.cards[0]?.content).toContain('task-9')

    const text = port()
    const textAdapter = new DingTalkChannelAdapter({ version: 'test', port: text })
    await expect(textAdapter.renderAcceptedReceipt(target(), {
      requestId: 'req-2',
      taskId: 'task-10',
    })).resolves.toEqual({ mode: 'text' })
    expect(text.sent[0]?.text).toContain('消息已抵达')
    expect(text.sent[0]?.text).toContain('task-10')
  })
})
