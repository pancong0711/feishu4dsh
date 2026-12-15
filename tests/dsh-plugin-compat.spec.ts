import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { findHostPackagesDir, hostModuleEntry, hostVersionOf, isHost030, readHostTypeTree } from './host-install.js'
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

  it('declares the dual-generation dsh engine floor (0.2.1 through 0.3)', () => {
    const pkg = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8')) as {
      engines?: Record<string, string>
    }
    expect(pkg.engines?.dsh).toBe('>=0.2.1-rc.2')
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

/* ------------------------------------------------------------------ */
/* R58: dsh 0.3.0-rc.2 forward-compatibility gate                      */
/* ------------------------------------------------------------------ */

/** Strip YAML comments so explanations may name removed rows/packages. */
function livePatchLines(): string {
  return readFileSync(join(import.meta.dirname, '..', 'cordis.patch.yml'), 'utf8')
    .split('\n')
    .map(line => line.replace(/(^|\s)#.*$/, ''))
    .join('\n')
}

describe('dsh 0.3 forward-compatibility gate (host-free)', () => {
  it('ships both host-generation subagent model-selection knobs', () => {
    const patch = livePatchLines()
    // 0.2.1 reads modelSelectionSettings (host settings row required);
    // 0.3 reads modelSelection/modelDiscovery on the tool row.
    expect(patch).toContain('modelSelectionSettings: true')
    expect(patch).toContain('modelSelection: true')
    expect(patch).toContain('modelDiscovery: true')
    expect(patch).toContain(
      "- id: subagent-model-selection-settings\n      name: '@deepseek-ai/dsh-tool-subagent/model-selection-settings'",
    )
  })

  it('reports unusable environment overrides through publishDshVersion only (R80 A1)', async () => {
    const runtime = await import('../src/runtime.js')
    const previousVersion = process.env.FEISHU4DSH_DSH_VERSION
    const previousCapability = process.env.FEISHU4DSH_LIST_AGENTS_AVAILABLE
    process.env.FEISHU4DSH_DSH_VERSION = 'garbage'
    process.env.FEISHU4DSH_LIST_AGENTS_AVAILABLE = 'maybe'
    try {
      // Detection must not throw or write to stderr from module scope: the
      // helpers are reachable during initialization, before `internals` exists.
      expect(runtime.detectDshVersion(), 'bad declaration falls back to probing').toBeDefined()
      const issues = runtime.takeDetectionIssues()
      expect(issues.length).toBe(2)
      expect(issues.join('\n')).toContain('FEISHU4DSH_DSH_VERSION')
      expect(issues.join('\n')).toContain('FEISHU4DSH_LIST_AGENTS_AVAILABLE')
      // Drained: a second read reports nothing pending.
      expect(runtime.takeDetectionIssues()).toEqual([])
    } finally {
      if (previousVersion === undefined) delete process.env.FEISHU4DSH_DSH_VERSION
      else process.env.FEISHU4DSH_DSH_VERSION = previousVersion
      if (previousCapability === undefined) delete process.env.FEISHU4DSH_LIST_AGENTS_AVAILABLE
      else process.env.FEISHU4DSH_LIST_AGENTS_AVAILABLE = previousCapability
    }
  })

  it('publishes onto a permissive root and stays silent on a 4.2-style fiber ctx (R81)', async () => {
    const runtime = await import('../src/runtime.js')
    const { Context } = await import('@deepseek-ai/cordis')
    // A bare root context accepts undeclared writes; both keys must land and be
    // readable by descendant contexts (the shape the Loader evaluates against).
    const root = new Context() as unknown as Record<string, unknown>
    expect(runtime.publishDshVersion(root as never, '0.3.0-rc.2')).toBe('0.3.0-rc.2')
    const child = (root as any).extend({}) as Record<string, unknown>
    expect(child[runtime.DSH_VERSION_KEY]).toBe('0.3.0-rc.2')
    expect(typeof child[runtime.LIST_AGENTS_CAPABILITY_KEY]).toBe('boolean')

    // R81 regression: a plugin fiber ctx (cordis 4.2 proxy) REJECTS undeclared
    // writes and even `ctx.root` reads. publishDshVersion must neither throw nor
    // emit a per-boot warning — the shipped gate is static, so nothing depends
    // on this publish succeeding.
    const captured: unknown[] = []
    const previousNotify = runtime.internals.notify
    runtime.internals.notify = (line: string) => void captured.push(line)
    try {
      let fiberCtx: unknown
      ;(root as any).plugin({
        name: 'r81-probe',
        inject: [],
        apply: (ctx: unknown) => { fiberCtx = ctx },
      })
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(() => runtime.publishDshVersion(fiberCtx as never, '0.3.0-rc.2')).not.toThrow()
      expect(runtime.publishDshVersion(fiberCtx as never, '0.3.0-rc.2')).toBe('0.3.0-rc.2')
      expect(captured.filter(line => String(line).includes('could not publish'))).toEqual([])
    } finally {
      runtime.internals.notify = previousNotify
    }
  })

  it('suppresses list-agents statically on every generation (R81)', async () => {
    // R80 A1 restored the 0.2.x disable; R81 dropped the patch-layer `!!js` gate
    // because entry options are evaluated against a context no plugin can publish
    // into under cordis 4.2 (`cannot get property "dshVersion" without inject` →
    // `disabled expression failed` + `warning: 1 entry did not activate`).
    const runtime = await import('../src/runtime.js')
    expect(runtime.patchDisabledExpressions(), 'no gated expressions ship').toEqual(new Map())
    const statics = runtime.patchStaticDisableIds()
    expect(statics.has('tool-subagent-list-agents'), 'base row disabled on 0.2.x').toBe(true)
    expect(statics.has('feishu4dsh-tool-subagent-list-agents'), 'R81 dropped the redundant slot').toBe(false)
    for (const version of ['0.2.1-rc.2', '0.3.0-rc.2', '0.4.0', 'garbage', undefined]) {
      expect(runtime.listAgentsRowMountsFor(version), String(version)).toBe(false)
      expect(runtime.listAgentsRegisteredFor(version), String(version)).toBe(false)
    }
    expect(runtime.isLegacyDshGeneration('0.2.1-rc.2')).toBe(true)
    expect(runtime.isLegacyDshGeneration('0.3.0-rc.2')).toBe(false)
    expect(runtime.classifyDshGeneration('garbage')).toBe('unknown')
  })

  it('the bridge and model-selection modules carry the 0.3 native path', () => {
    const bridge = readFileSync(join(import.meta.dirname, '..', 'src', 'bridge.ts'), 'utf8')
    const selector = readFileSync(join(import.meta.dirname, '..', 'src', 'model-selection.ts'), 'utf8')
    expect(bridge).toContain('applyNativeAgentModelSelection')
    expect(bridge).toContain('installNativeAgentModelSelection')
    expect(bridge).toContain("env.host.on('agent/assistant-stream'")
    // The native path must not register the 0.2.x agent/request override.
    expect(selector).toContain('installNativeAgentModelSelection')
    expect(selector).toContain('applyNativeAgentModelSelection')
    expect(selector).toContain("if (model === undefined || typeof model.select !== 'function'")
  })
})

const hostRoot = findHostPackagesDir()

describe.skipIf(hostRoot === undefined)('dsh 0.3 forward-compatibility gate (installed host)', () => {
  it('detects the booted host version from its profile tree (R81)', async () => {
    // The detection half still matters for diagnostics and TS-side decisions,
    // even though the patch no longer gates on it.
    const runtime = await import('../src/runtime.js')
    const home = mkdtempSync(join(tmpdir(), 'f4d-detect-'))
    try {
      const pkgDir = join(home, 'profiles', 'probe', 'node_modules', '@deepseek-ai', 'dsh')
      mkdirSync(pkgDir, { recursive: true })
      writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.3.0-rc.2' }))
      const previousHome = process.env.DSH_HOME
      const previousProfile = process.env.DSH_PROFILE
      process.env.DSH_HOME = home
      process.env.DSH_PROFILE = 'probe'
      try {
        expect(runtime.detectDshVersion()).toBe('0.3.0-rc.2')
        expect(runtime.classifyDshGeneration(runtime.detectDshVersion())).toBe('supported-modern')
        // Static suppression holds regardless of what this host exports.
        expect(runtime.listAgentsRowMountsFor('0.3.0-rc.2')).toBe(false)
      } finally {
        if (previousHome === undefined) delete process.env.DSH_HOME
        else process.env.DSH_HOME = previousHome
        if (previousProfile === undefined) delete process.env.DSH_PROFILE
        else process.env.DSH_PROFILE = previousProfile
      }
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('the located host never ends up mounting list_agents (R81)', async () => {
    const runtime = await import('../src/runtime.js')
    const manifestPath = join(hostRoot as string, 'dsh-tool-subagent-control', 'package.json')
    expect(existsSync(manifestPath)).toBe(true)
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { exports?: Record<string, unknown> }
    const exported = manifest.exports !== undefined && Object.hasOwn(manifest.exports, './list-agents')
    const hostVersion = hostVersionOf(hostRoot as string)
    const previousDeclared = process.env.FEISHU4DSH_DSH_VERSION
    if (typeof hostVersion === 'string') process.env.FEISHU4DSH_DSH_VERSION = hostVersion
    try {
      // Whatever the host exports, the shipped patch keeps our slot off, so the
      // tool cannot be registered through us on either generation.
      expect(runtime.listAgentsRegisteredFor(hostVersion)).toBe(false)
      expect(runtime.listAgentsRowMountsFor(hostVersion)).toBe(false)
      // The capability probe itself still reports the truth about the host copy.
      expect(runtime.hostExportsListAgents()).toBe(exported)
    } finally {
      if (previousDeclared === undefined) delete process.env.FEISHU4DSH_DSH_VERSION
      else process.env.FEISHU4DSH_DSH_VERSION = previousDeclared
    }
  })

  it('the real patch composer keeps list_agents off on both generations (R81)', async () => {
    // Exercise the INSTALLED host's own composer instead of a re-implementation:
    // `applyEntryPatches` resolves non-insert patches by ID BEFORE any expression
    // runs, which is exactly the constraint that forced R81 to go static.
    const file = hostModuleEntry(hostRoot as string, 'cordis-plugin-include') ?? hostModuleEntry(hostRoot as string, 'dsh-app-boot')
    expect(file, 'the host exposes its patch composer').toBeDefined()
    const mod = await import(String(file)) as Record<string, unknown>
    const raw = mod['applyEntryPatches'] ?? mod['applyPatches']
    if (typeof raw !== 'function') throw new Error('no host patch composer found')
    const fn = raw as (...args: unknown[]) => unknown
    const compose = (data: unknown[], patches: unknown[], warn: (m: string, ...a: unknown[]) => void): unknown[] => {
      const out = fn(structuredClone(data), structuredClone(patches), warn)
      if (Array.isArray(out)) return out as unknown[]
      if (out !== null && typeof out === 'object' && Array.isArray((out as { data?: unknown }).data)) {
        return (out as { data: unknown[] }).data
      }
      throw new Error(`unexpected patch composer result from ${file}`)
    }
    const LIST_ROW = 'tool-subagent-list-agents'
    const PLUGIN = '@deepseek-ai/dsh-tool-subagent-control/list-agents'
    // Exactly what cordis.patch.yml ships for this tool after R81.
    const shippedPatches = [{ id: LIST_ROW, name: PLUGIN, disabled: true }]
    const collect = () => {
      const lines: string[] = []
      return { lines, warn: (message: string, ...args: unknown[]) => void lines.push(`${message} ${args.map(String).join(' ')}`) }
    }

    // 0.2.x-shaped base (row present): the same-name override lands → disabled.
    const legacy = collect()
    const legacyTree = compose([{ id: LIST_ROW, name: PLUGIN }], shippedPatches, legacy.warn)
    const legacyRow = legacyTree.find(row => (row as { id?: string }).id === LIST_ROW) as { disabled?: unknown } | undefined
    expect(legacyRow?.disabled, 'base row stays disabled on 0.2.x').toBe(true)
    expect(legacy.lines, 'zero composer diagnostics on the 0.2.x shape').toEqual([])

    // 0.3-shaped base (row deleted): the override misses → exactly the ONE known
    // warning class documented in docs/COMPATIBILITY.md §7.1, and no other row
    // can mount the plugin either.
    const modern = collect()
    const modernTree = compose([], shippedPatches, modern.warn)
    expect(modernTree.filter(row => String((row as { id?: string }).id ?? '').includes('list-agents'))).toEqual([])
    expect(modern.lines.length, 'exactly one known warning class on 0.3').toBe(1)
    expect(modern.lines.join(' '), 'the documented not-found warning').toContain('not found')

    // A foreign row under the same id must never be silently overridden.
    const clash = collect()
    const clashed = compose([{ id: LIST_ROW, name: 'some-other-plugin' }], shippedPatches, clash.warn)
    expect((clashed.find(row => (row as { id?: string }).id === LIST_ROW) as { disabled?: unknown } | undefined)?.disabled).toBeUndefined()
    expect(clash.lines.join(' ')).toContain('name mismatch')
  })



  it('every @deepseek-ai package/subpath named by the bundle patch resolves on the host', () => {
    const patch = livePatchLines()
    const names = new Set(
      [...patch.matchAll(/name:\s*['"](@deepseek-ai\/[^'"]+)['"]/g)].map(match => String(match[1])),
    )
    expect(names.size).toBeGreaterThan(0)
    const missing: string[] = []
    for (const name of names) {
      const match = /^@deepseek-ai\/([^/]+)(?:\/(.+))?$/.exec(name)
      if (match === null) {
        missing.push(`${name}: malformed @deepseek-ai package name`)
        continue
      }
      const pkgDir = join(hostRoot as string, String(match[1]))
      const manifestPath = join(pkgDir, 'package.json')
      if (!existsSync(manifestPath)) {
        missing.push(`${name}: package not installed`)
        continue
      }
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { exports?: Record<string, unknown> }
      const subpath = match[2]
      if (subpath !== undefined) {
        const key = `./${subpath}`
        const exported = manifest.exports !== undefined && Object.hasOwn(manifest.exports, key)
        if (!exported) {
          // R80 A1: `…/list-agents` exists ONLY on ≤0.2 hosts. On 0.3 the sole
          // reference is our conditional insert, whose `!!js` expression
          // evaluates TRUTHY there only for generations we verified to export
          // it; for 0.3.0-rc.2 (export removed upstream) the row is disabled,
          // so importing a missing subpath cannot happen — allow it here.
          const gated = name === '@deepseek-ai/dsh-tool-subagent-control/list-agents' && isHost030(hostRoot as string)
          if (!gated) missing.push(`${name}: subpath ${key} is not exported`)
        }
      }
    }
    expect(missing).toEqual([])
  })

  it('the shipped subagent config tracks the installed host config vocabulary', () => {
    const types = readHostTypeTree(hostRoot as string, 'dsh-tool-subagent')
    const patch = livePatchLines()
    if (types.includes('modelSelectionSettings?: boolean')) {
      expect(patch).toContain('modelSelectionSettings: true')
    }
    if (types.includes('modelSelection?: boolean')) {
      expect(patch).toContain('modelSelection: true')
      expect(patch).toContain('modelDiscovery: true')
    }
  })

  it('dsh 0.3 contract anchors are present in the installed types', () => {
    const agentTypes = readHostTypeTree(hostRoot as string, 'dsh-agent')
    const presetTypes = readHostTypeTree(hostRoot as string, 'dsh-agent-preset-registry')
    // Both generations keep the preset roster mounting contract.
    expect(presetTypes).toContain('mount(ctx: Context, id?: string)')
    if (isHost030(hostRoot as string)) {
      // 0.3 moved model routing to the Agent and added the assistant stream.
      expect(agentTypes).toContain('readonly model: Model;')
      expect(agentTypes).toContain("'agent/assistant-stream'")
      expect(agentTypes).toMatch(/'agent\/pre-step'[\s\S]*?modelSelection: Readonly<ModelSelection>/)
    }
  })
})
