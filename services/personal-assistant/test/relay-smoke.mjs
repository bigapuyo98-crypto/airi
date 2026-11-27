import assert from 'node:assert/strict'
import process from 'node:process'

import { Buffer } from 'node:buffer'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createServer as createTcpServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { clearTimeout, setTimeout } from 'node:timers'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

async function requireFreePort(port) {
  const probe = createTcpServer()
  await new Promise((resolve, reject) => {
    probe.once('error', reject)
    probe.listen(port, '127.0.0.1', () => probe.close(error => error ? reject(error) : resolve()))
  })
}

async function ready(url, children, signal) {
  const deadline = performance.now() + 6000
  while (performance.now() < deadline) {
    signal.throwIfAborted()
    for (const child of children)
      assert.ifError(child.failure)
    try {
      const timeoutMs = Math.max(1, Math.min(1000, Math.floor(deadline - performance.now())))
      return await fetch(url, { redirect: 'manual', signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) })
    }
    catch {
      signal.throwIfAborted()
      await delay(100)
    }
  }
  throw new Error(`Local service not ready: ${url}`)
}

async function verifyGateway(origin, signal) {
  for (const [path, status, fixture] of [['/v1/models', 401, 'models'], ['/v1/chat/completions', 401, 'chat'], ['/unrelated', 404, 'fallback']]) {
    const method = path === '/v1/chat/completions' ? 'POST' : 'GET'
    const response = await fetch(new URL(path, origin), { method, signal, redirect: 'error' })
    assert.equal(response.status, status)
    assert.equal(response.headers.get('X-Airi-Smoke-Gateway'), 'retained')
    assert.match(response.headers.get('content-type') ?? '', /^application\/json\b/)
    assert.deepEqual(await response.json(), { fixture })
  }
}

async function verifyStage(stageUrl, signal) {
  const page = await fetch(stageUrl, { redirect: 'error', signal })
  assert.equal(page.status, 200)
  assert.match(page.headers.get('content-type') ?? '', /^text\/html\b/)
  const html = await page.text()
  const entry = /<script\b(?=[^>]+\btype="module")[^>]+\bsrc="([^"]+)"/u.exec(html)?.[1]
  assert.ok(entry, 'Stage HTML must contain a module entry script')
  const url = new URL(entry, stageUrl)
  assert.ok(url.origin === stageUrl.origin && url.pathname.startsWith('/airi/'), 'Stage entry script must use the /airi/ prefix')
  const script = await fetch(url, { redirect: 'error', signal })
  assert.equal(script.status, 200)
  assert.match(script.headers.get('content-type') ?? '', /\b(?:java|ecma)script\b/i)
  assert.ok((await script.arrayBuffer()).byteLength > 0)
  console.info('Stage smoke: HTML and its prefixed module entry passed through Caddy.')
}

async function verifyBrowser(origin, key, stageDir, releaseReply, signal) {
  const reportDir = process.env.AIRI_SMOKE_REPORT_DIR
  if (reportDir)
    mkdirSync(reportDir, { recursive: true })
  const { chromium } = await import('playwright')
  signal.throwIfAborted()
  const browser = await chromium.launch({ executablePath: process.env.AIRI_SMOKE_CHROMIUM, handleSIGINT: false, handleSIGTERM: false })
  let closing
  const closeBrowser = () => closing ??= browser.close()
  const stopBrowser = () => void closeBrowser().catch(() => {})
  signal.addEventListener('abort', stopBrowser, { once: true })
  let page
  let passed = false
  let surface = stageDir ? 'stage' : 'assistant'
  try {
    signal.throwIfAborted()
    page = await browser.newPage()
    console.info('Chromium smoke: browser started.')
    page.setDefaultTimeout(5000)
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    page.on('console', (message) => {
      if (message.type() === 'error' && message.text().startsWith('[ErrorBoundary]'))
        errors.push(message.text())
    })
    if (stageDir) {
      assert.equal((await page.goto(`${origin}/airi/`))?.status(), 200)
      // waitForFunction 会把异步谓词返回的 Promise 当成真值，必须先等查询结果。
      const activationDeadline = performance.now() + 45000
      while (await page.evaluate(async () => (await navigator.serviceWorker.getRegistration())?.active?.state) !== 'activated') {
        assert.ok(performance.now() < activationDeadline, 'Stage service worker did not activate')
        await delay(100, undefined, { signal })
      }
      assert.equal((await page.reload())?.status(), 200)
      await page.waitForFunction(() => navigator.serviceWorker.controller?.state === 'activated', null, { timeout: 5000 })
      await page.locator('.startup-covered-content:not([inert])').waitFor({ state: 'attached', timeout: 45000 })
      await page.locator('.startup-screen').waitFor({ state: 'hidden', timeout: 5000 })
      assert.deepEqual(errors, [])
      if (reportDir)
        await page.screenshot({ path: join(reportDir, 'stage.png'), fullPage: true })
    }
    surface = 'assistant'
    const assistantPage = await page.goto(`${origin}/airi/assistant/`)
    assert.ok(assistantPage)
    assert.equal(assistantPage.status(), 200)
    assert.ok(!assistantPage.request().redirectedFrom(), 'Assistant entry must not redirect')
    await page.getByLabel('访问密钥').fill('not-the-key')
    await page.getByRole('button', { name: '进入' }).click()
    await page.getByText('访问密钥无效。').waitFor({ timeout: 5000 })
    await page.getByLabel('访问密钥').fill(key)
    await page.getByRole('button', { name: '进入' }).click()
    await page.getByText('本地测试', { exact: true }).waitFor({ timeout: 5000 })
    const composer = page.getByLabel('发给 AIRI')
    await composer.fill('浏览器链路')
    await page.getByRole('button', { name: '发送' }).click()
    await composer.fill('下一条草稿')
    releaseReply()
    await page.getByText('浏览器本轮回复。', { exact: true }).waitFor({ timeout: 5000 })
    await page.waitForFunction(() => Array.from(document.querySelectorAll('img.sticker')).some(image =>
      image.getAttribute('src') === 'stickers/001.gif' && image.complete && image.naturalWidth === 1 && image.naturalHeight === 1,
    ))
    assert.equal(await composer.inputValue(), '下一条草稿')
    if (reportDir)
      await page.screenshot({ path: join(reportDir, 'assistant.png'), fullPage: true })
    await page.getByRole('button', { name: '锁定' }).click()
    assert.equal(await page.locator('#history').textContent(), '')
    assert.equal(await composer.inputValue(), '')
    assert.equal(await page.getByRole('button', { name: '发送' }).isVisible(), false)
    assert.equal(await page.getByLabel('访问密钥').isVisible(), true)
    assert.deepEqual(errors, [])
    passed = true
    console.info('Chromium smoke: rejected invalid key, verified the delayed reply and loaded sticker, preserved draft and locked.')
  }
  catch (error) {
    if (reportDir && page)
      await page.screenshot({ path: join(reportDir, `${surface}-failed.png`), fullPage: true }).catch(captureError => console.error('Failed to capture browser error', captureError))
    throw error
  }
  finally {
    signal.removeEventListener('abort', stopBrowser)
    await closeBrowser().catch((error) => {
      if (passed)
        throw error
      console.error('Browser cleanup failed', error)
    })
  }
  signal.throwIfAborted()
}

/** 临时模型和数据经 HTTP 验收构建产物，最后关闭本轮进程并删除夹具。 */
async function main() {
  const dir = mkdtempSync(join(tmpdir(), 'airi-relay-smoke-'))
  const key = randomBytes(24).toString('base64url')
  const stageDir = process.env.AIRI_SMOKE_STAGE_DIR
  const runtimeDir = process.env.AIRI_SMOKE_RUNTIME_DIR ?? fileURLToPath(new URL('../', import.meta.url))
  const browserReply = Promise.withResolvers()
  const abort = new AbortController()
  const interrupt = () => abort.abort(new Error('Smoke test interrupted'))
  for (const signal of ['SIGINT', 'SIGTERM'])
    process.on(signal, interrupt)
  let modelFailure
  const upstream = createServer(async (request, response) => {
    try {
      assert.equal(request.method, 'POST')
      const chunks = []
      for await (const chunk of request)
        chunks.push(chunk)
      const body = JSON.parse(Buffer.concat(chunks).toString())
      assert.equal(request.url, '/v1/chat/completions')
      assert.equal(request.headers.authorization, 'Bearer fixture-model-key')
      assert.equal(body.model, 'fixture-model')
      const question = JSON.parse(body.messages.at(-1).content).question
      assert.ok(['本地测试', '浏览器链路'].includes(question), 'Unexpected model question')
      if (question === '浏览器链路')
        await browserReply.promise
      const content = question === '浏览器链路' ? '浏览器本轮回复。 [表情:001]' : '本地模型协议夹具回复。'
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content } }],
        usage: { prompt_tokens: 15, completion_tokens: 2, total_tokens: 17 },
      }))
    }
    catch (error) {
      modelFailure = error
      response.destroy()
      abort.abort(error)
    }
  })
  const children = []
  function run(command, args, env) {
    abort.signal.throwIfAborted()
    const proc = spawn(command, args, { env, stdio: 'inherit' })
    const child = { proc, failure: null, stopping: false }
    child.exited = new Promise((resolve) => {
      proc.once('error', (error) => {
        child.failure = error
        resolve()
      })
      proc.once('exit', (code, signal) => {
        if (!child.stopping || (code !== 0 && !['SIGTERM', 'SIGKILL'].includes(signal)))
          child.failure = new Error(`${command} exited unexpectedly: ${code ?? signal}`)
        resolve()
      })
    })
    children.push(child)
  }
  try {
    await requireFreePort(18769)
    await requireFreePort(19077)
    await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
    const config = join(dir, 'assistant.json')
    const stickerDir = join(dir, 'stickers')
    const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64')
    mkdirSync(stickerDir)
    writeFileSync(join(stickerDir, 'catalog.json'), JSON.stringify([{ id: '001', label: '挥手' }]))
    writeFileSync(join(stickerDir, '001.gif'), gif)
    writeFileSync(config, JSON.stringify({
      port: 18769,
      stageDir,
      stickerDir,
      dbPath: join(dir, 'assistant.sqlite'),
      principals: [{ id: 'owner', key }],
      model: { baseUrl: `http://127.0.0.1:${upstream.address().port}/v1`, key: 'fixture-model-key', model: 'fixture-model' },
    }), { mode: 0o600 })
    const relay = join(runtimeDir, 'deploy/relay.caddy')
    const caddyfile = join(dir, 'Caddyfile')
    writeFileSync(caddyfile, `{
  admin off
  auto_https off
}
http://127.0.0.1:19077 {
  bind 127.0.0.1
  route {
    import ${JSON.stringify(relay)}
    header Content-Type application/json
    header X-Airi-Smoke-Gateway retained
    respond /v1/models \`{"fixture":"models"}\` 401
    respond /v1/chat/completions \`{"fixture":"chat"}\` 401
    respond \`{"fixture":"fallback"}\` 404
  }
}
`)
    run(process.execPath, [join(runtimeDir, 'dist/main.mjs')], { ...process.env, AIRI_ASSISTANT_CONFIG: config })
    assert.equal((await ready('http://127.0.0.1:18769/airi/assistant/', children, abort.signal)).status, 200)
    run('caddy', ['run', '--config', caddyfile, '--adapter', 'caddyfile'], { ...process.env, XDG_CONFIG_HOME: dir, XDG_DATA_HOME: dir })
    const origin = 'http://127.0.0.1:19077'
    const url = `${origin}/airi/assistant/`
    const shell = await ready(url, children, abort.signal)
    assert.equal(shell.status, 200)
    assert.match(await shell.text(), /AIRI 个人助理/)
    assert.equal((await fetch(`${origin}/airi`, { redirect: 'manual', signal: abort.signal })).headers.get('location'), '/airi/')
    assert.equal((await fetch(`${url}assistant.js`, { signal: abort.signal })).status, 200)
    assert.equal((await fetch(`${url}api/turns`, { signal: abort.signal, redirect: 'error' })).status, 401)
    const unauthorized = await fetch(`${url}api/turns`, {
      method: 'POST',
      signal: abort.signal,
      redirect: 'error',
      headers: { 'Authorization': 'Bearer invalid-fixture-key', 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'unauthorized', text: 'must not generate' }),
    })
    assert.equal(unauthorized.status, 401)
    await verifyGateway(origin, abort.signal)
    for (const [file, status] of [['001.gif', 200], ['unregistered.gif', 404]]) {
      const response = await fetch(`${url}stickers/${file}`, { signal: abort.signal, redirect: 'error' })
      assert.equal(response.status, status, `Unexpected sticker status for ${file}`)
      if (status === 200) {
        assert.equal(response.headers.get('content-type'), 'image/gif')
        assert.deepEqual(Buffer.from(await response.arrayBuffer()), gif)
      }
    }
    if (stageDir)
      await verifyStage(new URL('/airi/', origin), abort.signal)
    const reply = await fetch(`${url}api/turns`, {
      method: 'POST',
      signal: abort.signal,
      redirect: 'error',
      headers: { 'Authorization': `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'fixture-1', text: '本地测试' }),
    })
    assert.equal(reply.status, 200)
    assert.equal((await reply.json()).turn.answer, '本地模型协议夹具回复。')
    console.info('Local relay smoke: HTML, assets, stickers, authentication, gateway isolation and model HTTP protocol passed.')
    if (process.env.AIRI_SMOKE_CHROMIUM)
      await verifyBrowser(origin, key, stageDir, browserReply.resolve, abort.signal)
    abort.signal.throwIfAborted()
    for (const child of children)
      assert.ifError(child.failure)
    assert.ifError(modelFailure)
  }
  catch (error) {
    throw modelFailure ?? error
  }
  finally {
    browserReply.resolve()
    await Promise.all(children.toReversed().map(async (child) => {
      const { proc, exited } = child
      child.stopping = true
      const timeout = setTimeout(() => proc.kill('SIGKILL'), 5000)
      proc.kill('SIGTERM')
      await exited
      clearTimeout(timeout)
    }))
    upstream.closeAllConnections()
    await new Promise(resolve => upstream.close(resolve))
    rmSync(dir, { recursive: true, force: true })
    for (const signal of ['SIGINT', 'SIGTERM'])
      process.off(signal, interrupt)
  }
  abort.signal.throwIfAborted()
  for (const child of children)
    assert.ifError(child.failure)
}

void main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
