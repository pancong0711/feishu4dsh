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
  resolveDingTalkConnectorEnvironment,
  safeDingTalkConfigSummary,
} from './config.js'
export type { DingTalkGatewayConfig, ResolvedConnectorEnvironment } from './config.js'
export {
  checkDingTalkConfig,
  DingTalkCliError,
  doctorDingTalkGateway,
  parseDingTalkCliArgs,
  queryDingTalkStatus,
} from './cli.js'
export type {
  CheckedDingTalkConfig,
  DingTalkCliCommand,
  DingTalkDoctorCheck,
  DingTalkDoctorResult,
  ParsedDingTalkCli,
} from './cli.js'
export { cardTextFallback, DingTalkDshPort } from './dsh-port.js'
export type { DingTalkDshPortOptions } from './dsh-port.js'
export { DingTalkSheGateway } from './she-gateway.js'
export type { DingTalkGatewayHealth, DingTalkGatewayOptions } from './she-gateway.js'
export type { ConnectorProcessState, ConnectorStatusError, ConnectorStatusV1 } from '../connector-status.js'
export {
  DingTalkReplyError,
  DingTalkStreamTransport,
  describeDingTalkNetworkError,
  normalizeDingTalkRobotMessage,
} from './stream-transport.js'
export type { DingTalkStreamTransportOptions, DingTalkWebhookResponse } from './stream-transport.js'
export type {
  DingTalkConversationType,
  DingTalkInboundMessage,
  DingTalkRenderPort,
  DingTalkSendTarget,
  DingTalkTransport,
  DingTalkTransportStatus,
} from './types.js'
