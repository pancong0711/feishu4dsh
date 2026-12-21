/**
 * SHE inbound attachment bridge.
 *
 * Wraps the shared platform-neutral pipeline (`src/attachments.ts`) with the
 * public SHE client contract and localized, user-facing error formatting.
 * Feishu and (future) DingTalk SHE gateways both use this module, so limit
 * checks, filename normalization and upload failure semantics cannot drift
 * between platforms.
 * @module feishu4dsh/integrations/she/inbound-attachments
 */

import type { AttachmentRef } from '@she/protocol'
import {
  ingestInboundAttachments,
  InboundAttachmentError,
  type InboundAttachmentDownloadType,
  type InboundAttachmentLimits,
  type InboundAttachmentResource,
} from '../../attachments.js'
import type { Locale } from '../../strings.js'
import { formatBytes } from '../../util.js'

/** Upload input shape exposed by @she/client 0.1.4+. */
export interface SheAttachmentUploadInput {
  readonly fileName: string
  readonly mediaType?: string
  readonly bytes: Uint8Array
  readonly signal?: AbortSignal
}

export type SheAttachmentUploader = (input: SheAttachmentUploadInput) => Promise<AttachmentRef>

export interface CollectSheInboundAttachmentsOptions {
  readonly resources: readonly InboundAttachmentResource[]
  readonly messageId?: string
  readonly limits: InboundAttachmentLimits
  readonly download: (input: {
    readonly resource: InboundAttachmentResource
    readonly downloadType: InboundAttachmentDownloadType
    readonly messageId: string
  }) => Promise<Uint8Array>
  readonly upload: SheAttachmentUploader
  readonly beforeDownload?: () => void
  readonly signal?: AbortSignal
}

/**
 * Run the shared download → validate → upload pipeline and return the
 * server-issued AttachmentRefs in the original resource order.
 */
export async function collectSheInboundAttachments(
  options: CollectSheInboundAttachmentsOptions,
): Promise<readonly AttachmentRef[]> {
  return await ingestInboundAttachments<AttachmentRef>({
    resources: options.resources,
    ...(options.messageId === undefined ? {} : { messageId: options.messageId }),
    limits: options.limits,
    download: options.download,
    upload: async payload => await options.upload({
      fileName: payload.fileName,
      ...(payload.mediaType === undefined ? {} : { mediaType: payload.mediaType }),
      bytes: payload.bytes,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    }),
    ...(options.beforeDownload === undefined ? {} : { beforeDownload: options.beforeDownload }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  })
}

function trimTrailingPunctuation(value: string): string {
  return value.trim().replace(/[。.]+$/u, '')
}

export type SheInboundAttachmentPlatform = 'feishu' | 'dingtalk'

/** User-facing message for one inbound attachment failure (never includes bytes). */
export function formatSheInboundAttachmentError(
  error: unknown,
  locale: Locale = 'zh-CN',
  platform: SheInboundAttachmentPlatform = 'feishu',
): string {
  const zh = locale === 'zh-CN'
  if (!(error instanceof InboundAttachmentError)) {
    const detail = trimTrailingPunctuation(error instanceof Error ? error.message : String(error))
    return zh
      ? `无法把附件发送到 SHE：${detail}。`
      : `Could not send attachment to SHE: ${detail}.`
  }

  const hasName = error.fileName !== undefined && error.fileName !== ''
  const targetZh = hasName ? `文件 ${error.fileName}` : '附件'
  const targetEn = hasName ? `file ${error.fileName}` : 'attachment'
  const sendTargetZh = hasName ? `把文件 ${error.fileName} 发送到 SHE` : '把附件发送到 SHE'
  const detail = trimTrailingPunctuation(error.detail)

  switch (error.code) {
    case 'attachment_count_exceeded':
      return zh
        ? `无法把附件发送到 SHE：附件数量超过上限（最多 ${String(error.limitCount ?? error.count ?? '?')} 个）。`
        : `Could not send attachments to SHE: too many attachments (max ${String(error.limitCount ?? error.count ?? '?')}).`
    case 'attachment_message_id_missing':
      if (platform === 'dingtalk') {
        return zh
          ? `无法下载${targetZh}：消息缺少 messageId，无法调用钉钉资源下载接口。`
          : `Could not download ${targetEn}: messageId is missing, so the DingTalk resource download API is unavailable.`
      }
      return zh
        ? `无法下载${targetZh}：消息缺少 messageId，无法调用飞书消息域资源接口。`
        : `Could not download ${targetEn}: messageId is missing, so message-scoped resource download is unavailable.`
    case 'attachment_too_large': {
      const actual = error.bytes === undefined ? detail : formatBytes(error.bytes)
      const limit = error.limitBytes === undefined ? '?' : formatBytes(error.limitBytes)
      return zh
        ? `无法${sendTargetZh}：文件大小 ${actual} 超过单文件上限 ${limit}。`
        : `Could not send ${targetEn} to SHE: file size ${actual} exceeds the ${limit} per-file limit.`
    }
    case 'attachment_total_too_large': {
      const actual = error.bytes === undefined ? detail : formatBytes(error.bytes)
      const limit = error.limitBytes === undefined ? '?' : formatBytes(error.limitBytes)
      return zh
        ? `无法${sendTargetZh}：附件总大小 ${actual} 超过上限 ${limit}。`
        : `Could not send ${targetEn} to SHE: total attachment size ${actual} exceeds the ${limit} limit.`
    }
    case 'attachment_download_failed':
      return zh
        ? `无法${sendTargetZh}：下载附件失败（${detail}）。`
        : `Could not send ${targetEn} to SHE: download failed (${detail}).`
    case 'attachment_upload_unsupported':
      return zh
        ? `无法${sendTargetZh}：${detail}。`
        : `Could not send ${targetEn} to SHE: ${detail}.`
    case 'attachment_upload_failed':
    case 'attachment_upload_unavailable':
    default:
      return zh
        ? `无法${sendTargetZh}：上传附件失败（${detail}）。`
        : `Could not send ${targetEn} to SHE: upload failed (${detail}).`
  }
}
