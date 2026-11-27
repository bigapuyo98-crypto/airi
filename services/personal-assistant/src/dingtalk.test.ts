import { afterEach, describe, expect, it, vi } from 'vitest'

import { createApp } from './app'
import { handleRobotMessage } from './dingtalk'

const key = 'test-alice-key-not-for-use'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function event({ sessionWebhook = 'https://oapi.dingtalk.com/robot/sendBySession?session=test', sessionWebhookExpiredTime = Number.MAX_SAFE_INTEGER } = {}) {
  return JSON.stringify({ senderCorpId: 'corp-a', senderStaffId: 'staff-a', conversationType: '1', msgtype: 'text', msgId: 'ding-one', text: { content: '你好' }, sessionWebhook, sessionWebhookExpiredTime })
}

function fixture() {
  return createApp({ dbPath: ':memory:', persona: '测试角色', principals: [{ id: 'alice', key, dingtalk: { corpId: 'corp-a', staffId: 'staff-a' } }], generate: async () => '收到' })
}

describe('dingTalk Stream adapter', () => {
  it('acknowledges a persisted message before replying exactly once', async () => {
    const assistant = fixture()
    try {
      const ack = vi.fn()
      const deliver = vi.fn(async (_url: URL, _init: RequestInit) => {
        expect(ack).toHaveBeenCalled()
        return Response.json({ errcode: 0 })
      })
      vi.stubGlobal('fetch', deliver)
      const handle = () => handleRobotMessage(event(), ack, assistant.acceptDingTalk)
      await Promise.all([handle(), handle()])
      expect(ack).toHaveBeenCalledTimes(2)
      expect(deliver).toHaveBeenCalledTimes(1)
      expect(deliver.mock.lastCall?.[1]).toMatchObject({ method: 'POST', redirect: 'error', body: JSON.stringify({ msgtype: 'text', text: { content: '收到' } }) })
      const body = await assistant.app.request('/airi/assistant/api/turns', { headers: { Authorization: `Bearer ${key}` } })
      expect((await body.json()).turns).toMatchObject([{ delivery: 'sent' }])
    }
    finally {
      assistant.close()
    }
  })

  it('discards untrusted or expired destinations without accepting the turn', async () => {
    const accept = vi.fn()
    const ack = vi.fn()
    await handleRobotMessage(event({ sessionWebhook: 'https://example.com/robot/sendBySession' }), ack, accept)
    await handleRobotMessage(event({ sessionWebhookExpiredTime: 0 }), ack, accept)
    expect(accept).not.toHaveBeenCalled()
    expect(ack).toHaveBeenCalledTimes(2)
  })

  it('records a nonzero DingTalk result as uncertain without retrying delivery', async () => {
    const assistant = fixture()
    try {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const deliver = vi.fn(async () => Response.json({ errcode: 40001 }))
      vi.stubGlobal('fetch', deliver)
      const handle = () => handleRobotMessage(event(), () => {}, assistant.acceptDingTalk)
      await handle()
      await handle()
      expect(deliver).toHaveBeenCalledTimes(1)
      const body = await assistant.app.request('/airi/assistant/api/turns', { headers: { Authorization: `Bearer ${key}` } })
      expect((await body.json()).turns).toMatchObject([{ status: 'done', delivery: 'unknown' }])
    }
    finally {
      assistant.close()
    }
  })
})
