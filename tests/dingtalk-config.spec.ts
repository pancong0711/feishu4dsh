import { describe, expect, it } from 'vitest'
import { join } from 'node:path'
import {
  defaultDingTalkCursorFile,
  DingTalkConfigError,
  loadDingTalkGatewayConfig,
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
  })
})
