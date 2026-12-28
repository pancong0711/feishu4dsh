/**
 * Environment configuration for the standalone DingTalk → SHE connector.
 *
 * Credentials stay in this process and are never written into SHE state or
 * returned by status APIs. SHE connection settings reuse the same resolver as
 * the Feishu connector so reconnect/auth/protocol semantics cannot drift.
 * @module feishu4dsh/platforms/dingtalk/config
 */

import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import {
  resolveSheIntegrationConfig,
  type SheIntegrationConfig,
} from '../../integrations/she/config.js'
import {
  ConnectorEnvFileError,
  resolveConnectorEnvironmentAt,
  type ResolvedConnectorEnvironment,
} from '../env-file.js'
import type { TaskProgressMode } from '../../integrations/she/task-fold.js'
import {
  DEFAULT_DINGTALK_CARD_MAX_CONTENT_CHARS,
  DEFAULT_DINGTALK_CARD_STREAM_INTERVAL_MS,
  DEFAULT_DINGTALK_CARD_TEMPLATE_ID,
} from './card-render.js'
import type { DingTalkCardMode } from './types.js'
import type { WorkerTaskDisplay } from '../../integrations/she/runtime.js'
import {
  DEFAULT_INBOUND_ATTACHMENT_COUNT,
  DEFAULT_INBOUND_ATTACHMENT_LIMITS,
  DEFAULT_INBOUND_ATTACHMENT_MAX_BYTES,
  DEFAULT_INBOUND_ATTACHMENT_TOTAL_BYTES,
  type InboundAttachmentLimits,
} from '../../attachments.js'

export interface DingTalkGatewayConfig {
  readonly connector: 'dingtalk4dsh'
  /** Stable connector-instance id used by SHE routing and multi-App isolation. */
  readonly connectorId: string
  /** Human-facing instance label; never a secret. */
  readonly instanceLabel?: string
  readonly dingtalk: {
    readonly clientId: string
    readonly clientSecret: string
    readonly robotCode?: string
    readonly requireMention: boolean
    readonly senderAllowlist: readonly string[]
    readonly conversationAllowlist: readonly string[]
    readonly healthPort?: number
  }
  readonly she: SheIntegrationConfig
  readonly cursorFile: string
  readonly taskStateDir: string
  readonly progressMode?: TaskProgressMode
  readonly progressHistoryLimit?: number
  readonly progressThrottleMs?: number
  readonly progressMaxSummaries?: number
  readonly workerTaskDisplay?: WorkerTaskDisplay
  /** Native AI Card mode; `auto` falls back to text when the API is unavailable. */
  readonly cardMode?: DingTalkCardMode
  readonly cardTemplateId?: string
  readonly cardMaxContentChars?: number
  readonly cardStreamIntervalMs?: number
  /** Durable inbound spool directory; defaults beside the cursor file. */
  readonly inboundSpoolDir?: string
  /** Conservative sessionWebhook TTL in milliseconds. */
  readonly webhookTtlMs?: number
  readonly maxTextChars?: number
  readonly sendMaxAttempts?: number
  readonly sendRetryBaseMs?: number
  readonly sendMinIntervalMs?: number
  readonly allowedWebhookHosts?: readonly string[]
  /** Host suffixes trusted for DingTalk-issued inbound download URLs. */
  readonly allowedDownloadHosts?: readonly string[]
  /** Inbound attachment limits for DingTalk → SHE/DSH delivery. */
  readonly inboundAttachments?: Partial<InboundAttachmentLimits>
}

export class DingTalkConfigError extends Error {
  constructor(
    message: string,
    readonly code: 'invalid_request' | 'config_file_insecure' | 'config_invalid' = 'invalid_request',
  ) {
    super(message)
    this.name = 'DingTalkConfigError'
  }
}

function valueOf(env: Record<string, string | undefined>, key: string): string | undefined {
  const value = env[key]?.trim()
  return value === undefined || value === '' ? undefined : value
}

function listOf(env: Record<string, string | undefined>, key: string): string[] {
  return (valueOf(env, key) ?? '').split(',').map(value => value.trim()).filter(value => value !== '')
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
  throw new DingTalkConfigError(`${key} must be a boolean`)
}

function positiveInteger(
  env: Record<string, string | undefined>,
  key: string,
  minimum: number,
): number | undefined {
  const raw = valueOf(env, key)
  if (raw === undefined) return undefined
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new DingTalkConfigError(`${key} must be an integer >= ${String(minimum)}`)
  }
  return value
}

/** Durable event cursor owned by the DingTalk connector. */
export function defaultDingTalkCursorFile(
  env: { readonly HOME?: string; readonly XDG_STATE_HOME?: string } = process.env,
): string {
  const stateDir = env.XDG_STATE_HOME?.trim()
  if (stateDir !== undefined && stateDir !== '') {
    return join(stateDir, 'dingtalk4dsh', 'she-events.cursor')
  }
  return join(env.HOME?.trim() || homedir(), '.local', 'state', 'dingtalk4dsh', 'she-events.cursor')
}

function progressModeOf(env: Record<string, string | undefined>): TaskProgressMode {
  const raw = valueOf(env, 'DINGTALK4DSH_PROGRESS_MODE') ?? 'collapse'
  if (raw === 'collapse' || raw === 'compact' || raw === 'verbose') return raw
  throw new DingTalkConfigError('DINGTALK4DSH_PROGRESS_MODE must be collapse, compact or verbose')
}

function cardModeOf(env: Record<string, string | undefined>): DingTalkCardMode {
  const raw = valueOf(env, 'DINGTALK4DSH_CARD_MODE')?.toLowerCase() ?? 'auto'
  if (raw === 'auto' || raw === 'off') return raw
  throw new DingTalkConfigError('DINGTALK4DSH_CARD_MODE must be auto or off')
}

function workerTaskDisplayOf(env: Record<string, string | undefined>): WorkerTaskDisplay {
  const raw = valueOf(env, 'DINGTALK4DSH_WORKER_TASK_DISPLAY') ?? 'summary-only'
  if (raw === 'summary-only' || raw === 'visible') return raw
  throw new DingTalkConfigError('DINGTALK4DSH_WORKER_TASK_DISPLAY must be summary-only or visible')
}

function absolutePathOf(env: Record<string, string | undefined>, key: string): string | undefined {
  const value = valueOf(env, key)
  if (value === undefined) return undefined
  if (!isAbsolute(value)) throw new DingTalkConfigError(`${key} must be an absolute path`)
  return value
}

function cursorFileOf(env: Record<string, string | undefined>): string {
  const value = valueOf(env, 'DINGTALK_SHE_CURSOR_FILE')
  const path = value === undefined ? defaultDingTalkCursorFile(env) : value
  if (!isAbsolute(path)) throw new DingTalkConfigError('DINGTALK_SHE_CURSOR_FILE must be an absolute path')
  return path
}

/**
 * Resolve one standalone DingTalk connector configuration.
 *
 * Required: DINGTALK_CLIENT_ID / DINGTALK_CLIENT_SECRET.
 * SHE socket/token settings are shared with the Feishu connector contract.
 */
export function loadDingTalkGatewayConfig(
  env: Record<string, string | undefined> = process.env,
): DingTalkGatewayConfig {
  const clientId = valueOf(env, 'DINGTALK_CLIENT_ID')
  const clientSecret = valueOf(env, 'DINGTALK_CLIENT_SECRET')
  if (clientId === undefined || clientSecret === undefined) {
    throw new DingTalkConfigError('DINGTALK_CLIENT_ID and DINGTALK_CLIENT_SECRET are required')
  }
  const she = resolveSheIntegrationConfig({
    enabled: true,
    ...(valueOf(env, 'SHE_CONTROL_SOCKET') === undefined ? {} : { socketPath: valueOf(env, 'SHE_CONTROL_SOCKET') as string }),
    ...(valueOf(env, 'SHE_TOKEN_FILE') === undefined ? {} : { tokenFile: valueOf(env, 'SHE_TOKEN_FILE') as string }),
    timeoutMs: positiveInteger(env, 'SHE_TIMEOUT_MS', 1) ?? 30_000,
  }, env)
  const healthPort = positiveInteger(env, 'DINGTALK_HEALTH_PORT', 1)
  const robotCode = valueOf(env, 'DINGTALK_ROBOT_CODE')
  const cursorFile = cursorFileOf(env)
  const taskStateDir = absolutePathOf(env, 'DINGTALK4DSH_TASK_STATE_DIR') ?? join(dirname(cursorFile), 'tasks')
  const inboundSpoolDir = absolutePathOf(env, 'DINGTALK4DSH_INBOUND_SPOOL_DIR') ?? join(dirname(cursorFile), 'inbox')
  const progressHistoryLimit = positiveInteger(env, 'DINGTALK4DSH_PROGRESS_HISTORY_LIMIT', 1) ?? 50
  const progressThrottleMs = positiveInteger(env, 'DINGTALK4DSH_PROGRESS_THROTTLE_MS', 0) ?? 2_000
  const progressMaxSummaries = positiveInteger(env, 'DINGTALK4DSH_PROGRESS_MAX_SUMMARIES', 1) ?? 6
  const cardTemplateId = valueOf(env, 'DINGTALK4DSH_CARD_TEMPLATE_ID') ?? DEFAULT_DINGTALK_CARD_TEMPLATE_ID
  const cardMaxContentChars = positiveInteger(env, 'DINGTALK4DSH_CARD_MAX_CONTENT_CHARS', 200)
    ?? DEFAULT_DINGTALK_CARD_MAX_CONTENT_CHARS
  const cardStreamIntervalMs = positiveInteger(env, 'DINGTALK4DSH_CARD_STREAM_INTERVAL_MS', 200)
    ?? DEFAULT_DINGTALK_CARD_STREAM_INTERVAL_MS
  const webhookTtlMs = positiveInteger(env, 'DINGTALK_SESSION_WEBHOOK_TTL_MS', 1) ?? 90 * 60 * 1_000
  const maxTextChars = positiveInteger(env, 'DINGTALK4DSH_MAX_TEXT_CHARS', 1) ?? 3_000
  const sendMaxAttempts = positiveInteger(env, 'DINGTALK4DSH_SEND_MAX_ATTEMPTS', 1) ?? 3
  const sendRetryBaseMs = positiveInteger(env, 'DINGTALK4DSH_SEND_RETRY_BASE_MS', 0) ?? 250
  const sendMinIntervalMs = positiveInteger(env, 'DINGTALK4DSH_SEND_MIN_INTERVAL_MS', 0) ?? 100
  const allowedWebhookHosts = listOf(env, 'DINGTALK_ALLOWED_WEBHOOK_HOSTS')
  const allowedDownloadHosts = listOf(env, 'DINGTALK_ALLOWED_DOWNLOAD_HOSTS')
  const inboundAttachments: InboundAttachmentLimits = {
    maxBytes: positiveInteger(env, 'DINGTALK4DSH_MAX_INBOUND_ATTACHMENT_BYTES', 1)
      ?? DEFAULT_INBOUND_ATTACHMENT_MAX_BYTES,
    maxTotalBytes: positiveInteger(env, 'DINGTALK4DSH_MAX_INBOUND_ATTACHMENT_TOTAL_BYTES', 1)
      ?? DEFAULT_INBOUND_ATTACHMENT_TOTAL_BYTES,
    maxCount: positiveInteger(env, 'DINGTALK4DSH_MAX_INBOUND_ATTACHMENTS', 1)
      ?? DEFAULT_INBOUND_ATTACHMENT_COUNT,
  }
  return {
    connector: 'dingtalk4dsh',
    connectorId: valueOf(env, 'DINGTALK_CONNECTOR_ID') ?? 'dingtalk4dsh',
    ...(valueOf(env, 'DINGTALK_INSTANCE_LABEL') === undefined ? {} : { instanceLabel: valueOf(env, 'DINGTALK_INSTANCE_LABEL') as string }),
    dingtalk: {
      clientId,
      clientSecret,
      ...(robotCode === undefined ? {} : { robotCode }),
      requireMention: booleanOf(env, 'DINGTALK_REQUIRE_MENTION', true),
      senderAllowlist: listOf(env, 'DINGTALK_ALLOWED_SENDER_IDS'),
      conversationAllowlist: listOf(env, 'DINGTALK_ALLOWED_CONVERSATION_IDS'),
      ...(healthPort === undefined ? {} : { healthPort }),
    },
    she,
    cursorFile,
    taskStateDir,
    inboundSpoolDir,
    webhookTtlMs,
    maxTextChars,
    sendMaxAttempts,
    sendRetryBaseMs,
    sendMinIntervalMs,
    ...(allowedWebhookHosts.length === 0 ? {} : { allowedWebhookHosts }),
    ...(allowedDownloadHosts.length === 0 ? {} : { allowedDownloadHosts }),
    inboundAttachments,
    progressMode: progressModeOf(env),
    progressHistoryLimit,
    progressThrottleMs,
    progressMaxSummaries,
    workerTaskDisplay: workerTaskDisplayOf(env),
    cardMode: cardModeOf(env),
    cardTemplateId,
    cardMaxContentChars,
    cardStreamIntervalMs,
  }
}


/** Resolve DingTalk inbound attachment limits with shared defaults. */
export function resolveDingTalkInboundAttachmentLimits(
  config: Pick<DingTalkGatewayConfig, 'inboundAttachments'>,
): InboundAttachmentLimits {
  return {
    maxBytes: config.inboundAttachments?.maxBytes ?? DEFAULT_INBOUND_ATTACHMENT_LIMITS.maxBytes,
    maxTotalBytes: config.inboundAttachments?.maxTotalBytes ?? DEFAULT_INBOUND_ATTACHMENT_LIMITS.maxTotalBytes,
    maxCount: config.inboundAttachments?.maxCount ?? DEFAULT_INBOUND_ATTACHMENT_LIMITS.maxCount,
  }
}

export type { ResolvedConnectorEnvironment }

/** Resolve DINGTALK4DSH_ENV_FILE or an explicit CLI --env-file. */
export async function resolveDingTalkConnectorEnvironment(
  inputEnv: Record<string, string | undefined> = process.env,
  envFile?: string,
): Promise<ResolvedConnectorEnvironment> {
  try {
    return await resolveConnectorEnvironmentAt(inputEnv, envFile, 'DINGTALK4DSH_ENV_FILE')
  } catch (error) {
    if (error instanceof ConnectorEnvFileError) throw new DingTalkConfigError(error.message, error.code)
    throw error
  }
}

function maskId(value: string): string {
  return value.length <= 6 ? '***' : `${value.slice(0, 3)}***${value.slice(-3)}`
}

/** Redacted --check-config summary; never includes secret values. */
export function safeDingTalkConfigSummary(
  config: DingTalkGatewayConfig,
  envFile?: string,
): Record<string, unknown> {
  return {
    schema: 1,
    connector: 'dingtalk4dsh',
    connectorId: config.connectorId,
    ...(config.instanceLabel === undefined ? {} : { instanceLabel: config.instanceLabel }),
    ...(envFile === undefined ? {} : { envFile }),
    dingtalk: {
      clientId: maskId(config.dingtalk.clientId),
      clientSecretConfigured: config.dingtalk.clientSecret !== '',
      robotCodeConfigured: config.dingtalk.robotCode !== undefined,
      requireMention: config.dingtalk.requireMention,
      senderAllowlistCount: config.dingtalk.senderAllowlist.length,
      conversationAllowlistCount: config.dingtalk.conversationAllowlist.length,
      healthPort: config.dingtalk.healthPort ?? null,
    },
    she: {
      socketPath: config.she.socketPath,
      tokenFile: config.she.tokenFile,
      timeoutMs: config.she.timeoutMs,
    },
    cursorFile: config.cursorFile,
    taskStateDir: config.taskStateDir,
    inboundSpoolDir: config.inboundSpoolDir ?? null,
    webhookTtlMs: config.webhookTtlMs ?? 90 * 60 * 1_000,
    maxTextChars: config.maxTextChars ?? 3_000,
    sendMaxAttempts: config.sendMaxAttempts ?? 3,
    sendRetryBaseMs: config.sendRetryBaseMs ?? 250,
    sendMinIntervalMs: config.sendMinIntervalMs ?? 100,
    allowedWebhookHosts: config.allowedWebhookHosts ?? ['oapi.dingtalk.com'],
    allowedDownloadHosts: config.allowedDownloadHosts ?? ['dingtalk.com', 'aliyuncs.com', 'alicdn.com'],
    inboundAttachments: resolveDingTalkInboundAttachmentLimits(config),
    progressMode: config.progressMode ?? 'collapse',
    progressHistoryLimit: config.progressHistoryLimit ?? 50,
    progressThrottleMs: config.progressThrottleMs ?? 2_000,
    progressMaxSummaries: config.progressMaxSummaries ?? 6,
    workerTaskDisplay: config.workerTaskDisplay ?? 'summary-only',
    cardMode: config.cardMode ?? 'auto',
    cardTemplateId: config.cardTemplateId ?? DEFAULT_DINGTALK_CARD_TEMPLATE_ID,
    cardMaxContentChars: config.cardMaxContentChars ?? DEFAULT_DINGTALK_CARD_MAX_CONTENT_CHARS,
    cardStreamIntervalMs: config.cardStreamIntervalMs ?? DEFAULT_DINGTALK_CARD_STREAM_INTERVAL_MS,
  }
}
