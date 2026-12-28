/**
 * Standalone DingTalk ↔ SHE connector.
 *
 * One process owns one DingTalk robot connection and one SHE event stream.
 * DingTalk transport and RenderIntent rendering are channel concerns; SHE
 * continues to own conversation routing, commands, tasks and agent sessions.
 * @module feishu4dsh/platforms/dingtalk/she-gateway
 */

import { dirname, join } from 'node:path'
import type { AttachmentRef } from '@she/protocol'
import type { SheRuntimeClient, SheRuntimeStartResult } from '../../integrations/she/runtime.js'
import { createSheArtifactReader } from '../../integrations/she/artifact-reader.js'
import {
  collectSheInboundAttachments,
  formatSheInboundAttachmentError,
} from '../../integrations/she/inbound-attachments.js'
import { statusErrorOf, type ConnectorProcessState, type ConnectorStatusError, type ConnectorStatusV1 } from '../connector-status.js'
import type { DingTalkRenderPort } from './types.js'
import { SheIntegrationRuntime } from '../../integrations/she/runtime.js'
import { createSheClient } from '../../integrations/she/client.js'
import type { SheEventCursorStore } from '../../integrations/she/events.js'
import { DingTalkChannelAdapter } from './adapter.js'
import type {
  DingTalkInboundMessage,
  DingTalkInboundResource,
  DingTalkSendTarget,
  DingTalkTransport,
} from './types.js'
import { resolveDingTalkInboundAttachmentLimits, type DingTalkGatewayConfig } from './config.js'
import type { TaskFoldStore } from '../../integrations/she/task-fold.js'
import { ConversationQueue } from './conversation-queue.js'
import { DingTalkTransportError } from './errors.js'
import { FileDingTalkInboundSpool, type DingTalkInboundSpool } from './inbound-spool.js'

export interface DingTalkGatewayHealth extends ConnectorStatusV1 {
  readonly connector: 'dingtalk4dsh'
  readonly channel: 'dingtalk'
  readonly displayName: 'DingTalk'
}

export interface DingTalkGatewayOptions {
  readonly config: DingTalkGatewayConfig
  readonly version: string
  readonly report: (line: string) => void
  readonly transport?: DingTalkTransport
  readonly createClient?: (config: DingTalkGatewayConfig['she']) => Promise<SheRuntimeClient>
  readonly cursorStore?: SheEventCursorStore
  readonly taskFoldStore?: TaskFoldStore
  readonly inboundSpool?: DingTalkInboundSpool
}

function isAllowed(
  message: DingTalkInboundMessage,
  senderAllowlist: readonly string[],
  conversationAllowlist: readonly string[],
): boolean {
  if (senderAllowlist.length > 0 && !senderAllowlist.includes(message.senderId)) return false
  if (conversationAllowlist.length > 0 && !conversationAllowlist.includes(message.conversationId)) return false
  return true
}

function maskAccountId(value: string): string {
  if (value.length <= 6) return '***'
  return `${value.slice(0, 3)}***${value.slice(-3)}`
}

/** Channel runtime composition shared by the CLI and tests. */
export class DingTalkSheGateway {
  private readonly adapter: DingTalkChannelAdapter
  private readonly runtime: SheIntegrationRuntime
  private readonly transport: DingTalkTransport
  private readonly inboundSpool: DingTalkInboundSpool
  private activeClient: SheRuntimeClient | undefined
  private readonly inboundQueue = new ConversationQueue()
  private started = false
  private startedAt: number | undefined
  private lastOutboundAt: number | null = null
  private lastTransportError: ConnectorStatusError | null = null
  private lastHelloAt: number | null = null
  private startFailure: ConnectorStatusError | null = null

  constructor(private readonly options: DingTalkGatewayOptions) {
    if (options.transport === undefined) {
      throw new Error('DingTalkSheGateway requires an explicit transport')
    }
    this.transport = options.transport
    this.inboundSpool = options.inboundSpool ?? new FileDingTalkInboundSpool(
      options.config.inboundSpoolDir ?? join(dirname(options.config.cursorFile), 'inbox'),
    )
    const trackedPort: DingTalkRenderPort = {
      sendText: async (target, text, markdown) => {
        try {
          const result = await this.transport.sendText(target, text, markdown)
          this.lastOutboundAt = Date.now()
          this.lastTransportError = null
          return result
        } catch (error) {
          this.lastTransportError = statusErrorOf(error, 'dingtalk_send_failed', '检查 sessionWebhook 是否过期以及机器人权限')
          throw error
        }
      },
      ...(this.transport.sendFile === undefined ? {} : {
        sendFile: async (target, file) => {
          try {
            const result = await this.transport.sendFile?.(target, file)
            this.lastOutboundAt = Date.now()
            this.lastTransportError = null
            return result
          } catch (error) {
            this.lastTransportError = statusErrorOf(error, 'dingtalk_file_send_failed', '检查钉钉 robotCode、发送权限与媒体上传接口')
            throw error
          }
        },
      }),
      ...(this.transport.sendCard === undefined || this.transport.updateCard === undefined ? {} : {
        sendCard: async (target, input) => {
          try {
            const result = await this.transport.sendCard?.(target, input)
            this.lastOutboundAt = Date.now()
            this.lastTransportError = null
            return result
          } catch (error) {
            this.lastTransportError = statusErrorOf(error, 'dingtalk_card_send_failed', '检查钉钉应用互动卡片权限、模板与投放目标')
            throw error
          }
        },
        updateCard: async (messageId, input) => {
          try {
            await this.transport.updateCard?.(messageId, input)
            this.lastOutboundAt = Date.now()
            this.lastTransportError = null
          } catch (error) {
            this.lastTransportError = statusErrorOf(error, 'dingtalk_card_update_failed', '检查钉钉 AI 卡片模板、实例状态与 QPS 限流')
            throw error
          }
        },
      }),
    }
    this.adapter = new DingTalkChannelAdapter({
      version: options.version,
      connectorId: options.config.connectorId,
      ...(options.config.instanceLabel === undefined ? {} : { instanceLabel: options.config.instanceLabel }),
      supportsInboundMedia: this.transport.downloadResource !== undefined,
      port: trackedPort,
      artifactReader: createSheArtifactReader(() => this.activeClient),
      report: options.report,
    })
    const createClient = options.createClient ?? (config => createSheClient(config))
    this.runtime = new SheIntegrationRuntime({
      config: options.config.she,
      adapter: this.adapter,
      createClient: async config => {
        const client = await createClient(config)
        this.activeClient = client
        return client
      },
      requiredCapabilities: ['text.inbound', 'text.outbound', 'markdown.outbound'],
      progressMode: options.config.progressMode ?? 'collapse',
      ...(options.config.workerTaskDisplay === undefined ? {} : { workerTaskDisplay: options.config.workerTaskDisplay }),
      ...(options.config.progressHistoryLimit === undefined ? {} : { taskFoldHistoryLimit: options.config.progressHistoryLimit }),
      ...(options.config.progressThrottleMs === undefined ? {} : { taskFoldThrottleMs: options.config.progressThrottleMs }),
      ...(options.config.progressMaxSummaries === undefined ? {} : { taskFoldMaxTextSummaries: options.config.progressMaxSummaries }),
      ...(options.cursorStore === undefined ? {} : { cursorStore: options.cursorStore }),
      ...(options.taskFoldStore === undefined ? {} : { taskFoldStore: options.taskFoldStore }),
      onError: error => options.report(error instanceof DingTalkTransportError
        ? `dingtalk4dsh: ${error.code}: ${error.message}`
        : `dingtalk4dsh: SHE error: ${error instanceof Error ? error.message : String(error)}`),
    })
  }

  get state(): string {
    return this.runtime.state
  }

  status(): DingTalkGatewayHealth {
    const probe = this.runtime.probe
    const transport = this.transport.status()
    const processState: ConnectorProcessState = this.startFailure !== null || this.runtime.state === 'unavailable'
      ? 'failed'
      : this.started ? 'running' : 'stopped'
    const transportError = this.lastTransportError ?? (transport.lastError === null
      ? null
      : statusErrorOf(new Error(transport.lastError), 'dingtalk_transport_error', '检查钉钉应用状态与 Stream 长连接'))
    const missing = probe?.missing ?? []
    const capabilityError: ConnectorStatusError | null = missing.length === 0
      ? null
      : {
          code: 'she_capability_missing',
          message: `SHE is missing required capabilities: ${missing.join(', ')}`,
          retryable: false,
          remediation: '升级 SHE 或 dingtalk4dsh 到能力集兼容的版本',
        }
    const sheError = capabilityError ?? (this.runtime.lastError === undefined
      ? null
      : statusErrorOf(this.runtime.lastError, 'she_runtime_error', '检查 SHE socket、token 与 gateway.v1 兼容性'))
    return {
      schema: 1,
      ok: this.started
        && transport.connected
        && !transport.reconnecting
        && this.runtime.state === 'ready'
        && missing.length === 0,
      checkedAt: Date.now(),
      connector: 'dingtalk4dsh',
      channel: 'dingtalk',
      displayName: 'DingTalk',
      version: this.options.version,
      connectorId: this.options.config.connectorId,
      ...(this.options.config.instanceLabel === undefined ? {} : { instanceLabel: this.options.config.instanceLabel }),
      connectorInfo: {
        id: this.options.config.connectorId,
        channel: 'dingtalk',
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
        connected: transport.connected,
        reconnecting: transport.reconnecting,
        accountLabel: maskAccountId(this.options.config.dingtalk.clientId),
        lastInboundAt: transport.lastInboundAt,
        lastOutboundAt: this.lastOutboundAt,
        lastError: transportError,
      },
      platform: {
        connected: transport.connected,
        reconnecting: transport.reconnecting,
        accountLabel: maskAccountId(this.options.config.dingtalk.clientId),
        lastEventAt: transport.lastInboundAt,
        lastError: transportError,
      },
      reconnecting: transport.reconnecting,
      she: {
        reachable: probe !== undefined,
        connected: this.runtime.state === 'ready',
        state: this.runtime.state,
        ...(probe === undefined ? {} : { protocolVersion: probe.welcome.protocolVersion }),
        ...(probe === undefined ? {} : { serverVersion: probe.welcome.serverVersion }),
        capabilities: probe?.welcome.capabilities.values ?? [],
        ...(this.lastHelloAt === null ? {} : { lastHelloAt: this.lastHelloAt }),
        lastTransitionAt: this.runtime.lastTransitionAt,
        lastError: sheError,
      },
      startupFailure: this.startFailure,
      capabilities: this.adapter.descriptor.capabilities.values,
    }
  }

  /** Backward-compatible alias used by the original health endpoint. */
  health(): DingTalkGatewayHealth {
    return this.status()
  }

  /**
   * Connect SHE first, then start the DingTalk transport. Starting transport
   * first would accept messages that cannot yet be delivered to SHE.
   */
  async start(): Promise<SheRuntimeStartResult> {
    if (this.started) throw new Error('DingTalk SHE gateway is already started')
    this.startFailure = null
    const result = await this.runtime.start()
    if (!result.ok) {
      this.startFailure = statusErrorOf(result.failure, result.failure.code, '检查 SHE socket、token 与 gateway.v1 兼容性')
      return result
    }
    try {
      await this.restoreInboundSpool()
      await this.transport.start(async message => await this.acceptInbound(message))
      this.started = true
      this.startedAt = Date.now()
      this.lastHelloAt = Date.now()
      this.options.report(
        `dingtalk4dsh: ready (SHE ${result.probe.welcome.serverVersion})`,
      )
      return result
    } catch (error) {
      this.startFailure = statusErrorOf(error, 'dingtalk_connect_failed', '检查钉钉 Client ID/Secret、机器人能力与 Stream 长连接')
      await this.transport.stop().catch(() => undefined)
      await this.runtime.stop().catch(() => undefined)
      throw error
    }
  }

  /**
   * Persist first, then return so the transport can ACK. Actual SHE work runs
   * on a per-conversation FIFO; only a successful handoff removes the spool.
   */
  private async acceptInbound(message: DingTalkInboundMessage): Promise<void> {
    await this.inboundSpool.save(message)
    this.scheduleInbound(message)
  }

  private scheduleInbound(message: DingTalkInboundMessage): void {
    void this.inboundQueue.enqueue(message.conversationId, async () => {
      try {
        const delivered = await this.handleInbound(message)
        if (delivered) await this.inboundSpool.delete(message.messageId)
      } catch (error) {
        this.options.report(
          `dingtalk4dsh: inbound message failed; kept in spool: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }).catch(error => {
      this.options.report(
        `dingtalk4dsh: inbound queue failure: ${error instanceof Error ? error.message : String(error)}`,
      )
    })
  }

  private async restoreInboundSpool(): Promise<void> {
    const recovered = await this.inboundSpool.loadAll()
    for (const entry of recovered) {
      this.transport.registerInbound?.(entry.message)
      this.options.report(`dingtalk4dsh: recovering spooled inbound message ${entry.message.messageId}`)
      this.scheduleInbound(entry.message)
    }
  }

  private async handleInbound(message: DingTalkInboundMessage): Promise<boolean> {
    if (!isAllowed(
      message,
      this.options.config.dingtalk.senderAllowlist,
      this.options.config.dingtalk.conversationAllowlist,
    )) {
      this.options.report(
        `dingtalk4dsh: message rejected by ACL (conversation=${message.conversationId} sender=${message.senderId})`,
      )
      return true
    }
    if (
      message.conversationType === 'group'
      && this.options.config.dingtalk.requireMention
      && !message.mentionedBot
    ) {
      return true
    }
    const resources = message.resources ?? []
    let attachments: readonly AttachmentRef[] | undefined
    if (resources.length > 0) {
      try {
        attachments = await this.collectInboundAttachments(message, resources)
      } catch (error) {
        await this.notifyInboundAttachmentFailure(message, error)
        return true
      }
    }
    return await this.adapter.dispatchInbound(message, attachments)
  }

  /** Download DingTalk resources and upload their bytes to SHE. */
  private async collectInboundAttachments(
    message: DingTalkInboundMessage,
    resources: readonly DingTalkInboundResource[],
  ): Promise<readonly AttachmentRef[]> {
    const limits = resolveDingTalkInboundAttachmentLimits(this.options.config)
    return await collectSheInboundAttachments({
      resources: resources.map(resource => ({
        type: resource.type,
        fileKey: resource.fileKey,
        ...(resource.fileName === undefined ? {} : { fileName: resource.fileName }),
      })),
      messageId: message.messageId,
      limits,
      beforeDownload: () => this.runtime.assertAttachmentUploadSupported(),
      download: async ({ resource }) => {
        if (this.transport.downloadResource === undefined) {
          throw new DingTalkTransportError(
            'dingtalk_inbound_download_unavailable',
            'DingTalk transport does not support inbound media download',
            false,
          )
        }
        return await this.transport.downloadResource(resource.fileKey, {
          ...(message.robotCode === undefined ? {} : { robotCode: message.robotCode }),
          maxBytes: limits.maxBytes,
        })
      },
      upload: async input => await this.runtime.uploadAttachment(input),
    })
  }

  /** Tell the originating DingTalk conversation why a file could not arrive. */
  private async notifyInboundAttachmentFailure(
    message: DingTalkInboundMessage,
    error: unknown,
  ): Promise<void> {
    const text = formatSheInboundAttachmentError(error, 'zh-CN', 'dingtalk')
    this.options.report(
      `dingtalk4dsh: inbound attachment failed (${message.messageId}): ${error instanceof Error ? error.message : String(error)}`,
    )
    try {
      await this.transport.sendText(this.sendTargetOf(message), text, false)
      this.lastOutboundAt = Date.now()
      this.lastTransportError = null
    } catch (sendError) {
      this.lastTransportError = statusErrorOf(
        sendError,
        'dingtalk_send_failed',
        '检查 sessionWebhook 是否过期以及机器人权限',
      )
      this.options.report(
        `dingtalk4dsh: inbound attachment error could not be sent: ${sendError instanceof Error ? sendError.message : String(sendError)}`,
      )
    }
  }

  private sendTargetOf(message: DingTalkInboundMessage): DingTalkSendTarget {
    return {
      conversationId: message.conversationId,
      conversationType: message.conversationType,
      senderId: message.senderId,
      ...(message.robotCode === undefined ? {} : { robotCode: message.robotCode }),
      ...(message.replyTargetId === undefined ? {} : { replyTargetId: message.replyTargetId }),
      replyToMessageId: message.messageId,
    }
  }

  async stop(): Promise<void> {
    this.started = false
    this.startedAt = undefined
    this.lastHelloAt = null
    await this.transport.stop().catch(() => undefined)
    await Promise.race([
      this.inboundQueue.drain(),
      new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 5_000)
        timer.unref?.()
      }),
    ])
    await this.runtime.stop().catch(() => undefined)
    this.activeClient = undefined
  }
}
