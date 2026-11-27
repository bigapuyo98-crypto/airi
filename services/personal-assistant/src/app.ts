import type { Channel, SourceRef, Turn } from './history'

import { createHash, timingSafeEqual } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'

import * as v from 'valibot'

import { openHistory } from './history'

export const webPrefix = '/airi'
const assistantPrefix = `${webPrefix}/assistant`
const messageId = v.pipe(v.string(), v.minLength(1), v.maxLength(200))
const messageText = v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(4000))
const browserMessage = v.strictObject({ id: messageId, text: messageText })
const dingTalkMessage = v.object({
  senderCorpId: v.string(),
  senderStaffId: v.string(),
  conversationType: v.literal('1'),
  msgtype: v.literal('text'),
  msgId: messageId,
  text: v.object({ content: messageText }),
})

interface Principal {
  id: string
  key: string
  dingtalk?: { corpId: string, staffId: string }
}

export interface Source extends SourceRef { content: string }

export interface ModelInput {
  text: string
  persona: string
  history: Turn[]
  memories: string[]
  sources: Source[]
  sourceType: 'web' | 'notes' | null
}

export interface AssistantOptions {
  dbPath: string
  principals: Principal[]
  persona: string
  generate: (input: ModelInput) => Promise<string>
  search?: (query: string) => Promise<Source[]>
  notes?: (Source & { principal: string })[]
}

class ConflictingMessage extends Error {}
class AssistantBusy extends Error {}

function digest(key: string) {
  return createHash('sha256').update(key).digest()
}

function publicSource({ title, url }: Source): SourceRef {
  return url ? { title, url } : { title }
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
  const queues = new Map<string, { tail: Promise<unknown>, count: number }>()
  const work = new Map<string, Promise<Turn>>()

  async function answer(owner: string, text: string): Promise<{ answer: string, sources: SourceRef[] }> {
    const [command] = text.split(/\s+/, 1)
    const query = text.slice(command.length).trim()
    const memories = store.memories(owner)
    if (command === '/记住') {
      if (!query || query.length > 500)
        return { answer: '请输入要记住的内容，最多 500 字。', sources: [] }
      if (memories.length >= 50)
        return { answer: '已保存 50 条记忆。请用 /记忆 查看并删除不再需要的条目。', sources: [] }
      store.remember(owner, query)
      return { answer: '已记住。', sources: [] }
    }
    if (command === '/记忆')
      return { answer: memories.map(({ id, text }) => `${id}. ${text}`).join('\n') || '暂无长期记忆。', sources: [] }
    if (command === '/忘记') {
      const id = Number(query)
      const removed = /^\d+$/.test(query) && Number.isSafeInteger(id) && store.forget(owner, id)
      return { answer: removed ? '已删除该长期记忆。' : '没有找到该记忆。请用 /记忆 查看编号。', sources: [] }
    }
    const sourceType = command === '/搜索' ? 'web' : command === '/知识' ? 'notes' : null
    if (sourceType && (!query || query.length > 300))
      return { answer: '请输入 1 到 300 字的查询。', sources: [] }
    if (sourceType === 'web' && !options.search)
      return { answer: '尚未配置联网搜索。', sources: [] }
    const sources = sourceType === 'web' && options.search
      ? (await options.search(query)).slice(0, 5)
      : sourceType === 'notes'
        ? (options.notes ?? []).filter(note => note.principal === owner && `${note.title}\n${note.content}`.toLowerCase().includes(query.toLowerCase())).slice(0, 5)
        : []
    if (sourceType && !sources.length)
      return { answer: '没有查到匹配的资料。', sources: [] }
    const response = (await options.generate({
      text: sourceType ? query : text,
      persona: options.persona,
      history: sourceType ? [] : store.context(owner),
      memories: sourceType ? [] : memories.map(entry => entry.text),
      sources: sources.map(({ title, content, url }) => ({ title, content, url })),
      sourceType,
    })).trim()
    if (!response)
      throw new Error('Model returned no text')
    return { answer: sourceType ? response.replace(/https?:\/\/[^\s<>]+/giu, '[链接见来源]') : response, sources: sources.map(publicSource) }
  }

  function submit(owner: string, channel: Channel, id: string, text: string) {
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
        reply = await answer(owner, text)
      }
      catch (error) {
        const uncertain = error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name)
        store.finish(owner, channel, id, uncertain ? 'unknown' : 'failed', null, [])
        return store.requireTurn(owner, channel, id)
      }
      store.finish(owner, channel, id, 'done', reply.answer, reply.sources)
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

  function acceptDingTalk(input: unknown) {
    const parsed = v.safeParse(dingTalkMessage, input)
    if (!parsed.success)
      return
    const event = parsed.output
    const principal = principals.find(person => person.dingtalk?.corpId === event.senderCorpId && person.dingtalk.staffId === event.senderStaffId)
    if (!principal)
      return
    const turn = submit(principal.id, 'dingtalk', event.msgId, event.text.content)
    return { ...turn, markDelivery: (status: 'sent' | 'unknown') => store.markDelivery(principal.id, event.msgId, status) }
  }

  const app = new Hono<{ Variables: { owner: string } }>()
  const api = `${assistantPrefix}/api`
  app.use(`${api}/*`, async (c, next) => {
    c.header('Cache-Control', 'no-store')
    const key = c.req.header('Authorization')?.match(/^Bearer (\S+)$/i)?.[1]
    const keyHash = key && digest(key)
    const principal = keyHash && principals.find(person => timingSafeEqual(keyHash, person.keyHash))
    if (!principal)
      return c.json({ error: 'unauthorized' }, 401)
    c.set('owner', principal.id)
    await next()
  })
  app.get(`${api}/turns`, c => c.json({ turns: store.history(c.get('owner')) }))
  app.post(`${api}/turns`, bodyLimit({ maxSize: 24000, onError: c => c.json({ error: 'too_large' }, 413) }), async (c) => {
    const raw: unknown = await c.req.json().catch(() => null)
    const parsed = v.safeParse(browserMessage, raw)
    if (!parsed.success)
      return c.json({ error: 'invalid_input' }, 400)
    const { id, text } = parsed.output
    const turn = await submit(c.get('owner'), 'web', id, text).result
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
