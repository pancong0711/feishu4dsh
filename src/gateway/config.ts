/**
 * Environment configuration for the standalone SHE gateway.
 *
 * This is intentionally separate from the dsh plugin's schemastery config:
 * the standalone process has exactly one backend (`she`) and never mounts a
 * dsh bridge. Credentials stay in this process; SHE only sees a Unix socket
 * and optional bearer token.
 * @module feishu4dsh/gateway/config
 */

import { readFile, stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import {
  resolveSheCursorFile,
  resolveSheIntegrationConfig,
  type SheIntegrationConfig,
} from '../integrations/she/config.js'
import type { FeishuTransportConfig } from '../adapter.js'
import type { Locale } from '../strings.js'

/** Resolved platform settings used by channel-core. */
export interface SheGatewayFeishuConfig extends FeishuTransportConfig {
  readonly senderAllowlist: readonly string[]
  readonly groupAllowlist: readonly string[]
  readonly approvers: readonly string[]
  readonly locale: Locale
  readonly maxSendFileBytes: number
  readonly approvalTimeoutMs: number
}

/** Fully resolved standalone gateway config. */
export interface SheGatewayConfig {
  readonly backend: 'she'
  readonly feishu: SheGatewayFeishuConfig
  readonly she: SheIntegrationConfig
  readonly cursorFile: string
  /** Optional loopback-only HTTP health endpoint. */
  readonly healthPort?: number
}

export type SheGatewayConfigErrorCode =
  | 'config_invalid'
  | 'config_secret_missing'
  | 'config_file_insecure'
  | 'invalid_request'

export class SheGatewayConfigError extends Error {
  constructor(message: string, readonly code: SheGatewayConfigErrorCode = 'config_invalid') {
    super(message)
    this.name = 'SheGatewayConfigError'
  }
}

function valueOf(env: Record<string, string | undefined>, key: string): string | undefined {
  const value = env[key]?.trim()
  return value === undefined || value === '' ? undefined : value
}

function listOf(env: Record<string, string | undefined>, key: string): string[] {
  return (valueOf(env, key) ?? '').split(',').map(value => value.trim()).filter(value => value !== '')
}

function positiveInteger(
  env: Record<string, string | undefined>,
  key: string,
  fallback: number,
  minimum: number,
): number {
  const raw = valueOf(env, key)
  if (raw === undefined) return fallback
  const number = Number(raw)
  if (!Number.isSafeInteger(number) || number < minimum) {
    throw new SheGatewayConfigError(`${key} must be an integer >= ${String(minimum)}`)
  }
  return number
}

function booleanOf(
  env: Record<string, string | undefined>,
  key: string,
  fallback: boolean,
): boolean {
  const raw = valueOf(env, key)?.toLowerCase()
  if (raw === undefined) return fallback
  if (['1', 'true', 'yes', 'on'].includes(raw)) return true
  if (['0', 'false', 'no', 'off'].includes(raw)) return false
  throw new SheGatewayConfigError(`${key} must be a boolean`)
}

function localeOf(env: Record<string, string | undefined>): Locale {
  const raw = valueOf(env, 'FEISHU4DSH_LOCALE') ?? 'auto'
  if (raw === 'auto') return (env.LANG ?? env.LC_ALL ?? '').toLowerCase().startsWith('zh') ? 'zh-CN' : 'en-US'
  if (raw === 'zh-CN' || raw === 'en-US') return raw
  throw new SheGatewayConfigError('FEISHU4DSH_LOCALE must be auto, zh-CN or en-US')
}

/**
 * Resolve standalone gateway config from environment variables.
 *
 * Required: FEISHU_APP_ID / FEISHU_APP_SECRET.
 * Optional: FEISHU_DOMAIN, FEISHU_CONNECTION_MODE, FEISHU_WEBHOOK_PORT,
 * FEISHU_REQUIRE_MENTION, allowlists, SHE_* paths and health port.
 */
export function loadSheGatewayConfig(
  env: Record<string, string | undefined> = process.env,
): SheGatewayConfig {
  const backend = valueOf(env, 'FEISHU4DSH_BACKEND') ?? 'she'
  if (backend !== 'she') {
    throw new SheGatewayConfigError(
      `standalone gateway supports backend=she only; use the dsh plugin for backend=dsh (got ${backend})`,
      'config_invalid',
    )
  }
  const appId = valueOf(env, 'FEISHU_APP_ID')
  const appSecret = valueOf(env, 'FEISHU_APP_SECRET')
  if (appId === undefined || appSecret === undefined) {
    throw new SheGatewayConfigError('FEISHU_APP_ID and FEISHU_APP_SECRET are required', 'config_secret_missing')
  }
  const domain = valueOf(env, 'FEISHU_DOMAIN') ?? 'feishu'
  if (domain !== 'feishu' && domain !== 'lark') {
    throw new SheGatewayConfigError('FEISHU_DOMAIN must be feishu or lark')
  }
  const connectionMode = valueOf(env, 'FEISHU_CONNECTION_MODE') ?? 'websocket'
  if (connectionMode !== 'websocket' && connectionMode !== 'webhook') {
    throw new SheGatewayConfigError('FEISHU_CONNECTION_MODE must be websocket or webhook')
  }
  const she = resolveSheIntegrationConfig({
    enabled: true,
    ...(valueOf(env, 'SHE_CONTROL_SOCKET') === undefined ? {} : { socketPath: valueOf(env, 'SHE_CONTROL_SOCKET') as string }),
    ...(valueOf(env, 'SHE_TOKEN_FILE') === undefined ? {} : { tokenFile: valueOf(env, 'SHE_TOKEN_FILE') as string }),
    timeoutMs: positiveInteger(env, 'SHE_TIMEOUT_MS', 30_000, 1),
  })
  const healthPort = valueOf(env, 'FEISHU4DSH_HEALTH_PORT') === undefined
    ? undefined
    : positiveInteger(env, 'FEISHU4DSH_HEALTH_PORT', 9090, 1)
  return {
    backend: 'she',
    feishu: {
      appId,
      appSecret,
      domain,
      connectionMode,
      ...(valueOf(env, 'FEISHU_VERIFICATION_TOKEN') === undefined ? {} : { verificationToken: valueOf(env, 'FEISHU_VERIFICATION_TOKEN') as string }),
      ...(valueOf(env, 'FEISHU_ENCRYPT_KEY') === undefined ? {} : { encryptKey: valueOf(env, 'FEISHU_ENCRYPT_KEY') as string }),
      webhookPort: positiveInteger(env, 'FEISHU_WEBHOOK_PORT', 3081, 1),
      requireMention: booleanOf(env, 'FEISHU_REQUIRE_MENTION', true),
      senderAllowlist: listOf(env, 'FEISHU_ALLOWED_OPEN_IDS'),
      groupAllowlist: listOf(env, 'FEISHU_ALLOWED_CHAT_IDS'),
      approvers: listOf(env, 'FEISHU_APPROVERS'),
      locale: localeOf(env),
      maxSendFileBytes: positiveInteger(env, 'FEISHU4DSH_MAX_SEND_FILE_BYTES', 20 * 1024 * 1024, 1),
      approvalTimeoutMs: positiveInteger(env, 'FEISHU4DSH_APPROVAL_TIMEOUT_MS', 300_000, 10_000),
    },
    she,
    cursorFile: resolveSheCursorFile(valueOf(env, 'SHE_CURSOR_FILE')),
    ...(healthPort === undefined ? {} : { healthPort }),
  }
}


/** Parse dotenv-style key/value content without interpolation or side effects. */
export function parseGatewayEnvFile(text: string): Record<string, string> {
  const result: Record<string, string> = {}
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '' || line.startsWith('#')) continue
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line)
    if (match === null) continue
    const name = match[1]
    if (name === undefined) continue
    let value = match[2]?.trim() ?? ''
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
    }
    result[name] = value
  }
  return result
}

/**
 * Load an explicitly selected connector env file.
 *
 * The file is read only by the connector process. Companion passes a path and
 * never receives the parsed secret values from this API.
 */
export async function loadGatewayEnvFile(path: string): Promise<Record<string, string>> {
  if (!isAbsolute(path)) throw new SheGatewayConfigError('FEISHU4DSH_ENV_FILE must be an absolute path')
  let info
  try {
    info = await stat(path)
  } catch (error) {
    throw new SheGatewayConfigError(
      `connector env file is unavailable: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (!info.isFile()) throw new SheGatewayConfigError('connector env file must be a regular file')
  if ((info.mode & 0o077) !== 0) {
    throw new SheGatewayConfigError('connector env file must not be readable by group or others', 'config_file_insecure')
  }
  try {
    return parseGatewayEnvFile(await readFile(path, 'utf8'))
  } catch (error) {
    throw new SheGatewayConfigError(
      `connector env file could not be read: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

export interface ResolvedConnectorEnvironment {
  readonly env: Record<string, string | undefined>
  readonly envFile?: string
}

/**
 * Merge an explicit env file over process environment.
 *
 * Selection precedence: argument > FEISHU4DSH_ENV_FILE > process.env only.
 * File values win over inherited process values so companion can pass one
 * deterministic config snapshot without shell sourcing.
 */
export async function resolveConnectorEnvironment(
  inputEnv: Record<string, string | undefined> = process.env,
  envFile?: string,
): Promise<ResolvedConnectorEnvironment> {
  const selected = envFile?.trim() || inputEnv.FEISHU4DSH_ENV_FILE?.trim() || ''
  if (selected === '') return { env: inputEnv }
  const fileEnv = await loadGatewayEnvFile(selected)
  return { env: { ...inputEnv, ...fileEnv, FEISHU4DSH_ENV_FILE: selected }, envFile: selected }
}

function maskId(value: string): string {
  return value.length <= 6 ? '***' : `${value.slice(0, 3)}***${value.slice(-3)}`
}

/** Redacted config summary for --check-config and logs. */
export function safeGatewayConfigSummary(
  config: SheGatewayConfig,
  envFile?: string,
): Record<string, unknown> {
  return {
    schema: 1,
    connector: 'feishu4dsh',
    ...(envFile === undefined ? {} : { envFile }),
    feishu: {
      appId: maskId(config.feishu.appId),
      appSecretConfigured: config.feishu.appSecret !== '',
      domain: config.feishu.domain,
      connectionMode: config.feishu.connectionMode,
      requireMention: config.feishu.requireMention ?? true,
      senderAllowlistCount: config.feishu.senderAllowlist.length,
      groupAllowlistCount: config.feishu.groupAllowlist.length,
      approverCount: config.feishu.approvers.length,
      webhookPort: config.feishu.webhookPort ?? null,
    },
    she: {
      socketPath: config.she.socketPath,
      tokenFile: config.she.tokenFile,
      timeoutMs: config.she.timeoutMs,
    },
    healthPort: config.healthPort ?? null,
  }
}
