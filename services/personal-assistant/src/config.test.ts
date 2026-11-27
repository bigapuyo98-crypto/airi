import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, it } from 'vitest'

import { loadConfig } from './config'

it('rejects private data paths inside the served Stage directory', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'airi-config-test-')))
  try {
    const stageDir = join(dir, 'stage')
    const stageAlias = join(dir, 'stage-alias')
    const config = join(dir, 'assistant.json')
    mkdirSync(stageDir)
    symlinkSync(stageDir, stageAlias)
    const options = { stageDir, dbPath: join(dir, 'assistant.sqlite'), principals: [{ id: 'fixture', key: 'test-key-that-is-long-enough-only-fixture' }], model: { baseUrl: 'https://example.com/v1', key: 'fixture', model: 'fixture' } }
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
