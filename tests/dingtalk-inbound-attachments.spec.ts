import { describe, expect, it } from 'vitest'
import {
  CHANNEL_CAPABILITIES_V1,
  GATEWAY_PROTOCOL_VERSION,
  makeCapabilitySet,
  type AttachmentRef,
  type GatewayCommandInvocation,
  type GatewayHealth,
  type GatewayMessageEvent,
  type GatewayServerEvent,
  type GatewaySnapshot,
  type GatewayWelcome,
} from '@she/protocol'
import type {
  SheAttachmentUploadInput,
  SheRuntimeClient,
  SheServerEvent,
} from '../src/integrations/she/index.js'
import {
  DingTalkSheGateway,
  DingTalkStreamTransport,
  type DingTalkInboundMessage,
  type DingTalkInboundSpool,
  type DingTalkResourceDownloadOptions,
  type DingTalkSendTarget,
  type DingTalkTransport,
  type DingTalkTransportStatus,
  type DingTalkGatewayConfig,
} from '../src/platforms/dingtalk/index.js'

const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00])
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

class FakeDingTalkTransport implements DingTalkTransport {
  connected = false
  readonly sent: Array<{ target: DingTalkSendTarget; text: string; markdown: boolean }> = []
  readonly downloads: Array<{ fileKey: string; options?: DingTalkResourceDownloadOptions }> = []
  readonly downloadResults = new Map<string, Uint8Array | Error>()
  private handler: ((message: DingTalkInboundMessage) => void) | undefined

  async start(onMessage: (message: DingTalkInboundMessage) => void): Promise<void> {
    this.handler = onMessage
    this.connected = true
  }

  async stop(): Promise<void> {
    this.connected = false
    this.handler = undefined
  }

  emit(message: DingTalkInboundMessage): void {
    this.handler?.(message)
  }

  async sendText(target: DingTalkSendTarget, text: string, markdown: boolean): Promise<{ messageId: string }> {
    this.sent.push({ target, text, markdown })
    return { messageId: `dt-${String(this.sent.length)}` }
  }

  async downloadResource(fileKey: string, options?: DingTalkResourceDownloadOptions): Promise<Buffer> {
    this.downloads.push({ fileKey, ...(options === undefined ? {} : { options }) })
    const result = this.downloadResults.get(fileKey)
    if (result instanceof Error) throw result
    if (result === undefined) throw new Error(`unexpected download for ${fileKey}`)
    return Buffer.from(result)
  }

  status(): DingTalkTransportStatus {
    return { connected: this.connected, lastError: null, lastInboundAt: null, reconnecting: false }
  }
}

function memorySpool() {
  const entries = new Map<string, DingTalkInboundMessage>()
  const spool: DingTalkInboundSpool = {
    save: async message => { entries.set(message.messageId, message) },
    delete: async messageId => { entries.delete(messageId) },
    loadAll: async () => [],
  }
  return { spool, entries }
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

interface FakeSheOptions {
  readonly withUpload?: boolean
  readonly uploadError?: unknown
}

function fakeClient(options: FakeSheOptions = {}) {
  const messages: GatewayMessageEvent[] = []
  const commands: GatewayCommandInvocation[] = []
  const uploads: SheAttachmentUploadInput[] = []
  const client: SheRuntimeClient = {
    health: async () => health(),
    hello: async () => welcome(),
    message: async message => {
      messages.push(message)
      return { accepted: true, requestId: message.requestId, taskId: 'task-1', topicId: 'topic-1' }
    },
    command: async command => {
      commands.push(command)
      return {
        accepted: true,
        requestId: command.requestId,
        taskId: 'task-1',
        topicId: 'topic-1',
        commandResult: { renderIntents: [] },
      }
    },
    interaction: async interaction => ({ accepted: true, interactionId: interaction.interactionId }),
    events: async function* (eventOptions): AsyncIterable<SheServerEvent> {
      await new Promise<void>(resolve => {
        if (eventOptions.signal?.aborted) resolve()
        else eventOptions.signal?.addEventListener('abort', () => resolve(), { once: true })
      })
    },
    snapshot: async (): Promise<GatewaySnapshot> => ({
      schema: 1,
      cursor: '0',
      generatedAt: 1,
      tasks: [],
      topics: [],
    }),
    close: async () => undefined,
    ...(options.withUpload === false ? {} : {
      uploadAttachment: async (input: SheAttachmentUploadInput): Promise<AttachmentRef> => {
        uploads.push(input)
        if (options.uploadError !== undefined) throw options.uploadError
        return {
          id: `att-${String(uploads.length)}`,
          fileName: input.fileName,
          ...(input.mediaType === undefined ? {} : { mediaType: input.mediaType }),
          bytes: input.bytes.byteLength,
          source: 'upload',
        }
      },
    }),
  }
  return { client, messages, commands, uploads }
}

function config(limits: { maxBytes?: number; maxTotalBytes?: number; maxCount?: number } = {}): DingTalkGatewayConfig {
  return {
    connector: 'dingtalk4dsh',
    connectorId: 'dingtalk-test',
    instanceLabel: 'Test DingTalk bot',
    dingtalk: {
      clientId: 'id',
      clientSecret: 'secret',
      robotCode: 'robot-config',
      requireMention: false,
      senderAllowlist: [],
      conversationAllowlist: [],
    },
    she: {
      enabled: true,
      socketPath: '/tmp/she.sock',
      tokenFile: '/tmp/she.token',
      timeoutMs: 1_000,
    },
    cursorFile: '/tmp/dingtalk-cursor',
    inboundAttachments: {
      maxBytes: limits.maxBytes ?? 10 * 1024 * 1024,
      maxTotalBytes: limits.maxTotalBytes ?? 20 * 1024 * 1024,
      maxCount: limits.maxCount ?? 10,
    },
  }
}

function message(overrides: Partial<DingTalkInboundMessage> = {}): DingTalkInboundMessage {
  return {
    messageId: 'msg-file',
    conversationId: 'cid-1',
    conversationType: 'single',
    senderId: 'staff-1',
    text: '<file key="dc-file" name="project.zip"/>',
    resources: [{ type: 'file', fileKey: 'dc-file', fileName: 'project.zip' }],
    mentionedBot: true,
    robotCode: 'robot-1',
    replyTargetId: 'dt-target:1',
    ...overrides,
  }
}

async function waitFor(check: () => boolean, timeoutMs = 1_000): Promise<void> {
  const startedAt = Date.now()
  while (!check()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error('waitFor timeout')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

async function startGateway(
  client: SheRuntimeClient,
  limits: { maxBytes?: number; maxTotalBytes?: number; maxCount?: number } = {},
) {
  const transport = new FakeDingTalkTransport()
  const spool = memorySpool()
  const gateway = new DingTalkSheGateway({
    config: config(limits),
    version: 'test',
    report: () => undefined,
    transport,
    inboundSpool: spool.spool,
    createClient: async () => client,
  })
  await expect(gateway.start()).resolves.toMatchObject({ ok: true, state: 'ready' })
  return { transport, gateway, spool }
}

describe('DingTalk SHE gateway inbound attachments', () => {
  it('downloads a file, uploads bytes to SHE and attaches the server ref', async () => {
    const she = fakeClient()
    const { transport, gateway, spool } = await startGateway(she.client)
    transport.downloadResults.set('dc-file', ZIP)
    transport.emit(message())
    await waitFor(() => she.messages.length === 1)

    expect(transport.downloads).toEqual([{
      fileKey: 'dc-file',
      options: { robotCode: 'robot-1', maxBytes: 10 * 1024 * 1024 },
    }])
    expect(she.uploads).toHaveLength(1)
    expect(she.uploads[0]).toMatchObject({ fileName: 'project.zip', mediaType: 'application/zip' })
    expect(Buffer.from(she.uploads[0]!.bytes).equals(ZIP)).toBe(true)
    expect(she.messages[0]).toMatchObject({
      kind: 'message',
      text: '<file key="dc-file" name="project.zip"/>',
      connectorId: 'dingtalk-test',
      channel: 'dingtalk',
      capabilities: expect.arrayContaining(['file.inbound', 'image.inbound']),
      attachments: [{
        id: 'att-1',
        fileName: 'project.zip',
        mediaType: 'application/zip',
        bytes: ZIP.byteLength,
      }],
    })
    await waitFor(() => transport.sent.length === 1)
    expect(transport.sent[0]).toMatchObject({ markdown: false })
    expect(transport.sent[0]?.text).toContain('消息已抵达')
    expect(spool.entries.size).toBe(0)
    expect(gateway.status().capabilities).toEqual(expect.arrayContaining(['file.inbound', 'image.inbound']))
    await gateway.stop()
  })

  it('runs the real Stream normalizer and transport download through the gateway', async () => {
    class FakeSdkClient {
      static last: FakeSdkClient | undefined
      readonly callbacks = new Map<string, (message: { headers: { messageId: string; topic?: string }; data: string }) => void>()
      readonly acks: string[] = []
      connected = false
      reconnecting = false
      constructor(readonly options: Record<string, unknown>) { FakeSdkClient.last = this }
      registerCallbackListener(topic: string, callback: (message: { headers: { messageId: string; topic?: string }; data: string }) => void): this {
        this.callbacks.set(topic, callback)
        return this
      }
      async connect(): Promise<void> { this.connected = true }
      disconnect(): void { this.connected = false }
      socketCallBackResponse(messageId: string): void { this.acks.push(messageId) }
      emit(payload: unknown, messageId = 'downstream-media'): void {
        this.callbacks.get('/robot')?.({
          headers: { messageId, topic: '/robot' },
          data: JSON.stringify(payload),
        })
      }
    }
    const she = fakeClient()
    const transport = new DingTalkStreamTransport({
      clientId: 'id',
      clientSecret: 'secret',
      robotCode: 'robot-config',
      loadSdk: () => ({
        DWClient: FakeSdkClient as unknown as new (options: { clientId: string; clientSecret: string; debug?: boolean }) => never,
        TOPIC_ROBOT: '/robot',
      }) as never,
      fileApi: {
        async sendFile() { return undefined },
        async downloadMessageFile(input) {
          expect(input).toEqual({ downloadCode: 'dc-stream', robotCode: 'robot-stream', maxBytes: 10 * 1024 * 1024 })
          return ZIP
        },
      },
    })
    const spool = memorySpool()
    const gateway = new DingTalkSheGateway({
      config: config(),
      version: 'test',
      report: () => undefined,
      transport,
      inboundSpool: spool.spool,
      createClient: async () => she.client,
    })
    await expect(gateway.start()).resolves.toMatchObject({ ok: true, state: 'ready' })
    FakeSdkClient.last?.emit({
      msgtype: 'file',
      msgId: 'msg-stream-file',
      conversationId: 'cid-stream',
      conversationType: '1',
      senderStaffId: 'staff-1',
      robotCode: 'robot-stream',
      content: { downloadCode: 'dc-stream', fileName: 'project.zip' },
      sessionWebhook: 'https://oapi.dingtalk.com/robot/send?access_token=redacted',
    })
    await waitFor(() => she.messages.length === 1)
    expect(she.uploads[0]).toMatchObject({ fileName: 'project.zip', mediaType: 'application/zip' })
    expect(she.messages[0]).toMatchObject({
      text: '<file key="dc-stream" name="project.zip"/>',
      attachments: [{ fileName: 'project.zip', mediaType: 'application/zip' }],
    })
    await gateway.stop()
  })

  it('downloads images through the same pipeline and infers media type/name', async () => {
    const she = fakeClient()
    const { transport, gateway } = await startGateway(she.client)
    transport.downloadResults.set('dc-pic', PNG)
    transport.emit(message({
      messageId: 'msg-pic',
      text: '![image](dc-pic)',
      resources: [{ type: 'image', fileKey: 'dc-pic' }],
    }))
    await waitFor(() => she.messages.length === 1)

    expect(she.uploads[0]).toMatchObject({ fileName: 'image-1.png', mediaType: 'image/png' })
    expect(she.messages[0]?.attachments?.[0]).toMatchObject({
      fileName: 'image-1.png',
      mediaType: 'image/png',
    })
    await gateway.stop()
  })

  it('preserves multi-resource order from rich-text callbacks', async () => {
    const she = fakeClient()
    const { transport, gateway } = await startGateway(she.client)
    transport.downloadResults.set('dc-a', ZIP)
    transport.downloadResults.set('dc-b', PNG)
    transport.emit(message({
      messageId: 'msg-multi',
      text: '请看 ![image](dc-b) 和 <file key="dc-a" name="a.zip"/>',
      resources: [
        { type: 'image', fileKey: 'dc-b' },
        { type: 'file', fileKey: 'dc-a', fileName: 'a.zip' },
      ],
    }))
    await waitFor(() => she.messages.length === 1)

    expect(transport.downloads.map(item => item.fileKey)).toEqual(['dc-b', 'dc-a'])
    expect(she.uploads.map(item => item.fileName)).toEqual(['image-1.png', 'a.zip'])
    expect(she.messages[0]?.attachments?.map(ref => ref.id)).toEqual(['att-1', 'att-2'])
    await gateway.stop()
  })

  it('rejects over-limit files with an explicit error and no SHE message', async () => {
    const she = fakeClient()
    const { transport, gateway } = await startGateway(she.client, { maxBytes: 4 })
    transport.downloadResults.set('dc-file', ZIP)
    transport.emit(message())
    await waitFor(() => transport.sent.length === 1)

    expect(she.uploads).toEqual([])
    expect(she.messages).toEqual([])
    expect(transport.sent[0]?.text).toContain('无法把文件 project.zip 发送到 SHE')
    expect(transport.sent[0]?.text).toContain('超过单文件上限')
    await gateway.stop()
  })

  it('returns clear download/upload failures without submitting placeholders', async () => {
    const downloadShe = fakeClient()
    const first = await startGateway(downloadShe.client)
    first.transport.downloadResults.set('dc-file', new Error('downloadCode expired'))
    first.transport.emit(message())
    await waitFor(() => first.transport.sent.length === 1)
    expect(first.transport.sent[0]?.text).toContain('下载附件失败')
    expect(first.transport.sent[0]?.text).toContain('downloadCode expired')
    expect(downloadShe.messages).toEqual([])
    await first.gateway.stop()

    const uploadError = Object.assign(new Error('attachment exceeds maximum size'), { code: 'invalid_request' })
    const uploadShe = fakeClient({ uploadError })
    const second = await startGateway(uploadShe.client)
    second.transport.downloadResults.set('dc-file', ZIP)
    second.transport.emit(message({ messageId: 'msg-upload' }))
    await waitFor(() => second.transport.sent.length === 1)
    expect(second.transport.sent[0]?.text).toContain('上传附件失败')
    expect(second.transport.sent[0]?.text).toContain('invalid_request')
    expect(uploadShe.messages).toEqual([])
    await second.gateway.stop()
  })

  it('fails fast when the SHE client lacks uploadAttachment', async () => {
    const she = fakeClient({ withUpload: false })
    const { transport, gateway } = await startGateway(she.client)
    transport.downloadResults.set('dc-file', ZIP)
    transport.emit(message())
    await waitFor(() => transport.sent.length === 1)

    expect(transport.downloads).toEqual([])
    expect(she.messages).toEqual([])
    expect(transport.sent[0]?.text).toContain('不支持入站附件上传')
    await gateway.stop()
  })

  it('downloads a real http OSS downloadUrl from a Stream file callback end-to-end', async () => {
    class FakeSdkClient {
      static last: FakeSdkClient | undefined
      readonly callbacks = new Map<string, (message: { headers: { messageId: string; topic?: string }; data: string }) => void>()
      readonly acks: string[] = []
      connected = false
      reconnecting = false
      constructor(readonly options: Record<string, unknown>) { FakeSdkClient.last = this }
      registerCallbackListener(topic: string, callback: (message: { headers: { messageId: string; topic?: string }; data: string }) => void): this {
        this.callbacks.set(topic, callback)
        return this
      }
      async connect(): Promise<void> { this.connected = true }
      disconnect(): void { this.connected = false }
      socketCallBackResponse(messageId: string): void { this.acks.push(messageId) }
      emit(payload: unknown, messageId = 'downstream-http-file'): void {
        this.callbacks.get('/robot')?.({
          headers: { messageId, topic: '/robot' },
          data: JSON.stringify(payload),
        })
      }
    }
    const requests: string[] = []
    const jsonBody = (body: unknown): Response => new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
    const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
      const text = String(url)
      requests.push(`${init?.method ?? 'GET'} ${text}`)
      if (text.endsWith('/v1.0/oauth2/accessToken')) return jsonBody({ accessToken: 'api-token', expireIn: 7_200 })
      if (text.endsWith('/v1.0/robot/messageFiles/download')) {
        return jsonBody({
          downloadUrl: 'http://bucket.oss-cn-zhangjiakou.aliyuncs.com/yundisk0/file.zip?Expires=1&Signature=sig',
        })
      }
      if (text.startsWith('https://bucket.oss-cn-zhangjiakou.aliyuncs.com/')) {
        return new Response(Buffer.from(ZIP), {
          status: 200,
          headers: { 'content-length': String(ZIP.byteLength) },
        })
      }
      return new Response(JSON.stringify({ code: 'not_found' }), { status: 404 })
    }) as typeof fetch
    const she = fakeClient()
    const transport = new DingTalkStreamTransport({
      clientId: 'id',
      clientSecret: 'secret',
      robotCode: 'robot-config',
      fetch: fetcher,
      loadSdk: () => ({
        DWClient: FakeSdkClient as unknown as new (options: { clientId: string; clientSecret: string; debug?: boolean }) => never,
        TOPIC_ROBOT: '/robot',
      }) as never,
    })
    const spool = memorySpool()
    const gateway = new DingTalkSheGateway({
      config: config(),
      version: 'test',
      report: () => undefined,
      transport,
      inboundSpool: spool.spool,
      createClient: async () => she.client,
    })
    await expect(gateway.start()).resolves.toMatchObject({ ok: true, state: 'ready' })
    FakeSdkClient.last?.emit({
      msgtype: 'file',
      msgId: 'msg-stream-http-file',
      conversationId: 'cid-stream',
      conversationType: '1',
      senderStaffId: 'staff-1',
      robotCode: 'robot-stream',
      content: JSON.stringify({ downloadCode: 'dc-http', fileName: 'project.zip' }),
      sessionWebhook: 'https://oapi.dingtalk.com/robot/send?access_token=redacted',
    })
    await waitFor(() => she.messages.length === 1)
    expect(requests).toContain('POST https://api.dingtalk.com/v1.0/oauth2/accessToken')
    expect(requests).toContain('POST https://api.dingtalk.com/v1.0/robot/messageFiles/download')
    expect(requests).toContain('GET https://bucket.oss-cn-zhangjiakou.aliyuncs.com/yundisk0/file.zip?Expires=1&Signature=sig')
    expect(she.uploads[0]).toMatchObject({ fileName: 'project.zip', mediaType: 'application/zip' })
    expect(Buffer.from(she.uploads[0]!.bytes).equals(ZIP)).toBe(true)
    expect(she.messages[0]).toMatchObject({
      text: '<file key="dc-http" name="project.zip"/>',
      attachments: [{ fileName: 'project.zip', mediaType: 'application/zip' }],
    })
    await waitFor(() => spool.entries.size === 0)
    await gateway.stop()
  })

  it('uploads resources attached to slash commands', async () => {
    const she = fakeClient()
    const { transport, gateway } = await startGateway(she.client)
    transport.downloadResults.set('dc-file', ZIP)
    transport.emit(message({
      messageId: 'msg-command',
      text: '/submit project.zip',
    }))
    await waitFor(() => she.commands.length === 1)

    expect(she.messages).toEqual([])
    expect(she.commands[0]).toMatchObject({
      kind: 'command',
      rawCommand: '/submit project.zip',
      attachments: [{ id: 'att-1', fileName: 'project.zip', mediaType: 'application/zip' }],
    })
    await gateway.stop()
  })
})
