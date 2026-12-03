/**
 * Stable connector envelope shared by every platform adapter.
 *
 * Platform SDK objects and credentials stay inside the platform adapter. The
 * connector core and both backends (DSH/SHE) consume only this envelope.
 * SHE gateway.v1 may carry the envelope fields additively while its public
 * protocol catches up; `extensions.connector` remains the compatibility copy.
 * @module feishu4dsh/connector/types
 */

import { randomUUID } from 'node:crypto'
import type { ConnectorCapability } from './capabilities.js'

export const CONNECTOR_EVENT_SCHEMA = 1 as const

/** Stable identity of one connector instance (one app/bot per process). */
export interface ConnectorIdentity {
  /** Stable deployment id, unique across all connector instances. */
  readonly id: string
  /** Platform id: `feishu`, `dingtalk`, ... */
  readonly channel: string
  /** Connector implementation version. */
  readonly version: string
  /** Human-facing label; never a secret. */
  readonly instanceLabel?: string
}

export type ConnectorEventType = 'message' | 'command' | 'interaction' | 'reaction' | 'lifecycle'

export interface ConnectorActor {
  /** Platform-scoped id; only unique within one connectorId. */
  readonly id: string
  readonly displayName?: string
}

export interface ConnectorConversation {
  readonly id: string
  readonly kind: 'dm' | 'group' | 'thread'
  readonly threadId?: string
}

export interface ConnectorMessageBody {
  readonly id?: string
  readonly text?: string
  readonly format?: 'plain' | 'markdown' | 'rich'
}

export interface ConnectorInteractionBody {
  readonly interactionId: string
  readonly values: Readonly<Record<string, unknown>>
}

/** Fields every inbound event carries; safe to serialize across processes. */
export interface ConnectorEventMeta {
  readonly schema: typeof CONNECTOR_EVENT_SCHEMA
  readonly connectorId: string
  readonly channel: string
  readonly eventId: string
  readonly eventType: ConnectorEventType
  readonly occurredAt: number
  readonly capabilities: readonly ConnectorCapability[]
}

export interface ConnectorInboundBase extends ConnectorEventMeta {
  readonly actor: ConnectorActor
  readonly conversation: ConnectorConversation
  /** Connector-owned opaque token; consumers must not interpret its contents. */
  readonly replyTarget: Readonly<Record<string, unknown>>
  readonly idempotencyKey: string
  readonly extensions?: Readonly<Record<string, unknown>>
}

export interface ConnectorInboundMessage extends ConnectorInboundBase {
  readonly eventType: 'message'
  readonly message: ConnectorMessageBody
}

export interface ConnectorInboundCommand extends ConnectorInboundBase {
  readonly eventType: 'command'
  readonly command: { readonly raw: string }
}

export interface ConnectorInboundInteraction extends ConnectorInboundBase {
  readonly eventType: 'interaction'
  readonly interaction: ConnectorInteractionBody
}

export type ConnectorInboundEvent =
  | ConnectorInboundMessage
  | ConnectorInboundCommand
  | ConnectorInboundInteraction

export interface ConnectorEventMetaInput {
  readonly identity: ConnectorIdentity
  readonly eventId?: string
  readonly occurredAt?: number
  readonly capabilities?: readonly ConnectorCapability[]
}

/** Build the serializable metadata shared by every event type. */
export function connectorEventMeta(
  input: ConnectorEventMetaInput,
  eventType: ConnectorEventType,
  fallbackEventId: string,
): ConnectorEventMeta {
  return {
    schema: CONNECTOR_EVENT_SCHEMA,
    connectorId: input.identity.id,
    channel: input.identity.channel,
    eventId: input.eventId ?? fallbackEventId,
    eventType,
    occurredAt: input.occurredAt ?? Date.now(),
    capabilities: input.capabilities ?? [],
  }
}

/** Fresh fallback id for platforms that do not expose an event/message id. */
export function newConnectorEventId(): string {
  return randomUUID()
}

/**
 * Copy the envelope metadata into a protocol extension bag.
 *
 * This is the transitional representation for gateway.v1: it is always safe
 * to send, even before SHE adds top-level connector fields, and can later be
 * removed once the public protocol version is frozen.
 */
export function connectorExtensionOf(
  meta: ConnectorEventMeta,
  identity: ConnectorIdentity,
  replyTarget?: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  return {
    connector: {
      schema: meta.schema,
      connectorId: meta.connectorId,
      channel: meta.channel,
      eventId: meta.eventId,
      eventType: meta.eventType,
      occurredAt: meta.occurredAt,
      capabilities: meta.capabilities,
      ...(identity.instanceLabel === undefined ? {} : { instanceLabel: identity.instanceLabel }),
      ...(replyTarget === undefined ? {} : { replyTarget }),
    },
  }
}
