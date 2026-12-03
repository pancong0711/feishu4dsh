/**
 * Stable status contract shared by standalone channel connectors.
 *
 * SHE's companion consumes this instead of inferring readiness from process
 * names, profile files or a bare HTTP 2xx. The contract intentionally excludes
 * credentials and platform secrets.
 * @module feishu4dsh/platforms/connector-status
 */

export type ConnectorProcessState = 'starting' | 'running' | 'stopped' | 'failed'

export interface ConnectorStatusError {
  readonly code: string
  readonly message: string
  readonly retryable: boolean
  readonly remediation?: string
}

export interface ConnectorStatusV1 {
  readonly schema: 1
  /** True only when the platform transport and SHE gateway are both usable. */
  readonly ok: boolean
  /** Time this status snapshot was generated. */
  readonly checkedAt: number
  readonly connector: string
  readonly channel: string
  readonly displayName: string
  readonly version: string
  /** Stable connector-instance id; additive field for multi-connector routing. */
  readonly connectorId?: string
  /** Human-facing instance label; never a secret. */
  readonly instanceLabel?: string
  /** Structured identity for new SHE companion consumers. */
  readonly connectorInfo?: {
    readonly id: string
    readonly channel: string
    readonly version: string
    readonly instanceLabel?: string
  }
  readonly process: {
    readonly state: ConnectorProcessState
    readonly pid: number
    readonly startedAt?: number
    readonly lastExitCode: number | null
  }
  readonly transport: {
    readonly connected: boolean
    readonly reconnecting: boolean
    /** Safe display label only; never a secret or bearer value. */
    readonly accountLabel?: string
    readonly botName?: string
    readonly lastInboundAt: number | null
    readonly lastOutboundAt: number | null
    readonly lastError: ConnectorStatusError | null
  }
  /** Generic alias for platform/transport state, for multi-connector consumers. */
  readonly platform?: {
    readonly connected: boolean
    readonly reconnecting: boolean
    readonly accountLabel?: string
    readonly botName?: string
    readonly lastEventAt: number | null
    readonly lastError: ConnectorStatusError | null
  }
  /** Top-level reconnect flag for consumers that do not read transport/platform. */
  readonly reconnecting?: boolean
  readonly she: {
    readonly reachable: boolean
    readonly connected?: boolean
    readonly state: string
    readonly protocolVersion?: string
    readonly serverVersion?: string
    readonly capabilities: readonly string[]
    readonly lastHelloAt?: number
    readonly lastTransitionAt?: number
    readonly lastError: ConnectorStatusError | null
  }
  /** Set when the HTTP status server is alive but initial startup failed. */
  readonly startupFailure?: ConnectorStatusError | null
  /** Capabilities this connector can actually render, not just accept. */
  readonly capabilities: readonly string[]
}

/** Convert unknown errors into a stable, display-safe status error. */
export function statusErrorOf(
  error: unknown,
  fallbackCode: string,
  remediation?: string,
  redact: (text: string) => string = text => text,
): ConnectorStatusError {
  const record = typeof error === 'object' && error !== null
    ? error as { readonly code?: unknown; readonly retryable?: unknown; readonly message?: unknown }
    : undefined
  const code = typeof record?.code === 'string' && record.code !== '' ? record.code : fallbackCode
  const message = typeof record?.message === 'string'
    ? record.message
    : error instanceof Error ? error.message : String(error)
  return {
    code,
    message: redact(message),
    retryable: record?.retryable === true,
    ...(remediation === undefined ? {} : { remediation }),
  }
}
