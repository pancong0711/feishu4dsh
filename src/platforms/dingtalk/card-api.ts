/**
 * DingTalk AI Card OpenAPI client.
 *
 * The Stream SDK only carries inbound callbacks and ACKs. Native card
 * create/deliver/update uses the enterprise internal-app OpenAPI with an
 * `x-acs-dingtalk-access-token` header:
 * - POST /v1.0/oauth2/accessToken
 * - POST /v1.0/card/instances/createAndDeliver
 * - PUT  /v1.0/card/instances
 * - PUT  /v1.0/card/streaming
 *
 * Token values and card bodies are never logged. QPS is bounded in-process and
 * a `QpsLimit` response backs off once before failing.
 * @module feishu4dsh/platforms/dingtalk/card-api
 */

import { randomUUID } from 'node:crypto'
import { DingTalkTransportError } from './errors.js'
import {
  clipDingTalkCardContent,
  DEFAULT_DINGTALK_CARD_MAX_CONTENT_CHARS,
  DEFAULT_DINGTALK_CARD_TEMPLATE_ID,
  normalizeDingTalkCardMarkdown,
} from './card-render.js'
import type {
  DingTalkCardContentInput,
  DingTalkCardFlowStatus,
  DingTalkSendTarget,
} from './types.js'

export interface DingTalkCardApiOptions {
  readonly clientId: string
  readonly clientSecret: string
  /** Fallback robotCode for card delivery (AppKey is used when absent). */
  readonly robotCode?: string
  readonly templateId?: string
  readonly maxContentChars?: number
  /** Conservative process-local request rate; official platform limit is ~40 QPS. */
  readonly maxQps?: number
  readonly qpsBackoffMs?: number
  readonly fetch?: typeof fetch
  readonly now?: () => number
  readonly sleep?: (ms: number) => Promise<void>
  readonly report?: (line: string) => void
  readonly apiBaseUrl?: string
  readonly requestTimeoutMs?: number
}

export interface DingTalkCardCreateResult {
  readonly outTrackId: string
}

export interface DingTalkCardStreamInput {
  readonly content: string
  readonly key?: string
  readonly guid?: string
  readonly isFull?: boolean
  readonly isFinalize?: boolean
  readonly isError?: boolean
}

interface CachedToken {
  readonly value: string
  readonly expiresAt: number
}

interface JsonResponse {
  readonly status: number
  readonly payload: Record<string, unknown> | undefined
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function stringField(record: Record<string, unknown> | undefined, key: string): string | undefined {
  if (record === undefined) return undefined
  const value = record[key]
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function numberField(record: Record<string, unknown> | undefined, key: string): number | undefined {
  if (record === undefined) return undefined
  const value = record[key]
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value)
  return undefined
}

function delay(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise(resolve => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

function safeErrorText(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error)
  return raw.replace(/https?:\/\/\S+/gi, '[REDACTED_URL]')
}

function isQpsLimit(status: number, payload: Record<string, unknown> | undefined): boolean {
  if (status === 429) return true
  if (status !== 403) return false
  const code = stringField(payload, 'code') ?? ''
  const message = stringField(payload, 'message') ?? ''
  return `${code} ${message}`.toLowerCase().includes('qps')
}

function errorDetail(status: number, payload: Record<string, unknown> | undefined): string {
  return stringField(payload, 'message')
    ?? stringField(payload, 'code')
    ?? `HTTP ${String(status)}`
}

export class DingTalkCardApi {
  private readonly fetcher: typeof fetch
  private readonly now: () => number
  private readonly sleep: (ms: number) => Promise<void>
  private readonly apiBaseUrl: string
  private readonly templateId: string
  private readonly maxContentChars: number
  private readonly maxQps: number
  private readonly qpsBackoffMs: number
  private readonly requestTimeoutMs: number
  private token: CachedToken | undefined
  private nextSlotAt = 0
  private slotTail: Promise<void> = Promise.resolve()

  constructor(private readonly options: DingTalkCardApiOptions) {
    this.fetcher = options.fetch ?? fetch
    this.now = options.now ?? Date.now
    this.sleep = options.sleep ?? delay
    this.apiBaseUrl = (options.apiBaseUrl ?? 'https://api.dingtalk.com').replace(/\/+$/, '')
    this.templateId = options.templateId?.trim() || DEFAULT_DINGTALK_CARD_TEMPLATE_ID
    this.maxContentChars = Math.max(200, options.maxContentChars ?? DEFAULT_DINGTALK_CARD_MAX_CONTENT_CHARS)
    this.maxQps = Math.max(1, options.maxQps ?? 10)
    this.qpsBackoffMs = Math.max(0, options.qpsBackoffMs ?? 2_000)
    this.requestTimeoutMs = Math.max(1_000, options.requestTimeoutMs ?? 15_000)
  }

  /** Serialize card mutations and enforce a conservative process-local QPS. */
  private async waitForSlot(): Promise<void> {
    const previous = this.slotTail
    let release!: () => void
    this.slotTail = new Promise<void>(resolve => { release = resolve })
    await previous.catch(() => undefined)
    try {
      const spacing = Math.ceil(1_000 / this.maxQps)
      const waitMs = this.nextSlotAt - this.now()
      if (waitMs > 0) await this.sleep(waitMs)
      this.nextSlotAt = this.now() + spacing
    } finally {
      release()
    }
  }

  private async readJson(response: Response): Promise<Record<string, unknown> | undefined> {
    const text = await response.text()
    if (text.trim() === '') return undefined
    try {
      return recordOf(JSON.parse(text) as unknown)
    } catch {
      return undefined
    }
  }

  private async accessToken(): Promise<string> {
    if (this.token !== undefined && this.token.expiresAt > this.now()) return this.token.value
    let response: Response
    try {
      response = await this.fetcher(`${this.apiBaseUrl}/v1.0/oauth2/accessToken`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ appKey: this.options.clientId, appSecret: this.options.clientSecret }),
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      })
    } catch (error) {
      throw new DingTalkTransportError(
        'dingtalk_card_token_failed',
        `DingTalk card accessToken request failed: ${safeErrorText(error)}`,
        true,
      )
    }
    const payload = await this.readJson(response)
    const value = stringField(payload, 'accessToken')
    if (!response.ok || value === undefined) {
      throw new DingTalkTransportError(
        'dingtalk_card_token_failed',
        `DingTalk card accessToken request failed: ${errorDetail(response.status, payload)}`,
        response.status === 429 || response.status >= 500,
        response.status,
      )
    }
    const expireIn = numberField(payload, 'expireIn') ?? 7_200
    this.token = {
      value,
      expiresAt: this.now() + Math.max(60, expireIn - 300) * 1_000,
    }
    return value
  }

  private async sendOnce(
    method: 'POST' | 'PUT',
    path: string,
    body: Readonly<Record<string, unknown>>,
    token: string,
  ): Promise<JsonResponse> {
    await this.waitForSlot()
    let response: Response
    try {
      response = await this.fetcher(`${this.apiBaseUrl}${path}`, {
        method,
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          'x-acs-dingtalk-access-token': token,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      })
    } catch (error) {
      throw new DingTalkTransportError(
        'dingtalk_card_http_failed',
        `DingTalk card request failed: ${safeErrorText(error)}`,
        true,
      )
    }
    return { status: response.status, payload: await this.readJson(response) }
  }

  private async mutate(
    method: 'POST' | 'PUT',
    path: string,
    body: Readonly<Record<string, unknown>>,
    errorCode: 'dingtalk_card_create_failed' | 'dingtalk_card_update_failed' | 'dingtalk_card_stream_failed',
  ): Promise<Record<string, unknown> | undefined> {
    let token = await this.accessToken()
    let answer: JsonResponse
    try {
      answer = await this.sendOnce(method, path, body, token)
      if (answer.status === 401) {
        // One auth refresh for a rejected cached token; writes are still sent
        // only once per accepted token.
        this.token = undefined
        token = await this.accessToken()
        answer = await this.sendOnce(method, path, body, token)
      }
      if (isQpsLimit(answer.status, answer.payload)) {
        this.options.report?.(`dingtalk4dsh: card API rate limited; backing off ${String(this.qpsBackoffMs)}ms`)
        await this.sleep(this.qpsBackoffMs)
        answer = await this.sendOnce(method, path, body, token)
      }
    } catch (error) {
      if (error instanceof DingTalkTransportError) throw error
      throw new DingTalkTransportError(
        errorCode,
        `DingTalk card API failed: ${safeErrorText(error)}`,
        true,
      )
    }
    const { status, payload } = answer
    const success = payload?.success
    const result = payload?.result
    if (status < 200 || status >= 300 || success === false || result === false) {
      throw new DingTalkTransportError(
        errorCode,
        `DingTalk card API failed: ${errorDetail(status, payload)}`,
        status === 429 || status >= 500,
        status,
      )
    }
    return payload
  }

  private normalizedCardText(content: string): string {
    return clipDingTalkCardContent(
      normalizeDingTalkCardMarkdown(content),
      this.maxContentChars,
    ).text
  }

  private robotCodeFor(target: DingTalkSendTarget): string {
    return target.robotCode?.trim()
      || this.options.robotCode?.trim()
      || this.options.clientId.trim()
  }

  private deliveryBody(
    target: DingTalkSendTarget,
    outTrackId: string,
  ): Readonly<Record<string, unknown>> {
    const robotCode = this.robotCodeFor(target)
    if (robotCode === '') {
      throw new DingTalkTransportError(
        'dingtalk_card_target_unsupported',
        'DingTalk card delivery requires robotCode or clientId',
        false,
      )
    }
    const single = target.conversationType === 'single'
      || (target.conversationType === undefined && target.senderId !== undefined)
    if (single) {
      const userId = target.senderId?.trim()
      if (userId === undefined || userId === '') {
        throw new DingTalkTransportError(
          'dingtalk_card_target_unsupported',
          'DingTalk single-chat AI Card requires senderId',
          false,
        )
      }
      return {
        outTrackId,
        userIdType: 1,
        openSpaceId: `dtv1.card//IM_ROBOT.${userId}`,
        imRobotOpenSpaceModel: { supportForward: true },
        imRobotOpenDeliverModel: {
          spaceType: 'IM_ROBOT',
          robotCode,
          extension: { dynamicSummary: 'true' },
        },
      }
    }
    const conversationId = target.conversationId.trim()
    if (conversationId === '') {
      throw new DingTalkTransportError(
        'dingtalk_card_target_unsupported',
        'DingTalk group AI Card requires conversationId',
        false,
      )
    }
    return {
      outTrackId,
      userIdType: 1,
      openSpaceId: `dtv1.card//IM_GROUP.${conversationId}`,
      imGroupOpenSpaceModel: { supportForward: true },
      imGroupOpenDeliverModel: { robotCode },
    }
  }

  private outTrackId(): string {
    return `f4d_${this.now().toString(36)}_${randomUUID().replace(/-/g, '').slice(0, 16)}`
  }

  /**
   * Create and deliver one card, then apply the first content snapshot.
   *
   * The create call follows the publicly verified lifecycle: create with
   * `config` only, then update to `flowStatus=2` with `msgContent`.
   */
  async createAndDeliverCard(
    target: DingTalkSendTarget,
    input: DingTalkCardContentInput,
  ): Promise<DingTalkCardCreateResult> {
    const outTrackId = this.outTrackId()
    const delivery = this.deliveryBody(target, outTrackId)
    const createBody: Record<string, unknown> = {
      cardTemplateId: this.templateId,
      ...delivery,
      cardData: {
        cardParamMap: {
          config: JSON.stringify({ autoLayout: true }),
        },
      },
      callbackType: 'STREAM',
    }
    const created = await this.mutate('POST', '/v1.0/card/instances/createAndDeliver', createBody, 'dingtalk_card_create_failed')
    const result = recordOf(created?.result)
    if (result?.success === false) {
      throw new DingTalkTransportError('dingtalk_card_create_failed', 'DingTalk card createAndDeliver was rejected', false)
    }
    const deliveries = Array.isArray(result?.deliverResults) ? result.deliverResults : []
    for (const entry of deliveries) {
      if (recordOf(entry)?.success === false) {
        throw new DingTalkTransportError('dingtalk_card_create_failed', 'DingTalk card delivery was rejected', false)
      }
    }
    await this.updateCard(outTrackId, {
      content: input.content,
      flowStatus: input.flowStatus ?? '2',
    })
    return { outTrackId }
  }

  /** Replace one card's rendered Markdown and lifecycle status. */
  async updateCard(outTrackId: string, input: DingTalkCardContentInput): Promise<void> {
    if (outTrackId.trim() === '') {
      throw new DingTalkTransportError('dingtalk_card_update_failed', 'DingTalk card outTrackId is empty', false)
    }
    const flowStatus: DingTalkCardFlowStatus = input.flowStatus ?? '2'
    const body: Record<string, unknown> = {
      outTrackId,
      cardData: {
        cardParamMap: {
          flowStatus,
          msgContent: this.normalizedCardText(input.content),
          staticMsgContent: '',
          sys_full_json_obj: JSON.stringify({ order: ['msgContent'] }),
          config: JSON.stringify({ autoLayout: true }),
        },
      },
      cardUpdateOptions: { updateCardDataByKey: true },
    }
    await this.mutate('PUT', '/v1.0/card/instances', body, 'dingtalk_card_update_failed')
  }

  /** Advance the streaming protocol for templates that use it. */
  async streamCard(outTrackId: string, input: DingTalkCardStreamInput): Promise<void> {
    if (outTrackId.trim() === '') {
      throw new DingTalkTransportError('dingtalk_card_stream_failed', 'DingTalk card outTrackId is empty', false)
    }
    const body: Record<string, unknown> = {
      outTrackId,
      guid: input.guid ?? randomUUID(),
      key: input.key ?? 'msgContent',
      content: this.normalizedCardText(input.content),
      isFull: input.isFull ?? true,
      isFinalize: input.isFinalize ?? false,
      isError: input.isError ?? false,
    }
    await this.mutate('PUT', '/v1.0/card/streaming', body, 'dingtalk_card_stream_failed')
  }
}
