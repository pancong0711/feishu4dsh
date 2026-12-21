/**
 * Durable inbound spool for the DingTalk connector.
 *
 * One 0600 JSON file per messageId. Files are written atomically and removed
 * only after the backend has accepted (or explicitly ignored) the message.
 * A process crash between DingTalk ACK and SHE delivery therefore remains
 * recoverable on the next start.
 *
 * The spool intentionally contains the transient sessionWebhook because a
 * quick restart may still reply through it. The directory is 0700, files 0600,
 * and the value is never logged or exposed to SHE.
 * @module feishu4dsh/platforms/dingtalk/inbound-spool
 */

import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { DingTalkInboundMessage, DingTalkInboundResource } from './types.js'

export interface DingTalkInboundSpool {
  save(message: DingTalkInboundMessage): Promise<void>
  delete(messageId: string): Promise<void>
  loadAll(): Promise<recoveredDingTalkInboundSpoolEntry[]>
}

export interface recoveredDingTalkInboundSpoolEntry {
  readonly message: DingTalkInboundMessage
  readonly savedAt: number
}

interface SpoolRecord extends recoveredDingTalkInboundSpoolEntry {
  readonly schema: 1
}

const INBOUND_RESOURCE_TYPES = new Set<DingTalkInboundResource['type']>([
  'image',
  'file',
  'audio',
  'video',
  'sticker',
])

function validateResources(value: unknown): DingTalkInboundResource[] | undefined {
  if (!Array.isArray(value)) return undefined
  const resources: DingTalkInboundResource[] = []
  for (const item of value) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue
    const record = item as Record<string, unknown>
    if (typeof record.fileKey !== 'string' || record.fileKey.trim() === '') continue
    if (typeof record.type !== 'string' || !INBOUND_RESOURCE_TYPES.has(record.type as DingTalkInboundResource['type'])) continue
    resources.push({
      type: record.type as DingTalkInboundResource['type'],
      fileKey: record.fileKey,
      ...(typeof record.fileName === 'string' ? { fileName: record.fileName } : {}),
      ...(typeof record.durationMs === 'number' && Number.isFinite(record.durationMs)
        ? { durationMs: record.durationMs }
        : {}),
    })
  }
  return resources.length > 0 ? resources : undefined
}

function validateMessage(value: unknown): DingTalkInboundMessage | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (typeof record.messageId !== 'string' || record.messageId === '') return undefined
  if (typeof record.conversationId !== 'string' || record.conversationId === '') return undefined
  if (record.conversationType !== 'single' && record.conversationType !== 'group') return undefined
  if (typeof record.senderId !== 'string' || record.senderId === '') return undefined
  if (typeof record.text !== 'string') return undefined
  if (typeof record.mentionedBot !== 'boolean') return undefined
  const resources = validateResources(record.resources)
  return {
    messageId: record.messageId,
    conversationId: record.conversationId,
    conversationType: record.conversationType,
    senderId: record.senderId,
    text: record.text,
    ...(resources === undefined ? {} : { resources }),
    mentionedBot: record.mentionedBot,
    ...(typeof record.senderName === 'string' ? { senderName: record.senderName } : {}),
    ...(typeof record.robotCode === 'string' ? { robotCode: record.robotCode } : {}),
    ...(typeof record.createAt === 'number' && Number.isFinite(record.createAt) ? { createAt: record.createAt } : {}),
    ...(typeof record.replyWebhook === 'string' ? { replyWebhook: record.replyWebhook } : {}),
    ...(typeof record.replyTargetId === 'string' ? { replyTargetId: record.replyTargetId } : {}),
  }
}

/** File-backed spool with atomic writes and best-effort corruption isolation. */
export class FileDingTalkInboundSpool implements DingTalkInboundSpool {
  constructor(private readonly directory: string) {}

  private pathOf(messageId: string): string {
    const digest = createHash('sha256').update(messageId).digest('hex')
    return join(this.directory, `${digest}.json`)
  }

  private async ensureDirectory(): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    const info = await stat(this.directory)
    if (!info.isDirectory() || (info.mode & 0o077) !== 0) {
      throw new Error(`DingTalk inbound spool directory must be private (0700): ${this.directory}`)
    }
  }

  async save(message: DingTalkInboundMessage): Promise<void> {
    await this.ensureDirectory()
    const path = this.pathOf(message.messageId)
    const temp = `${path}.${randomUUID()}.tmp`
    const record: SpoolRecord = {
      schema: 1,
      savedAt: Date.now(),
      message,
    }
    await writeFile(temp, `${JSON.stringify(record)}\n`, { mode: 0o600 })
    await rename(temp, path)
  }

  async delete(messageId: string): Promise<void> {
    try {
      await unlink(this.pathOf(messageId))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }

  async loadAll(): Promise<recoveredDingTalkInboundSpoolEntry[]> {
    let names: string[]
    try {
      names = await readdir(this.directory)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
    const entries: recoveredDingTalkInboundSpoolEntry[] = []
    for (const name of names.filter(name => name.endsWith('.json')).sort()) {
      try {
        const parsed = JSON.parse(await readFile(join(this.directory, name), 'utf8')) as unknown
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) continue
        const record = parsed as Record<string, unknown>
        if (record.schema !== 1) continue
        const message = validateMessage(record.message)
        if (message === undefined) continue
        entries.push({
          message,
          savedAt: typeof record.savedAt === 'number' && Number.isFinite(record.savedAt)
            ? record.savedAt
            : Date.now(),
        })
      } catch {
        // Corrupt/partially written files are isolated instead of blocking
        // recovery of all other pending messages.
      }
    }
    return entries.sort((a, b) => a.savedAt - b.savedAt)
  }
}
