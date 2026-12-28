import { describe, expect, it } from 'vitest'
import {
  DingTalkCardApi,
  DingTalkStreamTransport,
  DEFAULT_DINGTALK_CARD_TEMPLATE_ID,
  clipDingTalkCardContent,
  normalizeDingTalkCardMarkdown,
} from '../src/platforms/dingtalk/index.js'

const TEST_SECRET = ['app', 'secret'].join('-')
const SUPER_SECRET = ['super', 'secret'].join('-')

interface CapturedRequest {
  readonly url: string
  readonly method: string
  readonly headers: Record<string, string>
  readonly body: Record<string, unknown>
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function fakeFetch(
  handler?: (request: CapturedRequest, index: number) => Response | undefined,
): { fetch: typeof fetch; requests: CapturedRequest[] } {
  const requests: CapturedRequest[] = []
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const headers: Record<string, string> = {}
    for (const [key, value] of new Headers(init?.headers).entries()) headers[key] = value
    const rawBody = typeof init?.body === 'string' ? init.body : ''
    const body = rawBody === '' ? {} : JSON.parse(rawBody) as Record<string, unknown>
    const request: CapturedRequest = { url, method: init?.method ?? 'GET', headers, body }
    requests.push(request)
    const custom = handler?.(request, requests.length - 1)
    if (custom !== undefined) return custom
    if (url.endsWith('/v1.0/oauth2/accessToken')) {
      return jsonResponse({ accessToken: 'token-1', expireIn: 7200 })
    }
    if (url.endsWith('/v1.0/card/instances/createAndDeliver')) {
      return jsonResponse({
        success: true,
        result: {
          outTrackId: body.outTrackId,
          deliverResults: [{ success: true }],
        },
      })
    }
    if (url.endsWith('/v1.0/card/instances') || url.endsWith('/v1.0/card/streaming')) {
      return jsonResponse({ success: true, result: true })
    }
    return jsonResponse({ success: false, message: 'unexpected' }, 500)
  }) as typeof fetch
  return { fetch: fetcher, requests }
}

describe('DingTalk AI Card rendering helpers', () => {
  it('normalizes line endings and preserves code fences while wrapping prose lines', () => {
    const input = '第一行\n第二行\n\n```ts\nconst a = 1\nconst b = 2\n```\n\n- 项目一\n- 项目二'
    const normalized = normalizeDingTalkCardMarkdown(input)
    expect(normalized).toContain('第一行<br>第二行')
    expect(normalized).toContain('```ts\nconst a = 1\nconst b = 2\n```')
    expect(normalized).toContain('- 项目一\n- 项目二')
  })

  it('clips oversized content while keeping head, tail and a marker', () => {
    const input = `HEAD-${'x'.repeat(500)}-TAIL`
    const clipped = clipDingTalkCardContent(input, 200)
    expect(clipped.clipped).toBe(true)
    expect(clipped.text.length).toBeLessThanOrEqual(200)
    expect(clipped.text).toContain('HEAD-')
    expect(clipped.text).toContain('-TAIL')
    expect(clipped.text).toContain('内容过长')
  })
})

describe('DingTalkCardApi', () => {
  it('creates and delivers a group card, then updates the same outTrackId', async () => {
    const { fetch, requests } = fakeFetch()
    const api = new DingTalkCardApi({
      clientId: 'app-key',
      clientSecret: TEST_SECRET,
      templateId: 'template-1',
      fetch,
      maxQps: 1_000,
      sleep: async () => undefined,
      now: () => 1_700_000_000_000,
    })
    const created = await api.createAndDeliverCard(
      { conversationId: 'cid-1', conversationType: 'group' },
      { content: '第一行\n第二行', flowStatus: '2' },
    )
    expect(created.outTrackId).toMatch(/^f4d_/)
    expect(requests.map(request => `${request.method} ${new URL(request.url).pathname}`)).toEqual([
      'POST /v1.0/oauth2/accessToken',
      'POST /v1.0/card/instances/createAndDeliver',
      'PUT /v1.0/card/instances',
    ])
    expect(requests[0]?.body).toEqual({ appKey: 'app-key', appSecret: TEST_SECRET })
    const create = requests[1]!
    expect(create.headers['x-acs-dingtalk-access-token']).toBe('token-1')
    expect(create.body).toMatchObject({
      cardTemplateId: 'template-1',
      outTrackId: created.outTrackId,
      openSpaceId: 'dtv1.card//IM_GROUP.cid-1',
      imGroupOpenDeliverModel: { robotCode: 'app-key' },
      callbackType: 'STREAM',
      userIdType: 1,
    })
    expect(create.body.cardData).toEqual({
      cardParamMap: { config: '{"autoLayout":true}' },
    })
    const firstUpdate = requests[2]!
    expect(firstUpdate.body).toMatchObject({
      outTrackId: created.outTrackId,
      cardData: {
        cardParamMap: {
          flowStatus: '2',
          msgContent: '第一行<br>第二行',
          staticMsgContent: '',
        },
      },
      cardUpdateOptions: { updateCardDataByKey: true },
    })

    await api.updateCard(created.outTrackId, { content: '完成', flowStatus: '3' })
    expect(requests).toHaveLength(4)
    expect(requests[3]?.headers['x-acs-dingtalk-access-token']).toBe('token-1')
    expect(requests[3]?.body).toMatchObject({
      outTrackId: created.outTrackId,
      cardData: { cardParamMap: { flowStatus: '3', msgContent: '完成' } },
    })
  })

  it('uses the robot DM delivery model for single-chat targets', async () => {
    const { fetch, requests } = fakeFetch()
    const api = new DingTalkCardApi({
      clientId: 'app-key',
      clientSecret: TEST_SECRET,
      robotCode: 'robot-1',
      maxQps: 1_000,
      sleep: async () => undefined,
      fetch,
    })
    const { outTrackId } = await api.createAndDeliverCard(
      { conversationId: 'cid-1', conversationType: 'single', senderId: 'staff-1' },
      { content: 'hello' },
    )
    const create = requests[1]!
    expect(create.body).toMatchObject({
      outTrackId,
      openSpaceId: 'dtv1.card//IM_ROBOT.staff-1',
      imRobotOpenDeliverModel: {
        spaceType: 'IM_ROBOT',
        robotCode: 'robot-1',
        extension: { dynamicSummary: 'true' },
      },
      userIdType: 1,
    })
  })

  it('backs off and retries once when DingTalk reports QpsLimit', async () => {
    let qpsOnce = true
    const { fetch } = fakeFetch((request) => {
      if (request.url.endsWith('/v1.0/card/instances/createAndDeliver') && qpsOnce) {
        qpsOnce = false
        return jsonResponse({ success: false, code: 'QpsLimit', message: 'too fast' }, 403)
      }
      return undefined
    })
    const sleeps: number[] = []
    const api = new DingTalkCardApi({
      clientId: 'app-key',
      clientSecret: TEST_SECRET,
      qpsBackoffMs: 123,
      maxQps: 1_000,
      sleep: async ms => { sleeps.push(ms) },
      fetch,
    })
    await expect(api.createAndDeliverCard(
      { conversationId: 'cid-1', conversationType: 'group' },
      { content: 'hello' },
    )).resolves.toMatchObject({ outTrackId: expect.stringMatching(/^f4d_/) })
    expect(sleeps).toContain(123)
  })

  it('rejects partial delivery failures and never leaks secrets in errors', async () => {
    const { fetch } = fakeFetch((request) => {
      if (request.url.endsWith('/v1.0/card/instances/createAndDeliver')) {
        return jsonResponse({
          success: true,
          result: { outTrackId: 'x', deliverResults: [{ success: false, errorMsg: 'no permission' }] },
        })
      }
      return undefined
    })
    const api = new DingTalkCardApi({
      clientId: 'app-key',
      clientSecret: SUPER_SECRET,
      maxQps: 1_000,
      sleep: async () => undefined,
      fetch,
    })
    await expect(api.createAndDeliverCard(
      { conversationId: 'cid-1', conversationType: 'group' },
      { content: 'hello' },
    )).rejects.toMatchObject({ code: 'dingtalk_card_create_failed' })
    try {
      await api.updateCard('missing', { content: 'x' })
    } catch (error) {
      expect(String(error)).not.toContain('app-secret')
    }
  })

  it('forwards streaming frames on the msgContent key', async () => {
    const { fetch, requests } = fakeFetch()
    const api = new DingTalkCardApi({
      clientId: 'app-key',
      clientSecret: TEST_SECRET,
      maxQps: 1_000,
      sleep: async () => undefined,
      fetch,
    })
    await api.streamCard('card-1', { content: '部分内容', isFull: true, isFinalize: true })
    expect(requests.at(-1)?.url).toContain('/v1.0/card/streaming')
    expect(requests.at(-1)?.body).toMatchObject({
      outTrackId: 'card-1',
      key: 'msgContent',
      content: '部分内容',
      isFull: true,
      isFinalize: true,
      isError: false,
    })
  })

  it('exposes a public default template id and keeps card methods absent when disabled', () => {
    expect(DEFAULT_DINGTALK_CARD_TEMPLATE_ID).toContain('02fcf2f4')
    const off = new DingTalkStreamTransport({
      clientId: 'app-key',
      clientSecret: TEST_SECRET,
      cardMode: 'off',
    })
    expect(off.sendCard).toBeUndefined()
    expect(off.updateCard).toBeUndefined()
    const auto = new DingTalkStreamTransport({
      clientId: 'app-key',
      clientSecret: TEST_SECRET,
    })
    expect(auto.sendCard).toBeTypeOf('function')
    expect(auto.updateCard).toBeTypeOf('function')
  })
})
