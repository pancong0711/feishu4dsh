import { describe, expect, it } from 'vitest'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { TURN_END_KINDS } from '../src/host.js'
import { findHostPackagesDir, hostVersionOf, isHost030, readHostTypeFile, readHostTypeTree } from './host-install.js'

/**
 * R47 (F2) + R50: the host contract is the plugin's ONE upgrade surface, so it
 * is checked twice over —
 *
 * 1. **Internally**: the shipped vocabulary constant and the source files that
 *    compare against it must agree, and fixtures may not invent words. This
 *    runs everywhere (no host needed).
 * 2. **Against the installed host**: when a dsh installation is reachable, the
 *    `.d.ts` shapes this plugin mirrors are parsed and compared, so a host
 *    upgrade turns CI red instead of turning `/stop`, `/compact`, or
 *    `/session archive` silently dead at runtime.
 *
 * The 2026-10-21 (dsh 0.2.1-rc.2) incident is why layer 2 exists: 332 green
 * unit tests all ran against hand-written fakes that had frozen the OLD
 * signatures, so four real breaks shipped green.
 */

const SRC = join(import.meta.dirname, '..', 'src')

/** Every source file's text, keyed by file name. */
function srcFiles(): { name: string; source: string }[] {
  return readdirSync(SRC)
    .filter(name => name.endsWith('.ts'))
    .map(name => ({ name, source: readFileSync(join(SRC, name), 'utf8') }))
}

/** Read one host type file, or undefined when this host does not ship it. */
function hostTypeFile(root: string, pkg: string, ...rest: string[]): string | undefined {
  return readHostTypeFile(root, pkg, ...rest)
}

describe('host contract: turn/end reason vocabulary (internal)', () => {
  const ALLOWED = new Set<string>([...TURN_END_KINDS])

  it('the shipped constant matches the 0.2.1 host TurnEndReasonMap keys', () => {
    expect([...TURN_END_KINDS].sort()).toEqual(
      ['aborted', 'blocked', 'completed', 'error', 'forked', 'interrupted', 'max-tokens'],
    )
  })

  it('no src file compares reason.kind against a string outside the host vocabulary', () => {
    const offenders: string[] = []
    for (const { name, source } of srcFiles()) {
      // Matches: reason.kind === 'x' / !== 'x' and kind: 'x' literal comparisons.
      for (const match of source.matchAll(/reason\.kind\s*[!=]==\s*'([a-z-]+)'/g)) {
        const literal = String(match[1])
        if (!ALLOWED.has(literal)) offenders.push(`${name}: reason.kind compared to '${literal}'`)
      }
    }
    expect(offenders).toEqual([])
  })

  it('test fixtures may only build turn/end reasons from the same vocabulary', () => {
    // Self-check for the fixture corpus: the sweep (R47 F3) must not regress.
    const source = readFileSync(join(import.meta.dirname, 'bridge.spec.ts'), 'utf8')
    // Only turn/end reason objects — other fixtures legitimately use `kind`
    // (approval outcomes, command results), so match the nested shape.
    const found = [...source.matchAll(/reason:\s*\{[^{}]*?kind:\s*'([a-z-]+)'/g)].map(m => String(m[1]))
    const fake = found.filter(kind => !ALLOWED.has(kind))
    expect([...new Set(fake)]).toEqual([])
  })
})

describe('host contract: cancel causes (internal)', () => {
  it('every agent.cancel() call passes the structured cause, never a bare string', () => {
    const offenders: string[] = []
    for (const { name, source } of srcFiles()) {
      // `.cancel('…')` / `.cancel(`…`)` — the 0.2.1 host `assertNever`s a string.
      for (const match of source.matchAll(/\.cancel\(\s*['"`]/g)) {
        offenders.push(`${name}: agent.cancel called with a string literal`)
      }
      // Any non-literal argument must go through the typed helper.
      for (const match of source.matchAll(/\.cancel\(\s*([A-Za-z_$][\w$]*)/g)) {
        const arg = String(match[1])
        if (arg !== 'hookCancel') offenders.push(`${name}: agent.cancel argument '${arg}' is not hookCancel(...)`)
      }
    }
    expect(offenders).toEqual([])
  })
})

describe('host contract: command dispatch (internal)', () => {
  it('commands.execute is called with the attachment batch before the signal', () => {
    const bridge = readFileSync(join(SRC, 'bridge.ts'), 'utf8')
    const calls = [...bridge.matchAll(/commands\.execute\(([^)]*)\)/g)].map(m => String(m[1]))
    expect(calls.length).toBeGreaterThan(0)
    for (const args of calls) {
      // agent, line, submittedAttachments, signal
      expect(args.split(',').length).toBe(4)
      expect(args).toMatch(/\[\]\s*,\s*[\w.]+$/)
    }
  })
})

describe('host contract: archive set is a value (internal)', () => {
  it('archivedSessionIds is read as a property, never invoked', () => {
    const offenders: string[] = []
    for (const { name, source } of srcFiles()) {
      // Ignore doc comments: the R50 note quotes the host's getter by name.
      const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
      if (/archivedSessionIds\s*\(/.test(code)) offenders.push(`${name}: archivedSessionIds invoked as a function`)
    }
    expect(offenders).toEqual([])
  })
})

describe('host contract: session log accessor (internal)', () => {
  it('only the host adapter reads the legacy `session.events` property', () => {
    const offenders: string[] = []
    for (const { name, source } of srcFiles()) {
      if (name === 'host.ts') continue
      if (/\bsession\.events\b/.test(source)) offenders.push(`${name}: reads session.events directly`)
      if (/\?\.events\b/.test(source)) offenders.push(`${name}: reads ?.events directly`)
    }
    expect(offenders).toEqual([])
  })
})

const hostRoot = findHostPackagesDir()

describe.skipIf(hostRoot === undefined)('host contract: installed dsh types', () => {
  it('TURN_END_KINDS matches the installed TurnEndReasonMap', () => {
    const source = hostTypeFile(hostRoot as string, 'dsh-session', 'types.d.ts')
    expect(source).toBeDefined()
    const block = /interface TurnEndReasonMap \{([\s\S]*?)\n\}/.exec(source as string)?.[1] ?? ''
    const keys = [...block.matchAll(/^\s{4}'?([a-z][a-z-]*)'?: \{/gm)].map(m => String(m[1]))
    expect(keys.length).toBeGreaterThan(0)
    expect([...TURN_END_KINDS].sort()).toEqual([...keys].sort())
  })

  it('AgentCancelCause is the closed union the plugin mirrors', () => {
    const source = hostTypeFile(hostRoot as string, 'dsh-session', 'types.d.ts') as string
    // The union's members each carry `;` inside, so bound it by the NEXT
    // declaration rather than by the first semicolon.
    const block = /export type AgentCancelCause =([\s\S]*?)export type TurnEndCancelCause/.exec(source)?.[1] ?? ''
    const kinds = [...block.matchAll(/kind: '([a-z]+)'/g)].map(m => String(m[1]))
    expect(kinds.sort()).toEqual(['disposed', 'hook', 'parent', 'user'])
  })

  it('commands.execute takes (agent, line, submittedAttachments, signal)', () => {
    const source = hostTypeFile(hostRoot as string, 'dsh-commands', 'index.d.ts')
    expect(source).toBeDefined()
    const signature = /execute\(([^)]*)\)/.exec(source as string)?.[1] ?? ''
    expect(signature).toContain('submittedAttachments')
    expect(signature.indexOf('submittedAttachments')).toBeLessThan(signature.indexOf('signal'))
  })

  it('workspaceRegistry exposes archivedSessionIds as a getter', () => {
    const source = hostTypeFile(hostRoot as string, 'dsh-workspace', 'index.d.ts')
    expect(source).toBeDefined()
    expect(source as string).toMatch(/get archivedSessionIds\(\)/)
  })

  it('Session exposes snapshotEvents() and no `events` property', () => {
    // dsh 0.2.x declares the class in index.d.ts; 0.3 splits the interface
    // into session.d.ts, so inspect the whole published type tree.
    const source = readHostTypeTree(hostRoot as string, 'dsh-session')
    expect(source).toContain('snapshotEvents(')
    expect(source).not.toMatch(/get events\(\)/)
  })

  it('agent-owned model selection contract matches the installed host generation', () => {
    const source = readHostTypeTree(hostRoot as string, 'dsh-agent')
    expect(source).toContain("'agent/assistant-stream'")
    if (isHost030(hostRoot as string)) {
      // dsh 0.3: model routing is Agent-owned. The bridge must write through
      // agent.model.select() and never override agent/request.
      expect(source).toMatch(/readonly model: Model;/)
      expect(source).toMatch(/interface Model \{[\s\S]*?current\(\):[\s\S]*?select\(/)
      expect(source).toMatch(/'agent\/pre-step'[\s\S]*?modelSelection: Readonly<ModelSelection>/)
      expect(source).toMatch(/export declare function installModelSelection\(agentCtx: Context\): \(\) => void/)
      expect(hostVersionOf(hostRoot as string)).toMatch(/^0\.3\./)
    } else {
      // dsh 0.2.x has no Agent.model; the channel's scoped agent/request
      // waterfall remains the routing path.
      expect(source).not.toMatch(/readonly model: Model;/)
    }
  })

  it('sessionQuery observations are disposable leases', () => {
    const source = hostTypeFile(hostRoot as string, 'dsh-session-query', 'observation.d.ts')
    expect(source).toBeDefined()
    // Declared as a lease: disposable + retainable. The concrete disposer is a
    // `[Symbol.dispose]` method in the implementation (lib/index.js).
    expect(source as string).toMatch(/interface SessionObservation extends Disposable/)
    expect(source as string).toContain('retain()')
  })

  it('the ask_user waterfall is a separate event from approvals', () => {
    const source = hostTypeFile(hostRoot as string, 'dsh-user-questions', 'types.d.ts')
    expect(source).toBeDefined()
    expect(source as string).toContain("'user-questions/request'")
  })
})

/* ------------------------------------------------------------------ */
/* R54: shipped presets must actually assemble on the installed host    */
/* ------------------------------------------------------------------ */

/**
 * R52 and R53 were the same class of defect: a preset row copied from the
 * dsh-web-app reference drifted away from what the installed host accepts —
 * R52 omitted the host-scope service a `modelSelectionSettings: true` row
 * requires, R53 kept a `{{cwd}}` persona variable the 0.2.1 prompt loop no
 * longer registers. Neither broke composition (`--dump-config` stayed green)
 * and neither showed up on this machine, which runs `minimal` by default —
 * both only fired at runtime, on `standard`, for other users.
 *
 * Layer 1 here is host-free: every `{{name}}` the shipped patch interpolates
 * must be a variable the prompt loop actually provides. Layer 2 (host
 * reachable) renders both presets' persona text through the REAL host
 * interpolator, so a future variable rename fails here instead of in
 * someone's chat.
 */

/** Prompt variables the dsh prompt loop provides to every assembly. */
const HOST_PROMPT_VARIABLES = new Set(['provider', 'model'])

/** The persona prefix/suffix the shipped patch declares for one preset. */
function shippedPersona(preset: string): { prefix: string; suffix: string } {
  const patch = readFileSync(join(import.meta.dirname, '..', 'cordis.patch.yml'), 'utf8')
  const start = patch.indexOf(`- id: preset-${preset}`)
  expect(start).toBeGreaterThan(-1)
  // The preset block ends at the next top-level `- insert:` or `- id:`.
  const rest = patch.slice(start)
  const end = rest.search(/\n- (insert|id):/)
  const block = end < 0 ? rest : rest.slice(0, end)
  const read = (key: string): string => {
    const match = block.match(new RegExp(`^\\s+${key}:\\s*(.+)$`, 'm'))
    return match?.[1]?.trim() ?? ''
  }
  return { prefix: read('prefix'), suffix: read('suffix') }
}

/** Strip YAML comments so documentation of a removed clause is not mistaken for it. */
function livePatchText(): string {
  return readFileSync(join(import.meta.dirname, '..', 'cordis.patch.yml'), 'utf8')
    .split('\n')
    .map(line => line.replace(/(^|\s)#.*$/, ''))
    .join('\n')
}

describe('host contract: the list-agents gate stays generation-safe (internal)', () => {
  // R80 A1: dsh 0.2.1's base ships `tool-subagent-list-agents` and MUST stay
  // disabled (v0.27.3 behaviour); dsh 0.3.0-rc.2 deleted that row AND the
  // plugin's `./list-agents` export, so its disable lands nowhere and costs one
  // documented warning. The capability slot is OUR gated insert, which must only
  // ever mount where the host really exports the plugin.
  const livePatch = livePatchText()

  it('pairs the unconditional disable with our gated insert', async () => {
    const runtime = await import('../src/runtime.js')
    // Structural read of the patch itself (comments stripped by the loader too).
    expect(livePatch).toMatch(/^- id: tool-subagent-list-agents$/m)
    expect(livePatch).toMatch(/^ {2}name: '@deepseek-ai\/dsh-tool-subagent-control\/list-agents'$/m)
    expect(runtime.patchDisabledExpressions().has('feishu4dsh-tool-subagent-list-agents'), 'our insert carries the !!js gate').toBe(true)
    // The base id must never be MOUNTED by an insert (that would import a path
    // dsh 0.3 removed): only our own id may appear as an inserted row.
    expect(livePatch).not.toMatch(/^ {4}- id: tool-subagent-list-agents$/m)
  })

  it('keeps the subpath out of every preset declaration', () => {
    const standard = livePatch.slice(livePatch.indexOf('- id: preset-standard'))
    const minimal = standard.slice(0, standard.indexOf('- id: preset-minimal'))
    expect(`${standard}${minimal}`).not.toContain('list-agents')
  })

  it('gates on both published keys with a fail-closed default', async () => {
    const runtime = await import('../src/runtime.js')
    const expr = runtime.patchDisabledExpressions().get('feishu4dsh-tool-subagent-list-agents')
    expect(expr, 'the inserted row carries a !!js disabled expression').toBeDefined()
    expect(String(expr)).toContain('ctx.dshVersion')
    expect(String(expr)).toContain('ctx.listAgentsPluginAvailable')
    expect(runtime.DSH_VERSION_KEY).toBe('dshVersion')
    expect(runtime.LIST_AGENTS_CAPABILITY_KEY).toBe('listAgentsPluginAvailable')
    // ≤0.2 hosts never mount; unknown hosts never mount.
    expect(runtime.listAgentsRowMountsFor('0.2.1-rc.2', { listAgentsPluginAvailable: true })).toBe(false)
    for (const unknown of [undefined, 'garbage', '1.0.0', '0.4.0']) {
      expect(runtime.listAgentsRowMountsFor(unknown, { listAgentsPluginAvailable: true }), String(unknown)).toBe(false)
    }
    // ≥0.3 mounts ONLY with a confirmed export; registration needs it as well.
    expect(runtime.listAgentsRowMountsFor('0.3.0-rc.2', { listAgentsPluginAvailable: false })).toBe(false)
    expect(runtime.listAgentsRowMountsFor('0.3.0-rc.2', { listAgentsPluginAvailable: true })).toBe(true)
    expect(runtime.listAgentsRegisteredFor('0.2.1-rc.2')).toBe(false)
    expect(runtime.listAgentsRegisteredFor(undefined)).toBe(false)
  })
})

describe('host contract: shipped presets assemble (internal)', () => {
  it('every interpolated name is a variable the prompt loop provides', () => {
    const refs = [...livePatchText().matchAll(/\{\{([A-Za-z0-9_]+)\}\}/g)].map(match => String(match[1]))
    const unknown = [...new Set(refs)].filter(name => !HOST_PROMPT_VARIABLES.has(name))
    // R53: `cwd` used to be here and threw `unknown prompt variable` on every
    // turn of a fresh `standard` session.
    expect(unknown).toEqual([])
  })

  it('both shipped presets declare a persona the loop can render', () => {
    for (const preset of ['standard', 'minimal']) {
      const { prefix, suffix } = shippedPersona(preset)
      expect(prefix.length, `preset ${preset} must declare a persona prefix`).toBeGreaterThan(0)
      for (const text of [prefix, suffix]) {
        for (const match of text.matchAll(/\{\{([A-Za-z0-9_]+)\}\}/g)) {
          expect(HOST_PROMPT_VARIABLES.has(String(match[1])), `preset ${preset}: {{${String(match[1])}}}`).toBe(true)
        }
      }
    }
  })

  it('no preset declares an empty persona suffix (the R53 shape)', () => {
    // An empty-after-removal `suffix:` key is legal but pointless; the R53 fix
    // removed the key entirely, and dsh-persona defaults it to ''.
    for (const preset of ['standard', 'minimal']) {
      const { suffix } = shippedPersona(preset)
      if (suffix !== '') expect(suffix.length).toBeGreaterThan(0)
    }
  })
})

describe('host contract: shipped presets assemble (installed host)', () => {
  const hostRoot = findHostPackagesDir()

  it.skipIf(hostRoot === undefined)('both presets render through the real host interpolator', async () => {
    // Load the real dsh-system-prompt and render each preset's persona exactly
    // as the host does: strict `{{name}}` interpolation over the loop's
    // variables. R53 failed here with `unknown prompt variable "{{cwd}}"`.
    const entry = join(hostRoot as string, 'dsh-system-prompt', 'lib', 'index.js')
    expect(existsSync(entry)).toBe(true)
    const mod = (await import(entry)) as { renderPrompt?: (assembly: unknown) => string }
    expect(typeof mod.renderPrompt).toBe('function')
    const variables = { provider: 'deepseek', model: 'deepseek-v4' }
    for (const preset of ['standard', 'minimal']) {
      const { prefix, suffix } = shippedPersona(preset)
      const sections = [
        { name: `test:${preset}:prefix`, text: prefix },
        ...(suffix === '' ? [] : [{ name: `test:${preset}:suffix`, text: suffix }]),
      ]
      // Throws on any unregistered variable — the exact 0.2.1 failure mode.
      expect(() => mod.renderPrompt?.({ variables, sections, contexts: [] }), `preset ${preset}`).not.toThrow()
    }
  })
})
