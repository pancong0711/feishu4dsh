import { describe, expect, it } from 'vitest'
import {
  DEFAULT_INBOUND_ATTACHMENT_LIMITS,
  ingestInboundAttachments,
  InboundAttachmentError,
  inferInboundAttachmentMediaType,
  sanitizeInboundAttachmentFileName,
  sniffInboundMediaType,
  type InboundAttachmentLimits,
} from '../src/attachments.js'

const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00])
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
const PDF = Buffer.from('%PDF-1.7\n')

const limits: InboundAttachmentLimits = {
  maxBytes: 1024,
  maxTotalBytes: 2048,
  maxCount: 10,
}

describe('inbound attachment normalization', () => {
  it('ships defaults aligned with SHE 10 MiB receive limits', () => {
    expect(DEFAULT_INBOUND_ATTACHMENT_LIMITS).toEqual({
      maxBytes: 10 * 1024 * 1024,
      maxTotalBytes: 20 * 1024 * 1024,
      maxCount: 10,
    })
  })

  it('reduces untrusted names to a safe basename and keeps extensions', () => {
    expect(sanitizeInboundAttachmentFileName('../evil.zip', 'file', 1)).toBe('evil.zip')
    expect(sanitizeInboundAttachmentFileName('a/b/c.zip', 'file', 1)).toBe('c.zip')
    expect(sanitizeInboundAttachmentFileName('a\\b\\c.zip', 'file', 1)).toBe('c.zip')
    expect(sanitizeInboundAttachmentFileName('\u0000evil\u0007.zip', 'file', 1)).toBe('evil.zip')
    expect(sanitizeInboundAttachmentFileName('../../', 'file', 1)).toBe('attachment-1.bin')
    expect(sanitizeInboundAttachmentFileName('', 'file', 1)).toBe('attachment-1.bin')
    expect(sanitizeInboundAttachmentFileName('   ', 'file', 1)).toBe('attachment-1.bin')
    expect(sanitizeInboundAttachmentFileName('项目资料.zip', 'file', 1)).toBe('项目资料.zip')
    expect(sanitizeInboundAttachmentFileName('report:final?.zip', 'file', 1)).toBe('report_final_.zip')
  })

  it('uses resource-type fallbacks and infers an extension from magic bytes', () => {
    expect(sanitizeInboundAttachmentFileName(undefined, 'image', 2)).toBe('image-2.png')
    expect(sanitizeInboundAttachmentFileName(undefined, 'file', 3, ZIP)).toBe('attachment-3.zip')
    expect(sanitizeInboundAttachmentFileName(undefined, 'image', 4, JPEG)).toBe('image-4.jpg')
  })

  it('caps overlong names at 120 characters while preserving the extension', () => {
    const safe = sanitizeInboundAttachmentFileName(`${'x'.repeat(400)}.zip`, 'file', 1)
    expect(safe.length).toBeLessThanOrEqual(120)
    expect(safe.endsWith('.zip')).toBe(true)
    const unicode = sanitizeInboundAttachmentFileName(`${'项'.repeat(200)}.zip`, 'file', 1)
    expect(Array.from(unicode).length).toBeLessThanOrEqual(120)
    expect(Buffer.byteLength(unicode, 'utf8')).toBeLessThanOrEqual(255)
    expect(unicode.endsWith('.zip')).toBe(true)
  })

  it('infers media types from extension or file magic and omits unknown types', () => {
    expect(inferInboundAttachmentMediaType('project.zip')).toBe('application/zip')
    expect(inferInboundAttachmentMediaType('photo.PNG')).toBe('image/png')
    expect(inferInboundAttachmentMediaType('photo.jpeg')).toBe('image/jpeg')
    expect(inferInboundAttachmentMediaType('anim.gif')).toBe('image/gif')
    expect(inferInboundAttachmentMediaType('photo.webp')).toBe('image/webp')
    expect(inferInboundAttachmentMediaType('report.pdf')).toBe('application/pdf')
    expect(inferInboundAttachmentMediaType('mystery.bin', ZIP)).toBe('application/zip')
    expect(inferInboundAttachmentMediaType('mystery.bin', PNG)).toBe('image/png')
    expect(inferInboundAttachmentMediaType('mystery.xyz')).toBeUndefined()
    expect(sniffInboundMediaType(PDF)).toBe('application/pdf')
  })
})

describe('ingestInboundAttachments', () => {
  it('downloads all resources first, then uploads in original order', async () => {
    const events: string[] = []
    const uploaded: Array<{ fileName: string; mediaType?: string; bytes: Uint8Array }> = []
    const refs = await ingestInboundAttachments({
      resources: [
        { type: 'file', fileKey: 'f1', fileName: 'project.zip' },
        { type: 'image', fileKey: 'i1' },
      ],
      messageId: 'om_1',
      limits,
      download: async input => {
        events.push(`download:${input.resource.fileKey}:${input.downloadType}`)
        return input.resource.fileKey === 'f1' ? ZIP : PNG
      },
      upload: async input => {
        events.push(`upload:${input.fileName}`)
        uploaded.push({
          fileName: input.fileName,
          ...(input.mediaType === undefined ? {} : { mediaType: input.mediaType }),
          bytes: input.bytes,
        })
        return { id: `ref-${String(input.index)}` }
      },
    })
    expect(refs).toEqual([{ id: 'ref-1' }, { id: 'ref-2' }])
    expect(events).toEqual([
      'download:f1:file',
      'download:i1:image',
      'upload:project.zip',
      'upload:image-2.png',
    ])
    expect(uploaded[0]).toMatchObject({ fileName: 'project.zip', mediaType: 'application/zip' })
    expect(uploaded[1]).toMatchObject({ fileName: 'image-2.png', mediaType: 'image/png' })
    expect(Buffer.from(uploaded[0]!.bytes).equals(ZIP)).toBe(true)
  })

  it('rejects the count limit before any download or upload', async () => {
    let calls = 0
    await expect(ingestInboundAttachments({
      resources: [
        { type: 'file', fileKey: 'f1', fileName: 'a.zip' },
        { type: 'file', fileKey: 'f2', fileName: 'b.zip' },
      ],
      messageId: 'om_1',
      limits: { maxBytes: 100, maxTotalBytes: 200, maxCount: 1 },
      download: async () => { calls += 1; return ZIP },
      upload: async () => { calls += 1; return 'ref' },
    })).rejects.toMatchObject({ code: 'attachment_count_exceeded', phase: 'validate', limitCount: 1 })
    expect(calls).toBe(0)
  })

  it('rejects an oversized file after download and never calls upload', async () => {
    let uploads = 0
    await expect(ingestInboundAttachments({
      resources: [{ type: 'file', fileKey: 'f1', fileName: 'big.zip' }],
      messageId: 'om_1',
      limits: { maxBytes: 4, maxTotalBytes: 100, maxCount: 10 },
      download: async () => ZIP,
      upload: async () => { uploads += 1; return 'ref' },
    })).rejects.toMatchObject({
      code: 'attachment_too_large',
      phase: 'download',
      fileName: 'big.zip',
      bytes: ZIP.byteLength,
      limitBytes: 4,
    })
    expect(uploads).toBe(0)
  })

  it('stops downloading once the message total is exceeded', async () => {
    let downloads = 0
    let uploads = 0
    await expect(ingestInboundAttachments({
      resources: [
        { type: 'file', fileKey: 'f1', fileName: 'a.zip' },
        { type: 'file', fileKey: 'f2', fileName: 'b.zip' },
        { type: 'file', fileKey: 'f3', fileName: 'c.zip' },
      ],
      messageId: 'om_1',
      limits: { maxBytes: 100, maxTotalBytes: 10, maxCount: 10 },
      download: async () => { downloads += 1; return ZIP },
      upload: async () => { uploads += 1; return 'ref' },
    })).rejects.toMatchObject({ code: 'attachment_total_too_large', phase: 'download' })
    expect(downloads).toBe(2)
    expect(uploads).toBe(0)
  })

  it('requires messageId for message-scoped downloads', async () => {
    let downloads = 0
    await expect(ingestInboundAttachments({
      resources: [{ type: 'file', fileKey: 'f1', fileName: 'project.zip' }],
      limits,
      download: async () => { downloads += 1; return ZIP },
      upload: async () => 'ref',
    })).rejects.toMatchObject({
      code: 'attachment_message_id_missing',
      phase: 'download',
      fileName: 'project.zip',
    })
    expect(downloads).toBe(0)
  })

  it('aborts on download failure without uploading anything', async () => {
    let uploads = 0
    await expect(ingestInboundAttachments({
      resources: [{ type: 'file', fileKey: 'f1', fileName: 'project.zip' }],
      messageId: 'om_1',
      limits,
      download: async () => { throw new Error('permission denied') },
      upload: async () => { uploads += 1; return 'ref' },
    })).rejects.toMatchObject({
      code: 'attachment_download_failed',
      phase: 'download',
      fileName: 'project.zip',
      detail: 'permission denied',
    })
    expect(uploads).toBe(0)
  })

  it('stops on the first upload failure and preserves upstream code/message', async () => {
    const attempted: string[] = []
    await expect(ingestInboundAttachments({
      resources: [
        { type: 'file', fileKey: 'f1', fileName: 'a.zip' },
        { type: 'file', fileKey: 'f2', fileName: 'b.zip' },
        { type: 'file', fileKey: 'f3', fileName: 'c.zip' },
      ],
      messageId: 'om_1',
      limits,
      download: async () => ZIP,
      upload: async input => {
        attempted.push(input.fileName)
        if (input.fileName === 'b.zip') {
          throw Object.assign(new Error('attachment exceeds maximum size'), { code: 'invalid_request' })
        }
        return 'ref'
      },
    })).rejects.toMatchObject({
      code: 'attachment_upload_failed',
      phase: 'upload',
      fileName: 'b.zip',
      upstreamCode: 'invalid_request',
      detail: 'invalid_request: attachment exceeds maximum size',
    })
    expect(attempted).toEqual(['a.zip', 'b.zip'])
  })

  it('preserves a structured unsupported-upload error and attaches the filename', async () => {
    await expect(ingestInboundAttachments({
      resources: [{ type: 'file', fileKey: 'f1', fileName: 'a.zip' }],
      messageId: 'om_1',
      limits,
      download: async () => ZIP,
      upload: async () => {
        throw new InboundAttachmentError({
          code: 'attachment_upload_unsupported',
          phase: 'upload',
          detail: '当前 @she/client 不支持入站附件上传',
        })
      },
    })).rejects.toMatchObject({
      code: 'attachment_upload_unsupported',
      phase: 'upload',
      fileName: 'a.zip',
      detail: '当前 @she/client 不支持入站附件上传',
    })
  })
})
