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
      { id: '002', label: '开心' },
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

  it('loadStickerPack trims optional metadata and omits redundant meaning', () => {
    const dir = mkdtempSync(join(tmpdir(), 'airi-stickers-test-'))
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    const entries = [
      { id: '001', label: '委屈', category: ' 情绪状态 ', meaning: ' 嘴硬但委屈 ' },
      { id: '002', label: ' 开心 ', category: '情绪状态', meaning: ' 开心 ' },
      { id: '035', label: '好家伙' },
      { id: '036', label: '晚安', category: ' ', meaning: ' ' },
    ]
    writeFileSync(join(dir, 'catalog.json'), JSON.stringify(entries))
    for (const { id } of entries)
      writeFileSync(join(dir, `${id}.gif`), 'GIF89a')

    expect(loadStickerPack(dir)).toStrictEqual([
      { id: '001', label: '委屈', file: '001.gif', category: '情绪状态', meaning: '嘴硬但委屈' },
      { ...pack[0], category: '情绪状态' },
      pack[1],
      { id: '036', label: '晚安', file: '036.gif' },
    ])
  })

  it.each([['category', 24], ['meaning', 80]] as const)('loadStickerPack limits the length of %s after trimming', (field, maxLength) => {
    const dir = mkdtempSync(join(tmpdir(), 'airi-stickers-test-'))
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    const catalogPath = join(dir, 'catalog.json')
    writeFileSync(join(dir, '002.gif'), 'GIF89a')
    const limit = '长'.repeat(maxLength)
    writeFileSync(catalogPath, JSON.stringify([{ id: '002', label: '开心', [field]: ` ${limit} ` }]))
    expect(loadStickerPack(dir)).toStrictEqual([{ ...pack[0], [field]: limit }])

    writeFileSync(catalogPath, JSON.stringify([{ id: '002', label: '开心', [field]: `${limit}长` }]))
    expect(() => loadStickerPack(dir)).toThrow()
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

  it('formatStickerPrompt groups entries and shows only distinct meanings', () => {
    const prompt = formatStickerPrompt([
      { ...pack[0], category: '情绪状态', meaning: '开心' },
      pack[1],
      { id: '009', label: '收到！', file: '009.gif', category: '日常回应', meaning: '确认已收到消息' },
      { id: '001', label: '委屈', file: '001.gif', category: '情绪状态', meaning: '嘴硬但委屈' },
      { id: '036', label: '晚安', file: '036.gif' },
    ])
    expect(prompt.split('\n')).toEqual(expect.arrayContaining([
      '情绪状态：002:开心、001:委屈(嘴硬但委屈)',
      '日常回应：009:收到！(确认已收到消息)',
      '未分类：035:好家伙、036:晚安',
    ]))
    expect(prompt).not.toContain('002:开心(开心)')
    expect(prompt).not.toContain('.gif')
    expect(formatStickerPrompt([])).toBe('')
  })

  it('formatStickerPrompt requires a close emotional match from the assistant perspective', () => {
    const prompt = formatStickerPrompt(pack)
    expect(prompt).toContain('纯知识讲解、长篇史料或诗词解读、指令查询，或语气平实严肃时，默认不发表情')
    expect(prompt).toContain('只有回复末尾有明确的情绪落点才考虑发送')
    expect(prompt).toContain('必须按你自己的角色视角（回应者视角）选表情，而不是替对方表达情绪')
    expect(prompt).toContain('对方喊累、难过或吐槽时，你是安慰陪伴的一方')
    expect(prompt).toContain('找不到就不发')
    expect(prompt).toContain('知识讲解和严肃问答禁止用「收到！」「好的」「开心」等万能表情凑数')
    expect(prompt).toContain('最多在整段回复最末尾附一个 [表情:编号]')
    expect(prompt).toContain('不要连发，不要自造编号')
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
