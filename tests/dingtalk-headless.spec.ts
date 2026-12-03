import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  checkDingTalkConfig,
  DingTalkCliError,
  doctorDingTalkGateway,
  parseDingTalkCliArgs,
} from '../src/platforms/dingtalk/index.js'

describe('DingTalk headless CLI', () => {
  const cleanup: Array<() => Promise<void> | void> = []
  afterEach(async () => {
    for (const item of cleanup.splice(0).reverse()) await item()
  })

  it('parses supported commands and rejects unknown flags', () => {
    expect(parseDingTalkCliArgs(['--check-config'])).toEqual({ command: 'check-config' })
    expect(parseDingTalkCliArgs(['--doctor-json', '--env-file', '/tmp/x.env'])).toEqual({
      command: 'doctor-json',
      envFile: '/tmp/x.env',
    })
    expect(() => parseDingTalkCliArgs(['--unknown'])).toThrow(DingTalkCliError)
  })

  it('loads a 0600 env file and returns a redacted summary', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dingtalk-headless-'))
    cleanup.push(() => rm(dir, { recursive: true, force: true }))
    const envFile = join(dir, 'dingtalk4dsh.env')
    const clientSecret = ['ding', 'secret'].join('-')
    await writeFile(envFile, [
      'DINGTALK_CLIENT_ID=ding-client-id',
      `DINGTALK_CLIENT_SECRET=${clientSecret}`,
      'DINGTALK_CONNECTOR_ID=dingtalk-support',
      'SHE_CONTROL_SOCKET=/tmp/she.sock',
    ].join('\n'), { mode: 0o600 })
    const checked = await checkDingTalkConfig({ HOME: dir }, envFile)
    const serialized = JSON.stringify(checked.summary)
    expect(serialized).not.toContain(clientSecret)
    expect(serialized).toContain('dingtalk-support')
    expect(checked.summary).toMatchObject({
      connector: 'dingtalk4dsh',
      connectorId: 'dingtalk-support',
      dingtalk: { clientSecretConfigured: true },
    })
  })

  it('doctor reports the optional DingTalk SDK check explicitly', async () => {
    const result = await doctorDingTalkGateway({
      DINGTALK_CLIENT_ID: 'client-id',
      DINGTALK_CLIENT_SECRET: ['client', 'secret'].join('-'),
      SHE_CONTROL_SOCKET: '/tmp/she.sock',
      SHE_TOKEN_FILE: '/tmp/she.token',
    })
    expect(result.checks.some(check => check.id === 'dingtalk_sdk')).toBe(true)
  })

  it('refuses group/world-readable env files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dingtalk-headless-'))
    cleanup.push(() => rm(dir, { recursive: true, force: true }))
    const envFile = join(dir, 'dingtalk4dsh.env')
    await writeFile(envFile, 'DINGTALK_CLIENT_ID=x\nDINGTALK_CLIENT_SECRET=y\n', { mode: 0o644 })
    await chmod(envFile, 0o644)
    await expect(checkDingTalkConfig({ HOME: dir }, envFile)).rejects.toMatchObject({
      code: 'config_file_insecure',
    })
  })
})
