import { createHmac } from 'node:crypto'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  SheApprovalApiError,
  createSheApprovalClient,
  feishuApprovalActor,
} from '../src/integrations/she/index.js'
import { permissionApproval } from './she-approval-fixtures.js'

const cleanup: string[] = []
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

interface CapturedRequest {
  readonly method: string
  readonly url: string
  readonly headers: IncomingMessage['headers']
  readonly body: string
}

async function socketServer(handler: (request: CapturedRequest) => { status: number; body: unknown }): Promise<{
  readonly socketPath: string
  readonly requests: CapturedRequest[]
  readonly server: Server
}> {
  const dir = await mkdtemp(join(tmpdir(), 'she-approval-client-'))
  cleanup.push(dir)
  const socketPath = join(dir, 'control.sock')
  const requests: CapturedRequest[] = []
  const server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', chunk => chunks.push(Buffer.from(chunk)))
    request.on('end', () => {
      const captured: CapturedRequest = {
        method: request.method ?? '',
        url: request.url ?? '',
        headers: request.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }
      requests.push(captured)
      const result = handler(captured)
      const body = JSON.stringify(result.body)
      response.writeHead(result.status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
      response.end(body)
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(socketPath, () => resolve())
  })
  return { socketPath, requests, server }
}

async function privateFile(path: string, value: string): Promise<void> {
  await writeFile(path, `${value}\n`, { mode: 0o600 })
}

describe('SHE approval API client', () => {
  it('sends signed actor assertions and unwraps canonical approval views', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'she-approval-creds-'))
    cleanup.push(dir)
    const tokenFile = join(dir, 'token')
    const secretFile = join(dir, 'approval-actor.secret')
    await privateFile(tokenFile, 'bearer-token')
    await privateFile(secretFile, 'actor-secret')
    const { socketPath, requests, server } = await socketServer(request => {
      if (request.url.endsWith('/resolve')) {
        return {
          status: 200,
          body: {
            ok: true,
            value: {
              ...permissionApproval,
              status: 'approved',
              resolution: {
                approvalId: permissionApproval.request.approvalId,
                decision: 'approve',
                optionId: 'allow-once',
                resolvedBy: { kind: 'user', id: 'feishu:ou_admin' },
                resolvedAt: 1,
              },
            },
          },
        }
      }
      return { status: 200, body: { ok: true, value: permissionApproval } }
    })
    const client = createSheApprovalClient({
      socketPath,
      tokenFile,
      timeoutMs: 1_000,
      actorSecretFile: secretFile,
    })
    const updated = await client.resolveApproval(
      permissionApproval.request.approvalId,
      { decision: 'approve', optionId: 'allow-once' },
      feishuApprovalActor('ou_admin'),
    )
    expect(updated.status).toBe('approved')
    expect(requests[0]).toMatchObject({
      method: 'POST',
      url: '/v1/approvals/approval-permission-1/resolve',
      body: JSON.stringify({ decision: 'approve', optionId: 'allow-once' }),
    })
    expect(requests[0]?.headers.authorization).toBe('Bearer bearer-token')
    expect(requests[0]?.headers['x-she-approval-actor-kind']).toBe('user')
    expect(requests[0]?.headers['x-she-approval-actor-id']).toBe('feishu:ou_admin')
    // @she/client omits the grant-id header for user actors; SHE treats an
    // absent header as an empty grant id in the canonical HMAC payload.
    expect(requests[0]?.headers['x-she-approval-actor-grant-id']).toBeUndefined()
    const timestamp = requests[0]?.headers['x-she-approval-actor-timestamp']
    expect(timestamp).toMatch(/^\d+$/)
    const canonical = [
      String(timestamp),
      'POST',
      '/v1/approvals/approval-permission-1/resolve',
      'user',
      'feishu:ou_admin',
      '',
    ].join('\n')
    const expected = createHmac('sha256', 'actor-secret').update(canonical).digest('base64url')
    expect(requests[0]?.headers['x-she-approval-actor-signature']).toBe(expected)

    await client.getApproval(permissionApproval.request.approvalId)
    expect(requests[1]).toMatchObject({
      method: 'GET',
      url: '/v1/approvals/approval-permission-1',
    })
    await client.cancelApproval(
      permissionApproval.request.approvalId,
      { reason: 'duplicate' },
      feishuApprovalActor('ou_admin'),
    )
    expect(requests[2]).toMatchObject({
      method: 'POST',
      url: '/v1/approvals/approval-permission-1/cancel',
      body: JSON.stringify({ reason: 'duplicate' }),
    })
    await new Promise<void>(resolve => server.close(() => resolve()))
  })

  it('fails closed when the configured actor secret file is insecure', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'she-approval-creds-'))
    cleanup.push(dir)
    const tokenFile = join(dir, 'token')
    const secretFile = join(dir, 'approval-actor.secret')
    await privateFile(tokenFile, 'bearer-token')
    await writeFile(secretFile, 'actor-secret\n', { mode: 0o644 })
    const { socketPath, requests, server } = await socketServer(() => ({
      status: 200,
      body: { ok: true, value: permissionApproval },
    }))
    const client = createSheApprovalClient({
      socketPath,
      tokenFile,
      timeoutMs: 1_000,
      actorSecretFile: secretFile,
    })
    await expect(client.resolveApproval(
      permissionApproval.request.approvalId,
      { decision: 'approve', optionId: 'allow-once' },
      feishuApprovalActor('ou_admin'),
    )).rejects.toMatchObject({ code: 'approval_actor_secret_insecure' })
    expect(requests).toEqual([])
    await new Promise<void>(resolve => server.close(() => resolve()))
  })

  it('maps conflict responses to a stable retryable decision error', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'she-approval-creds-'))
    cleanup.push(dir)
    const tokenFile = join(dir, 'token')
    await privateFile(tokenFile, 'bearer-token')
    const { socketPath, server } = await socketServer(() => ({
      status: 409,
      body: { ok: false, error: { code: 'conflict', message: 'already resolved', retryable: false } },
    }))
    const client = createSheApprovalClient({ socketPath, tokenFile, timeoutMs: 1_000 })
    await expect(client.resolveApproval(
      permissionApproval.request.approvalId,
      { decision: 'reject', optionId: 'deny-once' },
      feishuApprovalActor('ou_admin'),
    )).rejects.toBeInstanceOf(SheApprovalApiError)
    await new Promise<void>(resolve => server.close(() => resolve()))
  })
})
