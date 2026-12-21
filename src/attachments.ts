/**
 * Platform-neutral inbound attachment pipeline.
 *
 * Platform adapters normalize their SDK resource descriptors into
 * `InboundAttachmentResource` and provide a download callback; backend
 * adapters provide an upload callback and receive the server-issued
 * attachment references. This module owns the rules that must stay identical
 * across platforms and backends:
 *
 * - count / single-file / total-size limits are enforced before upload;
 * - filenames are reduced to safe basenames with an inferred extension;
 * - media types are inferred from extension or file magic (never guessed);
 * - all resources download before the first upload, so a failed download
 *   never leaves a partially committed message;
 * - failures carry a stable code, phase and filename for the channel to show.
 *
 * It deliberately has no dependency on a platform SDK, dsh or SHE.
 * @module feishu4dsh/attachments
 */

/** Default single inbound attachment limit (10 MiB; aligned with SHE). */
export const DEFAULT_INBOUND_ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024
/** Default total bytes for all attachments in one inbound message (20 MiB). */
export const DEFAULT_INBOUND_ATTACHMENT_TOTAL_BYTES = 20 * 1024 * 1024
/** Default maximum number of resources processed for one inbound message. */
export const DEFAULT_INBOUND_ATTACHMENT_COUNT = 10
/** Safe filename cap (kept below the 255-byte filesystem limit). */
export const MAX_INBOUND_ATTACHMENT_FILENAME_CHARS = 120

/** Limits applied to one inbound message's attachments. */
export interface InboundAttachmentLimits {
  readonly maxBytes: number
  readonly maxTotalBytes: number
  readonly maxCount: number
}

/** Default limits used when a caller does not configure them. */
export const DEFAULT_INBOUND_ATTACHMENT_LIMITS: InboundAttachmentLimits = Object.freeze({
  maxBytes: DEFAULT_INBOUND_ATTACHMENT_MAX_BYTES,
  maxTotalBytes: DEFAULT_INBOUND_ATTACHMENT_TOTAL_BYTES,
  maxCount: DEFAULT_INBOUND_ATTACHMENT_COUNT,
})

/** Structural subset of a platform resource descriptor. */
export interface InboundAttachmentResource {
  readonly type: string
  readonly fileKey: string
  readonly fileName?: string
}

/** Feishu message-domain resource type: only images use the image endpoint. */
export type InboundAttachmentDownloadType = 'image' | 'file'

/** Stage at which an inbound attachment operation failed. */
export type InboundAttachmentPhase = 'validate' | 'download' | 'upload'

/** Stable inbound attachment failure codes. */
export type InboundAttachmentErrorCode =
  | 'attachment_count_exceeded'
  | 'attachment_message_id_missing'
  | 'attachment_download_failed'
  | 'attachment_too_large'
  | 'attachment_total_too_large'
  | 'attachment_upload_failed'
  | 'attachment_upload_unsupported'
  | 'attachment_upload_unavailable'

export interface InboundAttachmentErrorInit {
  readonly code: InboundAttachmentErrorCode
  readonly phase: InboundAttachmentPhase
  readonly detail: string
  readonly fileName?: string
  readonly upstreamCode?: string
  readonly retryable?: boolean
  readonly bytes?: number
  readonly limitBytes?: number
  readonly count?: number
  readonly limitCount?: number
  readonly cause?: unknown
}

/** Structured failure that channel layers can localize without parsing text. */
export class InboundAttachmentError extends Error {
  readonly code: InboundAttachmentErrorCode
  readonly phase: InboundAttachmentPhase
  readonly detail: string
  readonly fileName?: string
  readonly upstreamCode?: string
  readonly retryable: boolean
  readonly bytes?: number
  readonly limitBytes?: number
  readonly count?: number
  readonly limitCount?: number

  constructor(init: InboundAttachmentErrorInit) {
    super(init.detail, init.cause === undefined ? undefined : { cause: init.cause })
    this.name = 'InboundAttachmentError'
    this.code = init.code
    this.phase = init.phase
    this.detail = init.detail
    if (init.fileName !== undefined) this.fileName = init.fileName
    if (init.upstreamCode !== undefined) this.upstreamCode = init.upstreamCode
    this.retryable = init.retryable ?? false
    if (init.bytes !== undefined) this.bytes = init.bytes
    if (init.limitBytes !== undefined) this.limitBytes = init.limitBytes
    if (init.count !== undefined) this.count = init.count
    if (init.limitCount !== undefined) this.limitCount = init.limitCount
  }
}

/** One downloaded and normalized attachment ready for upload. */
export interface InboundAttachmentPayload {
  /** 1-based position in the original resource list. */
  readonly index: number
  readonly resource: InboundAttachmentResource
  readonly fileName: string
  readonly mediaType?: string
  readonly bytes: Uint8Array
}

export interface IngestInboundAttachmentsOptions<TRef> {
  readonly resources: readonly InboundAttachmentResource[]
  /** Message id required by message-scoped platform download APIs. */
  readonly messageId?: string
  readonly limits: InboundAttachmentLimits
  readonly download: (input: {
    readonly resource: InboundAttachmentResource
    readonly downloadType: InboundAttachmentDownloadType
    readonly messageId: string
  }) => Promise<Uint8Array>
  readonly upload: (input: InboundAttachmentPayload) => Promise<TRef>
  /**
   * Optional preflight run after count/messageId validation and before the
   * first download (e.g. verifying the backend can upload attachments at all).
   */
  readonly beforeDownload?: () => void
  readonly signal?: AbortSignal
}

const MEDIA_TYPE_BY_EXTENSION: Readonly<Record<string, string>> = {
  zip: 'application/zip',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  pdf: 'application/pdf',
}

const EXTENSION_BY_MEDIA_TYPE: Readonly<Record<string, string>> = {
  'application/zip': 'zip',
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'application/pdf': 'pdf',
}

function codePoints(value: string): string[] {
  return Array.from(value)
}

function extensionOf(fileName: string): string | undefined {
  const dot = fileName.lastIndexOf('.')
  if (dot <= 0 || dot === fileName.length - 1) return undefined
  const extension = fileName.slice(dot + 1).toLowerCase()
  if (!/^[a-z0-9]{1,16}$/.test(extension)) return undefined
  return extension
}

/** Sniff the common inbound file formats we can identify without trusting a name. */
export function sniffInboundMediaType(bytes: Uint8Array | undefined): string | undefined {
  if (bytes === undefined) return undefined
  const b = bytes
  if (b.length >= 4
    && b[0] === 0x50 && b[1] === 0x4b
    && ((b[2] === 0x03 && b[3] === 0x04)
      || (b[2] === 0x05 && b[3] === 0x06)
      || (b[2] === 0x07 && b[3] === 0x08))) return 'application/zip'
  if (b.length >= 5
    && b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46 && b[4] === 0x2d) {
    return 'application/pdf'
  }
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
    return 'image/png'
  }
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg'
  if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return 'image/gif'
  if (b.length >= 12
    && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46
    && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) {
    return 'image/webp'
  }
  return undefined
}

/** Infer a media type from extension first, then file magic; omit when unknown. */
export function inferInboundAttachmentMediaType(
  fileName: string,
  bytes?: Uint8Array,
): string | undefined {
  const extension = extensionOf(fileName)
  if (extension !== undefined) {
    const fromExtension = MEDIA_TYPE_BY_EXTENSION[extension]
    if (fromExtension !== undefined) return fromExtension
  }
  return sniffInboundMediaType(bytes)
}

const MAX_INBOUND_ATTACHMENT_FILENAME_BYTES = 255

function truncateCharsToBytes(chars: readonly string[], maxBytes: number): string {
  let result = ''
  let used = 0
  for (const char of chars) {
    const size = Buffer.byteLength(char, 'utf8')
    if (used + size > maxBytes) break
    result += char
    used += size
  }
  return result
}

function truncateFileName(name: string, maxChars = MAX_INBOUND_ATTACHMENT_FILENAME_CHARS): string {
  const dot = name.lastIndexOf('.')
  const extension = dot > 0 ? name.slice(dot) : ''
  const extensionChars = codePoints(extension)
  const hasPreservableExtension = extensionChars.length > 1
    && extensionChars.length <= 16
    && extensionChars.length < maxChars
  let truncated: string
  if (codePoints(name).length <= maxChars && Buffer.byteLength(name, 'utf8') <= MAX_INBOUND_ATTACHMENT_FILENAME_BYTES) {
    return name
  }
  if (hasPreservableExtension) {
    const extensionBytes = Buffer.byteLength(extension, 'utf8')
    const baseChars = codePoints(name.slice(0, dot))
    const boundedByChars = baseChars.slice(0, maxChars - extensionChars.length)
    const boundedByBytes = truncateCharsToBytes(
      boundedByChars,
      Math.max(0, MAX_INBOUND_ATTACHMENT_FILENAME_BYTES - extensionBytes),
    )
    truncated = `${boundedByBytes}${extension}`
  } else {
    const boundedByChars = codePoints(name).slice(0, maxChars)
    truncated = truncateCharsToBytes(boundedByChars, MAX_INBOUND_ATTACHMENT_FILENAME_BYTES)
  }
  return truncated
}

function fallbackFileName(resourceType: string, index: number, bytes?: Uint8Array): string {
  const sniffed = sniffInboundMediaType(bytes)
  const inferredExtension = sniffed === undefined ? undefined : EXTENSION_BY_MEDIA_TYPE[sniffed]
  if (resourceType === 'image') return `image-${String(index)}.${inferredExtension ?? 'png'}`
  return `attachment-${String(index)}.${inferredExtension ?? 'bin'}`
}

/**
 * Normalize an untrusted platform filename to one safe path segment.
 *
 * Strips both POSIX and Windows path components, removes NUL/control
 * characters, caps the length while preserving a known extension, and falls
 * back to a stable generated name when nothing usable remains.
 */
export function sanitizeInboundAttachmentFileName(
  raw: string | undefined,
  resourceType: string,
  index: number,
  bytes?: Uint8Array,
): string {
  const fallback = fallbackFileName(resourceType, index, bytes)
  if (raw === undefined) return fallback
  const withoutControls = raw.replace(/[\u0000-\u001f\u007f-\u009f]/g, '')
  const normalizedSeparators = withoutControls.replace(/\\/g, '/')
  const base = normalizedSeparators
    .slice(normalizedSeparators.lastIndexOf('/') + 1)
    .trim()
    // Align with SHE/broker materialization: Windows-invalid display
    // characters become underscores instead of drifting between layers.
    .replace(/[<>:"|?*]/g, '_')
  if (base === '' || /^\.+$/.test(base)) return fallback
  const truncated = truncateFileName(base)
  return truncated === '' || /^\.+$/.test(truncated) ? fallback : truncated
}

function upstreamErrorDetail(error: unknown): {
  readonly detail: string
  readonly code?: string
  readonly retryable: boolean
} {
  const record = typeof error === 'object' && error !== null
    ? error as { readonly code?: unknown; readonly message?: unknown; readonly retryable?: unknown }
    : undefined
  const code = typeof record?.code === 'string' && record.code.trim() !== ''
    ? record.code.trim()
    : undefined
  const message = typeof record?.message === 'string' && record.message.trim() !== ''
    ? record.message
    : error instanceof Error ? error.message : String(error)
  return {
    detail: code === undefined ? message : `${code}: ${message}`,
    ...(code === undefined ? {} : { code }),
    retryable: record?.retryable === true,
  }
}

function withContext(
  error: InboundAttachmentError,
  context: { readonly fileName?: string; readonly cause: unknown },
): InboundAttachmentError {
  return new InboundAttachmentError({
    code: error.code,
    phase: error.phase,
    detail: error.detail,
    ...((error.fileName ?? context.fileName) === undefined
      ? {}
      : { fileName: error.fileName ?? context.fileName }),
    ...(error.upstreamCode === undefined ? {} : { upstreamCode: error.upstreamCode }),
    retryable: error.retryable,
    ...(error.bytes === undefined ? {} : { bytes: error.bytes }),
    ...(error.limitBytes === undefined ? {} : { limitBytes: error.limitBytes }),
    ...(error.count === undefined ? {} : { count: error.count }),
    ...(error.limitCount === undefined ? {} : { limitCount: error.limitCount }),
    cause: context.cause,
  })
}

/**
 * Download, validate and upload one message's resources in order.
 *
 * All resources are downloaded before the first upload. Any failure aborts
 * the whole message; partial uploads are never returned to the caller and no
 * placeholder-only event should be submitted.
 */
export async function ingestInboundAttachments<TRef>(
  options: IngestInboundAttachmentsOptions<TRef>,
): Promise<TRef[]> {
  const resources = options.resources
  if (resources.length === 0) return []

  if (resources.length > options.limits.maxCount) {
    throw new InboundAttachmentError({
      code: 'attachment_count_exceeded',
      phase: 'validate',
      detail: `received ${String(resources.length)} attachments, over the ${String(options.limits.maxCount)} limit`,
      count: resources.length,
      limitCount: options.limits.maxCount,
    })
  }

  const messageId = options.messageId?.trim()
  if (messageId === undefined || messageId === '') {
    const first = resources[0]
    const firstName = first === undefined
      ? undefined
      : sanitizeInboundAttachmentFileName(first.fileName, first.type, 1)
    throw new InboundAttachmentError({
      code: 'attachment_message_id_missing',
      phase: 'download',
      detail: 'messageId is required for message-scoped resource download',
      ...(firstName === undefined ? {} : { fileName: firstName }),
    })
  }

  if (options.beforeDownload !== undefined) {
    try {
      options.beforeDownload()
    } catch (error) {
      if (error instanceof InboundAttachmentError) {
        const first = resources[0]
        const firstName = first === undefined
          ? undefined
          : sanitizeInboundAttachmentFileName(first.fileName, first.type, 1)
        throw withContext(error, { fileName: firstName, cause: error })
      }
      throw error
    }
  }

  const downloaded: InboundAttachmentPayload[] = []
  let totalBytes = 0
  for (let index = 0; index < resources.length; index += 1) {
    const resource = resources[index]
    if (resource === undefined) continue
    if (options.signal?.aborted === true) {
      throw new InboundAttachmentError({
        code: 'attachment_download_failed',
        phase: 'download',
        detail: 'download aborted',
        retryable: true,
      })
    }
    const position = index + 1
    const downloadType: InboundAttachmentDownloadType = resource.type === 'image' ? 'image' : 'file'
    const provisionalName = sanitizeInboundAttachmentFileName(resource.fileName, resource.type, position)

    let bytes: Uint8Array
    try {
      bytes = await options.download({ resource, downloadType, messageId })
    } catch (error) {
      const upstream = upstreamErrorDetail(error)
      throw new InboundAttachmentError({
        code: 'attachment_download_failed',
        phase: 'download',
        fileName: provisionalName,
        detail: upstream.detail,
        ...(upstream.code === undefined ? {} : { upstreamCode: upstream.code }),
        retryable: upstream.retryable,
        cause: error,
      })
    }
    if (!(bytes instanceof Uint8Array)) {
      const failure = new TypeError('download callback did not return bytes')
      throw new InboundAttachmentError({
        code: 'attachment_download_failed',
        phase: 'download',
        fileName: provisionalName,
        detail: failure.message,
        cause: failure,
      })
    }
    if (bytes.byteLength > options.limits.maxBytes) {
      throw new InboundAttachmentError({
        code: 'attachment_too_large',
        phase: 'download',
        fileName: provisionalName,
        detail: `file size ${String(bytes.byteLength)} exceeds the ${String(options.limits.maxBytes)} byte limit`,
        bytes: bytes.byteLength,
        limitBytes: options.limits.maxBytes,
      })
    }
    totalBytes += bytes.byteLength
    if (totalBytes > options.limits.maxTotalBytes) {
      throw new InboundAttachmentError({
        code: 'attachment_total_too_large',
        phase: 'download',
        fileName: provisionalName,
        detail: `total size ${String(totalBytes)} exceeds the ${String(options.limits.maxTotalBytes)} byte limit`,
        bytes: totalBytes,
        limitBytes: options.limits.maxTotalBytes,
      })
    }

    const fileName = sanitizeInboundAttachmentFileName(resource.fileName, resource.type, position, bytes)
    const mediaType = inferInboundAttachmentMediaType(fileName, bytes)
    downloaded.push({
      index: position,
      resource,
      fileName,
      ...(mediaType === undefined ? {} : { mediaType }),
      bytes,
    })
  }

  const references: TRef[] = []
  for (const payload of downloaded) {
    if (options.signal?.aborted === true) {
      throw new InboundAttachmentError({
        code: 'attachment_upload_failed',
        phase: 'upload',
        fileName: payload.fileName,
        detail: 'upload aborted',
        retryable: true,
      })
    }
    try {
      references.push(await options.upload(payload))
    } catch (error) {
      if (error instanceof InboundAttachmentError) {
        throw withContext(error, { fileName: payload.fileName, cause: error })
      }
      const upstream = upstreamErrorDetail(error)
      throw new InboundAttachmentError({
        code: 'attachment_upload_failed',
        phase: 'upload',
        fileName: payload.fileName,
        detail: upstream.detail,
        ...(upstream.code === undefined ? {} : { upstreamCode: upstream.code }),
        retryable: upstream.retryable,
        cause: error,
      })
    }
  }
  return references
}
