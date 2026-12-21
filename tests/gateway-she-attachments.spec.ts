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
import type { FeishuPort, SendInput } from '../src/adapter.js'
import { resolveAuthorization } from '../src/acl.js'
import type { FeishuChannelCore } from '../src/channel/index.js'
import type { SheGatewayConfig } from '../src/gateway/config.js'
import { SheGateway } from '../src/gateway/she-gateway.js'
import type {
  SheAttachmentUploadInput,
  SheRuntimeClient,
  SheServerEvent,
} from '../src/integrations/she/index.js'

const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00])
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

interface SentRecord {
  readonly to: string
  readonly input: SendInput
  readonly options?: unknown
}

class FakeFeishuPort {
  readonly sent: SentRecord[] = []
  readonly updates: Array<{ messageId: string; card: object }> = []
  readonly downloads: Array<{ fileKey: string; type: string; messageId: string }> = []
  readonly downloadResults = new Map<string, Uint8Array | Error>()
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
  async downloadResource(fileKey: string, type: string, messageId: string): Promise<Buffer> {
    this.downloads.push({ fileKey, type, messageId })
    const result = this.downloadResults.get(fileKey)
    if (result instanceof Error) throw result
    if (result === undefined) throw new Error(`unexpected download for ${fileKey}`)
    return Buffer.from(result)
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
      return { accepted: true, requestId: message.requestId, taskId: 'task-message', topicId: 'topic-message' }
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
    async *events(eventOptions): AsyncIterable<SheServerEvent> {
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

function config(overrides: {
  readonly maxBytes?: number
  readonly maxTotalBytes?: number
  readonly maxCount?: number
} = {}): SheGatewayConfig {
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
    inboundAttachments: {
      maxBytes: overrides.maxBytes ?? 10 * 1024 * 1024,
      maxTotalBytes: overrides.maxTotalBytes ?? 20 * 1024 * 1024,
      maxCount: overrides.maxCount ?? 10,
    },
  }
}

function message(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    messageId: `om_${Math.random().toString(36).slice(2, 8)}`,
    chatId: 'oc_chat',
    chatType: 'group',
    senderId: 'ou_user',
    senderName: 'User',
    content: 'hello',
    rawContentType: 'text',
    resources: [],
    mentions: [],
    mentionAll: false,
    mentionedBot: true,
    createTime: Date.now(),
    threadId: 'omt_thread',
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
  overrides: Parameters<typeof config>[0] = {},
) {
  const feishu = new FakeFeishuPort()
  const core = {
    port: feishu as unknown as FeishuPort,
    authorization: resolveAuthorization({ senderAllowlist: [], groupAllowlist: [], approvers: [] }),
  } satisfies FeishuChannelCore
  const gateway = new SheGateway({
    config: config(overrides),
    version: 'test',
    report: () => undefined,
    core,
    createClient: async () => client,
  })
  await expect(gateway.start()).resolves.toMatchObject({ ok: true, state: 'ready' })
  return { feishu, gateway }
}

function sentTexts(feishu: FakeFeishuPort): string[] {
  return feishu.sent
    .map(record => 'text' in record.input ? record.input.text : '')
    .filter(text => text !== '')
}

describe('standalone Feishu SHE gateway inbound attachments', () => {
  it('downloads a zip, uploads bytes to SHE and attaches the server ref', async () => {
    const she = fakeClient()
    const { feishu, gateway } = await startGateway(she.client)
    feishu.downloadResults.set('file_v3_zip', ZIP)
    feishu.emit('message', message({
      messageId: 'om_zip',
      content: '<file key="file_v3_zip" name="project.zip"/>',
      resources: [{ type: 'file', fileKey: 'file_v3_zip', fileName: 'project.zip' }],
    }))
    await waitFor(() => she.messages.length === 1)

    expect(feishu.downloads).toEqual([
      { fileKey: 'file_v3_zip', type: 'file', messageId: 'om_zip' },
    ])
    expect(she.uploads).toHaveLength(1)
    expect(she.uploads[0]).toMatchObject({ fileName: 'project.zip', mediaType: 'application/zip' })
    expect(Buffer.from(she.uploads[0]!.bytes).equals(ZIP)).toBe(true)
    expect(she.messages[0]).toMatchObject({
      kind: 'message',
      text: '<file key="file_v3_zip" name="project.zip"/>',
      connectorId: 'feishu-test',
      attachments: [{
        id: 'att-1',
        fileName: 'project.zip',
        mediaType: 'application/zip',
        bytes: ZIP.byteLength,
        source: 'upload',
      }],
    })
    expect(sentTexts(feishu)).toEqual([])
    await gateway.stop()
  })

  it('uses the image download endpoint and uploads images as ordinary attachments', async () => {
    const she = fakeClient()
    const { feishu, gateway } = await startGateway(she.client)
    feishu.downloadResults.set('img_key', PNG)
    feishu.emit('message', message({
      messageId: 'om_img',
      content: '![image](img_key)',
      resources: [{ type: 'image', fileKey: 'img_key', fileName: 'photo.png' }],
    }))
    await waitFor(() => she.messages.length === 1)

    expect(feishu.downloads).toEqual([{ fileKey: 'img_key', type: 'image', messageId: 'om_img' }])
    expect(she.uploads[0]).toMatchObject({ fileName: 'photo.png', mediaType: 'image/png' })
    expect(she.messages[0]?.attachments).toHaveLength(1)
    await gateway.stop()
  })

  it('does not drop attachment-only messages with empty text', async () => {
    const she = fakeClient()
    const { feishu, gateway } = await startGateway(she.client)
    feishu.downloadResults.set('file_v3_zip', ZIP)
    feishu.emit('message', message({
      messageId: 'om_attachment_only',
      content: '',
      resources: [{ type: 'file', fileKey: 'file_v3_zip', fileName: 'project.zip' }],
    }))
    await waitFor(() => she.messages.length === 1)

    expect(she.messages[0]).toMatchObject({ text: '', attachments: [{ fileName: 'project.zip' }] })
    await gateway.stop()
  })

  it('preserves multi-attachment order in uploads and event refs', async () => {
    const she = fakeClient()
    const { feishu, gateway } = await startGateway(she.client)
    feishu.downloadResults.set('f1', ZIP)
    feishu.downloadResults.set('i1', PNG)
    feishu.downloadResults.set('f2', ZIP)
    feishu.emit('message', message({
      messageId: 'om_multi',
      content: 'three files',
      resources: [
        { type: 'file', fileKey: 'f1', fileName: 'a.zip' },
        { type: 'image', fileKey: 'i1', fileName: 'b.png' },
        { type: 'file', fileKey: 'f2', fileName: 'c.zip' },
      ],
    }))
    await waitFor(() => she.messages.length === 1)

    expect(she.uploads.map(item => item.fileName)).toEqual(['a.zip', 'b.png', 'c.zip'])
    expect(she.messages[0]?.attachments?.map(ref => ref.fileName)).toEqual(['a.zip', 'b.png', 'c.zip'])
    expect(she.messages[0]?.attachments?.map(ref => ref.id)).toEqual(['att-1', 'att-2', 'att-3'])
    await gateway.stop()
  })

  it('rejects an over-count message before download or upload', async () => {
    const she = fakeClient()
    const { feishu, gateway } = await startGateway(she.client, { maxCount: 1 })
    feishu.downloadResults.set('f1', ZIP)
    feishu.emit('message', message({
      messageId: 'om_count',
      content: 'too many',
      resources: [
        { type: 'file', fileKey: 'f1', fileName: 'a.zip' },
        { type: 'file', fileKey: 'f1', fileName: 'b.zip' },
      ],
    }))
    await waitFor(() => feishu.sent.length === 1)

    expect(feishu.downloads).toEqual([])
    expect(she.uploads).toEqual([])
    expect(she.messages).toEqual([])
    expect(sentTexts(feishu)[0]).toContain('附件数量超过上限')
    await gateway.stop()
  })

  it('rejects an oversized single file without uploading or submitting a message', async () => {
    const she = fakeClient()
    const { feishu, gateway } = await startGateway(she.client, { maxBytes: 4 })
    feishu.downloadResults.set('f1', ZIP)
    feishu.emit('message', message({
      messageId: 'om_large',
      content: '<file key="f1" name="big.zip"/>',
      resources: [{ type: 'file', fileKey: 'f1', fileName: 'big.zip' }],
    }))
    await waitFor(() => feishu.sent.length === 1)

    expect(she.uploads).toEqual([])
    expect(she.messages).toEqual([])
    expect(sentTexts(feishu)[0]).toContain('无法把文件 big.zip 发送到 SHE')
    expect(sentTexts(feishu)[0]).toContain('超过单文件上限')
    await gateway.stop()
  })

  it('rejects a message over the total attachment limit', async () => {
    const she = fakeClient()
    const { feishu, gateway } = await startGateway(she.client, { maxBytes: 100, maxTotalBytes: 10 })
    feishu.downloadResults.set('f1', ZIP)
    feishu.downloadResults.set('f2', ZIP)
    feishu.emit('message', message({
      messageId: 'om_total',
      content: 'two files',
      resources: [
        { type: 'file', fileKey: 'f1', fileName: 'a.zip' },
        { type: 'file', fileKey: 'f2', fileName: 'b.zip' },
      ],
    }))
    await waitFor(() => feishu.sent.length === 1)

    expect(she.uploads).toEqual([])
    expect(she.messages).toEqual([])
    expect(sentTexts(feishu)[0]).toContain('附件总大小')
    await gateway.stop()
  })

  it('returns a clear error when resource download fails and never sends placeholders', async () => {
    const she = fakeClient()
    const { feishu, gateway } = await startGateway(she.client)
    feishu.downloadResults.set('f1', new Error('message resource forbidden'))
    feishu.emit('message', message({
      messageId: 'om_download_fail',
      content: '<file key="f1" name="project.zip"/>',
      resources: [{ type: 'file', fileKey: 'f1', fileName: 'project.zip' }],
    }))
    await waitFor(() => feishu.sent.length === 1)

    expect(she.uploads).toEqual([])
    expect(she.messages).toEqual([])
    expect(sentTexts(feishu)[0]).toContain('无法把文件 project.zip 发送到 SHE')
    expect(sentTexts(feishu)[0]).toContain('下载附件失败')
    expect(sentTexts(feishu)[0]).toContain('message resource forbidden')
    await gateway.stop()
  })

  it('surfaces structured SHE upload failures without submitting the message', async () => {
    const uploadError = Object.assign(new Error('attachment exceeds maximum size'), {
      code: 'invalid_request',
      retryable: false,
    })
    const she = fakeClient({ uploadError })
    const { feishu, gateway } = await startGateway(she.client)
    feishu.downloadResults.set('f1', ZIP)
    feishu.emit('message', message({
      messageId: 'om_upload_fail',
      content: '<file key="f1" name="project.zip"/>',
      resources: [{ type: 'file', fileKey: 'f1', fileName: 'project.zip' }],
    }))
    await waitFor(() => feishu.sent.length === 1)

    expect(she.messages).toEqual([])
    const errorText = sentTexts(feishu)[0] ?? ''
    expect(errorText).toContain('无法把文件 project.zip 发送到 SHE：上传附件失败')
    expect(errorText).toContain('invalid_request')
    expect(errorText).toContain('attachment exceeds maximum size')
    await gateway.stop()
  })

  it('fails clearly when the active @she/client lacks uploadAttachment', async () => {
    const she = fakeClient({ withUpload: false })
    const { feishu, gateway } = await startGateway(she.client)
    feishu.downloadResults.set('f1', ZIP)
    feishu.emit('message', message({
      messageId: 'om_unsupported',
      content: '<file key="f1" name="project.zip"/>',
      resources: [{ type: 'file', fileKey: 'f1', fileName: 'project.zip' }],
    }))
    await waitFor(() => feishu.sent.length === 1)

    expect(feishu.downloads).toEqual([])
    expect(she.messages).toEqual([])
    expect(sentTexts(feishu)[0]).toContain('无法把文件 project.zip 发送到 SHE')
    expect(sentTexts(feishu)[0]).toContain('不支持入站附件上传')
    await gateway.stop()
  })

  it('uploads resources attached to slash commands', async () => {
    const she = fakeClient()
    const { feishu, gateway } = await startGateway(she.client)
    feishu.downloadResults.set('f1', ZIP)
    feishu.emit('message', message({
      messageId: 'om_command',
      content: '/submit project.zip',
      resources: [{ type: 'file', fileKey: 'f1', fileName: 'project.zip' }],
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

  it('reports a missing messageId instead of faking a download', async () => {
    const she = fakeClient()
    const { feishu, gateway } = await startGateway(she.client)
    feishu.emit('message', message({
      messageId: undefined,
      content: '<file key="f1" name="project.zip"/>',
      resources: [{ type: 'file', fileKey: 'f1', fileName: 'project.zip' }],
    }))
    await waitFor(() => feishu.sent.length === 1)

    expect(feishu.downloads).toEqual([])
    expect(she.uploads).toEqual([])
    expect(she.messages).toEqual([])
    expect(sentTexts(feishu)[0]).toContain('messageId')
    await gateway.stop()
  })

  it('sanitizes traversal filenames before upload and preserves the zip extension', async () => {
    const she = fakeClient()
    const { feishu, gateway } = await startGateway(she.client)
    feishu.downloadResults.set('f1', ZIP)
    feishu.emit('message', message({
      messageId: 'om_unsafe',
      content: 'unsafe name',
      resources: [{ type: 'file', fileKey: 'f1', fileName: '../evil.zip' }],
    }))
    await waitFor(() => she.messages.length === 1)

    expect(she.uploads[0]).toMatchObject({ fileName: 'evil.zip', mediaType: 'application/zip' })
    expect(she.messages[0]?.attachments?.[0]?.fileName).toBe('evil.zip')
    await gateway.stop()
  })
})
