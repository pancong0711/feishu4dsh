import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const root = join(import.meta.dirname, '..')

async function json(path: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(join(root, path), 'utf8')) as Record<string, unknown>
}

describe('connector release compatibility declaration', () => {
  it('pins the connector version to exact SHE package release tarballs', async () => {
    const pkg = await json('package.json') as {
      version: string
      optionalDependencies: Record<string, string>
      she: Record<string, string>
      files: string[]
    }
    const compat = await json('compatibility.json') as {
      connector: { version: string; releaseTag: string; gatewayProtocol: string }
      dependencies: Record<string, { version: string; pin: string; sha256: string }>
    }
    expect(pkg.version).toBe('0.27.3')
    expect(compat.connector).toMatchObject({
      version: '0.27.3',
      releaseTag: 'connector-v0.27.3',
      gatewayProtocol: 'gateway.v1',
    })
    expect(pkg.she).toMatchObject({
      gatewayProtocol: 'gateway.v1',
      protocolVersion: '0.1.3',
      clientVersion: '0.1.4',
      compatibility: './compatibility.json',
    })
    expect(pkg.files).toContain('lib')
    expect(pkg.files).toContain('compatibility.json')
    for (const [name, expected] of Object.entries(compat.dependencies)) {
      const actual = pkg.optionalDependencies[name]
      expect(actual).toBe(expected.pin)
      expect(actual).toMatch(/^https:\/\/github\.com\/pancong0711\/she\/releases\/download\/v0\.1\.4-packages\.1\/.+\.tgz$/)
      expect(expected.sha256).toMatch(/^[a-f0-9]{64}$/)
    }
  })

  it('requires lib output and basename-only release checksums', async () => {
    const npmignore = await readFile(join(root, '.npmignore'), 'utf8')
    expect(npmignore).not.toMatch(/^lib\/?$/m)
    const packScript = await readFile(join(root, 'scripts', 'pack-connector-release.sh'), 'utf8')
    expect(packScript).toContain("node -e \"const fs=require('node:fs')")
    expect(packScript).toContain('./node_modules/.bin/tsc -b --pretty false')
    expect(packScript).toContain('sha256sum "feishu4dsh-$VERSION.tgz"')
    expect(packScript).not.toContain('sha256sum "$TARBALL"')
    const pkg = await json('package.json') as { main: string; types: string }
    expect(pkg.main).toBe('lib/index.js')
    expect(pkg.types).toBe('lib/index.d.ts')
  })

  it('keeps the published matrix and connector release metadata aligned', async () => {
    const compat = await json('compatibility.json') as {
      matrix: Array<Record<string, string>>
    }
    expect(compat.matrix[0]).toMatchObject({
      connector: '0.27.3',
      sheClient: '0.1.4',
      sheProtocol: '0.1.3',
      gatewayProtocol: 'gateway.v1',
      shePackagesRelease: 'v0.1.4-packages.1',
      status: 'current',
    })
  })
})
