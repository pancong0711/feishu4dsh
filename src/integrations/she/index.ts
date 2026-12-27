/**
 * Optional SHE control-plane integration surface.
 *
 * This module is not activated by the ordinary Feishu chat path. Consumers
 * must opt in explicitly and treat SHE absence as a recoverable integration
 * failure, never as a reason to break normal dsh chat.
 * @module feishu4dsh/integrations/she
 */

export {
  SheConfigError,
  defaultSheCursorFile,
  defaultSheSocketPath,
  defaultSheTokenFile,
  resolveSheCursorFile,
  resolveSheIntegrationConfig,
} from './config.js'
export type {
  SheIntegrationConfig,
  SheIntegrationConfigInput,
  SheIntegrationEnvironment,
} from './config.js'

export {
  createSheClient,
  probeSheClient,
  probeSheIntegration,
  readSheTokenFile,
} from './client.js'
export type {
  SheProbeClient,
  SheProbeFailure,
  SheProbeFailureCode,
  SheProbeOptions,
  SheProbeResult,
  SheProbeSuccess,
} from './client.js'

export {
  actorFromFeishu,
  commandInvocationFromFeishu,
  conversationFromFeishu,
  interactionResponseFromFeishu,
  messageEventFromFeishu,
  replyContextFromFeishu,
} from './gateway.js'
export type {
  FeishuChatType,
  FeishuSheCommandInput,
  FeishuSheContext,
  FeishuSheInteractionInput,
  FeishuSheMessageInput,
} from './gateway.js'

export {
  forwardSheCommand,
  isSheCommand,
  normalizeSheCommandText,
} from './commands.js'
export type { ForwardSheCommandInput, SheCommandClient } from './commands.js'

export {
  parseSheCardInteraction,
  renderCommandResult,
  renderIntent,
  renderServerEvent,
  renderTaskEvent,
} from './render.js'
export type { FeishuRenderOutput, ParsedSheCardInteraction } from './render.js'

export {
  FeishuSheAdapter,
} from './adapter.js'
export { renderIntentAsText } from './text-render.js'
export type { SheTextRenderOutput } from './text-render.js'
export { createFeishuSheRenderPort } from './feishu-port.js'
export type {
  FeishuRenderPort,
  FeishuSheAdapterOptions,
  SheGatewayAdapter,
  SheGatewayInboundSink,
  SheApprovalRenderOptions,
  SheRenderReceipt,
} from './adapter.js'

export {
  FileSheEventCursorStore,
  MemorySheEventCursorStore,
  pumpSheEvents,
} from './events.js'
export type {
  SheEventCursorStore,
  SheEventPumpOptions,
  SheEventSink,
  SheEventSource,
} from './events.js'

export { SheIntegrationRuntime } from './runtime.js'
export type {
  SheIntegrationRuntimeOptions,
  SheRuntimeClient,
  SheRuntimeStartFailure,
  SheRuntimeStartResult,
  SheRuntimeStartSuccess,
  SheRuntimeState,
  FeishuSheApprovalActionInput,
  SheApprovalActionResult,
} from './runtime.js'

export { createSheArtifactReader } from './artifact-reader.js'
export type {
  SheArtifactBytes,
  SheArtifactDownloadClient,
} from './artifact-reader.js'

export {
  collectSheInboundAttachments,
  formatSheInboundAttachmentError,
} from './inbound-attachments.js'
export type {
  CollectSheInboundAttachmentsOptions,
  SheAttachmentUploader,
  SheAttachmentUploadInput,
  SheInboundAttachmentPlatform,
} from './inbound-attachments.js'

export {
  approvalCanCancel,
  actionableApprovalOptions,
  approvalCard,
  parseSheApprovalCardAction,
} from './approval-card.js'
export type {
  SheApprovalCardAction,
  SheApprovalCardOptions,
} from './approval-card.js'

export {
  SheApprovalApiError,
  createSheApprovalClient,
  feishuApprovalActor,
} from './approval-client.js'
export type {
  CancelSheApprovalInput,
  ResolveSheApprovalInput,
  SheApprovalActionClient,
  SheApprovalActor,
  SheApprovalApiErrorCode,
  SheApprovalClientOptions,
} from './approval-client.js'

export {
  FileSheApprovalCardStore,
  MemorySheApprovalCardStore,
} from './approval-store.js'

export {
  FileSheCardTargetStore,
  MemorySheCardTargetStore,
} from './card-target-store.js'
export type {
  SheCardTargetRecord,
  SheCardTargetStore,
} from './card-target-store.js'
export type {
  SheApprovalCardRecord,
  SheApprovalCardStore,
} from './approval-store.js'

export {
  approvalStatusRank,
  isSheAnyApprovalView,
  isSheApprovalServerEvent,
  isSheApprovalTerminal,
} from './approval-types.js'
export type {
  SheAnyApprovalView,
  SheApprovalContextView,
  SheApprovalDecision,
  SheApprovalKind,
  SheApprovalOptionEffect,
  SheApprovalOptionScope,
  SheApprovalOptionView,
  SheApprovalPolicyEvaluationView,
  SheApprovalPrincipalView,
  SheApprovalResolutionView,
  SheApprovalRisk,
  SheApprovalStatus,
  SheApprovalView,
  SheGatewayApprovalEvent,
  SheGatewayApprovalEventType,
  ShePermissionActionKind,
  ShePermissionActionView,
  ShePermissionApprovalPayloadView,
  ShePermissionApprovalView,
  SheServerEvent,
  SheTaskExecutionApprovalPayloadView,
  SheTaskExecutionApprovalView,
} from './approval-types.js'
