/**
 * Platform-neutral connector capability vocabulary.
 *
 * This is the feishu4dsh-side canonical set used by platform adapters and
 * backends. It intentionally mirrors the public SHE gateway.v1 names (plus
 * image.* which is pending a SHE protocol upgrade) so the connector never
 * invents a second dialect.
 * @module feishu4dsh/connector/capabilities
 */

export const CONNECTOR_CAPABILITY_VERSION = 1 as const

export type ConnectorCapability =
  | 'text.inbound'
  | 'text.outbound'
  | 'markdown.outbound'
  | 'stream.outbound'
  | 'card.outbound'
  | 'form.outbound'
  | 'selector.outbound'
  | 'approval.interactive'
  | 'file.inbound'
  | 'file.outbound'
  | 'image.inbound'
  | 'image.outbound'
  | 'thread.reply'
  | 'mention'
  | 'reaction'

/** Canonical order is stable; consumers must treat the set as additive. */
export const CONNECTOR_CAPABILITIES_V1: readonly ConnectorCapability[] = [
  'text.inbound',
  'text.outbound',
  'markdown.outbound',
  'stream.outbound',
  'card.outbound',
  'form.outbound',
  'selector.outbound',
  'approval.interactive',
  'file.inbound',
  'file.outbound',
  'image.inbound',
  'image.outbound',
  'thread.reply',
  'mention',
  'reaction',
]

export interface ConnectorCapabilitySet {
  readonly protocolVersion: typeof CONNECTOR_CAPABILITY_VERSION
  readonly values: readonly ConnectorCapability[]
}

/** Build a deduplicated capability set in canonical declaration order. */
export function createConnectorCapabilitySet(
  values: Iterable<ConnectorCapability>,
): ConnectorCapabilitySet {
  const input = new Set(values)
  return {
    protocolVersion: CONNECTOR_CAPABILITY_VERSION,
    values: CONNECTOR_CAPABILITIES_V1.filter(capability => input.has(capability)),
  }
}

/** Return the requested capabilities absent from `available`, preserving order. */
export function missingConnectorCapabilities(
  required: Iterable<string>,
  available: Iterable<string>,
): readonly string[] {
  const have = new Set(available)
  return [...new Set(required)].filter(capability => !have.has(capability))
}
