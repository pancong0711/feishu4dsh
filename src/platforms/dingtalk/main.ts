#!/usr/bin/env node
/**
 * Standalone dingtalk4dsh → SHE gateway entrypoint.
 *
 * This process is independent of dsh and of the Feishu connector. It accepts
 * DingTalk Stream Mode robot messages, forwards them through gateway.v1, and
 * renders SHE output as DingTalk text/Markdown replies.
 * @module feishu4dsh/platforms/dingtalk/main
 */

import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { loadDingTalkGatewayConfig } from './config.js'
import { DingTalkSheGateway } from './she-gateway.js'
import { DingTalkStreamTransport } from './stream-transport.js'
import { startConnectorStatusServer, type RunningConnectorStatusServer } from '../status-server.js'

const connectorVersion: string = (
  createRequire(import.meta.url)('../../../package.json') as { version?: string }
).version ?? 'unknown'

function report(line: string): void {
  process.stderr.write(`[${new Date().toISOString()}] ${line}\n`)
}

export interface RunningDingTalkGateway {
  readonly gateway: DingTalkSheGateway
  readonly stop: () => Promise<void>
}

/**
 * Start the DingTalk connector and keep it alive until stopped.
 *
 * The optional loopback HTTP endpoint returns the same structured status used
 * by SHE's connection-management layer. Secret values are never included.
 */
export async function runDingTalkGateway(
  env: Record<string, string | undefined> = process.env,
): Promise<RunningDingTalkGateway> {
  const config = loadDingTalkGatewayConfig(env)
  const transport = new DingTalkStreamTransport({
    clientId: config.dingtalk.clientId,
    clientSecret: config.dingtalk.clientSecret,
    report,
  })
  const gateway = new DingTalkSheGateway({
    config,
    version: connectorVersion,
    report,
    transport,
  })
  const started = await gateway.start()
  if (!started.ok) {
    await gateway.stop()
    throw new Error(`SHE gateway unavailable: ${started.failure.code}: ${started.failure.message}`)
  }

  let statusServer: RunningConnectorStatusServer | undefined
  if (config.dingtalk.healthPort !== undefined) {
    try {
      statusServer = await startConnectorStatusServer({
        port: config.dingtalk.healthPort,
        connector: 'dingtalk4dsh',
        provider: gateway,
        report,
      })
    } catch (error) {
      await gateway.stop()
      throw error
    }
  }

  let stopping = false
  const stop = async (): Promise<void> => {
    if (stopping) return
    stopping = true
    await statusServer?.close().catch(() => undefined)
    await gateway.stop()
  }
  return { gateway, stop }
}

async function main(): Promise<void> {
  const { stop } = await runDingTalkGateway()
  const shutdown = (): void => {
    void stop().finally(() => process.exit(0))
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
  report('dingtalk4dsh: running (SHE backend)')
  await new Promise<void>(() => undefined)
}

const invokedPath = process.argv[1]
if (invokedPath !== undefined && import.meta.url === pathToFileURL(invokedPath).href) {
  void main().catch(error => {
    report(`dingtalk4dsh: fatal: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  })
}
