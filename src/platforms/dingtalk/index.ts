/** Public DingTalk connector surface for SHE and future dsh integration. */
export { DingTalkChannelAdapter } from './adapter.js'
export type { DingTalkChannelAdapterOptions } from './adapter.js'
export {
  actorFromDingTalk,
  commandInvocationFromDingTalk,
  contextFromDingTalkMessage,
  conversationFromDingTalk,
  messageEventFromDingTalk,
  replyContextFromDingTalk,
} from './gateway.js'
export type {
  DingTalkCommandInput,
  DingTalkMessageInput,
  DingTalkSheContext,
} from './gateway.js'
export {
  defaultDingTalkCursorFile,
  DingTalkConfigError,
  loadDingTalkGatewayConfig,
} from './config.js'
export type { DingTalkGatewayConfig } from './config.js'
export { DingTalkSheGateway } from './she-gateway.js'
export type { DingTalkGatewayHealth, DingTalkGatewayOptions } from './she-gateway.js'
export type { ConnectorProcessState, ConnectorStatusError, ConnectorStatusV1 } from '../connector-status.js'
export { DingTalkStreamTransport, normalizeDingTalkRobotMessage } from './stream-transport.js'
export type { DingTalkStreamTransportOptions } from './stream-transport.js'
export type {
  DingTalkConversationType,
  DingTalkInboundMessage,
  DingTalkRenderPort,
  DingTalkSendTarget,
  DingTalkTransport,
  DingTalkTransportStatus,
} from './types.js'
