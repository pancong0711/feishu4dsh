/**
 * DingTalk Stream Mode transport.
 *
 * This adapter deliberately keeps the official `dingtalk-stream` SDK behind a
 * lazy, narrow boundary:
 * - the connector can be built/tested without the SDK installed;
 * - inbound SDK payloads are normalized before entering SHE/DSH mapping;
 * - inbound callbacks are ACKed only after the caller durably accepts the
 *   message, so a crash no longer silently loses DingTalk work;
 * - outbound text uses a TTL-bounded per-message `sessionWebhook` registry.
 *
 * Initial scope is text replies to recent robot messages. A future OpenAPI
 * sender can be added behind the same DingTalkRenderPort for long-running
 * tasks whose sessionWebhook has expired.
 * @module feishu4dsh/platforms/dingtalk/stream-transport
 */

import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { splitWithCodeFences } from '../../util.js'
import { DingTalkTransportError } from './errors.js'
import { DingTalkFileApi } from './file-api.js'
import { DingTalkCardApi } from './card-api.js'
import {
  describeDingTalkNetworkError,
  postJsonToDingTalkWebhook,
  postJsonWithFetch,
  type DingTalkWebhookResponse,
} from './webhook-http.js'
import type {
  DingTalkCardContentInput,
  DingTalkCardMode,
  DingTalkInboundMessage,
  DingTalkInboundResource,
  DingTalkOutboundFile,
  DingTalkResourceDownloadOptions,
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
  /** Test seam for the text webhook POST path. */
  readonly postJson?: (url: string, body: string, timeoutMs: number) => Promise<DingTalkWebhookResponse>
  readonly now?: () => number
  readonly sleep?: (ms: number) => Promise<void>
  /** Conservative bound for DingTalk's transient sessionWebhook. */
  readonly webhookTtlMs?: number
  readonly webhookMaxEntries?: number
  readonly allowedWebhookHosts?: readonly string[]
  readonly maxTextChars?: number
  readonly sendMaxAttempts?: number
  readonly sendRetryBaseMs?: number
  readonly sendMinIntervalMs?: number
  /** Fallback robotCode for enterprise-robot file sends. */
  readonly robotCode?: string
  /** Injection seams for file API tests. */
  readonly fileApi?: Pick<DingTalkFileApi, 'sendFile'>
    & Partial<Pick<DingTalkFileApi, 'downloadMessageFile'>>
  readonly apiBaseUrl?: string
  readonly oapiBaseUrl?: string
  /** Host suffixes trusted for DingTalk-issued inbound download URLs. */
  readonly allowedDownloadHosts?: readonly string[]
  /** Native AI Card mode; `auto` tries cards and falls back to text. */
  readonly cardMode?: DingTalkCardMode
  readonly cardTemplateId?: string
  readonly cardMaxContentChars?: number
  /** Injection seam for card API tests. */
  readonly cardApi?: Pick<DingTalkCardApi, 'createAndDeliverCard' | 'updateCard'>
    & Partial<Pick<DingTalkCardApi, 'streamCard'>>
}

interface WebhookTarget {
  readonly id: string
  readonly conversationId: string
  readonly messageId: string
  readonly webhook: string
  readonly createdAt: number
  readonly expiresAt: number
  lastUsedAt: number
}

const DEFAULT_ALLOWED_WEBHOOK_HOSTS: readonly string[] = ['oapi.dingtalk.com']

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

function delay(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise(resolve => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

function numberOf(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value)
  return undefined
}

function escapeAttribute(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function parseJsonRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'string') return recordOf(value)
  try {
    return recordOf(JSON.parse(value))
  } catch {
    return undefined
  }
}

function firstString(record: Record<string, unknown> | undefined, keys: readonly string[]): string | undefined {
  if (record === undefined) return undefined
  for (const key of keys) {
    const value = stringOf(record[key])
    if (value !== undefined) return value
  }
  return undefined
}

function inboundPlaceholder(resource: DingTalkInboundResource): string {
  const name = resource.fileName === undefined ? '' : ` name="${escapeAttribute(resource.fileName)}"`
  const duration = resource.durationMs === undefined ? '' : ` duration="${String(resource.durationMs)}ms"`
  switch (resource.type) {
    case 'image':
      return `![image](${resource.fileKey})`
    case 'audio':
      return `<audio key="${escapeAttribute(resource.fileKey)}"${duration}/>`
    case 'video':
      return `<video key="${escapeAttribute(resource.fileKey)}"${name}${duration}/>`
    case 'file':
    case 'sticker':
    default:
      return `<file key="${escapeAttribute(resource.fileKey)}"${name}/>`
  }
}

function baseInboundMessage(payload: Record<string, unknown>): Omit<DingTalkInboundMessage, 'text'> | undefined {
  const messageId = stringOf(payload.msgId)
  const senderId = stringOf(payload.senderStaffId) ?? stringOf(payload.senderId)
  const conversationId = stringOf(payload.conversationId)
  if (messageId === undefined || senderId === undefined || conversationId === undefined) return undefined
  const conversationType = payload.conversationType === '1' ? 'single' : 'group'
  const senderName = stringOf(payload.senderNick)
  const robotCode = stringOf(payload.robotCode)
  const replyWebhook = stringOf(payload.sessionWebhook)
  const createAt = numberOf(payload.createAt)
  return {
    messageId,
    conversationId,
    conversationType,
    senderId,
    ...(senderName === undefined ? {} : { senderName }),
    mentionedBot: conversationType === 'single' || booleanOf(payload.isInAtList),
    ...(robotCode === undefined ? {} : { robotCode }),
    ...(createAt === undefined ? {} : { createAt }),
    ...(replyWebhook === undefined ? {} : { replyWebhook }),
  }
}

function normalizeRichText(payload: Record<string, unknown>): { text: string; resources: readonly DingTalkInboundResource[] } | undefined {
  let items: unknown[] | undefined
  if (Array.isArray(payload.content)) items = payload.content
  const contentRecord = parseJsonRecord(payload.content)
  if (items === undefined && Array.isArray(contentRecord?.richText)) items = contentRecord.richText
  else if (items === undefined && Array.isArray(payload.richText)) items = payload.richText
  else if (typeof payload.content === 'string') {
    try {
      const parsed = JSON.parse(payload.content) as unknown
      if (Array.isArray(parsed)) items = parsed
      else if (Array.isArray(recordOf(parsed)?.richText)) items = recordOf(parsed)?.richText as unknown[]
    } catch {
      items = undefined
    }
  }
  if (items === undefined) return undefined
  const parts: string[] = []
  const resources: DingTalkInboundResource[] = []
  for (const item of items) {
    if (typeof item === 'string') {
      if (item !== '') parts.push(item)
      continue
    }
    const record = recordOf(item)
    if (record === undefined) continue
    const text = typeof record.text === 'string' && record.text !== '' ? record.text : undefined
    if (text !== undefined) parts.push(text)
    const downloadCode = firstString(record, ['downloadCode', 'download_code', 'pictureDownloadCode'])
    if (downloadCode === undefined) continue
    const fileName = firstString(record, ['fileName', 'file_name'])
    const kind = stringOf(record.type)?.toLowerCase()
    const isPicture = kind === 'picture' || kind === 'image' || stringOf(record.pictureDownloadCode) !== undefined
    const resourceType: DingTalkInboundResource['type'] = kind === 'video'
      ? 'video'
      : kind === 'audio'
        ? 'audio'
        : kind === 'file'
          ? 'file'
          : isPicture
            ? 'image'
            : fileName !== undefined ? 'file' : 'image'
    const resource: DingTalkInboundResource = {
      type: resourceType,
      fileKey: downloadCode,
      ...(fileName === undefined ? {} : { fileName }),
    }
    resources.push(resource)
    parts.push(inboundPlaceholder(resource))
  }
  const text = parts.join('')
  if (text.trim() === '' && resources.length === 0) return undefined
  return { text, resources }
}

/**
 * Convert one official DingTalk robot callback into the connector-neutral
 * inbound shape. Text, file, picture, audio, video and rich-text callbacks are
 * normalized; unsupported message types return undefined rather than
 * fabricating text.
 */
export function normalizeDingTalkRobotMessage(raw: unknown): DingTalkInboundMessage | undefined {
  const payload = recordOf(raw)
  if (payload === undefined) return undefined
  const msgtype = stringOf(payload.msgtype)?.toLowerCase()
  if (msgtype === undefined) return undefined
  const base = baseInboundMessage(payload)
  if (base === undefined) return undefined

  if (msgtype === 'text') {
    const text = recordOf(payload.text)?.content
    if (typeof text !== 'string' || text.trim() === '') return undefined
    return { ...base, text }
  }

  const content = parseJsonRecord(payload.content)

  if (msgtype === 'file' || msgtype === 'audio' || msgtype === 'video') {
    const downloadCode = firstString(content, ['downloadCode', 'download_code'])
      ?? firstString(payload, ['downloadCode', 'download_code', 'fileDownloadCode'])
    if (downloadCode === undefined) return undefined
    const fileName = firstString(content, ['fileName', 'file_name']) ?? firstString(payload, ['fileName', 'file_name'])
    const durationMs = numberOf(content?.duration) ?? numberOf(content?.durationMs) ?? numberOf(payload.duration)
    const resource: DingTalkInboundResource = {
      type: msgtype,
      fileKey: downloadCode,
      ...(fileName === undefined ? {} : { fileName }),
      ...(durationMs === undefined ? {} : { durationMs }),
    }
    return {
      ...base,
      text: inboundPlaceholder(resource),
      resources: [resource],
    }
  }

  if (msgtype === 'picture' || msgtype === 'image') {
    const downloadCode = firstString(content, ['downloadCode', 'download_code', 'pictureDownloadCode'])
      ?? firstString(payload, ['downloadCode', 'download_code', 'pictureDownloadCode'])
    if (downloadCode === undefined) return undefined
    const fileName = firstString(content, ['fileName', 'file_name']) ?? firstString(payload, ['fileName', 'file_name'])
    const resource: DingTalkInboundResource = {
      type: 'image',
      fileKey: downloadCode,
      ...(fileName === undefined ? {} : { fileName }),
    }
    return {
      ...base,
      text: inboundPlaceholder(resource),
      resources: [resource],
    }
  }

  if (msgtype === 'richtext' || msgtype === 'rich_text' || msgtype === 'rich-text') {
    const rich = normalizeRichText(payload)
    if (rich === undefined) return undefined
    return {
      ...base,
      text: rich.text,
      ...(rich.resources.length === 0 ? {} : { resources: rich.resources }),
    }
  }

  return undefined
}

/** Bounded dedupe set used for inbound callback idempotency. */
class RecentIds {
  private readonly ids = new Set<string>()
  private readonly order: string[] = []

  constructor(private readonly limit: number) {}

  has(id: string): boolean {
    return this.ids.has(id)
  }

  add(id: string): void {
    if (this.ids.has(id)) return
    this.ids.add(id)
    this.order.push(id)
    while (this.order.length > this.limit) {
      const oldest = this.order.shift()
      if (oldest !== undefined) this.ids.delete(oldest)
    }
  }
}

/**
 * Stream Mode transport using the official `dingtalk-stream` SDK.
 *
 * The SDK is an optional runtime dependency. Missing installation produces a
 * clear operator error instead of crashing module import.
 */
export class DingTalkStreamTransport implements DingTalkTransport {
  private sdkClient: DingTalkSdkClient | undefined
  private onMessage: ((message: DingTalkInboundMessage) => void | Promise<void>) | undefined
  private connected = false
  private lastError: string | null = null
  private lastInboundAt: number | null = null
  private readonly targets = new Map<string, WebhookTarget>()
  private readonly messageTargets = new Map<string, string>()
  private readonly conversationTargets = new Map<string, string>()
  private readonly seenInbound = new RecentIds(2_048)
  private readonly inFlightInbound = new Set<string>()
  private readonly sendTails = new Map<string, Promise<void>>()
  private readonly nextSendAt = new Map<string, number>()
  private sdk: DingTalkSdkModule | undefined
  private readonly fetcher: typeof fetch
  private readonly now: () => number
  private readonly sleep: (ms: number) => Promise<void>
  private readonly webhookTtlMs: number
  private readonly webhookMaxEntries: number
  private readonly allowedWebhookHosts: readonly string[]
  private readonly maxTextChars: number
  private readonly sendMaxAttempts: number
  private readonly sendRetryBaseMs: number
  private readonly sendMinIntervalMs: number
  private readonly fileApi: Pick<DingTalkFileApi, 'sendFile'>
    & Partial<Pick<DingTalkFileApi, 'downloadMessageFile'>>
  /** Present only when native AI Card mode is active. */
  readonly sendCard?: (
    target: DingTalkSendTarget,
    input: DingTalkCardContentInput,
  ) => Promise<{ readonly messageId?: string } | void>
  readonly updateCard?: (messageId: string, input: DingTalkCardContentInput) => Promise<void>

  constructor(private readonly options: DingTalkStreamTransportOptions) {
    this.fetcher = options.fetch ?? fetch
    this.now = options.now ?? Date.now
    this.sleep = options.sleep ?? delay
    this.webhookTtlMs = options.webhookTtlMs ?? 90 * 60 * 1_000
    this.webhookMaxEntries = Math.max(1, options.webhookMaxEntries ?? 512)
    this.allowedWebhookHosts = options.allowedWebhookHosts?.length
      ? options.allowedWebhookHosts
      : DEFAULT_ALLOWED_WEBHOOK_HOSTS
    this.maxTextChars = Math.max(1, options.maxTextChars ?? 3_000)
    this.sendMaxAttempts = Math.max(1, options.sendMaxAttempts ?? 3)
    this.sendRetryBaseMs = Math.max(0, options.sendRetryBaseMs ?? 250)
    this.sendMinIntervalMs = Math.max(0, options.sendMinIntervalMs ?? 100)
    this.fileApi = options.fileApi ?? new DingTalkFileApi({
      clientId: options.clientId,
      clientSecret: options.clientSecret,
      ...(options.robotCode === undefined ? {} : { robotCode: options.robotCode }),
      ...(options.report === undefined ? {} : { report: options.report }),
      ...(options.now === undefined ? {} : { now: options.now }),
      ...(options.apiBaseUrl === undefined ? {} : { apiBaseUrl: options.apiBaseUrl }),
      ...(options.oapiBaseUrl === undefined ? {} : { oapiBaseUrl: options.oapiBaseUrl }),
      ...(options.allowedDownloadHosts === undefined ? {} : { allowedDownloadHosts: options.allowedDownloadHosts }),
      fetch: this.fetcher,
    })
    const cardApi = options.cardApi ?? ((options.cardMode ?? 'auto') === 'off'
      ? undefined
      : new DingTalkCardApi({
          clientId: options.clientId,
          clientSecret: options.clientSecret,
          ...(options.robotCode === undefined ? {} : { robotCode: options.robotCode }),
          ...(options.cardTemplateId === undefined ? {} : { templateId: options.cardTemplateId }),
          ...(options.cardMaxContentChars === undefined ? {} : { maxContentChars: options.cardMaxContentChars }),
          fetch: this.fetcher,
          ...(options.report === undefined ? {} : { report: options.report }),
          ...(options.now === undefined ? {} : { now: options.now }),
          ...(options.apiBaseUrl === undefined ? {} : { apiBaseUrl: options.apiBaseUrl }),
        }))
    if (cardApi !== undefined) {
      this.sendCard = async (target, input) => {
        try {
          const result = await this.enqueueSend(target.conversationId, async () =>
            await cardApi.createAndDeliverCard(target, input))
          this.lastError = null
          return { messageId: result.outTrackId }
        } catch (error) {
          this.lastError = error instanceof Error ? error.message : String(error)
          throw error
        }
      }
      this.updateCard = async (messageId, input) => {
        try {
          await cardApi.updateCard(messageId, input)
          this.lastError = null
        } catch (error) {
          this.lastError = error instanceof Error ? error.message : String(error)
          throw error
        }
      }
    }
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

  private validateSessionUrl(value: string | undefined): string {
    if (value === undefined) {
      throw new DingTalkTransportError(
        'dingtalk_session_webhook_expired',
        'DingTalk sessionWebhook is unavailable for this target',
        true,
      )
    }
    let url: URL
    try { url = new URL(value) } catch {
      throw new DingTalkTransportError(
        'dingtalk_session_webhook_invalid',
        'DingTalk sessionWebhook is invalid',
        false,
      )
    }
    if (url.protocol !== 'https:') {
      throw new DingTalkTransportError(
        'dingtalk_session_webhook_invalid',
        'DingTalk sessionWebhook must use https',
        false,
      )
    }
    const hostname = url.hostname.toLowerCase()
    const trusted = this.allowedWebhookHosts.some(host => {
      const normalized = host.trim().toLowerCase()
      return normalized !== '' && (hostname === normalized || hostname.endsWith(`.${normalized}`))
    })
    if (!trusted) {
      throw new DingTalkTransportError(
        'dingtalk_session_webhook_host_not_allowed',
        `DingTalk sessionWebhook host is not allowed: ${hostname}`,
        false,
      )
    }
    return url.toString()
  }

  private registerTarget(message: DingTalkInboundMessage): DingTalkInboundMessage {
    if (message.replyWebhook === undefined) return message
    let webhook: string
    try {
      webhook = this.validateSessionUrl(message.replyWebhook)
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error)
      this.options.report?.(`dingtalk4dsh: ignored invalid sessionWebhook: ${this.lastError}`)
      return message
    }
    const id = message.replyTargetId ?? `dt-target:${randomUUID()}`
    const now = this.now()
    const target: WebhookTarget = {
      id,
      conversationId: message.conversationId,
      messageId: message.messageId,
      webhook,
      createdAt: now,
      expiresAt: now + this.webhookTtlMs,
      lastUsedAt: now,
    }
    this.targets.set(id, target)
    this.messageTargets.set(message.messageId, id)
    this.conversationTargets.set(message.conversationId, id)
    this.trimTargets()
    return { ...message, replyTargetId: id }
  }

  /** Register one recovered spool message without a new SDK callback. */
  registerInbound(message: DingTalkInboundMessage): void {
    this.registerTarget(message)
    this.seenInbound.add(message.messageId)
  }

  private trimTargets(): void {
    const now = this.now()
    for (const [id, target] of this.targets) {
      if (target.expiresAt > now) continue
      this.targets.delete(id)
      if (this.messageTargets.get(target.messageId) === id) this.messageTargets.delete(target.messageId)
      if (this.conversationTargets.get(target.conversationId) === id) this.conversationTargets.delete(target.conversationId)
    }
    while (this.targets.size > this.webhookMaxEntries) {
      const oldest = this.targets.keys().next()
      if (oldest.done === true) break
      const target = this.targets.get(oldest.value)
      this.targets.delete(oldest.value)
      if (target !== undefined) {
        if (this.messageTargets.get(target.messageId) === target.id) this.messageTargets.delete(target.messageId)
        if (this.conversationTargets.get(target.conversationId) === target.id) this.conversationTargets.delete(target.conversationId)
      }
    }
  }

  private lookupTarget(id: string | undefined): WebhookTarget | undefined {
    if (id === undefined) return undefined
    const target = this.targets.get(id)
    if (target === undefined) return undefined
    if (target.expiresAt <= this.now()) {
      this.targets.delete(id)
      if (this.messageTargets.get(target.messageId) === id) this.messageTargets.delete(target.messageId)
      if (this.conversationTargets.get(target.conversationId) === id) this.conversationTargets.delete(target.conversationId)
      return undefined
    }
    return target
  }

  private webhookFor(target: DingTalkSendTarget): { readonly webhook: string; readonly target?: WebhookTarget } {
    let entry = this.lookupTarget(target.replyTargetId)
    if (entry === undefined && target.replyToMessageId !== undefined) {
      entry = this.lookupTarget(this.messageTargets.get(target.replyToMessageId))
    }
    if (entry === undefined) {
      entry = this.lookupTarget(this.conversationTargets.get(target.conversationId))
    }
    if (entry === undefined) {
      throw new DingTalkTransportError(
        'dingtalk_session_webhook_expired',
        'DingTalk sessionWebhook is unavailable or expired for this conversation',
        true,
      )
    }
    return { webhook: this.validateSessionUrl(entry.webhook), target: entry }
  }

  private acknowledge(client: DingTalkSdkClient, messageId: string): void {
    try { client.socketCallBackResponse(messageId, {}) } catch { /* best effort ACK */ }
  }

  private async handleDownstream(client: DingTalkSdkClient, downstream: DingTalkSdkDownstream): Promise<void> {
    let parsed: unknown
    try {
      parsed = JSON.parse(downstream.data) as unknown
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error)
      this.options.report?.(`dingtalk4dsh: malformed inbound callback acknowledged: ${this.lastError}`)
      this.acknowledge(client, downstream.headers.messageId)
      return
    }
    const normalized = normalizeDingTalkRobotMessage(parsed)
    if (normalized === undefined) {
      this.options.report?.('dingtalk4dsh: ignored unsupported robot message')
      this.acknowledge(client, downstream.headers.messageId)
      return
    }
    const message = this.registerTarget(normalized)
    if (this.seenInbound.has(message.messageId) || this.inFlightInbound.has(message.messageId)) {
      this.acknowledge(client, downstream.headers.messageId)
      return
    }
    this.inFlightInbound.add(message.messageId)
    try {
      if (this.onMessage === undefined) throw new Error('DingTalk inbound callback is not configured')
      await this.onMessage(message)
      this.seenInbound.add(message.messageId)
      this.inFlightInbound.delete(message.messageId)
      this.lastInboundAt = this.now()
      this.acknowledge(client, downstream.headers.messageId)
    } catch (error) {
      this.inFlightInbound.delete(message.messageId)
      this.lastError = error instanceof Error ? error.message : String(error)
      this.options.report?.(`dingtalk4dsh: inbound callback failed (will not ACK): ${this.lastError}`)
    }
  }

  async start(onMessage: (message: DingTalkInboundMessage) => void | Promise<void>): Promise<void> {
    if (this.sdkClient !== undefined) throw new Error('DingTalk Stream transport is already started')
    this.onMessage = onMessage
    const sdk = this.sdk ?? (this.sdk = this.options.loadSdk?.() ?? this.loadOfficialSdk())
    const client = new sdk.DWClient({
      clientId: this.options.clientId,
      clientSecret: this.options.clientSecret,
      debug: false,
    })
    client.registerCallbackListener(sdk.TOPIC_ROBOT, downstream => {
      void this.handleDownstream(client, downstream)
    })
    this.sdkClient = client
    try {
      await client.connect()
      this.connected = true
      this.lastError = null
    } catch (error) {
      this.connected = false
      this.lastError = error instanceof Error ? error.message : String(error)
      this.sdkClient = undefined
      client.disconnect()
      throw error
    }
  }

  private safeError(error: unknown, webhook?: string): string {
    const raw = error instanceof Error ? error.message : String(error)
    return webhook === undefined || webhook === '' ? raw : raw.split(webhook).join('[REDACTED_WEBHOOK]')
  }

  private async postChunk(
    target: DingTalkSendTarget,
    text: string,
    markdown: boolean,
  ): Promise<void> {
    const resolved = this.webhookFor(target)
    const body = markdown
      ? { msgtype: 'markdown', markdown: { title: 'Agent', text } }
      : { msgtype: 'text', text: { content: text } }
    const payloadText = JSON.stringify(body)
    let response: DingTalkWebhookResponse
    try {
      if (this.options.postJson !== undefined) {
        response = await this.options.postJson(resolved.webhook, payloadText, 15_000)
      } else if (this.options.fetch !== undefined) {
        response = await postJsonWithFetch(this.options.fetch, resolved.webhook, payloadText, 15_000)
      } else {
        response = await postJsonToDingTalkWebhook(resolved.webhook, payloadText, 15_000)
      }
    } catch (error) {
      throw new DingTalkTransportError(
        'dingtalk_reply_network_error',
        `DingTalk reply request failed: ${describeDingTalkNetworkError(error)}`,
        true,
      )
    }
    const raw = response.text
    let payload: Record<string, unknown> | undefined
    try { payload = raw === '' ? undefined : recordOf(JSON.parse(raw)) } catch { payload = undefined }
    const errcode = payload?.errcode
    if (response.status < 200 || response.status >= 300) {
      const message = typeof payload?.errmsg === 'string'
        ? this.safeError(payload.errmsg, resolved.webhook)
        : `HTTP ${String(response.status)}`
      throw new DingTalkTransportError(
        'dingtalk_reply_http_error',
        `DingTalk reply failed: ${message}`,
        response.status === 429 || response.status >= 500,
        response.status,
      )
    }
    if (typeof errcode !== 'number') {
      throw new DingTalkTransportError(
        'dingtalk_reply_invalid_response',
        'DingTalk reply returned an empty or malformed response',
        true,
        response.status,
      )
    }
    if (errcode !== 0) {
      const message = typeof payload?.errmsg === 'string'
        ? this.safeError(payload.errmsg, resolved.webhook)
        : `errcode ${String(errcode)}`
      throw new DingTalkTransportError(
        'dingtalk_reply_api_error',
        `DingTalk reply failed: ${message}`,
        false,
        response.status,
      )
    }
    if (resolved.target !== undefined) resolved.target.lastUsedAt = this.now()
  }

  private async sendWithRetry(target: DingTalkSendTarget, text: string, markdown: boolean): Promise<void> {
    let lastFailure: DingTalkTransportError | undefined
    for (let attempt = 1; attempt <= this.sendMaxAttempts; attempt += 1) {
      try {
        await this.postChunk(target, text, markdown)
        this.lastError = null
        return
      } catch (error) {
        const failure = error instanceof DingTalkTransportError
          ? error
          : new DingTalkTransportError(
              'dingtalk_reply_failed',
              this.safeError(error),
              false,
            )
        lastFailure = failure
        this.lastError = failure.message
        if (!failure.retryable || attempt >= this.sendMaxAttempts) throw failure
        this.options.report?.(
          `dingtalk4dsh: send attempt ${String(attempt)}/${String(this.sendMaxAttempts)} failed, retrying: ${failure.message}`,
        )
        await this.sleep(this.sendRetryBaseMs * (2 ** (attempt - 1)))
      }
    }
    throw lastFailure ?? new DingTalkTransportError('dingtalk_reply_failed', 'DingTalk reply failed', false)
  }

  private enqueueSend<T>(conversationId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.sendTails.get(conversationId) ?? Promise.resolve()
    const result = previous.catch(() => undefined).then(async () => {
      const waitMs = Math.max(0, (this.nextSendAt.get(conversationId) ?? 0) - this.now())
      if (waitMs > 0) await this.sleep(waitMs)
      try {
        return await work()
      } finally {
        this.nextSendAt.set(conversationId, this.now() + this.sendMinIntervalMs)
      }
    })
    const tail = result.then(() => undefined, () => undefined)
    this.sendTails.set(conversationId, tail)
    void tail.then(() => {
      if (this.sendTails.get(conversationId) === tail) this.sendTails.delete(conversationId)
    })
    return result
  }

  async sendText(
    target: DingTalkSendTarget,
    text: string,
    markdown: boolean,
  ): Promise<{ readonly messageId?: string } | void> {
    if (text.trim() === '') return
    const chunks = splitWithCodeFences(text, this.maxTextChars)
    await this.enqueueSend(target.conversationId, async () => {
      for (let index = 0; index < chunks.length; index += 1) {
        const chunk = chunks[index] ?? ''
        if (chunk !== '') await this.sendWithRetry(target, chunk, markdown)
        if (index + 1 < chunks.length) await this.sleep(this.sendMinIntervalMs)
      }
    })
    return undefined
  }

  async sendFile(
    target: DingTalkSendTarget,
    file: DingTalkOutboundFile,
  ): Promise<{ readonly messageId?: string } | void> {
    return await this.enqueueSend(target.conversationId, async () => await this.fileApi.sendFile(target, file))
  }

  async downloadResource(
    fileKey: string,
    options: DingTalkResourceDownloadOptions = {},
  ): Promise<Buffer> {
    if (this.fileApi.downloadMessageFile === undefined) {
      throw new DingTalkTransportError(
        'dingtalk_inbound_download_unavailable',
        'DingTalk inbound media download is unavailable in this transport',
        false,
      )
    }
    // Prefer the robotCode carried by the inbound message, then the explicit
    // DINGTALK_ROBOT_CODE config. Internal-app robots use their AppKey
    // (clientId) as robotCode (the official DingTalk SDKs do the same), so use
    // it as the final fallback instead of failing when callbacks omit it.
    const robotCode = [options.robotCode, this.options.robotCode, this.options.clientId]
      .map(value => (typeof value === 'string' ? value.trim() : ''))
      .find(value => value !== '')
    if (robotCode === undefined) {
      throw new DingTalkTransportError(
        'dingtalk_inbound_robot_code_missing',
        'DingTalk robotCode is required to download inbound files; configure DINGTALK_ROBOT_CODE or use the inbound message payload robotCode',
        false,
      )
    }
    return await this.fileApi.downloadMessageFile({
      downloadCode: fileKey,
      robotCode,
      ...(options.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
  }

  async stop(): Promise<void> {
    const client = this.sdkClient
    this.sdkClient = undefined
    this.connected = false
    this.onMessage = undefined
    this.targets.clear()
    this.messageTargets.clear()
    this.conversationTargets.clear()
    this.inFlightInbound.clear()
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
