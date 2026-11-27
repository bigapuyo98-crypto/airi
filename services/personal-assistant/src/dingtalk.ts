import type { createApp } from './app'

import { DWClient, TOPIC_ROBOT } from 'dingtalk-stream'

import * as v from 'valibot'

const replyTarget = v.object({
  sessionWebhook: v.string(),
  sessionWebhookExpiredTime: v.number(),
})
const deliveryResult = v.object({ errcode: v.literal(0) })
type Accept = ReturnType<typeof createApp>['acceptDingTalk']

/** 已预约消息才确认收件。未确认投递结果时不自动重发。 */
export async function handleRobotMessage(data: string, ack: () => void, accept: Accept) {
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
  const turn = accept(payload)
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
    const result = await turn.result
    if (target.output.sessionWebhookExpiredTime <= Date.now())
      throw new Error('DingTalk session expired')
    const sources = result.sources.map((item, index) => `[${index + 1}] ${item.title}${item.url ? ` ${item.url}` : ''}`).join('\n')
    const content = result.answer ?? '这次生成未完成，请重新发送问题。'
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ msgtype: 'text', text: { content: [content, sources].filter(Boolean).join('\n\n') } }),
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    })
    if (!response.ok || !v.safeParse(deliveryResult, await response.json()).success)
      throw new Error('DingTalk did not confirm delivery')
    turn.markDelivery('sent')
  }
  catch {
    turn.markDelivery('unknown')
    console.error('DingTalk delivery not confirmed')
  }
}

/** SDK 持有连接及重连状态；停止接收后等待在途回复结束。 */
export async function connectDingTalk(credentials: { clientId: string, clientSecret: string }, accept: Accept) {
  const stream = new DWClient({ ...credentials, keepAlive: true, autoReconnect: true, subscriptions: [] })
  const pending = new Set<Promise<void>>()
  stream.registerCallbackListener(TOPIC_ROBOT, (event) => {
    const job = handleRobotMessage(event.data, () => stream.socketCallBackResponse(event.headers.messageId, {}), accept)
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
