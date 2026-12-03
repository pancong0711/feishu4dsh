/**
 * Small platform-neutral connector core primitives.
 *
 * The runtime intentionally owns no platform SDK, no dsh host state and no SHE
 * business state. It only provides identity/capability helpers and bounded
 * event deduplication used by both backends.
 * @module feishu4dsh/connector/core
 */

import {
  createConnectorCapabilitySet,
  type ConnectorCapability,
  type ConnectorCapabilitySet,
} from './capabilities.js'
import type { ConnectorIdentity, ConnectorInboundEvent } from './types.js'

export interface ConnectorCoreOptions {
  readonly identity: ConnectorIdentity
  readonly capabilities: Iterable<ConnectorCapability>
  /** Maximum remembered event ids; oldest are evicted first. */
  readonly dedupLimit?: number
  readonly now?: () => number
}

/**
 * Bounded, in-memory deduplication for connector events.
 *
 * Platform SDKs usually deduplicate too; this is the second, connector-level
 * guard required so the same event cannot be delivered twice across a platform
 * reconnect or backend retry.
 */
export class ConnectorCore {
  readonly identity: ConnectorIdentity
  readonly capabilities: ConnectorCapabilitySet
  private readonly dedupLimit: number
  private readonly now: () => number
  private readonly seen = new Map<string, number>()
  private lastEventAtValue: number | null = null

  constructor(options: ConnectorCoreOptions) {
    this.identity = options.identity
    this.capabilities = createConnectorCapabilitySet(options.capabilities)
    this.dedupLimit = options.dedupLimit ?? 1024
    this.now = options.now ?? Date.now
  }

  get lastEventAt(): number | null {
    return this.lastEventAtValue
  }

  /** True when this event id was not seen before; records it when accepted. */
  accept(eventId: string): boolean {
    if (eventId.trim() === '') throw new Error('connector event id must not be empty')
    if (this.seen.has(eventId)) return false
    this.seen.set(eventId, this.now())
    this.lastEventAtValue = this.now()
    while (this.seen.size > this.dedupLimit) {
      const oldest = this.seen.keys().next()
      if (oldest.done === true) break
      this.seen.delete(oldest.value)
    }
    return true
  }

  /** Accept one already-normalized connector event. */
  acceptEvent(event: ConnectorInboundEvent): boolean {
    return this.accept(event.eventId)
  }
}
