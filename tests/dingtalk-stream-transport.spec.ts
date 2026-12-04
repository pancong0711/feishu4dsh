import { describe, expect, it, vi } from 'vitest'
import {
  DingTalkReplyError,
  DingTalkStreamTransport,
  describeDingTalkNetworkError,
  normalizeDingTalkRobotMessage,
} from '../src/platforms/dingtalk/index.js'

interface FakeDownstream {
  readonly headers: { readonly messageId: string; readonly topic?: string }
  readonly data: string
}

class FakeSdkClient {
  static last: FakeSdkClient | undefined
  readonly callbacks = new Map<string, (message: FakeDownstream) => void>()
  readonly acks: string[] = []
  connected = false
  reconnecting = false
  disconnected = false

  constructor(readonly options: Record<string, unknown>) {
    FakeSdkClient.last = this
  }

  registerCallbackListener(topic: string, callback: (message: FakeDownstream) => void): this {
    this.callbacks.set(topic, callback)
    return this
  }

  async connect(): Promise<void> { this.connected = true }
  disconnect(): void { this.connected = false; this.disconnected = true }
  socketCallBackResponse(messageId: string): void { this.acks.push(messageId) }
  emit(payload: unknown): void {
    this.callbacks.get('/robot')?.({
      headers: { messageId: 'downstream-1', topic: '/robot' },
      data: JSON.stringify(payload),
    })
  }
}

function sdkModule() {
  return {
    DWClient: FakeSdkClient,
    TOPIC_ROBOT: '/robot',
  }
}

describe('DingTalk Stream transport', () => {
  it('normalizes text robot messages and ignores unsupported/non-text payloads', () => {
    expect(normalizeDingTalkRobotMessage({
      msgtype: 'text',
      msgId: 'msg-1',
      conversationId: 'cid-1',
      conversationType: '2',
      senderStaffId: 'staff-1',
      senderNick: 'Alice',
      text: { content: 'hello' },
      sessionWebhook: 'https://oapi.dingtalk.com/robot/send?access_token=x',
      isInAtList: true,
    })).toMatchObject({
      messageId: 'msg-1',
      conversationId: 'cid-1',
      conversationType: 'group',
      senderId: 'staff-1',
      text: 'hello',
      mentionedBot: true,
    })
    expect(normalizeDingTalkRobotMessage({ msgtype: 'image' })).toBeUndefined()
    expect(normalizeDingTalkRobotMessage({ msgtype: 'text', text: { content: '  ' } })).toBeUndefined()
  })

  it('acks inbound callbacks before forwarding normalized messages', async () => {
    const received: unknown[] = []
    const transport = new DingTalkStreamTransport({
      clientId: 'id',
      clientSecret: 'secret',
      loadSdk: sdkModule,
    })
    await transport.start(message => received.push(message))
    const client = FakeSdkClient.last
    expect(client).toBeDefined()
    client?.emit({
      msgtype: 'text',
      msgId: 'msg-1',
      conversationId: 'cid-1',
      conversationType: '1',
      senderStaffId: 'staff-1',
      text: { content: 'hello' },
      sessionWebhook: 'https://oapi.dingtalk.com/robot/send?access_token=x',
    })
    expect(client?.acks).toEqual(['downstream-1'])
    expect(received).toHaveLength(1)
    expect(transport.status().connected).toBe(true)
    await transport.stop()
    expect(transport.status().connected).toBe(false)
  })

  it('flattens native fetch causes into actionable network diagnostics', () => {
    const cause = Object.assign(new Error('getaddrinfo ENOTFOUND oapi.dingtalk.com'), {
      code: 'ENOTFOUND',
      syscall: 'getaddrinfo',
      hostname: 'oapi.dingtalk.com',
    })
    const detail = describeDingTalkNetworkError(new TypeError('fetch failed', { cause }))
    expect(detail).toContain('fetch failed')
    expect(detail).toContain('code=ENOTFOUND')
    expect(detail).toContain('syscall=getaddrinfo')
    expect(detail).toContain('hostname=oapi.dingtalk.com')
  })

  it('labels webhook transport failures as reply failures, not SHE backend errors', async () => {
    const reports: string[] = []
    const cause = Object.assign(new Error('connect ECONNREFUSED'), {
      code: 'ECONNREFUSED',
      syscall: 'connect',
      address: '203.0.113.1',
      port: 443,
    })
    const fetcher = vi.fn(async () => {
      throw new TypeError('fetch failed', { cause })
    }) as unknown as typeof fetch
    const transport = new DingTalkStreamTransport({
      clientId: 'id',
      clientSecret: 'secret',
      loadSdk: sdkModule,
      fetch: fetcher,
      report: line => reports.push(line),
    })
    await transport.start(() => undefined)
    FakeSdkClient.last?.emit({
      msgtype: 'text',
      msgId: 'msg-1',
      conversationId: 'cid-1',
      conversationType: '2',
      senderStaffId: 'staff-1',
      text: { content: 'hello' },
      sessionWebhook: 'https://oapi.dingtalk.com/robot/send?access_token=x',
    })
    await expect(transport.sendText({ conversationId: 'cid-1', replyToMessageId: 'msg-1' }, 'done', true))
      .rejects.toBeInstanceOf(DingTalkReplyError)
    const reportText = reports.join(String.fromCharCode(10))
    expect(reportText).toContain('DingTalk reply transport failed')
    expect(reportText).toContain('code=ECONNREFUSED')
    expect(transport.status().lastError).toContain('code=ECONNREFUSED')
    await transport.stop()
  })

  it('sends markdown through the session webhook of the original message', async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = []
    const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(url), init })
      return new Response(JSON.stringify({ errcode: 0, errmsg: 'ok' }), { status: 200 })
    }) as typeof fetch
    const transport = new DingTalkStreamTransport({
      clientId: 'id',
      clientSecret: 'secret',
      loadSdk: sdkModule,
      fetch: fetcher,
    })
    await transport.start(() => undefined)
    FakeSdkClient.last?.emit({
      msgtype: 'text',
      msgId: 'msg-1',
      conversationId: 'cid-1',
      conversationType: '2',
      senderStaffId: 'staff-1',
      text: { content: 'hello' },
      sessionWebhook: 'https://oapi.dingtalk.com/robot/send?access_token=x',
    })
    await transport.sendText({ conversationId: 'cid-1', replyToMessageId: 'msg-1' }, '**done**', true)
    expect(requests).toHaveLength(1)
    expect(requests[0]?.url).toContain('access_token=x')
    expect(JSON.parse(String(requests[0]?.init?.body))).toEqual({
      msgtype: 'markdown',
      markdown: { title: 'Agent', text: '**done**' },
    })
    await transport.stop()
  })
})
