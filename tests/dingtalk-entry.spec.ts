import { createServer } from 'node:http'
import { describe, expect, it, vi } from 'vitest'
import type { ConnectorStatusV1 } from '../src/platforms/connector-status.js'
import {
  prepareDingTalkGatewayEntry,
  runDingTalkGateway,
  type DingTalkGatewayRuntime,
  type RunningDingTalkGateway,
} from '../src/platforms/dingtalk/main.js'

function fakeStatus(): ConnectorStatusV1 {
  return {
    schema: 1,
    ok: true,
    checkedAt: 1,
    connector: 'dingtalk4dsh',
    channel: 'dingtalk',
    displayName: 'DingTalk',
    version: 'test',
    process: { state: 'running', pid: 1, lastExitCode: null },
    transport: { connected: true, reconnecting: false, lastInboundAt: null, lastOutboundAt: null, lastError: null },
    she: { reachable: true, state: 'ready', capabilities: [], lastError: null },
    capabilities: [],
  }
}

function running(): RunningDingTalkGateway {
  const gateway: DingTalkGatewayRuntime = {
    start: async () => ({ ok: false, state: 'disabled', failure: { ok: false, code: 'disabled', message: 'test', retryable: false } }),
    stop: async () => undefined,
    status: fakeStatus,
  }
  return { gateway, stop: async () => undefined }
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

describe('DingTalk process entry', () => {
  it('starts once for the default run path', async () => {
    const start = vi.fn(async () => running())
    const prepared = await prepareDingTalkGatewayEntry([], {}, start)
    expect(prepared.mode).toBe('run')
    expect(start).toHaveBeenCalledTimes(1)
  })

  it('starts once when only --env-file is supplied', async () => {
    const start = vi.fn(async () => running())
    const prepared = await prepareDingTalkGatewayEntry(['--env-file', '/tmp/dingtalk.env'], {}, start)
    expect(prepared.mode).toBe('run')
    expect(start).toHaveBeenCalledWith({}, '/tmp/dingtalk.env')
  })

  it('does not start for diagnostic commands', async () => {
    const start = vi.fn(async () => running())
    const prepared = await prepareDingTalkGatewayEntry(['--version'], {}, start)
    expect(prepared).toMatchObject({ mode: 'command', exitCode: 0 })
    expect(start).not.toHaveBeenCalled()
  })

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
    const gateway: DingTalkGatewayRuntime = {
      async start() {
        started += 1
        return { ok: false, state: 'unavailable', failure: { ok: false, code: 'transport_error', message: 'SHE unavailable', retryable: true } }
      },
      async stop() { stopped += 1 },
      status: () => provided,
    }
    const clientSecret = ['ding', 'secret'].join('-');
    const result = await runDingTalkGateway({
      DINGTALK_CLIENT_ID: 'ding-client',
      DINGTALK_CLIENT_SECRET: clientSecret,
      DINGTALK_HEALTH_PORT: String(port),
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
