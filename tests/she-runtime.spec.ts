import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  GATEWAY_V1_COMMAND_RESULT,
  GATEWAY_V1_FIXTURES,
  GATEWAY_PROTOCOL_VERSION,
  makeCapabilitySet,
  CHANNEL_CAPABILITIES_V1,
  type GatewayHealth,
  type GatewayMessageResult,
  type GatewayServerEvent,
  type GatewaySnapshot,
  type GatewayWelcome,
} from '@she/protocol'
import {
  FeishuSheAdapter,
  MemorySheCardTargetStore,
  SheIntegrationRuntime,
  commandInvocationFromFeishu,
  type FeishuRenderPort,
  type SheRuntimeClient,
} from '../src/integrations/she/index.js'

const cleanup: string[] = []
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

function json(response: ServerResponse, payload: unknown): void {
  const body = JSON.stringify(payload)
  response.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
  response.end(body)
}

async function startSocketServer(
  handler: (request: IncomingMessage, response: ServerResponse, body: string) => void,
): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'she-runtime-'))
  cleanup.push(dir)
  const socketPath = join(dir, 'control.sock')
  const server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', chunk => chunks.push(Buffer.from(chunk)))
    request.on('end', () => handler(request, response, Buffer.concat(chunks).toString('utf8')))
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(socketPath, () => resolve())
  })
  ;(server as { unref?: () => void }).unref?.()
  return socketPath
}

function health(): GatewayHealth {
  return {
    status: 'ok', service: 'she-control-plane', version: '0.1.0',
    protocolVersion: GATEWAY_PROTOCOL_VERSION,
    capabilities: makeCapabilitySet(CHANNEL_CAPABILITIES_V1),
    checkedAt: 1,
  }
}

function welcome(): GatewayWelcome {
  return {
    protocolVersion: GATEWAY_PROTOCOL_VERSION,
    serverVersion: '0.1.0',
    capabilities: makeCapabilitySet(CHANNEL_CAPABILITIES_V1),
  }
}

function renderPort(): FeishuRenderPort & { texts: string[]; cards: object[]; files: string[] } {
  const state = { texts: [] as string[], cards: [] as object[], files: [] as string[], nextCard: 0 }
  return {
    get texts() { return state.texts },
    get cards() { return state.cards },
    get files() { return state.files },
    sendText: async (_target, text) => { state.texts.push(text) },
    sendCard: async (_target, cardObject) => {
      state.cards.push(cardObject)
      state.nextCard += 1
      return { messageId: `card-${String(state.nextCard)}` }
    },
    sendFile: async (_target, artifact) => {
      state.files.push(artifact.fileName)
      return { messageId: `file-${String(state.files.length)}` }
    },
  }
}

function fakeClient(overrides: Partial<SheRuntimeClient> = {}): SheRuntimeClient {
  return {
    health: async () => health(),
    hello: async () => welcome(),
    command: async () => GATEWAY_V1_COMMAND_RESULT,
    interaction: async input => ({
      accepted: true,
      interactionId: input.interactionId,
      commandResult: { renderIntents: [GATEWAY_V1_FIXTURES.renderIntents[0]!] },
    }),
    async *events(options): AsyncIterable<GatewayServerEvent> {
      await new Promise<void>(resolve => {
        if (options.signal?.aborted) resolve()
        else options.signal?.addEventListener('abort', () => resolve(), { once: true })
      })
    },
    snapshot: async (): Promise<GatewaySnapshot> => GATEWAY_V1_FIXTURES.snapshot,
    close: async () => undefined,
    ...overrides,
  }
}

const baseConfig = {
  enabled: true,
  socketPath: '/tmp/she.sock',
  tokenFile: '/tmp/she.token',
  timeoutMs: 1_000,
}

describe('SHE integration runtime', () => {
  it('restores a rendered card target from durable storage after the 512-entry memory cache evicts it', async () => {
    const port = renderPort()
    const cardTargetStore = new MemorySheCardTargetStore()
    const runtime = new SheIntegrationRuntime({
      config: baseConfig,
      adapter: new FeishuSheAdapter({ version: 'test', port }),
      cardTargetStore,
      createClient: async () => fakeClient({
        command: async command => ({
          accepted: true,
          requestId: command.requestId,
          taskId: 'task-card-cache',
          topicId: 'topic-card-cache',
          commandResult: { renderIntents: [GATEWAY_V1_FIXTURES.renderIntents[1]!] },
        }),
      }),
    })
    await expect(runtime.start()).resolves.toMatchObject({ ok: true, state: 'ready' })
    const event = commandInvocationFromFeishu({
      senderId: 'u1',
      chatId: 'c1',
      chatType: 'group',
      messageId: 'm-anchor',
      threadId: 't1',
      rawCommand: '/status',
      requestId: 'req-card-cache',
    })
    for (let index = 0; index < 513; index += 1) {
      await runtime.dispatchInbound(event)
    }
    expect(runtime.targetForMessage('card-1')).toBeUndefined()
    await expect(runtime.targetForMessageDurable('card-1')).resolves.toMatchObject({
      conversation: { id: 'c1:t1', kind: 'thread', parentId: 'c1', threadId: 't1' },
      replyTo: { messageId: 'm-anchor', threadId: 't1' },
    })
    await runtime.stop()
  })

  it('stays disabled by default and never creates a client', async () => {
    let created = 0
    const runtime = new SheIntegrationRuntime({
      config: { ...baseConfig, enabled: false },
      adapter: new FeishuSheAdapter({ version: 'test', port: renderPort() }),
      createClient: async () => { created += 1; return fakeClient() },
    })
    await expect(runtime.start()).resolves.toMatchObject({ ok: false, state: 'disabled' })
    expect(created).toBe(0)
  })

  it('starts, forwards commands/interactions and stops cleanly', async () => {
    const commands: string[] = []
    const messages: string[] = []
    const interactions: string[] = []
    const interactionConversations: string[] = []
    let closed = false
    const client = fakeClient({
      message: async message => {
        messages.push(message.text)
        return { accepted: true, requestId: message.requestId, taskId: 'task-message', topicId: 'topic-message' }
      },
      command: async command => { commands.push(command.rawCommand); return GATEWAY_V1_COMMAND_RESULT },
      interaction: async input => {
        interactions.push(input.interactionId)
        interactionConversations.push(input.conversation.id)
        return { accepted: true, interactionId: input.interactionId, commandResult: { renderIntents: [GATEWAY_V1_FIXTURES.renderIntents[0]!] } }
      },
      close: async () => { closed = true },
    })
    const output = renderPort()
    const runtime = new SheIntegrationRuntime({
      config: baseConfig,
      adapter: new FeishuSheAdapter({ version: 'test', port: output }),
      createClient: async () => client,
    })
    await expect(runtime.start()).resolves.toMatchObject({ ok: true, state: 'ready' })
    expect(runtime.state).toBe('ready')

    const context = {
      senderId: 'u1', chatId: 'c1', chatType: 'p2p' as const, messageId: 'm1', threadId: 't1',
    }
    await expect(runtime.handleFeishuText({ ...context, text: 'hello' })).resolves.toBe(false)
    await runtime.handleFeishuMessage({ ...context, text: 'hello direct SHE' })
    expect(messages).toEqual(['hello direct SHE'])
    expect(runtime.targetForTask('task-message')?.conversation.id).toBe('c1:t1')
    expect(runtime.targetForTopic('topic-message')?.conversation.id).toBe('c1:t1')
    await expect(runtime.handleFeishuText({ ...context, text: '/she status' })).resolves.toBe(true)
    expect(commands).toEqual(['/she status'])
    expect(output.texts.length).toBeGreaterThan(0)
    expect(output.cards.length).toBeGreaterThan(0)

    await runtime.handleFeishuInteraction({
      ...context,
      messageId: 'card-1',
      interactionId: 'int-1',
      values: { ok: true },
    })
    expect(interactions).toEqual(['int-1'])
    expect(interactionConversations).toEqual(['c1:t1'])

    await runtime.stop()
    expect(runtime.state).toBe('stopped')
    expect(closed).toBe(true)
  })

  it('downloads artifact.created events and passes bytes to the file renderer once', async () => {
    let releaseEvent = (): void => undefined
    const eventReady = new Promise<void>(resolve => { releaseEvent = resolve })
    const artifactEvent: GatewayServerEvent = {
      type: 'task',
      event: {
        ...GATEWAY_V1_FIXTURES.taskEvent,
        type: 'artifact.created',
        eventId: 'event-artifact',
        cursor: 'evt:2',
        taskId: 'task-artifact',
        topicId: 'topic-artifact',
        sequence: 2,
        artifact: { id: 'artifact-1', taskId: 'task-artifact', fileName: 'report.md', bytes: 6 },
      },
    }
    const completedEvent: GatewayServerEvent = {
      type: 'task',
      event: {
        ...GATEWAY_V1_FIXTURES.completedEvent,
        eventId: 'event-artifact-done',
        cursor: 'evt:3',
        taskId: 'task-artifact',
        topicId: 'topic-artifact',
        sequence: 3,
      },
    }
    const client = fakeClient({
      command: async command => {
        releaseEvent()
        return {
          accepted: true,
          requestId: command.requestId,
          taskId: 'task-artifact',
          topicId: 'topic-artifact',
        }
      },
      async *events(options): AsyncIterable<GatewayServerEvent> {
        await eventReady
        yield artifactEvent
        yield completedEvent
        await new Promise<void>(resolve => {
          if (options.signal?.aborted) resolve()
          else options.signal?.addEventListener('abort', () => resolve(), { once: true })
        })
      },
    })
    const output = renderPort()
    const runtime = new SheIntegrationRuntime({
      config: baseConfig,
      adapter: new FeishuSheAdapter({
        version: 'test',
        port: output,
        artifactReader: async () => ({ bytes: Buffer.from('report') }),
      }),
      createClient: async () => client,
    })
    await expect(runtime.start()).resolves.toMatchObject({ ok: true, state: 'ready' })
    await runtime.dispatchInbound({
      kind: 'command',
      requestId: 'req-artifact',
      actor: { id: 'u1', kind: 'user' },
      conversation: { id: 'c1', kind: 'group' },
      rawCommand: '/task',
    })
    const startedAt = Date.now()
    while (output.files.length === 0 && Date.now() - startedAt < 1_000) {
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    expect(output.files).toEqual(['report.md'])
    await runtime.stop()
  })

  it('correlates ordinary-message taskId/topicId and sends artifact to the original chat', async () => {
    let releaseEvent = (): void => undefined
    const eventReady = new Promise<void>(resolve => { releaseEvent = resolve })
    const artifactEvent: GatewayServerEvent = {
      type: 'task',
      event: {
        ...GATEWAY_V1_FIXTURES.taskEvent,
        type: 'artifact.created',
        eventId: 'event-message-artifact',
        cursor: 'evt:3',
        taskId: 'task-message',
        topicId: 'topic-message',
        sequence: 2,
        artifact: { id: 'artifact-message', taskId: 'task-message', fileName: 'report.md', bytes: 6 },
      },
    }
    const completedEvent: GatewayServerEvent = {
      type: 'task',
      event: {
        ...GATEWAY_V1_FIXTURES.completedEvent,
        eventId: 'event-message-artifact-done',
        cursor: 'evt:4',
        taskId: 'task-message',
        topicId: 'topic-message',
        sequence: 3,
      },
    }
    const client = fakeClient({
      message: async message => {
        releaseEvent()
        return { accepted: true, requestId: message.requestId, taskId: 'task-message', topicId: 'topic-message' }
      },
      async *events(options): AsyncIterable<GatewayServerEvent> {
        await eventReady
        yield artifactEvent
        yield completedEvent
        await new Promise<void>(resolve => {
          if (options.signal?.aborted) resolve()
          else options.signal?.addEventListener('abort', () => resolve(), { once: true })
        })
      },
    })
    const output = renderPort()
    const runtime = new SheIntegrationRuntime({
      config: baseConfig,
      adapter: new FeishuSheAdapter({
        version: 'test',
        port: output,
        artifactReader: async () => ({ bytes: Buffer.from('report') }),
      }),
      createClient: async () => client,
    })
    await expect(runtime.start()).resolves.toMatchObject({ ok: true, state: 'ready' })
    await runtime.handleFeishuMessage({
      senderId: 'u1',
      chatId: 'c1',
      chatType: 'group',
      threadId: 't1',
      messageId: 'm-message',
      text: 'please produce a report',
    })
    const startedAt = Date.now()
    while (output.files.length === 0 && Date.now() - startedAt < 1_000) {
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    expect(output.files).toEqual(['report.md'])
    expect(runtime.targetForTask('task-message')?.conversation.id).toBe('c1:t1')
    await runtime.stop()
  })

  it('keeps old message results without correlation ids accepted but reports artifact loss', async () => {
    let releaseEvent = (): void => undefined
    const eventReady = new Promise<void>(resolve => { releaseEvent = resolve })
    const artifactEvent: GatewayServerEvent = {
      type: 'task',
      event: {
        ...GATEWAY_V1_FIXTURES.taskEvent,
        type: 'artifact.created',
        eventId: 'event-uncorrelated-artifact',
        cursor: 'evt:4',
        taskId: 'task-without-correlation',
        topicId: 'topic-without-correlation',
        artifact: { id: 'artifact-without-correlation', taskId: 'task-without-correlation', fileName: 'report.md', bytes: 6 },
      },
    }
    const errors: unknown[] = []
    const client = fakeClient({
      message: async message => {
        releaseEvent()
        return { accepted: true, requestId: message.requestId }
      },
      async *events(options): AsyncIterable<GatewayServerEvent> {
        await eventReady
        yield artifactEvent
        await new Promise<void>(resolve => {
          if (options.signal?.aborted) resolve()
          else options.signal?.addEventListener('abort', () => resolve(), { once: true })
        })
      },
    })
    const output = renderPort()
    const runtime = new SheIntegrationRuntime({
      config: baseConfig,
      adapter: new FeishuSheAdapter({
        version: 'test',
        port: output,
        artifactReader: async () => ({ bytes: Buffer.from('report') }),
      }),
      createClient: async () => client,
      onError: error => errors.push(error),
      pendingTaskEventTtlMs: 10,
    })
    await expect(runtime.start()).resolves.toMatchObject({ ok: true, state: 'ready' })
    await runtime.handleFeishuMessage({
      senderId: 'u1', chatId: 'c1', chatType: 'group', messageId: 'm-old', text: 'old server',
    })
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(output.files).toEqual([])
    expect(runtime.pendingTaskEventCount).toBe(0)
    expect(errors.some(error => String(error).includes('without taskId/topicId'))).toBe(true)
    expect(errors.some(error => String(error).includes('has no correlated Feishu RenderTarget'))).toBe(true)
    await runtime.stop()
  })

  it('buffers an event-first task event until the message result supplies its target', async () => {
    let eventYielded = false
    const artifactEvent: GatewayServerEvent = {
      type: 'task',
      event: {
        ...GATEWAY_V1_FIXTURES.taskEvent,
        type: 'artifact.created',
        eventId: 'event-before-result',
        cursor: 'evt:5',
        taskId: 'task-race',
        topicId: 'topic-race',
        sequence: 2,
        artifact: { id: 'artifact-race', taskId: 'task-race', fileName: 'race.md', bytes: 5 },
      },
    }
    const completedEvent: GatewayServerEvent = {
      type: 'task',
      event: {
        ...GATEWAY_V1_FIXTURES.completedEvent,
        eventId: 'event-race-completed',
        cursor: 'evt:6',
        taskId: 'task-race',
        topicId: 'topic-race',
        sequence: 3,
      },
    }
    const client = fakeClient({
      message: async message => ({
        accepted: true,
        requestId: message.requestId,
        taskId: 'task-race',
        topicId: 'topic-race',
      }),
      async *events(options): AsyncIterable<GatewayServerEvent> {
        eventYielded = true
        yield artifactEvent
        yield completedEvent
        await new Promise<void>(resolve => {
          if (options.signal?.aborted) resolve()
          else options.signal?.addEventListener('abort', () => resolve(), { once: true })
        })
      },
    })
    const output = renderPort()
    const runtime = new SheIntegrationRuntime({
      config: baseConfig,
      adapter: new FeishuSheAdapter({
        version: 'test',
        port: output,
        artifactReader: async () => ({ bytes: Buffer.from('race') }),
      }),
      createClient: async () => client,
    })
    await expect(runtime.start()).resolves.toMatchObject({ ok: true, state: 'ready' })
    const startedAt = Date.now()
    while (!eventYielded || runtime.pendingTaskEventCount === 0) {
      if (Date.now() - startedAt > 1_000) throw new Error('event was not buffered')
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    await runtime.handleFeishuMessage({
      senderId: 'u1', chatId: 'c-race', chatType: 'group', messageId: 'm-race', text: 'race',
    })
    const flushStartedAt = Date.now()
    while (output.files.length === 0 && Date.now() - flushStartedAt < 1_000) {
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    expect(output.files).toEqual(['race.md'])
    expect(runtime.pendingTaskEventCount).toBe(0)
    await runtime.stop()
  })

  it('rejects malformed message results without writing correlation targets', async () => {
    const errors: unknown[] = []
    const client = fakeClient({
      message: async () => ({ accepted: 'yes', requestId: 'req-bad' } as unknown as GatewayMessageResult),
    })
    const output = renderPort()
    const runtime = new SheIntegrationRuntime({
      config: baseConfig,
      adapter: new FeishuSheAdapter({ version: 'test', port: output }),
      createClient: async () => client,
      onError: error => errors.push(error),
    })
    await expect(runtime.start()).resolves.toMatchObject({ ok: true, state: 'ready' })
    await runtime.handleFeishuMessage({
      senderId: 'u1', chatId: 'c1', chatType: 'p2p', messageId: 'm-bad', text: 'bad result',
    })
    expect(output.texts.some(text => text.includes('invalid GatewayMessageResult'))).toBe(true)
    expect(runtime.targetForTask('task-bad')).toBeUndefined()
    expect(runtime.targetForTopic('topic-bad')).toBeUndefined()
    expect(errors.some(error => String(error).includes('invalid GatewayMessageResult'))).toBe(true)
    await runtime.stop()
  })

  it('uses the real public client against a fake Unix-socket control plane', async () => {
    const socketPath = await startSocketServer((request, response, body) => {
      if (request.method === 'GET' && request.url === '/v1/health') return json(response, health())
      if (request.method === 'POST' && request.url === '/v1/hello') return json(response, welcome())
      if (request.method === 'POST' && request.url === '/v1/commands') {
        const payload = JSON.parse(body) as { command: { requestId: string } }
        return json(response, {
          ok: true,
          value: {
            accepted: true,
            requestId: payload.command.requestId,
            commandResult: { renderIntents: [GATEWAY_V1_FIXTURES.renderIntents[0]!] },
          },
        })
      }
      if (request.method === 'GET' && request.url?.startsWith('/v1/events')) {
        response.writeHead(200, { 'content-type': 'application/x-ndjson' })
        response.end(`${{ type: 'heartbeat', at: 1 } as GatewayServerEvent}\n`)
        return
      }
      json(response, { ok: false, error: { code: 'not_found', message: 'missing', retryable: false } })
    })
    const output = renderPort()
    const runtime = new SheIntegrationRuntime({
      config: {
        enabled: true,
        socketPath,
        tokenFile: join(socketPath, '..', 'missing-token'),
        timeoutMs: 2_000,
      },
      adapter: new FeishuSheAdapter({ version: 'test', port: output }),
      reconnectBaseMs: 10_000,
      reconnectMaxMs: 10_000,
    })
    await expect(runtime.start()).resolves.toMatchObject({ ok: true, state: 'ready' })
    await expect(runtime.handleFeishuText({
      senderId: 'u1', chatId: 'c1', chatType: 'p2p', messageId: 'm1', text: '/she status',
    })).resolves.toBe(true)
    expect(output.texts).toContain('SHE is healthy.')
    await runtime.stop()
    expect(runtime.state).toBe('stopped')
  })

  it('isolates probe failures without throwing', async () => {
    let closed = false
    const runtime = new SheIntegrationRuntime({
      config: baseConfig,
      adapter: new FeishuSheAdapter({ version: 'test', port: renderPort() }),
      createClient: async () => fakeClient({
        health: async () => { throw new Error('control plane down') },
        close: async () => { closed = true },
      }),
    })
    await expect(runtime.start()).resolves.toMatchObject({ ok: false, state: 'unavailable' })
    expect(closed).toBe(true)
    expect(runtime.state).toBe('unavailable')
  })
})

describe('SHE runtime inbound attachment upload', () => {
  it('delegates uploadAttachment to the active client', async () => {
    const runtime = new SheIntegrationRuntime({
      config: baseConfig,
      adapter: new FeishuSheAdapter({ version: 'test', port: renderPort() }),
      createClient: async () => fakeClient({
        uploadAttachment: async input => ({
          id: 'att-1',
          fileName: input.fileName,
          ...(input.mediaType === undefined ? {} : { mediaType: input.mediaType }),
          bytes: input.bytes.byteLength,
          source: 'upload',
        }),
      }),
    })
    await expect(runtime.start()).resolves.toMatchObject({ ok: true, state: 'ready' })
    expect(runtime.supportsAttachmentUpload).toBe(true)
    const ref = await runtime.uploadAttachment({
      fileName: 'project.zip',
      mediaType: 'application/zip',
      bytes: Buffer.from('zip-bytes'),
    })
    expect(ref).toMatchObject({
      id: 'att-1',
      fileName: 'project.zip',
      mediaType: 'application/zip',
      bytes: 9,
      source: 'upload',
    })
    await runtime.stop()
  })

  it('fails loudly when the client does not expose uploadAttachment', async () => {
    const runtime = new SheIntegrationRuntime({
      config: baseConfig,
      adapter: new FeishuSheAdapter({ version: 'test', port: renderPort() }),
      createClient: async () => fakeClient(),
    })
    await expect(runtime.start()).resolves.toMatchObject({ ok: true, state: 'ready' })
    expect(runtime.supportsAttachmentUpload).toBe(false)
    await expect(runtime.uploadAttachment({
      fileName: 'project.zip',
      bytes: Buffer.from('zip-bytes'),
    })).rejects.toMatchObject({
      code: 'attachment_upload_unsupported',
      phase: 'upload',
    })
    await expect(runtime.uploadAttachment({
      fileName: 'project.zip',
      bytes: Buffer.from('zip-bytes'),
    })).rejects.toThrow('当前 @she/client 不支持入站附件上传')
    await runtime.stop()
  })
})
