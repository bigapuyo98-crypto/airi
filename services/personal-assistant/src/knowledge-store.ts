import type { DatabaseSync } from 'node:sqlite'

import type { KnowledgeCandidate, KnowledgeDecision, StoredKnowledge } from './knowledge-contract'

import { createHash } from 'node:crypto'

import { getTime, isAfter, isValid, parseISO } from 'date-fns'

import * as v from 'valibot'

import { assessmentSchema } from './knowledge-contract'

const timestamp = v.pipe(v.string(), v.isoTimestamp(), v.check(value => isValid(parseISO(value))))
const documentSchema = v.strictObject({
  id: v.string(),
  title: v.string(),
  url: v.pipe(v.string(), v.url()),
  content: v.string(),
  body: v.nullable(v.string()),
  providerRank: v.number(),
  providerScore: v.nullable(v.number()),
  publishedAt: v.nullable(timestamp),
  fetchedAt: timestamp,
  contentHash: v.nullable(v.string()),
})
const decisionSchema = v.strictObject({
  document: documentSchema,
  assessment: assessmentSchema,
  admission: v.picklist(['accepted', 'candidate', 'rejected']),
  reason: v.string(),
  expiresAt: v.nullable(timestamp),
  policyVersion: v.string(),
  model: v.string(),
})
const snapshotSchema = v.object({
  id: v.pipe(v.string(), v.regex(/^knowledge:[a-f0-9]{64}$/)),
  snapshot: v.pipe(v.string(), v.transform((value): unknown => JSON.parse(value)), decisionSchema),
})
const auditRowSchema = v.object({
  ...snapshotSchema.entries,
  conflicts: v.pipe(v.string(), v.transform((value): unknown => JSON.parse(value)), v.array(v.string())),
})
type Snapshot = v.InferOutput<typeof snapshotSchema>
type AuditRow = v.InferOutput<typeof auditRowSchema>

function candidate({ id, snapshot }: Snapshot): KnowledgeCandidate {
  return {
    id,
    title: snapshot.document.title,
    content: snapshot.assessment.fact,
    url: snapshot.document.url,
    eventDate: snapshot.assessment.eventDate,
    publishedAt: snapshot.document.publishedAt,
    expiresAt: snapshot.expiresAt,
    kind: snapshot.assessment.kind,
  }
}

function canObserveAgain(previous: KnowledgeDecision, next: KnowledgeDecision): boolean {
  const fetchedAt = parseISO(next.document.fetchedAt)
  return previous.assessment.kind !== 'stable'
    && next.assessment.kind !== 'stable'
    && previous.expiresAt !== null
    && !isAfter(parseISO(previous.expiresAt), fetchedAt)
    && isAfter(fetchedAt, parseISO(previous.document.fetchedAt))
}

function evidenceKey(owner: string, decision: KnowledgeDecision) {
  const contentKey = decision.document.body === null
    ? ['summary', decision.document.url, decision.document.content]
    : ['body', createHash('sha256').update(decision.document.body).digest('hex')]
  return `knowledge:${createHash('sha256').update(JSON.stringify([owner, contentKey, decision.assessment.fact, decision.policyVersion])).digest('hex')}`
}

/** 证据以不可变快照保存，数据库的打开、关闭与聊天归档由调用方持有。 */
export class KnowledgeStore {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS knowledge_snapshots (
        sequence INTEGER PRIMARY KEY,
        principal TEXT NOT NULL,
        id TEXT NOT NULL UNIQUE,
        evidence_key TEXT NOT NULL,
        snapshot TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS knowledge_snapshots_principal ON knowledge_snapshots (principal, sequence);
      CREATE INDEX IF NOT EXISTS knowledge_snapshots_evidence ON knowledge_snapshots (principal, evidence_key, sequence);
      CREATE TABLE IF NOT EXISTS knowledge_conflicts (
        sequence INTEGER PRIMARY KEY,
        principal TEXT NOT NULL,
        knowledge_id TEXT NOT NULL,
        evidence_key TEXT NOT NULL,
        reason TEXT NOT NULL,
        UNIQUE (principal, evidence_key, reason)
      ) STRICT;
    `)
  }

  /** 召回当前所有者的全部已准入证据。到期当刻和有冲突的证据均不返回。 */
  list(owner: string, now: string): KnowledgeCandidate[] {
    const instant = parseISO(v.parse(timestamp, now))
    return this.snapshots(owner)
      .filter(({ snapshot, conflicts }) => snapshot.admission === 'accepted'
        && conflicts.length === 0
        && (snapshot.expiresAt === null || isAfter(parseISO(snapshot.expiresAt), instant)))
      .map(candidate)
  }

  /** 有效期内的重放共用身份。时效证据到期后，新抓取才能追加独立观察快照。 */
  record(owner: string, decision: KnowledgeDecision): void {
    const snapshot = v.parse(decisionSchema, decision)
    const identity = evidenceKey(owner, snapshot)
    const key = [identity, snapshot.admission]
    const latest = this.db.prepare(`
      SELECT id, snapshot FROM knowledge_snapshots
      WHERE principal = ? AND evidence_key = ? AND json_extract(snapshot, '$.admission') = ? ORDER BY sequence DESC LIMIT 1
    `).get(owner, identity, snapshot.admission)
    if (latest && !canObserveAgain(v.parse(snapshotSchema, latest).snapshot, snapshot))
      return
    const observationKey = latest ? [...key, getTime(parseISO(snapshot.document.fetchedAt))] : key
    const id = `knowledge:${createHash('sha256').update(JSON.stringify(observationKey)).digest('hex')}`
    this.db.prepare('INSERT INTO knowledge_snapshots (principal, id, evidence_key, snapshot) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO NOTHING')
      .run(owner, id, identity, JSON.stringify(snapshot))
  }

  /** 本轮回答也必须遵守持久冲突屏障，改变准入等级不能解除同一证据的冲突。 */
  isConflicted(owner: string, decision: KnowledgeDecision): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM knowledge_conflicts WHERE principal = ? AND evidence_key = ? LIMIT 1')
      .get(owner, evidenceKey(owner, decision)))
  }

  /** 冲突只追加事件，同一证据版本的后续观察仍受限制。跨所有者的身份不会写入事件。 */
  conflict(owner: string, ids: string[], reason: string): void {
    this.db.prepare(`
      INSERT INTO knowledge_conflicts (principal, knowledge_id, evidence_key, reason)
      SELECT snapshot.principal, snapshot.id, snapshot.evidence_key, ?
      FROM knowledge_snapshots AS snapshot
      INNER JOIN json_each(?) AS requested ON requested.value = snapshot.id
      WHERE snapshot.principal = ?
      ON CONFLICT (principal, evidence_key, reason) DO NOTHING
    `).run(reason, JSON.stringify(ids), owner)
  }

  /** 审计投影保留未准入、过期及有冲突的证据，且只返回当前所有者的数据。 */
  audit(owner: string): StoredKnowledge[] {
    return this.snapshots(owner).map(row => ({
      ...candidate(row),
      admission: row.snapshot.admission,
      reason: row.snapshot.reason,
      quote: row.snapshot.assessment.quote,
      fetchedAt: row.snapshot.document.fetchedAt,
      contentHash: row.snapshot.document.contentHash,
      policyVersion: row.snapshot.policyVersion,
      model: row.snapshot.model,
      assessment: row.snapshot.assessment,
      providerRank: row.snapshot.document.providerRank,
      conflicts: row.conflicts,
    }))
  }

  private snapshots(owner: string): AuditRow[] {
    return v.parse(v.array(auditRowSchema), this.db.prepare(`
      SELECT snapshot.id, snapshot.snapshot, (
        SELECT json_group_array(conflict.reason ORDER BY conflict.sequence)
        FROM knowledge_conflicts AS conflict
        WHERE conflict.principal = snapshot.principal AND conflict.evidence_key = snapshot.evidence_key
      ) AS conflicts
      FROM knowledge_snapshots AS snapshot WHERE snapshot.principal = ?
      ORDER BY snapshot.sequence
    `).all(owner))
  }
}
