/**
 * DingTalk sessionWebhook HTTP transport.
 *
 * Node's global fetch/undici has failed on some hosts while curl and native
 * https still work. Reply delivery is a user-visible critical path, so try
 * native HTTPS first and fall back to curl. The webhook URL is passed to curl
 * through stdin config and never appears in process argv.
 * @module feishu4dsh/platforms/dingtalk/webhook-http
 */

import { spawn } from 'node:child_process'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'

export interface DingTalkWebhookResponse {
  readonly status: number
  readonly text: string
}

/** Flatten fetch/undici/native network causes into one actionable line. */
export function describeDingTalkNetworkError(error: unknown): string {
  const pieces: string[] = []
  const seen = new Set<unknown>()
  const add = (value: unknown, depth: number): void => {
    if (value === undefined || value === null || depth > 4) return
    if (typeof value === 'string') {
      if (value.trim() !== '') pieces.push(value.trim())
      return
    }
    if (typeof value !== 'object') {
      pieces.push(String(value))
      return
    }
    if (seen.has(value)) return
    seen.add(value)
    const record = value as Record<string, unknown>
    if (value instanceof Error && value.message !== '') pieces.push(value.message)
    else if (typeof record.message === 'string' && record.message !== '') pieces.push(record.message)
    for (const key of ['code', 'errno', 'syscall', 'hostname', 'address', 'port'] as const) {
      const field = record[key]
      if (field !== undefined && field !== null && field !== '') pieces.push(`${key}=${String(field)}`)
    }
    add(record.cause, depth + 1)
    if (Array.isArray(record.errors)) {
      for (const nested of record.errors) add(nested, depth + 1)
    }
  }
  add(error, 0)
  return [...new Set(pieces)].join('; ') || 'unknown network error'
}

export function postJsonWithFetch(
  fetcher: typeof fetch,
  url: string,
  body: string,
  timeoutMs: number,
): Promise<DingTalkWebhookResponse> {
  return fetcher(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
    signal: AbortSignal.timeout(timeoutMs),
  }).then(async response => ({ status: response.status, text: await response.text() }))
}

function postJsonWithNode(url: string, body: string, timeoutMs: number): Promise<DingTalkWebhookResponse> {
  return new Promise((resolvePromise, rejectPromise) => {
    let parsed: URL
    try { parsed = new URL(url) } catch (error) { rejectPromise(error); return }
    const request = parsed.protocol === 'https:' ? httpsRequest : httpRequest
    const req = request(parsed, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(body)),
      },
      timeout: timeoutMs,
    }, response => {
      response.setEncoding('utf8')
      let text = ''
      response.on('data', chunk => { text += String(chunk) })
      response.on('end', () => resolvePromise({ status: response.statusCode ?? 0, text }))
      response.on('error', rejectPromise)
    })
    req.on('timeout', () => req.destroy(new Error(`request timed out after ${String(timeoutMs)}ms`)))
    req.on('error', rejectPromise)
    req.end(body)
  })
}

function curlConfigLiteral(value: string): string {
  const slash = String.fromCharCode(92)
  const quote = String.fromCharCode(34)
  const carriageReturn = String.fromCharCode(13)
  const lineFeed = String.fromCharCode(10)
  const tab = String.fromCharCode(9)
  let escaped = ''
  for (const character of value) {
    if (character === slash) escaped += slash + slash
    else if (character === quote) escaped += slash + quote
    else if (character === carriageReturn) escaped += slash + 'r'
    else if (character === lineFeed) escaped += slash + 'n'
    else if (character === tab) escaped += slash + 't'
    else escaped += character
  }
  return quote + escaped + quote
}

function postJsonWithCurl(url: string, body: string, timeoutMs: number): Promise<DingTalkWebhookResponse> {
  return new Promise((resolvePromise, rejectPromise) => {
    const slash = String.fromCharCode(92)
    const lineFeed = String.fromCharCode(10)
    const seconds = Math.max(1, Math.ceil(timeoutMs / 1_000))
    const config = [
      'silent',
      'show-error',
      `max-time = ${String(seconds)}`,
      'connect-timeout = 5',
      `url = ${curlConfigLiteral(url)}`,
      'header = "content-type: application/json"',
      `data-binary = ${curlConfigLiteral(body)}`,
      `write-out = "${slash}n%{http_code}"`,
    ].join(lineFeed) + lineFeed
    const child = spawn('curl', ['--config', '-'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell: false,
    })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* already exited */ }
    }, timeoutMs + 5_000)
    timer.unref?.()
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => { stdout += String(chunk) })
    child.stderr.on('data', chunk => { stderr += String(chunk) })
    child.once('error', error => {
      clearTimeout(timer)
      rejectPromise(error)
    })
    child.once('close', code => {
      clearTimeout(timer)
      if (code !== 0) {
        const detail = stderr.trim() === '' ? '' : `: ${stderr.trim().slice(0, 500)}`
        rejectPromise(new Error(`curl exited with code ${String(code)}${detail}`))
        return
      }
      const newline = stdout.lastIndexOf(lineFeed)
      const status = newline < 0 ? Number.NaN : Number(stdout.slice(newline + 1).trim())
      if (!Number.isInteger(status) || status < 100 || status > 599) {
        rejectPromise(new Error('curl returned no valid HTTP status'))
        return
      }
      resolvePromise({ status, text: newline < 0 ? '' : stdout.slice(0, newline) })
    })
    child.stdin.once('error', error => {
      clearTimeout(timer)
      rejectPromise(error)
    })
    child.stdin.end(config)
  })
}

/** Production POST: native HTTPS first, curl fallback, combined diagnostics. */
export async function postJsonToDingTalkWebhook(
  url: string,
  body: string,
  timeoutMs: number,
): Promise<DingTalkWebhookResponse> {
  try {
    return await postJsonWithNode(url, body, timeoutMs)
  } catch (nodeError) {
    try {
      return await postJsonWithCurl(url, body, timeoutMs)
    } catch (curlError) {
      throw new Error(
        `node=${describeDingTalkNetworkError(nodeError)}; curl=${describeDingTalkNetworkError(curlError)}`,
        { cause: nodeError },
      )
    }
  }
}
