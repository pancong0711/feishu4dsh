import { createServer } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import type { ConnectorStatusV1 } from '../src/platforms/connector-status.js'
import { startConnectorStatusServer } from '../src/platforms/status-server.js'

function status(ok: boolean): ConnectorStatusV1 {
  return {
    schema: 1,
    ok,
    checkedAt: 123,
    connector: 'feishu4dsh',
    channel: 'feishu',
    displayName: 'Feishu/Lark',
    version: 'test',
    process: { state: ok ? 'running' : 'failed', pid: process.pid, lastExitCode: null },
    transport: {
      connected: ok,
      reconnecting: false,
      lastInboundAt: null,
      lastOutboundAt: null,
      lastError: ok ? null : { code: 'feishu_connect_failed', message: 'not connected', retryable: true },
    },
    she: {
      reachable: true,
      state: ok ? 'ready' : 'unavailable',
      capabilities: ['text.inbound'],
      lastError: null,
    },
    capabilities: ['text.inbound', 'text.outbound'],
  }
}

async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  await new Promise<void>(resolve => server.close(() => resolve()))
  return port
}

describe('connector status server', () => {
  const close: Array<() => Promise<void>> = []
  afterEach(async () => {
    for (const item of close.splice(0).reverse()) await item()
  })

  it('separates liveness, readiness and full status', async () => {
    const port = await freePort()
    let ready = false
    const server = await startConnectorStatusServer({
      port,
      connector: 'feishu4dsh',
      provider: { status: () => status(ready) },
    })
    close.push(() => server.close())

    const live = await fetch(`http://127.0.0.1:${String(port)}/health`)
    expect(live.status).toBe(200)
    expect(await live.json()).toMatchObject({ ok: true, status: 'live', connector: 'feishu4dsh' })

    const notReady = await fetch(`http://127.0.0.1:${String(port)}/status`)
    expect(notReady.status).toBe(200)
    expect(await notReady.json()).toMatchObject({ ok: false, connector: 'feishu4dsh' })

    const readyProbe = await fetch(`http://127.0.0.1:${String(port)}/ready`)
    expect(readyProbe.status).toBe(503)
    expect(await readyProbe.json()).toMatchObject({ ok: false })

    ready = true
    const readyNow = await fetch(`http://127.0.0.1:${String(port)}/ready`)
    expect(readyNow.status).toBe(200)
    expect(await readyNow.json()).toMatchObject({ ok: true })

    const missing = await fetch(`http://127.0.0.1:${String(port)}/missing`)
    expect(missing.status).toBe(404)
  })

  it('applies defensive redaction before serialization', async () => {
    const port = await freePort()
    const server = await startConnectorStatusServer({
      port,
      connector: 'feishu4dsh',
      provider: {
        status: () => ({ ...status(false), transport: { ...status(false).transport, lastError: { code: 'x', message: 'secret-value', retryable: false } } }),
      },
      redact: value => {
        const text = JSON.stringify(value)
        return JSON.parse(text.replaceAll('secret-value', '[REDACTED]')) as unknown
      },
    })
    close.push(() => server.close())
    const response = await fetch(`http://127.0.0.1:${String(port)}/status`)
    const text = await response.text()
    expect(text).not.toContain('secret-value')
    expect(text).toContain('[REDACTED]')
  })
})
