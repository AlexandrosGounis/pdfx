export type CheckState = 'pending' | 'passed' | 'warning' | 'failed' | 'not-checked'

export type TranslationPageState =
  | 'pending'
  | 'translated'
  | 'candidate-ready'
  | 'failed'
  | 'accepted'

export interface TranslationGuarantees {
  pdfStructure: CheckState
  layout: CheckState
  linguistic: 'not-reviewed' | 'human-reviewed'
}

export interface TranslationIssue {
  code:
    | 'unsupported-page'
    | 'missing-token'
    | 'unknown-segment'
    | 'page-geometry'
    | 'font-fit'
    | 'possible-overlap'
    | 'possible-artwork-drift'
    | 'modified-after-check'
    | 'local-staging-failure'
    | 'provider-failure'
  severity: 'blocking' | 'warning'
  pageId: string
  message: string
}

export interface TranslationPageRecord {
  pageId: string
  sourceHash: string
  sourcePageIndex?: number
  requestHash?: string
  responseHash?: string
  candidateHash?: string
  state: TranslationPageState
  issues: TranslationIssue[]
}

export interface TranslationJobManifest {
  schema: 1
  jobId: string
  createdAt: string
  expiresAt: string
  sourceHash: string
  targetLanguage: string
  provider: string
  model: string
  state: 'preflight' | 'running' | 'ready' | 'applied' | 'cancelled' | 'failed'
  guarantees: TranslationGuarantees
  pages: TranslationPageRecord[]
  exportHash?: string
}

export interface MakeManifestInput {
  jobId?: string
  sourceHash: string
  targetLanguage: string
  pageIds: string[]
  provider: string
  model: string
  now: Date
}

const ONE_DAY_MS = 24 * 60 * 60 * 1000

export function makeManifest(input: MakeManifestInput): TranslationJobManifest {
  return {
    schema: 1,
    jobId: input.jobId ?? crypto.randomUUID(),
    createdAt: input.now.toISOString(),
    expiresAt: new Date(input.now.getTime() + ONE_DAY_MS).toISOString(),
    sourceHash: input.sourceHash,
    targetLanguage: input.targetLanguage,
    provider: input.provider,
    model: input.model,
    state: 'preflight',
    guarantees: {
      pdfStructure: 'pending',
      layout: 'not-checked',
      linguistic: 'not-reviewed'
    },
    pages: input.pageIds.map((pageId) => ({
      pageId,
      sourceHash: input.sourceHash,
      state: 'pending',
      issues: []
    }))
  }
}
