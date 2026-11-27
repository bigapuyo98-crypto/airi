import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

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

function fixture(withSticker = false, reply = '收到') {
  return createApp({
    dbPath: ':memory:',
    persona: '测试角色',
    principals: [{ id: 'alice', key, dingtalk: { corpId: 'corp-a', staffId: 'staff-a' } }],
    generate: async () => withSticker ? `${reply} [表情:002]` : reply,
    stickers: [sticker],
  })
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
