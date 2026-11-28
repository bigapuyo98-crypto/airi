import type { DatabaseSync } from 'node:sqlite'

import type { StickerRef } from './stickers'

import * as v from 'valibot'

import { stickerRefSchema } from './stickers'

const sourceRef = v.object({ title: v.string(), url: v.optional(v.string()) })
const channelSchema = v.picklist(['web', 'dingtalk'])
export const messageIdSchema = v.pipe(v.string(), v.minLength(1), v.maxLength(200))
export const contextExclusionSchema = v.strictObject({ channel: channelSchema, id: messageIdSchema })
const turnRow = v.object({
  channel: channelSchema,
  id: v.string(),
  text: v.string(),
  answer: v.nullable(v.string()),
  status: v.picklist(['pending', 'done', 'failed', 'unknown']),
  delivery: v.nullable(v.picklist(['pending', 'sent', 'unknown'])),
  sources: v.pipe(v.string(), v.transform((value): unknown => JSON.parse(value)), v.array(sourceRef)),
  sticker: v.nullable(v.pipe(v.string(), v.transform((value): unknown => JSON.parse(value)), stickerRefSchema)),
})

export type Channel = v.InferOutput<typeof turnRow>['channel']
export type Turn = v.InferOutput<typeof turnRow>
export type SourceRef = v.InferOutput<typeof sourceRef>
type ContextExclusion = v.InferOutput<typeof contextExclusionSchema>

/** 数据库只由一个常驻进程持有。中断的调用不能保证未执行，因此重启后标为 unknown。 */
export function openHistory(db: DatabaseSync) {
  db.exec(`
    PRAGMA locking_mode = EXCLUSIVE;
    PRAGMA journal_mode = WAL;
    BEGIN IMMEDIATE;
    CREATE TABLE IF NOT EXISTS turns (
      sequence INTEGER PRIMARY KEY,
      principal TEXT NOT NULL,
      channel TEXT NOT NULL,
      id TEXT NOT NULL,
      text TEXT NOT NULL,
      answer TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      delivery TEXT,
      sources TEXT NOT NULL DEFAULT '[]',
      sticker TEXT,
      UNIQUE (principal, channel, id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS turns_principal_sequence ON turns (principal, sequence);
    CREATE TABLE IF NOT EXISTS memories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      principal TEXT NOT NULL,
      text TEXT NOT NULL,
      UNIQUE (principal, text)
    ) STRICT;
  `)
  if (!db.prepare(`SELECT 1 FROM pragma_table_info('turns') WHERE name = 'sticker'`).get())
    db.exec('ALTER TABLE turns ADD COLUMN sticker TEXT')
  db.exec(`
    UPDATE turns SET status = 'unknown' WHERE status = 'pending';
    UPDATE turns SET delivery = 'unknown' WHERE delivery = 'pending';
    COMMIT;
  `)
  const history = db.prepare('SELECT * FROM turns WHERE principal = ? ORDER BY sequence DESC LIMIT 40')
  const context = db.prepare(`
    SELECT * FROM turns
    WHERE principal = ? AND status = 'done' AND text NOT LIKE '/%'
      AND NOT EXISTS (
        SELECT 1 FROM json_each(?) AS exclusion
        WHERE json_extract(exclusion.value, '$.channel') = turns.channel
          AND json_extract(exclusion.value, '$.id') = turns.id
      )
    ORDER BY sequence DESC LIMIT 12
  `)
  const find = db.prepare('SELECT * FROM turns WHERE principal = ? AND channel = ? AND id = ?')
  const insert = db.prepare(`INSERT INTO turns (principal, channel, id, text, delivery) VALUES (?, ?, ?, ?, ?) ON CONFLICT (principal, channel, id) DO NOTHING`)
  const finish = db.prepare('UPDATE turns SET status = ?, answer = ?, sources = ?, sticker = ? WHERE principal = ? AND channel = ? AND id = ?')
  const listMemories = db.prepare('SELECT id, text FROM memories WHERE principal = ? ORDER BY id')
  const remember = db.prepare('INSERT INTO memories (principal, text) VALUES (?, ?) ON CONFLICT (principal, text) DO NOTHING')
  const forget = db.prepare('DELETE FROM memories WHERE principal = ? AND id = ?')
  const markDelivery = db.prepare(`UPDATE turns SET delivery = ? WHERE principal = ? AND channel = 'dingtalk' AND id = ? AND delivery = 'pending'`)
  return {
    history: (owner: string) => v.parse(v.array(turnRow), history.all(owner)).reverse(),
    context: (owner: string, exclusions?: readonly ContextExclusion[]) => v.parse(v.array(turnRow), context.all(owner, exclusions ? JSON.stringify(exclusions) : '[]')).reverse(),
    find: (owner: string, channel: Channel, id: string) => {
      const row = find.get(owner, channel, id)
      return row ? v.parse(turnRow, row) : undefined
    },
    requireTurn: (owner: string, channel: Channel, id: string) => v.parse(turnRow, find.get(owner, channel, id)),
    reserve: (owner: string, channel: Channel, id: string, text: string) => insert.run(owner, channel, id, text, channel === 'dingtalk' ? 'pending' : null).changes === 1,
    finish: (owner: string, channel: Channel, id: string, status: 'done' | 'failed' | 'unknown', answer: string | null, sources: SourceRef[], sticker: StickerRef | null = null) => finish.run(status, answer, JSON.stringify(sources), sticker ? JSON.stringify(sticker) : null, owner, channel, id),
    memories: (owner: string) => v.parse(v.array(v.object({ id: v.number(), text: v.string() })), listMemories.all(owner)),
    remember: (owner: string, text: string) => remember.run(owner, text),
    forget: (owner: string, id: number) => forget.run(owner, id).changes === 1,
    markDelivery: (owner: string, id: string, status: 'sent' | 'unknown') => markDelivery.run(status, owner, id),
  }
}
