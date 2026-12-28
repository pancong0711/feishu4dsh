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
  resolveDingTalkInboundAttachmentLimits,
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
export { DingTalkStreamTransport, normalizeDingTalkRobotMessage } from './stream-transport.js'
export { describeDingTalkNetworkError, postJsonToDingTalkWebhook } from './webhook-http.js'
export type { DingTalkWebhookResponse } from './webhook-http.js'
export { DingTalkTransportError } from './errors.js'
export { DingTalkFileApi, prepareDingTalkFile } from './file-api.js'
export {
  DEFAULT_DINGTALK_CARD_MAX_CONTENT_CHARS,
  DEFAULT_DINGTALK_CARD_STREAM_INTERVAL_MS,
  DEFAULT_DINGTALK_CARD_TEMPLATE_ID,
  clipDingTalkCardContent,
  flowStatusForTaskStatus,
  normalizeDingTalkCardMarkdown,
} from './card-render.js'
export { DingTalkCardApi } from './card-api.js'
export type {
  DingTalkCardApiOptions,
  DingTalkCardCreateResult,
  DingTalkCardStreamInput,
} from './card-api.js'
export type {
  DingTalkFileApiOptions,
  DingTalkInboundDownloadInput,
  PreparedDingTalkFile,
} from './file-api.js'
export { markdownToDocx } from './markdown-to-docx.js'
export { ConversationQueue } from './conversation-queue.js'
export { FileDingTalkInboundSpool } from './inbound-spool.js'
export type { DingTalkInboundSpool } from './inbound-spool.js'
export type { DingTalkStreamTransportOptions } from './stream-transport.js'
export type {
  DingTalkCardContentInput,
  DingTalkCardFlowStatus,
  DingTalkCardMode,
  DingTalkConversationType,
  DingTalkInboundMessage,
  DingTalkInboundResource,
  DingTalkInboundResourceType,
  DingTalkOutboundFile,
  DingTalkRenderPort,
  DingTalkResourceDownloadOptions,
  DingTalkSendTarget,
  DingTalkTransport,
  DingTalkTransportStatus,
} from './types.js'
