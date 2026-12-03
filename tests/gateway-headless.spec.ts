import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parseGatewayCliArgs, checkGatewayConfig, GatewayCliError } from '../src/gateway/cli.js'
import { redactJsonValue, redactText } from '../src/gateway/redaction.js'

describe('feishu4dsh headless CLI', () => {
  const cleanup: Array<() => Promise<void> | void> = []
  afterEach(async () => {
    for (const item of cleanup.splice(0).reverse()) await item()
  })

  it('parses supported headless commands and rejects unknown flags', () => {
    expect(parseGatewayCliArgs(['--check-config'])).toEqual({ command: 'check-config' })
    expect(parseGatewayCliArgs(['--doctor-json', '--env-file', '/tmp/x.env'])).toEqual({
      command: 'doctor-json',
      envFile: '/tmp/x.env',
    })
    expect(() => parseGatewayCliArgs(['--unknown'])).toThrow(GatewayCliError)
    expect(() => parseGatewayCliArgs(['--env-file'])).toThrow(/requires a path/)
  })

  it('loads a 0600 env file without exposing secrets in the summary', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'feishu4dsh-headless-'))
    cleanup.push(() => rm(dir, { recursive: true, force: true }))
    const envFile = join(dir, 'feishu4dsh.env')
    await writeFile(envFile, [
      'FEISHU_APP_ID=cli_abcdef123456',
      'FEISHU_APP_SECRET=super-secret-value',
      'FEISHU_REQUIRE_MENTION=false',
      'SHE_CONTROL_SOCKET=/tmp/she.sock',
    ].join('\n'), { mode: 0o600 })
    const checked = await checkGatewayConfig({ HOME: dir }, envFile)
    const serialized = JSON.stringify(checked.summary)
    expect(serialized).not.toContain('super-secret-value')
    expect(serialized).toContain('cli***456')
    expect(checked.summary).toMatchObject({
      connector: 'feishu4dsh',
      feishu: { appSecretConfigured: true, requireMention: false },
    })
  })

  it('refuses group/world-readable env files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'feishu4dsh-headless-'))
    cleanup.push(() => rm(dir, { recursive: true, force: true }))
    const envFile = join(dir, 'feishu4dsh.env')
    await writeFile(envFile, 'FEISHU_APP_ID=cli_abc\nFEISHU_APP_SECRET=secret\n', { mode: 0o644 })
    await chmod(envFile, 0o644)
    await expect(checkGatewayConfig({ HOME: dir }, envFile)).rejects.toMatchObject({
      code: 'config_file_insecure',
    })
  })

  it('redacts known secret values recursively', () => {
    expect(redactText('token=abc123', ['abc123'])).toBe('token=[REDACTED]')
    expect(redactJsonValue({ nested: ['abc123', { text: 'abc123' }] }, ['abc123'])).toEqual({
      nested: ['[REDACTED]', { text: '[REDACTED]' }],
    })
  })
})
