/**
 * Per-conversation FIFO for DingTalk inbound work.
 *
 * Different conversations may run concurrently. Work for one conversation is
 * chained strictly in arrival order so SHE sees stable task creation and reply
 * target ordering.
 * @module feishu4dsh/platforms/dingtalk/conversation-queue
 */

export class ConversationQueue {
  private readonly tails = new Map<string, Promise<void>>()

  get size(): number {
    return this.tails.size
  }

  enqueue(key: string, work: () => Promise<void>): Promise<void> {
    const previous = this.tails.get(key) ?? Promise.resolve()
    const current = previous.catch(() => undefined).then(work)
    const tail = current.then(() => undefined, () => undefined)
    this.tails.set(key, tail)
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key)
    })
    return current
  }

  /** Wait for all currently queued work to settle (never throws). */
  async drain(): Promise<void> {
    while (this.tails.size > 0) {
      await Promise.allSettled([...this.tails.values()])
    }
  }
}
