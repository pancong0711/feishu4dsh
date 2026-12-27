import { describe, expect, it } from 'vitest'
import {
  loadSheGatewayConfig,
  safeGatewayConfigSummary,
  SheGatewayConfigError,
} from '../src/gateway/config.js'

const base = {
  FEISHU_APP_ID: 'cli_test',
  FEISHU_APP_SECRET: 'secret',
  SHE_CONTROL_SOCKET: '/run/user/1000/she/control.sock',
  SHE_TOKEN_FILE: '/home/demo/.config/she/token',
  SHE_CURSOR_FILE: '/home/demo/.local/state/feishu4dsh/she-events.cursor',
  LANG: 'zh_CN.UTF-8',
}

describe('standalone SHE gateway config', () => {
  it('loads one SHE backend from the environment', () => {
    const config = loadSheGatewayConfig({
      ...base,
      FEISHU_REQUIRE_MENTION: '0',
      FEISHU_ALLOWED_OPEN_IDS: 'ou_a, ou_b',
      FEISHU_ALLOWED_CHAT_IDS: 'oc_a',
      FEISHU_APPROVERS: 'ou_admin',
      SHE_APPROVAL_ACTOR_SECRET_FILE: '/home/demo/.config/she/approval-actor.secret',
      FEISHU4DSH_HEALTH_PORT: '9090',
      FEISHU4DSH_MAX_SEND_FILE_BYTES: '1234',
      FEISHU4DSH_MAX_INBOUND_ATTACHMENT_BYTES: '12345',
      FEISHU4DSH_MAX_INBOUND_ATTACHMENT_TOTAL_BYTES: '23456',
      FEISHU4DSH_MAX_INBOUND_ATTACHMENTS: '7',
      FEISHU4DSH_PROGRESS_MODE: 'compact',
      FEISHU4DSH_PROGRESS_HISTORY_LIMIT: '20',
      FEISHU4DSH_PROGRESS_THROTTLE_MS: '750',
      FEISHU4DSH_WORKER_TASK_DISPLAY: 'visible',
    })
    expect(config).toMatchObject({
      backend: 'she',
      feishu: {
        appId: 'cli_test',
        requireMention: false,
        senderAllowlist: ['ou_a', 'ou_b'],
        groupAllowlist: ['oc_a'],
        approvers: ['ou_admin'],
        locale: 'zh-CN',
        maxSendFileBytes: 1234,
      },
      she: {
        enabled: true,
        socketPath: '/run/user/1000/she/control.sock',
        approvalActorSecretFile: '/home/demo/.config/she/approval-actor.secret',
      },
      healthPort: 9090,
      taskStateDir: '/home/demo/.local/state/feishu4dsh/tasks',
      progressMode: 'compact',
      progressHistoryLimit: 20,
      progressThrottleMs: 750,
      workerTaskDisplay: 'visible',
      inboundAttachments: {
        maxBytes: 12345,
        maxTotalBytes: 23456,
        maxCount: 7,
      },
    })
  })

  it('defaults inbound attachment limits to SHE-aligned values and reports them safely', () => {
    const config = loadSheGatewayConfig(base)
    expect(config.inboundAttachments).toEqual({
      maxBytes: 10 * 1024 * 1024,
      maxTotalBytes: 20 * 1024 * 1024,
      maxCount: 10,
    })
    const summary = safeGatewayConfigSummary(config)
    expect(summary.inboundAttachments).toEqual({
      maxBytes: 10 * 1024 * 1024,
      maxTotalBytes: 20 * 1024 * 1024,
      maxCount: 10,
    })
    expect(JSON.stringify(summary)).not.toContain('secret')
  })

  it('refuses the dsh backend in the standalone binary', () => {
    expect(() => loadSheGatewayConfig({ ...base, FEISHU4DSH_BACKEND: 'dsh' }))
      .toThrow(SheGatewayConfigError)
  })

  it('requires Feishu credentials and validates numeric bounds', () => {
    expect(() => loadSheGatewayConfig({})).toThrow('FEISHU_APP_ID and FEISHU_APP_SECRET are required')
    expect(() => loadSheGatewayConfig({ ...base, FEISHU4DSH_MAX_SEND_FILE_BYTES: '0' }))
      .toThrow('FEISHU4DSH_MAX_SEND_FILE_BYTES must be an integer >= 1')
    expect(() => loadSheGatewayConfig({ ...base, FEISHU4DSH_MAX_INBOUND_ATTACHMENT_BYTES: '0' }))
      .toThrow('FEISHU4DSH_MAX_INBOUND_ATTACHMENT_BYTES must be an integer >= 1')
    expect(() => loadSheGatewayConfig({ ...base, FEISHU4DSH_MAX_INBOUND_ATTACHMENT_TOTAL_BYTES: '1.5' }))
      .toThrow('FEISHU4DSH_MAX_INBOUND_ATTACHMENT_TOTAL_BYTES must be an integer >= 1')
    expect(() => loadSheGatewayConfig({ ...base, FEISHU4DSH_MAX_INBOUND_ATTACHMENTS: 'ten' }))
      .toThrow('FEISHU4DSH_MAX_INBOUND_ATTACHMENTS must be an integer >= 1')
    expect(() => loadSheGatewayConfig({ ...base, FEISHU4DSH_PROGRESS_MODE: 'loud' }))
      .toThrow('FEISHU4DSH_PROGRESS_MODE must be collapse, compact or verbose')
    expect(() => loadSheGatewayConfig({ ...base, FEISHU4DSH_WORKER_TASK_DISPLAY: 'all' }))
      .toThrow('FEISHU4DSH_WORKER_TASK_DISPLAY must be summary-only or visible')
    expect(() => loadSheGatewayConfig({ ...base, FEISHU4DSH_TASK_STATE_DIR: 'relative/path' }))
      .toThrow('FEISHU4DSH_TASK_STATE_DIR must be an absolute path')
    expect(() => loadSheGatewayConfig({ ...base, SHE_APPROVAL_ACTOR_SECRET_FILE: 'relative/secret' }))
      .toThrow('she.approvalActorSecretFile must be an absolute path')
  })
})
