/**
 * DingTalk Stream Mode transport.
 *
 * This adapter deliberately keeps the official `dingtalk-stream` SDK behind a
 * lazy, narrow boundary:
 * - the connector can be built/tested without the SDK installed;
 * - inbound SDK payloads are normalized before entering SHE mapping;
 * - outbound text uses the per-message `sessionWebhook` returned by DingTalk.
 *
 * Initial scope is text replies to recent robot messages. If the session
 * webhook expires, delivery fails explicitly. A future OpenAPI sender can be
 * added behind the same DingTalkRenderPort.
 * @module feishu4dsh/platforms/dingtalk/stream-transport
 */

import { createRequire } from 'node:module'
import type {
  DingTalkInboundMessage,
  DingTalkSendTarget,
  DingTalkTransport,
  DingTalkTransportStatus,
} from './types.js'

interface DingTalkSdkDownstream {
  readonly headers: {
    readonly messageId: string
    readonly topic?: string
  }
  readonly data: string
}

interface DingTalkSdkClient {
  readonly connected?: boolean
  readonly registered?: boolean
  readonly reconnecting?: boolean
  registerCallbackListener(topic: string, callback: (message: DingTalkSdkDownstream) => void): unknown
  connect(): Promise<void>
  disconnect(): void
  socketCallBackResponse(messageId: string, result: unknown): void
}

interface DingTalkSdkModule {
  readonly DWClient: new (options: {
    readonly clientId: string
    readonly clientSecret: string
    readonly debug?: boolean
  }) => DingTalkSdkClient
  readonly TOPIC_ROBOT: string
}

export interface DingTalkStreamTransportOptions {
  readonly clientId: string
  readonly clientSecret: string
  readonly report?: (line: string) => void
  /** Injection seams for tests; production lazy-loads the official SDK. */
  readonly loadSdk?: () => DingTalkSdkModule
  readonly fetch?: typeof fetch
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function stringOf(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function booleanOf(value: unknown): boolean {
  return value === true || value === 'true' || value === 1
}

/**
 * Convert one official DingTalk robot callback into the connector-neutral
 * inbound shape. Unsupported message types return undefined rather than
 * fabricating text.
 */
export function normalizeDingTalkRobotMessage(raw: unknown): DingTalkInboundMessage | undefined {
  const payload = recordOf(raw)
  if (payload === undefined || payload.msgtype !== 'text') return undefined
  const text = recordOf(payload.text)?.content
  if (typeof text !== 'string' || text.trim() === '') return undefined
  const messageId = stringOf(payload.msgId)
  const senderId = stringOf(payload.senderStaffId) ?? stringOf(payload.senderId)
  const conversationId = stringOf(payload.conversationId)
  if (messageId === undefined || senderId === undefined || conversationId === undefined) return undefined
  const conversationType = payload.conversationType === '1' ? 'single' : 'group'
  const senderName = stringOf(payload.senderNick)
  const robotCode = stringOf(payload.robotCode)
  const replyWebhook = stringOf(payload.sessionWebhook)
  const createAt = typeof payload.createAt === 'number' && Number.isFinite(payload.createAt)
    ? payload.createAt
    : undefined
  return {
    messageId,
    conversationId,
    conversationType,
    senderId,
    ...(senderName === undefined ? {} : { senderName }),
    text,
    mentionedBot: conversationType === 'single' || booleanOf(payload.isInAtList),
    ...(robotCode === undefined ? {} : { robotCode }),
    ...(createAt === undefined ? {} : { createAt }),
    ...(replyWebhook === undefined ? {} : { replyWebhook }),
  }
}

function validateDingTalkSessionUrl(value: string | undefined): string {
  if (value === undefined) throw new Error('DingTalk reply webhook is unavailable for this target')
  let url: URL
  try { url = new URL(value) } catch { throw new Error('DingTalk reply webhook is invalid') }
  if (url.protocol !== 'https:') throw new Error('DingTalk reply webhook must use https')
  return url.toString()
}

/**
 * Stream Mode transport using the official `dingtalk-stream` SDK.
 *
 * The SDK is an optional runtime dependency. Missing installation produces a
 * clear operator error instead of crashing module import.
 */
export class DingTalkStreamTransport implements DingTalkTransport {
  private sdkClient: DingTalkSdkClient | undefined
  private onMessage: ((message: DingTalkInboundMessage) => void) | undefined
  private connected = false
  private lastError: string | null = null
  private lastInboundAt: number | null = null
  private readonly replyWebhooks = new Map<string, string>()
  private readonly conversationWebhooks = new Map<string, string>()
  private sdk: DingTalkSdkModule | undefined
  private readonly fetcher: typeof fetch

  constructor(private readonly options: DingTalkStreamTransportOptions) {
    this.fetcher = options.fetch ?? fetch
  }

  private loadOfficialSdk(): DingTalkSdkModule {
    const require = createRequire(import.meta.url)
    try {
      return require('dingtalk-stream') as DingTalkSdkModule
    } catch (error) {
      throw new Error(
        'dingtalk-stream is not installed; install the official DingTalk Stream SDK before starting the connector: '
        + (error instanceof Error ? error.message : String(error)),
      )
    }
  }

  async start(onMessage: (message: DingTalkInboundMessage) => void): Promise<void> {
    if (this.sdkClient !== undefined) throw new Error('DingTalk Stream transport is already started')
    this.onMessage = onMessage
    const sdk = this.sdk ?? (this.sdk = this.options.loadSdk?.() ?? this.loadOfficialSdk())
    const client = new sdk.DWClient({
      clientId: this.options.clientId,
      clientSecret: this.options.clientSecret,
      debug: false,
    })
    client.registerCallbackListener(sdk.TOPIC_ROBOT, downstream => {
      // ACK before parsing/forwarding. SHE work is asynchronous and DingTalk
      // must not redeliver the same message while the agent is running.
      try { client.socketCallBackResponse(downstream.headers.messageId, {}) } catch { /* best effort Ack */ }
      try {
        const parsed = JSON.parse(downstream.data) as unknown
        const message = normalizeDingTalkRobotMessage(parsed)
        if (message === undefined) {
          this.options.report?.('dingtalk4dsh: ignored unsupported non-text robot message')
          return
        }
        this.lastInboundAt = Date.now()
        if (message.replyWebhook !== undefined) {
          this.replyWebhooks.set(message.messageId, message.replyWebhook)
          this.conversationWebhooks.set(message.conversationId, message.replyWebhook)
          this.trimWebhookMaps()
        }
        this.onMessage?.(message)
      } catch (error) {
        this.lastError = error instanceof Error ? error.message : String(error)
        this.options.report?.(`dingtalk4dsh: inbound callback failed: ${this.lastError}`)
      }
    })
    this.sdkClient = client
    try {
      await client.connect()
      this.connected = true
    } catch (error) {
      this.connected = false
      this.lastError = error instanceof Error ? error.message : String(error)
      this.sdkClient = undefined
      client.disconnect()
      throw error
    }
  }

  private trimWebhookMaps(): void {
    while (this.replyWebhooks.size > 512) {
      const oldest = this.replyWebhooks.keys().next()
      if (oldest.done === true) break
      this.replyWebhooks.delete(oldest.value)
    }
    while (this.conversationWebhooks.size > 512) {
      const oldest = this.conversationWebhooks.keys().next()
      if (oldest.done === true) break
      this.conversationWebhooks.delete(oldest.value)
    }
  }

  private webhookFor(target: DingTalkSendTarget): string | undefined {
    if (target.replyToMessageId !== undefined) {
      const byMessage = this.replyWebhooks.get(target.replyToMessageId)
      if (byMessage !== undefined) return byMessage
    }
    return this.conversationWebhooks.get(target.conversationId)
  }

  async sendText(
    target: DingTalkSendTarget,
    text: string,
    markdown: boolean,
  ): Promise<{ readonly messageId?: string } | void> {
    const webhook = validateDingTalkSessionUrl(this.webhookFor(target))
    const body = markdown
      ? { msgtype: 'markdown', markdown: { title: 'Agent', text } }
      : { msgtype: 'text', text: { content: text } }
    let response: Response
    try {
      response = await this.fetcher(webhook, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      })
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error)
      throw error
    }
    const raw = await response.text().catch(() => '')
    let payload: Record<string, unknown> | undefined
    try { payload = raw === '' ? undefined : recordOf(JSON.parse(raw)) } catch { payload = undefined }
    const errcode = payload?.errcode
    if (!response.ok || (typeof errcode === 'number' && errcode !== 0)) {
      const message = typeof payload?.errmsg === 'string' ? payload.errmsg : `HTTP ${String(response.status)}`
      this.lastError = `DingTalk reply failed: ${message}`
      throw new Error(this.lastError)
    }
    return undefined
  }

  async stop(): Promise<void> {
    const client = this.sdkClient
    this.sdkClient = undefined
    this.connected = false
    this.onMessage = undefined
    this.replyWebhooks.clear()
    this.conversationWebhooks.clear()
    try { client?.disconnect() } catch { /* best effort */ }
  }

  status(): DingTalkTransportStatus {
    return {
      connected: this.connected && this.sdkClient !== undefined && this.sdkClient.connected !== false,
      lastError: this.lastError,
      lastInboundAt: this.lastInboundAt,
      reconnecting: this.sdkClient?.reconnecting === true,
    }
  }
}
