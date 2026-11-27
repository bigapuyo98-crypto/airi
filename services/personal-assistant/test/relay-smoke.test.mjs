import assert from 'node:assert/strict'
import process from 'node:process'

import { spawn } from 'node:child_process'
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { clearTimeout, setTimeout } from 'node:timers'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

import { it } from 'vitest'

const serviceRoot = fileURLToPath(new URL('../', import.meta.url))

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'airi smoke test '))
  const service = join(dir, 'service')
  const temporary = join(dir, 'temporary')
  const stage = join(dir, 'stage')
  const reports = join(dir, 'reports')
  for (const path of [service, temporary, stage, join(service, 'test')])
    mkdirSync(path, { recursive: true })
  for (const part of ['dist', 'web', 'deploy'])
    cpSync(join(serviceRoot, part), join(service, part), { recursive: true })
  copyFileSync(join(serviceRoot, 'test/relay-smoke.mjs'), join(service, 'test/relay-smoke.mjs'))
  symlinkSync(join(serviceRoot, 'node_modules'), join(service, 'node_modules'))
  symlinkSync(resolve(serviceRoot, '../../node_modules'), join(dir, 'node_modules'))
  const env = {
    ...process.env,
    TMPDIR: temporary,
    AIRI_SMOKE_STAGE_DIR: undefined,
    AIRI_SMOKE_REPORT_DIR: reports,
    AIRI_SMOKE_CHROMIUM: undefined,
  }
  let child
  let result
  let stderr = ''
  t.onTestFinished(async () => {
    if (child) {
      try {
        process.kill(-child.pid, 'SIGKILL')
      }
      catch (error) {
        if (error.code !== 'ESRCH')
          throw error
      }
      await result
    }
    rmSync(dir, { recursive: true, force: true })
  })
  function start(onOutput) {
    child = spawn(process.execPath, [join(service, 'test/relay-smoke.mjs')], { env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
    child.stdout.on('data', data => onOutput?.(data.toString(), child))
    child.stderr.on('data', data => stderr += data)
    result = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => process.kill(-child.pid, 'SIGKILL'), 15000)
      child.once('error', reject)
      child.once('exit', (code, signal) => {
        clearTimeout(timeout)
        resolve({ code, signal, stderr })
      })
    })
    return result
  }
  return { temporary, stage, service, reports, env, start }
}

it.for([['001.gif', 404], ['unregistered.gif', 200]])('rejects an incorrect status on the sticker route %s', async ([file, status], t) => {
  const f = fixture(t)
  const relay = join(f.service, 'deploy/relay.caddy')
  writeFileSync(relay, `
handle /airi/assistant/stickers/${file} {
  respond "broken sticker route" ${status}
}
${readFileSync(relay, 'utf8')}`)
  const result = await f.start()
  assert.equal(result.code, 1, result.stderr)
  assert.ok(result.stderr.includes(`Unexpected sticker status for ${file}`), result.stderr)
})

it('rejects a Stage module outside the public prefix', async (t) => {
  const f = fixture(t)
  writeFileSync(join(f.stage, 'index.html'), '<script type="module" src="/wrong.js"></script>')
  f.env.AIRI_SMOKE_STAGE_DIR = f.stage
  const result = await f.start()
  assert.equal(result.code, 1)
  assert.ok(result.stderr.includes('Stage entry script must use the /airi/ prefix'))
})

it('rejects occupied ports instead of borrowing an existing server', async (t) => {
  const listener = createServer()
  await new Promise((resolve, reject) => {
    listener.once('error', reject)
    listener.listen(18769, '127.0.0.1', resolve)
  })
  t.onTestFinished(() => new Promise(resolve => listener.close(resolve)))
  const result = await fixture(t).start()
  assert.equal(result.code, 1)
  assert.ok(result.stderr.includes('EADDRINUSE'))
})

it('checks the gateway chat route with POST', async (t) => {
  const f = fixture(t)
  writeFileSync(join(f.service, 'deploy/relay.caddy'), `
@airi path /airi /airi/*
handle @airi {
  reverse_proxy 127.0.0.1:18769
}
@badchat {
  path /v1/chat/completions
  method POST
}
handle @badchat {
  respond "wrong chat owner" 200
}
`)
  const result = await f.start()
  assert.equal(result.code, 1)
  assert.ok(result.stderr.includes('200 !== 401'))
})

it('rejects a redirect that converts chat POST into GET', async (t) => {
  const f = fixture(t)
  writeFileSync(join(f.service, 'deploy/relay.caddy'), `
@airi path /airi /airi/*
handle @airi {
  reverse_proxy 127.0.0.1:18769
}
@redirectchat {
  path /v1/chat/completions
  method POST
}
handle @redirectchat {
  header Location /v1/chat/completions
  respond 303
}
`)
  const result = await f.start()
  assert.equal(result.code, 1)
  assert.ok(result.stderr.includes('redirect'))
})

it('fails when an owned service exits abnormally during cleanup', async (t) => {
  const f = fixture(t)
  const entry = join(f.service, 'dist/main.mjs')
  writeFileSync(entry, `${readFileSync(entry, 'utf8')}
process.once('SIGTERM', () => { process.exitCode = 17 })
`)
  const result = await f.start()
  assert.equal(result.code, 1)
  assert.ok(result.stderr.includes('exited unexpectedly: 17'))
  assert.deepEqual(readdirSync(f.temporary), [])
})

it('rejects an assistant page sent with a 503 status', async (t) => {
  const f = fixture(t)
  const relay = join(f.service, 'deploy/relay.caddy')
  writeFileSync(relay, `
@brokenassistant {
  path /airi/assistant/
  method GET
}
handle @brokenassistant {
  header Content-Type text/html
  respond "AIRI 个人助理" 503
}
${readFileSync(relay, 'utf8')}`)
  const result = await f.start()
  assert.equal(result.code, 1)
  assert.ok(result.stderr.includes('503 !== 200'))
})

it.for(['HTTP', 'Chromium'])('rejects an assistant entry redirect in %s', async (client, t) => {
  const browser = client === 'Chromium'
  t.skip(browser && !process.env.AIRI_SMOKE_CHROMIUM)
  const f = fixture(t)
  if (browser)
    f.env.AIRI_SMOKE_CHROMIUM = process.env.AIRI_SMOKE_CHROMIUM
  const relay = join(f.service, 'deploy/relay.caddy')
  writeFileSync(relay, `
@redirectassistant {
  path /airi/assistant/
  not query v=1${browser ? '\n  header User-Agent *HeadlessChrome*' : ''}
}
redir @redirectassistant /airi/assistant/?v=1 302
${readFileSync(relay, 'utf8')}`)
  const result = await f.start()
  assert.equal(result.code, 1, result.stderr)
  assert.ok(result.stderr.includes(browser ? 'Assistant entry must not redirect' : '302 !== 200'), result.stderr)
})

it('cleans fixture resources when the model receives invalid JSON', async (t) => {
  const f = fixture(t)
  const finished = f.start()
  let config
  for (let tries = 0; tries < 50 && !config; tries++) {
    const path = readdirSync(f.temporary).find(name => name.startsWith('airi-relay-smoke-'))
    if (path && existsSync(join(f.temporary, path, 'assistant.json')))
      config = JSON.parse(readFileSync(join(f.temporary, path, 'assistant.json'), 'utf8'))
    else
      await delay(20)
  }
  assert.ok(config, 'The fixture config was not created')
  await fetch(`${config.model.baseUrl}/chat/completions`, { method: 'POST', body: '{', signal: AbortSignal.timeout(3000) }).catch(() => {})
  const result = await finished
  assert.equal(result.code, 1)
  assert.ok(result.stderr.includes('SyntaxError'))
  assert.deepEqual(readdirSync(f.temporary), [])
})

it.skipIf(!process.env.AIRI_SMOKE_CHROMIUM).for(['SIGINT', 'SIGTERM'])('cleans fixture resources on %s after Chromium starts', async (signal, t) => {
  const f = fixture(t)
  f.env.AIRI_SMOKE_CHROMIUM = process.env.AIRI_SMOKE_CHROMIUM
  let signalled = false
  const started = performance.now()
  const result = await f.start((output, child) => {
    if (output.includes('Chromium smoke: browser started.') && !signalled) {
      signalled = true
      child.kill(signal)
    }
  })
  assert.ok(signalled)
  assert.equal(result.code, 1)
  assert.ok(performance.now() - started < 10000)
  assert.deepEqual(readdirSync(f.temporary), [])
  for (const port of [18769, 19077]) {
    const probe = createServer()
    await new Promise((resolve, reject) => {
      probe.once('error', reject)
      probe.listen(port, '127.0.0.1', () => probe.close(resolve))
    })
  }
})

it.skipIf(!process.env.AIRI_SMOKE_CHROMIUM)('waits for Stage activation without a worker claiming existing pages', async (t) => {
  const f = fixture(t)
  f.env.AIRI_SMOKE_CHROMIUM = process.env.AIRI_SMOKE_CHROMIUM
  f.env.AIRI_SMOKE_STAGE_DIR = f.stage
  writeFileSync(join(f.stage, 'index.html'), '<main class="startup-covered-content"></main><script type="module" src="/airi/entry.js"></script>')
  writeFileSync(join(f.stage, 'entry.js'), `navigator.serviceWorker.register('/airi/sw.js')`)
  writeFileSync(join(f.stage, 'sw.js'), `
self.addEventListener('activate', event => event.waitUntil(new Promise(resolve => setTimeout(resolve, 6000))))
`)
  const result = await f.start()
  assert.equal(result.code, 0, result.stderr)
}, 14000)

it.skipIf(!process.env.AIRI_SMOKE_CHROMIUM)('keeps the assistant separate under an active Stage worker', async (t) => {
  const f = fixture(t)
  f.env.AIRI_SMOKE_CHROMIUM = process.env.AIRI_SMOKE_CHROMIUM
  f.env.AIRI_SMOKE_STAGE_DIR = f.stage
  writeFileSync(join(f.stage, 'index.html'), '<div id="app"></div><script type="module" src="/airi/entry.js"></script>')
  writeFileSync(join(f.stage, 'entry.js'), `
const content = document.createElement('main')
content.className = 'startup-covered-content'
content.textContent = 'Stage fixture'
document.querySelector('#app').append(content)
navigator.serviceWorker.register('/airi/sw.js')
`)
  const worker = `
self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()))
`
  writeFileSync(join(f.stage, 'sw.js'), worker)
  const accepted = await f.start()
  assert.equal(accepted.code, 0, accepted.stderr)
  for (const name of ['stage.png', 'assistant.png'])
    assert.ok(readFileSync(join(f.reports, name)).byteLength > 100)
  writeFileSync(join(f.stage, 'sw.js'), `${worker}
self.addEventListener('fetch', (event) => {
  if (event.request.mode === 'navigate' && new URL(event.request.url).pathname.startsWith('/airi/assistant/'))
    event.respondWith(fetch('/airi/'))
})
`)
  const rejected = await f.start()
  assert.equal(rejected.code, 1)
  assert.ok(rejected.stderr.includes('访问密钥'))
  assert.ok(existsSync(join(f.reports, 'assistant-failed.png')))
  writeFileSync(join(f.stage, 'sw.js'), worker)
  const entry = join(f.stage, 'entry.js')
  writeFileSync(entry, `${readFileSync(entry, 'utf8')}\nconsole.error('[ErrorBoundary] fixture route failed')\n`)
  const renderError = await f.start()
  assert.equal(renderError.code, 1)
  assert.ok(renderError.stderr.includes('[ErrorBoundary] fixture route failed'))
  assert.ok(existsSync(join(f.reports, 'stage-failed.png')))
}, 15000)
