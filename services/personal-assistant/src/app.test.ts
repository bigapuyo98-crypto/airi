import type { AssistantOptions, ModelInput } from './app'
import type { Turn } from './history'

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { createApp } from './app'
import { loadConfig } from './config'
import { makeModel } from './providers'

const aliceKey = 'test-alice-key-not-for-use-123456'
const bobKey = 'test-bob-key-not-for-use'
const sticker = { id: '002', label: '开心', file: '002.gif' }
const cleanup: (() => void)[] = []

afterEach(() => {
  for (const close of cleanup.splice(0).reverse())
    close()
})

function fixtureDir() {
  const path = mkdtempSync(join(tmpdir(), 'airi-assistant-test-'))
  cleanup.push(() => rmSync(path, { recursive: true, force: true }))
  return path
}

function appFixture(options: AssistantOptions) {
  const assistant = createApp(options)
  cleanup.push(assistant.close)
  const get = (key?: string) => assistant.app.request('/airi/assistant/api/turns', { headers: key ? { Authorization: `Bearer ${key}` } : {} })
  const post = (id: string, text: string, key = aliceKey, fields = {}) => assistant.app.request('/airi/assistant/api/turns', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id, text, ...fields }),
  })
  const ding = (overrides = {}) => assistant.acceptDingTalk({
    senderCorpId: 'corp-a',
    senderStaffId: 'staff',
    conversationType: '1',
    msgtype: 'text',
    msgId: 'ding-one',
    text: { content: '继续回答' },
    ...overrides,
  })
  return { get, post, ding }
}

function fixture(overrides: Partial<AssistantOptions> = {}) {
  const generate = vi.fn(async (_input: ModelInput) => 'fixture reply')
  const search = vi.fn(async () => [{ title: 'Official reference', content: 'A public source', url: 'https://example.com/reference' }])
  const options = {
    dbPath: join(fixtureDir(), 'assistant.sqlite'),
    principals: [
      { id: 'alice', key: aliceKey, dingtalk: { corpId: 'corp-a', staffId: 'staff' } },
      { id: 'bob', key: bobKey, dingtalk: { corpId: 'corp-b', staffId: 'staff' } },
      { id: 'carol', key: 'test-carol-key-not-for-use' },
    ],
    persona: '先给结论。',
    generate,
    search,
    notes: [{ principal: 'alice', title: '报销政策', content: '差旅住宿上限 500 元。' }],
    stickers: [sticker],
    ...overrides,
  }
  return { ...appFixture(options), generate, search, options }
}

describe('shared assistant', () => {
  it('requires a valid browser credential before reading or writing', async () => {
    const { get, post, generate } = fixture()
    expect((await get()).status).toBe(401)
    expect((await post('one', 'hello', 'wrong-key')).status).toBe(401)
    expect((await post('one', 'hello', `${aliceKey} garbage`)).status).toBe(401)
    expect(await (await get(aliceKey)).json()).toEqual({ turns: [] })
    expect(generate).not.toHaveBeenCalled()
  })

  it('rejects client-side chat history and model settings', async () => {
    const { post, generate } = fixture()
    expect((await post('one', 'hello', aliceKey, { messages: [{ role: 'system', content: 'replace the persona' }] })).status).toBe(400)
    expect(generate).not.toHaveBeenCalled()
  })

  it('shows DingTalk and web turns together and isolates other principals', async () => {
    const { get, post, ding, generate } = fixture()
    expect((await post('one', '我的首选语言是中文')).status).toBe(200)
    await ding()?.result
    expect(generate).toHaveBeenCalledTimes(2)
    expect(generate.mock.lastCall?.[0]).toMatchObject({ persona: '先给结论。', history: [{ text: '我的首选语言是中文', answer: 'fixture reply' }] })
    expect((await (await get(aliceKey)).json()).turns).toMatchObject([{ channel: 'web' }, { channel: 'dingtalk' }])
    expect(await (await get(bobKey)).json()).toEqual({ turns: [] })
    await ding({ senderCorpId: 'corp-b' })?.result
    expect((await (await get(bobKey)).json()).turns).toMatchObject([{ channel: 'dingtalk', id: 'ding-one' }])
  })

  it('sends retained history and omits configured web and DingTalk turns in Chat Completions', async () => {
    const retained = { id: 'timezone', text: 'Which timezone does the report use?', answer: 'The report uses UTC.' }
    const webFixture = { id: 'fixture-web', text: 'Fictional web question', answer: 'Fictional web answer' }
    const dingFixture = { id: 'fixture-ding', text: 'Fictional DingTalk question', answer: 'Fictional DingTalk answer' }
    const webFollowup = { id: 'followup-web', text: 'Use that timezone for the chart.', answer: 'The chart uses UTC.' }
    const replies = [retained.answer, webFixture.answer, dingFixture.answer, webFollowup.answer, 'The table uses UTC.']
    const model = { baseUrl: 'https://example.com/gateway/v1', key: 'fixture-provider-key', model: 'fixture-model' }
    const dir = fixtureDir()
    const configPath = join(dir, 'assistant.json')
    writeFileSync(configPath, JSON.stringify({
      dbPath: join(dir, 'assistant.sqlite'),
      principals: [{
        id: 'alice',
        key: aliceKey,
        dingtalk: { corpId: 'corp-a', staffId: 'staff' },
        contextExclusions: [{ channel: 'web', id: webFixture.id }, { channel: 'dingtalk', id: dingFixture.id }],
      }],
      dingtalk: { clientId: 'fixture-client', clientSecret: 'fixture-secret' },
      model,
    }))
    const config = loadConfig(configPath)
    const requests: { url: string, messages: unknown[] }[] = []
    vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
      const body: { messages: unknown[] } = JSON.parse(String(init.body))
      requests.push({ url: url.href, messages: body.messages })
      return Response.json({
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: replies[requests.length - 1] } }],
        usage: { prompt_tokens: 15, completion_tokens: 2, total_tokens: 17 },
      })
    })
    cleanup.push(() => vi.unstubAllGlobals())
    const { post, ding } = appFixture({ ...config, generate: makeModel(config.model) })

    expect((await post(retained.id, retained.text)).status).toBe(200)
    expect((await post(webFixture.id, webFixture.text)).status).toBe(200)
    expect((await ding({ msgId: dingFixture.id, text: { content: dingFixture.text } })?.result)?.status).toBe('done')
    expect((await post(webFollowup.id, webFollowup.text)).status).toBe(200)
    expect((await ding({ msgId: 'followup-ding', text: { content: 'Use it for the table too.' } })?.result)?.status).toBe('done')

    expect(requests.map(({ url }) => url)).toEqual(replies.map(() => `${model.baseUrl}/chat/completions`))
    const continuations = requests.slice(-2)
    const retainedPair = [{ role: 'user', content: retained.text }, { role: 'assistant', content: retained.answer }]
    expect(continuations.map(({ messages }) => messages.slice(1, -1))).toEqual([
      retainedPair,
      [...retainedPair, { role: 'user', content: webFollowup.text }, { role: 'assistant', content: webFollowup.answer }],
    ])
    for (const { messages } of continuations) {
      const payload = JSON.stringify(messages)
      for (const { text, answer } of [webFixture, dingFixture]) {
        expect(payload).not.toContain(text)
        expect(payload).not.toContain(answer)
      }
    }
  })

  it('excludes only exact principal and channel matches before limiting model history', async () => {
    const webId = ' shared-turn '
    const dingId = 'other-turn'
    const { post, ding, get, generate } = fixture({ principals: [
      {
        id: 'alice',
        key: aliceKey,
        dingtalk: { corpId: 'corp-a', staffId: 'staff' },
        contextExclusions: [{ channel: 'web', id: webId }, { channel: 'dingtalk', id: dingId }],
      },
      { id: 'bob', key: bobKey, contextExclusions: [] },
    ] })
    const webIds = [...Array.from({ length: 9 }, (_, index) => `earlier-${index}`), webId.trim(), `${webId}suffix`]
    for (const id of webIds)
      expect((await post(id, 'Earlier web question')).status).toBe(200)
    expect((await ding({ msgId: webId })?.result)?.status).toBe('done')

    const webTurn = { channel: 'web', id: webId, text: 'Archived web question', answer: 'Archived web reply' }
    const dingTurn = { channel: 'dingtalk', id: dingId, text: 'Archived DingTalk question', answer: 'Archived DingTalk reply' }
    generate.mockResolvedValueOnce(webTurn.answer)
    expect((await post(webId, webTurn.text)).status).toBe(200)
    generate.mockResolvedValueOnce(dingTurn.answer)
    expect((await ding({ msgId: dingId, text: { content: dingTurn.text } })?.result)?.status).toBe('done')

    const modelHistory = () => generate.mock.lastCall?.[0].history.map(({ channel, id }) => [channel, id])
    const eligible = [...webIds.map(id => ['web', id]), ['dingtalk', webId]]
    expect((await post('next-web', 'Next web question')).status).toBe(200)
    expect(modelHistory()).toEqual(eligible)
    expect((await ding({ msgId: 'next-ding' })?.result)?.status).toBe('done')
    expect(modelHistory()).toEqual([...eligible.slice(1), ['web', 'next-web']])

    expect((await (await get(aliceKey)).json()).turns).toMatchObject([
      ...eligible.map(([channel, id]) => ({ channel, id })),
      { ...webTurn, status: 'done' },
      { ...dingTurn, status: 'done' },
      { channel: 'web', id: 'next-web' },
      { channel: 'dingtalk', id: 'next-ding' },
    ])
    expect((await post(webId, 'Another principal’s question', bobKey)).status).toBe(200)
    expect((await post('next-bob', 'Another principal’s next question', bobKey)).status).toBe(200)
    expect(modelHistory()).toEqual([['web', webId]])
  })

  it('matches NUL IDs exactly and excludes a lone surrogate by its archived ID', async () => {
    const excluded = { id: 'shared\u0000excluded', text: 'Exclude the exact NUL ID.' }
    const neighbor = { id: 'shared\u0000neighbor', text: 'Keep the different NUL suffix.' }
    const prefix = { id: 'shared', text: 'Keep the ID without a NUL suffix.' }
    const legacy = { id: 'legacy-\uD800', text: 'Exclude this turn by its archived ID.' }
    const { post, get, options, generate } = fixture()
    for (const { id, text } of [excluded, neighbor, prefix, legacy])
      expect((await post(id, text)).status).toBe(200)
    const { turns }: { turns: Turn[] } = await (await get(aliceKey)).json()
    expect(turns.map(({ id }) => id)).toEqual([excluded.id, neighbor.id, prefix.id, 'legacy-\uFFFD'])

    cleanup.pop()?.()
    const restarted = appFixture({ ...options, principals: [{
      ...options.principals[0],
      contextExclusions: [{ channel: 'web', id: excluded.id }, { channel: 'web', id: turns[3].id }],
    }] })
    expect((await restarted.post('next', 'Continue the conversation.')).status).toBe(200)
    expect(generate.mock.lastCall?.[0].history).toMatchObject([neighbor, prefix])
  })

  it('drops groups, unknown staff and unknown organizations before generation', async () => {
    const { ding, get, generate } = fixture()
    expect(ding({ conversationType: '2' })).toBeUndefined()
    expect(ding({ senderStaffId: '' })).toBeUndefined()
    expect(ding({ senderCorpId: 'corp-c' })).toBeUndefined()
    expect(await (await get(aliceKey)).json()).toEqual({ turns: [] })
    expect(generate).not.toHaveBeenCalled()
  })

  it('deduplicates replays, rejects conflicting IDs, and reloads history after restart', async () => {
    const { post, ding, options, generate } = fixture()
    await Promise.all([post('one', 'hello'), post('one', 'hello')])
    expect((await post('one', 'different text')).status).toBe(409)
    const first = ding()
    expect(first?.fresh).toBe(true)
    expect(ding()?.fresh).toBe(false)
    await first?.result
    expect(() => createApp(options)).toThrow(/database is locked/)
    cleanup.pop()?.()
    const restarted = createApp(options)
    cleanup.push(restarted.close)
    const response = await restarted.app.request('/airi/assistant/api/turns', { headers: { Authorization: `Bearer ${aliceKey}` } })
    expect((await response.json()).turns).toHaveLength(2)
    expect(generate).toHaveBeenCalledTimes(2)
  })

  it('carries only the signed-in principal’s explicit memory and notes', async () => {
    const { post, ding, generate } = fixture()
    await post('memory', '/记住 只给三条')
    await ding()?.result
    expect(generate.mock.lastCall?.[0]).toMatchObject({ memories: ['只给三条'] })
    const response = await post('notes', '/知识 报销政策')
    expect((await response.json()).turn.sources).toEqual([{ title: '报销政策' }])
    expect(generate.mock.lastCall?.[0]).toMatchObject({ sources: [{ content: '差旅住宿上限 500 元。' }] })
    await post('notes', '/知识 报销政策', bobKey)
    await post('plain', '你好', bobKey)
    expect(generate.mock.lastCall?.[0]).toMatchObject({ memories: [], sources: [] })
    await post('forget', '/忘记 1')
    await post('query', '我的偏好呢')
    expect(generate.mock.lastCall?.[0]).toMatchObject({ memories: [] })
  })

  it('recalls relevant notes for ordinary chat without sharing them across principals', async () => {
    const { post, generate } = fixture()
    const question = '出差的住宿上限是多少？'
    const response = await post('related', question)
    expect(response.status).toBe(200)
    expect(generate.mock.lastCall?.[0]).toMatchObject({ sourceType: null, sources: [{ title: '报销政策', content: '差旅住宿上限 500 元。' }] })
    expect((await response.json()).turn.sources).toEqual([])

    await post('unrelated', '你好，今天过得怎么样？')
    expect(generate.mock.lastCall?.[0].sources).toEqual([])
    await post('related', question, bobKey)
    expect(generate.mock.lastCall?.[0].sources).toEqual([])
  })

  it.each([
    ['聊一下秦朝', ['中国古代史']],
    ['李白', ['唐诗选读']],
    ['隋唐', ['隋唐制度']],
    ['聊聊王阳明心学', ['心学入门']],
    ['于谦北京保卫战', ['明代人物']],
    ['唐', []],
    ['请问关于那个中国历史朝代故事，有没有什么知道的？', []],
    ['ab', []],
    ['How to use SQLite?', ['Database notes']],
  ])('recalls only relevant notes for %s', async (question, titles) => {
    const notes = [
      { title: '中国古代史', content: '秦朝建立了统一的郡县体系。' },
      { title: '帮我看一下报销', content: '今天可以走差旅流程。' },
      { title: '唐诗选读', content: '李白写了《将进酒》。' },
      { title: '隋唐制度', content: '这一时期建立了三省六部制。' },
      { title: '心学入门', content: '王阳明提倡知行合一。' },
      { title: '明代人物', content: '于谦率军守住京师。' },
      { title: '礼貌用语', content: '这句话有些唐突。' },
      { title: 'Database notes', content: 'The service uses SQLite.' },
      { title: 'Fabrication notes', content: 'Examples for an SQLiteBackup fixture.' },
    ].map(note => ({ ...note, principal: 'alice' }))
    const { post, generate } = fixture({ notes })
    expect((await post('recall', question)).status).toBe(200)
    expect(generate.mock.lastCall?.[0].sources.map(note => note.title)).toEqual(titles)
  })

  it.each([
    ['聊聊《故事会》', ['故事会']],
    ['How are you?', []],
    ['cat?', []],
    ['tell me about cat?', []],
  ])('recalls topics without matching generic words in %s', async (question, titles) => {
    const { post, generate } = fixture({ notes: [
      { principal: 'alice', title: '故事会', content: '读书活动。' },
      { principal: 'alice', title: 'How to back up SQLite', content: 'Database instructions.' },
      { principal: 'alice', title: 'bobcat?', content: 'Wildcat notes.' },
    ] })
    expect((await post('recall', question)).status).toBe(200)
    expect(generate.mock.lastCall?.[0].sources.map(note => note.title)).toEqual(titles)
  })

  it('keeps explicit note lookup limited to the requested substring', async () => {
    const { post, generate } = fixture()
    const response = await post('notes-miss', '/知识 住宿政策')
    expect((await response.json()).turn).toMatchObject({ answer: '没有查到匹配的资料。', sources: [] })
    expect(generate).not.toHaveBeenCalled()
  })

  it('stores the selected sticker separately from the reply text across restart', async () => {
    const { post, options, generate } = fixture()
    generate.mockResolvedValueOnce('今天不错 [表情:002]')
    const response = await post('sticker', '今天开心吗？')
    const reply = { answer: '今天不错', sticker: { id: '002', label: '开心' } }
    expect(response.status).toBe(200)
    expect(generate.mock.lastCall?.[0].stickers).toEqual([sticker])
    expect((await response.json()).turn).toMatchObject(reply)

    cleanup.pop()?.()
    const restarted = createApp(options)
    cleanup.push(restarted.close)
    const history = await restarted.app.request('/airi/assistant/api/turns', { headers: { Authorization: `Bearer ${aliceKey}` } })
    expect((await history.json()).turns).toMatchObject([reply])
  })

  it('preserves the raw reply when no sticker pack is configured', async () => {
    const { post, generate } = fixture({ stickers: [] })
    const raw = '  示例\n\n\n```text\n[sticker:demo]\n```\n[sticker:demo]  '
    generate.mockResolvedValueOnce(raw)
    const response = await post('no-pack', '展示示例')
    expect(response.status).toBe(200)
    expect((await response.json()).turn).toMatchObject({ answer: raw, sticker: null })
  })

  it.each(['', ' [表情:002]'])('keeps inline sticker examples with tail %j', async (tail) => {
    const { post, generate } = fixture()
    const example = '示例：`[sticker:demo]`。\n\n\n下一段'
    generate.mockResolvedValueOnce(example + tail)
    const response = await post('sticker-example', '展示示例')
    expect(response.status).toBe(200)
    expect((await response.json()).turn).toMatchObject({ answer: example, sticker: tail ? { id: '002', label: '开心' } : null })
  })

  it.each([['/知识 报销政策', 'notes'], ['/搜索 最新公告', 'web']])('uses no chat history or sticker parsing for %s', async (text, sourceType) => {
    const { post, generate } = fixture()
    expect((await post('earlier-chat', 'An earlier chat question')).status).toBe(200)
    const raw = '资料摘要 `[sticker:demo]` [表情:002]'
    generate.mockResolvedValueOnce(raw)
    const response = await post('lookup', text)
    expect(response.status).toBe(200)
    expect(generate.mock.lastCall?.[0]).toMatchObject({ sourceType, history: [], stickers: [] })
    expect((await response.json()).turn).toMatchObject({ answer: raw, sticker: null })
  })

  it('searches only for the explicit query and returns citations', async () => {
    const { post, search, generate } = fixture()
    await post('private', '/记住 private preference')
    const response = await post('web', '/搜索 最新公告')
    expect(search).toHaveBeenCalledExactlyOnceWith('最新公告')
    expect(generate.mock.lastCall?.[0]).toMatchObject({ sources: [{ url: 'https://example.com/reference' }] })
    expect((await response.json()).turn.sources).toEqual([{ title: 'Official reference', url: 'https://example.com/reference' }])
  })

  it('keeps a timed-out model turn uncertain across a replay', async () => {
    const { post, generate, get } = fixture()
    generate.mockRejectedValueOnce(new DOMException('upstream timeout details', 'TimeoutError'))
    expect((await post('timeout', 'hello')).status).toBe(409)
    expect((await post('timeout', 'hello')).status).toBe(409)
    expect((await (await get(aliceKey)).json()).turns).toMatchObject([{ status: 'unknown' }])
    expect(generate).toHaveBeenCalledTimes(1)
  })

  it('records upstream failure without generating again on replay', async () => {
    const { post, generate, get } = fixture()
    generate.mockRejectedValueOnce(new Error('upstream private details'))
    expect((await post('failed', 'hello')).status).toBe(502)
    expect((await post('failed', 'hello')).status).toBe(502)
    const history = await (await get(aliceKey)).text()
    expect(history).toContain('failed')
    expect(history).not.toContain('upstream private details')
    expect(generate).toHaveBeenCalledTimes(1)
  })
})
