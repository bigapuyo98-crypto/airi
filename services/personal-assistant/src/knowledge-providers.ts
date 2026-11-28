import type { KnowledgeProviders, SearchDocument, SearchRequest } from './knowledge-contract'

import { createHash } from 'node:crypto'

import { generateText } from '@xsai/generate-text'
import { isValid, parse, parseISO } from 'date-fns'

import * as v from 'valibot'

import { KnowledgeProviderError, planSchema, reviewSchema } from './knowledge-contract'
import { planPrompt, reviewPrompt } from './knowledge-prompts'

const responseSchema = v.object({ results: v.pipe(v.array(v.object({
  title: v.string(),
  url: v.string(),
  content: v.string(),
  raw_content: v.optional(v.nullable(v.string())),
  score: v.optional(v.number()),
  published_date: v.optional(v.nullable(v.string())),
})), v.maxLength(20)) })
const extractSchema = v.object({
  results: v.array(v.object({ url: v.string(), raw_content: v.string() })),
  failed_results: v.array(v.object({ url: v.string(), error: v.string() })),
})

/**
 * Tavily 的 general 与 news 日期分别接受 ISO 和 RFC 2822。未知格式保留为空。
 * @example publicationDate('Mon, 01 Jun 2026 01:00:00 GMT') // => '2026-06-01T01:00:00.000Z'
 */
function publicationDate(value: string | null | undefined) {
  if (!value)
    return null
  const iso = parseISO(value)
  const date = isValid(iso) ? iso : parse(value.replace(/ GMT$/, ' +0000'), 'EEE, dd MMM yyyy HH:mm:ss xx', new Date(0))
  return isValid(date) ? date.toISOString() : null
}

/**
 * 来源身份忽略片段和跟踪参数，同一页面只读取一次。
 * @example canonicalUrl('https://example.com/?utm_source=x#top') // => 'https://example.com/'
 */
function canonicalUrl(value: string) {
  const url = URL.parse(value)
  if (!url || url.protocol !== 'https:' || url.username || url.password)
    return null
  url.hash = ''
  for (const name of [...url.searchParams.keys()]) {
    if (name.startsWith('utm_') || ['fbclid', 'gclid'].includes(name))
      url.searchParams.delete(name)
  }
  url.searchParams.sort()
  return url.href
}

function searchDocuments(results: v.InferOutput<typeof responseSchema>['results'], now: string): SearchDocument[] {
  const urls = new Set<string>()
  return results.slice(0, 5).flatMap((result, index) => {
    const url = canonicalUrl(result.url)
    if (!url || urls.has(url))
      return []
    urls.add(url)
    return [{ id: createHash('sha256').update(url).digest('hex'), title: result.title.slice(0, 200), url, content: result.content.slice(0, 2500), body: null, providerRank: index + 1, providerScore: result.score ?? null, publishedAt: publicationDate(result.published_date), fetchedAt: now, contentHash: null }]
  })
}

/** 搜索元数据先筛选，只有额度内的 URL 才读取正文；失败页保留摘要且不具备入库资格。 */
class TavilySearch {
  constructor(private readonly key: string, private readonly requestFetch: typeof fetch, private readonly trustedHosts: string[]) {}

  async search({ query, recency, now, signal, maxDocuments }: SearchRequest): Promise<SearchDocument[]> {
    if (!this.trustedHosts.length)
      return []
    const { results } = v.parse(responseSchema, await this.request('search', { query, max_results: 5, include_domains: this.trustedHosts, include_answer: false, include_raw_content: false, include_published_date: true, topic: recency === 'any' ? 'general' : 'news', ...(recency === 'today' ? { time_range: 'day' } : recency === 'recent' ? { time_range: 'week' } : {}) }, signal))
    const selected = searchDocuments(results, now).filter(document => this.trustedHosts.includes(new URL(document.url).hostname)).slice(0, maxDocuments)
    if (selected.length)
      await this.extract(selected, signal)
    return selected
  }

  private async request(endpoint: 'search' | 'extract', body: unknown, signal: AbortSignal) {
    const response = await this.requestFetch(`https://api.tavily.com/${endpoint}`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${this.key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      redirect: 'error',
    })
    if (!response.ok)
      throw new KnowledgeProviderError(response.status)
    return response.json() as Promise<unknown>
  }

  private async extract(selected: SearchDocument[], signal: AbortSignal) {
    const extracted = v.parse(extractSchema, await this.request('extract', { urls: selected.map(document => document.url), format: 'text', extract_depth: 'basic', timeout: 10 }, signal))
    const failures = new Set(extracted.failed_results.map(result => canonicalUrl(result.url)))
    for (const document of selected) {
      if (failures.has(document.url))
        continue
      const body = extracted.results.find(result => canonicalUrl(result.url) === document.url)?.raw_content.trim().slice(0, 16_000) || null
      document.body = body
      document.contentHash = body ? createHash('sha256').update(body).digest('hex') : null
    }
  }
}

/** Tavily 搜索并读取正文，外部查询不包含人设、记忆和聊天记录。 */
export function makeKnowledgeSearch(key: string, requestFetch: typeof fetch = fetch, trustedHosts: string[] = []) {
  const provider = new TavilySearch(key, requestFetch, trustedHosts)
  return provider.search.bind(provider)
}

/** 统一装配语义决策上下文；输出先校验协议，再由知识模块执行。 */
export function makeKnowledgeProviders(config: { baseUrl: string, key: string, model: string, thinking?: 'enabled' | 'disabled' }, key: string, trustedHosts: string[]): KnowledgeProviders {
  const baseURL = new URL(config.baseUrl.endsWith('/') ? config.baseUrl : `${config.baseUrl}/`)
  const decide = async (prompt: string, input: unknown, signal: AbortSignal) => {
    // 推理 token 与 JSON 共用预算，评审正文时需要同时容纳两者。
    const { text, finishReason } = await generateText({ baseURL, apiKey: config.key, model: config.model, maxTokens: 8192, ...(config.thinking ? { thinking: { type: config.thinking } } : {}), abortSignal: AbortSignal.any([signal, AbortSignal.timeout(45_000)]), fetch: async (url: URL, init: RequestInit) => {
      const response = await fetch(url, { ...init, redirect: 'error' })
      if (!response.ok)
        throw new KnowledgeProviderError(response.status)
      return response
    }, messages: [{ role: 'system', content: prompt }, { role: 'user', content: JSON.stringify(input) }] })
    if (!text?.trim() || finishReason === 'length')
      throw new SyntaxError('Incomplete knowledge decision')
    const value: unknown = JSON.parse(text.trim().replace(/^```(?:json)?\s*|\s*```$/g, ''))
    return value
  }
  return {
    model: config.model,
    trustedHosts,
    search: makeKnowledgeSearch(key, fetch, trustedHosts),
    plan: async ({ signal, ...input }) => v.parse(planSchema, await decide(`${planPrompt}\n本步允许动作：${input.forceSearch ? 'search' : input.candidates.length ? planSchema.entries.action.options.join(', ') : 'chat, search'}。`, { ...input, trustedHosts }, signal)),
    review: async ({ signal, ...input }) => v.parse(reviewSchema, await decide(reviewPrompt, { ...input, trustedHosts }, signal)),
  }
}
