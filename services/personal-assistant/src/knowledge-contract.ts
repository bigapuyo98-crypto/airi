import * as v from 'valibot'

export const knowledgePolicyVersion = 'evidence-v1'

const text = v.pipe(v.string(), v.trim(), v.minLength(1))
const short = v.pipe(text, v.maxLength(300))
const ids = v.pipe(v.array(v.pipe(text, v.maxLength(200))), v.maxLength(10))
export const recencySchema = v.picklist(['any', 'recent', 'today'])
export const planSchema = v.strictObject({
  action: v.picklist(['chat', 'answer', 'search']),
  query: v.pipe(v.string(), v.maxLength(300)),
  recency: recencySchema,
  selectedIds: ids,
  reason: short,
})
export const assessmentSchema = v.strictObject({
  sourceId: short,
  relevance: v.picklist(['direct', 'partial', 'irrelevant']),
  support: v.picklist(['supported', 'uncertain', 'contradicted']),
  authority: v.picklist(['primary', 'secondary', 'unknown']),
  reusable: v.boolean(),
  kind: v.picklist(['stable', 'changing', 'news']),
  topic: short,
  fact: v.pipe(text, v.maxLength(1600)),
  quote: v.pipe(text, v.maxLength(1600)),
  eventDate: v.nullable(v.pipe(v.string(), v.isoDate())),
  dateQuote: v.nullable(v.pipe(text, v.maxLength(300))),
  conflictIds: ids,
  rationale: v.pipe(text, v.maxLength(600)),
})
export const reviewSchema = v.strictObject({
  sufficient: v.boolean(),
  nextQuery: v.nullable(short),
  assessments: v.pipe(v.array(assessmentSchema), v.maxLength(3)),
})

export type Recency = v.InferOutput<typeof recencySchema>
export type KnowledgePlan = v.InferOutput<typeof planSchema>
export type Assessment = v.InferOutput<typeof assessmentSchema>
export type KnowledgeReview = v.InferOutput<typeof reviewSchema>
export type Admission = 'accepted' | 'candidate' | 'rejected'
/** 供传输层显示真实动作，不携带查询、正文或模型推理。 */
export type KnowledgeStage = 'searching' | 'reviewing' | 'summarizing'

/** 搜索接口只接收本轮公开查询；正文为空时不能作为可信知识入库。 */
export interface SearchDocument {
  id: string
  title: string
  url: string
  content: string
  body: string | null
  providerRank: number
  providerScore: number | null
  publishedAt: string | null
  fetchedAt: string
  contentHash: string | null
}

export interface SearchRequest {
  query: string
  recency: Recency
  now: string
  signal: AbortSignal
  maxDocuments: number
}

/** 可信知识和用户配置资料都携带服务器生成的身份；模型不能自行指定所有者。 */
export interface KnowledgeCandidate {
  id: string
  title: string
  content: string
  url?: string
  eventDate: string | null
  publishedAt: string | null
  expiresAt: string | null
  kind: 'note' | 'stable' | 'changing' | 'news'
}

export interface PlanInput {
  question: string
  now: string
  candidates: KnowledgeCandidate[]
  forceSearch: boolean
  signal: AbortSignal
}

export interface ReviewInput {
  question: string
  query: string
  recency: Recency
  now: string
  documents: SearchDocument[]
  candidates: KnowledgeCandidate[]
  signal: AbortSignal
}

/** 模型评审只提供候选；准入、归属、有效期和持久化由程序决定。 */
export interface KnowledgeProviders {
  plan: (input: PlanInput) => Promise<KnowledgePlan>
  review: (input: ReviewInput) => Promise<KnowledgeReview>
  /** 按来源资格和搜索位置排序，最多读取 maxDocuments 个 URL，失败页以空正文返回。 */
  search: (input: SearchRequest) => Promise<SearchDocument[]>
  model: string
  trustedHosts: string[]
}

export interface KnowledgeDecision {
  document: SearchDocument
  assessment: Assessment
  admission: Admission
  reason: string
  expiresAt: string | null
  policyVersion: string
  model: string
}

export interface StoredKnowledge extends KnowledgeCandidate {
  conflicts: string[]
  assessment: Assessment
  providerRank: number
  admission: Admission
  reason: string
  quote: string
  fetchedAt: string
  contentHash: string | null
  policyVersion: string
  model: string
}

export interface KnowledgeTrace {
  id: string
  steps: { phase: 'planning' | 'searching' | 'reviewing' | 'done' | 'failed', remainingRounds: number, remainingDocuments: number }[]
  elapsedMs?: number
  failure?: { kind: 'timeout' | 'invalid_output' | 'upstream' | 'internal', status?: number }
}

/** 只传递提供方状态码；原始响应和凭据不进入运行日志。 */
export class KnowledgeProviderError extends Error {
  constructor(readonly status: number) {
    super(`Knowledge provider returned HTTP ${status}`)
  }
}
