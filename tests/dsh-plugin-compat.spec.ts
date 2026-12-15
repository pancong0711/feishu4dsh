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

  it('publishes the host version AND capability onto the root context (R80 A1)', async () => {
    const runtime = await import('../src/runtime.js')
    const { Context } = await import('@deepseek-ai/cordis')
    const ctx = new Context() as unknown as Record<string, unknown>
    expect(runtime.publishDshVersion(ctx as never, '0.3.0-rc.2')).toBe('0.3.0-rc.2')
    // Both keys land as plain values on the ROOT, so every descendant Loader
    // context resolves them through `with (ctx)` like the shipped expression does.
    const child = (ctx as any).extend({}) as Record<string, unknown>
    expect(typeof child[runtime.DSH_VERSION_KEY]).toBe('string')
    expect(typeof child[runtime.LIST_AGENTS_CAPABILITY_KEY]).toBe('boolean')
    // Idempotent: a second publish keeps the first value.
    expect(runtime.publishDshVersion(ctx as never, '0.2.1-rc.2')).toBe('0.3.0-rc.2')
  })
  it('gates the list-agents row per host generation (R80 A1)', async () => {
    // v0.27.3 disabled the 0.2.1 base row; dsh 0.3.0-rc.2 deleted that row AND
    // the package's `/list-agents` export, so a plain disable warns on every 0.3
    // boot. The shipped gate therefore lives on OUR inserted row and reads both
    // the published version and the published capability.
    const runtime = await import('../src/runtime.js')
    expect(runtime.patchDisabledExpressions().has('feishu4dsh-tool-subagent-list-agents'), 'conditional insert carries a !!js gate').toBe(true)
    // ≤0.2 hosts: the base row exists → our row stays off either way.
    for (const available of [true, false]) {
      expect(runtime.listAgentsRowDisabledFor('0.2.1-rc.2', { listAgentsPluginAvailable: available }), `0.2.x cap=${available}`).toBe(true)
      expect(runtime.listAgentsRowMountsFor('0.2.1-rc.2', { listAgentsPluginAvailable: available })).toBe(false)
    }
    // ≥0.3 hosts: mounting requires the exported plugin.
    expect(runtime.listAgentsRowDisabledFor('0.3.0-rc.2', { listAgentsPluginAvailable: true })).toBe(false)
    expect(runtime.listAgentsRowMountsFor('0.3.0-rc.2', { listAgentsPluginAvailable: true })).toBe(true)
    expect(runtime.listAgentsRowDisabledFor('0.3.0-rc.2', { listAgentsPluginAvailable: false })).toBe(true)
    expect(runtime.listAgentsRowMountsFor('0.3.0-rc.2', { listAgentsPluginAvailable: false })).toBe(false)
    // No published keys at all → fail-closed.
    expect(runtime.listAgentsRowDisabledFor(undefined)).toBe(true)
    expect(runtime.listAgentsRowMountsFor(undefined)).toBe(false)
    // Uncharted hosts never answer "yes".
    for (const unknown of ['garbage', '1.0.0', '0.4.0']) {
      expect(runtime.classifyDshGeneration(unknown), unknown).toBe('unknown')
      expect(runtime.listAgentsRowMountsFor(unknown, { listAgentsPluginAvailable: true }), unknown).toBe(false)
      expect(runtime.listAgentsRegisteredFor(unknown), unknown).toBe(false)
    }
    expect(runtime.isLegacyDshGeneration('0.2.1-rc.2')).toBe(true)
    expect(runtime.isLegacyDshGeneration('0.3.0-rc.2')).toBe(false)
    expect(runtime.isLegacyDshGeneration('garbage')).toBe(false)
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
  it('detects the booted host version from its profile tree (R80 A1)', async () => {
    // The gate's real input: a profile whose node_modules carries a dsh copy
    // must report THAT copy's version, not whatever CLI happens to be on PATH.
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
        const detected = runtime.detectDshVersion()
        expect(detected).toBe('0.3.0-rc.2')
        // The gate's answer for a modern host depends only on the capability
        // flag; mounting requires the export, which this synthetic tree lacks.
        expect(runtime.listAgentsRowDisabledFor(detected, { listAgentsPluginAvailable: true })).toBe(false)
        expect(runtime.listAgentsRowDisabledFor(detected, { listAgentsPluginAvailable: false })).toBe(true)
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

  it('the shipped gate leaves list_agents unavailable unless the host exports it (R80 A1)', async () => {
    // The invariant R80 A1 must hold on EVERY host: our conditional row never
    // registers `list_agents` where another definition already decides it away,
    // and never mounts a subpath the host does not export.
    const runtime = await import('../src/runtime.js')
    const manifestPath = join(hostRoot as string, 'dsh-tool-subagent-control', 'package.json')
    expect(existsSync(manifestPath)).toBe(true)
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { version?: unknown; exports?: Record<string, unknown> }
    const exported = manifest.exports !== undefined && Object.hasOwn(manifest.exports, './list-agents')
    // The helpers pair the probe with `detectDshVersion()`; model the located
    // host as the running one (the plugin-prefixed override exists exactly for
    // this — `DSH_VERSION` belongs to the host CLI).
    const previousDeclared = process.env.FEISHU4DSH_DSH_VERSION
    if (typeof manifest.version === 'string') process.env.FEISHU4DSH_DSH_VERSION = manifest.version
    try {
    // ≤0.2 hosts: the base row exists → our row stays off, whatever the export says.
    for (const available of [true, false]) {
      expect(runtime.listAgentsRowDisabledFor('0.2.1-rc.2', { listAgentsPluginAvailable: available }), `0.2.x cap=${available}`).toBe(true)
      expect(runtime.listAgentsRegisteredFor('0.2.1-rc.2')).toBe(false)
    }
    // ≥0.3 hosts: mounting requires the export; without it nothing registers.
    expect(runtime.listAgentsRowDisabledFor('0.3.0-rc.2', { listAgentsPluginAvailable: true })).toBe(false)
    expect(runtime.listAgentsRowDisabledFor('0.3.0-rc.2', { listAgentsPluginAvailable: false })).toBe(true)
    expect(runtime.hostExportsListAgents()).toBe(exported)
    expect(runtime.listAgentsRegisteredFor('0.3.0-rc.2')).toBe(exported)
    // Unknown hosts are always fail-closed.
    for (const unknown of [undefined, 'garbage', '1.0.0', '0.4.0']) {
      expect(runtime.listAgentsRegisteredFor(unknown), String(unknown)).toBe(false)
    }
    expect(runtime.patchDisabledExpressions().has('feishu4dsh-tool-subagent-list-agents')).toBe(true)
    } finally {
      if (previousDeclared === undefined) delete process.env.FEISHU4DSH_DSH_VERSION
      else process.env.FEISHU4DSH_DSH_VERSION = previousDeclared
    }
  })

  it('the host patch composer keeps our gated row unambiguous (R80 A1)', async () => {
    // The composer lives in BOTH cordis-plugin-include (arity 3) and dsh-app-boot
    // (arity 2, index-based); try each until one exposes a usable function so
    // this gate survives either generation's packaging choice.
    const candidates = ['cordis-plugin-include', 'dsh-app-boot']
      .map(pkg => hostModuleEntry(hostRoot as string, pkg))
      .filter((entry): entry is string => entry !== undefined)
    // The 0.3 export is `applyPatches(data, patches, warn)` returning
    // `{ data, index }`; the 0.2.x export is `applyEntryPatches(data, patches,
    // warn)` returning the array. Normalize both shapes here.
    type Composer = (data: unknown[], patches: unknown[], warn: (message: string, ...args: unknown[]) => void) => unknown[]
    let applyEntryPatches: Composer | undefined
    for (const file of candidates) {
      const mod = await import(file) as Record<string, unknown>
      const raw = mod['applyEntryPatches'] ?? mod['applyPatches']
      if (typeof raw !== 'function') continue
      const fn = raw as (...args: unknown[]) => unknown
      applyEntryPatches = (data, patches, warn) => {
        const out = fn(data, patches, warn)
        if (Array.isArray(out)) return out
        if (out !== null && typeof out === 'object' && Array.isArray((out as { data?: unknown }).data)) {
          return (out as { data: unknown[] }).data
        }
        throw new Error(`unexpected patch composer result from ${file}`)
      }
      break
    }
    if (applyEntryPatches === undefined) throw new Error(`no host patch composer found in ${candidates.join(', ')}`)
    const collect = () => {
      const lines: string[] = []
      return { lines, warn: (message: string, ...args: unknown[]) => void lines.push(`${message} ${args.map(String).join(' ')}`) }
    }
    // Same-name target → the disable lands (this is the 0.2.1 base shape).
    const same = collect()
    const landed = applyEntryPatches(
      [{ id: 'tool-subagent-list-agents', name: '@deepseek-ai/dsh-tool-subagent-control/list-agents' }],
      [{ id: 'tool-subagent-list-agents', name: '@deepseek-ai/dsh-tool-subagent-control/list-agents', disabled: true }],
      same.warn,
    )
    expect((landed[0] as { disabled?: unknown }).disabled).toBe(true)
    expect(same.lines).toEqual([])
    // Foreign name under our id → skipped with `name mismatch`, never silently
    // overridden: this is what makes the unconditional disable safe to ship.
    const clash = collect()
    const skipped = applyEntryPatches(
      [{ id: 'tool-subagent-list-agents', name: 'some-other-plugin' }],
      [{ id: 'tool-subagent-list-agents', name: '@deepseek-ai/dsh-tool-subagent-control/list-agents', disabled: true }],
      clash.warn,
    )
    expect((skipped[0] as { disabled?: unknown }).disabled).toBeUndefined()
    expect(clash.lines.join(' ')).toContain('name mismatch')
    // Missing target → the known `entry not found` warning class (0.3 only).
    const absent = collect()
    applyEntryPatches([], [{ id: 'tool-subagent-list-agents', disabled: true }], absent.warn)
    expect(absent.lines.join(' ')).toContain('not found')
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
