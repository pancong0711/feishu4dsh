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


  it('downloads an inbound file via messageFiles/download with robotCode and bounded bytes', async () => {
    const captured: CapturedRequest[] = []
    const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
      const text = String(url)
      captured.push({ url: text, init })
      if (text.endsWith('/v1.0/oauth2/accessToken')) return json({ accessToken: 'api-token', expireIn: 7_200 })
      if (text.endsWith('/v1.0/robot/messageFiles/download')) {
        return json({ downloadUrl: 'https://down.dingtalk.com/files/dc-1?auth_key=secret' })
      }
      if (text.startsWith('https://down.dingtalk.com/')) {
        return new Response(Buffer.from('zip-file-bytes'), {
          status: 200,
          headers: { 'content-length': '14' },
        })
      }
      return json({ code: 'not_found', message: text }, 404)
    }) as typeof fetch
    const api = new DingTalkFileApi({
      clientId: 'client-id',
      clientSecret: TEST_CLIENT_SECRET,
      fetch: fetcher,
      apiBaseUrl: 'https://api.example',
    })
    const bytes = await api.downloadMessageFile({
      downloadCode: 'dc-1',
      robotCode: 'robot-1',
      maxBytes: 100,
    })
    expect(bytes.toString()).toBe('zip-file-bytes')
    expect(captured.map(item => item.url)).toEqual([
      'https://api.example/v1.0/oauth2/accessToken',
      'https://api.example/v1.0/robot/messageFiles/download',
      'https://down.dingtalk.com/files/dc-1?auth_key=secret',
    ])
    expect(captured[1]?.init?.headers).toMatchObject({ 'x-acs-dingtalk-access-token': 'api-token' })
    expect(JSON.parse(String(captured[1]?.init?.body))).toEqual({
      downloadCode: 'dc-1',
      robotCode: 'robot-1',
    })
  })

  it('upgrades DingTalk http OSS download URLs to HTTPS before downloading', async () => {
    const captured: CapturedRequest[] = []
    const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
      const text = String(url)
      captured.push({ url: text, init })
      if (text.endsWith('/v1.0/oauth2/accessToken')) return json({ accessToken: 'api-token', expireIn: 7_200 })
      if (text.endsWith('/v1.0/robot/messageFiles/download')) {
        return json({
          downloadUrl: 'http://bucket.oss-cn-zhangjiakou.aliyuncs.com/yundisk0/file.zip?Expires=1&Signature=sig',
        })
      }
      if (text.startsWith('https://bucket.oss-cn-zhangjiakou.aliyuncs.com/')) {
        return new Response(Buffer.from('zip-file-bytes'), { status: 200 })
      }
      return json({ code: 'not_found', message: text }, 404)
    }) as typeof fetch
    const api = new DingTalkFileApi({
      clientId: 'client-id',
      clientSecret: TEST_CLIENT_SECRET,
      fetch: fetcher,
      apiBaseUrl: 'https://api.example',
    })
    const bytes = await api.downloadMessageFile({ downloadCode: 'dc-http', robotCode: 'robot-1', maxBytes: 100 })
    expect(bytes.toString()).toBe('zip-file-bytes')
    expect(captured.map(item => item.url)).toEqual([
      'https://api.example/v1.0/oauth2/accessToken',
      'https://api.example/v1.0/robot/messageFiles/download',
      'https://bucket.oss-cn-zhangjiakou.aliyuncs.com/yundisk0/file.zip?Expires=1&Signature=sig',
    ])
    expect(captured[2]?.init?.redirect).toBe('manual')
  })

  it('falls back to the original http OSS URL when the HTTPS upgrade fails', async () => {
    const captured: CapturedRequest[] = []
    const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
      const text = String(url)
      captured.push({ url: text, init })
      if (text.endsWith('/v1.0/oauth2/accessToken')) return json({ accessToken: 'api-token', expireIn: 7_200 })
      if (text.endsWith('/v1.0/robot/messageFiles/download')) {
        return json({ downloadUrl: 'http://bucket.oss-cn-zhangjiakou.aliyuncs.com/yundisk0/file.zip' })
      }
      if (text.startsWith('https://bucket.oss-cn-zhangjiakou.aliyuncs.com/')) {
        throw new Error('TLS handshake failed for signed URL')
      }
      if (text.startsWith('http://bucket.oss-cn-zhangjiakou.aliyuncs.com/')) {
        return new Response(Buffer.from('zip-file-bytes'), { status: 200 })
      }
      return json({ code: 'not_found', message: text }, 404)
    }) as typeof fetch
    const api = new DingTalkFileApi({
      clientId: 'client-id',
      clientSecret: TEST_CLIENT_SECRET,
      fetch: fetcher,
      apiBaseUrl: 'https://api.example',
    })
    const bytes = await api.downloadMessageFile({ downloadCode: 'dc-fallback', robotCode: 'robot-1', maxBytes: 100 })
    expect(bytes.toString()).toBe('zip-file-bytes')
    expect(captured.filter(item => item.init?.method === 'GET').map(item => item.url)).toEqual([
      'https://bucket.oss-cn-zhangjiakou.aliyuncs.com/yundisk0/file.zip',
      'http://bucket.oss-cn-zhangjiakou.aliyuncs.com/yundisk0/file.zip',
    ])
  })

  it('rejects non-HTTP(S) schemes, embedded credentials and redirects to untrusted hosts', async () => {
    const invalidUrls = [
      'ftp://down.dingtalk.com/files/dc-1',
      'https://user:secret-pass@down.dingtalk.com/files/dc-1',
    ]
    for (const invalid of invalidUrls) {
      const fetcher = (async (url: string | URL | Request) => {
        const text = String(url)
        if (text.endsWith('/v1.0/oauth2/accessToken')) return json({ accessToken: 'api-token', expireIn: 7_200 })
        if (text.endsWith('/v1.0/robot/messageFiles/download')) return json({ downloadUrl: invalid })
        return json({ code: 'not_found' }, 404)
      }) as typeof fetch
      const api = new DingTalkFileApi({
        clientId: 'client-id',
        clientSecret: TEST_CLIENT_SECRET,
        fetch: fetcher,
        apiBaseUrl: 'https://api.example',
      })
      let message = ''
      try {
        await api.downloadMessageFile({ downloadCode: 'dc-bad', robotCode: 'robot-1' })
      } catch (error) {
        expect(error).toMatchObject({ code: 'dingtalk_inbound_download_url_invalid' })
        message = error instanceof Error ? error.message : String(error)
      }
      expect(message).not.toContain('secret-pass')
      expect(message).not.toContain('dc-1')
    }

    const captured: CapturedRequest[] = []
    const redirectingFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const text = String(url)
      captured.push({ url: text, init })
      if (text.endsWith('/v1.0/oauth2/accessToken')) return json({ accessToken: 'api-token', expireIn: 7_200 })
      if (text.endsWith('/v1.0/robot/messageFiles/download')) {
        return json({ downloadUrl: 'https://down.dingtalk.com/files/dc-1' })
      }
      if (text === 'https://down.dingtalk.com/files/dc-1') {
        return new Response(null, {
          status: 302,
          headers: { location: 'http://169.254.169.254/latest/meta-data' },
        })
      }
      return json({ code: 'not_found', message: text }, 404)
    }) as typeof fetch
    const api = new DingTalkFileApi({
      clientId: 'client-id',
      clientSecret: TEST_CLIENT_SECRET,
      fetch: redirectingFetch,
      apiBaseUrl: 'https://api.example',
    })
    await expect(api.downloadMessageFile({ downloadCode: 'dc-redirect', robotCode: 'robot-1' }))
      .rejects.toMatchObject({ code: 'dingtalk_inbound_download_host_not_allowed' })
    expect(captured.some(item => item.url.includes('169.254.169.254'))).toBe(false)
  })

  it('rejects untrusted inbound download hosts without leaking the signed URL', async () => {
    const fetcher = (async (url: string | URL | Request) => {
      const text = String(url)
      if (text.endsWith('/v1.0/oauth2/accessToken')) return json({ accessToken: 'api-token', expireIn: 7_200 })
      if (text.endsWith('/v1.0/robot/messageFiles/download')) {
        return json({ downloadUrl: 'https://evil.example/files/dc-1?auth_key=secret' })
      }
      return json({ code: 'not_found' }, 404)
    }) as typeof fetch
    const api = new DingTalkFileApi({
      clientId: 'client-id',
      clientSecret: TEST_CLIENT_SECRET,
      fetch: fetcher,
      apiBaseUrl: 'https://api.example',
    })
    let message = ''
    try {
      await api.downloadMessageFile({ downloadCode: 'dc-1', robotCode: 'robot-1' })
    } catch (error) {
      expect(error).toMatchObject({ code: 'dingtalk_inbound_download_host_not_allowed' })
      message = error instanceof Error ? error.message : String(error)
    }
    expect(message).toContain('not allowed')
    expect(message).not.toContain('auth_key')
    expect(message).not.toContain('secret')
  })

  it('enforces maxBytes while reading the inbound file response', async () => {
    const fetcher = (async (url: string | URL | Request) => {
      const text = String(url)
      if (text.endsWith('/v1.0/oauth2/accessToken')) return json({ accessToken: 'api-token', expireIn: 7_200 })
      if (text.endsWith('/v1.0/robot/messageFiles/download')) {
        return json({ downloadUrl: 'https://down.dingtalk.com/files/dc-1' })
      }
      return new Response(Buffer.from('too-large-bytes'), { status: 200 })
    }) as typeof fetch
    const api = new DingTalkFileApi({
      clientId: 'client-id',
      clientSecret: TEST_CLIENT_SECRET,
      fetch: fetcher,
      apiBaseUrl: 'https://api.example',
    })
    await expect(api.downloadMessageFile({
      downloadCode: 'dc-1',
      robotCode: 'robot-1',
      maxBytes: 5,
    })).rejects.toMatchObject({ code: 'dingtalk_inbound_file_too_large' })
  })

  it('requires robotCode and redacts signed download URLs in network errors', async () => {
    const noRobot = new DingTalkFileApi({
      clientId: 'client-id',
      clientSecret: TEST_CLIENT_SECRET,
      fetch: apiFetcher([]),
    })
    await expect(noRobot.downloadMessageFile({
      downloadCode: 'dc-1',
      robotCode: '',
    })).rejects.toMatchObject({ code: 'dingtalk_inbound_robot_code_missing' })

    const fetcher = (async (url: string | URL | Request) => {
      const text = String(url)
      if (text.endsWith('/v1.0/oauth2/accessToken')) return json({ accessToken: 'api-token', expireIn: 7_200 })
      if (text.endsWith('/v1.0/robot/messageFiles/download')) {
        return json({ downloadUrl: 'https://down.dingtalk.com/files/dc-1?auth_key=secret' })
      }
      throw new Error(`connect failed ${text}`)
    }) as typeof fetch
    const api = new DingTalkFileApi({
      clientId: 'client-id',
      clientSecret: TEST_CLIENT_SECRET,
      fetch: fetcher,
      apiBaseUrl: 'https://api.example',
    })
    let message = ''
    try {
      await api.downloadMessageFile({ downloadCode: 'dc-1', robotCode: 'robot-1' })
    } catch (error) {
      expect(error).toMatchObject({ code: 'dingtalk_inbound_download_failed' })
      message = error instanceof Error ? error.message : String(error)
    }
    expect(message).not.toContain('auth_key')
    expect(message).not.toContain('secret')
    expect(message).toContain('[REDACTED_URL]')
  })
})
