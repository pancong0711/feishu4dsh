import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CHANNEL_CAPABILITIES_V1,
  makeCapabilitySet,
  type GatewayHealth,
  type GatewayMessageEvent,
  type GatewayServerEvent,
  type GatewayWelcome,
  type RenderTarget,
} from '@she/protocol'
import {
  DingTalkSheGateway,
  FileDingTalkInboundSpool,
  type DingTalkInboundMessage,
  type DingTalkTransport,
  type DingTalkTransportStatus,
} from '../src/platforms/dingtalk/index.js'
import type { DingTalkGatewayConfig } from '../src/platforms/dingtalk/index.js'
import type { SheRuntimeClient } from '../src/integrations/she/index.js'

class ControlledTransport implements DingTalkTransport {
  connected = false
  handler: ((message: DingTalkInboundMessage) => void | Promise<void>) | undefined
  readonly registration: string[] = []
  readonly sent: Array<{ target: RenderTarget; text: string }> = []
  readonly files: Array<{ target: RenderTarget; fileName: string; bytes: Uint8Array }> = []

  async start(onMessage: (message: DingTalkInboundMessage) => void | Promise<void>): Promise<void> {
    this.connected = true
    this.handler = onMessage
  }

  registerInbound(message: DingTalkInboundMessage): void {
    this.registration.push(message.messageId)
  }

  async stop(): Promise<void> {
    this.connected = false
    this.handler = undefined
  }

  async sendText(target: RenderTarget, text: string): Promise<{ messageId: string }> {
    this.sent.push({ target, text })
    return { messageId: `dt-${String(this.sent.length)}` }
  }

  async sendFile(target: RenderTarget, file: { fileName: string; bytes: Uint8Array }): Promise<{ messageId: string }> {
    this.files.push({ target, fileName: file.fileName, bytes: file.bytes })
    return { messageId: `dt-file-${String(this.files.length)}` }
  }

  status(): DingTalkTransportStatus {
    return { connected: this.connected, lastError: null, lastInboundAt: null, reconnecting: false }
  }
}

const cleanup: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const item of cleanup.splice(0).reverse()) await item()
})

function health(): GatewayHealth {
  return {
    status: 'ok',
    service: 'she-control-plane',
    version: '0.3.1',
    protocolVersion: 'gateway.v1',
    capabilities: makeCapabilitySet(CHANNEL_CAPABILITIES_V1),
    checkedAt: 1,
  }
}

function welcome(): GatewayWelcome {
  return {
    protocolVersion: 'gateway.v1',
    serverVersion: '0.3.1',
    capabilities: makeCapabilitySet(CHANNEL_CAPABILITIES_V1),
  }
}

function client(
  onMessage: (message: GatewayMessageEvent) => Promise<{ accepted: boolean; requestId: string }>,
  options: {
    readonly events?: readonly GatewayServerEvent[]
    readonly downloadArtifact?: (artifactId: string) => Promise<{ bytes: Uint8Array; contentType?: string }>
  } = {},
): SheRuntimeClient {
  return {
    health: async () => health(),
    hello: async () => welcome(),
    message: onMessage,
    command: async command => ({ accepted: true, requestId: command.requestId }),
    interaction: async input => ({ accepted: true, interactionId: input.interactionId }),
    async *events(eventsOptions): AsyncIterable<GatewayServerEvent> {
      for (const event of options.events ?? []) {
        if (eventsOptions.signal?.aborted) return
        yield event
      }
      await new Promise<void>(resolve => {
        if (eventsOptions.signal?.aborted) resolve()
        else eventsOptions.signal?.addEventListener('abort', () => resolve(), { once: true })
      })
    },
    snapshot: async () => ({ cursor: undefined, tasks: [], topics: [] } as never),
    ...(options.downloadArtifact === undefined ? {} : { downloadArtifact: options.downloadArtifact }),
    close: async () => undefined,
  }
}

async function config(): Promise<DingTalkGatewayConfig> {
  const dir = await mkdtemp(join(tmpdir(), 'dingtalk-reliability-'))
  cleanup.push(() => rm(dir, { recursive: true, force: true }))
  return {
    connector: 'dingtalk4dsh',
    connectorId: 'dingtalk-reliability',
    dingtalk: {
      clientId: 'id',
      clientSecret: 'secret',
      requireMention: false,
      senderAllowlist: [],
      conversationAllowlist: [],
    },
    she: {
      enabled: true,
      socketPath: join(dir, 'she.sock'),
      tokenFile: join(dir, 'she.token'),
      timeoutMs: 1_000,
    },
    cursorFile: join(dir, 'cursor'),
    taskStateDir: join(dir, 'tasks'),
    inboundSpoolDir: join(dir, 'inbox'),
  }
}

function message(overrides: Partial<DingTalkInboundMessage> = {}): DingTalkInboundMessage {
  return {
    messageId: 'msg-1',
    conversationId: 'cid-1',
    conversationType: 'single',
    senderId: 'staff-1',
    text: 'hello',
    mentionedBot: true,
    ...overrides,
  }
}

async function waitFor(check: () => boolean, timeoutMs = 1_000): Promise<void> {
  const started = Date.now()
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timeout')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

describe('DingTalk SHE gateway reliability', () => {
  it('persists inbound before returning to the transport and deletes it after SHE acceptance', async () => {
    const cfg = await config()
    let release: (() => void) | undefined
    const accepted = new Promise<void>(resolve => { release = resolve })
    const received: GatewayMessageEvent[] = []
    const transport = new ControlledTransport()
    const spool = new FileDingTalkInboundSpool(cfg.inboundSpoolDir!)
    const gateway = new DingTalkSheGateway({
      config: cfg,
      version: 'test',
      report: () => undefined,
      transport,
      inboundSpool: spool,
      createClient: async () => client(async event => {
        received.push(event)
        await accepted
        return { accepted: true, requestId: event.requestId }
      }),
    })
    await expect(gateway.start()).resolves.toMatchObject({ ok: true })
    await transport.handler?.(message())
    expect((await spool.loadAll()).map(entry => entry.message.messageId)).toEqual(['msg-1'])
    await waitFor(() => received.length === 1)
    expect((await spool.loadAll())).toHaveLength(1)
    release?.()
    const started = Date.now()
    while ((await spool.loadAll()).length > 0 && Date.now() - started < 1_000) {
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    expect(await spool.loadAll()).toEqual([])
    await gateway.stop()
  })

  it('serializes messages from the same conversation', async () => {
    const cfg = await config()
    let release: (() => void) | undefined
    const firstAccepted = new Promise<void>(resolve => { release = resolve })
    const calls: string[] = []
    const transport = new ControlledTransport()
    const gateway = new DingTalkSheGateway({
      config: cfg,
      version: 'test',
      report: () => undefined,
      transport,
      createClient: async () => client(async event => {
        calls.push(event.text)
        if (event.text === 'first') await firstAccepted
        return { accepted: true, requestId: event.requestId }
      }),
    })
    await expect(gateway.start()).resolves.toMatchObject({ ok: true })
    await transport.handler?.(message({ messageId: 'msg-1', text: 'first' }))
    await waitFor(() => calls.length === 1)
    await transport.handler?.(message({ messageId: 'msg-2', text: 'second' }))
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(calls).toEqual(['first'])
    release?.()
    await waitFor(() => calls.length === 2)
    expect(calls).toEqual(['first', 'second'])
    await gateway.stop()
  })

  it('keeps the spool when SHE rejects delivery so a restart can retry', async () => {
    const cfg = await config()
    const transport = new ControlledTransport()
    const spool = new FileDingTalkInboundSpool(cfg.inboundSpoolDir!)
    const gateway = new DingTalkSheGateway({
      config: cfg,
      version: 'test',
      report: () => undefined,
      transport,
      inboundSpool: spool,
      createClient: async () => client(async () => { throw new Error('SHE write failed') }),
    })
    await expect(gateway.start()).resolves.toMatchObject({ ok: true })
    await transport.handler?.(message({ messageId: 'msg-retry' }))
    const started = Date.now()
    while (gateway.status().she.lastError === null && Date.now() - started < 1_000) {
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    expect((await spool.loadAll()).map(entry => entry.message.messageId)).toEqual(['msg-retry'])
    await gateway.stop()
  })

  it('downloads a SHE artifact and sends it through the native DingTalk file path', async () => {
    const cfg = await config()
    const transport = new ControlledTransport()
    const target: RenderTarget = {
      conversation: {
        id: 'dingtalk:cid-1',
        kind: 'dm',
        extensions: {
          dingtalk: {
            conversationId: 'cid-1',
            conversationType: 'single',
            senderId: 'staff-1',
            robotCode: 'robot-1',
            messageId: 'msg-1',
          },
        },
      },
      replyTo: { messageId: 'msg-1' },
    }
    const event: GatewayServerEvent = {
      type: 'render',
      target,
      render: {
        kind: 'file',
        renderId: 'file-render-1',
        sequence: 1,
        artifact: { id: 'artifact-1', fileName: 'report.md', bytes: 7, mediaType: 'text/markdown' },
        caption: 'report',
        approval: 'channel-policy',
      },
    }
    const gateway = new DingTalkSheGateway({
      config: cfg,
      version: 'test',
      report: () => undefined,
      transport,
      createClient: async () => client(
        async message => ({ accepted: true, requestId: message.requestId }),
        {
          events: [event],
          downloadArtifact: async artifactId => {
            expect(artifactId).toBe('artifact-1')
            return { bytes: Buffer.from('# report'), contentType: 'text/markdown' }
          },
        },
      ),
    })
    await expect(gateway.start()).resolves.toMatchObject({ ok: true })
    await waitFor(() => transport.files.length === 1)
    expect(transport.files[0]).toMatchObject({ fileName: 'report.md' })
    expect(Buffer.from(transport.files[0]!.bytes).toString()).toBe('# report')
    expect(gateway.status().capabilities).toContain('file.outbound')
    await gateway.stop()
  })

  it('recovers a spooled message on startup and registers its reply target', async () => {
    const cfg = await config()
    const spool = new FileDingTalkInboundSpool(cfg.inboundSpoolDir!)
    await spool.save(message({ messageId: 'msg-recovered', text: 'recovered' }))
    const received: string[] = []
    const transport = new ControlledTransport()
    const gateway = new DingTalkSheGateway({
      config: cfg,
      version: 'test',
      report: () => undefined,
      transport,
      inboundSpool: spool,
      createClient: async () => client(async event => {
        received.push(event.text)
        return { accepted: true, requestId: event.requestId }
      }),
    })
    await expect(gateway.start()).resolves.toMatchObject({ ok: true })
    await waitFor(() => received.length === 1)
    expect(received).toEqual(['recovered'])
    expect(transport.registration).toEqual(['msg-recovered'])
    const started = Date.now()
    while ((await spool.loadAll()).length > 0 && Date.now() - started < 1_000) {
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    expect(await spool.loadAll()).toEqual([])
    await gateway.stop()
  })

  it('reports failed process state and can recover after a startup retry', async () => {
    const cfg = await config()
    const transport = new ControlledTransport()
    let attempts = 0
    const gateway = new DingTalkSheGateway({
      config: cfg,
      version: 'test',
      report: () => undefined,
      transport,
      createClient: async () => {
        attempts += 1
        if (attempts === 1) {
          return {
            ...client(async event => ({ accepted: true, requestId: event.requestId })),
            health: async () => { throw new Error('SHE unavailable') },
          }
        }
        return client(async event => ({ accepted: true, requestId: event.requestId }))
      },
    })
    await expect(gateway.start()).resolves.toMatchObject({ ok: false })
    expect(gateway.status()).toMatchObject({
      ok: false,
      process: { state: 'failed' },
      startupFailure: { code: 'internal' },
    })
    await expect(gateway.start()).resolves.toMatchObject({ ok: true })
    expect(gateway.status()).toMatchObject({
      ok: true,
      process: { state: 'running' },
      startupFailure: null,
      transport: { connected: true },
    })
    await gateway.stop()
  })
})
