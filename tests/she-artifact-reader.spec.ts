import { describe, expect, it } from 'vitest'
import type { ArtifactRef } from '@she/protocol'
import { createSheArtifactReader } from '../src/integrations/she/index.js'

const artifact: ArtifactRef = {
  id: 'artifact-1',
  fileName: 'report.md',
  bytes: 8,
  mediaType: 'text/markdown',
}

describe('shared SHE artifact reader', () => {
  it('lazily resolves the active client and delegates downloadArtifact', async () => {
    const calls: Array<{ artifactId: string; signal?: AbortSignal }> = []
    let client: {
      downloadArtifact?: (artifactId: string, signal?: AbortSignal) => Promise<{
        bytes: Uint8Array
        contentType?: string
      }>
    } | undefined
    const reader = createSheArtifactReader(() => client)
    client = {
      downloadArtifact: async (artifactId, signal) => {
        calls.push({ artifactId, ...(signal === undefined ? {} : { signal }) })
        return { bytes: Buffer.from('report'), contentType: 'text/markdown' }
      },
    }
    const controller = new AbortController()
    await expect(reader(artifact, controller.signal)).resolves.toEqual({
      bytes: Buffer.from('report'),
      contentType: 'text/markdown',
    })
    expect(calls).toEqual([{ artifactId: 'artifact-1', signal: controller.signal }])
  })

  it('fails closed when the active client or method is absent', async () => {
    const reader = createSheArtifactReader(() => undefined)
    await expect(reader(artifact)).rejects.toThrow('SHE client does not expose artifact download')
    const noMethod = createSheArtifactReader(() => ({}))
    await expect(noMethod(artifact)).rejects.toThrow('SHE client does not expose artifact download')
  })
})
