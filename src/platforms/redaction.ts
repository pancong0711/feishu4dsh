/**
 * Defensive redaction for connector diagnostics.
 *
 * Status payloads and fatal logs must never expose platform/SHE credentials
 * even if an SDK includes one in an exception message. This module only handles
 * values; it is not a substitute for keeping secrets out of structured fields.
 * @module feishu4dsh/platforms/redaction
 */

const SECRET_ENV_KEYS = [
  'FEISHU_APP_SECRET',
  'FEISHU_VERIFICATION_TOKEN',
  'FEISHU_ENCRYPT_KEY',
  'DINGTALK_CLIENT_SECRET',
  'SHE_TOKEN',
] as const

/** Collect known secret values from a resolved environment without logging it. */
export function secretValuesOf(env: Record<string, string | undefined>): string[] {
  return SECRET_ENV_KEYS
    .map(key => env[key]?.trim() ?? '')
    .filter(value => value !== '')
}

export function redactText(text: string, secrets: readonly string[]): string {
  let result = text
  for (const secret of secrets) {
    if (secret === '') continue
    result = result.split(secret).join('[REDACTED]')
  }
  return result
}

/** Recursively redact strings in a JSON-compatible status payload. */
export function redactJsonValue(value: unknown, secrets: readonly string[]): unknown {
  if (typeof value === 'string') return redactText(value, secrets)
  if (Array.isArray(value)) return value.map(item => redactJsonValue(item, secrets))
  if (typeof value === 'object' && value !== null) {
    const result: Record<string, unknown> = {}
    for (const [key, child] of Object.entries(value)) result[key] = redactJsonValue(child, secrets)
    return result
  }
  return value
}
