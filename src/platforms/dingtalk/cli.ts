/**
 * Headless CLI helpers for the standalone DingTalk connector.
 *
 * Mirrors the Feishu gateway diagnostics without requiring a browser or PWA.
 * @module feishu4dsh/platforms/dingtalk/cli
 */

import { stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import {
  loadDingTalkGatewayConfig,
  resolveDingTalkConnectorEnvironment,
  safeDingTalkConfigSummary,
  type DingTalkGatewayConfig,
} from './config.js'

export type DingTalkCliCommand = 'run' | 'version' | 'check-config' | 'status-json' | 'doctor-json' | 'help'

export interface ParsedDingTalkCli {
  readonly command: DingTalkCliCommand
  readonly envFile?: string
}

export class DingTalkCliError extends Error {
  constructor(message: string, readonly code = 'config_invalid') {
    super(message)
    this.name = 'DingTalkCliError'
  }
}

export function parseDingTalkCliArgs(argv: readonly string[]): ParsedDingTalkCli {
  let command: DingTalkCliCommand = 'run'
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
      if (value === undefined || value.trim() === '') throw new DingTalkCliError('--env-file requires a path')
      envFile = value.trim()
      index += 1
    } else {
      throw new DingTalkCliError(`unknown argument: ${arg}`)
    }
  }
  return { command, ...(envFile === undefined ? {} : { envFile }) }
}

export interface CheckedDingTalkConfig {
  readonly config: DingTalkGatewayConfig
  readonly envFile?: string
  readonly summary: Record<string, unknown>
}

export async function checkDingTalkConfig(
  env: Record<string, string | undefined> = process.env,
  envFile?: string,
): Promise<CheckedDingTalkConfig> {
  const resolved = await resolveDingTalkConnectorEnvironment(env, envFile)
  const config = loadDingTalkGatewayConfig(resolved.env)
  return {
    config,
    ...(resolved.envFile === undefined ? {} : { envFile: resolved.envFile }),
    summary: safeDingTalkConfigSummary(config, resolved.envFile),
  }
}

export interface DingTalkDoctorCheck {
  readonly id: string
  readonly status: 'ok' | 'warn' | 'error'
  readonly message: string
  readonly code?: string
}

export interface DingTalkDoctorResult {
  readonly ok: boolean
  readonly checks: readonly DingTalkDoctorCheck[]
  readonly config?: Record<string, unknown>
}

function checkDingTalkSdk(): DingTalkDoctorCheck {
  try {
    createRequire(import.meta.url).resolve('dingtalk-stream')
    return { id: 'dingtalk_sdk', status: 'ok', message: 'dingtalk-stream SDK is installed' }
  } catch {
    return {
      id: 'dingtalk_sdk',
      status: 'error',
      code: 'dingtalk_sdk_missing',
      message: 'dingtalk-stream SDK is not installed; run pnpm install --frozen-lockfile in the connector environment',
    }
  }
}

async function checkPath(id: string, path: string, kind: 'socket' | 'token'): Promise<DingTalkDoctorCheck> {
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

/** Probe the connector's loopback /status endpoint. */
export async function queryDingTalkStatus(port: number): Promise<unknown> {
  let response: Response
  try {
    response = await fetch(`http://127.0.0.1:${String(port)}/status`, {
      signal: AbortSignal.timeout(3_000),
      redirect: 'error',
      headers: { accept: 'application/json' },
    })
  } catch (error) {
    throw new DingTalkCliError(
      `status endpoint is unavailable on 127.0.0.1:${String(port)}: ${error instanceof Error ? error.message : String(error)}`,
      'status_endpoint_unavailable',
    )
  }
  const text = await response.text()
  let payload: unknown
  try { payload = JSON.parse(text) as unknown } catch { payload = { ok: false, error: { code: 'invalid_status_response', message: text.slice(0, 500) } } }
  if (!response.ok) {
    throw new DingTalkCliError(`status endpoint returned HTTP ${String(response.status)}`, 'status_unavailable')
  }
  return payload
}

export async function doctorDingTalkGateway(
  env: Record<string, string | undefined> = process.env,
  envFile?: string,
): Promise<DingTalkDoctorResult> {
  const checks: DingTalkDoctorCheck[] = []
  let checked: CheckedDingTalkConfig
  try {
    checked = await checkDingTalkConfig(env, envFile)
    checks.push({ id: 'config', status: 'ok', message: 'configuration parsed' })
  } catch (error) {
    const code = typeof error === 'object' && error !== null && typeof (error as { code?: unknown }).code === 'string'
      ? (error as { code: string }).code
      : 'internal'
    checks.push({ id: 'config', status: 'error', code, message: error instanceof Error ? error.message : String(error) })
    return { ok: false, checks }
  }
  checks.push(checkDingTalkSdk())
  checks.push(await checkPath('she_socket', checked.config.she.socketPath, 'socket'))
  checks.push(await checkPath('she_token', checked.config.she.tokenFile, 'token'))
  if (checked.config.dingtalk.healthPort === undefined) {
    checks.push({ id: 'status_endpoint', status: 'warn', code: 'status_endpoint_not_enabled', message: 'DINGTALK_HEALTH_PORT is not configured' })
  } else {
    try {
      const status = await queryDingTalkStatus(checked.config.dingtalk.healthPort) as { ok?: unknown }
      checks.push({
        id: 'status_endpoint',
        status: status.ok === true ? 'ok' : 'warn',
        ...(status.ok === true ? {} : { code: 'connector_not_ready' }),
        message: status.ok === true ? 'connector reports ready' : 'connector status endpoint reached but reports not ready',
      })
    } catch (error) {
      const code = typeof error === 'object' && error !== null && typeof (error as { code?: unknown }).code === 'string'
        ? (error as { code: string }).code
        : 'status_endpoint_unavailable'
      checks.push({ id: 'status_endpoint', status: 'warn', code, message: error instanceof Error ? error.message : String(error) })
    }
  }
  return { ok: checks.every(check => check.status !== 'error'), checks, config: checked.summary }
}
