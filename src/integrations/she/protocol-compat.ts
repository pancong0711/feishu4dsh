/**
 * Wire-shape helpers for additive SHE protocol fields.
 *
 * The current public `@she/protocol` tarball predates a few optional fields
 * already emitted by the SHE control plane. These guards read those fields
 * structurally so the connector stays compatible in both directions without
 * importing SHE internals or duplicating business state.
 * @module feishu4dsh/integrations/she/protocol-compat
 */

/** Read the optional connector id carried by inbound gateway messages/commands. */
export function connectorIdOf(event: unknown): string | undefined {
  if (typeof event !== 'object' || event === null) return undefined
  const value = (event as { readonly connectorId?: unknown }).connectorId
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

/** Read the optional principal-scoped conversation key from a task/approval event. */
export function conversationKeyOf(event: unknown): string | undefined {
  if (typeof event !== 'object' || event === null) return undefined
  const value = (event as { readonly conversationKey?: unknown }).conversationKey
  return typeof value === 'string' && value !== '' ? value : undefined
}

/** Read an optional non-empty string property. */
export function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/** Read a positive safe integer sequence, or undefined. */
export function optionalSequence(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
}
