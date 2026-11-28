import type { KnowledgeStage } from './knowledge-contract'

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { createApp } from './app'
import { handleRobotMessage, makeDingTalkStickerResolver } from './dingtalk'

const key = 'test-alice-key-not-for-use'
const sticker = { id: '002', label: '开心]\n(挥手)', file: '002.gif' }
const credentials = { clientId: 'fixture-app', clientSecret: 'fixture-secret' }

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function event({ sessionWebhook = 'https://oapi.dingtalk.com/robot/sendBySession?session=test', sessionWebhookExpiredTime = Number.MAX_SAFE_INTEGER } = {}) {
  return JSON.stringify({ senderCorpId: 'corp-a', senderStaffId: 'staff-a', conversationType: '1', msgtype: 'text', msgId: 'ding-one', text: { content: '你好' }, sessionWebhook, sessionWebhookExpiredTime })
}

function fixture(withSticker = false, reply: string | Promise<string> = '收到') {
  return createApp({
    dbPath: ':memory:',
    persona: '测试角色',
    principals: [{ id: 'alice', key, dingtalk: { corpId: 'corp-a', staffId: 'staff-a' } }],
    generate: async () => {
      const text = await reply
      return withSticker ? `${text} [表情:002]` : text
    },
    stickers: [sticker],
  })
}

function stagedFixture() {
  const answer = Promise.withResolvers<string>()
  const assistant = fixture(false, answer.promise)
  let notify: ((stage: KnowledgeStage) => void) | undefined
  const accept: typeof assistant.acceptDingTalk = (input, onProgress) => {
    const turn = assistant.acceptDingTalk(input, onProgress)
    if (turn?.fresh)
      notify = onProgress
    return turn
  }
  return { ...assistant, answer, accept, progress: (stage: KnowledgeStage) => notify?.(stage) }
}

function useProgressTimers() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  const start = Date.now()
  vi.spyOn(performance, 'now').mockImplementation(() => Date.now() - start)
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

  it('04: sends one progress notice after eight seconds without archiving it or repeating it for duplicates', async () => {
    useProgressTimers()
    const answer = Promise.withResolvers<string>()
    const assistant = fixture(false, answer.promise)
    const deliver = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ errcode: 0 }))
    vi.stubGlobal('fetch', deliver)
    const ack = vi.fn()
    const job = handleRobotMessage(event(), ack, assistant.acceptDingTalk)
    try {
      await handleRobotMessage(event(), ack, assistant.acceptDingTalk)
      await vi.advanceTimersByTimeAsync(7_999)
      expect(deliver).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(deliver).toHaveBeenCalledTimes(1)
      expect(deliver.mock.calls[0][1]?.body).toBe(JSON.stringify({ msgtype: 'text', text: { content: '我在呢，这句让我再想一想。' } }))
      expect(ack).toHaveBeenCalledTimes(2)
      const pending = await assistant.app.request('/airi/assistant/api/turns', { headers: { Authorization: `Bearer ${key}` } })
      expect((await pending.json()).turns).toMatchObject([{ id: 'ding-one', text: '你好', answer: null, status: 'pending', delivery: 'pending' }])
      await vi.advanceTimersByTimeAsync(16_000)
      expect(deliver).toHaveBeenCalledTimes(1)

      answer.resolve('最终回复')
      await job
      expect(deliver).toHaveBeenCalledTimes(2)
      expect(deliver.mock.calls[1][1]?.body).toBe(JSON.stringify({ msgtype: 'text', text: { content: '最终回复' } }))
      const finished = await assistant.app.request('/airi/assistant/api/turns', { headers: { Authorization: `Bearer ${key}` } })
      expect((await finished.json()).turns).toMatchObject([{ answer: '最终回复', status: 'done', delivery: 'sent' }])
      expect(vi.getTimerCount()).toBe(0)
    }
    finally {
      answer.resolve('最终回复')
      await job
      assistant.close()
    }
  })

  it('04: coalesces early stages and never replays skipped notices', async () => {
    useProgressTimers()
    const f = stagedFixture()
    const deliveries: { at: number, content: string }[] = []
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      deliveries.push({ at: Date.now(), content: JSON.parse(String(init?.body)).text.content })
      return Response.json({ errcode: 0 })
    }))
    const start = Date.now()
    const job = handleRobotMessage(event(), () => {}, f.accept)
    try {
      f.progress('searching')
      f.progress('reviewing')
      f.progress('summarizing')
      expect(vi.getTimerCount()).toBe(1)
      await vi.advanceTimersByTimeAsync(7_999)
      expect(deliveries).toEqual([])
      await vi.advanceTimersByTimeAsync(1)
      expect(deliveries).toEqual([{ at: start + 8_000, content: '有能用的资料了，我理一理，挑要紧的跟你说。' }])
      await vi.advanceTimersByTimeAsync(24_000)
      expect(deliveries).toHaveLength(1)
      f.answer.resolve('最后的回答')
      await job
      expect(deliveries.map(item => item.content)).toEqual([
        '有能用的资料了，我理一理，挑要紧的跟你说。',
        '最后的回答',
      ])
      expect(vi.getTimerCount()).toBe(0)
    }
    finally {
      f.answer.resolve('最后的回答')
      await job
      f.close()
    }
  })

  it('04: includes a default waiting notice in the three-attempt budget and uses a fresh signal each time', async () => {
    useProgressTimers()
    const f = stagedFixture()
    const signals: AbortSignal[] = []
    const deliver = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      const signal = init?.signal
      expect(signal?.aborted).toBe(false)
      signals.push(signal!)
      return Response.json({ errcode: 0 })
    })
    vi.stubGlobal('fetch', deliver)
    const job = handleRobotMessage(event(), () => {}, f.accept)
    try {
      await vi.advanceTimersByTimeAsync(8_000)
      f.progress('searching')
      await vi.advanceTimersByTimeAsync(8_000)
      f.progress('reviewing')
      await vi.advanceTimersByTimeAsync(8_000)
      f.progress('summarizing')
      await vi.advanceTimersByTimeAsync(8_000)
      expect(deliver.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).text.content)).toEqual([
        '我在呢，这句让我再想一想。',
        '我去翻翻资料，这事可不能光凭印象说。',
        '翻到一些内容了，我再对对出处，别让它糊弄了。',
      ])
      expect(new Set(signals).size).toBe(3)
      f.answer.resolve('最后的回答')
      await job
      expect(deliver).toHaveBeenCalledTimes(4)
      expect(vi.getTimerCount()).toBe(0)
    }
    finally {
      f.answer.resolve('最后的回答')
      await job
      f.close()
    }
  })

  it('04: follows two search rounds while deduplicating stages and spacing notices', async () => {
    useProgressTimers()
    const f = stagedFixture()
    const deliver = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ errcode: 0 }))
    vi.stubGlobal('fetch', deliver)
    const job = handleRobotMessage(event(), () => {}, f.accept)
    try {
      f.progress('searching')
      await vi.advanceTimersByTimeAsync(8_000)
      f.progress('reviewing')
      f.progress('searching')
      await vi.advanceTimersByTimeAsync(8_000)
      expect(deliver).toHaveBeenCalledOnce()
      f.progress('reviewing')
      await vi.advanceTimersByTimeAsync(0)
      expect(deliver).toHaveBeenCalledTimes(2)
      f.progress('summarizing')
      await vi.advanceTimersByTimeAsync(7_999)
      expect(deliver).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(1)
      expect(deliver.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).text.content)).toEqual([
        '我去翻翻资料，这事可不能光凭印象说。',
        '翻到一些内容了，我再对对出处，别让它糊弄了。',
        '有能用的资料了，我理一理，挑要紧的跟你说。',
      ])
      f.answer.resolve('最后的回答')
      await job
      expect(deliver).toHaveBeenCalledTimes(4)
      expect(vi.getTimerCount()).toBe(0)
    }
    finally {
      f.answer.resolve('最后的回答')
      await job
      f.close()
    }
  })

  it.each([0, 7_999])('04: skips progress when the answer completes after %i ms', async (delay) => {
    useProgressTimers()
    const assistant = stagedFixture()
    const deliver = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ errcode: 0 }))
    vi.stubGlobal('fetch', deliver)
    const job = handleRobotMessage(event(), () => {}, assistant.accept)
    try {
      assistant.progress('searching')
      assistant.progress('reviewing')
      assistant.progress('summarizing')
      await vi.advanceTimersByTimeAsync(delay)
      assistant.answer.resolve('快速回复')
      await job
      await vi.advanceTimersByTimeAsync(16_000)
      expect(deliver).toHaveBeenCalledTimes(1)
      expect(deliver.mock.calls[0][1]?.body).toBe(JSON.stringify({ msgtype: 'text', text: { content: '快速回复' } }))
      expect(vi.getTimerCount()).toBe(0)
    }
    finally {
      assistant.answer.resolve('快速回复')
      await job
      assistant.close()
    }
  })

  it('04: never starts progress after final delivery has started', async () => {
    useProgressTimers()
    const response = Promise.withResolvers<Response>()
    const assistant = stagedFixture()
    const deliver = vi.fn<typeof fetch>().mockReturnValue(response.promise)
    vi.stubGlobal('fetch', deliver)
    const job = handleRobotMessage(event(), () => {}, assistant.accept)
    try {
      assistant.answer.resolve('收到')
      await vi.advanceTimersByTimeAsync(0)
      expect(deliver).toHaveBeenCalledTimes(1)
      expect(deliver.mock.calls[0][1]?.body).toBe(JSON.stringify({ msgtype: 'text', text: { content: '收到' } }))
      assistant.progress('searching')
      await vi.advanceTimersByTimeAsync(16_000)
      expect(deliver).toHaveBeenCalledTimes(1)
      response.resolve(Response.json({ errcode: 0 }))
      await job
      expect(vi.getTimerCount()).toBe(0)
    }
    finally {
      assistant.answer.resolve('收到')
      response.resolve(Response.json({ errcode: 0 }))
      await job
      assistant.close()
    }
  })

  it('04: never sends progress or an answer to an unbound identity', async () => {
    useProgressTimers()
    const assistant = fixture()
    const deliver = vi.fn<typeof fetch>()
    vi.stubGlobal('fetch', deliver)
    try {
      const unauthorized = JSON.stringify({ ...JSON.parse(event()), senderStaffId: 'unbound-staff' })
      const ack = vi.fn()
      await handleRobotMessage(unauthorized, ack, assistant.acceptDingTalk)
      await vi.advanceTimersByTimeAsync(16_000)
      expect(ack).toHaveBeenCalledOnce()
      expect(deliver).not.toHaveBeenCalled()
      const response = await assistant.app.request('/airi/assistant/api/turns', { headers: { Authorization: `Bearer ${key}` } })
      expect((await response.json()).turns).toEqual([])
      expect(vi.getTimerCount()).toBe(0)
    }
    finally {
      assistant.close()
    }
  })

  it.each(['network error', 'HTTP 400', 'HTTP 408'])('04: still delivers the final answer after progress returns %s without retrying it', async (failure) => {
    useProgressTimers()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const answer = Promise.withResolvers<string>()
    const assistant = fixture(false, answer.promise)
    const deliver = vi.fn<typeof fetch>().mockImplementationOnce(async () => {
      if (failure === 'network error')
        throw new TypeError('fixture progress failure')
      return new Response('fixture rejection', { status: failure === 'HTTP 400' ? 400 : 408 })
    }).mockImplementation(async () => Response.json({ errcode: 0 }))
    vi.stubGlobal('fetch', deliver)
    const job = handleRobotMessage(event(), () => {}, assistant.acceptDingTalk)
    try {
      await vi.advanceTimersByTimeAsync(8_000)
      expect(deliver).toHaveBeenCalledTimes(1)
      answer.resolve('最终回复')
      await job
      await vi.advanceTimersByTimeAsync(16_000)
      expect(deliver).toHaveBeenCalledTimes(2)
      expect(deliver.mock.calls[1][1]?.body).toBe(JSON.stringify({ msgtype: 'text', text: { content: '最终回复' } }))
      const response = await assistant.app.request('/airi/assistant/api/turns', { headers: { Authorization: `Bearer ${key}` } })
      expect((await response.json()).turns).toMatchObject([{ answer: '最终回复', delivery: 'sent' }])
      expect(vi.getTimerCount()).toBe(0)
    }
    finally {
      answer.resolve('最终回复')
      await job
      assistant.close()
    }
  })

  it('04: counts failed stage attempts without retrying them and still allows another real stage', async () => {
    useProgressTimers()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const f = stagedFixture()
    const deliver = vi.fn<typeof fetch>()
      .mockRejectedValueOnce(new TypeError('fixture progress failure'))
      .mockImplementation(async () => Response.json({ errcode: 0 }))
    vi.stubGlobal('fetch', deliver)
    const job = handleRobotMessage(event(), () => {}, f.accept)
    try {
      f.progress('searching')
      await vi.advanceTimersByTimeAsync(8_000)
      f.progress('searching')
      await vi.advanceTimersByTimeAsync(8_000)
      expect(deliver).toHaveBeenCalledOnce()
      f.progress('summarizing')
      await vi.advanceTimersByTimeAsync(0)
      expect(deliver).toHaveBeenCalledTimes(2)
      expect(deliver.mock.calls[1][1]?.body).toContain('有能用的资料了')
      f.answer.resolve('最后的回答')
      await job
      expect(deliver).toHaveBeenCalledTimes(3)
      expect(vi.getTimerCount()).toBe(0)
    }
    finally {
      f.answer.resolve('最后的回答')
      await job
      f.close()
    }
  })

  it.each([8_500, 12_000])('04: cancels an unresponsive progress request before the final answer is ready at %i ms', async (readyAt) => {
    useProgressTimers()
    const answer = Promise.withResolvers<string>()
    const progressResponse = Promise.withResolvers<Response>()
    const assistant = fixture(false, answer.promise)
    let progressSignal: AbortSignal | null | undefined
    const deliver = vi.fn<typeof fetch>().mockImplementationOnce((_url, init) => {
      progressSignal = init?.signal
      return progressResponse.promise
    }).mockImplementation(async () => {
      expect(progressSignal?.aborted).toBe(true)
      return Response.json({ errcode: 0 })
    })
    vi.stubGlobal('fetch', deliver)
    const job = handleRobotMessage(event(), () => {}, assistant.acceptDingTalk)
    try {
      await vi.advanceTimersByTimeAsync(8_000)
      expect(deliver).toHaveBeenCalledTimes(1)
      expect(progressSignal?.aborted).toBe(false)
      if (readyAt > 10_000) {
        await vi.advanceTimersByTimeAsync(1_999)
        expect(progressSignal?.aborted).toBe(false)
        await vi.advanceTimersByTimeAsync(1)
        expect(progressSignal?.aborted).toBe(true)
        expect(vi.getTimerCount()).toBe(0)
        await vi.advanceTimersByTimeAsync(readyAt - 10_000)
      }
      else {
        await vi.advanceTimersByTimeAsync(readyAt - 8_000)
      }
      answer.resolve('最终回复')
      await job
      expect(deliver).toHaveBeenCalledTimes(2)
      expect(deliver.mock.calls[1][1]?.body).toBe(JSON.stringify({ msgtype: 'text', text: { content: '最终回复' } }))
      expect(progressSignal?.aborted).toBe(true)
      expect(vi.getTimerCount()).toBe(0)
      const response = await assistant.app.request('/airi/assistant/api/turns', { headers: { Authorization: `Bearer ${key}` } })
      expect((await response.json()).turns).toMatchObject([{ delivery: 'sent' }])
    }
    finally {
      answer.resolve('最终回复')
      progressResponse.resolve(Response.json({ errcode: 0 }))
      await job
      assistant.close()
    }
  })

  it('discards untrusted or expired destinations without accepting the turn', async () => {
    useProgressTimers()
    const accept = vi.fn()
    const ack = vi.fn()
    const deliver = vi.fn<typeof fetch>()
    vi.stubGlobal('fetch', deliver)
    await handleRobotMessage(event({ sessionWebhook: 'https://example.com/robot/sendBySession' }), ack, accept)
    await handleRobotMessage(event({ sessionWebhookExpiredTime: 0 }), ack, accept)
    expect(accept).not.toHaveBeenCalled()
    expect(ack).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(16_000)
    expect(deliver).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([false, true])('04: starts no progress resources when acceptance fails with thrown=%s', async (thrown) => {
    useProgressTimers()
    const deliver = vi.fn<typeof fetch>()
    vi.stubGlobal('fetch', deliver)
    const accept: ReturnType<typeof createApp>['acceptDingTalk'] = (_input, onProgress) => {
      onProgress?.('searching')
      if (thrown)
        throw new Error('fixture acceptance failure')
      return undefined
    }
    const result = handleRobotMessage(event(), () => {}, accept)
    expect(vi.getTimerCount()).toBe(0)
    if (thrown)
      await expect(result).rejects.toThrow('fixture acceptance failure')
    else
      await result
    await vi.advanceTimersByTimeAsync(16_000)
    expect(deliver).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['@fixture-media-id', 'https://example.com/airi/assistant/stickers/002.gif'])('keeps markdown text readable and sanitizes the label for %s', async (ref) => {
    const answer = '1. 参数 (a_b & c)\n2. [链接](https://example.com/a_b)'
    const assistant = fixture(true, answer)
    try {
      const deliver = vi.fn(async (_url: URL, _init: RequestInit) => Response.json({ errcode: 0 }))
      vi.stubGlobal('fetch', deliver)
      const resolveStickerRef = vi.fn(async () => ref)
      await handleRobotMessage(event(), () => {}, assistant.acceptDingTalk, { resolveStickerRef })
      expect(resolveStickerRef).toHaveBeenCalledExactlyOnceWith({ id: sticker.id, label: sticker.label }, { signal: expect.any(AbortSignal) })
      expect(deliver.mock.lastCall?.[1].body).toBe(JSON.stringify({
        msgtype: 'markdown',
        markdown: { title: answer.slice(0, 60), text: `${answer.replace('\n', '  \n')}\n\n![开心 挥手](${ref})` },
      }))
      const body = await assistant.app.request('/airi/assistant/api/turns', { headers: { Authorization: `Bearer ${key}` } })
      expect((await body.json()).turns).toMatchObject([{ delivery: 'sent', sticker: { id: sticker.id, label: sticker.label } }])
    }
    finally {
      assistant.close()
    }
  })

  it.each(['```', '~~~~'])('keeps fenced code whitespace in markdown using %s', async (fence) => {
    const code = `${fence}text\r\n    alpha\t\r\n~~~\r\n  beta \r\n${fence}`
    const quoted = `> ${fence}text\r\n>   gamma\r\n> ${fence}`
    const answer = `第一行\n第二行\n${code}\n${quoted}\n第三行\n第四行`
    const assistant = fixture(true, answer)
    try {
      const deliver = vi.fn(async (_url: URL, _init: RequestInit) => Response.json({ errcode: 0 }))
      vi.stubGlobal('fetch', deliver)
      await handleRobotMessage(event(), () => {}, assistant.acceptDingTalk, { resolveStickerRef: async () => '@fixture-media-id' })
      expect(deliver.mock.lastCall?.[1].body).toBe(JSON.stringify({
        msgtype: 'markdown',
        markdown: { title: answer.slice(0, 60), text: `第一行  \n第二行  \n${code}\n${quoted}\n第三行  \n第四行\n\n![开心 挥手](@fixture-media-id)` },
      }))
    }
    finally {
      assistant.close()
    }
  })

  it.each([null, 'fixture-media-id', 'http://example.com/example.gif', 'bad) [link](https://example.com)'])('keeps a text reply when the sticker ref is %s', async (ref) => {
    const assistant = fixture(true)
    try {
      const deliver = vi.fn(async (_url: URL, _init: RequestInit) => Response.json({ errcode: 0 }))
      vi.stubGlobal('fetch', deliver)
      await handleRobotMessage(event(), () => {}, assistant.acceptDingTalk, { resolveStickerRef: async () => ref })
      expect(deliver.mock.lastCall?.[1].body).toBe(JSON.stringify({ msgtype: 'text', text: { content: '收到' } }))
    }
    finally {
      assistant.close()
    }
  })

  it.each(['business code', 'HTTP 400', 'business code in HTTP 503'])('retries a rejected markdown as text after %s', async (rejection) => {
    const assistant = fixture(true)
    try {
      const deliver = vi.fn(async (_url: URL, _init: RequestInit) => Response.json({ errcode: 0 }))
      deliver.mockResolvedValueOnce(rejection === 'HTTP 400'
        ? new Response('Bad Request', { status: 400 })
        : Response.json({ errcode: 40001 }, { status: rejection === 'business code' ? 200 : 503 }))
      vi.stubGlobal('fetch', deliver)
      await handleRobotMessage(event(), () => {}, assistant.acceptDingTalk, { resolveStickerRef: async () => '@fixture-media-id' })
      expect(deliver).toHaveBeenCalledTimes(2)
      expect(deliver.mock.calls[0][1].body).toContain('"msgtype":"markdown"')
      expect(deliver.mock.calls[1][1].body).toBe(JSON.stringify({ msgtype: 'text', text: { content: '收到' } }))
      const response = await assistant.app.request('/airi/assistant/api/turns', { headers: { Authorization: `Bearer ${key}` } })
      expect((await response.json()).turns).toMatchObject([{ delivery: 'sent' }])
    }
    finally {
      assistant.close()
    }
  })

  it.each(['timeout', 'network error', 'invalid JSON', 'missing errcode', 'HTTP 408', 'HTTP 503'])('does not retry markdown after %s', async (failure) => {
    const assistant = fixture(true)
    try {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const deliver = vi.fn(async (_url: URL, _init: RequestInit) => {
        if (failure === 'timeout')
          throw new DOMException('fixture timeout', 'TimeoutError')
        if (failure === 'network error')
          throw new TypeError('fixture connection lost')
        if (failure === 'missing errcode')
          return Response.json({ message: 'unknown' })
        if (failure === 'HTTP 408')
          return Response.json({ errcode: 40001 }, { status: 408 })
        return new Response('not JSON', { status: failure === 'HTTP 503' ? 503 : 200 })
      })
      vi.stubGlobal('fetch', deliver)
      await handleRobotMessage(event(), () => {}, assistant.acceptDingTalk, { resolveStickerRef: async () => '@fixture-media-id' })
      expect(deliver).toHaveBeenCalledTimes(1)
      expect(deliver.mock.calls[0][1].method).toBe('POST')
      expect(deliver.mock.calls[0][1].body).toContain('"msgtype":"markdown"')
      const response = await assistant.app.request('/airi/assistant/api/turns', { headers: { Authorization: `Bearer ${key}` } })
      expect((await response.json()).turns).toMatchObject([{ delivery: 'unknown' }])
    }
    finally {
      assistant.close()
    }
  })

  it('does not retry rejected markdown once the webhook expires', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const assistant = fixture(true)
    try {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const expiry = Date.now() + 17_000
      const deliver = vi.fn(async (_url: URL, _init: RequestInit) => {
        vi.setSystemTime(expiry)
        return Response.json({ errcode: 40001 })
      })
      vi.stubGlobal('fetch', deliver)
      await handleRobotMessage(event({ sessionWebhookExpiredTime: expiry }), () => {}, assistant.acceptDingTalk, { resolveStickerRef: async () => '@fixture-media-id' })
      expect(deliver).toHaveBeenCalledTimes(1)
      const response = await assistant.app.request('/airi/assistant/api/turns', { headers: { Authorization: `Bearer ${key}` } })
      expect((await response.json()).turns).toMatchObject([{ delivery: 'unknown' }])
    }
    finally {
      assistant.close()
    }
  })

  it('skips sticker resolution when only the text delivery budget is left', async () => {
    const assistant = fixture(true)
    try {
      const deliver = vi.fn(async (_url: URL, _init: RequestInit) => Response.json({ errcode: 0 }))
      vi.stubGlobal('fetch', deliver)
      const resolveStickerRef = vi.fn(async () => '@fixture-media-id')
      await handleRobotMessage(event({ sessionWebhookExpiredTime: Date.now() + 12_000 }), () => {}, assistant.acceptDingTalk, { resolveStickerRef })
      expect(resolveStickerRef).not.toHaveBeenCalled()
      expect(deliver.mock.lastCall?.[1].body).toBe(JSON.stringify({ msgtype: 'text', text: { content: '收到' } }))
    }
    finally {
      assistant.close()
    }
  })

  it.each([[14_000, 2_000, true], [30_000, 5_000, false]])('sends text after a %i ms webhook leaves %i ms for sticker resolution', async (remaining, budget, cooperative) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const assistant = fixture(true)
    try {
      const deliver = vi.fn(async (_url: URL, _init: RequestInit) => Response.json({ errcode: 0 }))
      vi.stubGlobal('fetch', deliver)
      const start = Date.now()
      let signal: AbortSignal | undefined
      const resolveStickerRef = vi.fn((_sticker, options?: { signal?: AbortSignal }) => new Promise<string>((resolve, reject) => {
        signal = options?.signal
        const timer = setTimeout(resolve, 5_001, '@fixture-media-id')
        if (cooperative) {
          signal?.addEventListener('abort', () => {
            clearTimeout(timer)
            reject(signal?.reason)
          }, { once: true })
        }
      }))
      const job = handleRobotMessage(event({ sessionWebhookExpiredTime: start + remaining }), () => {}, assistant.acceptDingTalk, { resolveStickerRef })
      await vi.advanceTimersByTimeAsync(budget - 1)
      expect(deliver).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      const abortedAtDeadline = signal?.aborted
      const replyAtDeadline = deliver.mock.lastCall?.[1].body
      await vi.advanceTimersByTimeAsync(5_001 - budget)
      await job
      expect(abortedAtDeadline).toBe(true)
      expect(replyAtDeadline).toBe(JSON.stringify({ msgtype: 'text', text: { content: '收到' } }))
      expect(deliver).toHaveBeenCalledTimes(1)
      const response = await assistant.app.request('/airi/assistant/api/turns', { headers: { Authorization: `Bearer ${key}` } })
      expect((await response.json()).turns).toMatchObject([{ delivery: 'sent' }])
    }
    finally {
      assistant.close()
    }
  })

  it('aborts a slow media upload at the sticker deadline and delivers text', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const assistant = fixture(true)
    const dir = mkdtempSync(join(tmpdir(), 'airi-dingtalk-sticker-test-'))
    try {
      writeFileSync(join(dir, sticker.file), 'GIF89a')
      const uploading = Promise.withResolvers<AbortSignal>()
      const deliver = vi.fn(async (url: URL, init: RequestInit) => {
        if (url.pathname === '/gettoken')
          return Response.json({ errcode: 0, access_token: 'fixture-token' })
        if (url.pathname !== '/media/upload')
          return Response.json({ errcode: 0 })
        const signal = init.signal
        if (!signal)
          throw new Error('Missing upload signal')
        uploading.resolve(signal)
        return new Promise<Response>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
      })
      vi.stubGlobal('fetch', deliver)
      const resolveStickerRef = makeDingTalkStickerResolver(credentials, dir, [sticker], 'https://example.com')
      const job = handleRobotMessage(event({ sessionWebhookExpiredTime: Date.now() + 14_000 }), () => {}, assistant.acceptDingTalk, { resolveStickerRef })
      const signal = await uploading.promise
      await vi.advanceTimersByTimeAsync(2_000)
      await job
      expect(signal.aborted).toBe(true)
      expect(deliver).toHaveBeenCalledTimes(3)
      expect(deliver.mock.lastCall?.[1].body).toBe(JSON.stringify({ msgtype: 'text', text: { content: '收到' } }))
      const response = await assistant.app.request('/airi/assistant/api/turns', { headers: { Authorization: `Bearer ${key}` } })
      expect((await response.json()).turns).toMatchObject([{ delivery: 'sent' }])
    }
    finally {
      assistant.close()
      rmSync(dir, { recursive: true, force: true })
    }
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

describe('makeDingTalkStickerResolver', () => {
  it('uploads the registered GIF and reuses its media ID', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'airi-dingtalk-sticker-test-'))
    try {
      writeFileSync(join(dir, sticker.file), 'GIF89a')
      const fetchFixture = vi.fn(async (url: URL, init: RequestInit) => {
        expect(url.origin).toBe('https://oapi.dingtalk.com')
        if (url.pathname === '/gettoken') {
          expect(init.method).toBe('GET')
          expect(url.searchParams.get('appkey')).toBe(credentials.clientId)
          expect(url.searchParams.get('appsecret')).toBe(credentials.clientSecret)
          return Response.json({ errcode: 0, access_token: 'fixture-token', expires_in: 7200 })
        }
        expect(url.pathname).toBe('/media/upload')
        expect(url.searchParams.get('access_token')).toBe('fixture-token')
        expect(init.method).toBe('POST')
        expect(init.redirect).toBe('error')
        const form = init.body
        expect(form).toBeInstanceOf(FormData)
        if (!(form instanceof FormData))
          throw new Error('No media form')
        expect(form.get('type')).toBe('image')
        const media = form.get('media')
        expect(media).toBeInstanceOf(File)
        if (!(media instanceof File))
          throw new Error('No media file')
        expect(media.name).toBe(sticker.file)
        expect(media.type).toBe('image/gif')
        expect(await media.text()).toBe('GIF89a')
        return Response.json({ errcode: 0, media_id: '@fixture-media-id' })
      })
      vi.stubGlobal('fetch', fetchFixture)
      const resolveStickerRef = makeDingTalkStickerResolver(credentials, dir, [sticker], 'https://example.com')
      expect(await resolveStickerRef({ id: 'unknown', label: sticker.label })).toBeNull()
      expect(await Promise.all([resolveStickerRef(sticker), resolveStickerRef(sticker)])).toEqual(['@fixture-media-id', '@fixture-media-id'])
      expect(await resolveStickerRef(sticker)).toBe('@fixture-media-id')
      expect(fetchFixture).toHaveBeenCalledTimes(2)
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('aborts the shared upload only when all waiting replies cancel', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'airi-dingtalk-sticker-test-'))
    try {
      writeFileSync(join(dir, sticker.file), 'GIF89a')
      const uploading = Promise.withResolvers<AbortSignal | null | undefined>()
      const release = Promise.withResolvers<void>()
      const fetchFixture = vi.fn(async (url: URL, init: RequestInit) => {
        if (url.pathname === '/gettoken')
          return Response.json({ errcode: 0, access_token: 'fixture-token' })
        uploading.resolve(init.signal)
        await release.promise
        return Response.json({ errcode: 0, media_id: '@fixture-media-id' })
      })
      vi.stubGlobal('fetch', fetchFixture)
      const resolveStickerRef = makeDingTalkStickerResolver(credentials, dir, [sticker], 'https://example.com')
      const first = new AbortController()
      const second = new AbortController()
      const calls = [resolveStickerRef(sticker, { signal: first.signal }), resolveStickerRef(sticker, { signal: second.signal })]
      const uploadSignal = await uploading.promise
      first.abort()
      expect(await calls[0]).toBeNull()
      expect(uploadSignal?.aborted).toBe(false)
      second.abort()
      expect(await calls[1]).toBeNull()
      expect(uploadSignal?.aborted).toBe(true)
      release.resolve()
      expect(await resolveStickerRef(sticker)).toBe('@fixture-media-id')
      expect(fetchFixture).toHaveBeenCalledTimes(3)
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it.each([40014, 42001, 41001])('fetches a new token after upload rejects token with code %i', async (errcode) => {
    const dir = mkdtempSync(join(tmpdir(), 'airi-dingtalk-sticker-test-'))
    try {
      writeFileSync(join(dir, sticker.file), 'GIF89a')
      let tokenCalls = 0
      const fetchFixture = vi.fn(async (url: URL) => {
        if (url.pathname === '/gettoken')
          return Response.json({ errcode: 0, access_token: `fixture-token-${++tokenCalls}` })
        return url.searchParams.get('access_token') === 'fixture-token-1'
          ? Response.json({ errcode }, { status: 400 })
          : Response.json({ errcode: 0, media_id: '@fixture-media-id' })
      })
      vi.stubGlobal('fetch', fetchFixture)
      const resolveStickerRef = makeDingTalkStickerResolver(credentials, dir, [sticker])
      expect(await resolveStickerRef(sticker)).toBeNull()
      expect(await resolveStickerRef(sticker)).toBe('@fixture-media-id')
      expect(tokenCalls).toBe(2)
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('clears the same token value after a concurrent sticker upload rejects it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'airi-dingtalk-sticker-test-'))
    const pending = [Promise.withResolvers<Response>(), Promise.withResolvers<Response>()]
    try {
      const otherSticker = { id: '035', label: '好家伙', file: '035.gif' }
      for (const meta of [sticker, otherSticker])
        writeFileSync(join(dir, meta.file), 'GIF89a')
      const uploading = [Promise.withResolvers<string | null>(), Promise.withResolvers<string | null>()]
      let tokenCalls = 0
      let uploadCalls = 0
      const fetchFixture = vi.fn(async (url: URL) => {
        if (url.pathname === '/gettoken') {
          tokenCalls++
          return Response.json({
            errcode: 0,
            access_token: tokenCalls <= 2 ? 'fixture-token' : 'fixture-new-token',
            expires_in: tokenCalls === 1 ? 0 : 7200,
          })
        }
        const token = url.searchParams.get('access_token')
        const index = uploadCalls++
        if (index < pending.length) {
          uploading[index].resolve(token)
          return pending[index].promise
        }
        return token === 'fixture-new-token'
          ? Response.json({ errcode: 0, media_id: '@fixture-media-id' })
          : Response.json({ errcode: 40014 }, { status: 400 })
      })
      vi.stubGlobal('fetch', fetchFixture)
      const resolveStickerRef = makeDingTalkStickerResolver(credentials, dir, [sticker, otherSticker])
      const first = resolveStickerRef(sticker)
      expect(await uploading[0].promise).toBe('fixture-token')
      const second = resolveStickerRef(otherSticker)
      expect(await uploading[1].promise).toBe('fixture-token')
      expect(tokenCalls).toBe(2)
      pending[0].resolve(Response.json({ errcode: 40014 }, { status: 400 }))
      expect(await first).toBeNull()
      const retry = await resolveStickerRef(sticker)
      pending[1].resolve(Response.json({ errcode: 40014 }, { status: 400 }))
      expect(await second).toBeNull()
      expect(retry).toBe('@fixture-media-id')
      expect(await resolveStickerRef(otherSticker)).toBe('@fixture-media-id')
      expect(tokenCalls).toBe(3)
    }
    finally {
      for (const upload of pending)
        upload.resolve(Response.json({ errcode: 40014 }, { status: 400 }))
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('cancels the response body when the token endpoint rejects the request', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'airi-dingtalk-sticker-test-'))
    try {
      writeFileSync(join(dir, sticker.file), 'GIF89a')
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const cancel = vi.fn()
      const fetchFixture = vi.fn(async () => new Response(new ReadableStream({ cancel }), { status: 503 }))
      vi.stubGlobal('fetch', fetchFixture)
      const resolveStickerRef = makeDingTalkStickerResolver(credentials, dir, [sticker])
      expect(await resolveStickerRef(sticker)).toBeNull()
      expect(cancel).toHaveBeenCalledTimes(1)
      expect(fetchFixture).toHaveBeenCalledTimes(1)
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it.each([{ errcode: 1 }, { errcode: 0, media_id: 'fixture-media-id' }])('falls back to the public GIF or no ref after upload returns %j', async (upload) => {
    const dir = mkdtempSync(join(tmpdir(), 'airi-dingtalk-sticker-test-'))
    try {
      writeFileSync(join(dir, sticker.file), 'GIF89a')
      vi.stubGlobal('fetch', vi.fn(async (url: URL) => Response.json(url.pathname === '/gettoken'
        ? { errcode: 0, access_token: 'fixture-token' }
        : upload)))
      const withOrigin = makeDingTalkStickerResolver(credentials, dir, [sticker], 'https://example.com')
      const withoutOrigin = makeDingTalkStickerResolver(credentials, dir, [sticker])
      expect(await withOrigin(sticker)).toBe('https://example.com/airi/assistant/stickers/002.gif')
      expect(await withoutOrigin(sticker)).toBeNull()
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
