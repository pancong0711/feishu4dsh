/**
 * Durable ordinary-card target mapping.
 *
 * Feishu card callbacks only carry the clicked message id and chat id, not the
 * original thread. A process-local map therefore cannot survive a restart or
 * bounded-cache eviction and silently degrades the interaction to a chat-level
 * conversation. This store persists the original RenderTarget for rendered
 * cards so clicks recover the exact thread and reply anchor.
 *
 * No task/business state lives here: SHE remains the source of truth and the
 * record only lets the connector render the click back to the original window.
 * @module feishu4dsh/integrations/she/card-target-store
 */

import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { RenderTarget } from '@she/protocol'

export interface SheCardTargetRecord {
  readonly schema: 1
  readonly messageId: string
  readonly target: RenderTarget
  readonly updatedAt: number
}

export interface SheCardTargetStore {
  load(messageId: string): Promise<SheCardTargetRecord | undefined>
  save(record: SheCardTargetRecord): Promise<void>
  delete(messageId: string): Promise<void>
}

/** In-memory target mapping for tests and transient integrations. */
export class MemorySheCardTargetStore implements SheCardTargetStore {
  private readonly records = new Map<string, SheCardTargetRecord>()

  async load(messageId: string): Promise<SheCardTargetRecord | undefined> {
    return this.records.get(messageId)
  }

  async save(record: SheCardTargetRecord): Promise<void> {
    this.records.set(record.messageId, record)
  }

  async delete(messageId: string): Promise<void> {
    this.records.delete(messageId)
  }
}

function isRenderTarget(value: unknown): value is RenderTarget {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const record = value as { conversation?: unknown }
  if (typeof record.conversation !== 'object' || record.conversation === null || Array.isArray(record.conversation)) {
    return false
  }
  const conversation = record.conversation as { id?: unknown; kind?: unknown }
  return typeof conversation.id === 'string' && conversation.id !== ''
    && typeof conversation.kind === 'string' && conversation.kind !== ''
}

/** One 0600 JSON file per card messageId, written atomically. */
export class FileSheCardTargetStore implements SheCardTargetStore {
  constructor(private readonly directory: string) {}

  private pathOf(messageId: string): string {
    const digest = createHash('sha256').update(messageId).digest('hex')
    return join(this.directory, `${digest}.json`)
  }

  async load(messageId: string): Promise<SheCardTargetRecord | undefined> {
    try {
      const parsed = JSON.parse(await readFile(this.pathOf(messageId), 'utf8')) as SheCardTargetRecord
      if (parsed.schema !== 1 || parsed.messageId !== messageId) return undefined
      if (!isRenderTarget(parsed.target)) return undefined
      return parsed
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      return undefined
    }
  }

  async save(record: SheCardTargetRecord): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    const path = this.pathOf(record.messageId)
    const temp = `${path}.tmp`
    await writeFile(temp, `${JSON.stringify(record)}\n`, { mode: 0o600 })
    await rename(temp, path)
  }

  async delete(messageId: string): Promise<void> {
    try {
      const { unlink } = await import('node:fs/promises')
      await unlink(this.pathOf(messageId))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
}
