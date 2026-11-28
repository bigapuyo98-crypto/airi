import process from 'node:process'

import { serve } from '@hono/node-server'

import { createApp } from './app'
import { loadConfig } from './config'
import { connectDingTalk, makeDingTalkStickerResolver } from './dingtalk'
import { makeKnowledgeProviders } from './knowledge-providers'
import { makeModel, makeSearch } from './providers'
import { loadStickerPack } from './stickers'
import { mountWeb } from './web'

/** 装配入口。调用链：配置文件 → 共用会话服务 → 网页和钉钉适配器。 */
async function main() {
  process.umask(0o077)
  const path = process.env.AIRI_ASSISTANT_CONFIG
  if (!path)
    throw new Error('Set AIRI_ASSISTANT_CONFIG')
  const config = loadConfig(path)
  const stickers = config.stickerDir ? loadStickerPack(config.stickerDir) : undefined
  const knowledgeProviders = config.knowledge && config.tavilyKey ? makeKnowledgeProviders({ ...config.model, thinking: config.knowledge.thinking }, config.tavilyKey, config.knowledge.trustedHosts) : undefined
  const assistant = createApp({ ...config, stickers, knowledgeProviders, onKnowledgeTrace: trace => console.info(JSON.stringify({ event: 'knowledge-resolution', ...trace })), generate: makeModel(config.model), search: config.tavilyKey ? makeSearch(config.tavilyKey) : undefined })
  mountWeb(assistant.app, config.stageDir, { stickerDir: config.stickerDir, stickers })
  const server = serve({ fetch: assistant.app.fetch, hostname: '127.0.0.1', port: config.port })
  let stopDingTalk: (() => Promise<void>) | undefined
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.once('listening', () => {
        server.off('error', reject)
        resolve()
      })
    })
    if (config.dingtalk) {
      const resolveStickerRef = makeDingTalkStickerResolver(config.dingtalk, config.stickerDir, stickers, config.publicOrigin)
      stopDingTalk = await connectDingTalk(config.dingtalk, assistant.acceptDingTalk, { resolveStickerRef })
    }
  }
  catch {
    server.close()
    await assistant.drain()
    assistant.close()
    throw new Error('Assistant could not start listening')
  }
  console.info(`AIRI assistant listening on 127.0.0.1:${config.port}`)
  let stopping = false
  async function shutdown() {
    if (stopping)
      return
    stopping = true
    const httpClosed = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    await Promise.all([httpClosed, stopDingTalk?.()])
    await assistant.drain()
    assistant.close()
  }
  for (const signal of ['SIGINT', 'SIGTERM'] as const)
    process.once(signal, () => void shutdown().catch(() => { process.exitCode = 1 }))
}

void main().catch(() => {
  console.error('AIRI assistant could not start. Check the config, database, port, and DingTalk connection.')
  process.exitCode = 1
})
