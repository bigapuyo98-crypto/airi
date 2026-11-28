import type { KnowledgeDecision } from './knowledge-contract'

import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { expect, it } from 'vitest'

import { KnowledgeStore } from './knowledge-store'

const now = '2026-01-01T08:00:00.000Z'

function decision(overrides: Partial<KnowledgeDecision> = {}): KnowledgeDecision {
  const body = '示例设备的保修期为三年。公告于2026年1月1日发布。'
  return {
    document: {
      id: 'source-1',
      title: '保修公告',
      url: 'https://example.com/notices/warranty',
      content: '保修期为三年。',
      body,
      providerRank: 2,
      providerScore: 0.9,
      publishedAt: '2026-01-01T00:00:00.000Z',
      fetchedAt: now,
      contentHash: createHash('sha256').update(body).digest('hex'),
    },
    assessment: {
      sourceId: 'source-1',
      relevance: 'direct',
      support: 'supported',
      authority: 'primary',
      reusable: true,
      kind: 'stable',
      topic: '设备保修',
      fact: '示例设备的保修期为三年。',
      quote: '示例设备的保修期为三年。',
      eventDate: '2026-01-01',
      dateQuote: '公告于2026年1月1日发布。',
      conflictIds: [],
      rationale: '公告正文直接说明保修期。',
    },
    admission: 'accepted',
    reason: '正文和来源符合准入要求。',
    expiresAt: null,
    policyVersion: 'knowledge-v1',
    model: 'fixture-model',
    ...overrides,
  }
}

function observation(kind: 'changing' | 'news', fetchedAt: string, expiresAt: string): KnowledgeDecision {
  const saved = decision()
  return {
    ...saved,
    document: { ...saved.document, fetchedAt },
    assessment: { ...saved.assessment, kind },
    expiresAt,
  }
}

it('persists accepted evidence across a database reopen and isolates its owner', () => {
  const directory = mkdtempSync(join(tmpdir(), 'airi-knowledge-store-'))
  const path = join(directory, 'assistant.sqlite')
  const saved = decision()
  try {
    {
      using db = new DatabaseSync(path)
      const store = new KnowledgeStore(db)
      store.record('owner-a', saved)
      expect(store.list('owner-a', now)).toEqual([{
        id: expect.stringMatching(/^knowledge:[a-f0-9]{64}$/),
        title: saved.document.title,
        content: saved.assessment.fact,
        url: saved.document.url,
        eventDate: '2026-01-01',
        publishedAt: saved.document.publishedAt,
        expiresAt: null,
        kind: 'stable',
      }])
      expect(store.list('owner-b', now)).toEqual([])
    }
    {
      using db = new DatabaseSync(path)
      const store = new KnowledgeStore(db)
      expect(store.list('owner-a', now)).toHaveLength(1)
      expect(store.audit('owner-a')).toMatchObject([{
        admission: 'accepted',
        content: saved.assessment.fact,
        quote: saved.assessment.quote,
        fetchedAt: now,
        contentHash: saved.document.contentHash,
        policyVersion: saved.policyVersion,
        model: saved.model,
        publishedAt: saved.document.publishedAt,
        providerRank: saved.document.providerRank,
        assessment: saved.assessment,
        conflicts: [],
      }])
      expect(store.audit('owner-b')).toEqual([])
    }
  }
  finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

it('recalls only accepted evidence before its expiry, including equivalent time zones', () => {
  using db = new DatabaseSync(':memory:')
  const store = new KnowledgeStore(db)
  store.record('owner', decision())
  store.record('owner', decision({ admission: 'candidate' }))
  store.record('owner', decision({ admission: 'rejected' }))
  store.record('owner', decision({
    policyVersion: 'expired-policy',
    expiresAt: '2026-01-01T07:59:59.999Z',
  }))
  store.record('owner', decision({
    policyVersion: 'boundary-policy',
    expiresAt: '2026-01-01T16:00:00+08:00',
  }))
  store.record('owner', decision({
    policyVersion: 'future-policy',
    expiresAt: '2026-01-01T16:00:00.001+08:00',
  }))

  expect(store.list('owner', now)).toHaveLength(2)
  expect(store.list('owner', now).map(item => item.expiresAt)).toEqual([
    null,
    '2026-01-01T16:00:00.001+08:00',
  ])
  expect(store.audit('owner')).toHaveLength(6)
  expect(() => store.list('owner', 'not-a-time')).toThrow()
})

it('deduplicates replayed and mirrored evidence while preserving the first snapshot', () => {
  using db = new DatabaseSync(':memory:')
  const store = new KnowledgeStore(db)
  const original = decision()
  store.record('owner', original)
  store.record('owner', original)
  store.record('owner', decision({
    document: {
      ...original.document,
      id: 'source-mirror',
      title: '镜像公告',
      url: 'https://mirror.example.com/warranty#notice',
      fetchedAt: '2026-01-02T08:00:00.000Z',
    },
    assessment: { ...original.assessment, sourceId: 'source-mirror' },
    reason: '重新抓取的镜像公告。',
    model: 'new-fixture-model',
    expiresAt: '2026-01-02T08:00:00.000Z',
  }))

  expect(store.audit('owner')).toHaveLength(1)
  expect(store.audit('owner')[0]).toMatchObject({
    title: original.document.title,
    url: original.document.url,
    fetchedAt: original.document.fetchedAt,
    model: original.model,
    reason: original.reason,
    expiresAt: original.expiresAt,
  })
})

it('persists owner-scoped conflicts without rewriting evidence or reviving a replay', () => {
  const directory = mkdtempSync(join(tmpdir(), 'airi-knowledge-conflict-'))
  const path = join(directory, 'assistant.sqlite')
  const saved = decision()
  try {
    {
      using db = new DatabaseSync(path)
      const store = new KnowledgeStore(db)
      store.record('owner-a', saved)
      store.record('owner-b', saved)
      const audit = store.audit('owner-a')
      const id = audit[0].id
      expect(store.list('owner-b', now)[0].id).not.toBe(id)

      store.conflict('owner-b', [id], '其他所有者的事件不能改变本人的知识。')
      expect(store.list('owner-a', now)).toHaveLength(1)
      store.conflict('owner-a', [id, 'knowledge:unknown'], '新的正文与原结论冲突。')
      store.conflict('owner-a', [id], '新的正文与原结论冲突。')
      store.record('owner-a', saved)

      expect(store.list('owner-a', now)).toEqual([])
      expect(store.list('owner-b', now)).toHaveLength(1)
      expect(store.audit('owner-a')).toEqual(audit.map(row => ({ ...row, conflicts: ['新的正文与原结论冲突。'] })))
    }
    using db = new DatabaseSync(path)
    const store = new KnowledgeStore(db)
    expect(store.list('owner-a', now)).toEqual([])
    expect(store.list('owner-b', now)).toHaveLength(1)
    expect(store.audit('owner-a')[0]).toMatchObject({ admission: 'accepted', quote: saved.assessment.quote })
  }
  finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

it('keeps changed bodies, facts, policies, and admissions as separate evidence versions', () => {
  using db = new DatabaseSync(':memory:')
  const store = new KnowledgeStore(db)
  const saved = decision()
  const changedBody = `${saved.document.body}补充了服务电话。`
  store.record('owner', saved)
  store.record('owner', decision({
    document: {
      ...saved.document,
      body: changedBody,
      contentHash: createHash('sha256').update(changedBody).digest('hex'),
    },
  }))
  store.record('owner', decision({ assessment: { ...saved.assessment, fact: '保修期共计三十六个月。' } }))
  store.record('owner', decision({ policyVersion: 'knowledge-v2' }))
  store.record('owner', decision({ admission: 'candidate' }))
  store.record('owner', decision({ admission: 'rejected' }))
  store.record('another-owner', saved)

  expect(store.audit('owner')).toHaveLength(6)
  expect(new Set(store.audit('owner').map(item => item.id)).size).toBe(6)
  expect(store.list('owner', now)).toHaveLength(4)
  expect(store.audit('another-owner')).toHaveLength(1)
})

it('keeps unrelated documents separate when their full bodies are unavailable', () => {
  using db = new DatabaseSync(':memory:')
  const store = new KnowledgeStore(db)
  const saved = decision()
  const document = { ...saved.document, body: null, contentHash: null }
  store.record('owner', decision({ document, admission: 'candidate' }))
  store.record('owner', decision({ document, admission: 'candidate' }))
  store.record('owner', decision({
    document: { ...document, url: 'https://example.com/another-notice' },
    admission: 'candidate',
  }))

  expect(store.list('owner', now)).toEqual([])
  expect(store.audit('owner')).toHaveLength(2)
})

it('stores full immutable evidence without changing any chat or memory rows', () => {
  using db = new DatabaseSync(':memory:')
  db.exec(`
    CREATE TABLE turns (id TEXT, text TEXT, status TEXT, sticker TEXT) STRICT;
    CREATE TABLE memories (id INTEGER, text TEXT) STRICT;
    INSERT INTO turns VALUES ('archive', '保留归档', 'pending', '002');
    INSERT INTO memories VALUES (1, '保留记忆');
  `)
  const turns = db.prepare('SELECT * FROM turns').all()
  const memories = db.prepare('SELECT * FROM memories').all()
  const store = new KnowledgeStore(db)
  const saved = decision()
  store.record('owner', saved)
  const id = store.list('owner', now)[0].id
  store.conflict('owner', [id], '需要人工复核。')

  expect(db.prepare('SELECT snapshot FROM knowledge_snapshots').get()).toEqual({ snapshot: JSON.stringify(saved) })
  expect(store.audit('owner')).toHaveLength(1)
  expect(db.prepare('SELECT * FROM turns').all()).toEqual(turns)
  expect(db.prepare('SELECT * FROM memories').all()).toEqual(memories)
})

it('returns every eligible record without a hidden recall or audit limit', () => {
  using db = new DatabaseSync(':memory:')
  const store = new KnowledgeStore(db)
  const saved = decision()
  for (let index = 0; index < 45; index++) {
    store.record('owner', decision({
      assessment: { ...saved.assessment, fact: `第${index}项设备的保修期为三年。` },
    }))
  }

  expect(store.list('owner', now)).toHaveLength(45)
  expect(store.audit('owner')).toHaveLength(45)
})

it('reports corrupted stored evidence without treating it as knowledge or leaking owners', () => {
  using db = new DatabaseSync(':memory:')
  const store = new KnowledgeStore(db)
  store.record('owner-a', decision())
  store.record('owner-b', decision())
  db.prepare(`UPDATE knowledge_snapshots SET snapshot = json_set(snapshot, '$.assessment.support', 'invalid') WHERE principal = ?`)
    .run('owner-b')

  expect(store.list('owner-a', now)).toHaveLength(1)
  expect(store.audit('owner-a')).toHaveLength(1)
  expect(() => store.list('owner-b', now)).toThrow()
  expect(() => store.audit('owner-b')).toThrow()
})

it.each(['changing', 'news'] as const)('renews expired %s evidence only after a new fetch', (kind) => {
  using db = new DatabaseSync(':memory:')
  const store = new KnowledgeStore(db)
  const firstExpiry = '2026-01-02T08:00:00.000Z'
  const secondExpiry = '2026-01-03T08:00:00.000Z'
  const initial = observation(kind, now, firstExpiry)
  store.record('owner', initial)
  const originalId = store.audit('owner')[0].id

  store.record('owner', observation(kind, now, secondExpiry))
  store.record('owner', observation(kind, '2026-01-01T09:00:00.000Z', secondExpiry))
  expect(store.audit('owner')).toHaveLength(1)
  expect(store.list('owner', firstExpiry)).toEqual([])

  store.record('owner', observation(kind, firstExpiry, secondExpiry))
  const renewed = store.list('owner', firstExpiry)
  expect(renewed).toHaveLength(1)
  expect(renewed[0]).toMatchObject({ expiresAt: secondExpiry })
  expect(renewed[0].id).not.toBe(originalId)
  expect(store.audit('owner')).toHaveLength(2)

  const mirror = observation(kind, '2026-01-02T09:00:00.000Z', '2026-01-04T08:00:00.000Z')
  store.record('owner', { ...mirror, document: { ...mirror.document, url: 'https://mirror.example.com/notice' } })
  store.record('owner', observation(kind, '2026-01-02T16:00:00+08:00', secondExpiry))
  store.record('owner', initial)
  expect(store.audit('owner')).toHaveLength(2)
  expect(store.list('owner', firstExpiry)).toEqual(renewed)
})

it('cannot extend expired evidence without advancing its fetch time', () => {
  using db = new DatabaseSync(':memory:')
  const store = new KnowledgeStore(db)
  const expiresAt = '2026-01-02T08:00:00.000Z'
  const stale = observation('changing', now, expiresAt)
  store.record('owner', stale)
  store.record('owner', { ...stale, expiresAt: '2026-01-04T08:00:00.000Z' })

  expect(store.list('owner', expiresAt)).toEqual([])
  expect(store.audit('owner')).toHaveLength(1)
  expect(store.audit('owner')[0].expiresAt).toBe(expiresAt)
})

it('never duplicates stable evidence solely because its fetch time changes', () => {
  using db = new DatabaseSync(':memory:')
  const store = new KnowledgeStore(db)
  const saved = decision({ expiresAt: '2026-01-02T08:00:00.000Z' })
  store.record('owner', saved)
  store.record('owner', {
    ...saved,
    document: { ...saved.document, fetchedAt: '2026-01-03T08:00:00.000Z' },
    expiresAt: '2026-01-04T08:00:00.000Z',
  })

  expect(store.audit('owner')).toHaveLength(1)
  expect(store.audit('owner')[0].fetchedAt).toBe(now)
})

it('keeps a persisted conflict barrier across observations of the same evidence version', () => {
  const directory = mkdtempSync(join(tmpdir(), 'airi-knowledge-renewal-'))
  const path = join(directory, 'assistant.sqlite')
  const firstExpiry = '2026-01-02T08:00:00.000Z'
  const secondExpiry = '2026-01-03T08:00:00.000Z'
  const reasons = ['新的正文与原结论冲突。', '复核确认冲突仍未解决。']
  try {
    {
      using db = new DatabaseSync(path)
      const store = new KnowledgeStore(db)
      store.record('owner-a', observation('changing', now, firstExpiry))
      const originalId = store.audit('owner-a')[0].id
      store.conflict('owner-a', [originalId], reasons[0])
      store.record('owner-a', observation('changing', firstExpiry, secondExpiry))
      store.record('owner-b', observation('changing', firstExpiry, secondExpiry))
      expect(store.list('owner-a', firstExpiry)).toEqual([])
      const latestId = store.audit('owner-a')[1].id
      store.conflict('owner-a', [latestId], reasons[1])
      store.conflict('owner-a', [originalId], reasons[0])

      expect(store.list('owner-a', firstExpiry)).toEqual([])
      expect(store.list('owner-b', firstExpiry)).toHaveLength(1)
      expect(store.audit('owner-a')).toHaveLength(2)
      expect(store.audit('owner-a')).toMatchObject([{ conflicts: reasons }, { conflicts: reasons }])
      expect(store.audit('owner-b')).toMatchObject([{ conflicts: [] }])
    }
    using db = new DatabaseSync(path)
    const store = new KnowledgeStore(db)
    expect(store.list('owner-a', firstExpiry)).toEqual([])
    expect(store.audit('owner-a')).toMatchObject([{ conflicts: reasons }, { conflicts: reasons }])

    const changed = observation('changing', firstExpiry, secondExpiry)
    const body = `${changed.document.body}正文新增了复核结论。`
    store.record('owner-a', {
      ...changed,
      document: { ...changed.document, body, contentHash: createHash('sha256').update(body).digest('hex') },
    })
    expect(store.list('owner-a', firstExpiry)).toHaveLength(1)
    expect(store.audit('owner-a')).toHaveLength(3)
  }
  finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
