import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { createApp } from './app'
import { mountWeb } from './web'

describe('airi web prefix', () => {
  it('rejects static artifacts that contain symlinks', () => {
    const stageDir = mkdtempSync(join(tmpdir(), 'airi-stage-test-'))
    const { app, close } = createApp({ dbPath: ':memory:', persona: 'Test', principals: [{ id: 'owner', key: 'test-web-key-not-for-use' }], generate: async () => 'OK' })
    try {
      writeFileSync(join(stageDir, 'index.html'), '<title>Stage fixture</title>')
      symlinkSync('index.html', join(stageDir, 'alias.html'))
      expect(() => mountWeb(app, stageDir)).toThrow(/symbolic links/)
    }
    finally {
      close()
      rmSync(stageDir, { recursive: true, force: true })
    }
  })

  it('serves the private assistant separately from Stage and does not claim gateway routes', async () => {
    const stageDir = mkdtempSync(join(tmpdir(), 'airi-stage-test-'))
    const key = 'test-web-key-not-for-use'
    const { app, close } = createApp({ dbPath: ':memory:', persona: 'Test', principals: [{ id: 'owner', key }], generate: async () => 'OK' })
    try {
      writeFileSync(join(stageDir, 'index.html'), '<title>Stage fixture</title>')
      writeFileSync(join(stageDir, 'test.css'), 'body {}')
      mountWeb(app, stageDir)
      expect((await app.request('/')).headers.get('Location')).toBe('/airi/')
      expect((await app.request('/assistant/')).headers.get('Location')).toBe('/airi/assistant/')
      expect((await app.request('/airi')).headers.get('Location')).toBe('/airi/')
      expect(await (await app.request('/airi/')).text()).toContain('Stage fixture')
      expect(await (await app.request('/airi/settings', { headers: { Accept: 'text/html' } })).text()).toContain('Stage fixture')
      expect(await (await app.request('/airi/test.css')).text()).toBe('body {}')
      expect((await app.request('/airi/missing.js', { headers: { Accept: 'text/html' } })).status).toBe(404)
      expect((await app.request('/airi/assistant')).headers.get('Location')).toBe('/airi/assistant/')
      const page = await app.request('/airi/assistant/')
      expect(page.status).toBe(200)
      expect(page.headers.get('Content-Security-Policy')).toContain('connect-src \'self\'')
      expect(await page.text()).toContain('AIRI 个人助理')
      expect((await app.request('/airi/assistant/assistant.js')).status).toBe(200)
      expect((await app.request('/airi/assistant/api/turns')).status).toBe(401)
      const notFound = await app.request('/airi/assistant/api/typo', { headers: { Authorization: `Bearer ${key}`, Accept: 'text/html' } })
      expect(notFound.status).toBe(404)
      expect(await notFound.json()).toEqual({ error: 'not_found' })
      expect((await app.request('/v1/models')).status).toBe(404)
    }
    finally {
      close()
      rmSync(stageDir, { recursive: true, force: true })
    }
  })
})
