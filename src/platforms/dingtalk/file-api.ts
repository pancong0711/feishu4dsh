/**
 * DingTalk enterprise-robot file upload + send API.
 *
 * SessionWebhook custom-robot payloads do not support files. File delivery
 * therefore uses the official enterprise-robot APIs:
 * - media upload: POST https://oapi.dingtalk.com/media/upload (type=file)
 * - group send: POST https://api.dingtalk.com/v1.0/robot/groupMessages/send
 * - single chat: POST https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend
 *
 * DingTalk's sampleFile template only accepts xlsx/pdf/zip/rar/doc/docx. Markdown
 * reports are converted to DOCX locally so SHE output still arrives as a file.
 * @module feishu4dsh/platforms/dingtalk/file-api
 */

import { basename, extname } from 'node:path'
import { DEFAULT_INBOUND_ATTACHMENT_MAX_BYTES } from '../../attachments.js'
import { markdownToDocx } from './markdown-to-docx.js'
import { DingTalkTransportError } from './errors.js'
import type { DingTalkOutboundFile, DingTalkSendTarget } from './types.js'

const SUPPORTED_DINGTALK_FILE_TYPES = new Set(['xlsx', 'pdf', 'zip', 'rar', 'doc', 'docx'])

const DEFAULT_ALLOWED_DOWNLOAD_HOSTS: readonly string[] = [
  'dingtalk.com',
  'aliyuncs.com',
  'alicdn.com',
]

/** Maximum redirect hops followed for one signed inbound download URL. */
const MAX_INBOUND_DOWNLOAD_REDIRECTS = 5

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pdf: 'application/pdf',
  zip: 'application/zip',
  rar: 'application/vnd.rar',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
}

export interface PreparedDingTalkFile {
  readonly fileName: string
  readonly fileType: string
  readonly bytes: Buffer
  readonly contentType: string
  readonly convertedFrom?: 'markdown'
}

export interface DingTalkInboundDownloadInput {
  /** Opaque downloadCode from the robot message callback. */
  readonly downloadCode: string
  readonly robotCode: string
  /** Hard byte cap enforced while reading the stream. */
  readonly maxBytes?: number
  readonly signal?: AbortSignal
}

export interface DingTalkFileApiOptions {
  readonly clientId: string
  readonly clientSecret: string
  /** Fallback robotCode when the inbound target does not carry one. */
  readonly robotCode?: string
  readonly fetch?: typeof fetch
  readonly report?: (line: string) => void
  readonly now?: () => number
  readonly apiBaseUrl?: string
  readonly oapiBaseUrl?: string
  /** Host suffixes trusted for DingTalk-issued download URLs. */
  readonly allowedDownloadHosts?: readonly string[]
}

interface CachedToken {
  readonly value: string
  readonly expiresAt: number
}

function safeErrorText(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error)
  // Never echo a signed download URL (its query may carry credentials).
  return raw.replace(/https?:\/\/\S+/gi, '[REDACTED_URL]')
}

function safeFileName(value: string): string {
  const name = basename(value).replace(/[\u0000-\u001f]/g, '').trim()
  return name === '' ? 'artifact' : name.slice(0, 180)
}

/** Normalize a file into a DingTalk `sampleFile`-compatible representation. */
export function prepareDingTalkFile(file: DingTalkOutboundFile): PreparedDingTalkFile {
  const originalName = safeFileName(file.fileName)
  const extension = extname(originalName).slice(1).toLowerCase()
  if (extension === 'md' || extension === 'markdown') {
    const converted = markdownToDocx(Buffer.from(file.bytes).toString('utf8'))
    return {
      fileName: `${originalName.slice(0, -extension.length)}docx`,
      fileType: 'docx',
      bytes: converted,
      contentType: CONTENT_TYPES.docx!,
      convertedFrom: 'markdown',
    }
  }
  if (!SUPPORTED_DINGTALK_FILE_TYPES.has(extension)) {
    throw new DingTalkTransportError(
      'dingtalk_file_type_unsupported',
      `DingTalk file messages support xlsx/pdf/zip/rar/doc/docx (got ${extension === '' ? 'no extension' : `.${extension}`})`,
      false,
    )
  }
  return {
    fileName: originalName,
    fileType: extension,
    bytes: Buffer.from(file.bytes),
    contentType: file.contentType ?? CONTENT_TYPES[extension] ?? 'application/octet-stream',
  }
}

function numberField(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key]
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value)
  return undefined
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  return typeof value === 'string' && value !== '' ? value : undefined
}

async function jsonRecord(response: Response): Promise<Record<string, unknown> | undefined> {
  try {
    const parsed = JSON.parse(await response.text()) as unknown
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined
  } catch {
    return undefined
  }
}

/** DingTalk file transport used by DingTalkStreamTransport. */
export class DingTalkFileApi {
  private readonly fetcher: typeof fetch
  private readonly now: () => number
  private readonly apiBaseUrl: string
  private readonly oapiBaseUrl: string
  private readonly allowedDownloadHosts: readonly string[]
  private apiToken: CachedToken | undefined
  private mediaToken: CachedToken | undefined

  constructor(private readonly options: DingTalkFileApiOptions) {
    this.fetcher = options.fetch ?? fetch
    this.now = options.now ?? Date.now
    this.apiBaseUrl = (options.apiBaseUrl ?? 'https://api.dingtalk.com').replace(/\/+$/, '')
    this.oapiBaseUrl = (options.oapiBaseUrl ?? 'https://oapi.dingtalk.com').replace(/\/+$/, '')
    const hosts = (options.allowedDownloadHosts ?? DEFAULT_ALLOWED_DOWNLOAD_HOSTS)
      .map(host => host.trim().toLowerCase())
      .filter(host => host !== '')
    this.allowedDownloadHosts = hosts.length > 0 ? hosts : DEFAULT_ALLOWED_DOWNLOAD_HOSTS
  }

  private validateDownloadUrl(value: string): URL {
    let url: URL
    try {
      url = new URL(value)
    } catch {
      throw new DingTalkTransportError(
        'dingtalk_inbound_download_url_invalid',
        'DingTalk returned an invalid inbound file download URL',
        false,
      )
    }
    // DingTalk documents and returns http:// OSS signed download URLs for real
    // tenants (the signature is scheme-independent and OSS serves both). Keep
    // rejecting non-HTTP(S) schemes and embedded credentials, but do not reject
    // a legitimate DingTalk-issued http URL; callers prefer an https upgrade
    // and fall back to the original URL only when that attempt fails.
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username !== '' || url.password !== '') {
      throw new DingTalkTransportError(
        'dingtalk_inbound_download_url_invalid',
        'DingTalk inbound file download URL must use HTTP(S) without embedded credentials',
        false,
      )
    }
    const hostname = url.hostname.toLowerCase()
    const trusted = this.allowedDownloadHosts.some(host =>
      hostname === host || hostname.endsWith(`.${host}`))
    if (!trusted) {
      throw new DingTalkTransportError(
        'dingtalk_inbound_download_host_not_allowed',
        `DingTalk inbound file download host is not allowed: ${hostname}`,
        false,
      )
    }
    return url
  }

  /**
   * Build ordered download candidates for one signed URL.
   *
   * DingTalk returns http:// OSS URLs. Upgrade to https first (OSS buckets
   * serve the same signed object over TLS); keep the original http URL as a
   * fallback for buckets/tenants where TLS is unavailable. Non-http URLs are
   * used as-is.
   */
  private downloadCandidates(url: URL): readonly URL[] {
    if (url.protocol !== 'http:') return [url]
    const upgraded = new URL(url.toString())
    upgraded.protocol = 'https:'
    if (upgraded.port === '80') upgraded.port = ''
    return [upgraded, url]
  }

  /**
   * GET one signed download URL while validating every redirect hop before it
   * is requested. Redirects to untrusted hosts are rejected instead of being
   * followed blindly by fetch.
   */
  private async fetchDownloadUrl(url: URL, signal: AbortSignal): Promise<Response> {
    let current = url
    for (let redirects = 0; ; redirects += 1) {
      const response = await this.fetcher(current.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal,
      })
      if (response.status < 300 || response.status >= 400) return response
      const location = response.headers.get('location')
      await response.body?.cancel().catch(() => undefined)
      if (location === null || location.trim() === '') {
        throw new DingTalkTransportError(
          'dingtalk_inbound_download_failed',
          `DingTalk inbound file download redirect is missing a location (HTTP ${String(response.status)})`,
          false,
          response.status,
        )
      }
      if (redirects >= MAX_INBOUND_DOWNLOAD_REDIRECTS) {
        throw new DingTalkTransportError(
          'dingtalk_inbound_download_failed',
          `DingTalk inbound file download exceeded ${String(MAX_INBOUND_DOWNLOAD_REDIRECTS)} redirects`,
          false,
          response.status,
        )
      }
      let next: URL
      try {
        next = new URL(location, current)
      } catch {
        throw new DingTalkTransportError(
          'dingtalk_inbound_download_url_invalid',
          'DingTalk inbound file download redirect location is invalid',
          false,
        )
      }
      current = this.validateDownloadUrl(next.toString())
    }
  }

  private async readBoundedBody(response: Response, maxBytes: number): Promise<Buffer> {
    const declared = Number(response.headers.get('content-length') ?? '')
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => undefined)
      throw new DingTalkTransportError(
        'dingtalk_inbound_file_too_large',
        `DingTalk inbound file exceeds the ${String(maxBytes)} byte limit`,
        false,
      )
    }
    if (response.body === null) {
      const buffer = Buffer.from(await response.arrayBuffer())
      if (buffer.byteLength > maxBytes) {
        throw new DingTalkTransportError(
          'dingtalk_inbound_file_too_large',
          `DingTalk inbound file exceeds the ${String(maxBytes)} byte limit`,
          false,
        )
      }
      return buffer
    }
    const reader = response.body.getReader()
    const chunks: Buffer[] = []
    let total = 0
    try {
      for (;;) {
        const next = await reader.read()
        if (next.done) break
        const chunk = next.value
        if (chunk === undefined) continue
        total += chunk.byteLength
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined)
          throw new DingTalkTransportError(
            'dingtalk_inbound_file_too_large',
            `DingTalk inbound file exceeds the ${String(maxBytes)} byte limit`,
            false,
          )
        }
        chunks.push(Buffer.from(chunk))
      }
    } finally {
      reader.releaseLock()
    }
    return Buffer.concat(chunks, total)
  }

  /**
   * Download one inbound DingTalk media file.
   *
   * The returned signed URL is validated against the trusted host allowlist,
   * never logged, and the response body is read with a hard byte cap.
   */
  async downloadMessageFile(input: DingTalkInboundDownloadInput): Promise<Buffer> {
    if (input.downloadCode.trim() === '') {
      throw new DingTalkTransportError(
        'dingtalk_inbound_download_failed',
        'DingTalk inbound file downloadCode is empty',
        false,
      )
    }
    if (input.robotCode.trim() === '') {
      throw new DingTalkTransportError(
        'dingtalk_inbound_robot_code_missing',
        'DingTalk robotCode is required to download inbound files; configure DINGTALK_ROBOT_CODE or use the inbound message payload robotCode',
        false,
      )
    }
    const token = await this.apiAccessToken()
    const timeout = AbortSignal.timeout(20_000)
    const requestSignal = input.signal === undefined
      ? timeout
      : AbortSignal.any([input.signal, timeout])
    let response: Response
    try {
      response = await this.fetcher(`${this.apiBaseUrl}/v1.0/robot/messageFiles/download`, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          'x-acs-dingtalk-access-token': token,
        },
        body: JSON.stringify({
          downloadCode: input.downloadCode,
          robotCode: input.robotCode,
        }),
        signal: requestSignal,
      })
    } catch (error) {
      throw new DingTalkTransportError(
        'dingtalk_inbound_download_failed',
        `DingTalk inbound file download request failed: ${safeErrorText(error)}`,
        true,
      )
    }
    const payload = await jsonRecord(response)
    const code = payload === undefined ? undefined : stringField(payload, 'code')
    if (!response.ok || (code !== undefined && code !== '0')) {
      throw new DingTalkTransportError(
        'dingtalk_inbound_download_failed',
        `DingTalk inbound file download request failed: ${
          payload === undefined
            ? `HTTP ${String(response.status)}`
            : stringField(payload, 'message') ?? code ?? `HTTP ${String(response.status)}`
        }`,
        response.status === 429 || response.status >= 500,
        response.status,
      )
    }
    const downloadUrl = payload === undefined
      ? undefined
      : stringField(payload, 'downloadUrl') ?? stringField(payload, 'url')
    if (downloadUrl === undefined) {
      throw new DingTalkTransportError(
        'dingtalk_inbound_download_failed',
        'DingTalk inbound file download response did not include downloadUrl',
        false,
      )
    }
    const url = this.validateDownloadUrl(downloadUrl)
    const maxBytes = input.maxBytes ?? DEFAULT_INBOUND_ATTACHMENT_MAX_BYTES
    const downloadTimeout = AbortSignal.timeout(30_000)
    const downloadSignal = input.signal === undefined
      ? downloadTimeout
      : AbortSignal.any([input.signal, downloadTimeout])
    let lastFailure: DingTalkTransportError | undefined
    for (const candidate of this.downloadCandidates(url)) {
      let fileResponse: Response
      try {
        fileResponse = await this.fetchDownloadUrl(candidate, downloadSignal)
      } catch (error) {
        lastFailure = error instanceof DingTalkTransportError
          ? error
          : new DingTalkTransportError(
              'dingtalk_inbound_download_failed',
              `DingTalk inbound file download failed: ${safeErrorText(error)}`,
              true,
            )
        continue
      }
      if (!fileResponse.ok) {
        await fileResponse.body?.cancel().catch(() => undefined)
        lastFailure = new DingTalkTransportError(
          'dingtalk_inbound_download_failed',
          `DingTalk inbound file download failed: HTTP ${String(fileResponse.status)}`,
          fileResponse.status === 429 || fileResponse.status >= 500,
          fileResponse.status,
        )
        continue
      }
      try {
        return await this.readBoundedBody(fileResponse, maxBytes)
      } catch (error) {
        if (error instanceof DingTalkTransportError) throw error
        lastFailure = new DingTalkTransportError(
          'dingtalk_inbound_download_failed',
          `DingTalk inbound file download failed: ${safeErrorText(error)}`,
          true,
        )
      }
    }
    throw lastFailure ?? new DingTalkTransportError(
      'dingtalk_inbound_download_failed',
      'DingTalk inbound file download failed',
      false,
    )
  }

  private async apiAccessToken(): Promise<string> {
    if (this.apiToken !== undefined && this.apiToken.expiresAt > this.now()) return this.apiToken.value
    let response: Response
    try {
      response = await this.fetcher(`${this.apiBaseUrl}/v1.0/oauth2/accessToken`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ appKey: this.options.clientId, appSecret: this.options.clientSecret }),
        signal: AbortSignal.timeout(15_000),
      })
    } catch (error) {
      throw new DingTalkTransportError(
        'dingtalk_file_token_failed',
        `DingTalk accessToken request failed: ${error instanceof Error ? error.message : String(error)}`,
        true,
      )
    }
    const payload = await jsonRecord(response)
    const token = payload === undefined ? undefined : stringField(payload, 'accessToken')
    if (!response.ok || token === undefined) {
      throw new DingTalkTransportError(
        'dingtalk_file_token_failed',
        `DingTalk accessToken request failed: ${payload === undefined ? `HTTP ${String(response.status)}` : stringField(payload, 'message') ?? stringField(payload, 'code') ?? `HTTP ${String(response.status)}`}`,
        response.status === 429 || response.status >= 500,
      )
    }
    const expiresIn = payload === undefined ? undefined : numberField(payload, 'expireIn')
    this.apiToken = { value: token, expiresAt: this.now() + Math.max(60, (expiresIn ?? 7_200) - 60) * 1_000 }
    return token
  }

  private async mediaAccessToken(): Promise<string> {
    if (this.mediaToken !== undefined && this.mediaToken.expiresAt > this.now()) return this.mediaToken.value
    const query = new URLSearchParams({
      appkey: this.options.clientId,
      appsecret: this.options.clientSecret,
    })
    let response: Response
    try {
      response = await this.fetcher(`${this.oapiBaseUrl}/gettoken?${query.toString()}`, {
        method: 'GET',
        signal: AbortSignal.timeout(15_000),
      })
    } catch (error) {
      throw new DingTalkTransportError(
        'dingtalk_file_token_failed',
        `DingTalk media access_token request failed: ${error instanceof Error ? error.message : String(error)}`,
        true,
      )
    }
    const payload = await jsonRecord(response)
    const token = payload === undefined ? undefined : stringField(payload, 'access_token')
    const errcode = payload === undefined ? undefined : numberField(payload, 'errcode')
    if (!response.ok || token === undefined || errcode !== 0) {
      throw new DingTalkTransportError(
        'dingtalk_file_token_failed',
        `DingTalk media access_token request failed: ${payload === undefined ? `HTTP ${String(response.status)}` : stringField(payload, 'errmsg') ?? `errcode ${String(errcode)}`}`,
        response.status === 429 || response.status >= 500,
      )
    }
    const expiresIn = payload === undefined ? undefined : numberField(payload, 'expires_in')
    this.mediaToken = { value: token, expiresAt: this.now() + Math.max(60, (expiresIn ?? 7_200) - 60) * 1_000 }
    return token
  }

  private async upload(file: PreparedDingTalkFile): Promise<string> {
    const token = await this.mediaAccessToken()
    const form = new FormData()
    form.append('type', 'file')
    form.append('media', new Blob([file.bytes], { type: file.contentType }), file.fileName)
    let response: Response
    try {
      response = await this.fetcher(`${this.oapiBaseUrl}/media/upload?access_token=${encodeURIComponent(token)}`, {
        method: 'POST',
        body: form,
        signal: AbortSignal.timeout(30_000),
      })
    } catch (error) {
      throw new DingTalkTransportError(
        'dingtalk_file_upload_failed',
        `DingTalk media upload failed: ${error instanceof Error ? error.message : String(error)}`,
        true,
      )
    }
    const payload = await jsonRecord(response)
    const mediaId = payload === undefined ? undefined : stringField(payload, 'media_id')
    const errcode = payload === undefined ? undefined : numberField(payload, 'errcode')
    if (!response.ok || errcode !== 0 || mediaId === undefined) {
      throw new DingTalkTransportError(
        'dingtalk_file_upload_failed',
        `DingTalk media upload failed: ${payload === undefined ? `HTTP ${String(response.status)}` : stringField(payload, 'errmsg') ?? `errcode ${String(errcode)}`}`,
        response.status === 429 || response.status >= 500,
      )
    }
    return mediaId
  }

  private async postRobotMessage(
    path: string,
    body: Readonly<Record<string, unknown>>,
  ): Promise<{ readonly messageId?: string }> {
    const token = await this.apiAccessToken()
    let response: Response
    try {
      response = await this.fetcher(`${this.apiBaseUrl}${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-acs-dingtalk-access-token': token,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(20_000),
      })
    } catch (error) {
      throw new DingTalkTransportError(
        'dingtalk_file_send_failed',
        `DingTalk robot file send failed: ${error instanceof Error ? error.message : String(error)}`,
        true,
      )
    }
    const payload = await jsonRecord(response)
    const code = payload === undefined ? undefined : stringField(payload, 'code')
    if (!response.ok || code !== undefined) {
      throw new DingTalkTransportError(
        'dingtalk_file_send_failed',
        `DingTalk robot file send failed: ${payload === undefined ? `HTTP ${String(response.status)}` : stringField(payload, 'message') ?? code ?? `HTTP ${String(response.status)}`}`,
        response.status === 429 || response.status >= 500,
      )
    }
    const queryKey = payload === undefined ? undefined : stringField(payload, 'processQueryKey')
    return queryKey === undefined ? {} : { messageId: queryKey }
  }

  async sendFile(
    target: DingTalkSendTarget,
    file: DingTalkOutboundFile,
  ): Promise<{ readonly messageId?: string } | void> {
    const prepared = prepareDingTalkFile(file)
    if (prepared.convertedFrom !== undefined) {
      this.options.report?.(`dingtalk4dsh: converted ${file.fileName} to ${prepared.fileName} for DingTalk sampleFile`)
    }
    const robotCode = target.robotCode ?? this.options.robotCode
    if (robotCode === undefined || robotCode.trim() === '') {
      throw new DingTalkTransportError(
        'dingtalk_file_robot_code_missing',
        'DingTalk robotCode is required to send files; configure DINGTALK_ROBOT_CODE or use an inbound message that carries robotCode',
        false,
      )
    }
    const mediaId = await this.upload(prepared)
    const msgParam = JSON.stringify({
      mediaId,
      fileName: prepared.fileName,
      fileType: prepared.fileType,
    })
    if (target.conversationType === 'group') {
      return await this.postRobotMessage('/v1.0/robot/groupMessages/send', {
        msgParam,
        msgKey: 'sampleFile',
        openConversationId: target.conversationId,
        robotCode,
      })
    }
    if (target.conversationType === 'single' && target.senderId !== undefined && target.senderId !== '') {
      return await this.postRobotMessage('/v1.0/robot/oToMessages/batchSend', {
        robotCode,
        userIds: [target.senderId],
        msgKey: 'sampleFile',
        msgParam,
      })
    }
    throw new DingTalkTransportError(
      'dingtalk_file_target_invalid',
      'DingTalk file target lacks conversationType/senderId metadata',
      false,
    )
  }
}
