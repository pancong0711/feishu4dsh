import { describe, expect, it } from 'vitest'
import { join } from 'node:path'
import {
  DEFAULT_DINGTALK_CARD_MAX_CONTENT_CHARS,
  DEFAULT_DINGTALK_CARD_STREAM_INTERVAL_MS,
  DEFAULT_DINGTALK_CARD_TEMPLATE_ID,
  defaultDingTalkCursorFile,
  DingTalkConfigError,
  loadDingTalkGatewayConfig,
  safeDingTalkConfigSummary,
} from '../src/platforms/dingtalk/index.js'

describe('DingTalk connector config', () => {
  it('requires client credentials', () => {
    expect(() => loadDingTalkGatewayConfig({})).toThrow(DingTalkConfigError)
  })

  it('resolves SHE and DingTalk settings from environment', () => {
    const clientSecret = ['ding', 'secret'].join('-');
    const config = loadDingTalkGatewayConfig({
      HOME: '/tmp/dingtalk-home',
      XDG_RUNTIME_DIR: '/tmp/dingtalk-run',
      DINGTALK_CLIENT_ID: 'ding-client',
      DINGTALK_CLIENT_SECRET: clientSecret,
      DINGTALK_ROBOT_CODE: 'robot-1',
      DINGTALK_REQUIRE_MENTION: 'false',
      DINGTALK_ALLOWED_SENDER_IDS: 'staff-1, staff-2',
      DINGTALK_ALLOWED_CONVERSATION_IDS: 'cid-1',
      DINGTALK_HEALTH_PORT: '9092',
      DINGTALK4DSH_PROGRESS_MODE: 'compact',
      DINGTALK4DSH_PROGRESS_HISTORY_LIMIT: '25',
      DINGTALK4DSH_PROGRESS_THROTTLE_MS: '750',
      DINGTALK4DSH_PROGRESS_MAX_SUMMARIES: '8',
      DINGTALK4DSH_WORKER_TASK_DISPLAY: 'visible',
      DINGTALK4DSH_CARD_MODE: 'off',
      DINGTALK4DSH_CARD_TEMPLATE_ID: 'tpl-custom',
      DINGTALK4DSH_CARD_MAX_CONTENT_CHARS: '6000',
      DINGTALK4DSH_CARD_STREAM_INTERVAL_MS: '900',
      DINGTALK4DSH_TASK_STATE_DIR: '/tmp/dingtalk-tasks',
      DINGTALK4DSH_INBOUND_SPOOL_DIR: '/tmp/dingtalk-inbox',
      DINGTALK_SESSION_WEBHOOK_TTL_MS: '120000',
      DINGTALK4DSH_MAX_TEXT_CHARS: '2500',
      DINGTALK4DSH_SEND_MAX_ATTEMPTS: '4',
      DINGTALK4DSH_SEND_RETRY_BASE_MS: '50',
      DINGTALK4DSH_SEND_MIN_INTERVAL_MS: '25',
      DINGTALK_ALLOWED_WEBHOOK_HOSTS: 'oapi.dingtalk.com,api.dingtalk.com',
      DINGTALK_ALLOWED_DOWNLOAD_HOSTS: 'dingtalk.com,aliyuncs.com',
      DINGTALK4DSH_MAX_INBOUND_ATTACHMENT_BYTES: '123456',
      DINGTALK4DSH_MAX_INBOUND_ATTACHMENT_TOTAL_BYTES: '234567',
      DINGTALK4DSH_MAX_INBOUND_ATTACHMENTS: '6',
      SHE_TIMEOUT_MS: '12000',
    })
    expect(config).toMatchObject({
      connector: 'dingtalk4dsh',
      dingtalk: {
        clientId: 'ding-client',
        clientSecret,
        robotCode: 'robot-1',
        requireMention: false,
        senderAllowlist: ['staff-1', 'staff-2'],
        conversationAllowlist: ['cid-1'],
        healthPort: 9092,
      },
      she: {
        enabled: true,
        socketPath: '/tmp/dingtalk-run/she/control.sock',
        tokenFile: '/tmp/dingtalk-home/.config/she/token',
        timeoutMs: 12000,
      },
      cursorFile: join('/tmp/dingtalk-home', '.local', 'state', 'dingtalk4dsh', 'she-events.cursor'),
      taskStateDir: '/tmp/dingtalk-tasks',
      inboundSpoolDir: '/tmp/dingtalk-inbox',
      webhookTtlMs: 120000,
      maxTextChars: 2500,
      sendMaxAttempts: 4,
      sendRetryBaseMs: 50,
      sendMinIntervalMs: 25,
      allowedWebhookHosts: ['oapi.dingtalk.com', 'api.dingtalk.com'],
      allowedDownloadHosts: ['dingtalk.com', 'aliyuncs.com'],
      inboundAttachments: {
        maxBytes: 123456,
        maxTotalBytes: 234567,
        maxCount: 6,
      },
      progressMode: 'compact',
      progressHistoryLimit: 25,
      progressThrottleMs: 750,
      progressMaxSummaries: 8,
      workerTaskDisplay: 'visible',
      cardMode: 'off',
      cardTemplateId: 'tpl-custom',
      cardMaxContentChars: 6000,
      cardStreamIntervalMs: 900,
    })
  })

  it('rejects invalid booleans and uses the XDG state directory', () => {
    expect(() => loadDingTalkGatewayConfig({
      DINGTALK_CLIENT_ID: 'id',
      DINGTALK_CLIENT_SECRET: 'secret',
      DINGTALK_REQUIRE_MENTION: 'sometimes',
    })).toThrow(/boolean/)
    expect(defaultDingTalkCursorFile({ XDG_STATE_HOME: '/tmp/state' }))
      .toBe('/tmp/state/dingtalk4dsh/she-events.cursor')
    expect(() => loadDingTalkGatewayConfig({
      DINGTALK_CLIENT_ID: 'id',
      DINGTALK_CLIENT_SECRET: 'secret',
      DINGTALK4DSH_PROGRESS_MODE: 'loud',
    })).toThrow(/PROGRESS_MODE/)
    expect(() => loadDingTalkGatewayConfig({
      DINGTALK_CLIENT_ID: 'id',
      DINGTALK_CLIENT_SECRET: 'secret',
      DINGTALK4DSH_WORKER_TASK_DISPLAY: 'all',
    })).toThrow(/WORKER_TASK_DISPLAY/)
    expect(() => loadDingTalkGatewayConfig({
      DINGTALK_CLIENT_ID: 'id',
      DINGTALK_CLIENT_SECRET: 'secret',
      DINGTALK4DSH_TASK_STATE_DIR: 'relative',
    })).toThrow(/TASK_STATE_DIR/)
    expect(() => loadDingTalkGatewayConfig({
      DINGTALK_CLIENT_ID: 'id',
      DINGTALK_CLIENT_SECRET: 'secret',
      DINGTALK4DSH_MAX_INBOUND_ATTACHMENTS: '0',
    })).toThrow(/DINGTALK4DSH_MAX_INBOUND_ATTACHMENTS must be an integer >= 1/)
    expect(() => loadDingTalkGatewayConfig({
      DINGTALK_CLIENT_ID: 'id',
      DINGTALK_CLIENT_SECRET: 'secret',
      DINGTALK4DSH_CARD_MODE: 'always',
    })).toThrow(/CARD_MODE/)
    expect(() => loadDingTalkGatewayConfig({
      DINGTALK_CLIENT_ID: 'id',
      DINGTALK_CLIENT_SECRET: 'secret',
      DINGTALK4DSH_CARD_MAX_CONTENT_CHARS: '50',
    })).toThrow(/CARD_MAX_CONTENT_CHARS/)
    expect(() => loadDingTalkGatewayConfig({
      DINGTALK_CLIENT_ID: 'id',
      DINGTALK_CLIENT_SECRET: 'secret',
      DINGTALK4DSH_PROGRESS_MAX_SUMMARIES: '0',
    })).toThrow(/PROGRESS_MAX_SUMMARIES/)
  })

  it('summarizes inbound attachment limits with shared defaults and no secrets', () => {
    const config = loadDingTalkGatewayConfig({
      DINGTALK_CLIENT_ID: 'ding-client',
      DINGTALK_CLIENT_SECRET: ['ding', 'secret'].join('-'),
    })
    const summary = safeDingTalkConfigSummary(config)
    expect(summary.inboundAttachments).toEqual({
      maxBytes: 10 * 1024 * 1024,
      maxTotalBytes: 20 * 1024 * 1024,
      maxCount: 10,
    })
    expect(JSON.stringify(summary)).not.toContain('ding-secret')
    expect(summary).toMatchObject({
      progressThrottleMs: 2_000,
      progressMaxSummaries: 6,
      cardMode: 'auto',
      cardTemplateId: DEFAULT_DINGTALK_CARD_TEMPLATE_ID,
      cardMaxContentChars: DEFAULT_DINGTALK_CARD_MAX_CONTENT_CHARS,
      cardStreamIntervalMs: DEFAULT_DINGTALK_CARD_STREAM_INTERVAL_MS,
    })
  })
})
