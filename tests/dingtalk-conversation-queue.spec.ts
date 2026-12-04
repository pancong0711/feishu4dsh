import { describe, expect, it } from 'vitest'
import { ConversationQueue } from '../src/platforms/dingtalk/index.js'

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

describe('DingTalk conversation queue', () => {
  it('serializes one conversation while allowing different conversations to run concurrently', async () => {
    const queue = new ConversationQueue()
    const order: string[] = []
    const first = queue.enqueue('c1', async () => {
      order.push('c1-a-start')
      await delay(20)
      order.push('c1-a-end')
    })
    const second = queue.enqueue('c1', async () => {
      order.push('c1-b')
    })
    const other = queue.enqueue('c2', async () => {
      order.push('c2')
    })
    await Promise.all([first, second, other])
    expect(order.indexOf('c1-a-end')).toBeLessThan(order.indexOf('c1-b'))
    expect(order.indexOf('c2')).toBeLessThan(order.indexOf('c1-a-end'))
    await queue.drain()
    expect(queue.size).toBe(0)
  })

  it('continues with the next item after one item fails', async () => {
    const queue = new ConversationQueue()
    const order: string[] = []
    await queue.enqueue('c1', async () => {
      order.push('first')
      throw new Error('boom')
    }).catch(() => undefined)
    await queue.enqueue('c1', async () => {
      order.push('second')
    })
    expect(order).toEqual(['first', 'second'])
  })
})
