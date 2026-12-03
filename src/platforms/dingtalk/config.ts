/**
 * Environment configuration for the standalone DingTalk → SHE connector.
 *
 * Credentials stay in this process and are never written into SHE state or
 * returned by status APIs. SHE connection settings reuse the same resolver as
 * the Feishu connector so reconnect/auth/protocol semantics cannot drift.
 * @module feishu4dsh/platforms/dingtalk/config
 */

import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import {
  resolveSheIntegrationConfig,
  type SheIntegrationConfig,
} from '../../integrations/she/config.js'

export interface DingTalkGatewayConfig {
  readonly connector: 'dingtalk4dsh'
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
}

export class DingTalkConfigError extends Error {
  readonly code = 'invalid_request'

  constructor(message: string) {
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
  return {
    connector: 'dingtalk4dsh',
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
    cursorFile: cursorFileOf(env),
  }
}
