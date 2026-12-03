import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import * as plugin from '../src/index.js'
import { resolveAuthorization } from '../src/acl.js'
import { resolveConfig } from '../src/config.js'
import { createDshChannelPort } from '../src/runtime.js'

describe('dsh plugin compatibility guard', () => {
  it('keeps the Cordis plugin public shape stable', () => {
    expect(plugin.name).toBe('feishu4dsh')
    expect(plugin.inject).toEqual(['agents'])
    expect(typeof plugin.apply).toBe('function')
    expect(typeof plugin.Config).toBe('function')
  })

  it('resolves the deployed legacy Feishu profile config unchanged', () => {
    const appSecret = ['audit', 'secret'].join('-')
    const resolved = resolveConfig({
      appId: 'cli_audit',
      appSecret,
      agentPreset: 'minimal',
      workspaceRoots: ['/home/bot2603/Projects'],
      sessionScope: 'chat-thread',
      requireMention: true,
      senderAllowlist: ['ou_test'],
      approvers: ['ou_test'],
      chatWorkspaces: { 'oc_test@omt_test': '/home/bot2603' },
      userWorkspaces: ['/home/bot2603/Projects'],
      chatPresets: { 'oc_test@omt_test': 'minimal' },
      modelEfforts: { 'opencode-go/deepseek-v4.1-flash': 'high' },
      modelCatalog: ['opencode-go/deepseek-v4.1-flash'],
      chatSessions: {},
      chatActiveGen: {},
      chatReasoning: {},
    })
    expect(resolved.channel).toBe('feishu')
    expect(resolved.appId).toBe('cli_audit')
    expect(resolved.agentPreset).toBe('minimal')
    expect(resolved.sessionScope).toBe('chat-thread')
    expect(resolved.requireMention).toBe(true)
    expect(resolved.senderAllowlist).toEqual(['ou_test'])
    expect(resolved.approvers).toEqual(['ou_test'])
    expect(resolved.chatWorkspaces).toEqual({ 'oc_test@omt_test': '/home/bot2603' })
    expect(resolved.modelCatalog).toEqual(['opencode-go/deepseek-v4.1-flash'])
  })

  it('constructs the Feishu ChannelPort by default without touching DingTalk', () => {
    const appSecret = ['audit', 'secret'].join('-')
    const config = resolveConfig({ appId: 'cli_audit', appSecret })
    const port = createDshChannelPort(config, resolveAuthorization(config), () => undefined, 'Thinking...')
    expect(typeof port.connect).toBe('function')
    expect(typeof port.send).toBe('function')
    expect(typeof port.stream).toBe('function')
    expect(typeof port.updateCard).toBe('function')
  })

  it('keeps optional connector dependencies out of the dsh plugin dependency path', () => {
    const pkg = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>
      optionalDependencies: Record<string, string>
    }
    expect(pkg.dependencies).not.toHaveProperty('@she/client')
    expect(pkg.dependencies).not.toHaveProperty('@she/protocol')
    expect(pkg.dependencies).not.toHaveProperty('dingtalk-stream')
    expect(pkg.optionalDependencies).toHaveProperty('@she/client')
    expect(pkg.optionalDependencies).toHaveProperty('@she/protocol')
    expect(pkg.optionalDependencies).toHaveProperty('dingtalk-stream')

    const runtimeSource = readFileSync(join(import.meta.dirname, '..', 'src', 'runtime.ts'), 'utf8')
    expect(runtimeSource).not.toMatch(/from ['"]@she\//)
    expect(runtimeSource).not.toMatch(/from ['"]dingtalk-stream['"]/)
  })
})
