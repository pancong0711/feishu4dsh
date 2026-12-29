import { describe, expect, it, vi } from 'vitest'
import {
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
  emit(payload: unknown, messageId = 'downstream-1'): void {
    this.callbacks.get('/robot')?.({
      headers: { messageId, topic: '/robot' },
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

function payload(messageId = 'msg-1', sessionWebhook = 'https://oapi.dingtalk.com/robot/send?access_token=x') {
  return {
    msgtype: 'text',
    msgId: messageId,
    conversationId: 'cid-1',
    conversationType: '1',
    senderStaffId: 'staff-1',
    text: { content: 'hello' },
    sessionWebhook,
  }
}

async function waitFor(check: () => boolean, timeoutMs = 1_000): Promise<void> {
  const started = Date.now()
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timeout')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

function okResponse(): Response {
  return new Response(JSON.stringify({ errcode: 0, errmsg: 'ok' }), { status: 200 })
}

describe('DingTalk Stream transport', () => {
  it('normalizes text robot messages and ignores unsupported/non-text payloads', () => {
    expect(normalizeDingTalkRobotMessage(payload())).toMatchObject({
      messageId: 'msg-1',
      conversationId: 'cid-1',
      conversationType: 'single',
      senderId: 'staff-1',
      text: 'hello',
      mentionedBot: true,
    })
    expect(normalizeDingTalkRobotMessage({ msgtype: 'image' })).toBeUndefined()
    expect(normalizeDingTalkRobotMessage({ msgtype: 'text', text: { content: '  ' } })).toBeUndefined()
  })

  it('acks only after the async inbound callback acknowledges durable acceptance', async () => {
    let release: (() => void) | undefined
    const accepted = new Promise<void>(resolve => { release = resolve })
    const received: unknown[] = []
    const transport = new DingTalkStreamTransport({
      clientId: 'id',
      clientSecret: 'secret',
      loadSdk: sdkModule,
    })
    await transport.start(async message => {
      received.push(message)
      await accepted
    })
    const client = FakeSdkClient.last
    client?.emit(payload())
    await Promise.resolve()
    expect(received).toHaveLength(1)
    expect(client?.acks).toEqual([])
    release?.()
    await waitFor(() => client?.acks.length === 1)
    expect(client?.acks).toEqual(['downstream-1'])
    expect(transport.status().connected).toBe(true)
    await transport.stop()
  })

  it('does not ACK when the inbound callback fails', async () => {
    const transport = new DingTalkStreamTransport({
      clientId: 'id',
      clientSecret: 'secret',
      loadSdk: sdkModule,
    })
    await transport.start(() => { throw new Error('spool unavailable') })
    const client = FakeSdkClient.last
    client?.emit(payload())
    await waitFor(() => (transport.status().lastError ?? '').includes('spool unavailable'))
    expect(client?.acks).toEqual([])
    await transport.stop()
  })

  it('deduplicates repeated message ids and ACKs duplicates without redispatch', async () => {
    const received: string[] = []
    const transport = new DingTalkStreamTransport({
      clientId: 'id',
      clientSecret: 'secret',
      loadSdk: sdkModule,
    })
    await transport.start(message => { received.push(message.messageId) })
    const client = FakeSdkClient.last
    client?.emit(payload('msg-dup'), 'downstream-1')
    client?.emit(payload('msg-dup'), 'downstream-2')
    await waitFor(() => client?.acks.length === 2)
    expect(received).toEqual(['msg-dup'])
    expect([...(client?.acks ?? [])].sort()).toEqual(['downstream-1', 'downstream-2'])
    await transport.stop()
  })

  it('flattens nested native fetch causes into actionable network diagnostics', () => {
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

  it('reports webhook transport failures with their code and real network cause', async () => {
    const cause = Object.assign(new Error('connect ECONNREFUSED'), {
      code: 'ECONNREFUSED',
      syscall: 'connect',
      address: '203.0.113.1',
      port: 443,
    })
    const transport = new DingTalkStreamTransport({
      clientId: 'id',
      clientSecret: 'secret',
      loadSdk: sdkModule,
      postJson: async () => { throw new TypeError('fetch failed', { cause }) },
      sendMaxAttempts: 1,
      sendMinIntervalMs: 0,
    })
    await transport.start(() => undefined)
    FakeSdkClient.last?.emit(payload())
    await expect(transport.sendText(
      { conversationId: 'cid-1', replyToMessageId: 'msg-1' },
      'done',
      false,
    )).rejects.toMatchObject({
      code: 'dingtalk_reply_network_error',
      message: expect.stringContaining('code=ECONNREFUSED'),
    })
    expect(transport.status().lastError).toContain('code=ECONNREFUSED')
    await transport.stop()
  })

  it('sends markdown through the registered session webhook and clears lastError on success', async () => {
    let shouldFail = true
    const requests: Array<{ url: string; body: unknown }> = []
    const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(url), body: JSON.parse(String(init?.body)) })
      if (shouldFail) return new Response(JSON.stringify({ errcode: 500, errmsg: 'temporary' }), { status: 500 })
      return okResponse()
    }) as typeof fetch
    const transport = new DingTalkStreamTransport({
      clientId: 'id',
      clientSecret: 'secret',
      loadSdk: sdkModule,
      fetch: fetcher,
      sendMaxAttempts: 1,
      sendMinIntervalMs: 0,
    })
    await transport.start(() => undefined)
    FakeSdkClient.last?.emit(payload())
    await expect(transport.sendText(
      { conversationId: 'cid-1', replyToMessageId: 'msg-1' },
      '**done**',
      true,
    )).rejects.toMatchObject({ code: 'dingtalk_reply_http_error' })
    expect(transport.status().lastError).not.toBeNull()
    shouldFail = false
    await transport.sendText({ conversationId: 'cid-1', replyToMessageId: 'msg-1' }, '**done**', true)
    expect(transport.status().lastError).toBeNull()
    expect(requests).toHaveLength(2)
    expect(requests[1]?.url).toContain('access_token=x')
    expect(requests[1]?.body).toEqual({
      msgtype: 'markdown',
      markdown: { title: 'Agent', text: '**done**' },
    })
    await transport.stop()
  })

  it('retries retryable HTTP failures and then succeeds', async () => {
    let calls = 0
    const fetcher = vi.fn(async () => {
      calls += 1
      if (calls === 1) return new Response(JSON.stringify({ errcode: 500, errmsg: 'busy' }), { status: 500 })
      return okResponse()
    }) as typeof fetch
    const transport = new DingTalkStreamTransport({
      clientId: 'id',
      clientSecret: 'secret',
      loadSdk: sdkModule,
      fetch: fetcher,
      sendMaxAttempts: 2,
      sendRetryBaseMs: 0,
      sendMinIntervalMs: 0,
    })
    await transport.start(() => undefined)
    FakeSdkClient.last?.emit(payload())
    await transport.sendText({ conversationId: 'cid-1', replyToMessageId: 'msg-1' }, 'done', false)
    expect(calls).toBe(2)
    await transport.stop()
  })

  it('rejects empty/malformed 200 responses instead of claiming delivery', async () => {
    const transport = new DingTalkStreamTransport({
      clientId: 'id',
      clientSecret: 'secret',
      loadSdk: sdkModule,
      fetch: (async () => new Response('{}', { status: 200 })) as typeof fetch,
      sendMaxAttempts: 1,
      sendMinIntervalMs: 0,
    })
    await transport.start(() => undefined)
    FakeSdkClient.last?.emit(payload())
    await expect(transport.sendText(
      { conversationId: 'cid-1', replyToMessageId: 'msg-1' },
      'done',
      false,
    )).rejects.toMatchObject({ code: 'dingtalk_reply_invalid_response' })
    await transport.stop()
  })

  it('prefers the original replyTargetId over the latest conversation webhook', async () => {
    const urls: string[] = []
    const fetcher = vi.fn(async (url: string | URL | Request) => {
      urls.push(String(url))
      return okResponse()
    }) as typeof fetch
    const transport = new DingTalkStreamTransport({
      clientId: 'id',
      clientSecret: 'secret',
      loadSdk: sdkModule,
      fetch: fetcher,
      sendMinIntervalMs: 0,
    })
    const received: Array<{ messageId: string; replyTargetId?: string }> = []
    await transport.start(message => { received.push(message) })
    FakeSdkClient.last?.emit(payload('msg-1', 'https://oapi.dingtalk.com/robot/send?access_token=one'))
    FakeSdkClient.last?.emit(payload('msg-2', 'https://oapi.dingtalk.com/robot/send?access_token=two'))
    await waitFor(() => received.length === 2)
    await transport.sendText({
      conversationId: 'cid-1',
      replyToMessageId: 'msg-1',
      replyTargetId: received[0]?.replyTargetId,
    }, 'reply to first', false)
    expect(urls[0]).toContain('access_token=one')
    await transport.stop()
  })

  it('returns a stable expiry error once the webhook TTL has passed', async () => {
    let now = 1_000
    const fetcher = vi.fn(async () => okResponse()) as typeof fetch
    const transport = new DingTalkStreamTransport({
      clientId: 'id',
      clientSecret: 'secret',
      loadSdk: sdkModule,
      fetch: fetcher,
      now: () => now,
      webhookTtlMs: 10,
      sendMaxAttempts: 1,
    })
    await transport.start(() => undefined)
    FakeSdkClient.last?.emit(payload())
    now += 11
    await expect(transport.sendText(
      { conversationId: 'cid-1', replyToMessageId: 'msg-1' },
      'late',
      false,
    )).rejects.toMatchObject({ code: 'dingtalk_session_webhook_expired' })
    expect(fetcher).not.toHaveBeenCalled()
    await transport.stop()
  })

  it('rejects untrusted sessionWebhook hosts', async () => {
    const transport = new DingTalkStreamTransport({
      clientId: 'id',
      clientSecret: 'secret',
      loadSdk: sdkModule,
      allowedWebhookHosts: ['oapi.dingtalk.com'],
      sendMaxAttempts: 1,
    })
    await transport.start(() => undefined)
    FakeSdkClient.last?.emit(payload('msg-1', 'https://evil.example/steal'))
    await expect(transport.sendText(
      { conversationId: 'cid-1', replyToMessageId: 'msg-1' },
      'done',
      false,
    )).rejects.toMatchObject({ code: 'dingtalk_session_webhook_expired' })
    await transport.stop()
  })

  it('delegates native file delivery to the injected file API', async () => {
    const delivered:unknown[] = []
    const transport = new DingTalkStreamTransport({
      clientId: 'id',
      clientSecret: 'secret',
      loadSdk: sdkModule,
      sendMinIntervalMs: 0,
      fileApi: {
        async sendFile(target, file) {
          delivered.push({ target, file })
          return { messageId: 'file-query-key' }
        },
      },
    })
    await transport.start(() => undefined)
    await expect(transport.sendFile(
      { conversationId: 'cid-1', conversationType: 'group', robotCode: 'robot-1' },
      { fileName: 'report.pdf', bytes: Buffer.from('pdf') },
    )).resolves.toEqual({ messageId: 'file-query-key' })
    expect(delivered).toEqual([{
      target: { conversationId: 'cid-1', conversationType: 'group', robotCode: 'robot-1' },
      file: { fileName: 'report.pdf', bytes: Buffer.from('pdf') },
    }])
    await transport.stop()
  })

  it('splits long text into ordered chunks below the configured limit', async () => {
    const bodies: unknown[] = []
    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)))
      return okResponse()
    }) as typeof fetch
    const transport = new DingTalkStreamTransport({
      clientId: 'id',
      clientSecret: 'secret',
      loadSdk: sdkModule,
      fetch: fetcher,
      maxTextChars: 5,
      sendMinIntervalMs: 0,
    })
    await transport.start(() => undefined)
    FakeSdkClient.last?.emit(payload())
    await transport.sendText(
      { conversationId: 'cid-1', replyToMessageId: 'msg-1' },
      'abcdefghij',
      false,
    )
    const contents = bodies.map(body => (body as { text: { content: string } }).text.content)
    expect(contents.join('')).toBe('abcdefghij')
    expect(contents.every(content => content.length <= 5)).toBe(true)
    await transport.stop()
  })


  it('normalizes file, picture, audio, video and rich-text callbacks with resources', () => {
    const base = {
      msgId: 'msg-media',
      conversationId: 'cid-1',
      conversationType: '1',
      senderStaffId: 'staff-1',
      robotCode: 'robot-1',
      isInAtList: false,
    }
    expect(normalizeDingTalkRobotMessage({
      ...base,
      msgtype: 'file',
      content: { downloadCode: 'dc-file', fileName: 'project.zip' },
    })).toMatchObject({
      messageId: 'msg-media',
      text: '<file key="dc-file" name="project.zip"/>',
      resources: [{ type: 'file', fileKey: 'dc-file', fileName: 'project.zip' }],
    })
    expect(normalizeDingTalkRobotMessage({
      ...base,
      msgtype: 'file',
      content: JSON.stringify({ downloadCode: 'dc-json', fileName: 'report.pdf' }),
    })).toMatchObject({
      resources: [{ type: 'file', fileKey: 'dc-json', fileName: 'report.pdf' }],
    })
    expect(normalizeDingTalkRobotMessage({
      ...base,
      msgtype: 'picture',
      content: { downloadCode: 'dc-pic' },
    })).toMatchObject({
      text: '![image](dc-pic)',
      resources: [{ type: 'image', fileKey: 'dc-pic' }],
    })
    expect(normalizeDingTalkRobotMessage({
      ...base,
      msgtype: 'audio',
      content: { downloadCode: 'dc-audio', duration: 3_000 },
    })).toMatchObject({
      text: '<audio key="dc-audio" duration="3000ms"/>',
      resources: [{ type: 'audio', fileKey: 'dc-audio', durationMs: 3_000 }],
    })
    expect(normalizeDingTalkRobotMessage({
      ...base,
      msgtype: 'video',
      content: { downloadCode: 'dc-video', fileName: 'clip.mp4' },
    })).toMatchObject({
      resources: [{ type: 'video', fileKey: 'dc-video', fileName: 'clip.mp4' }],
    })
    expect(normalizeDingTalkRobotMessage({
      ...base,
      msgtype: 'richText',
      content: {
        richText: [
          { text: '请看 ' },
          { downloadCode: 'dc-rich', type: 'picture' },
          { text: ' 和附件 ' },
          { downloadCode: 'dc-doc', fileName: 'notes.zip' },
        ],
      },
    })).toMatchObject({
      text: '请看 ![image](dc-rich) 和附件 <file key="dc-doc" name="notes.zip"/>',
      resources: [
        { type: 'image', fileKey: 'dc-rich' },
        { type: 'file', fileKey: 'dc-doc', fileName: 'notes.zip' },
      ],
    })
    expect(normalizeDingTalkRobotMessage({ ...base, msgtype: 'markdown', text: { content: 'x' } })).toBeUndefined()
  })

  it('delegates inbound media download to the file API with robotCode and byte cap', async () => {
    const downloads: unknown[] = []
    const transport = new DingTalkStreamTransport({
      clientId: 'id',
      clientSecret: 'secret',
      loadSdk: sdkModule,
      robotCode: 'robot-config',
      fileApi: {
        async sendFile() { return undefined },
        async downloadMessageFile(input) {
          downloads.push(input)
          return Buffer.from('file-bytes')
        },
      },
    })
    await expect(transport.downloadResource('dc-1', { maxBytes: 55 })).resolves.toEqual(Buffer.from('file-bytes'))
    expect(downloads).toEqual([{
      downloadCode: 'dc-1',
      robotCode: 'robot-config',
      maxBytes: 55,
    }])
    await expect(transport.downloadResource('dc-2', { robotCode: 'robot-inbound' })).resolves.toEqual(Buffer.from('file-bytes'))
    expect(downloads[1]).toEqual({
      downloadCode: 'dc-2',
      robotCode: 'robot-inbound',
    })
    await transport.stop()
  })

  it('falls back to the clientId as robotCode and fails clearly when download is unavailable', async () => {
    const downloads: unknown[] = []
    const withoutRobot = new DingTalkStreamTransport({
      clientId: 'ding-talk-app-key',
      clientSecret: 'secret',
      loadSdk: sdkModule,
      fileApi: {
        async sendFile() { return undefined },
        async downloadMessageFile(input) {
          downloads.push(input)
          return Buffer.from('file-bytes')
        },
      },
    })
    await expect(withoutRobot.downloadResource('dc-1')).resolves.toEqual(Buffer.from('file-bytes'))
    expect(downloads).toEqual([{ downloadCode: 'dc-1', robotCode: 'ding-talk-app-key' }])

    const withoutAnyRobotCode = new DingTalkStreamTransport({
      clientId: '',
      clientSecret: 'secret',
      loadSdk: sdkModule,
      fileApi: {
        async sendFile() { return undefined },
        async downloadMessageFile() { return Buffer.from('unused') },
      },
    })
    await expect(withoutAnyRobotCode.downloadResource('dc-1'))
      .rejects.toMatchObject({ code: 'dingtalk_inbound_robot_code_missing' })

    const withoutDownload = new DingTalkStreamTransport({
      clientId: 'id',
      clientSecret: 'secret',
      loadSdk: sdkModule,
      robotCode: 'robot-1',
      fileApi: {
        async sendFile() { return undefined },
      },
    })
    await expect(withoutDownload.downloadResource('dc-1'))
      .rejects.toMatchObject({ code: 'dingtalk_inbound_download_unavailable' })
  })
})
