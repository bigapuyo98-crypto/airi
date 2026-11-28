import type { Principal } from './config'
import type { Channel, SourceRef, Turn } from './history'
import type { KnowledgeProviders, KnowledgeStage, KnowledgeTrace } from './knowledge-contract'
import type { StickerMeta, StickerRef } from './stickers'

import { createHash, timingSafeEqual } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'

import * as v from 'valibot'

import { messageIdSchema, openHistory } from './history'
import { KnowledgeEngine } from './knowledge'
import { KnowledgeStore } from './knowledge-store'
import { extractSticker } from './stickers'

export const webPrefix = '/airi'
const assistantPrefix = `${webPrefix}/assistant`
const messageText = v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(4000))
const browserMessage = v.strictObject({ id: messageIdSchema, text: messageText })
const dingTalkMessage = v.object({
  senderCorpId: v.string(),
  senderStaffId: v.string(),
  conversationType: v.literal('1'),
  msgtype: v.literal('text'),
  msgId: messageIdSchema,
  text: v.object({ content: messageText }),
})

type TurnOwner = Pick<Principal, 'id' | 'contextExclusions'>

export interface Source extends SourceRef { content: string }

export interface ModelInput {
  text: string
  persona: string
  history: Turn[]
  memories: string[]
  sources: Source[]
  sourceType: 'web' | 'notes' | null
  stickers?: StickerMeta[]
}

export interface AssistantOptions {
  dbPath: string
  principals: Principal[]
  persona: string
  generate: (input: ModelInput) => Promise<string>
  search?: (query: string) => Promise<Source[]>
  knowledgeProviders?: KnowledgeProviders
  onKnowledgeTrace?: (trace: KnowledgeTrace) => void
  now?: () => Date
  notes?: (Source & { principal: string })[]
  stickers?: StickerMeta[]
}

class ConflictingMessage extends Error {}
class AssistantBusy extends Error {}

function digest(key: string) {
  return createHash('sha256').update(key).digest()
}

function publicSource({ title, url }: Source): SourceRef {
  return url ? { title, url } : { title }
}

const noteStopWords = new Set((
  '能不能 有没有 是不是 为什么 怎么样 一下 怎么 什么 可以 聊聊 说说 帮我 请问 '
  + '关于 那个 这个 就是 多少 哪里 觉得 今天 现在 知道 告诉 给我 没有 历史 中国 朝代 故事 你好 过得 '
  + 'how what who why where when are you the and for with this that about '
  + 'can please tell was were will would could should your have has had not'
).split(' '))
const hanWord = /^\p{Script=Han}{2,}$/u
const hanChar = /^\p{Script=Han}$/u
const noteSegmenter = new Intl.Segmenter('zh', { granularity: 'word' })

/** 标题命中的权重高于正文。短词和问句套语不参与评分。 */
function recallNotes<T extends Source>(ownedNotes: T[], query: string): T[] {
  const text = query.toLowerCase()
  const topic = text.replace(/^[\s\p{P}]+|[\s\p{P}]+$/gu, '').replace(/^(?:(?:聊聊|说说|聊一下|帮我|请问)[\s\p{P}]*)+/u, '')
  const substrings = new Set<string>()
  const english = new Set<string>()
  for (const word of text.match(/[a-z0-9]+/g) ?? []) {
    if (word.length >= 3 && /[a-z]/.test(word) && !noteStopWords.has(word))
      english.add(word)
  }
  for (const run of topic.match(/\p{Script=Han}{2,}/gu) ?? []) {
    if (!noteStopWords.has(run))
      substrings.add(run)
    // 分词字典不一定认识人名。保留相邻的单字，例如“于谦”。
    let adjacent = ''
    for (const { segment } of noteSegmenter.segment(run)) {
      if (hanChar.test(segment)) {
        adjacent += segment
        continue
      }
      if (hanWord.test(adjacent) && !noteStopWords.has(adjacent))
        substrings.add(adjacent)
      adjacent = ''
      if (hanWord.test(segment) && !noteStopWords.has(segment))
        substrings.add(segment)
    }
    if (hanWord.test(adjacent) && !noteStopWords.has(adjacent))
      substrings.add(adjacent)
  }
  if (!substrings.size && !english.size)
    return []
  for (const phrase of [text, topic]) {
    if (phrase.length >= 2 && !noteStopWords.has(phrase) && /\p{Script=Han}/u.test(phrase))
      substrings.add(phrase)
  }
  const scoreText = (value: string) => {
    const candidate = value.toLowerCase()
    const words = english.size ? new Set(candidate.match(/[a-z0-9]+/g)) : null
    let score = 0
    for (const term of substrings)
      score += Number(candidate.includes(term))
    for (const term of english)
      score += Number(words?.has(term) === true)
    return score
  }
  const scored = ownedNotes.map(note => ({ note, score: scoreText(note.title) * 3 + scoreText(note.content) }))
    .filter(entry => entry.score > 0)
    .sort((left, right) => right.score - left.score)
  return scored.slice(0, 3).map(entry => entry.note)
}

/** 网页和钉钉复用同一份持久化历史。渠道只能提交本轮输入和外部消息标识。 */
export function createApp(options: AssistantOptions) {
  const principals = options.principals.map(({ key, ...principal }) => ({ ...principal, keyHash: digest(key) }))
  const db = new DatabaseSync(options.dbPath)
  const store = (() => {
    try {
      return openHistory(db)
    }
    catch (error) {
      db.close()
      throw error
    }
  })()
  const knowledgeStore = new KnowledgeStore(db)
  const knowledge = options.knowledgeProviders && new KnowledgeEngine(options.knowledgeProviders, knowledgeStore, options.onKnowledgeTrace)
  const notes = options.notes ?? []
  const noStickers: StickerMeta[] = []
  const stickers = options.stickers ?? noStickers
  const queues = new Map<string, { tail: Promise<unknown>, count: number }>()
  const work = new Map<string, Promise<Turn>>()

  async function answer({ id: owner, contextExclusions }: TurnOwner, text: string, onProgress?: (stage: KnowledgeStage) => void): Promise<{ answer: string, sources: SourceRef[], sticker: StickerRef | null }> {
    const [command] = text.split(/\s+/, 1)
    const query = text.slice(command.length).trim()
    if ((command === '/搜索' || command === '/知识') && (!query || query.length > 300))
      return { answer: '请输入 1 到 300 字的查询。', sources: [], sticker: null }
    const memories = store.memories(owner)
    if (command === '/记住') {
      if (!query || query.length > 500)
        return { answer: '请输入要记住的内容，最多 500 字。', sources: [], sticker: null }
      if (memories.length >= 50)
        return { answer: '已保存 50 条记忆。请用 /记忆 查看并删除不再需要的条目。', sources: [], sticker: null }
      store.remember(owner, query)
      return { answer: '已记住。', sources: [], sticker: null }
    }
    if (command === '/记忆')
      return { answer: memories.map(({ id, text }) => `${id}. ${text}`).join('\n') || '暂无长期记忆。', sources: [], sticker: null }
    if (command === '/忘记') {
      const id = Number(query)
      const removed = /^\d+$/.test(query) && Number.isSafeInteger(id) && store.forget(owner, id)
      return { answer: removed ? '已删除该长期记忆。' : '没有找到该记忆。请用 /记忆 查看编号。', sources: [], sticker: null }
    }
    if (knowledge && command !== '/知识') {
      const now = (options.now?.() ?? new Date()).toISOString()
      const ownedNotes = notes.filter(note => note.principal === owner).map(note => ({
        id: `note:${digest(JSON.stringify([note.title, note.content])).toString('hex')}`,
        title: note.title,
        content: note.content,
        eventDate: null,
        publishedAt: null,
        expiresAt: null,
        kind: 'note' as const,
      }))
      const candidates = recallNotes([...ownedNotes, ...knowledgeStore.list(owner, now)], text)
      const resolved = await knowledge.resolve(owner, command === '/搜索' ? query : text, candidates, now, command === '/搜索', onProgress)
      if (resolved.mode !== 'chat') {
        if (resolved.notice)
          return { answer: resolved.notice, sources: [], sticker: null }
        const sourceType = resolved.sources.some(source => 'url' in source && source.url) ? 'web' : 'notes'
        onProgress?.('summarizing')
        const response = await options.generate({ text: command === '/搜索' ? query : text, persona: options.persona, history: [], memories: [], sources: resolved.sources, sourceType, stickers: noStickers })
        if (!response.trim())
          throw new Error('Model returned no text')
        return { answer: response.replace(/https?:\/\/[^\s<>]+/giu, '[链接见来源]'), sources: resolved.sources.map(publicSource), sticker: null }
      }
    }
    const sourceType = command === '/搜索' ? 'web' : command === '/知识' ? 'notes' : null
    let sources: Source[]
    if (sourceType === 'web') {
      if (!options.search)
        return { answer: '尚未配置联网搜索。', sources: [], sticker: null }
      onProgress?.('searching')
      sources = (await options.search(query)).slice(0, 5)
    }
    else {
      const ownedNotes = notes.filter(note => note.principal === owner)
      sources = sourceType === 'notes'
        ? ownedNotes.filter(note => `${note.title}\n${note.content}`.toLowerCase().includes(query.toLowerCase())).slice(0, 5)
        : recallNotes(ownedNotes, text)
    }
    if (sourceType && !sources.length)
      return { answer: '没有查到匹配的资料。', sources: [], sticker: null }
    const availableStickers = sourceType ? noStickers : stickers
    if (sourceType)
      onProgress?.('summarizing')
    const rawResponse = await options.generate({
      text: sourceType ? query : text,
      persona: options.persona,
      history: sourceType ? [] : store.context(owner, contextExclusions),
      memories: sourceType ? [] : memories.map(entry => entry.text),
      sources: sources.map(({ title, content, url }) => ({ title, content, url })),
      sourceType,
      stickers: availableStickers,
    })
    const extracted = availableStickers.length ? extractSticker(rawResponse, availableStickers) : { text: rawResponse, sticker: null }
    const finalText = extracted.text || extracted.sticker?.label
    if (!finalText?.trim())
      throw new Error('Model returned no text')
    return {
      answer: sourceType ? finalText.replace(/https?:\/\/[^\s<>]+/giu, '[链接见来源]') : finalText,
      sources: sourceType ? sources.map(publicSource) : [],
      sticker: extracted.sticker ? { id: extracted.sticker.id, label: extracted.sticker.label } : null,
    }
  }

  function submit(principal: TurnOwner, channel: Channel, id: string, text: string, onProgress?: (stage: KnowledgeStage) => void) {
    const owner = principal.id
    const key = JSON.stringify([owner, channel, id])
    const previous = store.find(owner, channel, id)
    if (previous) {
      if (previous.text !== text)
        throw new ConflictingMessage()
      return { fresh: false, result: work.get(key) ?? Promise.resolve(previous) }
    }
    const queue = queues.get(owner) ?? { tail: Promise.resolve(), count: 0 }
    if (queue.count >= 4)
      throw new AssistantBusy()
    if (!store.reserve(owner, channel, id, text))
      throw new Error('Only one process can own the assistant database')
    queue.count++
    const result = queue.tail.then(async () => {
      let reply: Awaited<ReturnType<typeof answer>>
      try {
        reply = await answer(principal, text, onProgress)
      }
      catch (error) {
        const uncertain = error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name)
        store.finish(owner, channel, id, uncertain ? 'unknown' : 'failed', null, [])
        return store.requireTurn(owner, channel, id)
      }
      store.finish(owner, channel, id, 'done', reply.answer, reply.sources, reply.sticker)
      return store.requireTurn(owner, channel, id)
    }).finally(() => {
      work.delete(key)
      if (--queue.count === 0)
        queues.delete(owner)
    })
    queue.tail = result.catch(() => {})
    queues.set(owner, queue)
    work.set(key, result)
    return { fresh: true, result }
  }

  function acceptDingTalk(input: unknown, onProgress?: (stage: KnowledgeStage) => void) {
    const parsed = v.safeParse(dingTalkMessage, input)
    if (!parsed.success)
      return
    const event = parsed.output
    const principal = principals.find(person => person.dingtalk?.corpId === event.senderCorpId && person.dingtalk.staffId === event.senderStaffId)
    if (!principal)
      return
    const turn = submit(principal, 'dingtalk', event.msgId, event.text.content, onProgress)
    return { ...turn, markDelivery: (status: 'sent' | 'unknown') => store.markDelivery(principal.id, event.msgId, status) }
  }

  const app = new Hono<{ Variables: { principal: TurnOwner } }>()
  const api = `${assistantPrefix}/api`
  app.use(`${api}/*`, async (c, next) => {
    c.header('Cache-Control', 'no-store')
    const key = c.req.header('Authorization')?.match(/^Bearer (\S+)$/i)?.[1]
    const keyHash = key && digest(key)
    const principal = keyHash && principals.find(person => timingSafeEqual(keyHash, person.keyHash))
    if (!principal)
      return c.json({ error: 'unauthorized' }, 401)
    c.set('principal', principal)
    await next()
  })
  app.get(`${api}/turns`, c => c.json({ turns: store.history(c.get('principal').id) }))
  app.get(`${api}/knowledge`, c => c.json({ entries: knowledgeStore.audit(c.get('principal').id) }))
  app.post(`${api}/turns`, bodyLimit({ maxSize: 24000, onError: c => c.json({ error: 'too_large' }, 413) }), async (c) => {
    const raw: unknown = await c.req.json().catch(() => null)
    const parsed = v.safeParse(browserMessage, raw)
    if (!parsed.success)
      return c.json({ error: 'invalid_input' }, 400)
    const { id, text } = parsed.output
    const turn = await submit(c.get('principal'), 'web', id, text).result
    return c.json({ turn }, turn.status === 'done' ? 200 : turn.status === 'failed' ? 502 : 409)
  })
  app.onError((error, c) => {
    if (error instanceof ConflictingMessage)
      return c.json({ error: 'message_conflict' }, 409)
    if (error instanceof AssistantBusy)
      return c.json({ error: 'busy' }, 429)
    return c.json({ error: 'internal_error' }, 500)
  })
  return { app, acceptDingTalk, drain: () => Promise.allSettled(work.values()), close: () => db.close() }
}
