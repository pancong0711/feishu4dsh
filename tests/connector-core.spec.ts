import { describe, expect, it } from 'vitest'
import {
  CONNECTOR_CAPABILITIES_V1,
  ConnectorCore,
  connectorEventMeta,
  connectorExtensionOf,
  createConnectorCapabilitySet,
} from '../src/connector/index.js'

describe('connector capability and event core', () => {
  it('declares the canonical capability set including image capabilities', () => {
    const set = createConnectorCapabilitySet(['text.inbound', 'image.outbound', 'text.inbound'])
    expect(set.protocolVersion).toBe(1)
    expect(set.values).toEqual(['text.inbound', 'image.outbound'])
    expect(CONNECTOR_CAPABILITIES_V1).toContain('approval.interactive')
    expect(CONNECTOR_CAPABILITIES_V1).toContain('thread.reply')
  })

  it('deduplicates event ids with bounded memory', () => {
    let now = 100
    const core = new ConnectorCore({
      identity: { id: 'feishu-owner', channel: 'feishu', version: '1.0.0' },
      capabilities: ['text.inbound'],
      dedupLimit: 2,
      now: () => now++,
    })
    expect(core.accept('event-1')).toBe(true)
    expect(core.accept('event-1')).toBe(false)
    expect(core.accept('event-2')).toBe(true)
    expect(core.accept('event-3')).toBe(true)
    expect(core.accept('event-1')).toBe(true)
    expect(core.lastEventAt).not.toBeNull()
  })

  it('copies connector metadata into the transitional extension bag', () => {
    const meta = connectorEventMeta({
      identity: { id: 'feishu-owner', channel: 'feishu', version: '1.0.0', instanceLabel: 'Owner' },
      eventId: 'evt-1',
      occurredAt: 123,
      capabilities: ['text.inbound'],
    }, 'message', 'fallback')
    const extension = connectorExtensionOf(meta, {
      id: 'feishu-owner', channel: 'feishu', version: '1.0.0', instanceLabel: 'Owner',
    })
    expect(extension).toMatchObject({
      connector: {
        schema: 1,
        connectorId: 'feishu-owner',
        channel: 'feishu',
        eventId: 'evt-1',
        eventType: 'message',
        occurredAt: 123,
        instanceLabel: 'Owner',
      },
    })
  })
})
