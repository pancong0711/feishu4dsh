#!/usr/bin/env node
/**
 * Standalone dingtalk4dsh → SHE gateway entrypoint.
 *
 * One process owns one DingTalk robot connection and one SHE gateway.v1
 * session. It is designed to be spawned in the foreground by SHE companion or
 * a systemd user service; it never daemonizes, opens a browser or installs
 * services itself.
 * @module feishu4dsh/platforms/dingtalk/main
 */

import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import {
  checkDingTalkConfig,
  DingTalkCliError,
  doctorDingTalkGateway,
  parseDingTalkCliArgs,
  queryDingTalkStatus,
} from './cli.js'
import {
  loadDingTalkGatewayConfig,
  resolveDingTalkConnectorEnvironment,
  safeDingTalkConfigSummary,
  type DingTalkGatewayConfig,
} from './config.js'
import { DingTalkSheGateway } from './she-gateway.js'
import { DingTalkStreamTransport } from './stream-transport.js'
import {
  startConnectorStatusServer,
  type ConnectorStatusProvider,
  type RunningConnectorStatusServer,
} from '../status-server.js'
import { redactJsonValue, redactText, secretValuesOf } from '../redaction.js'
import type { SheRuntimeStartResult } from '../../integrations/she/runtime.js'
import { FileSheEventCursorStore } from '../../integrations/she/events.js'
import { FileTaskFoldStore } from '../../integrations/she/task-fold.js'

const connectorVersion: string = (
  createRequire(import.meta.url)('../../../package.json') as { version?: string }
).version ?? 'unknown'

export interface DingTalkProcessError {
  readonly code: string
  readonly message: string
  readonly retryable: boolean
}

export interface DingTalkGatewayRuntime extends ConnectorStatusProvider {
  start(): Promise<SheRuntimeStartResult>
  stop(): Promise<void>
}

export interface RunningDingTalkGateway {
  readonly gateway: DingTalkGatewayRuntime
  readonly stop: () => Promise<void>
  readonly startupFailure?: DingTalkProcessError
}

export interface RunDingTalkGatewayOptions {
  readonly createGateway?: (config: DingTalkGatewayConfig, report: (line: string) => void) => DingTalkGatewayRuntime
}

export interface PreparedDingTalkEntryCommand {
  readonly mode: 'command'
  readonly exitCode: number
}

export interface PreparedDingTalkEntryRun {
  readonly mode: 'run'
  readonly running: RunningDingTalkGateway
}

export type PreparedDingTalkEntry = PreparedDingTalkEntryCommand | PreparedDingTalkEntryRun

function errorInfo(error: unknown): DingTalkProcessError {
  const record = typeof error === 'object' && error !== null
    ? error as { readonly code?: unknown; readonly retryable?: unknown; readonly message?: unknown }
    : undefined
  return {
    code: typeof record?.code === 'string' ? record.code : 'internal',
    message: typeof record?.message === 'string'
      ? record.message
      : error instanceof Error ? error.message : String(error),
    retryable: record?.retryable === true,
  }
}

function makeReport(secrets: readonly string[]): (line: string) => void {
  return line => process.stderr.write(`[${new Date().toISOString()}] ${redactText(line, secrets)}\n`)
}

function fatalJson(error: unknown, secrets: readonly string[]): string {
  const info = errorInfo(error)
  return JSON.stringify({
    at: Date.now(),
    level: 'fatal',
    connector: 'dingtalk4dsh',
    code: info.code,
    message: redactText(info.message, secrets),
    retryable: info.retryable,
  })
}

function usage(): string {
  return [
    'Usage: dingtalk4dsh-gateway [options]',
    '',
    '  --version          print connector version',
    '  --check-config     validate config and print redacted summary',
    '  --status-json      query this connector\'s loopback /status endpoint',
    '  --doctor-json      run read-only headless diagnostics',
    '  --env-file <path>  load a 0600 env file (connector reads it)',
    '  --help             show this help',
    '',
    'Without a command the connector runs in the foreground until SIGINT/SIGTERM.',
  ].join('\n')
}

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`)
}

function outputCliError(error: unknown, secrets: readonly string[]): void {
  const info = errorInfo(error)
  printJson({
    ok: false,
    error: {
      code: info.code,
      message: redactText(info.message, secrets),
      retryable: info.retryable,
    },
  })
}

/**
 * Start the DingTalk connector and its optional status server.
 *
 * Boot order is status server first, then connector, so companion can read a
 * structured failed/degraded state even when SHE or DingTalk cannot start.
 */
export async function runDingTalkGateway(
  env: Record<string, string | undefined> = process.env,
  envFile?: string,
  options: RunDingTalkGatewayOptions = {},
): Promise<RunningDingTalkGateway> {
  const resolved = await resolveDingTalkConnectorEnvironment(env, envFile)
  const secrets = secretValuesOf(resolved.env)
  const config = loadDingTalkGatewayConfig(resolved.env)
  const report = makeReport(secrets)
  const gateway = options.createGateway?.(config, report)
    ?? new DingTalkSheGateway({
      config,
      version: connectorVersion,
      report,
      transport: new DingTalkStreamTransport({
        clientId: config.dingtalk.clientId,
        clientSecret: config.dingtalk.clientSecret,
        report,
        ...(config.dingtalk.robotCode === undefined ? {} : { robotCode: config.dingtalk.robotCode }),
        ...(config.webhookTtlMs === undefined ? {} : { webhookTtlMs: config.webhookTtlMs }),
        ...(config.maxTextChars === undefined ? {} : { maxTextChars: config.maxTextChars }),
        ...(config.sendMaxAttempts === undefined ? {} : { sendMaxAttempts: config.sendMaxAttempts }),
        ...(config.sendRetryBaseMs === undefined ? {} : { sendRetryBaseMs: config.sendRetryBaseMs }),
        ...(config.sendMinIntervalMs === undefined ? {} : { sendMinIntervalMs: config.sendMinIntervalMs }),
        ...(config.allowedWebhookHosts === undefined ? {} : { allowedWebhookHosts: config.allowedWebhookHosts }),
        ...(config.allowedDownloadHosts === undefined ? {} : { allowedDownloadHosts: config.allowedDownloadHosts }),
        ...(config.cardMode === undefined ? {} : { cardMode: config.cardMode }),
        ...(config.cardTemplateId === undefined ? {} : { cardTemplateId: config.cardTemplateId }),
        ...(config.cardMaxContentChars === undefined ? {} : { cardMaxContentChars: config.cardMaxContentChars }),
      }),
      cursorStore: new FileSheEventCursorStore(config.cursorFile),
      taskFoldStore: new FileTaskFoldStore(config.taskStateDir),
    })

  let statusServer: RunningConnectorStatusServer | undefined
  if (config.dingtalk.healthPort !== undefined) {
    try {
      statusServer = await startConnectorStatusServer({
        port: config.dingtalk.healthPort,
        connector: 'dingtalk4dsh',
        provider: gateway,
        report,
        redact: value => redactJsonValue(value, secrets),
      })
    } catch (error) {
      await gateway.stop().catch(() => undefined)
      throw error
    }
  }

  let startupFailure: DingTalkProcessError | undefined
  try {
    const started = await gateway.start()
    if (!started.ok) {
      startupFailure = {
        code: started.failure.code,
        message: started.failure.message,
        retryable: started.failure.retryable,
      }
    }
  } catch (error) {
    startupFailure = errorInfo(error)
  }

  if (startupFailure !== undefined && statusServer === undefined) {
    await gateway.stop().catch(() => undefined)
    throw new DingTalkCliError(
      `gateway startup failed: ${startupFailure.code}: ${startupFailure.message}`,
      startupFailure.code,
    )
  }

  let stopping = false
  const stop = async (): Promise<void> => {
    if (stopping) return
    stopping = true
    await statusServer?.close().catch(() => undefined)
    await gateway.stop()
  }
  return { gateway, stop, ...(startupFailure === undefined ? {} : { startupFailure }) }
}

async function cliMain(argv: readonly string[], env: Record<string, string | undefined>): Promise<number> {
  let parsed
  try {
    parsed = parseDingTalkCliArgs(argv)
  } catch (error) {
    outputCliError(error, secretValuesOf(env))
    return 2
  }
  if (parsed.command === 'version') {
    process.stdout.write(`${connectorVersion}\n`)
    return 0
  }
  if (parsed.command === 'help') {
    process.stdout.write(`${usage()}\n`)
    return 0
  }
  if (parsed.command === 'run') return 0

  let resolvedEnv = env
  let secrets = secretValuesOf(env)
  try {
    const resolved = await resolveDingTalkConnectorEnvironment(env, parsed.envFile)
    resolvedEnv = resolved.env
    secrets = secretValuesOf(resolvedEnv)
  } catch (error) {
    outputCliError(error, secrets)
    return 2
  }

  if (parsed.command === 'check-config') {
    try {
      const checked = await checkDingTalkConfig(resolvedEnv, parsed.envFile)
      printJson({ ok: true, ...checked.summary })
      return 0
    } catch (error) {
      outputCliError(error, secrets)
      return 2
    }
  }

  if (parsed.command === 'status-json') {
    try {
      const config = loadDingTalkGatewayConfig(resolvedEnv)
      if (config.dingtalk.healthPort === undefined) {
        throw new DingTalkCliError('DINGTALK_HEALTH_PORT is not configured', 'status_endpoint_not_enabled')
      }
      printJson(redactJsonValue(await queryDingTalkStatus(config.dingtalk.healthPort), secrets))
      return 0
    } catch (error) {
      outputCliError(error, secrets)
      return 2
    }
  }

  if (parsed.command === 'doctor-json') {
    const result = await doctorDingTalkGateway(resolvedEnv, parsed.envFile)
    printJson(redactJsonValue(result, secrets))
    return result.ok ? 0 : 1
  }
  return 0
}

/** Parse/dispatch one entry invocation without accidentally starting twice. */
export async function prepareDingTalkGatewayEntry(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env,
  start: (env: Record<string, string | undefined>, envFile?: string) => Promise<RunningDingTalkGateway> = runDingTalkGateway,
): Promise<PreparedDingTalkEntry> {
  const parsed = parseDingTalkCliArgs(argv)
  if (parsed.command !== 'run') return { mode: 'command', exitCode: await cliMain(argv, env) }
  return { mode: 'run', running: await start(env, parsed.envFile) }
}

async function secretsForRun(
  env: Record<string, string | undefined>,
  envFile?: string,
): Promise<string[]> {
  try {
    const resolved = await resolveDingTalkConnectorEnvironment(env, envFile)
    return secretValuesOf(resolved.env)
  } catch {
    return secretValuesOf(env)
  }
}

async function main(): Promise<void> {
  try {
    const argv = process.argv.slice(2)
    const prepared = await prepareDingTalkGatewayEntry(argv, process.env)
    if (prepared.mode === 'command') {
      process.exitCode = prepared.exitCode
      return
    }
    const running = prepared.running
    const shutdown = (): void => {
      void running.stop().finally(() => process.exit(0))
    }
    process.once('SIGINT', shutdown)
    process.once('SIGTERM', shutdown)
    const envFileIndex = argv.indexOf('--env-file')
    const envFile = envFileIndex >= 0 ? argv[envFileIndex + 1] : undefined
    const secrets = await secretsForRun(process.env, envFile)
    if (running.startupFailure !== undefined) {
      process.stderr.write(`${fatalJson(running.startupFailure, secrets)}\n`)
    } else {
      process.stderr.write(`[${new Date().toISOString()}] dingtalk4dsh: running (SHE backend)\n`)
    }
    await new Promise<void>(() => undefined)
  } catch (error) {
    const argv = process.argv.slice(2)
    const envFileIndex = argv.indexOf('--env-file')
    const envFile = envFileIndex >= 0 ? argv[envFileIndex + 1] : undefined
    const secrets = await secretsForRun(process.env, envFile)
    const info = errorInfo(error)
    process.stderr.write(`${fatalJson(error, secrets)}\n`)
    process.exitCode = info.code.startsWith('config_') || info.code === 'invalid_request' ? 2 : 1
  }
}

const invokedPath = process.argv[1]
if (invokedPath !== undefined && import.meta.url === pathToFileURL(invokedPath).href) {
  void main().catch(error => {
    process.stderr.write(`${fatalJson(error, [])}\n`)
    process.exitCode = 1
  })
}

export { cliMain, fatalJson, safeDingTalkConfigSummary }
