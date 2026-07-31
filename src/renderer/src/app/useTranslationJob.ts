import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { extractPageSegments } from '../ai/page-segments'
import { createAiModel, resolveAiConfig, type AiConfig } from '../ai/provider'
import { buildPageCandidate } from '../translation/candidate'
import { canonicalizeJson, sha256 } from '../translation/hash'
import {
  applyPreparedTranslationJob,
  assertTranslationExportSnapshotCurrent,
  cancelTranslationJob,
  captureTranslationExportSnapshot,
  invalidateTranslationManifestForPages,
  recordSuccessfulTranslationExport,
  runTranslationJob,
  type ExpectedPageSource,
  type PageMutationChannel,
  type TranslationExportCapture,
  type TranslationExportSnapshot,
  type TranslationJobDeps
} from '../translation/job'
import { translationJobStore } from '../translation/job-store-client'
import {
  buildTranslationDocumentPlan,
  type TranslationDocumentPlan
} from '../translation/preflight'
import {
  createPageTranslator,
  type CachedTranslationResponse,
  type TranslationResponseCache
} from '../translation/provider'
import { makeManifest, type TranslationJobManifest } from '../translation/types'
import { loadSource } from '../pdfx/source'
import type { OcrWord } from '../ocr/types'
import type { DocEntry, PageEntry } from '../types'
import type { Collection } from './useCollection'
import type { FormSourceReplacement } from './useFormValues'

export type TranslationPageDisplayState =
  | 'pending'
  | 'translated'
  | 'candidate ready'
  | 'warning'
  | 'failed'

export interface TranslationPageRow {
  pageId: string
  state: TranslationPageDisplayState
  attempts: number | null
  issueCodes: string[]
}

export interface RecoveryPageIdentity {
  pageId: string
  sourceHash: string
  sourcePageIndex: number
}

export type RecoverableTranslationMatch =
  | { resumable: true; runtimePageIds: Record<string, string> }
  | { resumable: false; runtimePageIds: Record<string, never>; reason: string }

export interface TranslationJobControls {
  canCancel: boolean
  canRetry: boolean
  canDiscard: boolean
  canApply: boolean
}

export interface TranslationPageProvenance {
  kind: 'passed' | 'warning' | 'modified'
  label: 'PDF structure passed' | 'Layout review advised' | 'Modified after check'
}

export interface TranslationPreflightSummary {
  status: 'idle' | 'loading' | 'ready' | 'error'
  supportedPages: number
  reviewPages: number
  reviewItems: Array<{
    pageId: string
    pageNumber: number
    kind: 'ocr-review' | 'unsupported'
    reason: string
  }>
  estimatedCalls: number
  error: string | null
}

export interface RecoverableTranslationJob {
  manifest: TranslationJobManifest
  match: RecoverableTranslationMatch
}

export interface TranslationIssueFocus {
  pageId: string
  issueCode?: string
}

export interface UseTranslationJobOptions {
  docs: DocEntry[]
  getOcrWords: (key: string) => OcrWord[] | undefined
  replacePageSources: Collection['replacePageSources']
  migrateFormValues: (replacements: readonly FormSourceReplacement[]) => void
  pageMutations: PageMutationChannel
  onSelectPage: (docId: string, pageId: string) => void
}

export interface TranslationJobView {
  open: boolean
  targetLanguage: string
  config: AiConfig
  configError: string | null
  storeAvailable: boolean
  preflight: TranslationPreflightSummary
  manifest: TranslationJobManifest | null
  recoverableJobs: RecoverableTranslationJob[]
  rows: TranslationPageRow[]
  guarantees: string[]
  controls: TranslationJobControls | null
  running: boolean
  error: string | null
  focusedIssue: TranslationIssueFocus | null
  provenanceByPageId: Readonly<Record<string, TranslationPageProvenance>>
  modifiedAfterCheck: ReadonlySet<string>
  captureForExport(
    orderedRuntimePageIds: readonly string[],
    modifiedRuntimePageIds: readonly string[]
  ): TranslationExportCapture
  validateExport(snapshot: TranslationExportSnapshot): void
  finalizeExport(snapshot: TranslationExportSnapshot, exportHash: string): Promise<void>
  openPanel(): void
  closePanel(): void
  setTargetLanguage(language: string): void
  refreshPreflight(): Promise<void>
  start(): Promise<void>
  resume(jobId: string): Promise<void>
  retryFailed(): Promise<void>
  apply(): Promise<void>
  cancel(): Promise<void>
  discard(jobId?: string): Promise<void>
  focusIssue(pageId: string, issueCode?: string): void
}

interface PlanBinding {
  manifestPageId: string
  runtimePageId: string
}

export interface TranslationPlanSourceIdentity {
  pageId: string
  runtimePageId: string
  sourceHash: string
  sourcePageIndex: number
  revision: string
  navigationTrusted?: boolean
}

export interface CurrentTranslationSourceIdentity {
  sourceHash: string
  sourcePageIndex: number
  revision: string
  navigationTrusted?: boolean
}

interface BuiltPlan {
  plan: TranslationDocumentPlan
  runtimePageIds: Record<string, string>
  sourceIdentities: TranslationPlanSourceIdentity[]
  supportedPages: number
  reviewPages: number
  reviewItems: TranslationPreflightSummary['reviewItems']
}

const EMPTY_PREFLIGHT: TranslationPreflightSummary = {
  status: 'idle',
  supportedPages: 0,
  reviewPages: 0,
  reviewItems: [],
  estimatedCalls: 0,
  error: null
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function pageById(docs: readonly DocEntry[], pageId: string): PageEntry | null {
  return docs.flatMap((doc) => doc.pages).find((page) => page.id === pageId) ?? null
}

function docForPage(docs: readonly DocEntry[], pageId: string): DocEntry | null {
  return docs.find((doc) => doc.pages.some((page) => page.id === pageId)) ?? null
}

export function formValueMigrationsForPageSourceReplacements(
  docs: readonly DocEntry[],
  replacements: readonly { pageId: string; source: { id: string } }[]
): FormSourceReplacement[] {
  const pages = new Map(docs.flatMap((doc) => doc.pages).map((page) => [page.id, page]))
  return replacements.map(({ pageId, source }) => {
    const current = pages.get(pageId)
    if (!current) throw new Error(`Current page is missing for ${pageId}.`)
    return {
      fromSourceId: current.source.id,
      toSourceId: source.id
    }
  })
}

async function sourceHashesById(docs: readonly DocEntry[]): Promise<Map<string, string>> {
  const sources = new Map(
    docs.flatMap((doc) => doc.pages).map((page) => [page.source.id, page.source.bytes])
  )
  return new Map(
    await Promise.all(
      [...sources].map(async ([sourceId, bytes]) => [sourceId, await sha256(bytes)] as const)
    )
  )
}

async function currentRecoveryIdentities(
  docs: readonly DocEntry[]
): Promise<RecoveryPageIdentity[]> {
  const hashes = await sourceHashesById(docs)
  return docs.flatMap((doc) =>
    doc.pages.map((page) => ({
      pageId: page.id,
      sourceHash: hashes.get(page.source.id) as string,
      sourcePageIndex: page.pageIndex
    }))
  )
}

async function currentPlanSourceIdentity(
  docs: readonly DocEntry[],
  runtimePageId: string
): Promise<CurrentTranslationSourceIdentity | null> {
  const page = pageById(docs, runtimePageId)
  if (!page) return null
  const bytes = Uint8Array.from(page.source.bytes)
  return {
    sourceHash: await sha256(bytes),
    sourcePageIndex: page.pageIndex,
    revision: page.source.id,
    navigationTrusted: page.source.navigationTrusted === true
  }
}

export async function assertPlanSourceIdentitiesCurrent(
  frozen: readonly TranslationPlanSourceIdentity[],
  readCurrent: (runtimePageId: string) => Promise<CurrentTranslationSourceIdentity | null>
): Promise<void> {
  for (const identity of frozen) {
    const current = await readCurrent(identity.runtimePageId)
    if (
      !current ||
      current.sourceHash !== identity.sourceHash ||
      current.sourcePageIndex !== identity.sourcePageIndex ||
      current.revision !== identity.revision ||
      (current.navigationTrusted === true) !== (identity.navigationTrusted === true)
    ) {
      throw new Error(
        `Translation source changed after preflight for page ${identity.pageId}. Run preflight again.`
      )
    }
  }
}

export async function translatePageAgainstFrozenSource<T>({
  pageId,
  sourceIdentities,
  readCurrent,
  signal,
  translate
}: {
  pageId: string
  sourceIdentities: readonly TranslationPlanSourceIdentity[]
  readCurrent: (runtimePageId: string) => Promise<CurrentTranslationSourceIdentity | null>
  signal: AbortSignal
  translate: () => Promise<T>
}): Promise<T> {
  signal.throwIfAborted()
  const pageIdentities = sourceIdentities.filter((identity) => identity.pageId === pageId)
  if (pageIdentities.length !== 1) {
    throw new Error(`Frozen translation source identity is unavailable for page ${pageId}.`)
  }
  await assertPlanSourceIdentitiesCurrent(pageIdentities, readCurrent)
  signal.throwIfAborted()
  return translate()
}

export function navigationTrustForFrozenSource(
  page: { pageId: string; sourceHash: string; sourcePageIndex: number },
  sourceIdentities: readonly TranslationPlanSourceIdentity[]
): boolean {
  const sourceIdentity = sourceIdentities.find((identity) => identity.pageId === page.pageId)
  if (
    !sourceIdentity ||
    sourceIdentity.sourceHash !== page.sourceHash ||
    sourceIdentity.sourcePageIndex !== page.sourcePageIndex
  ) {
    throw new Error(`Frozen translation identity is unavailable for page ${page.pageId}.`)
  }
  return sourceIdentity.navigationTrusted === true
}

export async function runTranslationOperation({
  operation,
  incoming,
  sourceIdentities,
  readCurrentIdentity,
  deps,
  signal,
  onChange
}: {
  operation: 'prepare' | 'apply'
  incoming: TranslationJobManifest
  sourceIdentities: readonly TranslationPlanSourceIdentity[]
  readCurrentIdentity: (runtimePageId: string) => Promise<CurrentTranslationSourceIdentity | null>
  deps: TranslationJobDeps
  signal: AbortSignal
  onChange: (manifest: TranslationJobManifest) => void
}): Promise<TranslationJobManifest> {
  if (operation === 'prepare') {
    await assertPlanSourceIdentitiesCurrent(sourceIdentities, readCurrentIdentity)
    signal.throwIfAborted()
    return runTranslationJob(incoming, deps, signal, onChange)
  }
  return applyPreparedTranslationJob(incoming, deps, signal, onChange)
}

async function buildPlanForBindings(
  docs: readonly DocEntry[],
  bindings: readonly PlanBinding[],
  targetLanguage: string,
  getOcrWords: (key: string) => OcrWord[] | undefined
): Promise<BuiltPlan> {
  if (bindings.length === 0) throw new Error('Open at least one PDF page before translation.')
  const hashes = await sourceHashesById(docs)
  const identities = bindings.map(({ manifestPageId, runtimePageId }) => {
    const page = pageById(docs, runtimePageId)
    if (!page) throw new Error(`The open document no longer contains page ${runtimePageId}.`)
    return {
      manifestPageId,
      runtimePageId,
      page,
      sourceHash: hashes.get(page.source.id) as string
    }
  })
  const sourceHash = await sha256(
    canonicalizeJson(
      identities
        .map(({ sourceHash: pageHash, page }) => ({
          sourceHash: pageHash,
          sourcePageIndex: page.pageIndex
        }))
        .sort((a, b) => {
          const left = `${a.sourceHash}:${a.sourcePageIndex}`
          const right = `${b.sourceHash}:${b.sourcePageIndex}`
          return left < right ? -1 : left > right ? 1 : 0
        })
    )
  )
  const pages = await Promise.all(
    identities.map(async ({ manifestPageId, page }) => ({
      pageId: manifestPageId,
      segments: await extractPageSegments(page),
      ocrWords: getOcrWords(`${page.source.id}:${page.pageIndex}`)
    }))
  )
  const plan = buildTranslationDocumentPlan({ sourceHash, targetLanguage, pages })
  const supportedPages = plan.pages.filter(({ kind }) => kind === 'text-native').length
  const reviewItems = plan.pages.flatMap((plannedPage, pageNumber) => {
    if (plannedPage.kind === 'text-native') return []
    return [
      {
        pageId: bindings[pageNumber].runtimePageId,
        pageNumber: pageNumber + 1,
        kind: plannedPage.kind,
        reason:
          plannedPage.kind === 'ocr-review'
            ? 'Text recognition is available, but this page needs review before translation.'
            : 'No reliable text layer was found for provider translation.'
      }
    ]
  })
  return {
    plan,
    runtimePageIds: Object.fromEntries(
      bindings.map(({ manifestPageId, runtimePageId }) => [manifestPageId, runtimePageId])
    ),
    sourceIdentities: identities.map(
      ({ manifestPageId, runtimePageId, page, sourceHash: pageHash }) => ({
        pageId: manifestPageId,
        runtimePageId,
        sourceHash: pageHash,
        sourcePageIndex: page.pageIndex,
        revision: page.source.id,
        navigationTrusted: page.source.navigationTrusted === true
      })
    ),
    supportedPages,
    reviewPages: plan.pages.length - supportedPages,
    reviewItems
  }
}

function initialBindings(docs: readonly DocEntry[]): PlanBinding[] {
  return docs.flatMap((doc) =>
    doc.pages.map((page) => ({
      manifestPageId: page.id,
      runtimePageId: page.id
    }))
  )
}

function bindingsForRecovery(
  manifest: TranslationJobManifest,
  match: RecoverableTranslationMatch
): PlanBinding[] {
  if (!match.resumable) return []
  return manifest.pages.map((page) => ({
    manifestPageId: page.pageId,
    runtimePageId: match.runtimePageIds[page.pageId]
  }))
}

export function translationGuaranteeLabels(manifest: TranslationJobManifest): string[] {
  const labels: string[] = []
  if (manifest.guarantees.pdfStructure === 'passed') labels.push('PDF structure passed')
  if (manifest.guarantees.layout === 'warning') labels.push('Layout review advised')
  if (manifest.guarantees.linguistic === 'not-reviewed') {
    labels.push('Linguistic review not performed')
  }
  return labels
}

export async function validatedResponseCacheEntry(
  requestHash: string,
  responseHash: string,
  bytes: Uint8Array | null
): Promise<CachedTranslationResponse | null> {
  if (!bytes || (await sha256(bytes)) !== responseHash) return null
  return { requestHash, responseHash, bytes }
}

interface TranslationResponseArtifactStore {
  writeArtifact(
    jobId: string,
    hash: string,
    kind: 'response.json',
    bytes: Uint8Array
  ): Promise<void>
  readArtifact(jobId: string, hash: string, kind: 'response.json'): Promise<Uint8Array | null>
}

const SHA256_HASH = /^[a-f0-9]{64}$/
const TRANSLATION_RESPONSE_CACHE_INDEX_SCHEMA = 1

interface TranslationResponseCacheIndex {
  schema: typeof TRANSLATION_RESPONSE_CACHE_INDEX_SCHEMA
  jobId: string
  requestHash: string
  responseHash: string
}

function encodeTranslationResponseCacheIndex(
  jobId: string,
  requestHash: string,
  responseHash: string
): Uint8Array {
  return new TextEncoder().encode(
    canonicalizeJson({
      schema: TRANSLATION_RESPONSE_CACHE_INDEX_SCHEMA,
      jobId,
      requestHash,
      responseHash
    })
  )
}

function decodeTranslationResponseCacheIndex(
  bytes: Uint8Array,
  jobId: string,
  requestHash: string
): TranslationResponseCacheIndex | null {
  let parsed: unknown
  try {
    const source = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    parsed = JSON.parse(source)
    const canonicalBytes = new TextEncoder().encode(canonicalizeJson(parsed))
    if (
      canonicalBytes.length !== bytes.length ||
      canonicalBytes.some((byte, index) => byte !== bytes[index])
    ) {
      return null
    }
  } catch {
    return null
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const record = parsed as Record<string, unknown>
  const keys = Object.keys(record)
  if (
    keys.length !== 4 ||
    !keys.every((key) => ['schema', 'jobId', 'requestHash', 'responseHash'].includes(key)) ||
    record.schema !== TRANSLATION_RESPONSE_CACHE_INDEX_SCHEMA ||
    record.jobId !== jobId ||
    record.requestHash !== requestHash ||
    typeof record.responseHash !== 'string' ||
    !SHA256_HASH.test(record.responseHash)
  ) {
    return null
  }
  return record as unknown as TranslationResponseCacheIndex
}

export function createDurableTranslationResponseCache(
  jobId: string,
  currentManifest: () => TranslationJobManifest | null,
  artifacts: TranslationResponseArtifactStore
): TranslationResponseCache {
  return {
    async read(requestHash) {
      if (!SHA256_HASH.test(requestHash)) return null
      const indexBytes = await artifacts.readArtifact(jobId, requestHash, 'response.json')
      if (indexBytes) {
        const index = decodeTranslationResponseCacheIndex(indexBytes, jobId, requestHash)
        if (index) {
          const bytes = await artifacts.readArtifact(jobId, index.responseHash, 'response.json')
          const entry = await validatedResponseCacheEntry(requestHash, index.responseHash, bytes)
          if (entry) return entry
        }
      }

      const current = currentManifest()
      if (!current || current.jobId !== jobId) return null
      const page = current.pages.find(
        (candidate) => candidate.requestHash === requestHash && candidate.responseHash !== undefined
      )
      if (!page?.responseHash) return null
      const bytes = await artifacts.readArtifact(jobId, page.responseHash, 'response.json')
      return validatedResponseCacheEntry(requestHash, page.responseHash, bytes)
    },
    async write(requestHash, responseHash, bytes) {
      if (!SHA256_HASH.test(requestHash) || !SHA256_HASH.test(responseHash)) {
        throw new Error('Invalid translation cache hash')
      }
      if (!(await validatedResponseCacheEntry(requestHash, responseHash, bytes))) {
        throw new Error('Translation cache response hash does not attest response bytes')
      }
      await artifacts.writeArtifact(jobId, responseHash, 'response.json', bytes)
      await artifacts.writeArtifact(
        jobId,
        requestHash,
        'response.json',
        encodeTranslationResponseCacheIndex(jobId, requestHash, responseHash)
      )
    }
  }
}

export function translationPageRows(
  manifest: TranslationJobManifest,
  attempts: Readonly<Record<string, number>> = {}
): TranslationPageRow[] {
  return manifest.pages.map((page) => {
    const warning = page.issues.some(({ severity }) => severity === 'warning')
    const state: TranslationPageDisplayState =
      page.state === 'candidate-ready' || page.state === 'accepted'
        ? warning
          ? 'warning'
          : 'candidate ready'
        : page.state
    return {
      pageId: page.pageId,
      state,
      attempts: attempts[page.pageId] ?? null,
      issueCodes: page.issues.map(({ code }) => code)
    }
  })
}

export function matchRecoverableTranslationJob(
  manifest: TranslationJobManifest,
  currentPages: readonly RecoveryPageIdentity[]
): RecoverableTranslationMatch {
  if (manifest.pages.some((page) => page.sourcePageIndex === undefined)) {
    return {
      resumable: false,
      runtimePageIds: {},
      reason: 'The durable source identity is incomplete.'
    }
  }

  const byIdentity = new Map<string, RecoveryPageIdentity[]>()
  for (const page of currentPages) {
    const key = `${page.sourceHash}:${page.sourcePageIndex}`
    const matches = byIdentity.get(key) ?? []
    matches.push(page)
    byIdentity.set(key, matches)
  }

  const runtimePageIds: Record<string, string> = {}
  const usedRuntimeIds = new Set<string>()
  for (const page of manifest.pages) {
    const key = `${page.sourceHash}:${page.sourcePageIndex as number}`
    const matches = byIdentity.get(key) ?? []
    if (matches.length !== 1 || usedRuntimeIds.has(matches[0].pageId)) {
      return {
        resumable: false,
        runtimePageIds: {},
        reason: 'Not every source identity matches one currently open page.'
      }
    }
    runtimePageIds[page.pageId] = matches[0].pageId
    usedRuntimeIds.add(matches[0].pageId)
  }
  return { resumable: true, runtimePageIds }
}

export function mappedDurablePageIds(
  runtimePageIds: Readonly<Record<string, string>>,
  changedRuntimePageIds: readonly string[]
): string[] {
  const changed = new Set(changedRuntimePageIds)
  return Object.entries(runtimePageIds)
    .filter(([, runtimePageId]) => changed.has(runtimePageId))
    .map(([durablePageId]) => durablePageId)
}

export interface CaptureTranslationExportSnapshotForRuntimeMutationsInput {
  manifest: TranslationJobManifest
  runtimePageIds: Readonly<Record<string, string>>
  modifiedAfterCheck: ReadonlySet<string>
  modifiedRuntimePageIds: readonly string[]
  orderedRuntimePageIds: readonly string[]
  provenanceEpoch?: number
}

export interface TranslationExportRuntimeMutationCapture {
  snapshot: TranslationExportSnapshot | null
  modifiedAfterCheck: Set<string>
}

export type TranslationExportState = TranslationExportCapture & {
  readonly modifiedAfterCheck: Set<string>
}

export function captureTranslationExportState({
  manifest,
  visibleAppliedJobId,
  runtimePageIds,
  modifiedAfterCheck,
  modifiedRuntimePageIds,
  orderedRuntimePageIds,
  provenanceEpoch
}: {
  manifest: TranslationJobManifest | null
  visibleAppliedJobId: string | null
  runtimePageIds: Readonly<Record<string, string>>
  modifiedAfterCheck: ReadonlySet<string>
  modifiedRuntimePageIds: readonly string[]
  orderedRuntimePageIds: readonly string[]
  provenanceEpoch?: number
}): TranslationExportState {
  const captured = manifest
    ? captureTranslationExportSnapshotForRuntimeMutations({
        manifest,
        runtimePageIds,
        modifiedAfterCheck,
        modifiedRuntimePageIds,
        orderedRuntimePageIds,
        provenanceEpoch
      })
    : {
        snapshot: null,
        modifiedAfterCheck: new Set(modifiedAfterCheck)
      }
  if (
    visibleAppliedJobId &&
    (manifest?.jobId !== visibleAppliedJobId || manifest.state !== 'applied')
  ) {
    return {
      kind: 'blocked',
      reason:
        'Translation candidates are visible, but applied provenance is not recorded. Retry Apply before export.',
      modifiedAfterCheck: captured.modifiedAfterCheck
    }
  }
  if (!manifest || manifest.state !== 'applied') {
    return { kind: 'ordinary', modifiedAfterCheck: captured.modifiedAfterCheck }
  }
  if (!captured.snapshot) {
    return {
      kind: 'blocked',
      reason: 'Applied translation provenance is unavailable. Export was blocked.',
      modifiedAfterCheck: captured.modifiedAfterCheck
    }
  }
  return {
    kind: 'translated',
    snapshot: captured.snapshot,
    modifiedAfterCheck: captured.modifiedAfterCheck
  }
}

export function captureTranslationExportSnapshotForRuntimeMutations({
  manifest,
  runtimePageIds,
  modifiedAfterCheck,
  modifiedRuntimePageIds,
  orderedRuntimePageIds,
  provenanceEpoch
}: CaptureTranslationExportSnapshotForRuntimeMutationsInput): TranslationExportRuntimeMutationCapture {
  const mergedModifiedAfterCheck = new Set(modifiedAfterCheck)
  for (const pageId of mappedDurablePageIds(runtimePageIds, modifiedRuntimePageIds)) {
    mergedModifiedAfterCheck.add(pageId)
  }
  return {
    snapshot: captureTranslationExportSnapshot({
      manifest,
      runtimePageIds,
      modifiedAfterCheck: mergedModifiedAfterCheck,
      orderedRuntimePageIds,
      provenanceEpoch
    }),
    modifiedAfterCheck: mergedModifiedAfterCheck
  }
}

export function missingMappedDurablePageIds(
  runtimePageIds: Readonly<Record<string, string>>,
  openRuntimePageIds: ReadonlySet<string>
): string[] {
  return Object.entries(runtimePageIds)
    .filter(([, runtimePageId]) => !openRuntimePageIds.has(runtimePageId))
    .map(([durablePageId]) => durablePageId)
}

export function epochBoundManifestCallback(
  epoch: number,
  currentEpoch: () => number,
  signal: AbortSignal,
  onChange: (manifest: TranslationJobManifest) => void
): (manifest: TranslationJobManifest) => void {
  return (manifest) => {
    if (!signal.aborted && currentEpoch() === epoch) onChange(manifest)
  }
}

export interface TranslationCancellationCoordination {
  current: Promise<TranslationJobManifest | null> | null
}

export type TranslationOperationKind = 'prepare' | 'apply' | 'cancel' | 'discard'

export interface TranslationOperationLease {
  readonly kind: TranslationOperationKind
  readonly token: symbol
}

export interface TranslationOperationMutex {
  current: TranslationOperationLease | null
}

export function createTranslationOperationMutex(): TranslationOperationMutex {
  return { current: null }
}

export function acquireTranslationOperation(
  mutex: TranslationOperationMutex,
  kind: TranslationOperationKind
): TranslationOperationLease | null {
  const active = mutex.current
  if (active && !(kind === 'cancel' && active.kind === 'prepare')) return null
  const lease = { kind, token: Symbol(kind) }
  mutex.current = lease
  return lease
}

export function releaseTranslationOperation(
  mutex: TranslationOperationMutex,
  lease: TranslationOperationLease
): void {
  if (mutex.current === lease) mutex.current = null
}

export function waitForActiveTranslationCancellation(
  coordination: TranslationCancellationCoordination
): Promise<void> | null {
  const active = coordination.current
  return active
    ? active.then(
        () => undefined,
        () => undefined
      )
    : null
}

export function cancelLatestTranslationJob(
  coordination: TranslationCancellationCoordination,
  {
    epoch,
    currentEpoch,
    jobId,
    pendingOperation,
    readPersisted,
    persist
  }: {
    epoch: number
    currentEpoch: () => number
    jobId: string
    pendingOperation: Promise<void> | null
    readPersisted: (jobId: string) => Promise<TranslationJobManifest | null>
    persist: (manifest: TranslationJobManifest) => Promise<void>
  }
): Promise<TranslationJobManifest | null> {
  if (coordination.current) return coordination.current

  const execute = async (): Promise<TranslationJobManifest | null> => {
    await pendingOperation?.catch(() => undefined)
    if (currentEpoch() !== epoch) return null
    const latest = await readPersisted(jobId)
    if (currentEpoch() !== epoch) return null
    if (!latest) throw new Error(`Translation job ${jobId} is no longer available.`)
    if (latest.state === 'applied' || latest.state === 'cancelled') return latest
    const cancelled = await cancelTranslationJob(latest, { persist }, () => undefined)
    return currentEpoch() === epoch ? cancelled : null
  }

  let tracked: Promise<TranslationJobManifest | null>
  tracked = execute().finally(() => {
    if (coordination.current === tracked) coordination.current = null
  })
  coordination.current = tracked
  return tracked
}

function pageHasCheckedTranslationProvenance(
  page: TranslationJobManifest['pages'][number]
): boolean {
  return (
    Boolean(page.candidateHash) || page.issues.some(({ code }) => code === 'modified-after-check')
  )
}

export function abandonTranslationManifestForPreparationMutation(
  manifest: TranslationJobManifest,
  affectedPageIds: readonly string[],
  checkedPageIds: readonly string[] = manifest.pages
    .filter(
      (page) => affectedPageIds.includes(page.pageId) && pageHasCheckedTranslationProvenance(page)
    )
    .map((page) => page.pageId)
): TranslationJobManifest {
  if (manifest.state === 'applied' || manifest.state === 'cancelled') return manifest
  if (checkedPageIds.length > 0) {
    const invalidated = invalidateTranslationManifestForPages(manifest, checkedPageIds)
    if (invalidated.state === 'failed') return invalidated
  }
  const affected = new Set(affectedPageIds)
  const checked = new Set(checkedPageIds)
  return {
    ...manifest,
    state: 'cancelled',
    guarantees: {
      ...manifest.guarantees,
      pdfStructure:
        manifest.guarantees.pdfStructure === 'passed'
          ? 'not-checked'
          : manifest.guarantees.pdfStructure,
      layout:
        manifest.guarantees.layout === 'passed' || manifest.guarantees.layout === 'warning'
          ? 'not-checked'
          : manifest.guarantees.layout
    },
    pages: manifest.pages.map((page) =>
      affected.has(page.pageId) && !checked.has(page.pageId)
        ? {
            ...page,
            state: 'failed',
            requestHash: undefined,
            responseHash: undefined,
            candidateHash: undefined,
            issues: [
              {
                code: 'page-geometry',
                severity: 'blocking',
                pageId: page.pageId,
                message: 'Source page changed during translation preparation'
              }
            ]
          }
        : page
    )
  }
}

export interface OptimisticTranslationMutationState {
  manifest: TranslationJobManifest
  affectedPageIds: string[]
  checkedPageIds: string[]
  modifiedAfterCheck: Set<string>
}

export function optimisticallyInvalidateTranslationMutation(
  manifest: TranslationJobManifest,
  candidatePageIds: readonly string[],
  modifiedAfterCheck: ReadonlySet<string>
): OptimisticTranslationMutationState {
  const manifestPageIds = new Set(manifest.pages.map(({ pageId }) => pageId))
  const affectedPageIds = [
    ...new Set(candidatePageIds.filter((pageId) => manifestPageIds.has(pageId)))
  ]
  const affected = new Set(affectedPageIds)
  const checkedPageIds = manifest.pages
    .filter((page) => affected.has(page.pageId) && pageHasCheckedTranslationProvenance(page))
    .map(({ pageId }) => pageId)
  const nextModifiedAfterCheck = new Set(modifiedAfterCheck)
  for (const pageId of checkedPageIds) nextModifiedAfterCheck.add(pageId)
  return {
    manifest:
      affectedPageIds.length > 0
        ? abandonTranslationManifestForPreparationMutation(
            manifest,
            affectedPageIds,
            checkedPageIds
          )
        : manifest,
    affectedPageIds,
    checkedPageIds,
    modifiedAfterCheck: nextModifiedAfterCheck
  }
}

export interface TranslationOperationStartState {
  manifest: TranslationJobManifest
  modifiedAfterCheck: Set<string>
}

export function translationOperationStartState(
  operation: 'prepare' | 'apply',
  manifest: TranslationJobManifest,
  modifiedAfterCheck: ReadonlySet<string>
): TranslationOperationStartState {
  return {
    manifest,
    modifiedAfterCheck: operation === 'prepare' ? new Set<string>() : new Set(modifiedAfterCheck)
  }
}

export async function settlePreparationMutation({
  epoch,
  currentEpoch,
  pendingOperation,
  jobId,
  affectedPageIds,
  checkedPageIds = [],
  fallbackManifest,
  readPersisted,
  persist
}: {
  epoch: number
  currentEpoch: () => number
  pendingOperation: Promise<void> | null
  jobId: string
  affectedPageIds: readonly string[]
  checkedPageIds?: readonly string[]
  fallbackManifest: TranslationJobManifest
  readPersisted: (jobId: string) => Promise<TranslationJobManifest | null>
  persist: (manifest: TranslationJobManifest) => Promise<void>
}): Promise<TranslationJobManifest | null> {
  await pendingOperation?.catch(() => undefined)
  if (currentEpoch() !== epoch) return null
  const latest = (await readPersisted(jobId)) ?? fallbackManifest
  if (currentEpoch() !== epoch) return null
  const next = abandonTranslationManifestForPreparationMutation(
    latest,
    affectedPageIds,
    checkedPageIds
  )
  if (next !== latest) await persist(next)
  return currentEpoch() === epoch ? next : null
}

export function translationJobControls(
  manifest: TranslationJobManifest,
  running: boolean,
  resumable = true,
  visibleAppliedLineage = false
): TranslationJobControls {
  const terminal = manifest.state === 'applied' || manifest.state === 'cancelled'
  return {
    canCancel: resumable && !terminal && !visibleAppliedLineage,
    canRetry: resumable && !running && manifest.state === 'failed',
    canDiscard: !running && manifest.state !== 'applied' && !visibleAppliedLineage,
    canApply: resumable && !running && manifest.state === 'ready'
  }
}

export function translationPageProvenance(
  manifest: TranslationJobManifest | null,
  pageId: string,
  modifiedPageIds: ReadonlySet<string> = new Set()
): TranslationPageProvenance | null {
  if (!manifest) return null
  if (manifest.state === 'cancelled') return null
  if (modifiedPageIds.has(pageId)) return { kind: 'modified', label: 'Modified after check' }
  const page = manifest.pages.find((candidate) => candidate.pageId === pageId)
  if (!page || !page.candidateHash) return null
  if (page.issues.some(({ code }) => code === 'modified-after-check')) {
    return { kind: 'modified', label: 'Modified after check' }
  }
  if (page.issues.some(({ severity }) => severity === 'warning')) {
    return { kind: 'warning', label: 'Layout review advised' }
  }
  if (page.state === 'candidate-ready' || page.state === 'accepted') {
    return { kind: 'passed', label: 'PDF structure passed' }
  }
  return null
}

export function useTranslationJob(options: UseTranslationJobOptions): TranslationJobView {
  const [open, setOpen] = useState(false)
  const [targetLanguage, setTargetLanguageState] = useState('fr')
  const [preflight, setPreflight] = useState<TranslationPreflightSummary>(EMPTY_PREFLIGHT)
  const [manifest, setManifest] = useState<TranslationJobManifest | null>(null)
  const [recoverableJobs, setRecoverableJobs] = useState<RecoverableTranslationJob[]>([])
  const [running, setRunning] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [focusedIssue, setFocusedIssue] = useState<TranslationIssueFocus | null>(null)
  const [attempts, setAttempts] = useState<Record<string, number>>({})
  const [modifiedAfterCheck, setModifiedAfterCheck] = useState<Set<string>>(new Set())
  const [visibleAppliedJobId, setVisibleAppliedJobId] = useState<string | null>(null)

  const mountedRef = useRef(false)
  const docsRef = useRef(options.docs)
  const getOcrWordsRef = useRef(options.getOcrWords)
  const replacePageSourcesRef = useRef(options.replacePageSources)
  const migrateFormValuesRef = useRef(options.migrateFormValues)
  const selectPageRef = useRef(options.onSelectPage)
  const manifestRef = useRef<TranslationJobManifest | null>(null)
  const runtimePageIdsRef = useRef<Record<string, string>>({})
  const activePlanRef = useRef<TranslationDocumentPlan | null>(null)
  const activeSourceIdentitiesRef = useRef<TranslationPlanSourceIdentity[]>([])
  const modifiedAfterCheckRef = useRef<Set<string>>(new Set())
  const visibleAppliedJobIdRef = useRef<string | null>(null)
  const operationControllerRef = useRef<AbortController | null>(null)
  const operationPromiseRef = useRef<Promise<void> | null>(null)
  const cancellationRef = useRef<TranslationCancellationCoordination>({ current: null })
  const operationMutexRef = useRef<TranslationOperationMutex>(createTranslationOperationMutex())
  const operationIdRef = useRef(0)
  const recoveryIdRef = useRef(0)
  const preflightIdRef = useRef(0)
  const provenanceEpochRef = useRef(0)
  const pageTopologyRef = useRef('')

  docsRef.current = options.docs
  getOcrWordsRef.current = options.getOcrWords
  replacePageSourcesRef.current = options.replacePageSources
  migrateFormValuesRef.current = options.migrateFormValues
  selectPageRef.current = options.onSelectPage
  const pageTopology = canonicalizeJson(
    options.docs.flatMap((doc) =>
      doc.pages.map((page) => ({
        pageId: page.id,
        sourceId: page.source.id,
        sourcePageIndex: page.pageIndex
      }))
    )
  )
  if (pageTopologyRef.current && pageTopologyRef.current !== pageTopology) {
    provenanceEpochRef.current++
  }
  pageTopologyRef.current = pageTopology

  const config = useMemo(resolveAiConfig, [])
  const storeAvailable = typeof window !== 'undefined' && Boolean(window.api?.translationJobs)
  const configError = !storeAvailable
    ? 'Reliable translation staging is unavailable in this build.'
    : config.provider === 'mock'
      ? 'Choose a configured translation provider before starting.'
      : !config.ready
        ? `Add credentials or a configured endpoint for ${config.provider}.`
        : null

  const acceptManifest = useCallback((next: TranslationJobManifest | null) => {
    manifestRef.current = next
    if (mountedRef.current) setManifest(next)
  }, [])

  const refreshRecoverableJobs = useCallback(async (): Promise<void> => {
    const requestId = ++recoveryIdRef.current
    if (!storeAvailable) {
      if (mountedRef.current) setRecoverableJobs([])
      return
    }
    try {
      const [stored, identities] = await Promise.all([
        translationJobStore.listRecoverable(),
        currentRecoveryIdentities(docsRef.current)
      ])
      if (!mountedRef.current || requestId !== recoveryIdRef.current) return
      setRecoverableJobs(
        stored
          .filter(({ jobId }) => jobId !== manifestRef.current?.jobId)
          .map((recoverable) => {
            const identityMatch = matchRecoverableTranslationJob(recoverable, identities)
            const providerMatches =
              recoverable.provider === config.provider && recoverable.model === config.model
            return {
              manifest: recoverable,
              match:
                identityMatch.resumable && !providerMatches
                  ? {
                      resumable: false as const,
                      runtimePageIds: {},
                      reason: `This job requires ${recoverable.provider} / ${recoverable.model}; the current configuration is ${config.provider} / ${config.model}.`
                    }
                  : identityMatch
            }
          })
      )
    } catch (cause) {
      if (!mountedRef.current || requestId !== recoveryIdRef.current) return
      setError(errorMessage(cause))
      setRecoverableJobs([])
    }
  }, [config.model, config.provider, storeAvailable])

  const runPreflight = useCallback(
    async (
      bindings = initialBindings(docsRef.current),
      language = targetLanguage
    ): Promise<BuiltPlan> => {
      const requestId = ++preflightIdRef.current
      if (mountedRef.current) {
        setPreflight({
          status: 'loading',
          supportedPages: 0,
          reviewPages: 0,
          reviewItems: [],
          estimatedCalls: 0,
          error: null
        })
      }
      try {
        const built = await buildPlanForBindings(
          docsRef.current,
          bindings,
          language,
          getOcrWordsRef.current
        )
        if (mountedRef.current && requestId === preflightIdRef.current) {
          setPreflight({
            status: 'ready',
            supportedPages: built.supportedPages,
            reviewPages: built.reviewPages,
            reviewItems: built.reviewItems,
            estimatedCalls: built.supportedPages,
            error: null
          })
        }
        return built
      } catch (cause) {
        if (mountedRef.current && requestId === preflightIdRef.current) {
          setPreflight({
            status: 'error',
            supportedPages: 0,
            reviewPages: 0,
            reviewItems: [],
            estimatedCalls: 0,
            error: errorMessage(cause)
          })
        }
        throw cause
      }
    },
    [targetLanguage]
  )

  const createDeps = useCallback(
    (
      jobId: string,
      plan: TranslationDocumentPlan,
      runtimePageIds: Readonly<Record<string, string>>,
      sourceIdentities: readonly TranslationPlanSourceIdentity[]
    ): TranslationJobDeps => {
      if (!storeAvailable) throw new Error('Reliable translation staging is unavailable.')
      if (configError) throw new Error(configError)
      const model = createAiModel(config)
      const translator = createPageTranslator({
        model,
        cache: createDurableTranslationResponseCache(
          jobId,
          () => manifestRef.current,
          translationJobStore
        ),
        onAttempt(pageId) {
          if (!mountedRef.current) return
          setAttempts((current) => ({
            ...current,
            [pageId]: (current[pageId] ?? 0) + 1
          }))
        }
      })

      return {
        async translatePage(pageId, signal) {
          const response = await translatePageAgainstFrozenSource({
            pageId,
            sourceIdentities,
            readCurrent: (runtimePageId) =>
              currentPlanSourceIdentity(docsRef.current, runtimePageId),
            signal,
            translate: () => translator.translatePage(plan, pageId, signal)
          })
          signal.throwIfAborted()
          return response
        },
        async buildCandidate(pageId, response) {
          const current = manifestRef.current
          const record = current?.pages.find((page) => page.pageId === pageId)
          const planned = plan.pages.find((page) => page.pageId === pageId)
          if (!record || record.sourcePageIndex === undefined || !planned) {
            throw new Error(`Frozen translation source is unavailable for page ${pageId}.`)
          }
          const navigationTrusted = navigationTrustForFrozenSource(
            {
              pageId,
              sourceHash: record.sourceHash,
              sourcePageIndex: record.sourcePageIndex
            },
            sourceIdentities
          )
          const bytes = await translationJobStore.readArtifact(
            jobId,
            record.sourceHash,
            'source.pdf'
          )
          if (!bytes) throw new Error(`Frozen source artifact is missing for page ${pageId}.`)
          const loaded = await loadSource(bytes, {
            navigationTrusted
          })
          const size = loaded.sizes[record.sourcePageIndex]
          if (!size) {
            await loaded.source.pdf.destroy().catch(() => undefined)
            throw new Error(`Frozen source index is invalid for page ${pageId}.`)
          }
          try {
            return await buildPageCandidate({
              pageId,
              entry: {
                id: pageId,
                source: loaded.source,
                pageIndex: record.sourcePageIndex,
                width: size.width,
                height: size.height
              },
              segments: planned.segments,
              response
            })
          } finally {
            await loaded.source.pdf.destroy().catch(() => undefined)
          }
        },
        persist(next) {
          return translationJobStore.writeManifest(next)
        },
        onCandidatesVisible(next) {
          visibleAppliedJobIdRef.current = next.jobId
          if (mountedRef.current) setVisibleAppliedJobId(next.jobId)
        },
        async applyBatch(candidates, expectedSources) {
          const loaded: Awaited<ReturnType<typeof loadSource>>[] = []
          let ownershipTransferred = false
          try {
            for (const candidate of candidates) {
              loaded.push(await loadSource(candidate.bytes, { navigationTrusted: true }))
            }
            const replacements = candidates.map((candidate, index) => {
              const runtimePageId = runtimePageIds[candidate.pageId]
              const source = loaded[index]
              if (!runtimePageId || !source.sizes[0]) {
                throw new Error(`Current page mapping is missing for ${candidate.pageId}.`)
              }
              return { pageId: runtimePageId, source: source.source, pageIndex: 0 }
            })
            const runtimeExpected: ExpectedPageSource[] = expectedSources.map((expected) => {
              const runtimePageId = runtimePageIds[expected.pageId]
              if (!runtimePageId) {
                throw new Error(`Current page mapping is missing for ${expected.pageId}.`)
              }
              return { ...expected, pageId: runtimePageId }
            })
            const formValueMigrations = formValueMigrationsForPageSourceReplacements(
              docsRef.current,
              replacements
            )
            replacePageSourcesRef.current(replacements, {
              expectedSources: runtimeExpected,
              emitMutation: false
            })
            ownershipTransferred = true
            visibleAppliedJobIdRef.current = jobId
            if (mountedRef.current) setVisibleAppliedJobId(jobId)
            migrateFormValuesRef.current(formValueMigrations)
          } catch (cause) {
            if (!ownershipTransferred) {
              await Promise.all(
                loaded.map(({ source }) => source.pdf.destroy().catch(() => undefined))
              )
            }
            throw cause
          }
        },
        async readCurrentPage(pageId) {
          const runtimePageId = runtimePageIds[pageId]
          if (!runtimePageId) return null
          const page = pageById(docsRef.current, runtimePageId)
          return page
            ? {
                bytes: Uint8Array.from(page.source.bytes),
                pageIndex: page.pageIndex,
                revision: page.source.id
              }
            : null
        },
        artifacts: {
          write(hash, kind, bytes) {
            return translationJobStore.writeArtifact(jobId, hash, kind, bytes)
          },
          read(hash, kind) {
            return translationJobStore.readArtifact(jobId, hash, kind)
          }
        }
      }
    },
    [config, configError, storeAvailable]
  )

  const runOperation = useCallback(
    async (
      incoming: TranslationJobManifest,
      built: BuiltPlan,
      operation: 'prepare' | 'apply',
      reservedLease?: TranslationOperationLease
    ): Promise<void> => {
      const operationLease =
        reservedLease ?? acquireTranslationOperation(operationMutexRef.current, operation)
      if (
        !operationLease ||
        operationLease.kind !== operation ||
        operationMutexRef.current.current !== operationLease
      ) {
        return
      }
      const operationId = ++operationIdRef.current
      const controller = new AbortController()
      operationControllerRef.current?.abort()
      operationControllerRef.current = controller
      runtimePageIdsRef.current = { ...built.runtimePageIds }
      activePlanRef.current = built.plan
      activeSourceIdentitiesRef.current = [...built.sourceIdentities]
      const operationStart = translationOperationStartState(
        operation,
        incoming,
        modifiedAfterCheckRef.current
      )
      acceptManifest(operationStart.manifest)
      provenanceEpochRef.current++
      modifiedAfterCheckRef.current = operationStart.modifiedAfterCheck
      if (mountedRef.current) {
        setRunning(true)
        setError(null)
        setModifiedAfterCheck(new Set(operationStart.modifiedAfterCheck))
      }

      const publishManifest = epochBoundManifestCallback(
        operationId,
        () => operationIdRef.current,
        controller.signal,
        acceptManifest
      )
      const execute = async (): Promise<void> => {
        try {
          const deps = createDeps(
            incoming.jobId,
            built.plan,
            built.runtimePageIds,
            built.sourceIdentities
          )
          const next = await runTranslationOperation({
            operation,
            incoming,
            sourceIdentities: built.sourceIdentities,
            readCurrentIdentity: (runtimePageId) =>
              currentPlanSourceIdentity(docsRef.current, runtimePageId),
            deps,
            signal: controller.signal,
            onChange: publishManifest
          })
          if (controller.signal.aborted || operationId !== operationIdRef.current) return
          publishManifest(next)
          await refreshRecoverableJobs()
        } catch (cause) {
          if (
            controller.signal.aborted ||
            (cause !== null &&
              typeof cause === 'object' &&
              'name' in cause &&
              cause.name === 'AbortError')
          ) {
            return
          }
          if (mountedRef.current && operationId === operationIdRef.current) {
            setError(errorMessage(cause))
          }
        } finally {
          if (mountedRef.current && operationId === operationIdRef.current) setRunning(false)
          if (operationControllerRef.current === controller) {
            operationControllerRef.current = null
          }
        }
      }
      const promise = execute()
      operationPromiseRef.current = promise
      try {
        await promise
      } finally {
        if (operationPromiseRef.current === promise) operationPromiseRef.current = null
        releaseTranslationOperation(operationMutexRef.current, operationLease)
      }
    },
    [acceptManifest, createDeps, refreshRecoverableJobs]
  )

  const refreshPreflight = useCallback(async (): Promise<void> => {
    try {
      await runPreflight()
    } catch {
      // The detailed recovery action is already exposed in the preflight state.
    }
  }, [runPreflight])

  const start = useCallback(async (): Promise<void> => {
    if (configError) {
      setError(configError)
      return
    }
    const operationLease = acquireTranslationOperation(operationMutexRef.current, 'prepare')
    if (!operationLease) return
    try {
      const built = await runPreflight()
      if (built.reviewPages > 0) {
        throw new Error(
          `${built.reviewPages} page${built.reviewPages === 1 ? '' : 's'} require review before provider calls.`
        )
      }
      const next = makeManifest({
        sourceHash: built.plan.sourceHash,
        targetLanguage,
        pageIds: built.plan.pages.map(({ pageId }) => pageId),
        provider: config.provider,
        model: config.model,
        now: new Date()
      })
      setAttempts({})
      await runOperation(next, built, 'prepare', operationLease)
    } catch (cause) {
      if (mountedRef.current) setError(errorMessage(cause))
    } finally {
      releaseTranslationOperation(operationMutexRef.current, operationLease)
    }
  }, [config, configError, runOperation, runPreflight, targetLanguage])

  const resume = useCallback(
    async (jobId: string): Promise<void> => {
      const recoverable = recoverableJobs.find(({ manifest: item }) => item.jobId === jobId)
      if (!recoverable) {
        setError('This recoverable translation job is no longer available.')
        return
      }
      if (!recoverable.match.resumable) {
        setError(recoverable.match.reason)
        return
      }
      if (configError) {
        setError(configError)
        return
      }
      const operationLease = acquireTranslationOperation(operationMutexRef.current, 'prepare')
      if (!operationLease) return
      try {
        const built = await runPreflight(
          bindingsForRecovery(recoverable.manifest, recoverable.match),
          recoverable.manifest.targetLanguage
        )
        if (built.reviewPages > 0 || built.plan.sourceHash !== recoverable.manifest.sourceHash) {
          throw new Error('The open pages no longer match the recoverable source identity.')
        }
        setTargetLanguageState(recoverable.manifest.targetLanguage)
        setAttempts({})
        await runOperation(recoverable.manifest, built, 'prepare', operationLease)
      } catch (cause) {
        if (mountedRef.current) setError(errorMessage(cause))
      } finally {
        releaseTranslationOperation(operationMutexRef.current, operationLease)
      }
    },
    [configError, recoverableJobs, runOperation, runPreflight]
  )

  const retryFailed = useCallback(async (): Promise<void> => {
    const current = manifestRef.current
    if (!current) return
    const operationLease = acquireTranslationOperation(operationMutexRef.current, 'prepare')
    if (!operationLease) return
    try {
      const bindings = current.pages.map(({ pageId }) => ({
        manifestPageId: pageId,
        runtimePageId: runtimePageIdsRef.current[pageId]
      }))
      const built = await runPreflight(bindings, current.targetLanguage)
      if (built.reviewPages > 0 || built.plan.sourceHash !== current.sourceHash) {
        throw new Error('The current pages no longer match the frozen translation source.')
      }
      await runOperation(current, built, 'prepare', operationLease)
    } catch (cause) {
      if (mountedRef.current) setError(errorMessage(cause))
    } finally {
      releaseTranslationOperation(operationMutexRef.current, operationLease)
    }
  }, [runOperation, runPreflight])

  const apply = useCallback(async (): Promise<void> => {
    const current = manifestRef.current
    const plan = activePlanRef.current
    if (!current || !plan) return
    const built: BuiltPlan = {
      plan,
      runtimePageIds: { ...runtimePageIdsRef.current },
      sourceIdentities: [...activeSourceIdentitiesRef.current],
      supportedPages: plan.pages.length,
      reviewPages: 0,
      reviewItems: []
    }
    await runOperation(current, built, 'apply')
  }, [runOperation])

  const cancel = useCallback(async (): Promise<void> => {
    const repeated = waitForActiveTranslationCancellation(cancellationRef.current)
    if (repeated) {
      await repeated
      return
    }
    const current = manifestRef.current
    if (!current || current.state === 'applied' || current.state === 'cancelled') return
    if (visibleAppliedJobIdRef.current === current.jobId) {
      if (mountedRef.current) {
        setError('Apply changed visible pages. Retry Apply before cancelling this job.')
      }
      return
    }
    const operationLease = acquireTranslationOperation(operationMutexRef.current, 'cancel')
    if (!operationLease) return
    const operationId = ++operationIdRef.current
    operationControllerRef.current?.abort()
    if (mountedRef.current) setRunning(true)
    try {
      const next = await cancelLatestTranslationJob(cancellationRef.current, {
        epoch: operationId,
        currentEpoch: () => operationIdRef.current,
        jobId: current.jobId,
        pendingOperation: operationPromiseRef.current,
        readPersisted: (jobId) => translationJobStore.readManifest(jobId),
        persist: (value) => translationJobStore.writeManifest(value)
      })
      if (next && operationId === operationIdRef.current) {
        acceptManifest(next)
        await refreshRecoverableJobs()
      }
    } catch (cause) {
      if (mountedRef.current && operationId === operationIdRef.current) {
        setError(errorMessage(cause))
      }
    } finally {
      if (mountedRef.current && operationId === operationIdRef.current) setRunning(false)
      releaseTranslationOperation(operationMutexRef.current, operationLease)
    }
  }, [acceptManifest, refreshRecoverableJobs])

  const discard = useCallback(
    async (jobId?: string): Promise<void> => {
      const target = jobId ?? manifestRef.current?.jobId
      if (!target) return
      if (
        visibleAppliedJobIdRef.current === target ||
        (manifestRef.current?.jobId === target && manifestRef.current.state === 'applied')
      ) {
        if (mountedRef.current) {
          setError('Visible translated pages require a completed provenance export.')
        }
        return
      }
      const operationLease = acquireTranslationOperation(operationMutexRef.current, 'discard')
      if (!operationLease) return
      if (mountedRef.current) setRunning(true)
      try {
        await translationJobStore.delete(target)
        if (manifestRef.current?.jobId === target) {
          acceptManifest(null)
          runtimePageIdsRef.current = {}
          activePlanRef.current = null
          activeSourceIdentitiesRef.current = []
          provenanceEpochRef.current++
          modifiedAfterCheckRef.current = new Set()
          visibleAppliedJobIdRef.current = null
          if (mountedRef.current) setVisibleAppliedJobId(null)
          if (mountedRef.current) {
            setFocusedIssue(null)
            setAttempts({})
            setModifiedAfterCheck(new Set())
          }
        }
        await refreshRecoverableJobs()
      } catch (cause) {
        if (mountedRef.current) setError(errorMessage(cause))
      } finally {
        if (mountedRef.current) setRunning(false)
        releaseTranslationOperation(operationMutexRef.current, operationLease)
      }
    },
    [acceptManifest, refreshRecoverableJobs]
  )

  const focusIssue = useCallback((pageId: string, issueCode?: string): void => {
    const durablePageId =
      Object.entries(runtimePageIdsRef.current).find(([, runtime]) => runtime === pageId)?.[0] ??
      pageId
    const runtimePageId = runtimePageIdsRef.current[durablePageId] ?? pageId
    const doc = docForPage(docsRef.current, runtimePageId)
    if (doc) selectPageRef.current(doc.id, runtimePageId)
    const resolvedIssueCode =
      issueCode ??
      manifestRef.current?.pages.find((page) => page.pageId === durablePageId)?.issues[0]?.code
    setOpen(true)
    setFocusedIssue({ pageId: durablePageId, issueCode: resolvedIssueCode })
  }, [])

  useEffect(() => {
    mountedRef.current = true
    void refreshRecoverableJobs()
    return () => {
      mountedRef.current = false
      ++operationIdRef.current
      ++recoveryIdRef.current
      ++preflightIdRef.current
      operationControllerRef.current?.abort()
    }
  }, [refreshRecoverableJobs])

  useEffect(() => {
    void refreshRecoverableJobs()
  }, [options.docs, refreshRecoverableJobs])

  useEffect(() => {
    if (!open || manifestRef.current) return
    void refreshPreflight()
  }, [open, targetLanguage, options.docs, refreshPreflight])

  const handleMappedPageChanges = useCallback(
    (candidatePageIds: readonly string[], reason: string): void => {
      const current = manifestRef.current
      if (!current) return
      const optimistic = optimisticallyInvalidateTranslationMutation(
        current,
        candidatePageIds,
        modifiedAfterCheckRef.current
      )
      if (optimistic.affectedPageIds.length === 0) return
      provenanceEpochRef.current++
      modifiedAfterCheckRef.current = optimistic.modifiedAfterCheck
      if (optimistic.checkedPageIds.length > 0 && mountedRef.current) {
        setModifiedAfterCheck(new Set(optimistic.modifiedAfterCheck))
      }
      if (current.state === 'applied' || current.state === 'cancelled') return

      const epoch = ++operationIdRef.current
      operationControllerRef.current?.abort()
      acceptManifest(optimistic.manifest)
      const pending = operationPromiseRef.current
      if (mountedRef.current) setError(reason)
      void (async () => {
        try {
          const next = await settlePreparationMutation({
            epoch,
            currentEpoch: () => operationIdRef.current,
            pendingOperation: pending,
            jobId: current.jobId,
            affectedPageIds: optimistic.affectedPageIds,
            checkedPageIds: optimistic.checkedPageIds,
            fallbackManifest: current,
            readPersisted: (jobId) => translationJobStore.readManifest(jobId),
            persist: (manifest) => translationJobStore.writeManifest(manifest)
          })
          if (!next) return
          acceptManifest(next)
          if (mountedRef.current) {
            setRunning(false)
            setError(reason)
          }
          await refreshRecoverableJobs()
        } catch (cause) {
          if (mountedRef.current && epoch === operationIdRef.current) {
            setRunning(false)
            setError(`${reason} ${errorMessage(cause)}`)
          }
        }
      })()
    },
    [acceptManifest, refreshRecoverableJobs]
  )

  useEffect(
    () =>
      options.pageMutations.subscribe((event) => {
        handleMappedPageChanges(
          mappedDurablePageIds(runtimePageIdsRef.current, event.pageIds),
          'A source page changed during translation preparation. Run preflight again.'
        )
      }),
    [handleMappedPageChanges, options.pageMutations]
  )

  useEffect(() => {
    const current = manifestRef.current
    if (!current) return
    const openPageIds = new Set(options.docs.flatMap((doc) => doc.pages.map((page) => page.id)))
    handleMappedPageChanges(
      missingMappedDurablePageIds(runtimePageIdsRef.current, openPageIds),
      'A source page was removed during translation preparation. Open the intended pages and run preflight again.'
    )
  }, [handleMappedPageChanges, options.docs])

  const rows = useMemo(
    () => (manifest ? translationPageRows(manifest, attempts) : []),
    [attempts, manifest]
  )
  const guarantees = useMemo(
    () => (manifest ? translationGuaranteeLabels(manifest) : []),
    [manifest]
  )
  const controls = useMemo(
    () =>
      manifest
        ? translationJobControls(
            manifest,
            running,
            true,
            visibleAppliedJobId === manifest.jobId && manifest.state !== 'applied'
          )
        : null,
    [manifest, running, visibleAppliedJobId]
  )
  const provenanceByPageId = useMemo(() => {
    if (!manifest) return {}
    return Object.fromEntries(
      manifest.pages.flatMap((page) => {
        const provenance = translationPageProvenance(manifest, page.pageId, modifiedAfterCheck)
        const runtimePageId = runtimePageIdsRef.current[page.pageId]
        return provenance && runtimePageId ? [[runtimePageId, provenance]] : []
      })
    )
  }, [manifest, modifiedAfterCheck])

  const captureForExport = useCallback(
    (
      orderedRuntimePageIds: readonly string[],
      modifiedRuntimePageIds: readonly string[]
    ): TranslationExportCapture => {
      const current = manifestRef.current
      let captured = captureTranslationExportState({
        manifest: current,
        visibleAppliedJobId: visibleAppliedJobIdRef.current,
        runtimePageIds: { ...runtimePageIdsRef.current },
        modifiedAfterCheck: new Set(modifiedAfterCheckRef.current),
        modifiedRuntimePageIds: [...modifiedRuntimePageIds],
        orderedRuntimePageIds: [...orderedRuntimePageIds],
        provenanceEpoch: provenanceEpochRef.current
      })
      if (captured.modifiedAfterCheck.size !== modifiedAfterCheckRef.current.size) {
        modifiedAfterCheckRef.current = captured.modifiedAfterCheck
        provenanceEpochRef.current++
        if (mountedRef.current) {
          setModifiedAfterCheck(new Set(captured.modifiedAfterCheck))
        }
        captured = captureTranslationExportState({
          manifest: current,
          visibleAppliedJobId: visibleAppliedJobIdRef.current,
          runtimePageIds: { ...runtimePageIdsRef.current },
          modifiedAfterCheck: captured.modifiedAfterCheck,
          modifiedRuntimePageIds: [],
          orderedRuntimePageIds: [...orderedRuntimePageIds],
          provenanceEpoch: provenanceEpochRef.current
        })
      }
      if (captured.kind === 'translated') {
        return { kind: 'translated', snapshot: captured.snapshot }
      }
      return captured.kind === 'blocked'
        ? { kind: 'blocked', reason: captured.reason }
        : { kind: 'ordinary' }
    },
    []
  )

  const validateExport = useCallback((snapshot: TranslationExportSnapshot): void => {
    const current = manifestRef.current
    if (!current || current.jobId !== snapshot.jobId || current.state !== 'applied') {
      throw new Error('The applied translation job changed during export.')
    }
    const orderedRuntimePageIds = docsRef.current.flatMap((doc) => doc.pages.map((page) => page.id))
    const latest = captureTranslationExportSnapshot({
      manifest: current,
      runtimePageIds: { ...runtimePageIdsRef.current },
      modifiedAfterCheck: new Set(modifiedAfterCheckRef.current),
      orderedRuntimePageIds,
      provenanceEpoch: provenanceEpochRef.current
    })
    assertTranslationExportSnapshotCurrent(snapshot, latest)
  }, [])

  const finalizeExport = useCallback(
    async (snapshot: TranslationExportSnapshot, exportHash: string): Promise<void> => {
      validateExport(snapshot)
      await recordSuccessfulTranslationExport(snapshot, exportHash, (next) =>
        translationJobStore.writeManifest(next)
      )
      if (manifestRef.current?.jobId === snapshot.jobId) {
        acceptManifest(null)
        runtimePageIdsRef.current = {}
        activePlanRef.current = null
        activeSourceIdentitiesRef.current = []
        provenanceEpochRef.current++
        modifiedAfterCheckRef.current = new Set()
        visibleAppliedJobIdRef.current = null
        if (mountedRef.current) {
          setVisibleAppliedJobId(null)
          setModifiedAfterCheck(new Set())
          setFocusedIssue(null)
          setAttempts({})
        }
      }
      await refreshRecoverableJobs()
    },
    [acceptManifest, refreshRecoverableJobs, validateExport]
  )

  return {
    open,
    targetLanguage,
    config,
    configError,
    storeAvailable,
    preflight,
    manifest,
    recoverableJobs,
    rows,
    guarantees,
    controls,
    running,
    error,
    focusedIssue,
    provenanceByPageId,
    modifiedAfterCheck,
    captureForExport,
    validateExport,
    finalizeExport,
    openPanel: () => setOpen(true),
    closePanel: () => setOpen(false),
    setTargetLanguage: setTargetLanguageState,
    refreshPreflight,
    start,
    resume,
    retryFailed,
    apply,
    cancel,
    discard,
    focusIssue
  }
}
