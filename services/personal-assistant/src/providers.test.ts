import type { ModelInput } from './app'

import { Buffer } from 'node:buffer'
import { createServer } from 'node:http'

import { expect, it } from 'vitest'

import { makeModel } from './providers'

it.each([
  { stickers: undefined },
  { stickers: [{ id: '002', label: '开心', file: '002.gif', category: '情绪状态', meaning: '分享喜悦' }] },
])('makeModel sends Chat Completions configuration and the optional sticker catalog ($stickers)', async ({ stickers }) => {
  let received: { path: string | undefined, authorization: string | undefined, body: unknown } | undefined
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request)
      chunks.push(chunk)
    received = { path: request.url, authorization: request.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString()) }
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'model response' } }],
      usage: { prompt_tokens: 15, completion_tokens: 2, total_tokens: 17 },
    }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const address = server.address()
    if (!address || typeof address === 'string')
      throw new Error('No test server address')
    const ask = makeModel({ baseUrl: `http://127.0.0.1:${address.port}/gateway/v1`, key: 'fixture-provider-key', model: 'fixture-model' })
    const input: ModelInput = { text: 'hello', persona: 'role', history: [], memories: ['remembered'], sources: [], sourceType: null, stickers }
    expect(await ask(input)).toBe('model response')
    expect(received).toMatchObject({ path: '/gateway/v1/chat/completions', authorization: 'Bearer fixture-provider-key', body: { model: 'fixture-model', max_tokens: 1500 } })
    expect(JSON.stringify(received?.body)).not.toContain('fixture-provider-key')
    if (stickers)
      expect(received?.body).toMatchObject({ messages: [{ role: 'system', content: expect.stringContaining('情绪状态：002:开心(分享喜悦)') }, { role: 'user' }] })
    else
      expect(JSON.stringify(received?.body)).not.toContain('[表情:编号]')
  }
  finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  }
})
