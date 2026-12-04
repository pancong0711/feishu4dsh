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
import { markdownToDocx } from './markdown-to-docx.js'
import { DingTalkTransportError } from './errors.js'
import type { DingTalkOutboundFile, DingTalkSendTarget } from './types.js'

const SUPPORTED_DINGTALK_FILE_TYPES = new Set(['xlsx', 'pdf', 'zip', 'rar', 'doc', 'docx'])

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
}

interface CachedToken {
  readonly value: string
  readonly expiresAt: number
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
  private apiToken: CachedToken | undefined
  private mediaToken: CachedToken | undefined

  constructor(private readonly options: DingTalkFileApiOptions) {
    this.fetcher = options.fetch ?? fetch
    this.now = options.now ?? Date.now
    this.apiBaseUrl = (options.apiBaseUrl ?? 'https://api.dingtalk.com').replace(/\/+$/, '')
    this.oapiBaseUrl = (options.oapiBaseUrl ?? 'https://oapi.dingtalk.com').replace(/\/+$/, '')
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
