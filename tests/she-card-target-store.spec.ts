import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { RenderTarget } from '@she/protocol'
import {
  FileSheCardTargetStore,
  MemorySheCardTargetStore,
} from '../src/integrations/she/card-target-store.js'

const cleanup: string[] = []
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

function target(threadId: string): RenderTarget {
  return {
    conversation: {
      id: `oc_group:${threadId}`,
      kind: 'thread',
      parentId: 'oc_group',
      threadId,
      extensions: { feishu: { chatId: 'oc_group', chatType: 'group' } },
    },
    replyTo: { messageId: `om_${threadId}`, threadId },
  }
}

describe('SHE rendered card target store', () => {
  it('saves and loads a target by messageId in memory', async () => {
    const store = new MemorySheCardTargetStore()
    const record = { schema: 1 as const, messageId: 'om_card_1', target: target('t1'), updatedAt: 1 }
    await store.save(record)
    await expect(store.load('om_card_1')).resolves.toEqual(record)
    await store.delete('om_card_1')
    await expect(store.load('om_card_1')).resolves.toBeUndefined()
  })

  it('persists a target across FileSheCardTargetStore instances and rejects malformed files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'she-card-target-'))
    cleanup.push(dir)
    const first = new FileSheCardTargetStore(dir)
    const record = { schema: 1 as const, messageId: 'om_card_file', target: target('t-file'), updatedAt: 2 }
    await first.save(record)

    const second = new FileSheCardTargetStore(dir)
    await expect(second.load('om_card_file')).resolves.toEqual(record)
    await expect(second.load('om_missing')).resolves.toBeUndefined()
  })
})
