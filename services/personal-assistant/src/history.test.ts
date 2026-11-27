import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { expect, it } from 'vitest'

import { createApp } from './app'
import { openHistory } from './history'

it('recovers an older STRICT database after read-only and migration failures without losing turns', () => {
  const dir = mkdtempSync(join(tmpdir(), 'airi-history-test-'))
  const path = join(dir, 'assistant.sqlite')
  try {
    {
      using db = new DatabaseSync(path)
      db.exec(`
        CREATE TABLE turns (
          sequence INTEGER PRIMARY KEY,
          principal TEXT NOT NULL,
          channel TEXT NOT NULL,
          id TEXT NOT NULL,
          text TEXT NOT NULL,
          answer TEXT,
          status TEXT NOT NULL DEFAULT 'pending',
          delivery TEXT,
          sources TEXT NOT NULL DEFAULT '[]',
          UNIQUE (principal, channel, id)
        ) STRICT;
        INSERT INTO turns (principal, channel, id, text, answer, status, sources)
          VALUES ('owner', 'web', 'old', '问题', '已有回复', 'done', '[{"title":"已有来源"}]');
        INSERT INTO turns (principal, channel, id, text, delivery)
          VALUES ('owner', 'dingtalk', 'unfinished', '未完成', 'pending');
      `)
    }
    {
      using db = new DatabaseSync(path, { readOnly: true })
      expect(() => openHistory(db)).toThrow(/readonly database/)
      expect(db.prepare('SELECT id FROM turns ORDER BY sequence').all()).toEqual([{ id: 'old' }, { id: 'unfinished' }])
    }
    {
      using db = new DatabaseSync(path)
      db.exec(`
        CREATE TRIGGER stop_migration BEFORE UPDATE OF status ON turns
        BEGIN SELECT RAISE(ABORT, 'fixture migration failed'); END;
      `)
    }
    expect(() => createApp({ dbPath: path, persona: '', principals: [], generate: async () => '' })).toThrow('fixture migration failed')
    {
      using db = new DatabaseSync(path)
      expect(db.prepare(`SELECT name FROM pragma_table_info('turns') WHERE name = 'sticker'`).get()).toBeUndefined()
      expect(db.prepare('SELECT id, answer, status, delivery FROM turns ORDER BY sequence').all()).toEqual([
        { id: 'old', answer: '已有回复', status: 'done', delivery: null },
        { id: 'unfinished', answer: null, status: 'pending', delivery: 'pending' },
      ])
      db.exec('DROP TRIGGER stop_migration')
    }
    const sticker = { id: '002', label: '开心' }
    {
      using db = new DatabaseSync(path)
      const history = openHistory(db)
      expect(history.history('owner')).toEqual([
        { channel: 'web', id: 'old', text: '问题', answer: '已有回复', status: 'done', delivery: null, sources: [{ title: '已有来源' }], sticker: null },
        { channel: 'dingtalk', id: 'unfinished', text: '未完成', answer: null, status: 'unknown', delivery: 'unknown', sources: [], sticker: null },
      ])
      expect(history.reserve('owner', 'web', 'new', '你好')).toBe(true)
      history.finish('owner', 'web', 'new', 'done', '收到', [], sticker)
    }
    using db = new DatabaseSync(path)
    const history = openHistory(db)
    expect(history.history('owner')).toHaveLength(3)
    expect(history.requireTurn('owner', 'web', 'old')).toMatchObject({ answer: '已有回复', sticker: null })
    expect(history.requireTurn('owner', 'web', 'new')).toMatchObject({ answer: '收到', sticker })
  }
  finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
