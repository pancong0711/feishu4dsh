/**
 * Per-agent model selection (R7/R8): the pure logic behind `/status`'s
 * "real current model" display and `/model`'s session-scoped live switch.
 *
 * dsh 0.2.1 routes model changes through a `system-prompt/assemble` +
 * `agent/request` waterfall; dsh 0.3 moved that authority to the Agent's own
 * `model.current()/select()` API and rejects any `agent/request` waterfall
 * that changes the fixed provider/model/effort. This module keeps the mutable
 * channel-side selection, composes per-model effort preferences, and exposes
 * BOTH installers so the bridge can pick the host generation at runtime. No
 * host imports here.
 * @module feishu4dsh/model-selection
 */

import { randomUUID } from 'node:crypto'
import type { HostAgentOptions, HostAgentModel, HostModelSelection, HostRequestHeaderConfig, HostSession } from './host.js'

/** A mutable per-agent selection handed to the host's installer. */
export interface MutableSelection {
  /** The pinned choice; when unset the getter falls back lazily. */
  current: HostModelSelection | undefined
  assembled: unknown
}

/**
 * Historical owner fallback levels `/model effort` accepts when the host
 * cannot report capabilities (R28). `default` is the RESET value, not a wire
 * value: it means the request carries NO explicit `reasoning_effort` and the
 * model's built-in behaviour applies. When the host `llm` service is
 * reachable, R55-D4 additionally accepts any wire id it advertises.
 */
export const EFFORT_LEVELS = ['default', 'low', 'high', 'max'] as const
export type EffortLevel = (typeof EFFORT_LEVELS)[number]

/**
 * Resolve the reasoning effort a composed selection should carry: reads the
 * per-model preference table and returns undefined for "no preference" —
 * which keeps the base selection (and thus the host default) intact.
 */
export type EffortResolver = (selection: HostModelSelection) => string | undefined

/** Narrow a request-header payload into a concrete selection, if usable. */
function headerToSelection(config: HostRequestHeaderConfig | undefined): HostModelSelection | undefined {
  const provider = config?.provider
  const model = config?.model
  if (provider === undefined || provider === '' || model === undefined || model === '') return undefined
  return config?.reasoningEffort === undefined
    ? { provider, model }
    : { provider, model, reasoningEffort: config.reasoningEffort }
}

/**
 * What this session actually ran last, from its logged request header.
 * Returns undefined on older hosts (no `requestHeader`), before any turn,
 * or when the logged header carries no usable provider/model.
 */
export function readLoggedSelection(
  session: Pick<HostSession, 'requestHeader'> | undefined,
): HostModelSelection | undefined {
  const read = session?.requestHeader
  if (typeof read !== 'function') return undefined
  try {
    return headerToSelection(read()?.config)
  } catch {
    // A broken host hook must never break /status; fall through to defaults.
    return undefined
  }
}

/**
 * What routing identity the session ran last, with any inherited effort
 * deliberately stripped. The per-model preference table is the ONLY source
 * of `/model effort`; treating a previous request header as an explicit pin
 * made high→low/default changes impossible after the first high request.
 */
export function readLoggedRoute(
  session: Pick<HostSession, 'requestHeader'> | undefined,
): HostModelSelection | undefined {
  const logged = readLoggedSelection(session)
  return logged === undefined ? undefined : { provider: logged.provider, model: logged.model }
}

/** Render one selection as `provider/model` (bare `model` without a provider). */
export function formatSelection(selection: {
  readonly model?: string | undefined
  readonly provider?: string | undefined
}): string | undefined {
  const model = selection.model
  if (model === undefined || model === '') return undefined
  return selection.provider === undefined || selection.provider === ''
    ? model
    : `${selection.provider}/${model}`
}

/** The deployment default as a concrete selection, or undefined when unadvertised. */
export function defaultSelectionOf(defaults: HostAgentOptions | undefined): HostModelSelection | undefined {
  if (defaults === undefined) return undefined
  const provider = defaults.provider
  const model = defaults.model
  if (provider === undefined || provider === '' || model === undefined || model === '') return undefined
  return { provider, model }
}

/** One lazy fallback chain: session log first, deployment default second. */
export type SelectionFallback = () => HostModelSelection | undefined

/**
 * Build the mutable selection installed via the host's `installModelSelection`.
 * Mirrors the host's own `selectionFor`: an explicit pick wins; otherwise the
 * getter resolves lazily (session log → default), so `/model` only has to set
 * `current` and the next step routes there.
 */
export class AgentModelSelection implements MutableSelection {
  private picked: HostModelSelection | undefined

  constructor(
    private readonly fallback: SelectionFallback,
    private readonly effortOf?: EffortResolver,
  ) {}

  /**
   * Apply the per-model effort preference to one base selection without
   * overwriting an explicit effort the base already carries (log or default).
   * R28: both host-generation installers share this composition.
   */
  compose(base: HostModelSelection | undefined): HostModelSelection | undefined {
    if (base === undefined || base.reasoningEffort !== undefined || this.effortOf === undefined) return base
    const effort = this.effortOf(base)
    return effort === undefined ? base : { ...base, reasoningEffort: effort }
  }

  /** Whether a configured preference would change this base selection. */
  hasEffortPreference(base: HostModelSelection | undefined): boolean {
    return base !== undefined && base.reasoningEffort === undefined && this.effortOf?.(base) !== undefined
  }

  get current(): HostModelSelection | undefined {
    return this.compose(this.picked ?? this.fallback())
  }

  set current(next: HostModelSelection | undefined) {
    this.picked = next
  }

  /** Whether the operator pinned an explicit model on this session. */
  get pinned(): boolean {
    return this.picked !== undefined
  }

  /** Drop the pin; the getter falls back to log/default again. */
  reset(): void {
    this.current = undefined
  }

  assembled: unknown = undefined
}

export function createAgentModelSelection(fallback: SelectionFallback, effortOf?: EffortResolver): AgentModelSelection {
  return new AgentModelSelection(fallback, effortOf)
}


/** The subset of a scoped Cordis context the installers need. */
interface ScopedEventContext {
  on(
    event: string,
    listener: (...args: never[]) => unknown,
    options?: { readonly prepend?: boolean },
  ): () => void
}

interface PreStepPayload {
  readonly agent?: { readonly session: Pick<HostSession, 'requestHeader'> }
  readonly messages?: readonly unknown[]
  readonly step?: number
  readonly signal?: { readonly aborted?: boolean }
  /** Present on dsh 0.3: the step's fixed selection, captured before pre-step. */
  readonly modelSelection?: HostModelSelection
}

interface PreStepDecision {
  readonly kind?: string
  readonly messages?: readonly unknown[]
}

/**
 * Append dsh's durable model-switch notice when the upcoming step routes to a
 * different provider/model than the last logged request header. Shared by both
 * installers: 0.2.1 hands the selection through `selection.assembled` after
 * the assembly waterfall, while 0.3 puts the fixed selection directly on the
 * `agent/pre-step` payload.
 */
function installModelSwitchNotice(
  agentCtx: ScopedEventContext,
  resolveSelection: (payload: PreStepPayload) => HostModelSelection | undefined,
): () => void {
  return agentCtx.on('agent/pre-step', async (...args: never[]) => {
    const payload = args[0] as unknown as PreStepPayload
    const next = args[1] as unknown as () => Promise<PreStepDecision>
    const decision = await next()
    if (decision?.kind === 'reject' || payload.signal?.aborted === true) return decision
    const messages = decision?.messages ?? []
    // The host skips an empty first step and an emptied offered continuation.
    if (messages.length === 0 && (payload.step === 1 || (payload.messages?.length ?? 0) > 0)) return decision
    const selected = resolveSelection(payload)
    const previous = payload.agent?.session.requestHeader?.()?.config
    if (selected === undefined || previous === undefined) return decision
    if (previous.provider === selected.provider && previous.model === selected.model) return decision
    const from = previous.provider === selected.provider ? previous.model : `${previous.provider}/${previous.model}`
    const to = previous.provider === selected.provider ? selected.model : `${selected.provider}/${selected.model}`
    const notice = {
      id: randomUUID(),
      role: 'user',
      content: [{
        type: 'text',
        text: `[model changed: assistant turns above this point were generated by ${from}; the session continues with ${to}]`,
      }],
      source: {
        kind: 'model-selection',
        form: 'notice',
        summary: `${from} → ${to}`,
      },
    }
    // dsh 0.3 places the notice before any context snapshot; 0.2.1 appended
    // it at the tail. Preserve that placement so the same code fits both.
    const snapshot = messages.findIndex(message => {
      const source = (message as { readonly source?: { readonly form?: unknown } }).source
      return source?.form === 'snapshot'
    })
    const at = snapshot === -1 ? messages.length : snapshot
    return { ...decision, messages: [...messages.slice(0, at), notice, ...messages.slice(at)] }
  }, { prepend: true })
}

/**
 * Install the per-agent mutable selection for dsh 0.2.x, WITHOUT depending on
 * a host-provided `installModelSelection` service (which dsh does not expose
 * as a Cordis service).
 *
 * It registers three waterfall listeners on the agent's scoped Cordis context:
 * 1. `system-prompt/assemble` — snapshot the selected model and inject
 *    provider/model variables into the assembled prompt;
 * 2. `agent/request` — force the next request to route to the selected model;
 * 3. `agent/pre-step` — append the same durable model-switch notice dsh's
 *    native installer writes (R55-D7).
 *
 * dsh 0.3 forbids step 2 (see {@link installNativeAgentModelSelection}), so
 * the bridge only uses this installer when the Agent lacks the native
 * `model.select()` API.
 */
export function installAgentModelSelection(
  agentCtx: ScopedEventContext,
  selection: AgentModelSelection,
): () => void {
  const disposeAssembly = agentCtx.on('system-prompt/assemble', async (...args: never[]) => {
    const next = args[2] as unknown as () => Promise<{ variables?: Record<string, unknown> }>
    const selected = selection.current
    const assembled = await next()
    selection.assembled = selected
    if (selected === undefined) return assembled
    return {
      ...assembled,
      variables: {
        ...(assembled?.variables ?? {}),
        provider: selected.provider,
        model: selected.model,
      },
    }
  })
  const disposeRequest = agentCtx.on('agent/request', async (...args: never[]) => {
    const next = args[1] as unknown as () => Promise<Record<string, unknown>>
    const resolved = await next()
    const selected = selection.assembled as HostModelSelection | undefined
    if (selected === undefined) return resolved
    const { reasoningEffort: _inheritedEffort, ...withoutInheritedEffort } = resolved ?? {}
    return {
      ...withoutInheritedEffort,
      provider: selected.provider,
      model: selected.model,
      ...(selected.reasoningEffort === undefined ? {} : { reasoningEffort: selected.reasoningEffort }),
    }
  })
  const disposeNotice = installModelSwitchNotice(
    agentCtx,
    payload => payload.modelSelection ?? selection.assembled as HostModelSelection | undefined,
  )
  return () => {
    disposeAssembly()
    disposeRequest()
    disposeNotice()
  }
}

/**
 * Install the dsh 0.3+ scoped behaviour around Agent-owned model selection.
 * Routing/effort now happens only through `agent.model.select()` (called by
 * the bridge), so this installer deliberately does NOT touch `agent/request`.
 * It only adds the same durable model-switch notice the host's
 * `installModelSelection(agentCtx)` adds; dsh 0.3's loop passes the step's
 * fixed `modelSelection` on the pre-step payload.
 */
export function installNativeAgentModelSelection(
  agentCtx: ScopedEventContext,
  selection: AgentModelSelection,
): () => void {
  return installModelSwitchNotice(
    agentCtx,
    payload => payload.modelSelection ?? selection.current,
  )
}

/**
 * Push the channel-side selection into a dsh 0.3 Agent's durable model state.
 *
 * - A `/model` pin always wins and is written through `agent.model.select()`.
 * - An explicit effort command passes `force: true`, including when clearing
 *   back to `default`, so the host does not keep a stale recorded effort.
 * - Otherwise only a configured per-model effort preference is applied; an
 *   untouched session keeps the host's own recorded last-used/options route.
 * @returns true when the host accepted a selection write.
 */
export function applyNativeAgentModelSelection(
  agent: { readonly model?: HostAgentModel },
  selection: AgentModelSelection,
  options?: { readonly force?: boolean },
): boolean {
  const model = agent.model
  if (model === undefined || typeof model.select !== 'function' || typeof model.current !== 'function') return false
  const actual = model.current()
  const force = options?.force === true
  let desired: HostModelSelection | undefined
  if (selection.pinned) {
    // A pin owns the complete selection; `current` already composes any
    // per-model effort preference onto it.
    desired = selection.current
  } else if (force) {
    // Explicit `/model effort` (including clearing to default): keep the
    // host's current route but rebuild effort from the channel preference
    // table alone, so a stale recorded effort cannot survive the reset.
    const route = actual === undefined
      ? selection.current
      : { provider: actual.provider, model: actual.model }
    desired = selection.compose(route)
  } else {
    if (actual === undefined) return false
    const route = { provider: actual.provider, model: actual.model }
    if (!selection.hasEffortPreference(route)) return false
    desired = selection.compose(route)
  }
  if (desired === undefined) return false
  if (
    actual !== undefined
    && actual.provider === desired.provider
    && actual.model === desired.model
    && actual.reasoningEffort === desired.reasoningEffort
  ) {
    return false
  }
  model.select(desired)
  return true
}

/** What `/status` should show about the model, plus where it came from. */
export interface ModelDisplay {
  readonly text: string
  /**
   * True when this is the deployment default shown because the session never
   * ran a turn (and nothing was pinned); renders with the “尚未开始对话” tag.
   */
  readonly isDefaultNotStarted: boolean
}

/**
 * Resolve the model line for `/status`.
 *
 * Priority: pinned `/model` choice → session's logged request header →
 * deployment default. When the session cannot even be asked (older host,
 * no agent yet) the default is shown WITHOUT the not-started tag — same
 * output as before R7.
 */
export function displayedModelOf(
  selection: MutableSelection | undefined,
  session: Pick<HostSession, 'requestHeader'> | undefined,
  defaults: HostModelSelection | undefined,
): ModelDisplay | undefined {
  const hasPin = (selection as { pinned?: boolean } | undefined)?.pinned === true
  if (hasPin) {
    const pinned = selection?.current
    const text = pinned === undefined ? undefined : formatSelection(pinned)
    if (text !== undefined) return { text, isDefaultNotStarted: false }
  }
  if (typeof session?.requestHeader === 'function') {
    const logged = readLoggedSelection(session)
    if (logged !== undefined) {
      const text = formatSelection(logged)
      if (text !== undefined) return { text, isDefaultNotStarted: false }
    }
    // Asked and found nothing: the session has not started a turn yet.
    const text = formatSelection(defaults ?? {})
    return text === undefined ? undefined : { text, isDefaultNotStarted: true }
  }
  // Cannot ask (no agent yet, or an old host): behave exactly as before R7.
  const text = formatSelection(defaults ?? {})
  return text === undefined ? undefined : { text, isDefaultNotStarted: false }
}

/**
 * Parse a `/model <provider>/<model>` target: provider is everything before
 * the FIRST slash, model the rest (so slashed model names survive). Missing
 * slash or an empty half refuses.
 */
export function parseModelTarget(raw: string): HostModelSelection | undefined {
  const text = raw.trim()
  const slash = text.indexOf('/')
  if (slash <= 0 || slash >= text.length - 1) return undefined
  const provider = text.slice(0, slash).trim()
  const model = text.slice(slash + 1).trim()
  if (provider === '' || model === '') return undefined
  // R43: a provider never contains whitespace — rejecting it here keeps
  // `/model remove p/m` (and every other slack-typed subcommand with a slash)
  // from pinning a bogus `provider="remove p"` and auto-learning it.
  if (/\s/.test(provider)) return undefined
  return { provider, model }
}
