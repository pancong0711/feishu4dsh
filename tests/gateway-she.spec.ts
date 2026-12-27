import { describe, expect, it } from 'vitest'
import {
  CHANNEL_CAPABILITIES_V1,
  GATEWAY_PROTOCOL_VERSION,
  GATEWAY_V1_FIXTURES,
  makeCapabilitySet,
  type GatewayHealth,
  type GatewayInteractionResponse,
  type GatewayMessageEvent,
  type GatewayServerEvent,
  type GatewaySnapshot,
  type GatewayWelcome,
  type RenderIntent,
} from '@she/protocol'
import type { FeishuPort, SendInput } from '../src/adapter.js'
import { resolveAuthorization } from '../src/acl.js'
import type { FeishuChannelCore } from '../src/channel/index.js'
import type { SheGatewayConfig } from '../src/gateway/config.js'
import { SheGateway } from '../src/gateway/she-gateway.js'
import {
  MemorySheApprovalCardStore,
  MemorySheCardTargetStore,
  type SheApprovalActionClient,
  type SheApprovalCardStore,
  type SheCardTargetStore,
  type SheRuntimeClient,
  type SheServerEvent,
} from '../src/integrations/she/index.js'
import { permissionApproval, approvalEvent } from './she-approval-fixtures.js'

interface SentRecord {
  readonly to: string
  readonly input: SendInput
  readonly options?: unknown
}

class FakeFeishuPort {
  readonly sent: SentRecord[] = []
  readonly updates: Array<{ messageId: string; card: object }> = []
  readonly listeners = new Map<string, Array<(...args: unknown[]) => void>>()
  connected = false

  async connect(): Promise<void> { this.connected = true }
  async disconnect(): Promise<void> { this.connected = false }
  get botIdentity(): undefined { return undefined }
  on(name: string, handler: (...args: unknown[]) => void): () => void {
    const list = this.listeners.get(name) ?? []
    list.push(handler)
    this.listeners.set(name, list)
    return () => {
      this.listeners.set(name, (this.listeners.get(name) ?? []).filter(item => item !== handler))
    }
  }
  async send(to: string, input: SendInput, options?: unknown) {
    this.sent.push({ to, input, options })
    return { messageId: `msg-${String(this.sent.length)}`, createTime: Date.now() }
  }
  async updateCard(messageId: string, card: object): Promise<void> {
    this.updates.push({ messageId, card })
  }
  emit(name: string, payload: unknown): void {
    for (const handler of this.listeners.get(name) ?? []) handler(payload)
  }
}

function health(): GatewayHealth {
  return {
    status: 'ok',
    service: 'she-control-plane',
    version: '0.3.1',
    protocolVersion: GATEWAY_PROTOCOL_VERSION,
    capabilities: makeCapabilitySet(CHANNEL_CAPABILITIES_V1),
    checkedAt: 1,
  }
}

function welcome(): GatewayWelcome {
  return {
    protocolVersion: GATEWAY_PROTOCOL_VERSION,
    serverVersion: '0.3.1',
    capabilities: makeCapabilitySet(CHANNEL_CAPABILITIES_V1),
  }
}

function fakeClient(
  commandRenderIntents: readonly RenderIntent[] = [GATEWAY_V1_FIXTURES.renderIntents[0]!],
) {
  const messages: GatewayMessageEvent[] = []
  const commands: string[] = []
  const interactions: GatewayInteractionResponse[] = []
  const pendingEvents: SheServerEvent[] = []
  let wake: (() => void) | undefined
  let closed = false
  const client: SheRuntimeClient = {
    health: async () => health(),
    hello: async () => welcome(),
    message: async message => {
      messages.push(message)
      return { accepted: true, requestId: message.requestId, taskId: 'task-message', topicId: 'topic-message' }
    },
    command: async command => {
      commands.push(command.rawCommand)
      return {
        accepted: true,
        requestId: command.requestId,
        taskId: 'task-1',
        topicId: 'topic-1',
        commandResult: { renderIntents: [...commandRenderIntents] },
      }
    },
    interaction: async interaction => {
      interactions.push(interaction)
      return {
        accepted: true,
        interactionId: interaction.interactionId,
        commandResult: { renderIntents: [GATEWAY_V1_FIXTURES.renderIntents[0]!] },
      }
    },
    async *events(options): AsyncIterable<SheServerEvent> {
      while (!options.signal?.aborted) {
        const next = pendingEvents.shift()
        if (next !== undefined) {
          yield next
          continue
        }
        await new Promise<void>(resolve => {
          wake = resolve
          if (options.signal?.aborted) resolve()
          else options.signal?.addEventListener('abort', () => resolve(), { once: true })
          setTimeout(resolve, 5)
        })
        wake = undefined
      }
    },
    snapshot: async (): Promise<GatewaySnapshot> => GATEWAY_V1_FIXTURES.snapshot,
    downloadArtifact: async () => ({ bytes: Buffer.from('report') }),
    close: async () => { closed = true },
  }
  return {
    client,
    messages,
    commands,
    interactions,
    enqueue(event: SheServerEvent) {
      pendingEvents.push(event)
      wake?.()
    },
    get closed() { return closed },
  }
}

function config(): SheGatewayConfig {
  return {
    backend: 'she',
    connectorId: 'feishu-test',
    instanceLabel: 'Test Feishu bot',
    feishu: {
      appId: 'cli_test',
      appSecret: 'secret',
      domain: 'feishu',
      connectionMode: 'websocket',
      webhookPort: 3081,
      requireMention: false,
      senderAllowlist: [],
      groupAllowlist: [],
      approvers: [],
      locale: 'zh-CN',
      maxSendFileBytes: 20 * 1024 * 1024,
      approvalTimeoutMs: 10_000,
    },
    she: {
      enabled: true,
      socketPath: '/tmp/she-control.sock',
      tokenFile: '/tmp/she-token',
      timeoutMs: 1_000,
    },
    cursorFile: '/tmp/she-cursor',
  }
}

function message(text: string): Record<string, unknown> {
  return {
    messageId: `om_${Math.random().toString(36).slice(2, 8)}`,
    chatId: 'oc_chat',
    chatType: 'group',
    senderId: 'ou_user',
    senderName: 'User',
    content: text,
    rawContentType: 'text',
    resources: [],
    mentions: [],
    mentionAll: false,
    mentionedBot: true,
    createTime: Date.now(),
    threadId: 'omt_thread',
  }
}

async function waitFor(check: () => boolean, timeoutMs = 1_000): Promise<void> {
  const startedAt = Date.now()
  while (!check()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error('waitFor timeout')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

function gatewayFor(
  client: SheRuntimeClient,
  options: {
    readonly approvalActions?: SheApprovalActionClient
    readonly approvers?: readonly string[]
    readonly approvalCardStore?: SheApprovalCardStore
    readonly cardTargetStore?: SheCardTargetStore
    readonly reports?: string[]
  } = {},
) {
  const feishu = new FakeFeishuPort()
  const core = {
    port: feishu as unknown as FeishuPort,
    authorization: resolveAuthorization({
      senderAllowlist: [],
      groupAllowlist: [],
      approvers: options.approvers ?? [],
    }),
  } satisfies FeishuChannelCore
  const gateway = new SheGateway({
    config: config(),
    version: 'test',
    report: line => options.reports?.push(line),
    core,
    createClient: async () => client,
    ...(options.approvalActions === undefined ? {} : { createApprovalClient: () => options.approvalActions as SheApprovalActionClient }),
    ...(options.approvalCardStore === undefined ? {} : { approvalCardStore: options.approvalCardStore }),
    ...(options.cardTargetStore === undefined ? {} : { cardTargetStore: options.cardTargetStore }),
  })
  return { feishu, gateway }
}

async function startGateway() {
  const she = fakeClient()
  const { feishu, gateway } = gatewayFor(she.client)
  const started = await gateway.start()
  expect(started.ok).toBe(true)
  return { feishu, she, gateway }
}

describe('standalone feishu4dsh → SHE gateway', () => {
  it('forwards an ordinary message without requiring /she', async () => {
    const { feishu, she, gateway } = await startGateway()
    feishu.emit('message', message('hello SHE'))
    await waitFor(() => she.messages.length === 1)
    expect(she.messages[0]).toMatchObject({
      kind: 'message',
      text: 'hello SHE',
      actor: { id: 'ou_user', kind: 'user' },
      conversation: { id: 'oc_chat:omt_thread', kind: 'thread', parentId: 'oc_chat' },
      connectorId: 'feishu-test',
      channel: 'feishu',
      eventType: 'message',
      capabilities: expect.arrayContaining(['text.inbound', 'text.outbound']),
      extensions: { connector: { connectorId: 'feishu-test', channel: 'feishu' } },
    })
    await gateway.stop()
  })

  it('passes slash input through as an opaque command and renders the result', async () => {
    const { feishu, she, gateway } = await startGateway()
    feishu.emit('message', message('/agent opencode'))
    await waitFor(() => she.commands.length === 1)
    expect(she.commands).toEqual(['/agent opencode'])
    await waitFor(() => feishu.sent.length > 0)
    expect(feishu.sent[0]?.input).toEqual({ markdown: 'SHE is healthy.' })
    await gateway.stop()
  })

  it('forwards card/form interactions with the original thread target', async () => {
    const she = fakeClient([GATEWAY_V1_FIXTURES.renderIntents[1]!])
    const { feishu, gateway } = gatewayFor(she.client, { cardTargetStore: new MemorySheCardTargetStore() })
    await expect(gateway.start()).resolves.toMatchObject({ ok: true, state: 'ready' })
    const inbound = message('/card')
    feishu.emit('message', inbound)
    await waitFor(() => feishu.sent.some(record => record.input.card !== undefined))
    const cardRecord = feishu.sent.find(record => record.input.card !== undefined)!
    const cardMessageId = `msg-${String(feishu.sent.indexOf(cardRecord) + 1)}`
    expect(cardRecord.options).toEqual({ replyTo: inbound.messageId, replyInThread: true })

    feishu.emit('cardAction', {
      messageId: cardMessageId,
      chatId: 'oc_chat',
      operator: { openId: 'ou_user', name: 'User' },
      action: {
        value: {
          she: {
            interactionId: 'int-form',
            actionId: 'submit',
            fields: [{ id: 'notes', name: 'f0', type: 'text' }],
          },
        },
        tag: 'button',
      },
      raw: { action: { form_value: { f0: 'hello' } } },
    })
    await waitFor(() => she.interactions.length === 1)
    expect(she.interactions[0]).toMatchObject({
      interactionId: 'int-form',
      values: { notes: 'hello' },
      conversation: { id: 'oc_chat:omt_thread', kind: 'thread', parentId: 'oc_chat', threadId: 'omt_thread' },
      replyTo: { messageId: inbound.messageId, threadId: 'omt_thread' },
    })
    const interactionReply = feishu.sent.at(-1)
    expect(interactionReply?.to).toBe('oc_chat')
    expect(interactionReply?.options).toEqual({ replyTo: inbound.messageId, replyInThread: true })
    await gateway.stop()
  })

  it('restores an ordinary card target after a connector restart and rejects unknown cards safely', async () => {
    const store = new MemorySheCardTargetStore()
    const firstShe = fakeClient([GATEWAY_V1_FIXTURES.renderIntents[1]!])
    const first = gatewayFor(firstShe.client, { cardTargetStore: store })
    await expect(first.gateway.start()).resolves.toMatchObject({ ok: true, state: 'ready' })
    const inbound = message('/card')
    first.feishu.emit('message', inbound)
    await waitFor(() => first.feishu.sent.some(record => record.input.card !== undefined))
    const cardMessageId = `msg-${String(first.feishu.sent.indexOf(first.feishu.sent.find(record => record.input.card !== undefined)!) + 1)}`
    await first.gateway.stop()

    const secondShe = fakeClient()
    const second = gatewayFor(secondShe.client, { cardTargetStore: store })
    await expect(second.gateway.start()).resolves.toMatchObject({ ok: true, state: 'ready' })
    second.feishu.emit('cardAction', {
      messageId: cardMessageId,
      chatId: 'oc_chat',
      operator: { openId: 'ou_user', name: 'User' },
      action: {
        value: { she: { interactionId: 'int-after-restart', actionId: 'submit' } },
        tag: 'button',
      },
      raw: { action: { form_value: {} } },
    })
    await waitFor(() => secondShe.interactions.length === 1)
    expect(secondShe.interactions[0]).toMatchObject({
      interactionId: 'int-after-restart',
      conversation: { id: 'oc_chat:omt_thread', kind: 'thread', parentId: 'oc_chat', threadId: 'omt_thread' },
      replyTo: { messageId: inbound.messageId, threadId: 'omt_thread' },
    })
    await second.gateway.stop()

    // An unknown card must never degrade to a group-level SHE interaction.
    const reports: string[] = []
    const thirdShe = fakeClient()
    const third = gatewayFor(thirdShe.client, { reports })
    await expect(third.gateway.start()).resolves.toMatchObject({ ok: true, state: 'ready' })
    third.feishu.emit('cardAction', {
      messageId: 'om_card_unknown',
      chatId: 'oc_chat',
      operator: { openId: 'ou_user', name: 'User' },
      action: {
        value: { she: { interactionId: 'int-unknown', actionId: 'submit' } },
        tag: 'button',
      },
    })
    await waitFor(() => reports.some(line => line.includes('card interaction int-unknown rejected')))
    expect(thirdShe.interactions).toHaveLength(0)
    expect(third.feishu.sent).toHaveLength(1)
    expect(third.feishu.sent[0]).toMatchObject({
      to: 'oc_chat',
      input: { text: expect.stringContaining('SHE 交互上下文已失效') },
      options: { replyTo: 'om_card_unknown', replyInThread: true },
    })
    await third.gateway.stop()
  })

  it('refuses to send a thread-targeted reply when replyTo.messageId is missing', async () => {
    const reports: string[] = []
    const she = fakeClient()
    const { feishu, gateway } = gatewayFor(she.client, { reports })
    await expect(gateway.start()).resolves.toMatchObject({ ok: true, state: 'ready' })
    feishu.emit('message', { ...message('/hello'), messageId: undefined })
    await waitFor(() => reports.some(line => line.includes('feishu_reply_anchor_missing')))
    expect(feishu.sent).toHaveLength(0)
    expect(reports.some(line =>
      line.includes('replyTo.messageId=-')
      && line.includes('conversationId=oc_chat:omt_thread')
      && line.includes('conversationKind=thread'))).toBe(true)
    await gateway.stop()
  })

  it('routes canonical approval clicks to the SHE approval API and rejects foreign chats', async () => {
    const she = fakeClient()
    const resolved: Array<{ approvalId: string; optionId?: string; actorId: string }> = []
    const approvalActions: SheApprovalActionClient = {
      getApproval: async () => permissionApproval,
      resolveApproval: async (approvalId, input, actor) => {
        resolved.push({
          approvalId,
          ...(input.optionId === undefined ? {} : { optionId: input.optionId }),
          actorId: actor.id,
        })
        return {
          ...permissionApproval,
          status: 'approved',
          resolution: {
            approvalId,
            decision: input.decision,
            optionId: input.optionId ?? '',
            resolvedBy: { kind: 'user', id: actor.id },
            resolvedAt: 9,
          },
        }
      },
      cancelApproval: async () => ({ ...permissionApproval, status: 'cancelled' }),
    }
    const { feishu, gateway } = gatewayFor(she.client, { approvalActions })
    await expect(gateway.start()).resolves.toMatchObject({ ok: true, state: 'ready' })
    const inbound = message('run this')
    feishu.emit('message', inbound)
    await waitFor(() => she.messages.length === 1)
    she.enqueue({
      type: 'approval',
      event: approvalEvent({
        ...permissionApproval,
        request: {
          ...permissionApproval.request,
          context: { taskId: 'task-message', topicId: 'topic-message' },
        },
      }),
    })
    await waitFor(() => feishu.sent.some(record => record.input.card !== undefined))
    const cardRecord = feishu.sent.find(record => record.input.card !== undefined)
    const cardMessageId = `msg-${String(feishu.sent.indexOf(cardRecord!) + 1)}`
    expect(cardRecord?.options).toEqual({ replyTo: inbound.messageId, replyInThread: true })

    feishu.emit('cardAction', {
      messageId: cardMessageId,
      chatId: 'oc_chat',
      operator: { openId: 'ou_admin', name: 'Admin' },
      action: {
        value: {
          kind: 'she-approval',
          approvalId: permissionApproval.request.approvalId,
          decision: 'approve',
          optionId: 'allow-once',
        },
        tag: 'button',
      },
    })
    await waitFor(() => resolved.length === 1)
    expect(resolved).toEqual([{
      approvalId: 'approval-permission-1',
      optionId: 'allow-once',
      actorId: 'feishu:ou_admin',
    }])

    feishu.emit('cardAction', {
      messageId: cardMessageId,
      chatId: 'oc_other_chat',
      operator: { openId: 'ou_admin', name: 'Admin' },
      action: {
        value: {
          kind: 'she-approval',
          approvalId: permissionApproval.request.approvalId,
          decision: 'approve',
          optionId: 'allow-once',
        },
        tag: 'button',
      },
    })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(resolved).toHaveLength(1)
    await gateway.stop()
  })

  it('restores the approval card target and message mapping after a connector restart', async () => {
    const store = new MemorySheApprovalCardStore()
    const resolved: string[] = []
    const approvalActions: SheApprovalActionClient = {
      getApproval: async () => permissionApproval,
      resolveApproval: async (approvalId, input, actor) => {
        resolved.push(`${approvalId}:${input.optionId ?? ''}:${actor.id}`)
        return {
          ...permissionApproval,
          status: 'approved',
          resolution: {
            approvalId,
            decision: 'approve',
            optionId: input.optionId ?? '',
            resolvedBy: { kind: 'user', id: actor.id },
            resolvedAt: 10,
          },
        }
      },
      cancelApproval: async () => permissionApproval,
    }
    const firstShe = fakeClient()
    const first = gatewayFor(firstShe.client, { approvalActions, approvalCardStore: store })
    await expect(first.gateway.start()).resolves.toMatchObject({ ok: true, state: 'ready' })
    first.feishu.emit('message', message('run this'))
    await waitFor(() => firstShe.messages.length === 1)
    firstShe.enqueue({
      type: 'approval',
      event: approvalEvent({
        ...permissionApproval,
        request: {
          ...permissionApproval.request,
          context: { taskId: 'task-message', topicId: 'topic-message' },
        },
      }),
    })
    await waitFor(() => first.feishu.sent.some(record => record.input.card !== undefined))
    await first.gateway.stop()

    const secondShe = fakeClient()
    const second = gatewayFor(secondShe.client, { approvalActions, approvalCardStore: store })
    await expect(second.gateway.start()).resolves.toMatchObject({ ok: true, state: 'ready' })
    second.feishu.emit('cardAction', {
      messageId: 'msg-1',
      chatId: 'oc_chat',
      operator: { openId: 'ou_admin', name: 'Admin' },
      action: {
        value: {
          kind: 'she-approval',
          approvalId: permissionApproval.request.approvalId,
          decision: 'approve',
          optionId: 'allow-once',
        },
        tag: 'button',
      },
    })
    await waitFor(() => resolved.length === 1)
    expect(resolved).toEqual(['approval-permission-1:allow-once:feishu:ou_admin'])
    await second.gateway.stop()
  })

  it('honours the configured approver allowlist for approval card clicks', async () => {
    const she = fakeClient()
    let calls = 0
    const approvalActions: SheApprovalActionClient = {
      getApproval: async () => permissionApproval,
      resolveApproval: async () => {
        calls += 1
        return permissionApproval
      },
      cancelApproval: async () => permissionApproval,
    }
    const { feishu, gateway } = gatewayFor(she.client, { approvalActions, approvers: ['ou_owner'] })
    await expect(gateway.start()).resolves.toMatchObject({ ok: true, state: 'ready' })
    const inbound = message('run this')
    feishu.emit('message', inbound)
    await waitFor(() => she.messages.length === 1)
    she.enqueue({
      type: 'approval',
      event: approvalEvent({
        ...permissionApproval,
        request: {
          ...permissionApproval.request,
          context: { taskId: 'task-message', topicId: 'topic-message' },
        },
      }),
    })
    await waitFor(() => feishu.sent.some(record => record.input.card !== undefined))
    const cardRecord = feishu.sent.find(record => record.input.card !== undefined)
    const cardMessageId = `msg-${String(feishu.sent.indexOf(cardRecord!) + 1)}`
    expect(cardRecord?.options).toEqual({ replyTo: inbound.messageId, replyInThread: true })
    feishu.emit('cardAction', {
      messageId: cardMessageId,
      chatId: 'oc_chat',
      operator: { openId: 'ou_not_owner', name: 'Not Owner' },
      action: {
        value: {
          kind: 'she-approval',
          approvalId: permissionApproval.request.approvalId,
          decision: 'approve',
          optionId: 'allow-once',
        },
        tag: 'button',
      },
    })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(calls).toBe(0)
    await gateway.stop()
  })

  it('reports health and closes cleanly', async () => {
    const { gateway, she } = await startGateway()
    expect(gateway.health()).toMatchObject({
      schema: 1,
      ok: true,
      connector: 'feishu4dsh',
      channel: 'feishu',
      displayName: 'Feishu/Lark',
      version: 'test',
      process: { state: 'running' },
      transport: { connected: true, lastInboundAt: null },
      she: { reachable: true, connected: true, state: 'ready', protocolVersion: 'gateway.v1', serverVersion: '0.3.1' },
      connectorId: 'feishu-test',
      connectorInfo: { id: 'feishu-test', channel: 'feishu', version: 'test' },
      platform: { connected: true, reconnecting: false },
      reconnecting: false,
      backend: 'she',
      feishuConnected: true,
      sheState: 'ready',
      sheVersion: '0.3.1',
    })
    await gateway.stop()
    expect(gateway.health().ok).toBe(false)
    expect(she.closed).toBe(true)
  })

  it('reports transport disconnected before start and no secrets in status', async () => {
    const she = fakeClient()
    const { gateway } = gatewayFor(she.client)
    const status = gateway.status()
    expect(status).toMatchObject({
      ok: false,
      process: { state: 'stopped' },
      transport: { connected: false },
      she: { reachable: false, state: 'stopped' },
    })
    expect(JSON.stringify(status)).not.toContain('secret')
  })

  it('reports SHE protocol incompatibility without claiming ready', async () => {
    const she = fakeClient()
    const incompatible: SheRuntimeClient = {
      ...she.client,
      hello: async () => ({ ...welcome(), protocolVersion: 'gateway.v2' as 'gateway.v1' }),
    }
    const { gateway } = gatewayFor(incompatible)
    const started = await gateway.start()
    expect(started.ok).toBe(false)
    const status = gateway.status()
    expect(status.ok).toBe(false)
    expect(status.she.state).toBe('unavailable')
    expect(status.she.lastError).toMatchObject({ code: 'protocol_mismatch' })
    await gateway.stop()
  })

  it('drops readiness while Feishu is reconnecting and recovers afterwards', async () => {
    const { feishu, gateway } = await startGateway()
    feishu.emit('reconnecting')
    expect(gateway.status()).toMatchObject({
      ok: false,
      transport: { connected: false, reconnecting: true },
    })
    feishu.emit('reconnected')
    expect(gateway.status()).toMatchObject({
      ok: true,
      transport: { connected: true, reconnecting: false },
    })
    await gateway.stop()
  })

  it('reports missing SHE capabilities as not ready', async () => {
    const she = fakeClient()
    const limited: SheRuntimeClient = {
      ...she.client,
      hello: async () => ({
        ...welcome(),
        capabilities: makeCapabilitySet(['text.inbound']),
      }),
    }
    const { gateway } = gatewayFor(limited)
    const started = await gateway.start()
    expect(started.ok).toBe(true)
    expect(gateway.status()).toMatchObject({
      ok: false,
      she: { lastError: { code: 'she_capability_missing', retryable: false } },
    })
    await gateway.stop()
  })
})
