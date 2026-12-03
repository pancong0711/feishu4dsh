/**
 * Headless CLI helpers for the standalone Feishu connector.
 *
 * The connector is normally spawned by SHE companion or a systemd user
 * service. These helpers make the same process diagnosable over SSH without a
 * browser and never print secret values.
 * @module feishu4dsh/gateway/cli
 */

import { stat } from 'node:fs/promises'
import {
  loadSheGatewayConfig,
  resolveConnectorEnvironment,
  safeGatewayConfigSummary,
  type SheGatewayConfig,
} from './config.js'

export type GatewayCliCommand = 'run' | 'version' | 'check-config' | 'status-json' | 'doctor-json' | 'help'

export interface ParsedGatewayCli {
  readonly command: GatewayCliCommand
  readonly envFile?: string
}

export class GatewayCliError extends Error {
  constructor(message: string, readonly code = 'config_invalid') {
    super(message)
    this.name = 'GatewayCliError'
  }
}

/** Parse a deliberately small CLI surface; unknown flags fail closed. */
export function parseGatewayCliArgs(argv: readonly string[]): ParsedGatewayCli {
  let command: GatewayCliCommand = 'run'
  let envFile: string | undefined
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--version') command = 'version'
    else if (arg === '--check-config') command = 'check-config'
    else if (arg === '--status-json') command = 'status-json'
    else if (arg === '--doctor-json') command = 'doctor-json'
    else if (arg === '--help' || arg === '-h') command = 'help'
    else if (arg === '--env-file') {
      const value = argv[index + 1]
      if (value === undefined || value.trim() === '') throw new GatewayCliError('--env-file requires a path')
      envFile = value.trim()
      index += 1
    } else {
      throw new GatewayCliError(`unknown argument: ${arg}`)
    }
  }
  return { command, ...(envFile === undefined ? {} : { envFile }) }
}

export interface HeadlessConfigResult {
  readonly ok: true
  readonly config: SheGatewayConfig
  readonly envFile?: string
  readonly summary: Record<string, unknown>
}

/** Validate connector config without opening transport or mutating state. */
export async function checkGatewayConfig(
  env: Record<string, string | undefined> = process.env,
  envFile?: string,
): Promise<HeadlessConfigResult> {
  const resolved = await resolveConnectorEnvironment(env, envFile)
  const config = loadSheGatewayConfig(resolved.env)
  return {
    ok: true,
    config,
    ...(resolved.envFile === undefined ? {} : { envFile: resolved.envFile }),
    summary: safeGatewayConfigSummary(config, resolved.envFile),
  }
}

export interface DoctorCheck {
  readonly id: string
  readonly status: 'ok' | 'warn' | 'error'
  readonly message: string
  readonly code?: string
}

export interface DoctorResult {
  readonly ok: boolean
  readonly checks: readonly DoctorCheck[]
  readonly config?: Record<string, unknown>
}

async function checkPath(id: string, path: string, kind: 'socket' | 'token'): Promise<DoctorCheck> {
  try {
    const info = await stat(path)
    if (kind === 'socket' && !info.isSocket()) {
      return { id, status: 'error', code: 'she_socket_unavailable', message: 'path exists but is not a Unix socket' }
    }
    if (kind === 'token' && (info.mode & 0o077) !== 0) {
      return { id, status: 'error', code: 'she_token_file_insecure', message: 'token file is readable by group or others' }
    }
    return { id, status: 'ok', message: kind === 'socket' ? 'SHE socket exists' : 'SHE token file permissions are safe' }
  } catch (error) {
    const missing = typeof error === 'object' && error !== null && (error as NodeJS.ErrnoException).code === 'ENOENT'
    if (kind === 'token' && missing) return { id, status: 'ok', message: 'token file not present; anonymous socket auth will be used' }
    return {
      id,
      status: 'error',
      code: kind === 'socket' ? 'she_socket_unavailable' : 'she_token_file_unavailable',
      message: error instanceof Error ? error.message : String(error),
    }
  }
}

function errorOf(error: unknown): { code: string; message: string } {
  const record = typeof error === 'object' && error !== null ? error as { code?: unknown; message?: unknown } : undefined
  return {
    code: typeof record?.code === 'string' ? record.code : 'internal',
    message: typeof record?.message === 'string'
      ? record.message
      : error instanceof Error ? error.message : String(error),
  }
}

/**
 * Probe the connector's loopback status endpoint.
 *
 * /status is used (not /health) because liveness must not imply readiness.
 */
export async function queryConnectorStatus(port: number): Promise<unknown> {
  let response: Response
  try {
    response = await fetch(`http://127.0.0.1:${String(port)}/status`, {
      signal: AbortSignal.timeout(3_000),
      redirect: 'error',
      headers: { accept: 'application/json' },
    })
  } catch (error) {
    throw new GatewayCliError(
      `status endpoint is unavailable on 127.0.0.1:${String(port)}: ${error instanceof Error ? error.message : String(error)}`,
      'status_endpoint_unavailable',
    )
  }
  const text = await response.text()
  let payload: unknown
  try { payload = JSON.parse(text) as unknown } catch { payload = { ok: false, error: { code: 'invalid_status_response', message: text.slice(0, 500) } } }
  if (!response.ok) {
    throw new GatewayCliError(`status endpoint returned HTTP ${String(response.status)}`, 'status_unavailable')
  }
  return payload
}

/** Read-only headless doctor output. Does not print secret values. */
export async function doctorGateway(
  env: Record<string, string | undefined> = process.env,
  envFile?: string,
): Promise<DoctorResult> {
  const checks: DoctorCheck[] = []
  let checked: HeadlessConfigResult
  try {
    checked = await checkGatewayConfig(env, envFile)
    checks.push({ id: 'config', status: 'ok', message: 'configuration parsed' })
  } catch (error) {
    const info = errorOf(error)
    checks.push({ id: 'config', status: 'error', code: info.code, message: info.message })
    return { ok: false, checks }
  }
  checks.push(await checkPath('she_socket', checked.config.she.socketPath, 'socket'))
  checks.push(await checkPath('she_token', checked.config.she.tokenFile, 'token'))
  if (checked.config.healthPort === undefined) {
    checks.push({ id: 'status_endpoint', status: 'warn', code: 'status_endpoint_not_enabled', message: 'FEISHU4DSH_HEALTH_PORT is not configured' })
  } else {
    try {
      const status = await queryConnectorStatus(checked.config.healthPort) as { ok?: unknown }
      checks.push({
        id: 'status_endpoint',
        status: status.ok === true ? 'ok' : 'warn',
        ...(status.ok === true ? {} : { code: 'connector_not_ready' }),
        message: status.ok === true ? 'connector reports ready' : 'connector status endpoint reached but reports not ready',
      })
    } catch (error) {
      const info = errorOf(error)
      checks.push({ id: 'status_endpoint', status: 'warn', code: info.code, message: info.message })
    }
  }
  return {
    ok: checks.every(check => check.status !== 'error'),
    checks,
    config: checked.summary,
  }
}
