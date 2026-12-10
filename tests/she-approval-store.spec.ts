import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { FileSheApprovalCardStore } from '../src/integrations/she/index.js'
import { permissionApproval } from './she-approval-fixtures.js'

const cleanup: string[] = []
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

describe('SHE approval card store', () => {
  it('restores approvalId -> Feishu message mapping across store recreation', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'she-approval-store-'))
    cleanup.push(dir)
    const first = new FileSheApprovalCardStore(dir)
    await first.save({
      schema: 1,
      approvalId: permissionApproval.request.approvalId,
      target: { conversation: { id: 'chat-1', kind: 'group' } },
      messageId: 'om_card_1',
      lastEventId: 'event-1',
      lastSequence: 7,
      lastStatus: 'pending',
      updatedAt: 1,
      approval: permissionApproval,
    })
    const second = new FileSheApprovalCardStore(dir)
    await expect(second.load(permissionApproval.request.approvalId)).resolves.toMatchObject({
      approvalId: permissionApproval.request.approvalId,
      messageId: 'om_card_1',
      lastEventId: 'event-1',
      lastStatus: 'pending',
    })
    const files = await import('node:fs/promises').then(fs => fs.readdir(dir))
    expect(files).toHaveLength(1)
    expect((await stat(join(dir, files[0]!))).mode & 0o777).toBe(0o600)
    await second.delete(permissionApproval.request.approvalId)
    await expect(second.load(permissionApproval.request.approvalId)).resolves.toBeUndefined()
  })
})
