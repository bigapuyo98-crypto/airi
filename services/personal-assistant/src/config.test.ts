import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, it } from 'vitest'

import { loadConfig } from './config'

const principals = [{ id: 'fixture', key: 'test-key-that-is-long-enough-only-fixture' }]
const model = { baseUrl: 'https://example.com/v1', key: 'fixture', model: 'fixture' }

it('rejects private data paths inside the served Stage directory', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'airi-config-test-')))
  try {
    const stageDir = join(dir, 'stage')
    const stageAlias = join(dir, 'stage-alias')
    const config = join(dir, 'assistant.json')
    mkdirSync(stageDir)
    symlinkSync(stageDir, stageAlias)
    const options = { stageDir, dbPath: join(dir, 'assistant.sqlite'), principals, model }
    writeFileSync(config, JSON.stringify(options))
    expect(loadConfig(config).dbPath).toBe(options.dbPath)
    writeFileSync(join(stageDir, 'assistant.json'), JSON.stringify(options))
    expect(() => loadConfig(join(stageDir, 'assistant.json'))).toThrow(/outside static files/)
    writeFileSync(config, JSON.stringify({ ...options, dbPath: join(stageAlias, 'assistant.sqlite') }))
    expect(() => loadConfig(config)).toThrow(/outside static files/)
    const target = join(stageDir, 'not-created.sqlite')
    symlinkSync(target, options.dbPath)
    writeFileSync(config, JSON.stringify(options))
    expect(() => loadConfig(config)).toThrow(/database symlink/)
    writeFileSync(target, '')
    expect(() => loadConfig(config)).toThrow(/outside static files/)
  }
  finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('rejects the config and database inside a sticker directory, including aliased paths', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'airi-config-test-')))
  try {
    const stickerDir = join(dir, 'stickers')
    const stickerAlias = join(dir, 'alias')
    mkdirSync(stickerDir)
    symlinkSync(stickerDir, stickerAlias)
    const config = join(dir, 'assistant.json')
    const options = { stickerDir: stickerAlias, dbPath: join(dir, 'assistant.sqlite'), principals, model }
    writeFileSync(config, JSON.stringify(options))
    expect(loadConfig(config).stickerDir).toBe(stickerDir)

    const nestedConfig = join(stickerAlias, 'assistant.json')
    writeFileSync(nestedConfig, JSON.stringify(options))
    expect(() => loadConfig(nestedConfig)).toThrow(/outside static files/)
    writeFileSync(config, JSON.stringify({ ...options, dbPath: join(stickerAlias, 'assistant.sqlite') }))
    expect(() => loadConfig(config)).toThrow(/outside static files/)
  }
  finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it.each([
  ['identical roots', 'Stage', 'Stage'],
  ['stickers inside Stage', 'Stage', 'Stage/child'],
  ['Stage inside stickers', 'Stage/child', 'Stage'],
  ['a symbolic link to Stage', 'Stage', 'alias'],
  ['a child through a symbolic link', 'alias/child', 'Stage'],
])('rejects overlapping static roots: %s', (_label, stage, stickers) => {
  const dir = mkdtempSync(join(tmpdir(), 'airi-config-test-'))
  try {
    mkdirSync(join(dir, 'Stage', 'child'), { recursive: true })
    symlinkSync('Stage', join(dir, 'alias'))
    const config = join(dir, 'assistant.json')
    writeFileSync(config, JSON.stringify({
      stageDir: join(dir, stage),
      stickerDir: join(dir, stickers),
      dbPath: join(dir, 'assistant.sqlite'),
      principals,
      model,
    }))
    expect(() => loadConfig(config)).toThrow(/stageDir and stickerDir must not overlap/)
  }
  finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('distinguishes case variants by directory identity on the current volume', () => {
  const dir = mkdtempSync(join(tmpdir(), 'airi-config-test-'))
  try {
    const stageDir = join(dir, 'Stage')
    const caseVariant = join(dir, 'stage')
    const config = join(dir, 'assistant.json')
    mkdirSync(join(stageDir, 'child'), { recursive: true })
    const options = { stageDir, dbPath: join(dir, 'assistant.sqlite'), principals, model }
    if (existsSync(caseVariant)) {
      for (const stickerDir of [caseVariant, join(caseVariant, 'child')]) {
        writeFileSync(config, JSON.stringify({ ...options, stickerDir }))
        expect(() => loadConfig(config)).toThrow(/stageDir and stickerDir must not overlap/)
      }
    }
    else {
      mkdirSync(caseVariant)
      writeFileSync(config, JSON.stringify({ ...options, stickerDir: caseVariant }))
      expect(loadConfig(config).stickerDir).toBe(realpathSync.native(caseVariant))
    }
    const stickerDir = join(dir, 'Stage-stickers')
    mkdirSync(stickerDir)
    writeFileSync(config, JSON.stringify({ ...options, stickerDir }))
    expect(loadConfig(config).stickerDir).toBe(realpathSync.native(stickerDir))
  }
  finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it.each(['config', 'database'])('checks the %s parent by directory identity across case variants', (privatePath) => {
  const dir = mkdtempSync(join(tmpdir(), 'airi-config-test-'))
  try {
    const stageDir = join(dir, 'Stage')
    const alias = join(dir, 'stage')
    mkdirSync(join(stageDir, 'child'), { recursive: true })
    const sameDirectory = existsSync(alias)
    if (!sameDirectory)
      mkdirSync(join(alias, 'child'), { recursive: true })
    const misplaced = join(alias, 'child')
    const config = join(privatePath === 'config' ? misplaced : dir, 'assistant.json')
    const dbDir = privatePath === 'database' ? misplaced : dir
    const dbPath = join(dbDir, 'assistant.sqlite')
    writeFileSync(config, JSON.stringify({ stageDir, dbPath, principals, model }))
    expect(existsSync(dbPath)).toBe(false)
    if (sameDirectory)
      expect(() => loadConfig(config)).toThrow(/outside static files/)
    else
      expect(loadConfig(config).dbPath).toBe(join(realpathSync(dbDir), 'assistant.sqlite'))
  }
  finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('accepts only a bare HTTPS public origin', () => {
  const dir = mkdtempSync(join(tmpdir(), 'airi-config-test-'))
  try {
    const config = join(dir, 'assistant.json')
    const options = { dbPath: join(dir, 'assistant.sqlite'), principals, model }
    writeFileSync(config, JSON.stringify({ ...options, publicOrigin: 'https://example.com:8443/' }))
    expect(loadConfig(config).publicOrigin).toBe('https://example.com:8443')

    for (const publicOrigin of [
      'http://example.com',
      'https://user@example.com',
      'https://@example.com',
      'https://example.com/path',
      'https://example.com/path/..',
      'https://example.com/?',
      'https://example.com/#',
      'https://example.com?query=1',
      'https://example.com#fragment',
    ]) {
      writeFileSync(config, JSON.stringify({ ...options, publicOrigin }))
      expect(() => loadConfig(config), publicOrigin).toThrow()
    }
  }
  finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
