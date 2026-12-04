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

import { spawn } from 'node:child_process'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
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

/** One HTTP response from the DingTalk sessionWebhook endpoint. */
export interface DingTalkWebhookResponse {
  readonly status: number
  readonly text: string
}

/** A reply-delivery failure, not a SHE backend failure. */
export class DingTalkReplyError extends Error {
  readonly code = 'dingtalk_reply_failed'

  constructor(message: string, options: { readonly cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'DingTalkReplyError'
  }
}

/** Flatten native fetch/undici error causes so logs are actionable. */
export function describeDingTalkNetworkError(error: unknown): string {
  const pieces: string[] = []
  const seen = new Set<unknown>()
  const add = (value: unknown, depth: number): void => {
    if (value === undefined || value === null || depth > 4) return
    if (typeof value === 'string') {
      if (value.trim() !== '') pieces.push(value.trim())
      return
    }
    if (typeof value !== 'object') {
      pieces.push(String(value))
      return
    }
    if (seen.has(value)) return
    seen.add(value)
    const record = value as Record<string, unknown>
    if (value instanceof Error && value.message !== '') pieces.push(value.message)
    else if (typeof record.message === 'string' && record.message !== '') pieces.push(record.message)
    for (const key of ['code', 'errno', 'syscall', 'hostname', 'address', 'port'] as const) {
      const field = record[key]
      if (field !== undefined && field !== null && field !== '') pieces.push(`${key}=${String(field)}`)
    }
    add(record.cause, depth + 1)
    if (Array.isArray(record.errors)) {
      for (const nested of record.errors) add(nested, depth + 1)
    }
  }
  add(error, 0)
  return [...new Set(pieces)].join('; ') || 'unknown network error'
}

export interface DingTalkStreamTransportOptions {
  readonly clientId: string
  readonly clientSecret: string
  readonly report?: (line: string) => void
  /** Injection seams for tests; production lazy-loads the official SDK. */
  readonly loadSdk?: () => DingTalkSdkModule
  readonly fetch?: typeof fetch
  /** Test seam for the webhook POST path. Production uses Node HTTPS + curl fallback. */
  readonly postJson?: (url: string, body: string, timeoutMs: number) => Promise<DingTalkWebhookResponse>
}

function postJsonWithFetch(fetcher: typeof fetch, url: string, body: string, timeoutMs: number): Promise<DingTalkWebhookResponse> {
  return fetcher(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
    signal: AbortSignal.timeout(timeoutMs),
  }).then(async response => ({ status: response.status, text: await response.text() }))
}

function postJsonWithNode(url: string, body: string, timeoutMs: number): Promise<DingTalkWebhookResponse> {
  return new Promise((resolvePromise, rejectPromise) => {
    let parsed: URL
    try { parsed = new URL(url) } catch (error) { rejectPromise(error); return }
    const request = parsed.protocol === 'https:' ? httpsRequest : httpRequest
    const req = request(parsed, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(body)),
      },
      timeout: timeoutMs,
    }, response => {
      response.setEncoding('utf8')
      let text = ''
      response.on('data', chunk => { text += String(chunk) })
      response.on('end', () => resolvePromise({ status: response.statusCode ?? 0, text }))
      response.on('error', rejectPromise)
    })
    req.on('timeout', () => req.destroy(new Error(`request timed out after ${String(timeoutMs)}ms`)))
    req.on('error', rejectPromise)
    req.end(body)
  })
}

function curlConfigLiteral(value: string): string {
  const slash = String.fromCharCode(92)
  const quote = String.fromCharCode(34)
  const carriageReturn = String.fromCharCode(13)
  const lineFeed = String.fromCharCode(10)
  const tab = String.fromCharCode(9)
  let escaped = ''
  for (const character of value) {
    if (character === slash) escaped += slash + slash
    else if (character === quote) escaped += slash + quote
    else if (character === carriageReturn) escaped += slash + 'r'
    else if (character === lineFeed) escaped += slash + 'n'
    else if (character === tab) escaped += slash + 't'
    else escaped += character
  }
  return quote + escaped + quote
}

/**
 * Curl fallback for hosts where Node's fetch/undici transport fails while curl
 * works. The webhook URL and body are passed through stdin as a curl config so
 * the ephemeral access token never appears in the process argv.
 */
function postJsonWithCurl(url: string, body: string, timeoutMs: number): Promise<DingTalkWebhookResponse> {
  return new Promise((resolvePromise, rejectPromise) => {
    const slash = String.fromCharCode(92)
    const lineFeed = String.fromCharCode(10)
    const seconds = Math.max(1, Math.ceil(timeoutMs / 1_000))
    const config = [
      'silent',
      'show-error',
      `max-time = ${String(seconds)}`,
      'connect-timeout = 5',
      `url = ${curlConfigLiteral(url)}`,
      'header = "content-type: application/json"',
      `data-binary = ${curlConfigLiteral(body)}`,
      `write-out = "${slash}n%{http_code}"`,
    ].join(lineFeed) + lineFeed
    const child = spawn('curl', ['--config', '-'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell: false,
    })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* already exited */ }
    }, timeoutMs + 5_000)
    timer.unref?.()
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => { stdout += String(chunk) })
    child.stderr.on('data', chunk => { stderr += String(chunk) })
    child.once('error', error => {
      clearTimeout(timer)
      rejectPromise(error)
    })
    child.once('close', code => {
      clearTimeout(timer)
      if (code !== 0) {
        const detail = stderr.trim() === '' ? '' : `: ${stderr.trim().slice(0, 500)}`
        rejectPromise(new Error(`curl exited with code ${String(code)}${detail}`))
        return
      }
      const newline = stdout.lastIndexOf(lineFeed)
      const status = newline < 0 ? Number.NaN : Number(stdout.slice(newline + 1).trim())
      if (!Number.isInteger(status) || status < 100 || status > 599) {
        rejectPromise(new Error('curl returned no valid HTTP status'))
        return
      }
      resolvePromise({ status, text: newline < 0 ? '' : stdout.slice(0, newline) })
    })
    child.stdin.once('error', error => {
      clearTimeout(timer)
      rejectPromise(error)
    })
    child.stdin.end(config)
  })
}

async function postJsonProduction(url: string, body: string, timeoutMs: number): Promise<DingTalkWebhookResponse> {
  try {
    return await postJsonWithNode(url, body, timeoutMs)
  } catch (nodeError) {
    try {
      return await postJsonWithCurl(url, body, timeoutMs)
    } catch (curlError) {
      throw new DingTalkReplyError(
        `DingTalk reply transport failed: node=${describeDingTalkNetworkError(nodeError)}; curl=${describeDingTalkNetworkError(curlError)}`,
        { cause: nodeError },
      )
    }
  }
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
    const payloadText = JSON.stringify(body)
    let response: DingTalkWebhookResponse
    try {
      if (this.options.postJson !== undefined) {
        response = await this.options.postJson(webhook, payloadText, 15_000)
      } else if (this.options.fetch !== undefined) {
        response = await postJsonWithFetch(this.options.fetch, webhook, payloadText, 15_000)
      } else {
        response = await postJsonProduction(webhook, payloadText, 15_000)
      }
    } catch (error) {
      this.lastError = error instanceof DingTalkReplyError
        ? error.message
        : `DingTalk reply transport failed: ${describeDingTalkNetworkError(error)}`
      this.options.report?.(`dingtalk4dsh: ${this.lastError}`)
      throw error instanceof DingTalkReplyError ? error : new DingTalkReplyError(this.lastError, { cause: error })
    }
    const raw = response.text
    let payload: Record<string, unknown> | undefined
    try { payload = raw === '' ? undefined : recordOf(JSON.parse(raw)) } catch { payload = undefined }
    const errcode = payload?.errcode
    if (response.status < 200 || response.status >= 300 || (typeof errcode === 'number' && errcode !== 0)) {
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
