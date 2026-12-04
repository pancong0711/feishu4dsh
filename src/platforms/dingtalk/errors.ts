/**
 * Stable DingTalk connector errors.
 *
 * Transport and render failures carry codes that survive status reporting and
 * SHE/DSH error handling. Messages must never include sessionWebhook values.
 * @module feishu4dsh/platforms/dingtalk/errors
 */

export class DingTalkTransportError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable = false,
    readonly httpStatus?: number,
  ) {
    super(message)
    this.name = 'DingTalkTransportError'
  }
}
