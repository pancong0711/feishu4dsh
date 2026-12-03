/**
 * Reusable Feishu channel core.
 *
 * This factory is the boundary shared by the existing dsh plugin and the
 * standalone SHE gateway. It owns only platform concerns: transport, policy
 * inputs and a normalized ChannelPort. It deliberately has no dependency on
 * dsh, Cordis, SHE task state or agent routing.
 * @module feishu4dsh/channel/core
 */

import { resolveAuthorization, type Authorization } from '../acl.js'
import {
  createFeishuPort,
  type FeishuPort,
  type FeishuTransportConfig,
} from '../adapter.js'

/** Feishu transport plus channel-level ACL config. */
export interface FeishuChannelCoreConfig extends FeishuTransportConfig {
  readonly senderAllowlist?: readonly string[]
  readonly groupAllowlist?: readonly string[]
  readonly approvers?: readonly string[]
}

/** The platform-only object consumed by every backend runtime. */
export interface FeishuChannelCore {
  readonly port: FeishuPort
  readonly authorization: Authorization
}

/**
 * Build the shared Feishu transport and authorization view.
 *
 * @param config - credentials, transport and ACL lists.
 * @param report - operator-facing log sink.
 * @param streamInitialText - optional localized streaming placeholder.
 */
export function createFeishuChannelCore(
  config: FeishuChannelCoreConfig,
  report: (line: string) => void,
  streamInitialText?: string,
): FeishuChannelCore {
  const authorization = resolveAuthorization({
    senderAllowlist: config.senderAllowlist ?? [],
    groupAllowlist: config.groupAllowlist ?? [],
    approvers: config.approvers ?? [],
  })
  return {
    authorization,
    port: createFeishuPort(config, authorization, report, streamInitialText),
  }
}
