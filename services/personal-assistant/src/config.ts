import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'

import * as v from 'valibot'

import { contextExclusionSchema } from './history'

const text = v.pipe(v.string(), v.trim(), v.minLength(1))
const identity = v.pipe(text, v.maxLength(200))
const pathValue = v.pipe(text, v.check(isAbsolute))
const note = v.strictObject({ principal: identity, title: identity, content: v.pipe(text, v.maxLength(6000)) })
const principal = v.strictObject({
  id: identity,
  key: v.pipe(text, v.regex(/^[\w-]{32,128}$/)),
  dingtalk: v.optional(v.strictObject({ corpId: identity, staffId: identity })),
  contextExclusions: v.optional(v.pipe(v.array(contextExclusionSchema), v.maxLength(50))),
})
const configSchema = v.strictObject({
  port: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(65535)), 18765),
  dbPath: pathValue,
  stageDir: v.optional(pathValue),
  stickerDir: v.optional(pathValue),
  publicOrigin: v.optional(v.pipe(text, v.regex(/^https:\/\/[^/?#\\@\s\p{Cc}]+\/?$/iu), v.url())),
  persona: v.optional(v.pipe(text, v.maxLength(5000)), '你是 AIRI 个人助理。默认使用中文，先给结论，再给依据。'),
  principals: v.pipe(v.array(principal), v.minLength(1), v.maxLength(10)),
  model: v.strictObject({ baseUrl: v.pipe(text, v.url()), key: text, model: identity }),
  tavilyKey: v.optional(text),
  knowledge: v.optional(v.strictObject({
    trustedHosts: v.pipe(v.array(v.pipe(text, v.regex(/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/))), v.maxLength(50)),
    thinking: v.optional(v.picklist(['enabled', 'disabled'])),
  })),
  dingtalk: v.optional(v.strictObject({ clientId: identity, clientSecret: text })),
  notes: v.optional(v.pipe(v.array(note), v.maxLength(200)), []),
})

/** 网页与钉钉共用的身份。历史、长期记忆和知识条目按 `id` 归属。不要把同一个 `id` 分配给另一个人。 */
export type Principal = v.InferOutput<typeof principal>

function databasePath(path: string) {
  if (existsSync(path))
    return realpathSync(path)
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink())
    throw new Error('Dangling database symlink')
  return join(realpathSync(dirname(path)), basename(path))
}

function isInside(root: string, file: string) {
  const fromRoot = relative(root, file)
  return !isAbsolute(fromRoot) && fromRoot !== '..' && !fromRoot.startsWith(`..${sep}`)
}

function containsDirectory(root: string, dir: string) {
  if (isInside(root, dir))
    return true
  // Directory identity also covers aliases on case-insensitive volumes.
  const rootStat = statSync(root, { bigint: true })
  while (true) {
    const stat = statSync(dir, { bigint: true })
    if (stat.dev === rootStat.dev && stat.ino === rootStat.ino)
      return true
    const parent = dirname(dir)
    if (parent === dir)
      return false
    dir = parent
  }
}

/** 读取服务配置，在建库和启动 HTTP 之前拒绝越界路径。 */
export function loadConfig(path: string) {
  const data: unknown = JSON.parse(readFileSync(path, 'utf8'))
  const parsed = v.safeParse(configSchema, data)
  if (!parsed.success)
    throw new Error('Invalid assistant configuration')
  const config = parsed.output
  if (config.knowledge && !config.tavilyKey)
    throw new Error('Automatic knowledge search requires Tavily credentials')
  const ids = new Set(config.principals.map(person => person.id))
  const keys = new Set(config.principals.map(person => person.key))
  const bindings = config.principals.flatMap(person => person.dingtalk ? [JSON.stringify(person.dingtalk)] : [])
  if (ids.size !== config.principals.length || keys.size !== ids.size || new Set(bindings).size !== bindings.length)
    throw new Error('Duplicate assistant identity, key or DingTalk binding')
  if (config.notes.some(entry => !ids.has(entry.principal)))
    throw new Error('Unknown note owner')
  if (!!config.dingtalk !== !!bindings.length)
    throw new Error('DingTalk needs credentials and at least one identity binding')
  const url = new URL(config.model.baseUrl)
  const loopback = url.hostname === '127.0.0.1' || url.hostname === '[::1]'
  if (url.username || url.password || url.hash || url.search || (url.protocol !== 'https:' && (!loopback || url.protocol !== 'http:')))
    throw new Error('Model base URL must be HTTPS or use a loopback test server')
  const publicOrigin = config.publicOrigin ? new URL(config.publicOrigin).origin : undefined
  const dbPath = databasePath(config.dbPath)
  const stageDir = config.stageDir && realpathSync.native(config.stageDir)
  const stickerDir = config.stickerDir && realpathSync.native(config.stickerDir)
  if (stageDir && stickerDir && (containsDirectory(stageDir, stickerDir) || containsDirectory(stickerDir, stageDir)))
    throw new Error('stageDir and stickerDir must not overlap')
  const staticRoots = [stageDir, stickerDir].filter((dir): dir is string => Boolean(dir))
  if (staticRoots.length) {
    const configDir = dirname(realpathSync(path))
    const dbDir = dirname(dbPath)
    if (staticRoots.some(root => dbPath === root || containsDirectory(root, configDir) || containsDirectory(root, dbDir)))
      throw new Error('Keep the config and database outside static files')
  }
  return { ...config, stageDir, stickerDir, publicOrigin, dbPath }
}
