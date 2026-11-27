import { mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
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
      expect(page.headers.get('Content-Security-Policy')).toBe('default-src \'none\'; script-src \'self\'; style-src \'self\'; img-src \'self\'; connect-src \'self\'; base-uri \'none\'; form-action \'none\'; frame-ancestors \'none\'')
      expect(await page.text()).toContain('AIRI 个人助理')
      expect((await app.request('/airi/assistant/assistant.js')).status).toBe(200)
      expect((await app.request('/airi/assistant/stickers/002.gif')).status).toBe(404)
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

  it('serves only registered sticker GIF files and only for GET', async () => {
    const stickerDir = mkdtempSync(join(tmpdir(), 'airi-sticker-web-test-'))
    const { app, close } = createApp({ dbPath: ':memory:', persona: 'Test', principals: [], generate: async () => 'OK' })
    try {
      const sticker = { id: '002', label: '开心', file: '002.gif' }
      const path = join(stickerDir, sticker.file)
      writeFileSync(path, 'GIF89a')
      writeFileSync(join(stickerDir, '003.gif'), 'unregistered file')
      writeFileSync(join(stickerDir, 'catalog.json'), 'catalog')
      mountWeb(app, undefined, { stickerDir, stickers: [sticker] })
      const route = '/airi/assistant/stickers'
      const response = await app.request(`${route}/002.gif`)
      expect(response.status).toBe(200)
      expect(response.headers.get('Content-Type')).toBe('image/gif')
      expect(response.headers.get('Cache-Control')).toMatch(/^public, max-age=\d+$/)
      expect(await response.text()).toBe('GIF89a')
      for (const file of ['003.gif', 'catalog.json', '..%2Fstickers%2F002.gif', '%252e%252e%252f002.gif', '%3002.gif'])
        expect((await app.request(`${route}/${file}`)).status).toBe(404)
      for (const method of ['HEAD', 'POST'])
        expect((await app.request(`${route}/002.gif`, { method })).status).toBe(404)

      unlinkSync(path)
      symlinkSync('003.gif', path)
      expect((await app.request(`${route}/002.gif`)).status).toBe(404)
    }
    finally {
      close()
      rmSync(stickerDir, { recursive: true, force: true })
    }
  })
})
