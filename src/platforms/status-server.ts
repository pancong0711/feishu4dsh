/**
 * Shared loopback status server for standalone channel connectors.
 *
 * Endpoint semantics:
 * - GET /health: liveness only; HTTP 200 while the HTTP process is alive
 * - GET /status: complete status snapshot; always HTTP 200 (business state is
 *   expressed through `ok`)
 * - GET /ready: readiness; HTTP 200 when `ok === true`, otherwise HTTP 503
 *
 * The server binds loopback only and never accepts configuration or secrets
 * from request query/body.
 * @module feishu4dsh/platforms/status-server
 */

import { createServer, type Server } from 'node:http'
import type { ConnectorStatusV1 } from './connector-status.js'

export interface ConnectorStatusProvider {
  status(): ConnectorStatusV1
}

export interface ConnectorStatusServerOptions {
  readonly port: number
  readonly connector: string
  readonly provider: ConnectorStatusProvider
  readonly report?: (line: string) => void
  /** Optional defensive redaction applied to every serialized status value. */
  readonly redact?: (value: unknown) => unknown
}

export interface RunningConnectorStatusServer {
  readonly port: number
  close(): Promise<void>
}

function writeJson(response: import('node:http').ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  response.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
  })
  response.end(text)
}

/** Start the shared status endpoints on 127.0.0.1. */
export async function startConnectorStatusServer(
  options: ConnectorStatusServerOptions,
): Promise<RunningConnectorStatusServer> {
  if (!Number.isSafeInteger(options.port) || options.port < 1 || options.port > 65_535) {
    throw new Error('status port must be an integer between 1 and 65535')
  }
  const serialize = (value: unknown): unknown => options.redact === undefined ? value : options.redact(value)
  const server: Server = createServer((request, response) => {
    if (request.method !== 'GET') {
      writeJson(response, 405, { ok: false, error: { code: 'method_not_allowed', message: 'GET only', retryable: false } })
      return
    }
    let path: string
    try {
      path = new URL(request.url ?? '/', 'http://localhost').pathname
    } catch {
      writeJson(response, 400, { ok: false, error: { code: 'invalid_request', message: 'invalid URL', retryable: false } })
      return
    }
    if (path === '/health') {
      writeJson(response, 200, serialize({
        schema: 1,
        ok: true,
        status: 'live',
        connector: options.connector,
        checkedAt: Date.now(),
      }))
      return
    }
    if (path === '/status' || path === '/ready') {
      const status = options.provider.status()
      const body = serialize(status)
      writeJson(response, path === '/ready' && !status.ok ? 503 : 200, body)
      return
    }
    writeJson(response, 404, { ok: false, error: { code: 'not_found', message: 'not found', retryable: false } })
  })
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(options.port, '127.0.0.1', () => {
        server.removeListener('error', reject)
        resolve()
      })
    })
  } catch (error) {
    await new Promise<void>(resolve => server.close(() => resolve()))
    throw error
  }
  options.report?.(`status listening on 127.0.0.1:${String(options.port)} (/health, /status, /ready)`)
  let closed = false
  return {
    port: options.port,
    async close(): Promise<void> {
      if (closed) return
      closed = true
      await new Promise<void>(resolve => server.close(() => resolve()))
    },
  }
}
