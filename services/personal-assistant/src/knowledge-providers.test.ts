import { createHash } from 'node:crypto'

import { afterEach, expect, it, vi } from 'vitest'

import { makeKnowledgeProviders, makeKnowledgeSearch } from './knowledge-providers'

afterEach(() => vi.unstubAllGlobals())

const now = '2026-06-01T04:00:00.000Z'
const input = { query: '公开主题', recency: 'today' as const, now, signal: new AbortController().signal, maxDocuments: 2 }

it('requests full text without a generated answer and normalizes source identities', async () => {
  const transport = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ results: [
    { title: '公告', url: 'https://example.com/news?utm_source=search&b=2&a=1#section', content: '摘要', raw_content: '  真实正文  ', published_date: '2026-06-01T00:00:00Z', score: 0.9 },
    { title: '重复', url: 'https://example.com/news?a=1&b=2', content: '摘要' },
    { title: '不安全', url: 'https://user:password@example.com/news', content: '摘要' },
    { title: '摘要', url: 'https://example.com/summary', content: '摘要', published_date: 'invalid' },
  ] })).mockResolvedValueOnce(Response.json({ results: [{ url: 'https://example.com/news?a=1&b=2', raw_content: '  真实正文  ' }], failed_results: [{ url: 'https://example.com/summary', error: 'unavailable' }] }))
  const documents = await makeKnowledgeSearch('fixture-search-key', transport, ['example.com'])(input)
  const [url, request] = transport.mock.calls[0]
  expect(url).toBe('https://api.tavily.com/search')
  expect(request).toMatchObject({ redirect: 'error', headers: { Authorization: 'Bearer fixture-search-key' } })
  expect(JSON.parse(String(request?.body))).toEqual({ query: '公开主题', max_results: 5, include_domains: ['example.com'], include_answer: false, include_raw_content: false, include_published_date: true, topic: 'news', time_range: 'day' })
  expect(JSON.parse(String(transport.mock.calls[1][1]?.body))).toMatchObject({ urls: ['https://example.com/news?a=1&b=2', 'https://example.com/summary'] })
  expect(documents).toHaveLength(2)
  expect(documents[0]).toMatchObject({ title: '公告', content: '摘要', providerRank: 1, providerScore: 0.9, url: 'https://example.com/news?a=1&b=2', body: '真实正文', publishedAt: '2026-06-01T00:00:00.000Z', fetchedAt: now, contentHash: createHash('sha256').update('真实正文').digest('hex') })
  expect(documents[1]).toMatchObject({ body: null, contentHash: null, publishedAt: null })
})

it.each([429, 500])('exposes HTTP %s without including credentials or response bodies', async (status) => {
  const transport = vi.fn<typeof fetch>().mockResolvedValue(new Response('private provider details', { status }))
  await expect(makeKnowledgeSearch('fixture-secret', transport, ['example.com'])(input)).rejects.toThrow(`Knowledge provider returned HTTP ${status}`)
})

it('parses the RFC publication dates returned by news search', async () => {
  const transport = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ results: [
    { title: '公告', url: 'https://example.com/news', content: '摘要', published_date: 'Mon, 01 Jun 2026 01:00:00 GMT' },
  ] })).mockResolvedValueOnce(Response.json({ results: [], failed_results: [{ url: 'https://example.com/news', error: 'unavailable' }] }))
  const documents = await makeKnowledgeSearch('fixture-key', transport, ['example.com'])(input)
  expect(documents[0].publishedAt).toBe('2026-06-01T01:00:00.000Z')
})

it('rejects malformed provider output and retains caller cancellation', async () => {
  const transport = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ results: [{ title: 'missing URL' }] }))
  const controller = new AbortController()
  controller.abort()
  await expect(makeKnowledgeSearch('fixture-secret', transport, ['example.com'])({ ...input, signal: controller.signal })).rejects.toThrow()
  expect(transport.mock.lastCall?.[1]?.signal?.aborted).toBe(true)
})

it.each([undefined, 'disabled'] as const)('validates model decisions with optional thinking mode %s', async (thinking) => {
  const plan = { action: 'chat', query: '', recency: 'any', selectedIds: [], reason: '闲聊' }
  const transport = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
    choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(plan) } }],
    usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
  }))
  vi.stubGlobal('fetch', transport)
  const providers = makeKnowledgeProviders({ baseUrl: 'https://example.com/v1', key: 'fixture-model-key', model: 'fixture-model', thinking }, 'fixture-search-key', ['example.com'])
  expect(await providers.plan({ question: '你好', now, candidates: [], forceSearch: false, signal: input.signal })).toEqual(plan)
  const [url, request] = transport.mock.lastCall!
  expect(String(url)).toBe('https://example.com/v1/chat/completions')
  const sent = JSON.parse(String(request?.body))
  expect(sent.model).toBe('fixture-model')
  expect(sent.max_tokens).toBe(8192)
  expect(sent.thinking).toEqual(thinking ? { type: thinking } : undefined)
  expect(JSON.parse(sent.messages[1].content)).toEqual({ question: '你好', now, candidates: [], forceSearch: false, trustedHosts: ['example.com'] })
  expect(String(request?.body)).not.toContain('fixture-model-key')
  transport.mockResolvedValueOnce(Response.json({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '{"action":"execute"}' } }], usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 } }))
  await expect(providers.plan({ question: '你好', now, candidates: [], forceSearch: false, signal: input.signal })).rejects.toThrow()
  transport.mockResolvedValueOnce(Response.json({ choices: [{ finish_reason: 'length', message: { role: 'assistant', content: JSON.stringify(plan) } }], usage: { prompt_tokens: 10, completion_tokens: 8192, total_tokens: 8202 } }))
  await expect(providers.plan({ question: '你好', now, candidates: [], forceSearch: false, signal: input.signal })).rejects.toThrow('Incomplete knowledge decision')
})

it('extracts only the remaining document budget and ranks configured sources before extraction', async () => {
  const transport = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ results: Array.from({ length: 5 }, (_, index) => ({
    title: 'result',
    url: index === 4 ? 'https://example.com/primary' : `https://example.org/${index}`,
    content: 'summary',
  })) })).mockResolvedValueOnce(Response.json({ results: [{ url: 'https://example.com/primary', raw_content: 'official evidence' }], failed_results: [] }))
  const documents = await makeKnowledgeSearch('fixture', transport, ['example.com'])({ ...input, maxDocuments: 1 })
  expect(JSON.parse(String(transport.mock.calls[1][1]?.body)).urls).toEqual(['https://example.com/primary'])
  expect(documents).toHaveLength(1)
  expect(documents[0].body).toBe('official evidence')
})

it.each(['any', 'recent'] as const)('uses the requested time range for %s search and preserves provider order and zero scores', async (recency) => {
  const transport = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ results: [
    { title: 'first', url: 'https://example.com/first', content: 'first summary', score: 0 },
    { title: 'second', url: 'https://example.com/second', content: 'second summary', score: 0.1 },
  ] })).mockResolvedValueOnce(Response.json({ results: [], failed_results: [] }))
  const documents = await makeKnowledgeSearch('fixture', transport, ['example.com'])({ ...input, recency })
  expect(JSON.parse(String(transport.mock.calls[0][1]?.body))).toMatchObject({ topic: recency === 'any' ? 'general' : 'news' })
  expect(JSON.parse(String(transport.mock.calls[0][1]?.body)).time_range).toBe(recency === 'recent' ? 'week' : undefined)
  expect(documents.map(document => [document.title, document.providerRank, document.providerScore, document.body])).toEqual([['first', 1, 0, null], ['second', 2, 0.1, null]])
})

it.each(['http://example.com/plain', 'https://user@example.com/private', 'invalid-url'])('does not extract an ineligible URL: %s', async (url) => {
  const transport = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ results: [{ title: 'invalid', url, content: 'summary' }] }))
  expect(await makeKnowledgeSearch('fixture', transport, ['example.com'])(input)).toEqual([])
  expect(transport).toHaveBeenCalledOnce()
})

it('04: filters returned hosts exactly before spending the extraction budget', async () => {
  const urls = [
    'https://sub.example.com/news',
    'https://example.com.untrusted.example/news',
    'https://notexample.com/news',
    'https://example.com/allowed',
    'https://example.org/allowed',
  ]
  const transport = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({
    results: urls.map(url => ({ title: '公告', url, content: '摘要' })),
  })).mockResolvedValueOnce(Response.json({ results: [], failed_results: [] }))
  const documents = await makeKnowledgeSearch('fixture', transport, ['example.com', 'example.org'])(input)

  expect(JSON.parse(String(transport.mock.calls[0][1]?.body)).include_domains).toEqual(['example.com', 'example.org'])
  expect(JSON.parse(String(transport.mock.calls[1][1]?.body)).urls).toEqual(urls.slice(3))
  expect(documents.map(document => [document.url, document.providerRank])).toEqual([[urls[3], 4], [urls[4], 5]])
})

it.each([{ name: 'omitted', hosts: undefined }, { name: 'empty', hosts: [] }])('04: skips discovery and extraction when source hosts are $name', async ({ hosts }) => {
  const transport = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ results: [] }))

  expect(await makeKnowledgeSearch('fixture', transport, hosts)(input)).toEqual([])
  expect(transport).not.toHaveBeenCalled()
})

it('04: skips extraction when the provider returns only unconfigured hosts', async () => {
  const transport = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ results: [
    { title: '公告', url: 'https://example.org/unconfigured', content: '摘要' },
  ] })).mockResolvedValueOnce(Response.json({ results: [], failed_results: [] }))

  expect(await makeKnowledgeSearch('fixture', transport, ['example.com'])(input)).toEqual([])
  expect(transport).toHaveBeenCalledOnce()
})

it('sends evidence review through the model boundary and rejects an upstream failure', async () => {
  const review = { sufficient: false, nextQuery: null, assessments: [] }
  const transport = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: `\`\`\`json\n${JSON.stringify(review)}\n\`\`\`` } }], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } }))
  vi.stubGlobal('fetch', transport)
  const providers = makeKnowledgeProviders({ baseUrl: 'https://example.com/v1/', key: 'fixture', model: 'fixture' }, 'fixture', ['example.com'])
  expect(await providers.review({ question: '公开问题', query: '公开查询', recency: 'any', now, documents: [], candidates: [], signal: input.signal })).toEqual(review)
  expect(JSON.parse(JSON.parse(String(transport.mock.lastCall?.[1]?.body)).messages[1].content)).toMatchObject({ question: '公开问题', documents: [], trustedHosts: ['example.com'] })
  transport.mockResolvedValueOnce(new Response('private upstream details', { status: 502 }))
  await expect(providers.plan({ question: '公开问题', now, candidates: [], forceSearch: false, signal: input.signal })).rejects.toMatchObject({ status: 502 })
  transport.mockResolvedValueOnce(Response.json({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: null } }], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } }))
  await expect(providers.plan({ question: '公开问题', now, candidates: [], forceSearch: false, signal: input.signal })).rejects.toBeInstanceOf(SyntaxError)
})
