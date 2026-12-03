/**
 * Local group-file approval broker for the standalone SHE gateway.
 *
 * The broker is deliberately separate from SHE: SHE produces semantic file
 * intents, while feishu4dsh owns the Feishu approval card, operator ACL and
 * timeout. The SHE token, socket and host paths never enter this module.
 * @module feishu4dsh/gateway/approval
 */

import { randomUUID } from 'node:crypto'
import type { ArtifactRef, RenderTarget } from '@she/protocol'
import type { Authorization } from '../acl.js'
import { mayApprove } from '../acl.js'
import type { CardActionEvent, ChannelPort } from '../adapter.js'
import { approvalCard, decodeActionValue, settledApprovalCard } from '../cards.js'
import { chatIdOf, chatTypeOf, optionsOf } from '../integrations/she/feishu-port.js'
import type { Strings } from '../strings.js'
import { formatBytes } from '../util.js'

/** Pending local approval state for one outbound artifact. */
interface PendingFileApproval {
  readonly token: string
  readonly messageId: string
  readonly timer: ReturnType<typeof setTimeout>
  settle(decision: 'approve' | 'deny', name?: string, forced?: 'timedOut'): void
}

export interface FeishuFileApprovalBrokerOptions {
  readonly port: Pick<ChannelPort, 'send' | 'updateCard'>
  readonly authorization: Authorization
  readonly copy: Pick<Strings,
    | 'sendFileApprovalTitle'
    | 'sendFileApprovalDetail'
    | 'approveButton'
    | 'denyButton'
    | 'approvalApprovedBy'
    | 'approvalDeniedBy'
    | 'approvalTimedOut'>
  readonly timeoutMs: number
  readonly maxBytes: number
  readonly report?: (line: string) => void
}

/**
 * Send one artifact after applying the channel's file policy.
 *
 * DMs send directly; groups (and thread targets whose mapper recorded
 * `chatType: group`) use an Allow/Deny card with fail-closed timeout.
 */
export class FeishuFileApprovalBroker {
  private readonly pending = new Map<string, PendingFileApproval>()

  constructor(private readonly options: FeishuFileApprovalBrokerOptions) {}

  /** Handle one card action. Returns true when the payload belonged to this broker. */
  handleCardAction(event: CardActionEvent): boolean {
    const payload = decodeActionValue(event.action.value)
    if (payload === null || payload.kind !== 'file-send') return false
    if (payload.chatId !== event.chatId) {
      void this.options.port.send(event.chatId, { text: 'This file approval belongs to another chat.' }, { replyTo: event.messageId })
      return true
    }
    const pending = this.pending.get(payload.token)
    if (pending === undefined || pending.messageId !== event.messageId) return true
    if (!mayApprove(this.options.authorization, event.operator.openId, true)) {
      this.options.report?.(`feishu4dsh: SHE file approval denied by ACL for ${event.operator.openId}`)
      return true
    }
    pending.settle(payload.decision, event.operator.name)
    return true
  }

  /** Deliver bytes, asking for group approval first when policy requires it. */
  async deliver(
    target: RenderTarget,
    artifact: ArtifactRef,
    bytes: Uint8Array,
    caption: string | undefined,
    approval: 'channel-policy' | 'always' | 'never',
  ): Promise<{ readonly messageId?: string } | void> {
    if (bytes.byteLength > this.options.maxBytes) {
      throw new Error(
        `SHE artifact ${artifact.fileName} is ${formatBytes(bytes.byteLength)}, over the ${formatBytes(this.options.maxBytes)} limit`,
      )
    }
    const chatId = chatIdOf(target)
    const needsApproval = approval === 'always'
      || (approval === 'channel-policy' && chatTypeOf(target) === 'group')
    if (!needsApproval) return await this.sendBytes(target, artifact, bytes, caption)

    const token = randomUUID()
    const payload = { kind: 'file-send' as const, token, decision: 'deny' as const, chatId }
    const cardObject = approvalCard({
      title: this.options.copy.sendFileApprovalTitle,
      body: this.options.copy.sendFileApprovalDetail(
        artifact.fileName,
        'SHE artifact',
        formatBytes(bytes.byteLength),
      ),
      approveLabel: this.options.copy.approveButton,
      denyLabel: this.options.copy.denyButton,
      payload,
    })
    const sent = await this.options.port.send(chatId, { card: cardObject }, optionsOf(target))
    const title = this.options.copy.sendFileApprovalTitle
    const decision = await new Promise<'approve' | 'deny'>(resolve => {
      let done = false
      const finish = (value: 'approve' | 'deny', name?: string, forced?: 'timedOut'): void => {
        if (done) return
        done = true
        this.pending.delete(token)
        const status = forced === 'timedOut'
          ? this.options.copy.approvalTimedOut
          : value === 'approve'
            ? this.options.copy.approvalApprovedBy(name ?? '')
            : this.options.copy.approvalDeniedBy(name ?? '')
        const outcome = forced === 'timedOut' ? 'timedOut' : value === 'approve' ? 'approved' : 'denied'
        void this.options.port.updateCard(sent.messageId, settledApprovalCard(title, status, outcome))
          .catch(error => this.options.report?.(
            `feishu4dsh: SHE file approval card settle failed: ${error instanceof Error ? error.message : String(error)}`,
          ))
        resolve(forced === 'timedOut' ? 'deny' : value)
      }
      const timer = setTimeout(() => finish('deny', undefined, 'timedOut'), this.options.timeoutMs)
      this.pending.set(token, {
        token,
        messageId: sent.messageId,
        timer,
        settle: finish,
      })
    })
    if (decision === 'approve') return await this.sendBytes(target, artifact, bytes, caption)
    await this.options.port.send(chatId, { text: 'SHE file send was not approved.' }, optionsOf(target))
    return
  }

  /** Fail-closed and unblock any in-flight approval on shutdown. */
  dispose(): void {
    for (const pending of [...this.pending.values()]) {
      pending.settle('deny', undefined, 'timedOut')
    }
    this.pending.clear()
  }

  private async sendBytes(
    target: RenderTarget,
    artifact: ArtifactRef,
    bytes: Uint8Array,
    caption: string | undefined,
  ): Promise<{ readonly messageId?: string } | void> {
    const sent = await this.options.port.send(
      chatIdOf(target),
      { file: { source: Buffer.from(bytes), fileName: artifact.fileName } },
      optionsOf(target),
    )
    if (caption !== undefined && caption.trim() !== '') {
      await this.options.port.send(chatIdOf(target), { text: caption }, optionsOf(target))
    }
    return { messageId: sent.messageId }
  }
}
