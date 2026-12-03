import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const root = join(import.meta.dirname, '..', 'src', 'integrations', 'she')

describe('SHE integration dependency boundary', () => {
  it('imports only public @she packages and never dsh/bridge/secretary internals', async () => {
    const files = (await readdir(root)).filter(file => file.endsWith('.ts'))
    const source = await Promise.all(files.map(file => readFile(join(root, file), 'utf8')))
    const all = source.join('\n')
    expect(all).toMatch(/@she\/(client|protocol)/)
    expect(all).not.toMatch(/@she\/(core|control|store|agent|sandbox)/)
    expect(all).not.toMatch(/from ['"](?:\.\.\/)+(?:bridge|runtime)\.js['"]/)
    expect(all).not.toMatch(/secretary/)
  })

  it('uses the official GatewayMessageResult and native client.message surface', async () => {
    const source = await Promise.all([
      readFile(join(import.meta.dirname, '..', 'src', 'integrations', 'she', 'client.ts'), 'utf8'),
      readFile(join(import.meta.dirname, '..', 'src', 'integrations', 'she', 'runtime.ts'), 'utf8'),
    ])
    const all = source.join('\n')
    expect(all).not.toMatch(/SheGatewayMessageResult/)
    expect(all).not.toMatch(/postSheGatewayMessage/)
    expect(all).not.toMatch(/createSheGatewayClient/)
    expect(all).toMatch(/@she\/protocol/)
  })

  it('keeps the shared channel core free of dsh/Cordis imports', async () => {
    const files = ['adapter.ts', 'acl.ts', join('channel', 'core.ts'), join('channel', 'index.ts')]
    const source = await Promise.all(files.map(file => readFile(join(import.meta.dirname, '..', 'src', file), 'utf8')))
    const all = source.join('\n')
    expect(all).not.toMatch(/@deepseek-ai\/cordis/)
    expect(all).not.toMatch(/from ['"]\.\/host\.js['"]/)
    expect(all).not.toMatch(/from ['"]\.\/runtime\.js['"]/)
    expect(all).not.toMatch(/from ['"]\.\/bridge\.js['"]/)
  })

  it('keeps the standalone SHE gateway free of dsh bridge/host imports', async () => {
    const root = join(import.meta.dirname, '..', 'src', 'gateway')
    const files = (await readdir(root)).filter(file => file.endsWith('.ts'))
    const source = await Promise.all(files.map(file => readFile(join(root, file), 'utf8')))
    const all = source.join('\n')
    expect(all).not.toMatch(/@deepseek-ai\/cordis/)
    expect(all).not.toMatch(/from ['"]\.\.\/(?:bridge|host|runtime)\.js['"]/)
    expect(all).not.toMatch(/from ['"]\.\.\/config\.js['"]/)
  })

  it('keeps public SHE packages optional so the dsh plugin can install without them', async () => {
    const raw = await readFile(join(import.meta.dirname, '..', 'package.json'), 'utf8')
    const pkg = JSON.parse(raw) as {
      dependencies?: Record<string, string>
      optionalDependencies?: Record<string, string>
    }
    const requiredSheDeps = Object.keys(pkg.dependencies ?? {}).filter(name => name.startsWith('@she/'))
    expect(requiredSheDeps).toEqual([])
    expect(pkg.optionalDependencies?.['@she/client']).toMatch(/v0\.1\.1-packages\.1\/she-client-0\.1\.2\.tgz$/)
    expect(pkg.optionalDependencies?.['@she/protocol']).toMatch(/(?:v0\.1\.1-packages\.1\/she-protocol-0\.1\.1\.tgz|file:vendor\/she-protocol-0\.1\.2\.tgz)$/)
  })
})
