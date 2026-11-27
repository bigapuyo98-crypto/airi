import { Buffer } from 'node:buffer'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'

import { afterEach, describe, expect, it } from 'vitest'

import { extractSticker, formatStickerPrompt, loadStickerPack, readStickerGif } from './stickers'

const pack = [
  { id: '002', label: '开心', file: '002.gif' },
  { id: '035', label: '好家伙', file: '035.gif' },
]
const cleanup: (() => void)[] = []

afterEach(() => {
  for (const fn of cleanup.splice(0).reverse())
    fn()
})

describe('sticker pack', () => {
  it('loads valid GIF catalog entries and rejects symlinks', () => {
    const dir = mkdtempSync(join(tmpdir(), 'airi-stickers-test-'))
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    writeFileSync(join(dir, 'catalog.json'), JSON.stringify([
      { id: '002', label: '开心', meaning: { unused: true }, category: '情绪' },
      { id: '002', label: '重复表情' },
      { id: '066', label: '同名目录' },
      { id: '099', label: '缺失图' },
    ]))
    mkdirSync(join(dir, '066.gif'))
    writeFileSync(join(dir, '002.gif'), 'GIF89a')
    expect(loadStickerPack(dir)).toEqual([pack[0]])

    symlinkSync('002.gif', join(dir, 'alias.gif'))
    expect(() => loadStickerPack(dir)).toThrow(/symbolic links/)
  })

  it('rejects empty and oversized GIFs at load and after replacement', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'airi-stickers-test-'))
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    const maxBytes = 2 * 1024 * 1024
    writeFileSync(join(dir, 'catalog.json'), JSON.stringify([
      { id: '001', label: '过大' },
      { id: '002', label: '开心' },
      { id: '003', label: '空文件' },
    ]))
    const large = join(dir, '001.gif')
    const valid = join(dir, '002.gif')
    writeFileSync(large, Buffer.alloc(maxBytes + 1))
    writeFileSync(valid, Buffer.alloc(maxBytes))
    writeFileSync(join(dir, '003.gif'), '')
    expect(loadStickerPack(dir)).toEqual([pack[0]])
    expect(await readStickerGif(dir, '002.gif')).toHaveLength(maxBytes)
    expect(await readStickerGif(dir, '003.gif')).toBeUndefined()
    truncateSync(valid, maxBytes + 1)
    expect(await readStickerGif(dir, '002.gif')).toBeUndefined()
    expect(() => loadStickerPack(dir)).toThrow(/no matching GIF files/)
  })

  it('lists registered IDs and labels and tells the model to select at most one', () => {
    expect(formatStickerPrompt(pack)).toContain('[表情:编号]')
    expect(formatStickerPrompt(pack)).toContain('002:开心、035:好家伙')
    expect(formatStickerPrompt(pack)).not.toContain('.gif')
    expect(formatStickerPrompt([])).toBe('')
  })

  it('extracts the last registered tail sticker by id or label', () => {
    expect(extractSticker('聊唐诗我可太精神了 [表情:002]', pack)).toEqual({
      text: '聊唐诗我可太精神了',
      sticker: pack[0],
    })
    expect(extractSticker('这典故你都记得 [表情:002] [表情:好家伙] [sticker:unknown]\n', pack)).toEqual({
      text: '这典故你都记得',
      sticker: pack[1],
    })
    expect(extractSticker('哼 [表情:不存在]', pack)).toEqual({
      text: '哼',
      sticker: null,
    })
    expect(extractSticker('收到 [表情：] [表情: 002 ]', pack)).toEqual({
      text: '收到 [表情：]',
      sticker: pack[0],
    })
  })

  it('leaves inline examples, nested brackets and overlong tags intact', () => {
    const body = '  示例：`[sticker:demo]`\n\n\n还可以写 [表情:002]。'
    expect(extractSticker(body, pack)).toEqual({ text: body, sticker: null })
    expect(extractSticker(`${body}\n[表情:002]  \n`, pack)).toEqual({ text: body, sticker: pack[0] })
    for (const text of ['收到 [表情:外层[普通文本]', `收到 [表情:${'长'.repeat(41)}]`])
      expect(extractSticker(text, pack)).toEqual({ text, sticker: null })
  })

  it.each([
    '示例：\n\n    [表情:002]',
    '示例：\n\n\t[表情:002]',
    '示例：\n\n    内联示例 [表情:002]',
    '\\[表情:002]',
  ])('preserves a sticker example in %j', (text) => {
    expect(extractSticker(text, pack)).toEqual({ text, sticker: null })
  })

  it.each(['[表情:'.repeat(20_000), `[sticker:${' '.repeat(20_000)}]`])('does not repeatedly scan long malformed tags (%#)', (text) => {
    const start = performance.now()
    expect(extractSticker(text, pack)).toEqual({ text, sticker: null })
    expect(performance.now() - start).toBeLessThan(750)
  })
})
