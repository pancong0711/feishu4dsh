/** Public platform-neutral connector primitives. */
export {
  CONNECTOR_CAPABILITIES_V1,
  CONNECTOR_CAPABILITY_VERSION,
  createConnectorCapabilitySet,
  missingConnectorCapabilities,
} from './capabilities.js'
export type { ConnectorCapability, ConnectorCapabilitySet } from './capabilities.js'
export { ConnectorCore } from './core.js'
export type { ConnectorCoreOptions } from './core.js'
export {
  CONNECTOR_EVENT_SCHEMA,
  connectorEventMeta,
  connectorExtensionOf,
  newConnectorEventId,
} from './types.js'
export type {
  ConnectorActor,
  ConnectorConversation,
  ConnectorEventMeta,
  ConnectorEventMetaInput,
  ConnectorEventType,
  ConnectorIdentity,
  ConnectorInboundBase,
  ConnectorInboundCommand,
  ConnectorInboundEvent,
  ConnectorInboundInteraction,
  ConnectorInboundMessage,
  ConnectorInteractionBody,
  ConnectorMessageBody,
} from './types.js'
