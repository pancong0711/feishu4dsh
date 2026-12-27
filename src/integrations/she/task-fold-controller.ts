/**
 * Stateful orchestrator for one Feishu task status card.
 *
 * The event pump feeds task events in order; this controller persists fold
 * state, throttles card patches, sends the final body exactly once and sends
 * final artifacts in order. Platform rendering is injected so the fold logic
 * remains testable without Feishu or SHE.
 * @module feishu4dsh/integrations/she/task-fold-controller
 */

import type { RenderTarget } from '@she/protocol'
import type { SheTaskEvent } from './task-terminal.js'
import {
  markArtifactSent,
  markFinalTextSent,
  reduceTaskFold,
  taskFoldView,
  type TaskFoldFinalArtifact,
  type TaskFoldState,
  type TaskFoldStore,
  type TaskProgressMode,
  type TaskProgressView,
} from './task-fold.js'

export interface TaskFoldRenderer {
  /** False when the platform can only send, not update, a status message. */
  readonly canUpdateStatus: boolean
  renderStatus(
    target: RenderTarget,
    view: TaskProgressView,
    mode: Exclude<TaskProgressMode, 'verbose'>,
    messageId?: string,
  ): Promise<{ readonly messageId?: string } | void>
  renderFallbackStatus?(target: RenderTarget, view: TaskProgressView, error: unknown): Promise<void>
  renderFinalText(target: RenderTarget, text: string, state: TaskFoldState): Promise<void>
  renderFinalArtifact(
    target: RenderTarget,
    delivery: TaskFoldFinalArtifact,
    state: TaskFoldState,
  ): Promise<void>
  renderImmediate(event: SheTaskEvent, target: RenderTarget): Promise<void>
}

export interface TaskFoldControllerOptions {
  readonly store: TaskFoldStore
  readonly renderer: TaskFoldRenderer
  readonly mode: Exclude<TaskProgressMode, 'verbose'>
  readonly historyLimit?: number
  readonly throttleMs?: number
  readonly now?: () => number
  readonly onError?: (error: unknown) => void
  readonly maxStatusAttempts?: number
}

function terminalStatus(view: TaskProgressView): boolean {
  return view.status === 'completed'
    || view.status === 'failed'
    || view.status === 'cancelled'
    || view.status === 'interrupted'
}

/** Coalescing key for text-only mid-task status summaries. */
function progressSignature(view: TaskProgressView): string {
  const latest = view.history[view.history.length - 1]
  return [
    view.status,
    view.currentStage ?? '',
    view.queuePosition === undefined ? '' : String(view.queuePosition),
    String(view.artifactCount),
    String(view.history.length),
    latest?.text ?? '',
    view.latestError?.message ?? '',
  ].join('|')
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

/** Per-runtime task fold state, persistence and card update throttling. */
export class TaskFoldController {
  private readonly states = new Map<string, TaskFoldState>()
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly queues = new Map<string, Promise<void>>()
  private readonly progressSignatures = new Map<string, string>()
  private readonly progressSummariesSent = new Set<string>()
  private readonly throttleMs: number
  private readonly historyLimit: number
  private readonly now: () => number
  private readonly maxStatusAttempts: number
  private stopped = false

  constructor(private readonly options: TaskFoldControllerOptions) {
    this.throttleMs = options.throttleMs ?? 500
    this.historyLimit = options.historyLimit ?? 50
    this.now = options.now ?? Date.now
    this.maxStatusAttempts = options.maxStatusAttempts ?? 2
  }

  private report(error: unknown): void {
    this.options.onError?.(error)
  }

  private exclusive(taskId: string, work: () => Promise<void>): Promise<void> {
    const previous = this.queues.get(taskId) ?? Promise.resolve()
    const next = previous.catch(() => undefined).then(work)
    this.queues.set(taskId, next)
    return next.finally(() => {
      if (this.queues.get(taskId) === next) this.queues.delete(taskId)
    })
  }

  /** Feed one task event whose RenderTarget is already known. */
  async accept(event: SheTaskEvent, target: RenderTarget): Promise<void> {
    if (this.stopped) return
    await this.exclusive(event.taskId, async () => await this.acceptNow(event, target))
  }

  private async acceptNow(event: SheTaskEvent, target: RenderTarget): Promise<void> {
    const previous = await this.options.store.load(event.taskId)
    const result = reduceTaskFold(previous, event, target, {
      historyLimit: this.historyLimit,
      now: this.now(),
    })
    if (!result.changed) return
    await this.options.store.save(result.state)
    this.states.set(event.taskId, result.state)

    if (result.immediateEvent !== undefined) {
      try {
        await this.options.renderer.renderImmediate(result.immediateEvent, result.state.target)
      } catch (error) {
        this.report(error)
      }
      return
    }

    const hasTerminalOutput = result.finalText !== undefined || result.finalArtifacts.length > 0
    const view = taskFoldView(result.state)
    const mustSendStatus = hasTerminalOutput || terminalStatus(view) || view.status === 'needs_attention'
    if (mustSendStatus) {
      await this.flushStatusNow(event.taskId)
    } else if (result.statusUpdate) {
      if (this.options.renderer.canUpdateStatus) {
        if (result.state.statusCardMessageId === undefined) {
          await this.flushStatusNow(event.taskId)
        } else {
          this.scheduleStatus(event.taskId)
        }
      } else {
        // Text-only channels cannot patch a status message. Send a concise,
        // throttled and de-duplicated progress summary instead of staying
        // silent until the task terminal state.
        const signature = progressSignature(view)
        if (this.progressSignatures.get(event.taskId) !== signature) {
          this.progressSignatures.set(event.taskId, signature)
          // Text transports return no messageId, so track delivery separately
          // from statusCardMessageId; otherwise every event would flush
          // immediately and bypass the throttle.
          if (!this.progressSummariesSent.has(event.taskId)) {
            this.progressSummariesSent.add(event.taskId)
            await this.flushStatusNow(event.taskId)
          } else {
            this.scheduleStatus(event.taskId)
          }
        }
      }
    }

    if (hasTerminalOutput) {
      if (result.finalText !== undefined && !result.state.finalTextSent) {
        try {
          await this.options.renderer.renderFinalText(result.state.target, result.finalText, result.state)
          const marked = markFinalTextSent(await this.loadOr(event.taskId, result.state))
          this.states.set(event.taskId, marked)
          await this.options.store.save(marked)
        } catch (error) {
          this.report(error)
        }
      }
      for (const delivery of result.finalArtifacts) {
        const current = await this.loadOr(event.taskId, result.state)
        try {
          await this.options.renderer.renderFinalArtifact(current.target, delivery, current)
          const marked = markArtifactSent(current, delivery.artifact)
          this.states.set(event.taskId, marked)
          await this.options.store.save(marked)
        } catch (error) {
          this.report(error)
        }
      }
    }
  }

  private async loadOr(taskId: string, fallback: TaskFoldState): Promise<TaskFoldState> {
    return this.states.get(taskId) ?? (await this.options.store.load(taskId)) ?? fallback
  }

  private scheduleStatus(taskId: string): void {
    if (this.timers.has(taskId)) return
    const timer = setTimeout(() => {
      this.timers.delete(taskId)
      void this.flushStatus(taskId)
    }, this.throttleMs)
    timer.unref?.()
    this.timers.set(taskId, timer)
  }

  /** Force one pending status card flush; safe to call multiple times. */
  async flushStatus(taskId: string): Promise<void> {
    await this.exclusive(taskId, async () => await this.flushStatusNow(taskId))
  }

  private async flushStatusNow(taskId: string): Promise<void> {
    const timer = this.timers.get(taskId)
    if (timer !== undefined) {
      clearTimeout(timer)
      this.timers.delete(taskId)
    }
    const state = this.states.get(taskId) ?? (await this.options.store.load(taskId))
    if (state === undefined) return
    const view = taskFoldView(state)
    if (state.statusCardBroken === true && !terminalStatus(view)) return

    let lastError: unknown
    for (let attempt = 0; attempt < this.maxStatusAttempts; attempt += 1) {
      try {
        const receipt = await this.options.renderer.renderStatus(
          state.target,
          view,
          this.options.mode,
          state.statusCardBroken === true ? undefined : state.statusCardMessageId,
        )
        const next: TaskFoldState = {
          ...state,
          statusCardBroken: false,
          ...(receipt?.messageId === undefined ? {} : { statusCardMessageId: receipt.messageId }),
        }
        this.states.set(taskId, next)
        await this.options.store.save(next)
        return
      } catch (error) {
        lastError = error
        if (attempt + 1 < this.maxStatusAttempts) await delay(50 * (attempt + 1))
      }
    }

    const broken: TaskFoldState = { ...state, statusCardBroken: true }
    this.states.set(taskId, broken)
    await this.options.store.save(broken).catch(() => undefined)
    this.report(lastError)
    if (terminalStatus(view) && this.options.renderer.renderFallbackStatus !== undefined) {
      try {
        await this.options.renderer.renderFallbackStatus(state.target, view, lastError)
      } catch (error) {
        this.report(error)
      }
    }
  }

  /**
   * Flush only pending throttled updates and stop accepting events.
   *
   * States whose current status was already delivered must not be re-sent on
   * shutdown: text-only channels cannot patch and would duplicate the last
   * progress/terminal message.
   */
  async stop(): Promise<void> {
    this.stopped = true
    const pending = [...this.timers.keys()]
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    await Promise.all(pending.map(taskId => this.flushStatus(taskId).catch(() => undefined)))
  }
}
