import type { createApp } from './app'

import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { serveStatic } from '@hono/node-server/serve-static'

import { webPrefix } from './app'

const assistantPath = `${webPrefix}/assistant`
const webDir = fileURLToPath(new URL('../web/', import.meta.url))

/** 固定入口防止静态站点的 SPA 回退吞掉 API 请求。 */
export function mountWeb(app: ReturnType<typeof createApp>['app'], stageDir?: string) {
  const shell = `${assistantPath}/`
  app.get('/', c => c.redirect(`${webPrefix}/`, 308))
  for (const path of ['/assistant', '/assistant/'])
    app.get(path, c => c.redirect(shell, 308))
  app.get(assistantPath, c => c.redirect(shell, 308))
  app.get(shell, async (c, next) => {
    c.header('Content-Security-Policy', 'default-src \'none\'; script-src \'self\'; style-src \'self\'; connect-src \'self\'; base-uri \'none\'; form-action \'none\'; frame-ancestors \'none\'')
    c.header('Referrer-Policy', 'no-referrer')
    c.header('Cache-Control', 'no-store')
    return serveStatic({ path: 'index.html', root: webDir })(c, next)
  })
  for (const file of ['assistant.js', 'assistant.css'])
    app.get(`${shell}${file}`, serveStatic({ path: file, root: webDir }))
  app.all(`${assistantPath}/*`, c => c.json({ error: 'not_found' }, 404))
  app.get(webPrefix, c => c.redirect(`${webPrefix}/`, 308))
  if (!stageDir) {
    app.get(`${webPrefix}/`, c => c.redirect(shell, 302))
    return
  }
  if (!existsSync(join(stageDir, 'index.html')))
    throw new Error('AIRI Stage build is missing index.html')
  if (readdirSync(stageDir, { recursive: true, withFileTypes: true }).some(entry => entry.isSymbolicLink()))
    throw new Error('Stage build must not contain symbolic links')
  app.get(`${webPrefix}/*`, serveStatic({ root: stageDir, rewriteRequestPath: path => path.slice(webPrefix.length) }))
  app.get(`${webPrefix}/*`, async (c, next) => {
    if (!c.req.header('Accept')?.includes('text/html') || c.req.path.split('/').at(-1)?.includes('.'))
      return next()
    return serveStatic({ root: stageDir, path: 'index.html' })(c, next)
  })
}
