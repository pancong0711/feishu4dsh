/**
 * Public-API adapter for SHE approval actions.
 *
 * This module owns connector-local credential loading (bearer token and HMAC
 * actor secret) while delegating HTTP transport, signed actor headers and
 * response unwrapping to the official `@she/client`. Approval facts still come
 * from SHE; no control-plane internals are imported.
 * @module feishu4dsh/integrations/she/approval-client
 */

import { readFile, stat } from 'node:fs/promises'
import { SheClientError } from '@she/client'
import type { SheErrorCode } from '@she/protocol'
import { createSheClient } from './client.js'
import {
  isSheAnyApprovalView,
  type SheAnyApprovalView,
  type SheApprovalDecision,
} from './approval-types.js'

/** A trusted Feishu actor assertion; ids should be channel-namespaced. */
export interface SheApprovalActor {
  readonly kind: 'user' | 'leader'
  readonly id: string
  readonly grantId?: string
}

export interface ResolveSheApprovalInput {
  readonly decision: SheApprovalDecision
  readonly optionId?: string
  readonly reason?: string
}

export interface CancelSheApprovalInput {
  readonly reason?: string
}

/** Public approval API surface consumed by the runtime. */
export interface SheApprovalActionClient {
  getApproval(approvalId: string, signal?: AbortSignal): Promise<SheAnyApprovalView>
  resolveApproval(
    approvalId: string,
    input: ResolveSheApprovalInput,
    actor: SheApprovalActor,
    signal?: AbortSignal,
  ): Promise<SheAnyApprovalView>
  cancelApproval(
    approvalId: string,
    input: CancelSheApprovalInput,
    actor: SheApprovalActor,
    signal?: AbortSignal,
  ): Promise<SheAnyApprovalView>
}

export type SheApprovalApiErrorCode =
  | SheErrorCode
  | 'transport_error'
  | 'approval_actor_secret_missing'
  | 'approval_actor_secret_insecure'
  | 'invalid_response'

export class SheApprovalApiError extends Error {
  constructor(
    message: string,
    readonly code: SheApprovalApiErrorCode,
    readonly retryable = false,
    readonly details?: Readonly<Record<string, unknown>>,
  ) {
    super(message)
    this.name = 'SheApprovalApiError'
  }
}

export interface SheApprovalClientOptions {
  readonly socketPath: string
  readonly tokenFile: string
  readonly timeoutMs: number
  /** Optional 0600/0400 HMAC secret shared with the SHE control plane. */
  readonly actorSecretFile?: string
}

async function readActorSecret(path: string | undefined): Promise<string | undefined> {
  if (path === undefined) return undefined
  let info
  try {
    info = await stat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new SheApprovalApiError(`approval actor secret file ${path} does not exist`, 'approval_actor_secret_missing')
    }
    throw error
  }
  if (!info.isFile()) {
    throw new SheApprovalApiError(`approval actor secret path ${path} must be a regular file`, 'approval_actor_secret_insecure')
  }
  if ((info.mode & 0o077) !== 0) {
    throw new SheApprovalApiError(
      `approval actor secret file ${path} must not be readable by group/others`,
      'approval_actor_secret_insecure',
    )
  }
  const secret = (await readFile(path, 'utf8')).trim()
  if (secret === '') {
    throw new SheApprovalApiError(`approval actor secret file ${path} is empty`, 'approval_actor_secret_missing')
  }
  return secret
}

function actorAuth(actor: SheApprovalActor, secret: string): {
  readonly actor: { readonly kind: 'user'; readonly id: string }
    | { readonly kind: 'leader'; readonly id: string; readonly grantId: string }
  readonly secret: string
} {
  const id = actor.id.trim()
  if (id === '') throw new SheApprovalApiError('approval actor id must not be empty', 'invalid_request')
  if (actor.kind === 'leader') {
    const grantId = actor.grantId?.trim() ?? ''
    if (grantId === '') {
      throw new SheApprovalApiError('leader approval actor requires a grant id', 'invalid_request')
    }
    return { actor: { kind: 'leader', id, grantId }, secret }
  }
  return { actor: { kind: 'user', id }, secret }
}

function asApprovalError(error: unknown): SheApprovalApiError {
  if (error instanceof SheApprovalApiError) return error
  if (error instanceof SheClientError) {
    return new SheApprovalApiError(error.message, error.code, error.retryable, error.details)
  }
  return new SheApprovalApiError(
    error instanceof Error ? error.message : String(error),
    'internal',
  )
}

function checkedApproval(value: SheAnyApprovalView): SheAnyApprovalView {
  if (!isSheAnyApprovalView(value)) {
    throw new SheApprovalApiError('SHE approval API returned a malformed approval view', 'invalid_response')
  }
  return value
}

/** Convert a Feishu open_id to the namespaced actor id required by SHE. */
export function feishuApprovalActor(openId: string): SheApprovalActor {
  return { kind: 'user', id: `feishu:${openId}` }
}

/**
 * Create the approval action client. The official client and both credential
 * files are loaded per action; this keeps the connector stateless and ensures
 * a missing/insecure actor secret fails closed before any network request.
 */
export function createSheApprovalClient(options: SheApprovalClientOptions): SheApprovalActionClient {
  async function withClient<T>(action: (client: Awaited<ReturnType<typeof createSheClient>>) => Promise<T>): Promise<T> {
    let client
    try {
      client = await createSheClient({
        enabled: true,
        socketPath: options.socketPath,
        tokenFile: options.tokenFile,
        timeoutMs: options.timeoutMs,
      })
      return await action(client)
    } catch (error) {
      throw asApprovalError(error)
    } finally {
      await client?.close().catch(() => undefined)
    }
  }

  async function actionAuth(actor: SheApprovalActor): Promise<ReturnType<typeof actorAuth> | undefined> {
    const secret = await readActorSecret(options.actorSecretFile)
    return secret === undefined ? undefined : actorAuth(actor, secret)
  }

  return {
    async getApproval(approvalId, signal) {
      return checkedApproval(await withClient(client => client.approval(approvalId, signal)))
    },
    async resolveApproval(approvalId, input, actor, signal) {
      const auth = await actionAuth(actor)
      return checkedApproval(await withClient(client =>
        client.resolveApproval(approvalId, input, signal, auth)))
    },
    async cancelApproval(approvalId, input, actor, signal) {
      const auth = await actionAuth(actor)
      return checkedApproval(await withClient(client =>
        client.cancelApproval(approvalId, input, signal, auth)))
    },
  }
}
