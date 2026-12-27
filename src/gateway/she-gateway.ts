/**
 * Direct Feishu ↔ SHE gateway.
 *
 * One process, one backend, no dsh bridge and no `/she` command prefix. Every
 * ordinary message is forwarded as a gateway.v1 message; slash input is
 * forwarded as an opaque command. SHE owns conversation→agent routing and all
 * command semantics. feishu4dsh owns only the Feishu channel and rendering.
 * @module feishu4dsh/gateway/she-gateway
 */

import type { AttachmentRef } from '@she/protocol'
import { mayApprove } from '../acl.js'
import type { CardActionEvent, ChannelPort, NormalizedMessage } from '../adapter.js'
import {
  createFeishuChannelCore,
  feishuChannelCapabilitySet,
  type FeishuChannelCore,
} from '../channel/index.js'
import {
  createSheClient,
  type SheProbeSuccess,
} from '../integrations/she/client.js'
import { commandInvocationFromFeishu, type FeishuSheContext } from '../integrations/she/gateway.js'
import { createSheArtifactReader } from '../integrations/she/artifact-reader.js'
import {
  collectSheInboundAttachments,
  formatSheInboundAttachmentError,
} from '../integrations/she/inbound-attachments.js'
import { chatIdOf, chatTypeOf, createFeishuSheRenderPort } from '../integrations/she/feishu-port.js'
import { parseSheCardInteraction } from '../integrations/she/render.js'
import {
  FeishuSheAdapter,
  SheIntegrationRuntime,
  createSheApprovalClient,
  parseSheApprovalCardAction,
  type FeishuRenderPort,
  type SheApprovalActionClient,
  type SheApprovalCardStore,
  type SheCardTargetStore,
  type SheEventCursorStore,
  type SheRuntimeClient,
  type SheRuntimeStartResult,
} from '../integrations/she/index.js'
import { strings } from '../strings.js'
import { resolveInboundAttachmentLimits, type SheGatewayConfig } from './config.js'
import type { InboundAttachmentResource } from '../attachments.js'
import type { TaskFoldStore } from '../integrations/she/task-fold.js'
import { statusErrorOf, type ConnectorStatusError, type ConnectorStatusV1, type ConnectorProcessState } from '../platforms/connector-status.js'
import { FeishuFileApprovalBroker } from './approval.js'

/** Feishu connector status: shared connector contract plus legacy health fields. */
export interface SheGatewayHealth extends ConnectorStatusV1 {
  readonly backend: 'she'
  readonly feishuConnected: boolean
  readonly sheState: string
  readonly sheVersion?: string
}

/** Stable name for new integrations; SheGatewayHealth is the compat alias. */
export type SheGatewayStatus = SheGatewayHealth

/** Injectable seams used by tests and by the process entrypoint. */
export interface SheGatewayOptions {
  readonly config: SheGatewayConfig
  readonly version: string
  readonly report: (line: string) => void
  readonly core?: FeishuChannelCore
  readonly createClient?: (config: SheGatewayConfig['she']) => Promise<SheRuntimeClient>
  readonly cursorStore?: SheEventCursorStore
  readonly taskFoldStore?: TaskFoldStore
  readonly approvalCardStore?: SheApprovalCardStore
  readonly cardTargetStore?: SheCardTargetStore
  readonly createApprovalClient?: (config: SheGatewayConfig['she']) => SheApprovalActionClient
}

function maskAccountId(value: string): string {
  if (value.length <= 6) return '***'
  return `${value.slice(0, 3)}***${value.slice(-3)}`
}

function formValueOf(event: CardActionEvent): Record<string, unknown> | undefined {
  const raw = event.raw
  if (raw === null || typeof raw !== 'object') return undefined
  const action = (raw as { action?: unknown }).action
  if (action === null || typeof action !== 'object') return undefined
  const value = (action as { form_value?: unknown }).form_value
  if (value === null || typeof value !== 'object') return undefined
  return value as Record<string, unknown>
}

function contextOf(
  message: NormalizedMessage,
  identity: { readonly connectorId: string; readonly instanceLabel?: string; readonly version: string },
): FeishuSheContext {
  return {
    connectorId: identity.connectorId,
    connectorVersion: identity.version,
    ...(identity.instanceLabel === undefined ? {} : { instanceLabel: identity.instanceLabel }),
    capabilities: feishuChannelCapabilitySet().capabilities,
    eventId: message.messageId,
    occurredAt: message.createTime,
    senderId: message.senderId,
    ...(message.senderName === undefined ? {} : { senderName: message.senderName }),
    chatId: message.chatId,
    chatType: message.chatType,
    ...(message.messageId === undefined ? {} : { messageId: message.messageId }),
    ...(message.threadId === undefined ? {} : { threadId: message.threadId }),
  }
}

/**
 * A standalone Feishu gateway whose only backend is SHE.
 *
 * The class owns the Feishu port, the gateway.v1 runtime and local file
 * approval state. It never loads dsh services, sessions or tools.
 */
export class SheGateway {
  private readonly core: FeishuChannelCore
  private readonly adapter: FeishuSheAdapter
  private readonly copy: ReturnType<typeof strings>
  private readonly broker: FeishuFileApprovalBroker
  private readonly runtime: SheIntegrationRuntime
  private readonly unsubscribe: Array<() => void> = []
  private readonly chatKinds = new Map<string, 'p2p' | 'group'>()
  private activeClient: SheRuntimeClient | undefined
  private transportStarted = false
  private connected = false
  private startedAt: number | undefined
  private lastInboundAt: number | null = null
  private lastOutboundAt: number | null = null
  private reconnecting = false
  private transportError: ConnectorStatusError | null = null
  private startFailure: ConnectorStatusError | null = null
  private lastHelloAt: number | null = null

  constructor(private readonly options: SheGatewayOptions) {
    this.copy = strings(options.config.feishu.locale)
    this.core = options.core ?? createFeishuChannelCore(
      options.config.feishu,
      options.report,
      this.copy.streamInitial,
    )
    this.broker = new FeishuFileApprovalBroker({
      port: this.core.port,
      authorization: this.core.authorization,
      copy: this.copy,
      timeoutMs: options.config.feishu.approvalTimeoutMs,
      maxBytes: options.config.feishu.maxSendFileBytes,
      report: options.report,
    })
    const baseRenderPort = createFeishuSheRenderPort(this.core.port, {
      deliverFile: (target, artifact, bytes, caption, approval) =>
        this.broker.deliver(target, artifact, bytes, caption, approval),
    })
    const renderPort: FeishuRenderPort = {
      sendText: async (target, text, markdown) => {
        try {
          const result = await baseRenderPort.sendText(target, text, markdown)
          this.lastOutboundAt = Date.now()
          this.transportError = null
          return result
        } catch (error) {
          this.transportError = statusErrorOf(error, 'feishu_send_failed', '检查飞书 App 权限、机器人能力与长连接状态')
          throw error
        }
      },
      sendCard: async (target, cardObject) => {
        try {
          const result = await baseRenderPort.sendCard(target, cardObject)
          this.lastOutboundAt = Date.now()
          this.transportError = null
          return result
        } catch (error) {
          this.transportError = statusErrorOf(error, 'feishu_send_failed', '检查飞书 App 权限、机器人能力与长连接状态')
          throw error
        }
      },
      updateCard: async (messageId, cardObject) => {
        try {
          await this.core.port.updateCard(messageId, cardObject)
          this.lastOutboundAt = Date.now()
          this.transportError = null
        } catch (error) {
          this.transportError = statusErrorOf(error, 'feishu_card_update_failed', '检查飞书卡片更新权限与消息状态')
          throw error
        }
      },
      ...(baseRenderPort.sendFile === undefined ? {} : {
        sendFile: async (target, artifact, bytes, caption, approval) => {
          try {
            const result = await baseRenderPort.sendFile?.(target, artifact, bytes, caption, approval)
            this.lastOutboundAt = Date.now()
            this.transportError = null
            return result
          } catch (error) {
            this.transportError = statusErrorOf(error, 'feishu_file_send_failed', '检查文件大小、审批结果与飞书文件上传权限')
            throw error
          }
        },
      }),
    }
    const createClient = options.createClient ?? (config => createSheClient(config))
    const adapter = new FeishuSheAdapter({
      version: options.version,
      port: renderPort,
      locale: options.config.feishu.locale,
      artifactReader: createSheArtifactReader(() => this.activeClient),
    })
    this.adapter = adapter
    const approvalActions = options.createApprovalClient?.(options.config.she)
      ?? createSheApprovalClient({
        socketPath: options.config.she.socketPath,
        tokenFile: options.config.she.tokenFile,
        timeoutMs: options.config.she.timeoutMs,
        ...(options.config.she.approvalActorSecretFile === undefined
          ? {}
          : { actorSecretFile: options.config.she.approvalActorSecretFile }),
      })
    this.runtime = new SheIntegrationRuntime({
      config: options.config.she,
      adapter,
      requiredCapabilities: ['text.inbound', 'text.outbound', 'markdown.outbound'],
      progressMode: options.config.progressMode ?? 'collapse',
      ...(options.config.workerTaskDisplay === undefined ? {} : { workerTaskDisplay: options.config.workerTaskDisplay }),
      ...(options.config.progressHistoryLimit === undefined ? {} : { taskFoldHistoryLimit: options.config.progressHistoryLimit }),
      ...(options.config.progressThrottleMs === undefined ? {} : { taskFoldThrottleMs: options.config.progressThrottleMs }),
      ...(options.taskFoldStore === undefined ? {} : { taskFoldStore: options.taskFoldStore }),
      ...(options.approvalCardStore === undefined ? {} : { approvalCardStore: options.approvalCardStore }),
      ...(options.cardTargetStore === undefined ? {} : { cardTargetStore: options.cardTargetStore }),
      approvalActions,
      createClient: async config => {
        const client = await createClient(config)
        this.activeClient = client
        return client
      },
      ...(options.cursorStore === undefined ? {} : { cursorStore: options.cursorStore }),
      onError: error => options.report(
        `feishu4dsh gateway: SHE error: ${error instanceof Error ? error.message : String(error)}`,
      ),
    })
  }

  /** The underlying SHE runtime state, exposed for health/diagnostics. */
  get state(): string {
    return this.runtime.state
  }

  /** Structured connector status consumed by SHE companion and diagnostics. */
  status(): SheGatewayHealth {
    const probe: SheProbeSuccess | undefined = this.runtime.probe
    const processState: ConnectorProcessState = this.startFailure !== null || this.runtime.state === 'unavailable'
      ? 'failed'
      : this.transportStarted ? 'running' : 'stopped'
    const missing = probe?.missing ?? []
    const capabilityError: ConnectorStatusError | null = missing.length === 0
      ? null
      : {
          code: 'she_capability_missing',
          message: `SHE is missing required capabilities: ${missing.join(', ')}`,
          retryable: false,
          remediation: '升级 SHE 或 feishu4dsh 到能力集兼容的版本',
        }
    const sheError = capabilityError ?? (this.runtime.lastError === undefined
      ? null
      : statusErrorOf(this.runtime.lastError, 'she_runtime_error', '检查 SHE socket、token、gateway.v1 版本与能力集'))
    const startFailure = this.startFailure
    const bot = this.core.port.botIdentity as { readonly name?: unknown } | undefined
    return {
      schema: 1,
      ok: this.transportStarted
        && this.connected
        && !this.reconnecting
        && this.runtime.state === 'ready'
        && missing.length === 0,
      checkedAt: Date.now(),
      connector: 'feishu4dsh',
      channel: 'feishu',
      displayName: 'Feishu/Lark',
      version: this.options.version,
      connectorId: this.options.config.connectorId,
      ...(this.options.config.instanceLabel === undefined ? {} : { instanceLabel: this.options.config.instanceLabel }),
      connectorInfo: {
        id: this.options.config.connectorId,
        channel: 'feishu',
        version: this.options.version,
        ...(this.options.config.instanceLabel === undefined ? {} : { instanceLabel: this.options.config.instanceLabel }),
      },
      process: {
        state: processState,
        pid: process.pid,
        ...(this.startedAt === undefined ? {} : { startedAt: this.startedAt }),
        lastExitCode: null,
      },
      transport: {
        connected: this.connected,
        reconnecting: this.reconnecting,
        accountLabel: maskAccountId(this.options.config.feishu.appId),
        ...(typeof bot?.name === 'string' && bot.name !== '' ? { botName: bot.name } : {}),
        lastInboundAt: this.lastInboundAt,
        lastOutboundAt: this.lastOutboundAt,
        lastError: this.transportError,
      },
      platform: {
        connected: this.connected,
        reconnecting: this.reconnecting,
        accountLabel: maskAccountId(this.options.config.feishu.appId),
        ...(typeof bot?.name === 'string' && bot.name !== '' ? { botName: bot.name } : {}),
        lastEventAt: this.lastInboundAt,
        lastError: this.transportError,
      },
      reconnecting: this.reconnecting,
      she: {
        reachable: probe !== undefined,
        connected: this.runtime.state === 'ready',
        state: this.runtime.state,
        ...(probe === undefined ? {} : { protocolVersion: probe.welcome.protocolVersion }),
        ...(probe === undefined ? {} : { serverVersion: probe.welcome.serverVersion }),
        capabilities: probe?.welcome.capabilities.values ?? [],
        ...(this.lastHelloAt === null ? {} : { lastHelloAt: this.lastHelloAt }),
        lastTransitionAt: this.runtime.lastTransitionAt,
        lastError: sheError ?? startFailure,
      },
      startupFailure: startFailure,
      capabilities: this.adapter.descriptor.capabilities.values,
      backend: 'she',
      feishuConnected: this.connected,
      sheState: this.runtime.state,
      ...(probe === undefined ? {} : { sheVersion: probe.welcome.serverVersion }),
    }
  }

  /** Backward-compatible alias used by existing callers/tests. */
  health(): SheGatewayHealth {
    return this.status()
  }

  /** Connect Feishu, wire inbound events and start the gateway.v1 runtime. */
  async start(): Promise<SheRuntimeStartResult> {
    if (this.transportStarted) throw new Error('SHE gateway is already started')
    this.startFailure = null
    this.wire()
    try {
      await this.core.port.connect()
    } catch (error) {
      this.transportStarted = false
      this.connected = false
      this.transportError = statusErrorOf(error, 'feishu_connect_failed', '检查 App ID/Secret、机器人能力与长连接网络')
      this.startFailure = this.transportError
      throw error
    }
    this.transportStarted = true
    this.connected = true
    this.startedAt = Date.now()
    const started = await this.runtime.start()
    if (!started.ok) {
      this.startFailure = statusErrorOf(
        started.failure,
        started.failure.code,
        '检查 SHE socket、token、gateway.v1 版本与必需能力',
      )
    } else {
      this.lastHelloAt = Date.now()
    }
    this.options.report(
      started.ok
        ? started.probe.missing.length === 0
          ? `feishu4dsh gateway: ready (SHE ${started.probe.welcome.serverVersion})`
          : `feishu4dsh gateway: SHE missing required capabilities: ${started.probe.missing.join(', ')}`
        : `feishu4dsh gateway: SHE unavailable (${started.failure.code}: ${started.failure.message})`,
    )
    return started
  }

  /** Stop inbound listeners, event pump, approval timers and Feishu transport. */
  async stop(): Promise<void> {
    for (const off of this.unsubscribe.splice(0)) {
      try { off() } catch { /* best effort */ }
    }
    this.broker.dispose()
    await this.runtime.stop().catch(() => undefined)
    this.activeClient = undefined
    if (this.transportStarted) {
      this.transportStarted = false
      this.connected = false
      await this.core.port.disconnect().catch(() => undefined)
    }
    this.chatKinds.clear()
    this.startedAt = undefined
    this.lastHelloAt = null
  }

  private wire(): void {
    this.unsubscribe.push(
      this.core.port.on('message', (...args: unknown[]) => {
        void this.handleMessage(args[0] as NormalizedMessage).catch(error => {
          this.options.report(`feishu4dsh gateway: inbound message failed: ${error instanceof Error ? error.message : String(error)}`)
        })
      }),
      this.core.port.on('cardAction', (...args: unknown[]) => {
        void this.handleCardAction(args[0] as CardActionEvent).catch(error => {
          this.options.report(`feishu4dsh gateway: card action failed: ${error instanceof Error ? error.message : String(error)}`)
        })
      }),
      this.core.port.on('reject', (...args: unknown[]) => {
        const event = args[0] as { messageId?: string; reason?: string }
        this.options.report(`feishu4dsh gateway: rejected ${event.messageId ?? '?'} (${event.reason ?? 'unknown'})`)
      }),
      this.core.port.on('error', (...args: unknown[]) => {
        const error = args[0] as { code?: string; message?: string }
        this.transportError = statusErrorOf(error, 'feishu_transport_error', '检查 App ID/Secret、机器人能力与长连接网络')
        this.options.report(`feishu4dsh gateway: transport error ${error.code ?? ''}: ${error.message ?? ''}`.trim())
      }),
      this.core.port.on('reconnecting', () => {
        this.reconnecting = true
        this.connected = false
        this.options.report('feishu4dsh gateway: Feishu transport reconnecting')
      }),
      this.core.port.on('reconnected', () => {
        this.reconnecting = false
        this.connected = true
        this.transportError = null
        this.options.report('feishu4dsh gateway: Feishu transport reconnected')
      }),
    )
  }

  private async handleMessage(message: NormalizedMessage): Promise<void> {
    const resources = (message.resources ?? []) as readonly InboundAttachmentResource[]
    const text = message.content.trim()
    if (text === '' && resources.length === 0) return
    this.lastInboundAt = Date.now()
    this.reconnecting = false
    this.chatKinds.set(message.chatId, message.chatType)
    const context = contextOf(message, { ...this.options.config, version: this.options.version })

    let attachments: readonly AttachmentRef[] | undefined
    if (resources.length > 0) {
      try {
        attachments = await this.collectInboundAttachments(message, resources)
      } catch (error) {
        await this.notifyInboundAttachmentFailure(message, error)
        return
      }
    }

    if (text.startsWith('/')) {
      await this.runtime.dispatchInbound(commandInvocationFromFeishu({
        ...context,
        rawCommand: text,
        ...(attachments === undefined ? {} : { attachments }),
      }))
      return
    }
    await this.runtime.handleFeishuMessage({
      ...context,
      text,
      ...(attachments === undefined ? {} : { attachments }),
    })
  }

  /**
   * Download every Feishu resource and upload its bytes to SHE.
   *
   * The shared pipeline enforces size/count limits and uploads only after all
   * downloads succeed; the gateway never submits a placeholder-only event
   * when any attachment step fails.
   */
  private async collectInboundAttachments(
    message: NormalizedMessage,
    resources: readonly InboundAttachmentResource[],
  ): Promise<readonly AttachmentRef[]> {
    const messageId = typeof message.messageId === 'string' && message.messageId.trim() !== ''
      ? message.messageId
      : undefined
    return await collectSheInboundAttachments({
      resources,
      ...(messageId === undefined ? {} : { messageId }),
      limits: resolveInboundAttachmentLimits(this.options.config),
      beforeDownload: () => this.runtime.assertAttachmentUploadSupported(),
      download: async ({ resource, downloadType, messageId: scopedMessageId }) =>
        await this.core.port.downloadResource(resource.fileKey, downloadType, scopedMessageId),
      upload: async input => await this.runtime.uploadAttachment(input),
    })
  }

  /** Tell the originating chat why an attachment could not be delivered. */
  private async notifyInboundAttachmentFailure(
    message: NormalizedMessage,
    error: unknown,
  ): Promise<void> {
    const text = formatSheInboundAttachmentError(error, this.options.config.feishu.locale)
    this.options.report(
      `feishu4dsh gateway: inbound attachment failed (${message.messageId ?? '?'}): ${error instanceof Error ? error.message : String(error)}`,
    )
    const messageId = typeof message.messageId === 'string' && message.messageId.trim() !== ''
      ? message.messageId
      : undefined
    try {
      await this.core.port.send(
        message.chatId,
        { text },
        messageId === undefined ? undefined : { replyTo: messageId, replyInThread: true },
      )
      this.lastOutboundAt = Date.now()
      this.transportError = null
    } catch (sendError) {
      this.transportError = statusErrorOf(sendError, 'feishu_send_failed', '检查飞书 App 权限、机器人能力与长连接状态')
      this.options.report(
        `feishu4dsh gateway: inbound attachment error could not be sent: ${sendError instanceof Error ? sendError.message : String(sendError)}`,
      )
    }
  }

  private async handleCardAction(event: CardActionEvent): Promise<void> {
    // File approvals are local to the Feishu gateway and never forwarded to
    // SHE as business interactions.
    if (this.broker.handleCardAction(event)) return

    const raw = typeof event.action.option === 'string' && event.action.option !== ''
      ? event.action.option
      : event.action.value
    const approvalAction = parseSheApprovalCardAction(raw)
    if (approvalAction !== undefined) {
      if (!mayApprove(this.core.authorization, event.operator.openId, true)) {
        this.options.report(`feishu4dsh gateway: approval action denied by ACL for ${event.operator.openId}`)
        return
      }
      const target = await this.runtime.targetForApprovalMessage(approvalAction.approvalId, event.messageId)
      if (target === undefined || chatIdOf(target) !== event.chatId) {
        this.options.report(
          `feishu4dsh gateway: approval action ${approvalAction.approvalId} rejected: message/chat does not match its original target`,
        )
        return
      }
      const result = await this.runtime.handleFeishuApprovalAction({
        senderId: event.operator.openId,
        ...(event.operator.name === undefined ? {} : { senderName: event.operator.name }),
        chatId: event.chatId,
        messageId: event.messageId,
        action: approvalAction,
      })
      if (!result.ok) {
        this.options.report(`feishu4dsh gateway: approval action ${approvalAction.approvalId} failed: ${result.code}: ${result.message}`)
      }
      return
    }
    const interaction = parseSheCardInteraction(raw, formValueOf(event) ?? {})
    if (interaction === undefined) return
    if ((interaction.actionId === 'approve' || interaction.actionId === 'deny')
      && !mayApprove(this.core.authorization, event.operator.openId, true)) {
      return
    }
    const target = await this.runtime.targetForMessageDurable(event.messageId)
    if (target === undefined || chatIdOf(target) !== event.chatId) {
      const reason = target === undefined
        ? 'original render target is unavailable'
        : 'restored target belongs to another chat'
      this.options.report(
        `feishu4dsh gateway: card interaction ${interaction.interactionId} rejected: ${reason} (connectorId=${this.options.config.connectorId} messageId=${event.messageId} chatId=${event.chatId})`,
      )
      // Safe degradation: answer in the clicked card's own thread anchor and
      // never forward a chat-level conversation to SHE.
      await this.core.port.send(
        event.chatId,
        { text: this.copy.sheInteractionContextLost },
        { replyTo: event.messageId, replyInThread: true },
      ).catch(error => {
        this.options.report(
          `feishu4dsh gateway: could not send card-context notice: ${error instanceof Error ? error.message : String(error)}`,
        )
      })
      return
    }
    const chatType = chatTypeOf(target) ?? this.chatKinds.get(event.chatId) ?? 'group'
    const threadId = target.conversation.threadId ?? target.replyTo?.threadId
    await this.runtime.handleFeishuInteraction({
      senderId: event.operator.openId,
      ...(event.operator.name === undefined ? {} : { senderName: event.operator.name }),
      chatId: event.chatId,
      chatType,
      messageId: event.messageId,
      ...(threadId === undefined ? {} : { threadId }),
      interactionId: interaction.interactionId,
      values: interaction.values,
    })
  }
}

