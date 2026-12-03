import { describe, expect, it, vi } from 'vitest'
import type { ConnectorStatusV1 } from '../src/platforms/connector-status.js'
import { prepareGatewayEntry, type RunningSheGateway, type SheGatewayRuntime } from '../src/gateway/main.js'

function fakeStatus(): ConnectorStatusV1 {
  return {
    schema: 1,
    ok: true,
    checkedAt: 1,
    connector: 'feishu4dsh',
    channel: 'feishu',
    displayName: 'Feishu/Lark',
    version: 'test',
    process: { state: 'running', pid: 1, lastExitCode: null },
    transport: { connected: true, reconnecting: false, lastInboundAt: null, lastOutboundAt: null, lastError: null },
    she: { reachable: true, state: 'ready', capabilities: [], lastError: null },
    capabilities: [],
  }
}

function running(): RunningSheGateway {
  const gateway: SheGatewayRuntime = {
    start: async () => ({ ok: false, state: 'disabled', failure: { ok: false, code: 'disabled', message: 'test', retryable: false } }),
    stop: async () => undefined,
    status: fakeStatus,
  }
  return { gateway, stop: async () => undefined }
}

describe('gateway process entry', () => {
  it('starts the gateway once for the default run path', async () => {
    const start = vi.fn(async () => running())
    const prepared = await prepareGatewayEntry([], {}, start)
    expect(prepared.mode).toBe('run')
    expect(start).toHaveBeenCalledTimes(1)
  })

  it('starts the gateway once when only --env-file is supplied', async () => {
    const start = vi.fn(async () => running())
    const prepared = await prepareGatewayEntry(['--env-file', '/tmp/feishu4dsh.env'], {}, start)
    expect(prepared.mode).toBe('run')
    expect(start).toHaveBeenCalledTimes(1)
    expect(start).toHaveBeenCalledWith({}, '/tmp/feishu4dsh.env')
  })

  it('does not start the gateway for diagnostic commands', async () => {
    const start = vi.fn(async () => running())
    const prepared = await prepareGatewayEntry(['--version'], {}, start)
    expect(prepared).toMatchObject({ mode: 'command', exitCode: 0 })
    expect(start).not.toHaveBeenCalled()
  })
})

import { createServer } from 'node:http'
import { runSheGateway } from '../src/gateway/main.js'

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

describe('gateway startup failure status path', () => {
  it('keeps the status server reachable when SHE startup fails', async () => {
    const port = await freePort()
    const failed = fakeStatus()
    const provided: ConnectorStatusV1 = {
      ...failed,
      ok: false,
      process: { ...failed.process, state: 'failed' },
      transport: { ...failed.transport, connected: true },
      she: {
        ...failed.she,
        reachable: false,
        state: 'unavailable',
        lastError: { code: 'transport_error', message: 'SHE unavailable', retryable: true },
      },
    }
    let started = 0
    let stopped = 0
    const gateway: SheGatewayRuntime = {
      async start() {
        started += 1
        return { ok: false, state: 'unavailable', failure: { ok: false, code: 'transport_error', message: 'SHE unavailable', retryable: true } }
      },
      async stop() {
        stopped += 1
      },
      status: () => provided,
    }
    const result = await runSheGateway({
      FEISHU_APP_ID: 'cli_test',
      FEISHU_APP_SECRET: 'secret',
      FEISHU4DSH_HEALTH_PORT: String(port),
      SHE_CONTROL_SOCKET: '/tmp/she.sock',
      SHE_TOKEN_FILE: '/tmp/she.token',
    }, undefined, { createGateway: () => gateway })
    expect(started).toBe(1)
    expect(result.startupFailure).toMatchObject({ code: 'transport_error' })
    const status = await fetch(`http://127.0.0.1:${String(port)}/status`)
    expect(status.status).toBe(200)
    expect(await status.json()).toMatchObject({ ok: false, she: { lastError: { code: 'transport_error' } } })
    const ready = await fetch(`http://127.0.0.1:${String(port)}/ready`)
    expect(ready.status).toBe(503)
    await result.stop()
    expect(stopped).toBe(1)
  })
})
