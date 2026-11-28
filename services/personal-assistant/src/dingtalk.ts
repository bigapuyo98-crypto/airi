import type { createApp } from './app'
import type { KnowledgeStage } from './knowledge-contract'
import type { StickerMeta, StickerRef } from './stickers'

import { addAbortListener } from 'node:events'
import { performance } from 'node:perf_hooks'

import { DWClient, TOPIC_ROBOT } from 'dingtalk-stream'

import * as v from 'valibot'

import { readStickerGif } from './stickers'

const replyTarget = v.object({
  sessionWebhook: v.string(),
  sessionWebhookExpiredTime: v.pipe(v.number(), v.finite()),
})
const businessResult = v.object({ errcode: v.pipe(v.number(), v.finite()) })
const oldTokenResult = v.object({ errcode: v.literal(0), access_token: v.pipe(v.string(), v.minLength(1)), expires_in: v.optional(v.pipe(v.number(), v.finite(), v.minValue(0)), 7200) })
const mediaId = v.pipe(v.string(), v.regex(/^@[\w+=-]+$/))
const uploadResult = v.object({ errcode: v.literal(0), media_id: mediaId })
const invalidTokenCodes = new Set([40014, 42001, 41001])
type Accept = ReturnType<typeof createApp>['acceptDingTalk']
type Reply = { msgtype: 'markdown', markdown: { title: string, text: string } } | { msgtype: 'text', text: { content: string } }

export interface DingTalkReplyOptions {
  resolveStickerRef?: (sticker: StickerRef, options?: { signal?: AbortSignal }) => Promise<string | null>
}

async function waitForResult<T>(result: Promise<T>, signal?: AbortSignal) {
  if (!signal)
    return result
  const aborted = Promise.withResolvers<null>()
  using _subscription = addAbortListener(signal, () => aborted.resolve(null))
  if (signal.aborted)
    aborted.resolve(null)
  return await Promise.race([aborted.promise, result])
}

/** 仅允许媒体 ID 或 HTTPS 链接。链接中的括号不能结束 Markdown 图片语法。 */
async function stickerMarkdown(sticker: StickerRef, resolve: NonNullable<DingTalkReplyOptions['resolveStickerRef']>, budgetMs: number) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), budgetMs)
  try {
    const ref = await waitForResult(resolve(sticker, { signal: controller.signal }), controller.signal)
    if (!ref)
      return null
    const label = sticker.label.replace(/[\s\p{Cc}\p{Cf}\\!<>[\]()`*_~&]/gu, ' ').replace(/ +/g, ' ').trim()
    if (v.is(mediaId, ref))
      return `![${label}](${ref})`
    const url = /^https:\/\/[^\s\\]+$/i.test(ref) ? URL.parse(ref) : null
    if (url && !url.username && !url.password) {
      const destination = url.href.replaceAll('(', '%28').replaceAll(')', '%29')
      return `![${label}](${destination})`
    }
  }
  catch {
    // 表情解析失败不影响文字回复。
  }
  finally {
    clearTimeout(timer)
  }
  return null
}

/** 上传本地表情 GIF 到钉钉临时媒体接口并缓存 media_id，避免重复上传。 */
export function makeDingTalkStickerResolver(
  credentials: { clientId: string, clientSecret: string },
  stickerDir?: string,
  stickers: StickerMeta[] = [],
  publicOrigin?: string,
) {
  const byId = new Map(stickers.map(item => [item.id, item]))
  interface Token { token: string, expiresAt: number }
  let tokenCache: Token | undefined
  let tokenInFlight: { controller: AbortController, result: Promise<Token>, waiters: number } | undefined
  const mediaCache = new Map<string, { mediaId: string, expiresAt: number }>()
  const inFlight = new Map<string, { controller: AbortController, result: Promise<string | null>, waiters: number }>()

  async function fetchOldToken(signal: AbortSignal) {
    const url = new URL('https://oapi.dingtalk.com/gettoken')
    url.searchParams.set('appkey', credentials.clientId)
    url.searchParams.set('appsecret', credentials.clientSecret)
    const response = await fetch(url, { method: 'GET', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) })
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error('DingTalk token failed')
    }
    const parsed = v.parse(oldTokenResult, await response.json())
    signal.throwIfAborted()
    tokenCache = { token: parsed.access_token, expiresAt: performance.now() + parsed.expires_in * 1000 }
    return tokenCache
  }

  async function getOldToken(signal: AbortSignal) {
    signal.throwIfAborted()
    if (tokenCache && tokenCache.expiresAt > performance.now() + 60_000)
      return tokenCache
    if (!tokenInFlight) {
      const controller = new AbortController()
      tokenInFlight = { controller, result: fetchOldToken(controller.signal), waiters: 0 }
    }
    const request = tokenInFlight
    request.waiters++
    try {
      const token = await waitForResult(request.result, signal)
      if (!token || signal.aborted)
        throw signal.reason
      return token
    }
    finally {
      // Different sticker uploads can wait for the same token request.
      if (--request.waiters === 0) {
        tokenInFlight = undefined
        if (signal.aborted)
          request.controller.abort()
      }
    }
  }

  async function uploadSticker(dir: string, meta: StickerMeta, signal: AbortSignal) {
    try {
      const gif = await readStickerGif(dir, meta.file)
      if (!gif)
        throw new Error('DingTalk sticker file unavailable')
      const token = await getOldToken(signal)
      const form = new FormData()
      form.append('type', 'image')
      form.append('media', new Blob([gif], { type: 'image/gif' }), meta.file)
      const uploadUrl = new URL('https://oapi.dingtalk.com/media/upload')
      uploadUrl.searchParams.set('access_token', token.token)
      const response = await fetch(uploadUrl, { method: 'POST', body: form, redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]) })
      const body: unknown = await response.json()
      const code = v.safeParse(businessResult, body)
      if (code.success && invalidTokenCodes.has(code.output.errcode) && tokenCache?.token === token.token)
        tokenCache = undefined
      signal.throwIfAborted()
      const parsed = v.safeParse(uploadResult, body)
      if (response.ok && parsed.success) {
        // 钉钉临时媒体有效期为 3 天。缓存只保留 2 天。
        mediaCache.set(meta.id, { mediaId: parsed.output.media_id, expiresAt: performance.now() + 172_800_000 })
        return parsed.output.media_id
      }
    }
    catch {
      if (!signal.aborted)
        console.error('DingTalk sticker upload failed')
    }
    return null
  }

  return async (sticker: StickerRef, { signal }: { signal?: AbortSignal } = {}): Promise<string | null> => {
    const meta = byId.get(sticker.id)
    if (!meta || signal?.aborted)
      return null
    if (stickerDir) {
      const cached = mediaCache.get(meta.id)
      if (cached && cached.expiresAt > performance.now())
        return cached.mediaId
      let upload = inFlight.get(meta.id)
      if (!upload) {
        const controller = new AbortController()
        upload = { controller, result: uploadSticker(stickerDir, meta, controller.signal), waiters: 0 }
        inFlight.set(meta.id, upload)
      }
      upload.waiters++
      try {
        const ref = await waitForResult(upload.result, signal)
        if (ref || signal?.aborted)
          return ref
      }
      finally {
        // One reply can time out without stopping the upload for other replies.
        if (--upload.waiters === 0) {
          inFlight.delete(meta.id)
          if (signal?.aborted)
            upload.controller.abort()
        }
      }
    }
    return publicOrigin ? `${publicOrigin}/airi/assistant/stickers/${encodeURIComponent(meta.file)}` : null
  }
}

function formatMarkdownText(text: string) {
  const lines = text.split(/(\r\n?|\n)/)
  let fence = ''
  let quotePrefix = ''
  for (let i = 0; i < lines.length; i += 2) {
    const line = lines[i]
    const quote = /^(?: {0,3}>[ \t]?)+/.exec(line)?.[0] ?? ''
    const content = line.slice(quote.length)
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(content)
    if (fence) {
      const sameQuote = quote.replace(/[ \t]+/g, '') === quotePrefix
      if (!sameQuote) {
        fence = ''
        quotePrefix = ''
      }
      else {
        if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && /^[ \t]*$/.test(content.slice(marker[0].length))) {
          fence = ''
          quotePrefix = ''
        }
        continue
      }
    }
    if (marker) {
      fence = marker[1]
      quotePrefix = quote.replace(/[ \t]+/g, '')
    }
    else if (i + 1 < lines.length) {
      lines[i + 1] = '  \n'
    }
  }
  return lines.join('')
}

async function sendReply(url: URL, expiresAt: number, body: Reply, signals: readonly AbortSignal[] = []) {
  const remaining = Math.floor(expiresAt - Date.now())
  if (remaining <= 0)
    throw new Error('DingTalk session expired')
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.any([...signals, AbortSignal.timeout(Math.min(10_000, remaining))]),
  })
  if (response.status === 408) {
    void response.body?.cancel().catch(() => {})
    return 'unknown'
  }
  if (response.status >= 400 && response.status < 500) {
    void response.body?.cancel().catch(() => {})
    return 'rejected'
  }
  const outcome = v.safeParse(businessResult, await response.json())
  if (outcome.success && outcome.output.errcode !== 0)
    return 'rejected'
  if (!response.ok || !outcome.success)
    throw new Error('DingTalk did not confirm delivery')
  return 'sent'
}

const progressText = {
  searching: '我去翻翻资料，这事可不能光凭印象说。',
  reviewing: '翻到一些内容了，我再对对出处，别让它糊弄了。',
  summarizing: '有能用的资料了，我理一理，挑要紧的跟你说。',
  waiting: '我在呢，这句让我再想一想。',
} satisfies Record<KnowledgeStage | 'waiting', string>

/** 每轮只提示最新真实阶段；未知投递也计入三次上限，提示不进入归档。 */
class DingTalkProgress {
  private latest: KnowledgeStage | 'waiting' = 'waiting'
  private readonly attempted = new Set<KnowledgeStage | 'waiting'>()
  private active = false
  private nextAt = 0
  private timer?: ReturnType<typeof setTimeout>
  private controller?: AbortController
  private pending?: Promise<unknown>

  constructor(private readonly url: URL, private readonly expiresAt: number) {}

  update(stage: KnowledgeStage) {
    this.latest = stage
    this.schedule()
  }

  async waitFor<T>(result: Promise<T>) {
    this.active = true
    this.nextAt = performance.now() + 8_000
    this.schedule()
    try {
      return await result
    }
    finally {
      this.active = false
      clearTimeout(this.timer)
      // 先取消在途提示并结束有界等待，再启动最终回复。
      this.controller?.abort()
      await this.pending
    }
  }

  private schedule() {
    if (!this.active || this.timer || this.attempted.size >= 3 || this.attempted.has(this.latest))
      return
    this.timer = setTimeout(() => {
      this.timer = undefined
      const stage = this.latest
      if (!this.active || this.attempted.has(stage))
        return
      this.attempted.add(stage)
      this.nextAt = performance.now() + 8_000
      const controller = new AbortController()
      this.controller = controller
      const deadline = setTimeout(() => controller.abort(), 2_000)
      this.pending = waitForResult(sendReply(this.url, this.expiresAt, { msgtype: 'text', text: { content: progressText[stage] } }, [controller.signal]), controller.signal)
        .catch(() => console.error('DingTalk progress not confirmed'))
        .finally(() => clearTimeout(deadline))
    }, Math.max(0, this.nextAt - performance.now()))
  }
}

/** 已预约消息才确认收件。未确认投递结果时不自动重发。 */
export async function handleRobotMessage(data: string, ack: () => void, accept: Accept, options: DingTalkReplyOptions = {}) {
  let payload: unknown
  try {
    payload = JSON.parse(data)
  }
  catch {
    ack()
    return
  }
  const target = v.safeParse(replyTarget, payload)
  const url = target.success ? URL.parse(target.output.sessionWebhook) : null
  if (!url || url.origin !== 'https://oapi.dingtalk.com' || url.pathname !== '/robot/sendBySession'
    || url.username || url.password || !target.success || target.output.sessionWebhookExpiredTime <= Date.now()) {
    ack()
    return
  }
  const expiresAt = target.output.sessionWebhookExpiredTime
  const progress = new DingTalkProgress(url, expiresAt)
  const turn = accept(payload, stage => progress.update(stage))
  if (!turn?.fresh) {
    ack()
    return
  }
  try {
    try {
      ack()
    }
    catch {
      // 已保存消息标识，钉钉重投也不会重复发送回复。
      console.error('DingTalk receipt not confirmed')
    }
    const result = await progress.waitFor(turn.result)
    if (expiresAt <= Date.now())
      throw new Error('DingTalk session expired')
    const sources = result.sources.map((item, index) => `[${index + 1}] ${item.title}${item.url ? ` ${item.url}` : ''}`).join('\n')
    const content = result.answer ?? '这次生成未完成，请重新发送问题。'
    const textBody = [content, sources].filter(Boolean).join('\n\n')
    const remaining = expiresAt - Date.now()
    const stickerBudget = Math.min(5_000, remaining - 12_000)
    const image = result.sticker && options.resolveStickerRef && stickerBudget > 0
      ? await stickerMarkdown(result.sticker, options.resolveStickerRef, stickerBudget)
      : null
    const textReply: Reply = { msgtype: 'text', text: { content: textBody } }
    let delivery = await sendReply(url, expiresAt, image
      ? {
          msgtype: 'markdown',
          markdown: {
            title: content.slice(0, 60),
            text: `${formatMarkdownText(textBody)}\n\n${image}`,
          },
        }
      : textReply)
    if (delivery === 'rejected' && image)
      delivery = await sendReply(url, expiresAt, textReply)
    if (delivery !== 'sent')
      throw new Error('DingTalk did not confirm delivery')
    turn.markDelivery('sent')
  }
  catch {
    turn.markDelivery('unknown')
    console.error('DingTalk delivery not confirmed')
  }
}

/** SDK 持有连接及重连状态；停止接收后等待在途回复结束。 */
export async function connectDingTalk(credentials: { clientId: string, clientSecret: string }, accept: Accept, options: DingTalkReplyOptions = {}) {
  const stream = new DWClient({ ...credentials, keepAlive: true, autoReconnect: true, subscriptions: [] })
  const pending = new Set<Promise<void>>()
  stream.registerCallbackListener(TOPIC_ROBOT, (event) => {
    const job = handleRobotMessage(event.data, () => stream.socketCallBackResponse(event.headers.messageId, {}), accept, options)
      .catch(() => console.error('DingTalk message not confirmed'))
      .finally(() => pending.delete(job))
    pending.add(job)
  })
  try {
    await stream.connect()
  }
  catch (error) {
    stream.disconnect()
    throw error
  }
  return async () => {
    stream.disconnect()
    await Promise.allSettled(pending)
  }
}
