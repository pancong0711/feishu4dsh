/**
 * Environment configuration for the standalone SHE gateway.
 *
 * This is intentionally separate from the dsh plugin's schemastery config:
 * the standalone process has exactly one backend (`she`) and never mounts a
 * dsh bridge. Credentials stay in this process; SHE only sees a Unix socket
 * and optional bearer token.
 * @module feishu4dsh/gateway/config
 */

import { dirname, isAbsolute, join } from 'node:path'
import {
  resolveSheCursorFile,
  resolveSheIntegrationConfig,
  type SheIntegrationConfig,
} from '../integrations/she/config.js'
import {
  ConnectorEnvFileError,
  loadConnectorEnvFile,
  parseConnectorEnvFile,
  resolveConnectorEnvironmentAt,
  type ResolvedConnectorEnvironment,
} from '../platforms/env-file.js'
import type { FeishuTransportConfig } from '../adapter.js'
import type { Locale } from '../strings.js'
import type { TaskProgressMode } from '../integrations/she/task-fold.js'
import type { WorkerTaskDisplay } from '../integrations/she/runtime.js'
import {
  DEFAULT_INBOUND_ATTACHMENT_COUNT,
  DEFAULT_INBOUND_ATTACHMENT_LIMITS,
  DEFAULT_INBOUND_ATTACHMENT_MAX_BYTES,
  DEFAULT_INBOUND_ATTACHMENT_TOTAL_BYTES,
  type InboundAttachmentLimits,
} from '../attachments.js'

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
  /** Stable connector-instance id used by SHE routing and multi-App isolation. */
  readonly connectorId: string
  /** Human-facing instance label; never a secret. */
  readonly instanceLabel?: string
  readonly feishu: SheGatewayFeishuConfig
  readonly she: SheIntegrationConfig
  readonly cursorFile: string
  /** Durable task-fold state directory (0600 files). */
  readonly taskStateDir: string
  readonly progressMode?: TaskProgressMode
  readonly progressHistoryLimit?: number
  readonly progressThrottleMs?: number
  readonly workerTaskDisplay?: WorkerTaskDisplay
  /** Optional loopback-only HTTP health endpoint. */
  readonly healthPort?: number
  /**
   * Inbound attachment limits for the Feishu SHE backend. Loaded from
   * FEISHU4DSH_MAX_INBOUND_ATTACHMENT_* and defaulted when constructed
   * directly by tests/embedders.
   */
  readonly inboundAttachments?: Partial<InboundAttachmentLimits>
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

function progressModeOf(env: Record<string, string | undefined>): TaskProgressMode {
  const raw = valueOf(env, 'FEISHU4DSH_PROGRESS_MODE') ?? 'collapse'
  if (raw === 'collapse' || raw === 'compact' || raw === 'verbose') return raw
  throw new SheGatewayConfigError('FEISHU4DSH_PROGRESS_MODE must be collapse, compact or verbose')
}

function workerTaskDisplayOf(env: Record<string, string | undefined>): WorkerTaskDisplay {
  const raw = valueOf(env, 'FEISHU4DSH_WORKER_TASK_DISPLAY') ?? 'summary-only'
  if (raw === 'summary-only' || raw === 'visible') return raw
  throw new SheGatewayConfigError('FEISHU4DSH_WORKER_TASK_DISPLAY must be summary-only or visible')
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
    ...(valueOf(env, 'SHE_APPROVAL_ACTOR_SECRET_FILE') === undefined
      ? {}
      : { approvalActorSecretFile: valueOf(env, 'SHE_APPROVAL_ACTOR_SECRET_FILE') as string }),
  })
  const healthPort = valueOf(env, 'FEISHU4DSH_HEALTH_PORT') === undefined
    ? undefined
    : positiveInteger(env, 'FEISHU4DSH_HEALTH_PORT', 9090, 1)
  const cursorFile = resolveSheCursorFile(valueOf(env, 'SHE_CURSOR_FILE'))
  const taskStateDirRaw = valueOf(env, 'FEISHU4DSH_TASK_STATE_DIR')
  if (taskStateDirRaw !== undefined && !isAbsolute(taskStateDirRaw)) {
    throw new SheGatewayConfigError('FEISHU4DSH_TASK_STATE_DIR must be an absolute path')
  }
  const taskStateDir = taskStateDirRaw ?? join(dirname(cursorFile), 'tasks')
  const progressHistoryLimit = positiveInteger(env, 'FEISHU4DSH_PROGRESS_HISTORY_LIMIT', 50, 1)
  const progressThrottleMs = positiveInteger(env, 'FEISHU4DSH_PROGRESS_THROTTLE_MS', 500, 0)
  const connectorId = valueOf(env, 'FEISHU4DSH_CONNECTOR_ID') ?? 'feishu4dsh'
  const instanceLabel = valueOf(env, 'FEISHU4DSH_INSTANCE_LABEL')
  const inboundAttachments: InboundAttachmentLimits = {
    maxBytes: positiveInteger(
      env,
      'FEISHU4DSH_MAX_INBOUND_ATTACHMENT_BYTES',
      DEFAULT_INBOUND_ATTACHMENT_MAX_BYTES,
      1,
    ),
    maxTotalBytes: positiveInteger(
      env,
      'FEISHU4DSH_MAX_INBOUND_ATTACHMENT_TOTAL_BYTES',
      DEFAULT_INBOUND_ATTACHMENT_TOTAL_BYTES,
      1,
    ),
    maxCount: positiveInteger(
      env,
      'FEISHU4DSH_MAX_INBOUND_ATTACHMENTS',
      DEFAULT_INBOUND_ATTACHMENT_COUNT,
      1,
    ),
  }
  return {
    backend: 'she',
    connectorId,
    ...(instanceLabel === undefined ? {} : { instanceLabel }),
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
    cursorFile,
    taskStateDir,
    progressMode: progressModeOf(env),
    progressHistoryLimit,
    progressThrottleMs,
    workerTaskDisplay: workerTaskDisplayOf(env),
    ...(healthPort === undefined ? {} : { healthPort }),
    inboundAttachments,
  }
}

/** Resolve inbound attachment limits, keeping hand-built configs compatible. */
export function resolveInboundAttachmentLimits(
  config: Pick<SheGatewayConfig, 'inboundAttachments'>,
): InboundAttachmentLimits {
  return {
    maxBytes: config.inboundAttachments?.maxBytes ?? DEFAULT_INBOUND_ATTACHMENT_LIMITS.maxBytes,
    maxTotalBytes: config.inboundAttachments?.maxTotalBytes ?? DEFAULT_INBOUND_ATTACHMENT_LIMITS.maxTotalBytes,
    maxCount: config.inboundAttachments?.maxCount ?? DEFAULT_INBOUND_ATTACHMENT_LIMITS.maxCount,
  }
}


/** Parse dotenv-style key/value content without interpolation or side effects. */
export function parseGatewayEnvFile(text: string): Record<string, string> {
  return parseConnectorEnvFile(text)
}

/** Load an explicitly selected connector env file. */
export async function loadGatewayEnvFile(path: string): Promise<Record<string, string>> {
  try {
    return await loadConnectorEnvFile(path)
  } catch (error) {
    if (error instanceof ConnectorEnvFileError) {
      throw new SheGatewayConfigError(error.message, error.code)
    }
    throw error
  }
}

export type { ResolvedConnectorEnvironment }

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
  try {
    return await resolveConnectorEnvironmentAt(inputEnv, envFile, 'FEISHU4DSH_ENV_FILE')
  } catch (error) {
    if (error instanceof ConnectorEnvFileError) {
      throw new SheGatewayConfigError(error.message, error.code)
    }
    throw error
  }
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
    connectorId: config.connectorId,
    ...(config.instanceLabel === undefined ? {} : { instanceLabel: config.instanceLabel }),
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
      approvalActorSecretConfigured: config.she.approvalActorSecretFile !== undefined,
    },
    progressMode: config.progressMode ?? 'collapse',
    progressHistoryLimit: config.progressHistoryLimit ?? 50,
    progressThrottleMs: config.progressThrottleMs ?? 500,
    inboundAttachments: resolveInboundAttachmentLimits(config),
    taskStateDir: config.taskStateDir,
    healthPort: config.healthPort ?? null,
  }
}
