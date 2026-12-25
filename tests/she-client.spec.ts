import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SHE_CLIENT_VERSION, SheClient } from '@she/client'
import {
  CHANNEL_CAPABILITIES_V1,
  GATEWAY_PROTOCOL_VERSION,
  makeCapabilitySet,
  type GatewayHealth,
  type GatewayWelcome,
} from '@she/protocol'
import {
  createSheClient,
  probeSheClient,
  probeSheIntegration,
  type SheProbeClient,
} from '../src/integrations/she/index.js'

const cleanup: string[] = []
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

function health(): GatewayHealth {
  return {
    status: 'ok',
    service: 'she-control-plane',
    version: '0.1.0',
    protocolVersion: GATEWAY_PROTOCOL_VERSION,
    capabilities: makeCapabilitySet(CHANNEL_CAPABILITIES_V1),
    checkedAt: 1_700_000_000_000,
  }
}

function welcome(): GatewayWelcome {
  return {
    protocolVersion: GATEWAY_PROTOCOL_VERSION,
    serverVersion: '0.1.0',
    capabilities: makeCapabilitySet(CHANNEL_CAPABILITIES_V1),
  }
}

async function startSocketServer(
  handler: (request: IncomingMessage, response: ServerResponse, body: string) => void,
): Promise<{ socketPath: string; server: Server }> {
  const dir = await mkdtemp(join(tmpdir(), 'she-client-'))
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
  return { socketPath, server }
}

function json(response: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  response.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
  response.end(body)
}

describe('SHE probe client', () => {
  it('performs health and hello against the real public client', async () => {
    const { socketPath, server } = await startSocketServer((request, response) => {
      if (request.method === 'GET' && request.url === '/v1/health') return json(response, 200, health())
      if (request.method === 'POST' && request.url === '/v1/hello') return json(response, 200, welcome())
      json(response, 404, { ok: false, error: { code: 'not_found', message: 'missing', retryable: false } })
    })
    const client = new SheClient({ socketPath })
    const result = await probeSheClient(client, { requiredCapabilities: ['text.outbound', 'card.outbound'] })
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.missing).toEqual([])
    await client.close()
    await new Promise<void>(resolve => server.close(() => resolve()))
  })

  it('separates protocol mismatch and missing capabilities from transport errors', async () => {
    const mismatched: SheProbeClient = {
      health: async () => health(),
      hello: async () => ({ ...welcome(), protocolVersion: 'gateway.v2' as typeof GATEWAY_PROTOCOL_VERSION }),
    }
    await expect(probeSheClient(mismatched)).resolves.toMatchObject({
      ok: false,
      code: 'protocol_mismatch',
    })

    const textOnly: SheProbeClient = {
      health: async () => health(),
      hello: async () => ({ ...welcome(), capabilities: makeCapabilitySet(['text.outbound']) }),
    }
    const result = await probeSheClient(textOnly, { requiredCapabilities: ['card.outbound'] })
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.missing).toEqual(['card.outbound'])

    const unavailable = await probeSheIntegration({
      enabled: true,
      socketPath: join(tmpdir(), 'definitely-missing-she-control.sock'),
      tokenFile: join(tmpdir(), 'definitely-missing-she-token'),
    })
    expect(unavailable).toMatchObject({ ok: false, code: 'transport_error', retryable: true })
  })

  it('returns disabled without attempting a connection', async () => {
    await expect(probeSheIntegration()).resolves.toMatchObject({ ok: false, code: 'disabled' })
  })

  it('posts ordinary messages through the native @she/client message method', async () => {
    let received: { protocolVersion?: string; message?: { text?: string; requestId?: string } } | undefined
    const { socketPath, server } = await startSocketServer((request, response, body) => {
      if (request.method === 'POST' && request.url === '/v1/messages') {
        received = JSON.parse(body) as typeof received
        json(response, 200, {
          ok: true,
          value: {
            accepted: true,
            requestId: received?.message?.requestId,
            taskId: 'task-message',
            topicId: 'topic-message',
          },
        })
        return
      }
      json(response, 404, { ok: false, error: { code: 'not_found', message: 'missing', retryable: false } })
    })
    const client = await createSheClient({
      enabled: true,
      socketPath,
      tokenFile: join(socketPath, '..', 'missing-token'),
      timeoutMs: 1_000,
    })
    const result = await client.message({
      kind: 'message',
      requestId: 'req-message',
      actor: { id: 'ou_user', kind: 'user' },
      conversation: { id: 'oc_chat', kind: 'group' },
      text: 'hello direct SHE',
    })
    expect(result).toEqual({
      accepted: true,
      requestId: 'req-message',
      taskId: 'task-message',
      topicId: 'topic-message',
    })
    expect(received).toMatchObject({
      protocolVersion: GATEWAY_PROTOCOL_VERSION,
      message: { text: 'hello direct SHE', requestId: 'req-message' },
    })
    await client.close()
    await new Promise<void>(resolve => server.close(() => resolve()))
  })


  it('uses the real @she/client 0.1.6 uploadAttachment against a fake control plane', async () => {
    expect(SHE_CLIENT_VERSION).toBe('0.1.6')
    expect(typeof SheClient.prototype.uploadAttachment).toBe('function')

    const dir = await mkdtemp(join(tmpdir(), 'she-client-upload-'))
    cleanup.push(dir)
    const socketPath = join(dir, 'control.sock')
    const zipBytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x7a, 0x69, 0x70])
    let attachmentRequest: {
      method?: string
      url?: string
      headers?: IncomingMessage['headers']
      body?: Buffer
    } | undefined
    let messageRequest: {
      protocolVersion?: string
      message?: { text?: string; attachments?: unknown; requestId?: string }
    } | undefined
    const server = createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on('data', chunk => chunks.push(Buffer.from(chunk)))
      request.on('end', () => {
        const body = Buffer.concat(chunks)
        const url = new URL(request.url ?? '/', 'http://she.local')
        if (request.method === 'POST' && url.pathname === '/v1/attachments') {
          attachmentRequest = {
            method: request.method,
            url: request.url,
            headers: request.headers,
            body,
          }
          json(response, 200, {
            ok: true,
            value: {
              attachment: {
                id: 'att-real-1',
                fileName: url.searchParams.get('fileName'),
                mediaType: url.searchParams.get('mediaType'),
                bytes: body.byteLength,
                source: 'upload',
              },
            },
          })
          return
        }
        if (request.method === 'POST' && url.pathname === '/v1/messages') {
          messageRequest = JSON.parse(body.toString('utf8')) as typeof messageRequest
          json(response, 200, {
            ok: true,
            value: {
              accepted: true,
              requestId: messageRequest?.message?.requestId,
              taskId: 'task-real',
              topicId: 'topic-real',
            },
          })
          return
        }
        json(response, 404, { ok: false, error: { code: 'not_found', message: 'missing', retryable: false } })
      })
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(socketPath, () => resolve())
    })
    try {
      const client = await createSheClient({
        enabled: true,
        socketPath,
        tokenFile: join(dir, 'missing-token'),
        timeoutMs: 1_000,
      })
      expect(typeof client.uploadAttachment).toBe('function')
      const ref = await client.uploadAttachment({
        fileName: 'project.zip',
        mediaType: 'application/zip',
        bytes: zipBytes,
      })
      expect(ref).toEqual({
        id: 'att-real-1',
        fileName: 'project.zip',
        mediaType: 'application/zip',
        bytes: zipBytes.byteLength,
        source: 'upload',
      })
      expect(attachmentRequest?.url).toContain('fileName=project.zip')
      expect(attachmentRequest?.url).toContain('mediaType=application%2Fzip')
      expect(attachmentRequest?.headers?.['content-type']).toBe('application/octet-stream')
      expect(attachmentRequest?.body?.equals(zipBytes)).toBe(true)

      const result = await client.message({
        kind: 'message',
        requestId: 'req-real-attachment',
        actor: { id: 'ou_user', kind: 'user' },
        conversation: { id: 'oc_chat', kind: 'group' },
        text: '<file key="file_v3_zip" name="project.zip"/>',
        attachments: [ref],
      })
      expect(result).toEqual({
        accepted: true,
        requestId: 'req-real-attachment',
        taskId: 'task-real',
        topicId: 'topic-real',
      })
      expect(messageRequest).toMatchObject({
        protocolVersion: GATEWAY_PROTOCOL_VERSION,
        message: {
          requestId: 'req-real-attachment',
          text: '<file key="file_v3_zip" name="project.zip"/>',
          attachments: [ref],
        },
      })
      await client.close()
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })
})
