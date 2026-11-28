import type { Stats } from 'node:fs'

import { Buffer } from 'node:buffer'
import { constants, lstatSync, readdirSync, readFileSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { join } from 'node:path'

import * as v from 'valibot'

const stickerId = v.pipe(v.string(), v.regex(/^[\w-]{1,32}$/))
const stickerLabel = v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(40))
export const stickerRefSchema = v.object({ id: stickerId, label: stickerLabel })
export type StickerRef = v.InferOutput<typeof stickerRefSchema>

export interface StickerMeta extends StickerRef {
  file: string
  category?: string
  meaning?: string
}

const stickerCatalogEntrySchema = v.object({
  ...stickerRefSchema.entries,
  category: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(24))),
  meaning: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(80))),
})

const MAX_STICKER_BYTES = 2 * 1024 * 1024
const tagPattern = /^\[(?:表情|sticker)[ \t]*[:：]([^[\]\r\n]{1,40})\]$/iu

function isStickerFile(stat?: Stats) {
  return stat?.isFile() && stat.size > 0 && stat.size <= MAX_STICKER_BYTES
}

function skipTagWhitespace(text: string, end: number) {
  while (end > 0 && /[ \t\r\n]/.test(text[end - 1]))
    end--
  return end
}

/** 读取受限目录里的表情包清单，拒绝符号链接和目录越界。 */
export function loadStickerPack(dir: string): StickerMeta[] {
  if (lstatSync(dir).isSymbolicLink() || readdirSync(dir, { recursive: true, withFileTypes: true }).some(entry => entry.isSymbolicLink()))
    throw new Error('Sticker directory must not contain symbolic links')
  const catalogPath = join(dir, 'catalog.json')
  if (!lstatSync(catalogPath, { throwIfNoEntry: false })?.isFile())
    throw new Error('Sticker directory is missing catalog.json')
  const items = v.parse(v.array(stickerCatalogEntrySchema), JSON.parse(readFileSync(catalogPath, 'utf8')))
  const seen = new Set<string>()
  const pack: StickerMeta[] = []
  for (const { id, label, category, meaning } of items) {
    const key = id.toLowerCase()
    const file = `${id}.gif`
    if (seen.has(key) || !isStickerFile(lstatSync(join(dir, file), { throwIfNoEntry: false })))
      continue
    seen.add(key)
    const sticker: StickerMeta = { id, label, file }
    if (category)
      sticker.category = category
    if (meaning && meaning !== label)
      sticker.meaning = meaning
    pack.push(sticker)
  }
  if (!pack.length)
    throw new Error('Sticker directory has no matching GIF files')
  return pack
}

/** 即使 GIF 在启动后被替换，读取时也不跟随文件名指向的符号链接。 */
export async function readStickerGif(dir: string, file: string) {
  if (!file.endsWith('.gif') || !v.is(stickerId, file.slice(0, -4)))
    return
  try {
    const handle = await open(join(dir, file), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = await handle.stat()
      if (!isStickerFile(stat))
        return
      // Read at most one extra byte to detect growth after stat.
      const buffer = Buffer.alloc(stat.size + 1)
      let length = 0
      while (length < buffer.length) {
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length)
        if (!bytesRead)
          break
        length += bytesRead
      }
      if (length > 0 && length <= stat.size)
        return buffer.subarray(0, length)
    }
    finally {
      await handle.close()
    }
  }
  catch {
    return undefined
  }
}

/** 只移除末尾连续的有效格式标记，并选择其中最后一个已登记的表情。 */
export function extractSticker(text: string, stickers: StickerMeta[]): { text: string, sticker: StickerMeta | null } {
  let sticker: StickerMeta | null = null
  let end = text.length
  let lineStart = end
  while (end > 0) {
    const tagEnd = skipTagWhitespace(text, end)
    if (text[tagEnd - 1] !== ']')
      break
    // Limit the match to the last bracket pair and scan each tag line only once.
    const start = text.lastIndexOf('[', tagEnd - 1)
    if (start < 0 || text[start - 1] === '\\')
      break
    const match = tagPattern.exec(text.slice(start, tagEnd))
    if (!match)
      break
    if (start < lineStart) {
      lineStart = start
      while (lineStart > 0 && text[lineStart - 1] !== '\n' && text[lineStart - 1] !== '\r')
        lineStart--
      if (/^(?: {4}| {0,3}\t)/.test(text.slice(lineStart, lineStart + 4)))
        break
    }
    if (!sticker) {
      const key = match[1].trim().toLowerCase()
      sticker = stickers.find(item => item.id.toLowerCase() === key)
        ?? stickers.find(item => item.label.toLowerCase() === key)
        ?? null
    }
    end = skipTagWhitespace(text, start)
  }
  return { text: text.slice(0, end), sticker }
}

/** 生成用于模型系统提示词的表情选择规则和分类目录。 */
export function formatStickerPrompt(stickers: StickerMeta[]): string {
  if (!stickers.length)
    return ''
  const list = Array.from(Map.groupBy(stickers, item => item.category ?? '未分类'), ([category, items]) => {
    const entries = items.map(({ id, label, meaning }) => `${id}:${label}${meaning && meaning !== label ? `(${meaning})` : ''}`)
    return `${category}：${entries.join('、')}`
  }).join('\n')
  return `
表情选择规则：
1. 纯知识讲解、长篇史料或诗词解读、指令查询，或语气平实严肃时，默认不发表情。只有回复末尾有明确的情绪落点才考虑发送，例如嘴硬抖包袱、吐槽、安慰、庆祝、摸鱼打趣、道早晚安。
2. 必须按你自己的角色视角（回应者视角）选表情，而不是替对方表达情绪：例如对方喊累、难过或吐槽时，你是安慰陪伴的一方（应选慰劳、摸摸头、别难过、有我在、抱抱等），不要选「好累」「心累」「让我缓缓」替对方喊累；你嘴硬辩解、偷笑、打趣或送祝福时，选你此刻的神态。
3. 先判断你这句回复末尾的态度与神态，再到对应分类挑语义高度贴合的一张。找不到就不发。知识讲解和严肃问答禁止用「收到！」「好的」「开心」等万能表情凑数。
4. 最多在整段回复最末尾附一个 [表情:编号]。不要连发，不要自造编号。
可用表情包：
${list}`
}
