/**
 * Runtime boundary and Cordis activation for the plugin.
 * @module feishu4dsh/runtime
 */

import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import type { Context } from '@deepseek-ai/cordis'
import { Config, resolveConfig, hasChannelCredentials } from './config.js'

/* ------------------------------------------------------------------ */
/* Host-generation detection (R80 A1)                                  */
/* ------------------------------------------------------------------ */

/**
 * Context key this plugin publishes the detected dsh version under. The bundle
 * patch's generation-gated `!!js` expression reads exactly this key.
 */
export const DSH_VERSION_KEY = 'dshVersion'

/**
 * The patch entry id that decides `list_agents`: the dsh ≤0.2 host-plane row
 * (R81: one static same-name disable; our own insert id was inert and only added
 * a second composer warning, so it no longer ships).
 */
const LIST_AGENTS_ROW_ID = 'tool-subagent-list-agents'

/** Test/tool override for {@link hostExportsListAgents} (`undefined` = probe). */
let listAgentsCapabilityOverride: boolean | undefined

/**
 * Read `$FEISHU4DSH_LIST_AGENTS_AVAILABLE` into the module-level override. An
 * explicit `false` makes the host answer "no `./list-agents` export" regardless
 * of any manifest, so the ≥0.3 branch can be exercised on a machine that still
 * runs 0.2.x; anything else (unset, unparseable) falls back to probing.
 * @returns void
 */
function readListAgentsCapabilityOverride(): string | undefined {
  const raw = process.env.FEISHU4DSH_LIST_AGENTS_AVAILABLE?.trim().toLowerCase()
  if (raw === 'false') {
    listAgentsCapabilityOverride = false
    return undefined
  }
  if (raw === 'true') {
    listAgentsCapabilityOverride = true
    return undefined
  }
  listAgentsCapabilityOverride = undefined
  // Unusable value: report it to the caller instead of touching `internals`
  // (these helpers can legitimately run during module initialization, before
  // that const is initialized).
  return raw !== undefined && raw !== '' ? raw : undefined
}

/**
 * Context key this plugin publishes the host's `list-agents` CAPABILITY under
 * (boolean): whether the running host's `dsh-tool-subagent-control` manifest
 * still exports `./list-agents`. The bundle patch's conditional insert reads it,
 * so a host that dropped the subpath (dsh 0.3.0-rc.2) is never asked to mount a
 * plugin that is not there.
 */
export const LIST_AGENTS_CAPABILITY_KEY = 'listAgentsPluginAvailable'

/**
 * Resolve the running dsh version so patch expressions can gate rows on the
 * host GENERATION (dsh 0.2.x still ships the host-plane
 * `tool-subagent-list-agents` row; dsh 0.3.0-rc.2 removed it along with the
 * plugin's `./list-agents` export).
 *
 * Order, first hit wins:
 * 1. `$FEISHU4DSH_DSH_VERSION` — an explicit operator/test declaration (the
 *    plugin-prefixed name only: `DSH_VERSION` belongs to the host CLI and may
 *    name a different install); a non-semver value is rejected with one console
 *    line rather than trusted;
 * 2. `$DSH_HOME/profiles/$DSH_PROFILE/node_modules/@deepseek-ai/dsh[-app-boot]`
 *    — the profile's own view of the runtime that booted us (works for `link:`
 *    installs, where a bare specifier cannot cross back to the host);
 * 3. this module's dependency graph — covers a bundled install in which we
 *    physically live inside the host tree;
 * 4. the usual global-install locations.
 * Unresolvable use stays undefined: the shipped gate then takes its
 * fail-closed branch and {@link publishDshVersion} says so once. The value MUST
 * stay a plain string — an object would make the comparison inside the
 * expression throw.
 * @returns the detected version, or undefined when no host manifest resolves.
 */
export function detectDshVersion(): string | undefined {
  noteDetectionIssues()
  return declaredDshVersion() ?? detectedHostVersion()
}

/** Collected environment problems from the most recent detection read. */
let detectionIssues: string[] = []

/**
 * Record unusable environment overrides so {@link publishDshVersion} can report
 * them ONCE through `internals.notify` — the detection helpers themselves must
 * stay free of module-level side effects, since callers may reach them during
 * module initialization.
 * @returns void
 */
function noteDetectionIssues(): void {
  const issues: string[] = []
  const declared = process.env.FEISHU4DSH_DSH_VERSION?.trim()
  if (declared !== undefined && declared !== '' && !/^\d+\.\d+\.\d+/.test(declared)) {
    issues.push(`FEISHU4DSH_DSH_VERSION="${declared}" is not a semantic version; ignored`)
  }
  const capability = readListAgentsCapabilityOverride()
  if (capability !== undefined) {
    issues.push(`FEISHU4DSH_LIST_AGENTS_AVAILABLE="${capability}" is not true/false; falling back to manifest probing`)
  }
  detectionIssues = issues
}

/** Drain and return the pending detection warnings (called by apply/publish). */
export function takeDetectionIssues(): string[] {
  const issues = detectionIssues
  detectionIssues = []
  return issues
}

/**
 * The `$FEISHU4DSH_DSH_VERSION` declaration, validated. Read on every call (no
 * caching) so a test or launcher that changes the environment is honoured — and
 * an invalid value reports once per read rather than silently pinning a wrong
 * generation.
 * @returns the declared semver, or undefined when unset/unusable.
 */
function declaredDshVersion(): string | undefined {
  const declared = process.env.FEISHU4DSH_DSH_VERSION?.trim()
  if (declared === undefined || declared === '') return undefined
  // A non-semver declaration would make every later `!!js` comparison throw
  // inside the Loader, so it is rejected; publishDshVersion reports it once.
  return /^\d+\.\d+\.\d+/.test(declared) ? declared : undefined
}

/**
 * The filesystem answer: which dsh copy this plugin resolves as its host,
 * ignoring any declaration (the declaration lives in
 * {@link declaredDshVersion}, and {@link detectDshVersion} composes the two).
 * Also refreshes the capability probe's test/tool override so both answers come
 * from one read (see {@link hostExportsListAgents}).
 * @returns the on-disk host version, or undefined when none resolves.
 */
function detectedHostVersion(): string | undefined {
  const home = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
  const profile = process.env.DSH_PROFILE?.trim()
  const manifests: string[] = []
  if (profile !== undefined && profile !== '') {
    const dir = join(home, 'profiles', profile, 'node_modules')
    manifests.push(join(dir, '@deepseek-ai', 'dsh', 'package.json'))
    manifests.push(join(dir, '@deepseek-ai', 'dsh-app-boot', 'package.json'))
  }
  for (const specifier of ['@deepseek-ai/dsh/package.json', '@deepseek-ai/dsh-app-boot/package.json']) {
    try {
      manifests.push(createRequire(import.meta.url).resolve(specifier))
    } catch {
      // Not visible from this install; the next candidate may still be.
    }
  }
  manifests.push(join(homedir(), '.npm-global', 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'))
  manifests.push('/usr/local/lib/node_modules/@deepseek-ai/dsh/package.json')
  manifests.push('/usr/lib/node_modules/@deepseek-ai/dsh/package.json')
  for (const file of manifests) {
    try {
      const manifest = JSON.parse(readFileSync(file, 'utf8')) as { name?: unknown; version?: unknown }
      if ((manifest.name === '@deepseek-ai/dsh' || manifest.name === '@deepseek-ai/dsh-app-boot')
        && typeof manifest.version === 'string'
        && /^\d+\.\d+\.\d+/.test(manifest.version)) return manifest.version
    } catch {
      // Missing/unreadable manifests are simply not the host.
    }
  }
  return undefined
}

/**
 * Publish {@link DSH_VERSION_KEY} on the ROOT context as a plain string, so
 * every descendant context — including the Loader contexts that evaluate entry
 * `disabled` expressions — resolves it. Idempotent and never fatal.
 * @param ctx - any context of the running application.
 * @param override - an explicit semver to publish instead of auto-detection.
 * @param verbose - report an unpublishable context through `internals.notify`
 *   (opt-in: the ordinary boot path cannot act on it).
 * @returns the published version, or undefined when none could be resolved.
 */
export function publishDshVersion(
  ctx: Context,
  override?: string,
  verbose = false,
): string | undefined {
  const version = override !== undefined && /^\d+\.\d+\.\d+/.test(override) ? override : detectDshVersion()
  for (const issue of takeDetectionIssues()) internals.notify(`feishu4dsh: ${issue}`)
  if (version === undefined) return undefined
  const capability = hostExportsListAgents()
  // R81: under cordis 4.2 EVERY context — including `ctx.root` — is a proxy whose
  // SET trap throws for an undeclared name (`cannot set property "…" without
  // provide`), so a plugin fiber cannot publish plain properties onto the app
  // root. The Loader evaluates a sibling entry's `disabled: !!js` option against
  // ITS OWN entry context chain, which our fiber can never reach anyway (and it
  // does so before our apply() necessarily runs). A patch-layer generation gate
  // therefore has no readable input in this architecture, and attempting the
  // write only produced per-boot noise. Publish where a permissive (pre-4.2 or
  // bare-composition) root DOES accept it, stay silent otherwise, and keep the
  // shipped gate's fail-closed default documented in cordis.patch.yml.
  const scope = resolvePublishScope(ctx)
  const written = writeContextKey(scope, DSH_VERSION_KEY, version)
    && writeContextKey(scope, LIST_AGENTS_CAPABILITY_KEY, capability)
  if (!written && verbose) {
    // Only the explicit diagnostic path reports: the normal boot cannot do
    // anything about it, and a per-start warning would bury real signals.
    internals.notify(`feishu4dsh: ${DSH_VERSION_KEY}/${LIST_AGENTS_CAPABILITY_KEY} are not publishable on this context; the list-agents gate stays disabled (fail-closed)`)
  }
  return version
}

/**
 * Pick the context a plain-property publish can actually land on: the app root
 * when its proxy accepts undeclared writes (bare compositions, cordis < 4.2),
 * otherwise this plugin's own context — where a write succeeds but remains
 * private, which is exactly the harmless outcome on a 4.2 profile boot.
 * @param ctx - the plugin's scoped context.
 * @returns the context to write through.
 */
function resolvePublishScope(ctx: Context): Context & Record<string, unknown> {
  try {
    return ctx.root as Context & Record<string, unknown>
  } catch {
    return ctx as Context & Record<string, unknown>
  }
}

/**
 * Write one plain value onto a context root, tolerating every proxy shape.
 * Verified by read-back rather than by trusting the SET trap's return value.
 * @param ctx - the root context to publish on.
 * @param key - the context property name.
 * @param value - a primitive value (string or boolean).
 * @returns true when the value is readable afterwards.
 */
function writeContextKey(ctx: Context & Record<string, unknown>, key: string, value: string | boolean): boolean {
  try {
    ctx[key] = value
  } catch {
    // Declared-service semantics rejected the write (e.g. no matching provide).
    return false
  }
  try {
    return ctx[key] === value
  } catch {
    return false
  }
}

/**
 * Evaluate one loader-style `!!js` expression against a scope object — the same
 * mechanism `@deepseek-ai/cordis-plugin-loader` uses for entry options
 * (`with (ctx) { return eval(expr) }`). Exported for the compatibility spec.
 * @param ctx - the scope the expression reads context values from.
 * @param expr - the expression text.
 * @returns the evaluated value.
 */
export function evaluateLoaderExpression(ctx: unknown, expr: string): unknown {
  const evaluate = new Function('ctx', 'expr', 'with (ctx) { return eval(expr) }')
  return evaluate(ctx, expr)
}

/** Plugin package root (the directory holding our package.json + cordis.patch.yml). */
function packageRoot(): string {
  return dirname(createRequire(import.meta.url).resolve('../package.json'))
}

/**
 * Normalize one `!!js` scalar into its expression text. The loader dialect
 * stores the scalar as `{ __jsExpr: <text> }`, so a quoted YAML scalar keeps
 * its quotes INSIDE the value while a plain scalar does not; strip only the
 * outer pair YAML would have consumed, leaving the expression verbatim.
 */
function unwrapJsExpr(text: string): string {
  const trimmed = text.trim()
  const single = /^'(.*)'$/.exec(trimmed)
  if (single?.[1] !== undefined) return single[1]
  const double = /^"(.*)"$/.exec(trimmed)
  if (double?.[1] !== undefined) return double[1]
  return trimmed
}

/**
 * Every generation-gated (`!!js`) `disabled` option cordis.patch.yml ships, keyed
 * by the entry id that carries it — read from the REAL patch file so a test can
 * never drift from what composes. Covers top-level entries and rows nested under
 * `- insert:` (both are Loader entry options → `_resolveDisabled`).
 * R81: the shipped bundle has NO gated row — the list-agents suppression is
 * static (see {@link patchStaticDisableIds}) because a patch-layer expression has
 * no readable input under cordis 4.2 context proxies.
 * @returns a map of entry id → expression text (empty for the current patch).
 */
export function patchDisabledExpressions(): Map<string, string> {
  const lines = readFileSync(join(packageRoot(), 'cordis.patch.yml'), 'utf8').split('\n')
  const found = new Map<string, string>()
  // Walk the patch line by line: an entry's id is the last `- id:` seen at that
  // indentation, and a `disabled: !!js` scalar may CONTINUE on deeper-indented
  // lines (YAML folds long expressions). Both top-level entries and rows nested
  // under `- insert:` are Loader entry options → `_resolveDisabled`.
  let topLevelId: string | undefined
  let insertedId: string | undefined
  for (let index = 0; index < lines.length; index += 1) {
    const line = String(lines[index])
    const top = /^- id: (\S+)\s*$/.exec(line)
    if (top !== null) {
      topLevelId = String(top[1])
      insertedId = undefined
      continue
    }
    if (/^- insert:\s*$/.test(line)) {
      topLevelId = undefined
      insertedId = undefined
      continue
    }
    const inserted = /^ {4}- id: (\S+)\s*$/.exec(line)
    if (inserted !== null) {
      insertedId = String(inserted[1])
      continue
    }
    const disabled = /^( +)disabled: !!js (.*)$/.exec(line)
    if (disabled === null) continue
    const indent = String(disabled[1]).length
    const owner = indent === 2 ? topLevelId : indent === 6 ? insertedId : undefined
    if (owner === undefined) continue
    const parts = [String(disabled[2])]
    for (let next = index + 1; next < lines.length; next += 1) {
      const follow = String(lines[next])
      if (!new RegExp(`^ {${indent + 2}}\\S`).test(follow)) break
      parts.push(follow.trim())
    }
    found.set(owner, unwrapJsExpr(parts.join(' ')))
  }
  return found
}

/**
 * Entry ids cordis.patch.yml disables STATICALLY (`disabled: true`), including
 * rows nested under `- insert:`. Static rows never reach the Loader's expression
 * evaluator — which is exactly why R81 moved the list-agents suppression here.
 * @returns a set of entry ids carrying `disabled: true`.
 */
export function patchStaticDisableIds(): Set<string> {
  const lines = readFileSync(join(packageRoot(), 'cordis.patch.yml'), 'utf8').split('\n')
  const found = new Set<string>()
  let topLevelId: string | undefined
  let insertedId: string | undefined
  for (const line of lines) {
    const top = /^- id: (\S+)\s*$/.exec(line)
    if (top !== null) {
      topLevelId = String(top[1])
      insertedId = undefined
      continue
    }
    if (/^- insert:\s*$/.test(line)) {
      topLevelId = undefined
      insertedId = undefined
      continue
    }
    const inserted = /^ {4}- id: (\S+)\s*$/.exec(line)
    if (inserted !== null) {
      insertedId = String(inserted[1])
      continue
    }
    if (/^ {2}disabled: true\s*$/.test(line) && topLevelId !== undefined) found.add(topLevelId)
    else if (/^ {6}disabled: true\s*$/.test(line) && insertedId !== undefined) found.add(insertedId)
  }
  return found
}

/**
 * Standalone evaluation of one shipped generation gate.
 * @param entryId - the patch entry id carrying the `!!js` disable expression.
 * @param version - the dsh version to model, e.g. `0.2.1-rc.2`; undefined
 *   models a composition that never published the key.
 * @returns whether the shipped expression disables the row.
 * @throws when the patch carries no `!!js` disable for that id.
 */
export function patchRowDisabledFor(
  entryId: string,
  version: string | undefined,
  capabilities?: { readonly listAgentsPluginAvailable?: boolean },
): boolean {
  const expr = patchDisabledExpressions().get(entryId)
  if (expr === undefined) throw new Error(`cordis.patch.yml: no '!!js' disabled expression for entry ${entryId}`)
  const scope: Record<string, unknown> = {}
  if (version !== undefined) scope[DSH_VERSION_KEY] = version
  // Mirrors what `publishDshVersion` writes on a live root; an omitted value
  // leaves the key ABSENT, which the shipped gate treats as "cannot provide".
  if (capabilities?.listAgentsPluginAvailable !== undefined) {
    scope[LIST_AGENTS_CAPABILITY_KEY] = capabilities.listAgentsPluginAvailable
  }
  return Boolean(evaluateLoaderExpression(scope, expr))
}

/**
 * Whether OUR list-agents slot is disabled for a given host generation.
 * R81: the shipped patch disables it **statically**. A patch-layer `!!js` gate
 * cannot work here — entry options are evaluated against the Loader's own entry
 * context chain, and under cordis 4.2 no plugin can publish into it (undeclared
 * SET throws `… without provide`, undeclared GET throws `… without inject`), so
 * the expression used to throw at composition time and left the row inert while
 * warning on every boot. The answer is derived from the patch itself rather than
 * hard-coded, so re-introducing a real gate would flip it back.
 * @param version - the dsh version to model (kept for call-site symmetry).
 * @param capabilities - unused by the static form; accepted for forward use.
 * @returns true when the row cannot mount.
 */
export function listAgentsRowDisabledFor(
  version: string | undefined,
  capabilities?: { readonly listAgentsPluginAvailable?: boolean },
): boolean {
  if (patchDisabledExpressions().has(LIST_AGENTS_ROW_ID)) {
    // A future gated form: evaluate it exactly the way the Loader would.
    return patchRowDisabledFor(LIST_AGENTS_ROW_ID, version, capabilities)
  }
  // Static form (what ships): disabled iff the patch says so.
  return patchStaticDisableIds().has(LIST_AGENTS_ROW_ID)
}

/**
 * Whether OUR list-agents slot would actually MOUNT on a given generation.
 * @param version - the dsh version to model.
 * @param capabilities - optional capability override for forward compatibility.
 * @returns true only when the patch lets the row activate.
 */
export function listAgentsRowMountsFor(
  version: string | undefined,
  capabilities?: { readonly listAgentsPluginAvailable?: boolean },
): boolean {
  return !listAgentsRowDisabledFor(version, capabilities)
}

/**
 * Classify a dsh version against the generations this bundle is verified for.
 * `legacy` = ≤0.2.x (dsh-base still ships the host `tool-subagent-list-agents`
 * row and the plugin exports `./list-agents`); `supported-modern` = 0.3.x
 * (base row and subpath both removed upstream); anything else — unparsable, or
 * a major/minor we have never composed against — is `unknown`, and an unknown
 * host must never be handed a mount we cannot confirm.
 * @param version - the dsh version to classify.
 * @returns one of `legacy` / `supported-modern` / `unknown`.
 */
export function classifyDshGeneration(version: string | undefined): 'legacy' | 'supported-modern' | 'unknown' {
  if (version === undefined) return 'unknown'
  const match = /^(\d+)\.(\d+)\.\d+/.exec(version)
  if (match === null) return 'unknown'
  const major = Number(match[1])
  const minor = Number(match[2])
  if (major === 0 && minor <= 2) return 'legacy'
  if (major === 0 && minor === 3) return 'supported-modern'
  return 'unknown'
}

/**
 * Whether a dsh version belongs to the ≤0.2.x generation (see
 * {@link classifyDshGeneration}). Unparsable or uncharted input is NOT treated
 * as legacy.
 * @param version - the dsh version to classify.
 * @returns true only for a confirmed 0.0–0.2 generation.
 */
export function isLegacyDshGeneration(version: string | undefined): boolean {
  return classifyDshGeneration(version) === 'legacy'
}

/**
 * Candidate `@deepseek-ai` scope directories of the booting runtime, mirroring
 * {@link detectDshVersion}. A bare specifier cannot cross from a `link:` plugin
 * back into the host tree, so host packages are located by PATH; each root is
 * probed directly (`<root>/@deepseek-ai`) and as the CLI package itself
 * (`<root>/node_modules/@deepseek-ai`), where a global install keeps its
 * pinned copies.
 */
function hostScopeDirectories(): string[] {
  const home = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
  const profile = process.env.DSH_PROFILE?.trim()
  const scopes: string[] = []
  const addScope = (dir: string): void => {
    scopes.push(join(dir, '@deepseek-ai'))
    scopes.push(join(dir, 'node_modules', '@deepseek-ai'))
  }
  if (profile !== undefined && profile !== '') addScope(join(home, 'profiles', profile, 'node_modules'))
  const here = dirname(createRequire(import.meta.url).resolve('../package.json'))
  scopes.push(join(here, '..', '@deepseek-ai'))
  scopes.push(join(here, 'node_modules', '@deepseek-ai'))
  for (const prefix of [
    join(homedir(), '.npm-global', 'lib', 'node_modules'),
    '/usr/local/lib/node_modules',
    '/usr/lib/node_modules',
  ]) {
    addScope(join(prefix, '@deepseek-ai', 'dsh'))
    scopes.push(join(prefix, '@deepseek-ai'))
  }
  return scopes
}

/**
 * Whether the host copy that produced {@link detectDshVersion} exports the
 * `list-agents` plugin. Only a manifest whose VERSION matches the detected
 * runtime may vouch for its exports — otherwise a stale global 0.2 tree could
 * authorise a mount the booting 0.3 host cannot satisfy.
 * @returns true when the detected host really exports `./list-agents`.
 */
export function hostExportsListAgents(): boolean {
  noteDetectionIssues()
  if (listAgentsCapabilityOverride !== undefined) return listAgentsCapabilityOverride
  // Pair with the SAME answer {@link detectDshVersion} gives callers: an explicit
  // declaration must not be silently replaced by a filesystem copy's manifest, or
  // a declared-0.3 host could be vouched for by a stale 0.2 install.
  const runtimeVersion = detectDshVersion()
  if (runtimeVersion === undefined) return false
  for (const scope of hostScopeDirectories()) {
    const manifestPath = join(scope, 'dsh-tool-subagent-control', 'package.json')
    let manifest: { version?: unknown; exports?: Record<string, unknown> }
    try {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { version?: unknown; exports?: Record<string, unknown> }
    } catch {
      continue
    }
    if (manifest.version !== runtimeVersion) continue
    return manifest.exports !== undefined && Object.hasOwn(manifest.exports, './list-agents')
  }
  return false
}

/**
 * The hard answer: would `list_agents` really be registered on this machine?
 * With the R81 static shape the answer is always "no": the tool stays off on
 * ≤0.2 (base row disabled, as released since v0.27.3) and on ≥0.3 (upstream
 * deleted both the row and the export). It becomes meaningful again only if a
 * future patch reintroduces a gate that a real runtime enable hook can drive.
 * @param version - the dsh version to model.
 * @returns true only when the row mounts AND the host can provide the plugin.
 */
export function listAgentsRegisteredFor(version: string | undefined): boolean {
  if (!listAgentsRowMountsFor(version)) return false
  // A mounting row still needs an importable plugin on the SAME host copy whose
  // version we detected, or the loader would fail on a missing subpath.
  return hostExportsListAgents()
}


/**
 * R44: the durable-state write seam for dsh 0.2.0. A plugin's settings section
 * IS its profile-patch entry config; writes go through `settings.update(ns,
 * patch)` and only `volatile`-marked paths are accepted (the marker lives in
 * `src/config.ts`). The old 0.1.5 `settings.register(ns, schema, { base })` is
 * gone — calling it threw a TypeError only a cordis logger saw (invisible to
 * journald), which silently disabled every persistence hook. Returns a
 * bridge-facing scope or `undefined`, and notifies ONCE when unusable.
 */
export type SettingsPathOp =
  | { readonly op: 'set'; readonly path: readonly string[]; readonly value: unknown }
  | { readonly op: 'unset'; readonly path: readonly string[] }

export interface RuntimeSettingsScope {
  update(patch: object): Promise<unknown>
  mutate(ops: readonly SettingsPathOp[]): Promise<unknown>
}

export function buildSettingsScope(
  settings: {
    update(ns: string, patch: object, expectedRevision?: number): Promise<unknown>
    mutate?(ns: string, ops: readonly SettingsPathOp[], expectedRevision?: number): Promise<unknown>
  } | undefined,
  notify: (line: string) => void,
  ns = 'feishu4dsh',
): RuntimeSettingsScope | undefined {
  if (settings === undefined || typeof settings.update !== 'function') {
    notify(
      'feishu4dsh: settings 服务不可用（宿主缺 settings.update API）— '
      + '运行态持久化已禁用：/mode、/model 清单与推理强度、会话注册表的改动重启即丢。',
    )
    return undefined
  }
  return {
    update: patch => settings.update(ns, patch),
    mutate: ops => {
      if (typeof settings.mutate !== 'function') {
        return Promise.reject(new Error('宿主 settings.mutate API 不可用；无法删除已持久化的 map 键'))
      }
      return settings.mutate(ns, ops)
    },
  }
}

/**
 * R55-D2: persist the effort map without relying on deep-merge deletion.
 * Adds/updates may use `update`; any removed key requires `mutate` with an
 * explicit `unset` path, otherwise the old persisted value survives a restart.
 */
export async function writeModelEfforts(
  scope: RuntimeSettingsScope,
  efforts: Record<string, string>,
  removedKeys: readonly string[] = [],
): Promise<void> {
  if (removedKeys.length === 0) {
    await scope.update({ modelEfforts: efforts })
    return
  }
  const ops: SettingsPathOp[] = [
    ...removedKeys.map(key => ({ op: 'unset' as const, path: ['modelEfforts', key] })),
    ...Object.entries(efforts).map(([key, value]) => ({
      op: 'set' as const,
      path: ['modelEfforts', key],
      value,
    })),
  ]
  await scope.mutate(ops)
}

import type { ResolvedConfig } from './config.js'
import { resolveAuthorization, describeAuthorization, type Authorization } from './acl.js'
import { createFeishuPort, type ChannelPort } from './adapter.js'
import { installBridge, type BridgeHost, type BridgeHooks } from './bridge.js'
import { DingTalkDshPort } from './platforms/dingtalk/dsh-port.js'
import { DingTalkStreamTransport } from './platforms/dingtalk/stream-transport.js'
import { resolveLocale, strings } from './strings.js'

/** Resolved configuration whose credentials are present. */
export type ChannelConfig = ResolvedConfig

/** The running plugin version, logged at bootstrap so operators can confirm
 * WHICH build a deployment serves (ops lesson 2026-08-28: a restarted service
 * is not by itself proof that the new build is live). */
const pluginVersion: string = (createRequire(import.meta.url)('../package.json') as { version?: string }).version ?? 'unknown'

/** Substitutable production boundaries; tests replace them with fakes. */
export const internals: {
  notify: (line: string) => void
} = {
  // Stamped lines: the operator console answers WHEN something happened, so
  // every line carries its own timestamp.
  notify: line => void process.stderr.write(`[${new Date().toLocaleString('sv-SE')}] ${line}\n`),
}

/**
 * Build the DSH-facing channel port for the selected platform.
 *
 * This is the only backend-specific composition point. Both platforms emit the
 * same `ChannelPort` contract, so the bridge and agent/session policy remain
 * platform-neutral.
 */
export function createDshChannelPort(
  config: ResolvedConfig,
  authorization: Authorization,
  report: (line: string) => void,
  streamInitialText: string,
): ChannelPort {
  if (config.channel === 'dingtalk') {
    const connectorId = config.connectorId.trim() === '' ? 'dingtalk4dsh' : config.connectorId
    return new DingTalkDshPort({
      connectorId,
      transport: new DingTalkStreamTransport({
        clientId: config.dingtalkClientId,
        clientSecret: config.dingtalkClientSecret,
        report,
        ...(config.dingtalkRobotCode === '' ? {} : { robotCode: config.dingtalkRobotCode }),
        cardMode: config.dingtalkCardMode,
        ...(config.dingtalkCardTemplateId.trim() === '' ? {} : { cardTemplateId: config.dingtalkCardTemplateId }),
        cardMaxContentChars: config.dingtalkCardMaxContentChars,
      }),
      authorization,
      requireMention: config.requireMention,
      report,
      maxInboundDownloadBytes: config.maxReceiveFileBytes,
      cardStreaming: config.dingtalkCardMode !== 'off',
      cardStreamIntervalMs: config.dingtalkCardStreamIntervalMs,
      cardMaxContentChars: config.dingtalkCardMaxContentChars,
    })
  }
  return createFeishuPort(config, authorization, report, streamInitialText)
}

/**
 * Apply the plugin to its Cordis context. With credentials configured the
 * transport connects directly and the bridge starts; without them the
 * operator gets a console note pointing at the configuration, and nothing
 * half-started is left listening.
 * @param ctx - Scoped plugin context; requires the `agents` service.
 * @param config - Configuration resolved by Cordis from the exported schema.
 */
export function apply(ctx: Context, config: Config): void {
  let active = true
  // R80: publish the host generation BEFORE anything else runs, so Loader
  // re-compositions (plugin add/remove, config reload) evaluate the shipped
  // `!!js` generation gate against a real value.
  publishDshVersion(ctx)
  ctx.effect(() => () => { active = false }, 'feishu:lifetime')

  const bootstrap = async (): Promise<void> => {
    internals.notify(`feishu4dsh: plugin v${pluginVersion} bootstrap (pid ${process.pid})`)
    // Loader siblings mount concurrently; wait for the complete application
    // so a first message never sees a half-grown agent world.
    const loader = ctx.get('loader') as { await(): Promise<unknown> } | undefined
    if (loader !== undefined) await loader.await().catch(() => undefined)
    if (!active) return

    let resolved = resolveConfig(config)

    // Durable state flows through the settings service when one is composed;
    // this channel keeps only the entry config otherwise. A workspace chosen
    // via /cd is written back here so it survives a restart.
    //
    // R44 (dsh 0.2.0): the old `settings.register(ns, schema, { base })` seam is
    // GONE — in 0.2.0 a plugin's settings section IS its profile-patch entry
    // config (validated against the entry's own `Config` schema by the settings
    // service), and writes go through `settings.update(ns, patch)`, which only
    // accepts `volatile`-marked config paths. Registration used to fail with a
    // TypeError that only a cordis logger saw (invisible to journald), silently
    // disabling EVERY persistence hook — /mode's switch, the session registry,
    // the effort table all died with the restart. Reads now come from the entry
    // config directly; the volatile fields are marked in `src/config.ts`.
    const settings = ctx.get('settings') as {
      update(ns: string, patch: object, expectedRevision?: number): Promise<unknown>
      mutate?(ns: string, ops: readonly SettingsPathOp[], expectedRevision?: number): Promise<unknown>
    } | undefined
    const settingsScope = buildSettingsScope(settings, internals.notify)

    if (!hasChannelCredentials(resolved)) {
      internals.notify(
        resolved.channel === 'dingtalk'
          ? 'feishu4dsh: no DingTalk credentials configured — set dingtalkClientId / '
            + 'dingtalkClientSecret in the channel config; the channel stays offline.'
          : 'feishu4dsh: no appId/appSecret configured — set FEISHU_APP_ID / '
            + 'FEISHU_APP_SECRET (see docs/FEISHU-SETUP.md); the channel stays offline.',
      )
      return
    }

    const authorization = resolveAuthorization(resolved)
    internals.notify(describeAuthorization(authorization))

    // R36: the streaming placeholder is user-facing copy — resolve it from the
    // shared strings table here and hand it to the transport, so the adapter
    // never hard-codes text (and never falls back to the SDK's English default).
    const streamInitialText = strings(resolveLocale(resolved.locale)).streamInitial
    const port = createDshChannelPort(resolved, authorization, internals.notify, streamInitialText)
    const host: BridgeHost = {
      agents: ctx.agents,
      on: (name, listener) => (ctx.on as (name: string, listener: (...args: never[]) => unknown) => unknown)(name, listener),
      get: name => ctx.get(name),
    }
    const hooks: BridgeHooks = {
      // Persist one chat's /cd selection so it survives restarts. The patch
      // deep-merges, so only the changed key is written.
      onWorkspaceChange: settingsScope === undefined
        ? undefined
        : async (scopeKey, workspacePath) => {
            await settingsScope.update({ chatWorkspaces: { [scopeKey]: workspacePath } })
          },
      // Persist the list of /ws-added workspaces so it survives restarts.
      onUserWorkspacesChange: settingsScope === undefined
        ? undefined
        : async (workspaces) => {
            await settingsScope.update({ userWorkspaces: workspaces })
          },
      // Persist the /model picker catalog so add/del/learning survive restarts (R33).
      onModelCatalogChange: settingsScope === undefined
        ? undefined
        : async (entries) => {
            await settingsScope.update({ modelCatalog: entries })
          },
      // Persist one scope's /mode preset override so it survives restarts (R27).
      onPresetChange: settingsScope === undefined
        ? undefined
        : async (scopeKey, preset) => {
            await settingsScope.update({ chatPresets: { [scopeKey]: preset } })
          },
      // Persist one scope's /reasoning display override (R36 stage two).
      onReasoningChange: settingsScope === undefined
        ? undefined
        : async (scopeKey, choice) => {
            await settingsScope.update({ chatReasoning: { [scopeKey]: choice } })
          },
      // Persist the per-model reasoning-effort preference table (R28).
      // R55-D2: clear operations must UNSET their exact key. settings.update
      // deep-merges maps, so omitting a key would preserve the old value.
      onModelEffortsChange: settingsScope === undefined
        ? undefined
        : async (efforts, removedKeys = []) => {
            await writeModelEfforts(settingsScope, efforts, removedKeys)
          },
      // Persist the session registry + active-generation pointers (R29).
      onSessionsChange: settingsScope === undefined
        ? undefined
        : async ({ sessions, activeGen }) => {
            await settingsScope.update({ chatSessions: sessions, chatActiveGen: activeGen })
          },
    }
    const disposeBridge = installBridge(host, resolved, port, authorization, internals.notify, hooks)

    try {
      await port.connect()
      const identity = port.botIdentity
      internals.notify(
        identity === undefined
          ? `feishu4dsh: connected (${resolved.channel})`
          : `feishu4dsh: connected as ${identity.name} (${identity.openId}) on ${resolved.channel}`,
      )
    } catch (error) {
      ctx.logger('feishu4dsh').error(
        'transport connect failed: %s',
        error instanceof Error ? error.message : error,
      )
      void disposeBridge().catch(() => undefined)
      return
    }

    ctx.effect(() => async () => {
      await disposeBridge()
      await port.disconnect().catch(() => undefined)
    }, 'feishu:teardown')
  }

  void bootstrap().catch(error => {
    ctx.logger('feishu4dsh').error(
      'bootstrap failed: %s',
      error instanceof Error ? error.message : error,
    )
  })
}
