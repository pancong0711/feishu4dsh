import { describe, expect, it } from 'vitest'
import { resolveAuthorization } from '../src/acl.js'
import { resolveConfig } from '../src/config.js'
import { DingTalkDshPort } from '../src/platforms/dingtalk/dsh-port.js'
import { createDshChannelPort } from '../src/runtime.js'

describe('DSH channel selection', () => {
  it('keeps Feishu as the default channel', () => {
    expect(resolveConfig({ appId: 'a', appSecret: 'b' }).channel).toBe('feishu')
  })

  it('builds a DingTalk port when channel=dingtalk', () => {
    const clientSecret = ['client', 'secret'].join('-');
    const config = resolveConfig({
      channel: 'dingtalk',
      connectorId: 'dingtalk-owner',
      dingtalkClientId: 'client-id',
      dingtalkClientSecret: clientSecret,
    })
    const port = createDshChannelPort(config, resolveAuthorization(config), () => undefined, '')
    expect(port).toBeInstanceOf(DingTalkDshPort)
    expect(port.botIdentity).toMatchObject({ openId: 'dingtalk:dingtalk-owner' })
  })
})
