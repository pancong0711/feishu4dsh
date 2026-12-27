#!/usr/bin/env node
/**
 * Standalone feishu4dsh → SHE gateway entrypoint.
 *
 * Deployment shape: one Feishu app, one backend. This binary is the SHE mode
 * and never loads a dsh host or agent bridge. It is designed to be spawned in
 * the foreground by SHE companion or a systemd user service; it never
 * daemonizes, opens a browser or installs services itself.
 * @module feishu4dsh/gateway/main
 */

import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { SheGateway } from './she-gateway.js'
import {
  loadSheGatewayConfig,
  resolveConnectorEnvironment,
  safeGatewayConfigSummary,
  type SheGatewayConfig,
} from './config.js'
import {
  checkGatewayConfig,
  doctorGateway,
  GatewayCliError,
  parseGatewayCliArgs,
  queryConnectorStatus,
} from './cli.js'
import { redactJsonValue, redactText, secretValuesOf } from './redaction.js'
import {
  startConnectorStatusServer,
  type ConnectorStatusProvider,
  type RunningConnectorStatusServer,
} from '../platforms/status-server.js'
import type { SheRuntimeStartResult } from '../integrations/she/index.js'
import { FileSheEventCursorStore } from '../integrations/she/events.js'
import { FileTaskFoldStore } from '../integrations/she/task-fold.js'
import { FileSheApprovalCardStore } from '../integrations/she/approval-store.js'
import { FileSheCardTargetStore } from '../integrations/she/card-target-store.js'

const pluginVersion: string = (createRequire(import.meta.url)('../../package.json') as { version?: string }).version ?? 'unknown'

export interface GatewayProcessError {
  readonly code: string
  readonly message: string
  readonly retryable: boolean
}

/** Minimal gateway lifecycle used by the process entry and entry tests. */
export interface SheGatewayRuntime extends ConnectorStatusProvider {
  start(): Promise<SheRuntimeStartResult>
  stop(): Promise<void>
}

export interface RunningSheGateway {
  readonly gateway: SheGatewayRuntime
  readonly stop: () => Promise<void>
  /** Present when the HTTP status server is alive but connector startup failed. */
  readonly startupFailure?: GatewayProcessError
}

export interface RunSheGatewayOptions {
  /** Test seam: replace the concrete Feishu gateway without changing boot order. */
  readonly createGateway?: (config: SheGatewayConfig, report: (line: string) => void) => SheGatewayRuntime
}

export interface PreparedGatewayEntryCommand {
  readonly mode: 'command'
  readonly exitCode: number
}

export interface PreparedGatewayEntryRun {
  readonly mode: 'run'
  readonly running: RunningSheGateway
}

export type PreparedGatewayEntry = PreparedGatewayEntryCommand | PreparedGatewayEntryRun

function errorInfo(error: unknown): GatewayProcessError {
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
    connector: 'feishu4dsh',
    code: info.code,
    message: redactText(info.message, secrets),
    retryable: info.retryable,
  })
}

async function secretsForRun(
  env: Record<string, string | undefined>,
  envFile?: string,
): Promise<string[]> {
  try {
    const resolved = await resolveConnectorEnvironment(env, envFile)
    return secretValuesOf(resolved.env)
  } catch {
    return secretValuesOf(env)
  }
}

/**
 * Start the connector and its optional status server.
 *
 * Boot order is status server first, connector second. If connector startup
 * fails while a status server is configured, this function returns a
 * `startupFailure` and leaves the status server alive so companion can read a
 * structured degraded/failed status before deciding to stop or restart.
 * Without a status server it throws, and companion must use exit/stderr.
 */
export async function runSheGateway(
  env: Record<string, string | undefined> = process.env,
  envFile?: string,
  options: RunSheGatewayOptions = {},
): Promise<RunningSheGateway> {
  const resolved = await resolveConnectorEnvironment(env, envFile)
  const secrets = secretValuesOf(resolved.env)
  const config: SheGatewayConfig = loadSheGatewayConfig(resolved.env)
  const report = makeReport(secrets)
  const gateway = options.createGateway?.(config, report)
    ?? new SheGateway({
      config,
      version: pluginVersion,
      report,
      cursorStore: new FileSheEventCursorStore(config.cursorFile),
      taskFoldStore: new FileTaskFoldStore(config.taskStateDir),
      approvalCardStore: new FileSheApprovalCardStore(join(config.taskStateDir, 'approvals')),
      cardTargetStore: new FileSheCardTargetStore(join(config.taskStateDir, 'card-targets')),
    })

  let statusServer: RunningConnectorStatusServer | undefined
  if (config.healthPort !== undefined) {
    try {
      statusServer = await startConnectorStatusServer({
        port: config.healthPort,
        connector: 'feishu4dsh',
        provider: gateway,
        report,
        redact: value => redactJsonValue(value, secrets),
      })
    } catch (error) {
      await gateway.stop().catch(() => undefined)
      throw error
    }
  }

  let startupFailure: GatewayProcessError | undefined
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
    throw new GatewayCliError(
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
  return {
    gateway,
    stop,
    ...(startupFailure === undefined ? {} : { startupFailure }),
  }
}

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`)
}

function usage(): string {
  return [
    'Usage: feishu4dsh-gateway [options]',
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

/** Run only non-start commands. `run` is intentionally handled by main() once. */
async function cliMain(argv: readonly string[], env: Record<string, string | undefined>): Promise<number> {
  let parsed
  try {
    parsed = parseGatewayCliArgs(argv)
  } catch (error) {
    outputCliError(error, secretValuesOf(env))
    return 2
  }

  if (parsed.command === 'version') {
    process.stdout.write(`${pluginVersion}\n`)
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
    const resolved = await resolveConnectorEnvironment(env, parsed.envFile)
    resolvedEnv = resolved.env
    secrets = secretValuesOf(resolvedEnv)
  } catch (error) {
    outputCliError(error, secrets)
    return 2
  }

  if (parsed.command === 'check-config') {
    try {
      const checked = await checkGatewayConfig(resolvedEnv, parsed.envFile)
      printJson({ ok: true, ...checked.summary })
      return 0
    } catch (error) {
      outputCliError(error, secrets)
      return 2
    }
  }

  if (parsed.command === 'status-json') {
    try {
      const config = loadSheGatewayConfig(resolvedEnv)
      if (config.healthPort === undefined) {
        throw new GatewayCliError('FEISHU4DSH_HEALTH_PORT is not configured', 'status_endpoint_not_enabled')
      }
      printJson(redactJsonValue(await queryConnectorStatus(config.healthPort), secrets))
      return 0
    } catch (error) {
      outputCliError(error, secrets)
      return 2
    }
  }

  if (parsed.command === 'doctor-json') {
    const result = await doctorGateway(resolvedEnv, parsed.envFile)
    printJson(redactJsonValue(result, secrets))
    return result.ok ? 0 : 1
  }

  return 0
}

/**
 * Parse/dispatch one entry invocation.
 *
 * This function never starts the gateway from a CLI command path. For `run`,
 * the injected start function is called exactly once; tests use it to guard
 * against the historical double-start regression.
 */
export async function prepareGatewayEntry(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env,
  start: (env: Record<string, string | undefined>, envFile?: string) => Promise<RunningSheGateway> = runSheGateway,
): Promise<PreparedGatewayEntry> {
  const parsed = parseGatewayCliArgs(argv)
  if (parsed.command !== 'run') {
    return { mode: 'command', exitCode: await cliMain(argv, env) }
  }
  return { mode: 'run', running: await start(env, parsed.envFile) }
}

async function main(): Promise<void> {
  try {
    const prepared = await prepareGatewayEntry(process.argv.slice(2), process.env)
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
    if (running.startupFailure !== undefined) {
      const secrets = await secretsForRun(process.env, process.argv.includes('--env-file')
        ? process.argv[process.argv.indexOf('--env-file') + 1]
        : undefined)
      process.stderr.write(`${fatalJson(running.startupFailure, secrets)}\n`)
    } else {
      process.stderr.write(`[${new Date().toISOString()}] feishu4dsh gateway: running (SHE backend)\n`)
    }
    await new Promise<void>(() => undefined)
  } catch (error) {
    const secrets = await secretsForRun(process.env, process.argv.includes('--env-file')
      ? process.argv[process.argv.indexOf('--env-file') + 1]
      : undefined)
    const info = errorInfo(error)
    process.stderr.write(`${fatalJson(error, secrets)}\n`)
    process.exitCode = info.code.startsWith('config_') ? 2 : 1
  }
}

const invokedPath = process.argv[1]
if (invokedPath !== undefined && import.meta.url === pathToFileURL(invokedPath).href) {
  void main().catch(error => {
    process.stderr.write(`${fatalJson(error, [])}\n`)
    process.exitCode = 1
  })
}

export { cliMain, fatalJson, safeGatewayConfigSummary }
