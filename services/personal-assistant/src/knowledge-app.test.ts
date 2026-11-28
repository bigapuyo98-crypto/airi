import type { AssistantOptions, ModelInput } from './app'
import type { Assessment, KnowledgePlan, KnowledgeProviders, SearchDocument } from './knowledge-contract'

import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, expect, it, vi } from 'vitest'

import { createApp } from './app'

const cleanup: (() => void)[] = []
afterEach(() => cleanup.splice(0).reverse().forEach(close => close()))
const key = 'fixture-alice-key-for-knowledge-12345'
const bobKey = 'fixture-bob-key-for-knowledge-123456'
const now = '2026-06-01T04:00:00.000Z'
const body = '2026年6月1日，示例研究院发布新的公开观测数据。观测数据每天更新。'
const document: SearchDocument = {
  id: 'source-one',
  title: '示例研究院公告',
  url: 'https://example.com/news/one',
  content: '公开观测数据公告',
  body,
  providerRank: 1,
  providerScore: 0.99,
  publishedAt: '2026-06-01T01:00:00.000Z',
  fetchedAt: now,
  contentHash: createHash('sha256').update(body).digest('hex'),
}
const assessment: Assessment = {
  sourceId: document.id,
  relevance: 'direct',
  support: 'supported',
  authority: 'primary',
  reusable: true,
  kind: 'news',
  topic: '观测数据',
  fact: '示例研究院发布新的公开观测数据。',
  quote: '示例研究院发布新的公开观测数据。',
  eventDate: '2026-06-01',
  dateQuote: '2026年6月1日',
  conflictIds: [],
  rationale: '正文直接报道本机构当日发布。',
}
const plan: KnowledgePlan = { action: 'search', query: '今天 研究院 新闻', recency: 'today', selectedIds: [], reason: '缺少当日资料。' }

function fixture(overrides: Partial<KnowledgeProviders> = {}, settings: Partial<AssistantOptions> = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'airi-knowledge-test-'))
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }))
  const search = vi.fn<KnowledgeProviders['search']>().mockResolvedValue([document])
  const choose = vi.fn<KnowledgeProviders['plan']>().mockResolvedValue(plan)
  const review = vi.fn<KnowledgeProviders['review']>().mockResolvedValue({ sufficient: true, nextQuery: null, assessments: [assessment] })
  const generate = vi.fn(async (_input: ModelInput) => '研究院今天发布了公开观测数据。[1]')
  const options = {
    dbPath: join(directory, 'assistant.sqlite'),
    principals: [{ id: 'alice', key, dingtalk: { corpId: 'corp', staffId: 'staff' } }, { id: 'bob', key: bobKey }],
    persona: '保持原角色。',
    generate,
    now: () => new Date(now),
    knowledgeProviders: { plan: choose, review, search, trustedHosts: ['example.com'], model: 'fixture-model', ...overrides },
    ...settings,
  }
  const assistant = createApp(options)
  cleanup.push(assistant.close)
  const post = (id: string, text: string, accessKey = key) => assistant.app.request('/airi/assistant/api/turns', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${accessKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id, text }),
  })
  const audit = (accessKey = key) => assistant.app.request('/airi/assistant/api/knowledge', { headers: { Authorization: `Bearer ${accessKey}` } })
  return { ...assistant, post, audit, search, choose, review, generate, options }
}

function distinctDocument(id: string): SearchDocument {
  const uniqueBody = `${body} 来源记录为${id}。`
  return {
    ...document,
    id,
    url: `https://example.com/news/${id}`,
    body: uniqueBody,
    contentHash: createHash('sha256').update(uniqueBody).digest('hex'),
  }
}

function dingEvent(id: string, content = '今天研究院新闻', staff = 'staff') {
  return { senderCorpId: 'corp', senderStaffId: staff, conversationType: '1', msgtype: 'text', msgId: id, text: { content } }
}

it('04: reports real search, evidence review and answer generation boundaries in order', async () => {
  const events: string[] = []
  const f = fixture()
  f.search.mockImplementation(async () => {
    events.push('search')
    return [document]
  })
  f.review.mockImplementation(async () => {
    events.push('review')
    return { sufficient: true, nextQuery: null, assessments: [assessment] }
  })
  f.generate.mockImplementation(async () => {
    events.push('generate')
    return '有来源的回答'
  })

  const result = await f.acceptDingTalk(dingEvent('stages'), stage => events.push(stage))?.result

  expect(result?.status).toBe('done')
  expect(events).toEqual(['searching', 'search', 'reviewing', 'review', 'summarizing', 'generate'])
  expect(f.choose.mock.lastCall?.[0]).not.toHaveProperty('onProgress')
  expect(f.review.mock.lastCall?.[0]).not.toHaveProperty('onProgress')
})

it.each([null, '', '   '])('04: does not announce found evidence for a document body of %j', async (body) => {
  const f = fixture()
  f.search.mockResolvedValue([{ ...document, body, contentHash: null }])
  const onProgress = vi.fn()

  const result = await f.acceptDingTalk(dingEvent('no-body'), onProgress)?.result

  expect(result).toMatchObject({ status: 'done', sources: [] })
  expect(onProgress.mock.calls).toEqual([['searching']])
  expect(f.generate).not.toHaveBeenCalled()
})

it('04: reports review but never answer generation when all evidence is rejected', async () => {
  const f = fixture()
  f.review.mockResolvedValue({ sufficient: true, nextQuery: null, assessments: [{ ...assessment, support: 'uncertain' }] })
  const onProgress = vi.fn()

  await f.acceptDingTalk(dingEvent('rejected-stages'), onProgress)?.result

  expect(onProgress.mock.calls).toEqual([['searching'], ['reviewing']])
  expect(f.generate).not.toHaveBeenCalled()
})

it('04: reports a second real search after an inconclusive evidence review', async () => {
  const f = fixture()
  const second = distinctDocument('second-round')
  f.search.mockResolvedValueOnce([document]).mockResolvedValueOnce([second])
  f.review.mockResolvedValueOnce({ sufficient: false, nextQuery: '第二轮公开查询', assessments: [assessment] })
    .mockResolvedValueOnce({ sufficient: true, nextQuery: null, assessments: [{ ...assessment, sourceId: second.id }] })
  const onProgress = vi.fn()

  const result = await f.acceptDingTalk(dingEvent('second-search-stages'), onProgress)?.result

  expect(result?.sources).toHaveLength(2)
  expect(onProgress.mock.calls).toEqual([['searching'], ['reviewing'], ['searching'], ['reviewing'], ['summarizing']])
})

it('04: reports only summarizing for reused knowledge and no research stages for small talk', async () => {
  const f = fixture()
  await f.post('seed-knowledge', '今天研究院新闻')
  const id = (await (await f.audit()).json()).entries[0].id
  f.choose.mockResolvedValueOnce({ ...plan, action: 'answer', selectedIds: [id] })
  const reused = vi.fn()
  await f.acceptDingTalk(dingEvent('reused', '研究院观测数据'), reused)?.result
  expect(reused.mock.calls).toEqual([['summarizing']])
  expect(f.search).toHaveBeenCalledOnce()

  f.choose.mockResolvedValueOnce({ action: 'chat', query: '', recency: 'any', selectedIds: [], reason: '闲聊' })
  const chat = vi.fn()
  await f.acceptDingTalk(dingEvent('chat', '陪我聊聊'), chat)?.result
  expect(chat).not.toHaveBeenCalled()
})

it.each([
  { text: '/搜索 研究院', stages: ['searching', 'summarizing'] },
  { text: '/知识 研究院', stages: ['summarizing'] },
])('04: reports actual work for the explicit command $text without automatic knowledge', async ({ text, stages }) => {
  const f = fixture({}, {
    knowledgeProviders: undefined,
    search: async () => [{ title: document.title, content: body, url: document.url }],
    notes: [{ principal: 'alice', title: '研究院资料', content: body }],
  })
  const onProgress = vi.fn()

  const result = await f.acceptDingTalk(dingEvent('explicit-stages', text), onProgress)?.result

  expect(result?.status).toBe('done')
  expect(onProgress.mock.calls.map(([stage]) => stage)).toEqual(stages)
})

it('04: keeps progress callbacks isolated across queued turns, owners and duplicate accepts', async () => {
  const f = fixture({}, { principals: [
    { id: 'alice', key, dingtalk: { corpId: 'corp', staffId: 'staff' } },
    { id: 'bob', key: bobKey, dingtalk: { corpId: 'corp', staffId: 'bob-staff' } },
  ] })
  const requests = ['first', 'second', 'bob'].map(query => ({ query, started: Promise.withResolvers<void>(), documents: Promise.withResolvers<SearchDocument[]>() }))
  f.choose.mockImplementation(async ({ question }) => ({ ...plan, query: question }))
  f.search.mockImplementation(async ({ query }) => {
    const request = requests.find(request => request.query === query)!
    request.started.resolve()
    return request.documents.promise
  })
  const first = vi.fn()
  const second = vi.fn()
  const bob = vi.fn()
  const duplicate = vi.fn()
  const firstTurn = f.acceptDingTalk(dingEvent('first', 'first'), first)!
  expect(f.acceptDingTalk(dingEvent('first', 'first'), duplicate)?.fresh).toBe(false)
  const secondTurn = f.acceptDingTalk(dingEvent('second', 'second'), second)!
  const bobTurn = f.acceptDingTalk(dingEvent('bob', 'bob', 'bob-staff'), bob)!
  try {
    await Promise.all([requests[0].started.promise, requests[2].started.promise])
    expect(first.mock.calls).toEqual([['searching']])
    expect(second).not.toHaveBeenCalled()
    expect(bob.mock.calls).toEqual([['searching']])
    requests[2].documents.resolve([document])
    await bobTurn.result
    expect(bob.mock.calls).toEqual([['searching'], ['reviewing'], ['summarizing']])
    expect(first.mock.calls).toEqual([['searching']])

    requests[0].documents.resolve([document])
    await firstTurn.result
    await requests[1].started.promise
    expect(second.mock.calls).toEqual([['searching']])
    requests[1].documents.resolve([document])
    await secondTurn.result
    expect(first.mock.calls).toEqual([['searching'], ['reviewing'], ['summarizing']])
    expect(second.mock.calls).toEqual([['searching'], ['reviewing'], ['summarizing']])
    expect(duplicate).not.toHaveBeenCalled()
  }
  finally {
    requests.forEach(request => request.documents.resolve([document]))
    await f.drain()
  }
})

it('03: searches an ordinary news question and records cited knowledge without changing the persona', async () => {
  const f = fixture()
  const response = await f.post('news', '今天有什么研究新闻？')
  expect(response.status).toBe(200)
  expect(f.search).toHaveBeenCalledOnce()
  expect(f.search.mock.lastCall?.[0]).toMatchObject({ query: plan.query, recency: 'today', now })
  expect(f.generate.mock.lastCall?.[0]).toMatchObject({ persona: '保持原角色。', sourceType: 'web', history: [], memories: [] })
  expect((await response.json()).turn.sources).toEqual([{ title: document.title, url: document.url }])
  const knowledge = await (await f.audit()).json()
  expect(knowledge.entries).toMatchObject([{ admission: 'accepted', content: assessment.fact, quote: assessment.quote }])
})

it('reuses accepted knowledge on the next question and keeps other owners isolated', async () => {
  const f = fixture()
  await f.post('first', '今天研究院发布什么？')
  const entries = (await (await f.audit()).json()).entries
  f.choose.mockResolvedValueOnce({ ...plan, action: 'answer', selectedIds: [entries[0].id] })
  await f.post('second', '研究院的观测数据是什么？')
  expect(f.search).toHaveBeenCalledTimes(1)
  expect(f.generate.mock.lastCall?.[0].sources[0].content).toContain(assessment.fact)
  expect((await (await f.audit(bobKey)).json()).entries).toEqual([])
  expect((await f.app.request('/airi/assistant/api/knowledge')).status).toBe(401)
})

it('keeps small talk local and passes retained context only to the reply model', async () => {
  const f = fixture()
  f.choose.mockResolvedValue({ action: 'chat', query: '', recency: 'any', selectedIds: [], reason: '闲聊' })
  await f.post('one', '我有点累')
  await f.post('two', '陪我聊两句')
  expect(f.search).not.toHaveBeenCalled()
  expect(f.review).not.toHaveBeenCalled()
  expect(f.generate.mock.lastCall?.[0].history).toHaveLength(1)
  expect(f.choose.mock.lastCall?.[0]).not.toHaveProperty('history')
  expect(f.choose.mock.lastCall?.[0]).not.toHaveProperty('memories')
})

it.each([
  { name: 'snippet-only', source: { ...document, body: null, contentHash: null }, grade: assessment },
  { name: 'invented-quote', source: document, grade: { ...assessment, quote: '正文没有的虚构结论' } },
  { name: 'yesterday', source: { ...document, publishedAt: '2026-05-31T01:00:00.000Z' }, grade: { ...assessment, eventDate: '2026-05-31' } },
  { name: 'unknown-host', source: { ...document, url: 'https://unknown.example.com/news' }, grade: assessment },
])('does not promote $name even with a high provider score', async ({ source, grade }) => {
  const f = fixture()
  f.search.mockResolvedValue([source])
  f.review.mockResolvedValue({ sufficient: true, nextQuery: null, assessments: [grade] })
  const response = await f.post('bad-source', '今天研究新闻')
  expect(response.status).toBe(200)
  expect(f.generate).not.toHaveBeenCalled()
  expect((await response.json()).turn.sources).toEqual([])
  expect((await (await f.audit()).json()).entries[0].admission).not.toBe('accepted')
})

it('forces a new search when dated knowledge is stale at the next Shanghai day', async () => {
  let clock = now
  const f = fixture()
  f.options.now = () => new Date(clock)
  // 构造器闭包引用 options，下一次请求读取当前时钟。
  await f.post('first', '今天研究院新闻')
  clock = '2026-06-01T16:01:00.000Z'
  f.choose.mockImplementation(async ({ candidates }) => {
    expect(candidates).toEqual([])
    return plan
  })
  await f.post('next-day', '今天研究院新闻')
  expect(f.search).toHaveBeenCalledTimes(2)
})

it('uses the same knowledge flow for DingTalk and does not replay provider calls', async () => {
  const f = fixture()
  const event = { senderCorpId: 'corp', senderStaffId: 'staff', conversationType: '1', msgtype: 'text', msgId: 'news-ding', text: { content: '今天研究院新闻' } }
  const first = await f.acceptDingTalk(event)?.result
  expect(first).toMatchObject({ status: 'done', sources: [{ url: document.url }] })
  await f.acceptDingTalk(event)?.result
  expect(f.search).toHaveBeenCalledTimes(1)
})

it('records provider failure without promoting data or falling back to an invented answer', async () => {
  const f = fixture()
  f.search.mockRejectedValue(new Error('private upstream failure'))
  const response = await f.post('failed', '今天研究院新闻')
  expect(response.status).toBe(502)
  expect(f.generate).not.toHaveBeenCalled()
  expect((await (await f.audit()).json()).entries).toEqual([])
})

it('does not treat duplicated source content as independent evidence', async () => {
  const f = fixture()
  f.search.mockResolvedValue([document, { ...document, id: 'copy', url: 'https://example.com/reposted' }])
  await f.post('copies', '今天研究院新闻')
  expect(f.review.mock.lastCall?.[0].documents).toHaveLength(1)
  expect((await (await f.audit()).json()).entries).toHaveLength(1)
})

it('uses supported secondary evidence for this reply without promoting it', async () => {
  const f = fixture()
  f.review.mockResolvedValue({ sufficient: true, nextQuery: null, assessments: [{ ...assessment, authority: 'secondary' }] })
  const response = await f.post('candidate', '今天研究院新闻')
  expect((await response.json()).turn.sources).toEqual([{ title: document.title, url: document.url }])
  expect(f.generate.mock.lastCall?.[0].sources[0].content).toContain('候选')
  expect((await (await f.audit()).json()).entries[0].admission).toBe('candidate')
})

it('reserves a second query when the first results do not pass evidence checks', async () => {
  const f = fixture()
  f.search.mockResolvedValueOnce([document, { ...document, id: 'summary', url: 'https://example.com/summary', body: null, contentHash: null }])
    .mockResolvedValueOnce([{ ...document, id: 'new-source', body: `${body} 新发布。`, contentHash: createHash('sha256').update(`${body} 新发布。`).digest('hex') }])
  f.review.mockResolvedValueOnce({ sufficient: true, nextQuery: '研究院 官方公告', assessments: [
    { ...assessment, quote: '不存在的片段' },
    { ...assessment, sourceId: 'summary', support: 'uncertain' },
  ] }).mockResolvedValueOnce({ sufficient: true, nextQuery: null, assessments: [{ ...assessment, sourceId: 'new-source' }] })
  const response = await f.post('retry', '今天研究院新闻')
  expect(f.search).toHaveBeenCalledTimes(2)
  expect((await response.json()).turn.sources).toHaveLength(1)
})

it('prefers a trusted full document before a high-scoring summary', async () => {
  const f = fixture()
  f.search.mockResolvedValue([
    ...Array.from({ length: 3 }, (_, index) => ({ ...document, id: `summary-${index}`, url: `https://example.org/${index}`, body: null, contentHash: null })),
    document,
  ])
  f.review.mockImplementation(async ({ documents }) => ({ sufficient: true, nextQuery: null, assessments: documents.map(source => ({ ...assessment, sourceId: source.id, support: source.body ? 'supported' : 'uncertain' })) }))
  const response = await f.post('ranking', '今天研究院新闻')
  expect(f.review.mock.lastCall?.[0].documents[0].id).toBe(document.id)
  expect((await response.json()).turn.sources).toHaveLength(1)
})

it('does not publish conflicting claims from the same review', async () => {
  const f = fixture()
  const otherBody = '2026年6月1日，示例研究院撤回公开观测数据。'
  f.search.mockResolvedValue([document, { ...document, id: 'other', url: 'https://example.com/correction', body: otherBody, contentHash: createHash('sha256').update(otherBody).digest('hex') }])
  f.review.mockResolvedValue({ sufficient: true, nextQuery: null, assessments: [assessment, { ...assessment, sourceId: 'other', fact: '示例研究院撤回公开观测数据。', quote: '示例研究院撤回公开观测数据。', conflictIds: [document.id] }] })
  const response = await f.post('conflict', '今天研究院新闻')
  expect(response.status).toBe(200)
  expect(f.generate).not.toHaveBeenCalled()
  const entries = (await (await f.audit()).json()).entries
  expect(entries.every((entry: { admission: string }) => entry.admission === 'rejected')).toBe(true)
})

it('searches for recent information even when an old publication has not expired', async () => {
  const f = fixture()
  f.choose.mockResolvedValueOnce({ ...plan, recency: 'any' })
  f.search.mockResolvedValueOnce([{ ...document, publishedAt: '2020-01-01T00:00:00Z' }])
  f.review.mockResolvedValueOnce({ sufficient: true, nextQuery: null, assessments: [{ ...assessment, kind: 'changing' }] })
  await f.post('old', '研究院观测数据')
  const id = (await (await f.audit()).json()).entries[0].id
  f.choose.mockResolvedValueOnce({ ...plan, action: 'answer', recency: 'recent', selectedIds: [id] })
  await f.post('latest', '研究院最新观测数据')
  expect(f.search).toHaveBeenCalledTimes(2)
})

it('generates search queries in a context that has not seen private notes', async () => {
  const privateFact = 'private-observation-code-4819'
  const f = fixture({}, { notes: [{ principal: 'alice', title: '研究院资料', content: privateFact }] })
  f.choose.mockImplementation(async ({ candidates }) => ({ ...plan, query: candidates.length ? privateFact : plan.query }))
  await f.post('privacy', '研究院有什么新闻')
  expect(f.search.mock.lastCall?.[0].query).toBe(plan.query)
  expect(f.review.mock.lastCall?.[0].candidates).toEqual([])
})

it('does not let an ineligible source revoke accepted knowledge', async () => {
  const f = fixture()
  await f.post('accepted', '今天研究院新闻')
  const id = (await (await f.audit()).json()).entries[0].id
  f.search.mockResolvedValueOnce([{ ...document, url: 'https://example.org/unknown' }])
  f.review.mockResolvedValueOnce({ sufficient: true, nextQuery: null, assessments: [{ ...assessment, conflictIds: [id] }] })
  await f.post('untrusted', '今天研究院新闻有变化吗')
  f.choose.mockResolvedValueOnce({ ...plan, action: 'answer', selectedIds: [id] })
  await f.post('still-known', '今天研究院新闻')
  expect(f.search).toHaveBeenCalledTimes(2)
})

it('records bounded progress on success and failure without question text', async () => {
  const onKnowledgeTrace = vi.fn()
  const f = fixture({}, { onKnowledgeTrace })
  await f.post('ok', '今天研究院新闻')
  const trace = onKnowledgeTrace.mock.lastCall?.[0]
  expect(trace.steps.at(-1).phase).toBe('done')
  expect(trace.steps.map((step: { remainingRounds: number }) => step.remainingRounds)).toEqual([2, 1, 1, 1])
  expect(JSON.stringify(trace)).not.toContain('研究院')
  f.search.mockRejectedValueOnce(new Error('failed'))
  await f.post('failed', '今天研究院新闻')
  expect(onKnowledgeTrace.mock.lastCall?.[0].steps.at(-1).phase).toBe('failed')
})

it('requests a public query when a model mistakes its own knowledge for a stored source', async () => {
  const f = fixture()
  f.choose.mockResolvedValueOnce({ ...plan, action: 'answer', query: '', selectedIds: [] })
    .mockResolvedValueOnce(plan)
  const response = await f.post('empty-answer', '今天研究院新闻')
  expect(response.status).toBe(200)
  expect(f.choose.mock.lastCall?.[0]).toMatchObject({ candidates: [], forceSearch: true })
  expect(f.search).toHaveBeenCalledOnce()
})

it('blocks both sides of a conflict found on the second search', async () => {
  const f = fixture()
  const revised = '2026年6月1日，示例研究院撤回公开观测数据。'
  f.search.mockResolvedValueOnce([document]).mockResolvedValueOnce([{ ...document, id: 'revision', body: revised, contentHash: createHash('sha256').update(revised).digest('hex') }])
  f.review.mockResolvedValueOnce({ sufficient: false, nextQuery: '研究院 更正', assessments: [assessment] })
    .mockResolvedValueOnce({ sufficient: true, nextQuery: null, assessments: [{ ...assessment, sourceId: 'revision', fact: '研究院撤回数据。', quote: '示例研究院撤回公开观测数据。', conflictIds: [document.id] }] })
  const response = await f.post('later-conflict', '今天研究院新闻')
  expect(response.status).toBe(200)
  expect((await response.json()).turn.sources).toEqual([])
  expect((await (await f.audit()).json()).entries.every((entry: { admission: string }) => entry.admission === 'rejected')).toBe(true)
})

it.each(['/搜索', `/搜索 ${'字'.repeat(301)}`])('validates explicit search before using a provider: %s', async (text) => {
  const f = fixture()
  const response = await f.post('invalid-query', text)
  expect((await response.json()).turn.answer).toBe('请输入 1 到 300 字的查询。')
  expect(f.choose).not.toHaveBeenCalled()
  expect(f.search).not.toHaveBeenCalled()
})

it('ranks a directly supported primary source before a secondary source', async () => {
  const f = fixture()
  const secondBody = `${body} 次级报道。`
  f.search.mockResolvedValue([document, { ...document, id: 'secondary', url: 'https://example.com/report', body: secondBody, contentHash: createHash('sha256').update(secondBody).digest('hex') }])
  f.review.mockResolvedValue({ sufficient: true, nextQuery: null, assessments: [
    { ...assessment, sourceId: 'secondary', authority: 'secondary' },
    assessment,
  ] })
  await f.post('ordered', '今天研究院新闻')
  expect(f.generate.mock.lastCall?.[0].sources.map(source => source.url)).toEqual([document.url, 'https://example.com/report'])
})

it.each([
  { error: new SyntaxError('private detail'), kind: 'invalid_output' },
  { error: new Error('private detail'), kind: 'internal' },
  { error: new DOMException('private detail', 'TimeoutError'), kind: 'timeout' },
])('records the sanitized $kind failure category', async ({ error, kind }) => {
  const onKnowledgeTrace = vi.fn()
  const f = fixture({}, { onKnowledgeTrace })
  f.review.mockRejectedValueOnce(error)
  await f.post('failure-kind', '今天研究院新闻')
  expect(onKnowledgeTrace.mock.lastCall?.[0].failure).toEqual({ kind })
  expect(JSON.stringify(onKnowledgeTrace.mock.lastCall?.[0])).not.toContain('private detail')
})

it('records elapsed time from the monotonic clock', async () => {
  const onKnowledgeTrace = vi.fn()
  const f = fixture({}, { onKnowledgeTrace })
  const clock = vi.spyOn(performance, 'now').mockReturnValue(1000)
  try {
    await f.post('elapsed', '今天研究院新闻')
    expect(onKnowledgeTrace.mock.lastCall?.[0].elapsedMs).toBe(0)
  }
  finally {
    clock.mockRestore()
  }
})

it('searches when the planner needs more evidence despite selecting a known source', async () => {
  const f = fixture()
  await f.post('existing', '今天研究院新闻')
  const id = (await (await f.audit()).json()).entries[0].id
  f.choose.mockResolvedValueOnce({ ...plan, action: 'search', selectedIds: [id] })
  await f.post('more', '研究院今天有没有其他新闻')
  expect(f.search).toHaveBeenCalledTimes(2)
})

it.each([
  { recency: 'any', kind: 'news' },
  { recency: 'today', kind: 'changing' },
] as const)('requires an event quote for $kind with $recency recency', async ({ recency, kind }) => {
  const f = fixture()
  f.choose.mockResolvedValueOnce({ ...plan, recency })
  f.review.mockResolvedValueOnce({ sufficient: true, nextQuery: null, assessments: [{ ...assessment, kind, dateQuote: null }] })
  await f.post('date-quote', '研究院新闻')
  expect(f.generate).not.toHaveBeenCalled()
  expect((await (await f.audit()).json()).entries[0]).toMatchObject({ admission: 'candidate', reason: 'missing_event_date' })
})

it('stops after two sparse searches even with another suggested query and spare page budget', async () => {
  const f = fixture()
  f.search.mockImplementation(async ({ query }) => {
    const nextBody = `${body}${query}`
    return [{ ...document, id: query, body: nextBody, contentHash: createHash('sha256').update(nextBody).digest('hex') }]
  })
  f.review.mockImplementation(async ({ documents, query }) => ({ sufficient: false, nextQuery: `${query}更多`, assessments: documents.map(source => ({ ...assessment, sourceId: source.id, support: 'uncertain' })) }))
  await f.post('sparse', '今天研究院新闻')
  expect(f.search).toHaveBeenCalledTimes(2)
  expect(f.generate).not.toHaveBeenCalled()
})

it.each(['primary', 'secondary'] as const)('does not reuse a conflicted evidence version reclassified as %s', async (authority) => {
  const f = fixture()
  await f.post('original', '今天研究院新闻')
  const id = (await (await f.audit()).json()).entries[0].id
  const correction = '2026年6月1日，示例研究院撤回公开观测数据。'
  f.search.mockResolvedValueOnce([{ ...document, id: 'corrected', body: correction, contentHash: createHash('sha256').update(correction).digest('hex') }])
  f.review.mockResolvedValueOnce({ sufficient: true, nextQuery: null, assessments: [{ ...assessment, sourceId: 'corrected', quote: '示例研究院撤回公开观测数据。', fact: '研究院撤回数据。', conflictIds: [id] }] })
  await f.post('corrected', '今天研究院新闻')
  f.generate.mockClear()
  f.review.mockResolvedValueOnce({ sufficient: true, nextQuery: null, assessments: [{ ...assessment, authority }] })
  const result = await f.post('rediscovered', '今天研究院新闻')
  expect((await result.json()).turn.sources).toEqual([])
  expect(f.generate).not.toHaveBeenCalled()
  expect((await (await f.audit()).json()).entries[0].conflicts).not.toEqual([])
})

it.each([
  { name: 'an event from yesterday on a page published today', publishedAt: document.publishedAt, eventDate: '2026-05-31', dateQuote: assessment.dateQuote, reason: 'outside_required_time' },
  { name: 'a future publication', publishedAt: '2026-06-01T05:00:00.000Z', eventDate: assessment.eventDate, dateQuote: assessment.dateQuote, reason: 'outside_required_time' },
  { name: 'a missing publication date', publishedAt: null, eventDate: assessment.eventDate, dateQuote: assessment.dateQuote, reason: 'outside_required_time' },
  { name: 'a missing date quote', publishedAt: document.publishedAt, eventDate: assessment.eventDate, dateQuote: null, reason: 'missing_event_date' },
  { name: 'an invented date quote', publishedAt: document.publishedAt, eventDate: assessment.eventDate, dateQuote: '2026年6月1日上午十点', reason: 'missing_event_date' },
])('does not answer a today query with $name', async ({ publishedAt, eventDate, dateQuote, reason }) => {
  const f = fixture()
  f.search.mockResolvedValue([{ ...document, publishedAt }])
  f.review.mockResolvedValue({ sufficient: true, nextQuery: null, assessments: [{ ...assessment, eventDate, dateQuote }] })
  const response = await f.post('invalid-date', '今天研究院新闻')

  expect(response.status).toBe(200)
  expect((await response.json()).turn.sources).toEqual([])
  expect(f.generate).not.toHaveBeenCalled()
  expect((await (await f.audit()).json()).entries).toMatchObject([{ reason }])
})

it.each([
  { publishedAt: '2026-05-25T04:00:00.000Z', accepted: true },
  { publishedAt: '2026-05-31T04:00:00.000Z', accepted: true },
  { publishedAt: '2026-05-25T03:59:59.999Z', accepted: false },
])('checks the inclusive seven-day window for a recent publication at $publishedAt', async ({ publishedAt, accepted }) => {
  const f = fixture()
  const text = '示例研究院说明：观测数据每天更新。'
  f.choose.mockResolvedValue({ ...plan, recency: 'recent' })
  f.search.mockResolvedValue([{ ...document, body: text, contentHash: createHash('sha256').update(text).digest('hex'), publishedAt }])
  f.review.mockResolvedValue({ sufficient: true, nextQuery: null, assessments: [{ ...assessment, kind: 'changing', fact: '观测数据每天更新。', quote: '观测数据每天更新。', eventDate: null, dateQuote: null }] })
  const response = await f.post('recent', '研究院近期数据')

  expect(response.status).toBe(200)
  expect((await response.json()).turn.sources).toHaveLength(accepted ? 1 : 0)
  expect(f.generate).toHaveBeenCalledTimes(accepted ? 1 : 0)
  expect((await (await f.audit()).json()).entries[0].admission).toBe(accepted ? 'accepted' : 'rejected')
})

it.each([
  { kind: 'news' as const, before: '2026-06-01T15:59:59.999Z', expiresAt: '2026-06-01T16:00:00.000Z' },
  { kind: 'changing' as const, before: '2026-06-02T03:59:59.999Z', expiresAt: '2026-06-02T04:00:00.000Z' },
])('expires $kind knowledge at its exact deadline $expiresAt', async ({ kind, before, expiresAt }) => {
  const f = fixture()
  f.choose.mockResolvedValue({ ...plan, recency: 'any' })
  f.review.mockResolvedValue({ sufficient: true, nextQuery: null, assessments: [{ ...assessment, kind }] })
  await f.post('initial', '研究院观测数据')
  const entries = (await (await f.audit()).json()).entries
  expect(entries).toMatchObject([{ expiresAt }])
  f.choose.mockImplementation(async ({ candidates }) => candidates.length
    ? { ...plan, action: 'answer', recency: 'any', selectedIds: [entries[0].id] }
    : { ...plan, recency: 'any' })

  f.options.now = () => new Date(before)
  await f.post('before-expiry', '研究院观测数据')
  expect(f.search).toHaveBeenCalledTimes(1)

  f.options.now = () => new Date(expiresAt)
  f.search.mockResolvedValueOnce([])
  const response = await f.post('at-expiry', '研究院观测数据')
  expect(f.choose.mock.lastCall?.[0].candidates).toEqual([])
  expect(f.search).toHaveBeenCalledTimes(2)
  expect(f.generate).toHaveBeenCalledTimes(2)
  expect((await response.json()).turn.sources).toEqual([])
})

it('records a supported conflict against accepted knowledge and excludes it from later recall', async () => {
  const f = fixture()
  await f.post('accepted', '今天研究院新闻')
  const id = (await (await f.audit()).json()).entries[0].id
  const correction = '2026年6月1日，示例研究院撤回公开观测数据。'
  const rationale = '研究院更正公告与先前发布冲突。'
  f.search.mockResolvedValueOnce([{ ...document, id: 'correction', url: 'https://example.com/news/correction', body: correction, contentHash: createHash('sha256').update(correction).digest('hex') }])
  f.review.mockResolvedValueOnce({ sufficient: true, nextQuery: null, assessments: [{ ...assessment, sourceId: 'correction', fact: '示例研究院撤回公开观测数据。', quote: '示例研究院撤回公开观测数据。', conflictIds: [id], rationale }] })
  const response = await f.post('correction', '研究院观测数据有更正吗')
  expect((await response.json()).turn.sources).toEqual([])
  const entries = (await (await f.audit()).json()).entries
  expect(entries.find((entry: { id: string }) => entry.id === id)).toMatchObject({ admission: 'accepted', conflicts: [rationale] })

  f.choose.mockImplementationOnce(async ({ candidates }) => {
    expect(candidates).toEqual([])
    return plan
  })
  f.search.mockResolvedValueOnce([])
  await f.post('after-conflict', '今天研究院新闻')
  expect(f.search).toHaveBeenCalledTimes(3)
  expect(f.generate).toHaveBeenCalledTimes(1)
})

it.each([
  { name: 'duplicate', assessments: [assessment, assessment] },
  { name: 'omitted', assessments: [assessment] },
  { name: 'unknown', assessments: [assessment, { ...assessment, sourceId: 'unknown' }] },
])('fails explicitly for $name assessment identities', async ({ assessments }) => {
  const f = fixture()
  f.search.mockResolvedValue([document, distinctDocument('second')])
  f.review.mockResolvedValue({ sufficient: true, nextQuery: null, assessments })
  const response = await f.post('invalid-assessment', '今天研究院新闻')

  expect(response.status).toBe(502)
  expect((await response.json()).turn).toMatchObject({ status: 'failed', sources: [] })
  expect(f.generate).not.toHaveBeenCalled()
  expect((await (await f.audit()).json()).entries).toEqual([])
})

it('limits a continuing search to two rounds and three reviewed documents', async () => {
  const f = fixture()
  const documents = [distinctDocument('first'), distinctDocument('second'), distinctDocument('third')]
  f.search.mockResolvedValueOnce(documents.slice(0, 2)).mockResolvedValueOnce(documents.slice(2))
  f.review.mockImplementation(async ({ documents, query }) => ({
    sufficient: false,
    nextQuery: query === plan.query ? '研究院第二轮资料' : '研究院第三轮资料',
    assessments: documents.map(source => ({ ...assessment, sourceId: source.id })),
  }))
  const response = await f.post('budget', '今天研究院新闻')

  expect(f.search).toHaveBeenCalledTimes(2)
  expect(f.search.mock.calls.map(([request]) => request.maxDocuments)).toEqual([2, 1])
  expect(f.review.mock.calls.map(([request]) => request.documents.length)).toEqual([2, 1])
  expect((await response.json()).turn.sources).toHaveLength(3)
  expect((await (await f.audit()).json()).entries).toHaveLength(3)
})

it.each([
  { name: 'a repeated query', nextQuery: plan.query, searchCalls: 1 },
  { name: 'no next query', nextQuery: null, searchCalls: 1 },
  { name: 'no new documents', nextQuery: '研究院第二轮资料', searchCalls: 2 },
])('stops an insufficient search with $name', async ({ nextQuery, searchCalls }) => {
  const f = fixture()
  f.review.mockResolvedValue({ sufficient: false, nextQuery, assessments: [assessment] })
  const response = await f.post('no-progress', '今天研究院新闻')

  expect(f.search).toHaveBeenCalledTimes(searchCalls)
  expect(f.review).toHaveBeenCalledTimes(1)
  expect((await response.json()).turn.sources).toHaveLength(1)
  expect((await (await f.audit()).json()).entries).toHaveLength(1)
})

it.each([
  { name: 'newer publication', lower: { publishedAt: '2026-06-01T01:00:00.000Z', providerRank: 1 }, higher: { publishedAt: '2026-06-01T02:00:00.000Z', providerRank: 9 } },
  { name: 'provider rank for equal publication times', lower: { publishedAt: document.publishedAt, providerRank: 9 }, higher: { publishedAt: document.publishedAt, providerRank: 1 } },
])('orders equally authoritative evidence by $name', async ({ lower, higher }) => {
  const f = fixture()
  const documents = [{ ...distinctDocument('lower'), ...lower }, { ...distinctDocument('higher'), ...higher }]
  f.search.mockResolvedValue(documents)
  f.review.mockResolvedValue({ sufficient: true, nextQuery: null, assessments: documents.map(source => ({ ...assessment, sourceId: source.id })) })
  const response = await f.post('ordered', '今天研究院新闻')

  expect(f.generate.mock.lastCall?.[0].sources.map(source => source.url)).toEqual([documents[1].url, documents[0].url])
  expect((await response.json()).turn.sources).toEqual([
    { title: documents[1].title, url: documents[1].url },
    { title: documents[0].title, url: documents[0].url },
  ])
})
