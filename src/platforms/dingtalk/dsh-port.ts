/**
 * DSH-side ChannelPort for the DingTalk connector.
 *
 * Text/Markdown, inbound media download (resources -> downloadResource) and
 * outbound files are supported; cards, reactions and approvals are either
 * downgraded to readable text or rejected explicitly. The same DingTalk
 * transport remains reusable by the SHE backend.
 * @module feishu4dsh/platforms/dingtalk/dsh-port
 */

import { readFile } from 'node:fs/promises'
import type { Authorization } from '../../acl.js'
import type {
  ChannelPort,
  EventMap,
  EventName,
  NormalizedMessage,
  ResourceType,
  SendInput,
  SendOptions,
  SendResult,
  StreamInput,
} from '../../adapter.js'
import type { DingTalkInboundMessage, DingTalkSendTarget, DingTalkTransport } from './types.js'
import { DingTalkTransportError } from './errors.js'

export interface DingTalkDshPortOptions {
  readonly connectorId: string
  readonly transport: DingTalkTransport
  readonly authorization: Authorization
  readonly requireMention: boolean
  readonly report?: (line: string) => void
  /** Hard cap for degraded DSH streaming buffers. */
  readonly streamBufferMaxChars?: number
  /** Hard byte cap for one inbound media download (DSH maxReceiveFileBytes). */
  readonly maxInboundDownloadBytes?: number
}

type UnknownHandler = (...args: unknown[]) => unknown

/** Extract readable text from Feishu-style card JSON for text-only platforms. */
export function cardTextFallback(card: object): string {
  const lines: string[] = []
  const seen = new Set<unknown>()
  const visit = (value: unknown, key?: string): void => {
    if (value === null || value === undefined) return
    if (typeof value === 'string') {
      if (key === 'content' || key === 'text' || key === 'label' || key === 'title' || key === 'value') {
        const text = value.trim()
        if (text !== '' && !lines.includes(text)) lines.push(text)
      }
      return
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item, key)
      return
    }
    if (typeof value === 'object') {
      if (seen.has(value)) return
      seen.add(value)
      for (const [childKey, child] of Object.entries(value)) visit(child, childKey)
    }
  }
  visit(card)
  return lines.join('\n')
}

function textOfInput(input: SendInput): { text: string; markdown: boolean } {
  if ('markdown' in input) return { text: input.markdown, markdown: true }
  if ('text' in input) return { text: input.text, markdown: false }
  if ('card' in input) {
    const fallback = cardTextFallback(input.card)
    if (fallback === '') throw new Error('DingTalk text connector cannot render this card payload')
    return { text: fallback, markdown: false }
  }
  throw new Error('DingTalk text connector does not support this outbound message type yet')
}

/** DSH ChannelPort adapter; one instance maps one DingTalk bot. */
export class DingTalkDshPort implements ChannelPort {
  readonly botIdentity: { readonly openId: string; readonly name: string }
  private readonly handlers = new Map<string, Set<UnknownHandler>>()
  private started = false
  private sequence = 0
  private readonly streamBufferMaxChars: number
  private readonly targets = new Map<string, { readonly conversationType: 'single' | 'group'; readonly senderId: string; readonly robotCode?: string; readonly replyTargetId?: string }>()
  private readonly messageRobotCodes = new Map<string, string>()

  constructor(private readonly options: DingTalkDshPortOptions) {
    this.streamBufferMaxChars = Math.max(1, options.streamBufferMaxChars ?? 200_000)
    this.botIdentity = {
      openId: `dingtalk:${options.connectorId}`,
      name: 'DingTalk',
    }
  }

  on<K extends EventName>(name: K, handler: EventMap[K]): () => void {
    const set = this.handlers.get(name) ?? new Set<UnknownHandler>()
    const wrapped = handler as UnknownHandler
    set.add(wrapped)
    this.handlers.set(name, set)
    return () => {
      set.delete(wrapped)
      if (set.size === 0) this.handlers.delete(name)
    }
  }

  private emit(name: string, ...args: unknown[]): void {
    for (const handler of this.handlers.get(name) ?? []) {
      try {
        const result = handler(...args)
        if (result instanceof Promise) void result.catch(error => {
          this.options.report?.(`dingtalk4dsh: ${name} handler failed: ${error instanceof Error ? error.message : String(error)}`)
        })
      } catch (error) {
        this.options.report?.(`dingtalk4dsh: ${name} handler failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  private reject(message: DingTalkInboundMessage, reason: 'sender_not_allowed' | 'group_not_allowed' | 'no_mention'): void {
    this.emit('reject', {
      messageId: message.messageId,
      chatId: message.conversationId,
      senderId: message.senderId,
      reason,
    })
  }

  private acceptInbound(message: DingTalkInboundMessage): boolean {
    if (this.options.authorization.directSenders.size > 0
      && message.conversationType === 'single'
      && !this.options.authorization.directSenders.has(message.senderId)) {
      this.reject(message, 'sender_not_allowed')
      return false
    }
    if (this.options.authorization.groups.size > 0
      && message.conversationType === 'group'
      && !this.options.authorization.groups.has(message.conversationId)) {
      this.reject(message, 'group_not_allowed')
      return false
    }
    if (message.conversationType === 'group' && this.options.requireMention && !message.mentionedBot) {
      this.reject(message, 'no_mention')
      return false
    }
    return true
  }

  private normalized(message: DingTalkInboundMessage): NormalizedMessage {
    const { replyWebhook: _transportOnlyWebhook, resources: _resources, ...safeRaw } = message
    return {
      messageId: message.messageId,
      chatId: message.conversationId,
      chatType: message.conversationType === 'single' ? 'p2p' : 'group',
      senderId: message.senderId,
      ...(message.senderName === undefined ? {} : { senderName: message.senderName }),
      content: message.text,
      rawContentType: 'text',
      resources: (message.resources ?? []).map(resource => ({
        type: resource.type,
        fileKey: resource.fileKey,
        ...(resource.fileName === undefined ? {} : { fileName: resource.fileName }),
        ...(resource.durationMs === undefined ? {} : { durationMs: resource.durationMs }),
      })),
      mentions: [],
      mentionAll: false,
      mentionedBot: message.mentionedBot,
      createTime: message.createAt ?? Date.now(),
      raw: safeRaw,
    }
  }

  async connect(): Promise<void> {
    if (this.started) throw new Error('DingTalk DSH port is already connected')
    await this.options.transport.start(message => {
      if (!this.acceptInbound(message)) return
      this.targets.set(message.conversationId, {
        conversationType: message.conversationType,
        senderId: message.senderId,
        ...(message.robotCode === undefined ? {} : { robotCode: message.robotCode }),
        ...(message.replyTargetId === undefined ? {} : { replyTargetId: message.replyTargetId }),
      })
      if (message.robotCode !== undefined) {
        this.messageRobotCodes.set(message.messageId, message.robotCode)
        while (this.messageRobotCodes.size > 512) {
          const oldest = this.messageRobotCodes.keys().next()
          if (oldest.done === true) break
          this.messageRobotCodes.delete(oldest.value)
        }
      }
      while (this.targets.size > 512) {
        const oldest = this.targets.keys().next()
        if (oldest.done === true) break
        this.targets.delete(oldest.value)
      }
      this.emit('message', this.normalized(message))
    })
    this.started = true
  }

  async disconnect(): Promise<void> {
    this.started = false
    this.targets.clear()
    this.messageRobotCodes.clear()
    await this.options.transport.stop()
  }

  private targetOf(to: string, options?: SendOptions): DingTalkSendTarget {
    const target = this.targets.get(to)
    return {
      conversationId: to,
      ...(target === undefined ? {} : target),
      ...(options?.replyTo === undefined ? {} : { replyToMessageId: options.replyTo }),
    }
  }

  async send(to: string, input: SendInput, options?: SendOptions): Promise<SendResult> {
    if (!this.started) throw new Error('DingTalk DSH port is not connected')
    if ('file' in input) {
      if (this.options.transport.sendFile === undefined) {
        throw new Error('DingTalk transport does not support file sending')
      }
      const source = input.file.source
      const bytes = typeof source === 'string' ? await readFile(source) : Buffer.from(source)
      await this.options.transport.sendFile(this.targetOf(to, options), {
        fileName: input.file.fileName,
        bytes,
      })
      this.sequence += 1
      return { messageId: `dingtalk-sent:${String(this.sequence)}` }
    }
    const { text, markdown } = textOfInput(input)
    await this.options.transport.sendText(this.targetOf(to, options), text, markdown)
    this.sequence += 1
    return { messageId: `dingtalk-sent:${String(this.sequence)}` }
  }

  /**
   * DSH streaming degradation: accumulate the stream and send one final text
   * message when the producer settles. This preserves content and ordering on
   * a platform without native message patching.
   */
  async stream(to: string, input: StreamInput, options?: SendOptions): Promise<SendResult> {
    if (!this.started) throw new Error('DingTalk DSH port is not connected')
    if (!('markdown' in input)) {
      throw new Error('DingTalk text connector does not support card streams')
    }
    let buffered = ''
    const enforceLimit = (next: string): void => {
      if (next.length > this.streamBufferMaxChars) {
        throw new DingTalkTransportError(
          'dingtalk_stream_buffer_limit',
          `DingTalk stream buffer exceeded ${String(this.streamBufferMaxChars)} characters`,
          false,
        )
      }
    }
    const controller = {
      messageId: 'dingtalk-stream',
      async append(chunk: string): Promise<void> {
        enforceLimit(buffered + chunk)
        buffered += chunk
      },
      async setContent(full: string): Promise<void> {
        enforceLimit(full)
        buffered = full
      },
    }
    await input.markdown(controller)
    if (buffered.trim() === '') return { messageId: 'dingtalk-stream' }
    await this.options.transport.sendText(this.targetOf(to, options), buffered, true)
    this.sequence += 1
    return { messageId: `dingtalk-stream:${String(this.sequence)}` }
  }

  async updateCard(): Promise<void> {
    throw new Error('DingTalk text connector does not support card updates')
  }

  async editMessage(): Promise<void> {
    throw new Error('DingTalk text connector does not support message editing')
  }

  async downloadResource(fileKey: string, _type: ResourceType, messageId: string): Promise<Buffer> {
    if (this.options.transport.downloadResource === undefined) {
      throw new DingTalkTransportError(
        'dingtalk_inbound_download_unavailable',
        'DingTalk transport does not support inbound media download',
        false,
      )
    }
    const robotCode = this.messageRobotCodes.get(messageId)
    return await this.options.transport.downloadResource(fileKey, {
      ...(robotCode === undefined ? {} : { robotCode }),
      ...(this.options.maxInboundDownloadBytes === undefined
        ? {}
        : { maxBytes: this.options.maxInboundDownloadBytes }),
    })
  }

  async addReaction(): Promise<string> {
    throw new Error('DingTalk text connector does not support reactions yet')
  }

  async removeReactionByEmoji(): Promise<boolean> {
    throw new Error('DingTalk text connector does not support reactions yet')
  }
}
