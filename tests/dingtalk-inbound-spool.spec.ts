import { mkdtemp, readdir, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { FileDingTalkInboundSpool } from '../src/platforms/dingtalk/index.js'

const cleanup: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const item of cleanup.splice(0).reverse()) await item()
})

describe('DingTalk inbound spool', () => {
  it('round-trips messages in 0600 files and deletes them only on request', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dingtalk-spool-'))
    cleanup.push(async () => {
      const { rm } = await import('node:fs/promises')
      await rm(dir, { recursive: true, force: true })
    })
    const spool = new FileDingTalkInboundSpool(join(dir, 'inbox'))
    const message = {
      messageId: 'msg-1',
      conversationId: 'cid-1',
      conversationType: 'group' as const,
      senderId: 'staff-1',
      text: '<file key="dc-1" name="project.zip"/>',
      resources: [{ type: 'file' as const, fileKey: 'dc-1', fileName: 'project.zip' }],
      mentionedBot: true,
      replyWebhook: 'https://oapi.dingtalk.com/robot/send?access_token=x',
      replyTargetId: 'dt-target:1',
    }
    await spool.save(message)
    const files = await readdir(join(dir, 'inbox'))
    expect(files).toHaveLength(1)
    const info = await stat(join(dir, 'inbox', files[0]!))
    expect(info.mode & 0o777).toBe(0o600)
    expect(await spool.loadAll()).toEqual([{ message, savedAt: expect.any(Number) }])
    await spool.delete('msg-1')
    expect(await spool.loadAll()).toEqual([])
  })

  it('isolates corrupt spool files instead of blocking recovery', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dingtalk-spool-corrupt-'))
    cleanup.push(async () => {
      const { rm } = await import('node:fs/promises')
      await rm(dir, { recursive: true, force: true })
    })
    const inbox = join(dir, 'inbox')
    const spool = new FileDingTalkInboundSpool(inbox)
    await spool.save({
      messageId: 'msg-good',
      conversationId: 'cid-1',
      conversationType: 'single',
      senderId: 'staff-1',
      text: 'good',
      mentionedBot: true,
    })
    await writeFile(join(inbox, 'broken.json'), '{not-json', { mode: 0o600 })
    expect((await spool.loadAll()).map(entry => entry.message.messageId)).toEqual(['msg-good'])
  })
})
