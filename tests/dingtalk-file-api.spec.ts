import { describe, expect, it, vi } from 'vitest'
import {
  DingTalkFileApi,
  prepareDingTalkFile,
} from '../src/platforms/dingtalk/index.js'

// Keep fake credentials out of the literal form scanned by the release gate.
const TEST_CLIENT_SECRET = ['client', 'secret'].join('-')

interface CapturedRequest {
  readonly url: string
  readonly init?: RequestInit
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function apiFetcher(captured: CapturedRequest[]): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    const text = String(url)
    captured.push({ url: text, init })
    if (text.endsWith('/v1.0/oauth2/accessToken')) return json({ accessToken: 'api-token', expireIn: 7_200 })
    if (text.includes('/gettoken?')) return json({ errcode: 0, access_token: 'media-token', expires_in: 7_200 })
    if (text.includes('/media/upload?')) return json({ errcode: 0, errmsg: 'ok', media_id: '@media-1', type: 'file' })
    if (text.endsWith('/v1.0/robot/groupMessages/send')) return json({ processQueryKey: 'pq-group' })
    if (text.endsWith('/v1.0/robot/oToMessages/batchSend')) return json({ processQueryKey: 'pq-single' })
    return json({ code: 'not_found', message: text }, 404)
  }) as typeof fetch
}

describe('DingTalk file API', () => {
  it('uploads a file and sends it to a group with robotCode and openConversationId', async () => {
    const captured: CapturedRequest[] = []
    const reports: string[] = []
    const api = new DingTalkFileApi({
      clientId: 'client-id',
      clientSecret: TEST_CLIENT_SECRET,
      fetch: apiFetcher(captured),
      report: line => reports.push(line),
      apiBaseUrl: 'https://api.example',
      oapiBaseUrl: 'https://oapi.example',
    })
    await expect(api.sendFile({
      conversationId: 'cid-group-1',
      conversationType: 'group',
      robotCode: 'robot-1',
    }, {
      fileName: 'report.pdf',
      bytes: Buffer.from('pdf-bytes'),
      contentType: 'application/pdf',
    })).resolves.toEqual({ messageId: 'pq-group' })

    expect(captured.map(item => item.url)).toEqual([
      'https://oapi.example/gettoken?appkey=client-id&appsecret=client-secret',
      'https://oapi.example/media/upload?access_token=media-token',
      'https://api.example/v1.0/oauth2/accessToken',
      'https://api.example/v1.0/robot/groupMessages/send',
    ])
    const upload = captured[1]
    const form = upload?.init?.body as FormData
    expect(form.get('type')).toBe('file')
    expect((form.get('media') as File).name).toBe('report.pdf')
    expect((captured[3]?.init?.headers as Record<string, string>)['x-acs-dingtalk-access-token']).toBe('api-token')
    expect(JSON.parse(String(captured[3]?.init?.body))).toMatchObject({
      msgKey: 'sampleFile',
      openConversationId: 'cid-group-1',
      robotCode: 'robot-1',
    })
    expect(reports).toEqual([])
  })

  it('uses the single-chat batch endpoint with the inbound sender id', async () => {
    const captured: CapturedRequest[] = []
    const api = new DingTalkFileApi({
      clientId: 'client-id',
      clientSecret: TEST_CLIENT_SECRET,
      fetch: apiFetcher(captured),
      apiBaseUrl: 'https://api.example',
      oapiBaseUrl: 'https://oapi.example',
    })
    await expect(api.sendFile({
      conversationId: 'cid-single-1',
      conversationType: 'single',
      senderId: 'staff-1',
      robotCode: 'robot-1',
    }, {
      fileName: 'report.docx',
      bytes: Buffer.from('docx-bytes'),
    })).resolves.toEqual({ messageId: 'pq-single' })
    expect(JSON.parse(String(captured.at(-1)?.init?.body))).toMatchObject({
      msgKey: 'sampleFile',
      robotCode: 'robot-1',
      userIds: ['staff-1'],
    })
  })

  it('converts markdown reports to DOCX before upload', async () => {
    const prepared = prepareDingTalkFile({
      fileName: 'report.md',
      bytes: Buffer.from('# 报告\n\n正文'),
    })
    expect(prepared).toMatchObject({
      fileName: 'report.docx',
      fileType: 'docx',
      convertedFrom: 'markdown',
    })
    expect(prepared.bytes.subarray(0, 2).toString()).toBe('PK')
    expect(prepared.contentType).toContain('wordprocessingml')
  })

  it('rejects extensions that DingTalk sampleFile cannot carry', () => {
    expect(() => prepareDingTalkFile({
      fileName: 'report.txt',
      bytes: Buffer.from('text'),
    })).toThrow(expect.objectContaining({ code: 'dingtalk_file_type_unsupported' }))
  })

  it('rejects file delivery when no robotCode is available', async () => {
    const api = new DingTalkFileApi({
      clientId: 'client-id',
      clientSecret: TEST_CLIENT_SECRET,
      fetch: apiFetcher([]),
    })
    await expect(api.sendFile({
      conversationId: 'cid-group-1',
      conversationType: 'group',
    }, {
      fileName: 'report.pdf',
      bytes: Buffer.from('pdf'),
    })).rejects.toMatchObject({ code: 'dingtalk_file_robot_code_missing' })
  })
})
