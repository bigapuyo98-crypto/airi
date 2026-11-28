import type { Assessment, KnowledgeCandidate, KnowledgeDecision, KnowledgePlan, KnowledgeProviders, KnowledgeStage, KnowledgeTrace, PlanInput, Recency, SearchDocument } from './knowledge-contract'
import type { KnowledgeStore } from './knowledge-store'

import { createHash, randomUUID } from 'node:crypto'

import { TZDate } from '@date-fns/tz'
import { addDays, addHours, format, isAfter, isBefore, isValid, parseISO, startOfDay } from 'date-fns'

import * as v from 'valibot'

import { knowledgePolicyVersion, KnowledgeProviderError, planSchema, reviewSchema } from './knowledge-contract'

type Phase = 'planning' | 'searching' | 'reviewing' | 'done' | 'failed'
type AdmissionResult = Pick<KnowledgeDecision, 'admission' | 'reason'>
const transitions: Record<Phase, readonly Phase[]> = {
  planning: ['searching', 'done', 'failed'],
  searching: ['reviewing', 'done', 'failed'],
  reviewing: ['searching', 'done', 'failed'],
  done: [],
  failed: [],
}
const authorityOrder = { primary: 2, secondary: 1, unknown: 0 }

function failureKind(error: unknown): KnowledgeTrace['failure'] {
  if (error instanceof KnowledgeProviderError)
    return { kind: 'upstream', status: error.status }
  if (v.isValiError(error) || error instanceof SyntaxError)
    return { kind: 'invalid_output' }
  if (error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name))
    return { kind: 'timeout' }
  return { kind: 'internal' }
}

function calendarDate(now: string) {
  return format(new TZDate(now, 'Asia/Shanghai'), 'yyyy-MM-dd')
}

function expiry(kind: Assessment['kind'], now: string) {
  if (kind === 'stable')
    return null
  const date = kind === 'news' ? addDays(startOfDay(new TZDate(now, 'Asia/Shanghai')), 1) : addHours(parseISO(now), 24)
  return new Date(date).toISOString()
}

function currentDate(publishedAt: string | null, eventDate: string | null, recency: Recency, now: string) {
  if (recency === 'any')
    return true
  const published = publishedAt && parseISO(publishedAt)
  if (!published || !isValid(published) || isAfter(published, parseISO(now)))
    return false
  if (recency === 'recent')
    return !isBefore(published, addDays(parseISO(now), -7))
  return eventDate === calendarDate(now) && calendarDate(publishedAt!) === calendarDate(now)
}

function hasEvidence(document: SearchDocument, assessment: Assessment) {
  return Boolean(document.body && document.contentHash === createHash('sha256').update(document.body).digest('hex')
    && document.body.includes(assessment.quote) && assessment.support === 'supported' && assessment.relevance === 'direct')
}

function hasEventDate(document: SearchDocument, assessment: Assessment) {
  return Boolean(assessment.eventDate && assessment.dateQuote && document.body?.includes(assessment.dateQuote))
}

function evidenceGate(document: SearchDocument, assessment: Assessment, recency: Recency, now: string): AdmissionResult | null {
  const supported = hasEvidence(document, assessment)
  const fresh = currentDate(document.publishedAt, assessment.eventDate, recency, now)
  if (!supported || !fresh)
    return { admission: 'rejected', reason: !supported ? 'missing_direct_evidence' : 'outside_required_time' }
  if ((assessment.kind === 'news' || recency === 'today') && !hasEventDate(document, assessment))
    return { admission: 'candidate', reason: 'missing_event_date' }
  return null
}

function sourceAdmission(document: SearchDocument, assessment: Assessment, trustedHosts: string[]): AdmissionResult {
  if (assessment.authority !== 'primary' && assessment.authority !== 'secondary')
    return { admission: 'candidate', reason: 'source_not_verified' }
  if (!trustedHosts.includes(new URL(document.url).hostname))
    return { admission: 'candidate', reason: 'source_not_verified' }
  if (assessment.authority === 'secondary')
    return { admission: 'candidate', reason: 'secondary_evidence' }
  return {
    admission: assessment.reusable ? 'accepted' : 'candidate',
    reason: assessment.reusable ? 'verified_primary_evidence' : 'answer_only',
  }
}

function decide(document: SearchDocument, assessment: Assessment, providers: KnowledgeProviders, recency: Recency, now: string): KnowledgeDecision {
  const admission = evidenceGate(document, assessment, recency, now) ?? sourceAdmission(document, assessment, providers.trustedHosts)
  return { document, assessment, ...admission, expiresAt: expiry(assessment.kind, now), policyVersion: knowledgePolicyVersion, model: providers.model }
}

function usable(decision: KnowledgeDecision) {
  return decision.admission === 'accepted' || ['answer_only', 'secondary_evidence'].includes(decision.reason)
}

function orderDecisions(left: KnowledgeDecision, right: KnowledgeDecision) {
  return authorityOrder[right.assessment.authority] - authorityOrder[left.assessment.authority]
    || (right.document.publishedAt ?? '').localeCompare(left.document.publishedAt ?? '')
    || left.document.providerRank - right.document.providerRank
}

function storedAnswer(plan: KnowledgePlan, input: PlanInput) {
  const selected = input.candidates.filter(candidate => plan.selectedIds.includes(candidate.id))
  const current = selected.filter(candidate => currentDate(candidate.publishedAt, candidate.eventDate, plan.recency, input.now))
  if (plan.action !== 'answer' || input.forceSearch || !current.length || current.length !== selected.length)
    return null
  return current.map(source => ({ ...source, content: `${source.content}\n事件日期：${source.eventDate ?? '未知'}\n发表时间：${source.publishedAt ?? '未知'}` }))
}

function replySources(decisions: KnowledgeDecision[]) {
  return decisions.filter(usable).sort(orderDecisions).map(({ document, assessment, admission }) => ({ title: document.title, url: document.url, content: `${assessment.fact}\n证据：${assessment.quote}\n事件日期：${assessment.eventDate ?? '未知'}\n发表时间：${document.publishedAt ?? '未知'}\n抓取时间：${document.fetchedAt}\n可信状态：${admission === 'accepted' ? '已接收' : '本轮候选，表述时注明来源，尚未作为长期知识接收'}` }))
}

function propagateConflicts(decisions: KnowledgeDecision[], reviewed: KnowledgeDecision[]) {
  const conflicts = new Set(reviewed.filter(decision => decision.reason === 'conflicting_evidence').flatMap(decision => decision.assessment.conflictIds))
  for (const decision of decisions) {
    if (conflicts.has(decision.document.id)) {
      decision.admission = 'rejected'
      decision.reason = 'conflicting_evidence'
    }
  }
}

/** 每个请求独占进度；轮数和正文额度只减不增，终态后拒绝继续执行。 */
class SearchProgress {
  readonly trace: KnowledgeTrace = { id: randomUUID(), steps: [] }
  phase: Phase = 'planning'
  remainingRounds = 2
  remainingDocuments = 3

  constructor() {
    this.record()
  }

  move(next: Phase) {
    if (!transitions[this.phase].includes(next))
      throw new Error('Invalid knowledge transition')
    this.phase = next
    this.record()
  }

  private record() {
    this.trace.steps.push({ phase: this.phase, remainingRounds: this.remainingRounds, remainingDocuments: this.remainingDocuments })
  }
}

/** 模型只建议动作；此模块统一控制证据准入、两轮上限和结束状态。 */
export class KnowledgeEngine {
  constructor(private readonly providers: KnowledgeProviders, private readonly store: KnowledgeStore, private readonly onTrace?: (trace: KnowledgeTrace) => void) {}

  async resolve(owner: string, question: string, candidates: KnowledgeCandidate[], now: string, forceSearch: boolean, onProgress?: (stage: KnowledgeStage) => void) {
    const started = performance.now()
    const signal = AbortSignal.timeout(60_000)
    const progress = new SearchProgress()
    try {
      return await this.resolveSources(owner, { question, candidates, now, forceSearch, signal }, progress, onProgress)
    }
    catch (error) {
      progress.trace.failure = failureKind(error)
      if (progress.phase !== 'done')
        progress.move('failed')
      throw error
    }
    finally {
      progress.trace.elapsedMs = Math.round(performance.now() - started)
      this.onTrace?.(progress.trace)
    }
  }

  private async resolveSources(owner: string, input: PlanInput, progress: SearchProgress, onProgress?: (stage: KnowledgeStage) => void) {
    const plan = v.parse(planSchema, await this.providers.plan(input))
    if (plan.selectedIds.some(id => !input.candidates.some(candidate => candidate.id === id)))
      throw new Error('Unknown knowledge selection')
    if (plan.action === 'chat' && !input.forceSearch) {
      progress.move('done')
      return { mode: 'chat' as const, sources: [], notice: null }
    }
    const current = storedAnswer(plan, input)
    if (current) {
      progress.move('done')
      return { mode: 'knowledge' as const, sources: current, notice: null }
    }
    const query = await this.publicQuery(plan, input)
    const decisions = await this.search(owner, { ...input, candidates: input.candidates.filter(candidate => candidate.kind !== 'note') }, { query, recency: plan.recency }, progress, onProgress)
    progress.move('done')
    const sources = replySources(decisions)
    return { mode: 'web' as const, sources, notice: sources.length ? null : '这次没有查到足够可靠、且符合时间要求的资料。' }
  }

  private async publicQuery(plan: KnowledgePlan, input: PlanInput) {
    // 私人资料只参与本地知识是否足够的判断，外部搜索词必须由未见这些资料的调用生成。
    if (!plan.query.trim() || input.candidates.some(candidate => candidate.kind === 'note')) {
      const publicPlan = v.parse(planSchema, await this.providers.plan({ ...input, candidates: [], forceSearch: true }))
      if (publicPlan.action !== 'search')
        throw new Error('Expected a public search query')
      return publicPlan.query
    }
    return plan.query
  }

  private async search(owner: string, input: PlanInput, plan: { query: string, recency: Recency }, progress: SearchProgress, onProgress?: (stage: KnowledgeStage) => void) {
    const { question, candidates, now, signal } = input
    let query = plan.query.trim()
    if (!query)
      throw new Error('Missing public search query')
    const seen = new Set<string>()
    const queries = new Set<string>()
    const decisions: KnowledgeDecision[] = []
    while (progress.remainingRounds > 0) {
      progress.remainingRounds--
      progress.move('searching')
      signal.throwIfAborted()
      queries.add(query)
      const maxDocuments = Math.min(2, progress.remainingDocuments)
      onProgress?.('searching')
      const results = await this.providers.search({ query, recency: plan.recency, now, signal, maxDocuments })
      progress.remainingDocuments -= Math.min(maxDocuments, results.length)
      const documents = this.selectDocuments(results, seen, maxDocuments)
      if (!documents.length)
        break
      progress.move('reviewing')
      const context = [...candidates, ...decisions.map(({ document, assessment, expiresAt }) => ({
        id: document.id,
        title: document.title,
        content: assessment.fact,
        url: document.url,
        eventDate: assessment.eventDate,
        publishedAt: document.publishedAt,
        expiresAt,
        kind: assessment.kind,
      }))]
      if (documents.some(document => document.body?.trim()))
        onProgress?.('reviewing')
      const review = v.parse(reviewSchema, await this.providers.review({ question, query, recency: plan.recency, now, documents, candidates: context, signal }))
      const reviewed = this.assess(documents, review.assessments, context, plan.recency, now)
      decisions.push(...reviewed)
      propagateConflicts(decisions, reviewed)
      if (review.sufficient && decisions.some(usable))
        break
      if (!review.nextQuery || queries.has(review.nextQuery))
        break
      query = review.nextQuery
    }
    this.persistDecisions(owner, decisions)
    return decisions
  }

  private persistDecisions(owner: string, decisions: KnowledgeDecision[]) {
    for (const decision of decisions) {
      this.store.record(owner, decision)
      if (decision.reason === 'conflicting_evidence')
        this.store.conflict(owner, decision.assessment.conflictIds, decision.assessment.rationale)
    }
    for (const decision of decisions) {
      if (this.store.isConflicted(owner, decision)) {
        decision.admission = 'rejected'
        decision.reason = 'conflicting_evidence'
      }
    }
  }

  private selectDocuments(results: SearchDocument[], seen: Set<string>, limit: number) {
    const eligible = results.slice(0, 5).sort((left, right) => Number(Boolean(right.body)) - Number(Boolean(left.body)))
    const selected: SearchDocument[] = []
    for (const document of eligible) {
      const identity = document.contentHash ?? document.url
      if (seen.has(identity))
        continue
      seen.add(identity)
      selected.push(document)
      if (selected.length === limit)
        break
    }
    return selected
  }

  private assess(documents: SearchDocument[], assessments: Assessment[], candidates: KnowledgeCandidate[], recency: Recency, now: string) {
    const ids = assessments.map(item => item.sourceId)
    if (new Set(ids).size !== ids.length || ids.length !== documents.length || ids.some(id => !documents.some(document => document.id === id)))
      throw new Error('Incomplete source assessment')
    const allowedIds = new Set([...ids, ...candidates.map(candidate => candidate.id)])
    if (assessments.some(assessment => assessment.conflictIds.some(id => !allowedIds.has(id))))
      throw new Error('Unknown conflict target')
    const decisions = assessments.map(assessment => decide(documents.find(document => document.id === assessment.sourceId)!, assessment, this.providers, recency, now))
    // 适格证据才能触发冲突屏障；同批次被反证的双方都不能用于确定性回答。
    const conflicts = new Set(decisions.filter(usable).flatMap(decision => decision.assessment.conflictIds.length ? [decision.document.id, ...decision.assessment.conflictIds] : []))
    return decisions.map(decision => conflicts.has(decision.document.id) ? { ...decision, admission: 'rejected' as const, reason: 'conflicting_evidence' } : decision)
  }
}
