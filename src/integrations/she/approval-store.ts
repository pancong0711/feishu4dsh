/**
 * Durable approval-card delivery mapping.
 *
 * This state only remembers which Feishu message renders which approval so a
 * reconnect or restart can patch the original card. SHE's approval API and
 * event stream remain the sole source of approval truth.
 * @module feishu4dsh/integrations/she/approval-store
 */

import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { RenderTarget } from '@she/protocol'
import type {
  SheAnyApprovalView,
  SheApprovalStatus,
} from './approval-types.js'

export interface SheApprovalCardRecord {
  readonly schema: 1
  readonly approvalId: string
  readonly target: RenderTarget
  readonly messageId?: string
  readonly lastEventId?: string
  readonly lastSequence?: number
  readonly lastStatus?: SheApprovalStatus
  readonly updatedAt: number
  /** Last canonical view, retained to render conflict/action-in-flight states. */
  readonly approval?: SheAnyApprovalView
}

export interface SheApprovalCardStore {
  load(approvalId: string): Promise<SheApprovalCardRecord | undefined>
  save(record: SheApprovalCardRecord): Promise<void>
  delete(approvalId: string): Promise<void>
}

/** In-memory mapping for tests and transient integrations. */
export class MemorySheApprovalCardStore implements SheApprovalCardStore {
  private readonly records = new Map<string, SheApprovalCardRecord>()

  async load(approvalId: string): Promise<SheApprovalCardRecord | undefined> {
    return this.records.get(approvalId)
  }

  async save(record: SheApprovalCardRecord): Promise<void> {
    this.records.set(record.approvalId, record)
  }

  async delete(approvalId: string): Promise<void> {
    this.records.delete(approvalId)
  }
}

/** One 0600 JSON file per approvalId, written atomically. */
export class FileSheApprovalCardStore implements SheApprovalCardStore {
  constructor(private readonly directory: string) {}

  private pathOf(approvalId: string): string {
    const digest = createHash('sha256').update(approvalId).digest('hex')
    return join(this.directory, `${digest}.json`)
  }

  async load(approvalId: string): Promise<SheApprovalCardRecord | undefined> {
    try {
      const parsed = JSON.parse(await readFile(this.pathOf(approvalId), 'utf8')) as SheApprovalCardRecord
      if (parsed.schema !== 1 || parsed.approvalId !== approvalId) return undefined
      if (typeof parsed.target !== 'object' || parsed.target === null) return undefined
      return parsed
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      return undefined
    }
  }

  async save(record: SheApprovalCardRecord): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    const path = this.pathOf(record.approvalId)
    const temp = `${path}.tmp`
    await writeFile(temp, `${JSON.stringify(record)}\n`, { mode: 0o600 })
    await rename(temp, path)
  }

  async delete(approvalId: string): Promise<void> {
    try {
      const { unlink } = await import('node:fs/promises')
      await unlink(this.pathOf(approvalId))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
}
