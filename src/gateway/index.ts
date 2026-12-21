/** Public surface for the standalone SHE gateway mode. */
export { SheGateway } from './she-gateway.js'
export type { SheGatewayHealth, SheGatewayOptions, SheGatewayStatus } from './she-gateway.js'
export { FeishuFileApprovalBroker } from './approval.js'
export type { FeishuFileApprovalBrokerOptions } from './approval.js'
export {
  loadSheGatewayConfig,
  resolveInboundAttachmentLimits,
  SheGatewayConfigError,
} from './config.js'
export type { SheGatewayConfig, SheGatewayFeishuConfig } from './config.js'
