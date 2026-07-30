import { candidateBlobMatchesHash, isCandidateEligible, type CandidateResult } from './candidate'
import { canonicalizeJson, sha256 } from './hash'
import type { TranslatedPageResponse } from './provider'
import type {
  TranslationGuarantees,
  TranslationIssue,
  TranslationJobManifest,
  TranslationPageRecord
} from './types'

const SHA256 = /^[a-f0-9]{64}$/

export interface ExpectedPageSource {
  pageId: string
  expectedRevision: string
  expectedPageIndex: number
}

export interface TranslationJobDeps {
  translatePage(pageId: string, signal: AbortSignal): Promise<TranslatedPageResponse>
  buildCandidate(pageId: string, response: TranslatedPageResponse): Promise<CandidateResult>
  persist(manifest: TranslationJobManifest): Promise<void>
  applyBatch(candidates: CandidateResult[], expectedSources: ExpectedPageSource[]): Promise<void>
  readCurrentPage(
    pageId: string
  ): Promise<{ bytes: Uint8Array; pageIndex: number; revision: string } | null>
  artifacts: {
    write(
      hash: string,
      kind: 'source.pdf' | 'candidate.pdf' | 'response.json',
      bytes: Uint8Array
    ): Promise<void>
    read(
      hash: string,
      kind: 'source.pdf' | 'candidate.pdf' | 'response.json'
    ): Promise<Uint8Array | null>
  }
}

export type PageMutationOrigin = 'chat' | 'manual' | 'form' | 'undo' | 'redo'

export interface PageMutationEvent {
  pageIds: string[]
  origin: PageMutationOrigin
}

export interface PageMutationChannel {
  emit(event: PageMutationEvent): void
  subscribe(listener: (event: PageMutationEvent) => void): () => void
}

function cloneIssue(issue: TranslationIssue): TranslationIssue {
  return { ...issue }
}

function cloneManifest(manifest: TranslationJobManifest): TranslationJobManifest {
  return {
    ...manifest,
    guarantees: { ...manifest.guarantees },
    pages: manifest.pages.map((page) => ({
      ...page,
      issues: page.issues.map(cloneIssue)
    }))
  }
}

function blockingIssue(
  pageId: string,
  code: TranslationIssue['code'],
  message: string
): TranslationIssue {
  return { pageId, code, message, severity: 'blocking' }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isAbortError(error: unknown, signal: AbortSignal): boolean {
  return (
    signal.aborted ||
    (error !== null && typeof error === 'object' && 'name' in error && error.name === 'AbortError')
  )
}

function modificationIssues(page: TranslationPageRecord): TranslationIssue[] {
  return page.issues.filter(({ code }) => code === 'modified-after-check').map(cloneIssue)
}

function canonicalResponseBytes(
  response: Pick<TranslatedPageResponse, 'replacements'>
): Uint8Array {
  return new TextEncoder().encode(canonicalizeJson({ replacements: response.replacements }))
}

function validateReplacements(value: unknown): TranslatedPageResponse['replacements'] {
  if (
    value === null ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).length !== 1 ||
    !('replacements' in value) ||
    !Array.isArray(value.replacements)
  ) {
    throw new Error('Staged translation response has an invalid schema')
  }

  return value.replacements.map((replacement) => {
    if (
      replacement === null ||
      typeof replacement !== 'object' ||
      Array.isArray(replacement) ||
      Object.keys(replacement).length !== 2 ||
      !('segment' in replacement) ||
      !('text' in replacement) ||
      !Number.isInteger(replacement.segment) ||
      replacement.segment < 0 ||
      typeof replacement.text !== 'string' ||
      replacement.text.trim().length === 0
    ) {
      throw new Error('Staged translation response contains an invalid replacement')
    }
    return { segment: replacement.segment, text: replacement.text }
  })
}

async function responseFromArtifact(
  page: TranslationPageRecord,
  bytes: Uint8Array | null
): Promise<TranslatedPageResponse | null> {
  if (!bytes || !page.requestHash || !page.responseHash) return null
  try {
    if (!SHA256.test(page.requestHash) || !SHA256.test(page.responseHash)) return null
    if ((await sha256(bytes)) !== page.responseHash) return null
    const source = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    const parsed: unknown = JSON.parse(source)
    const replacements = validateReplacements(parsed)
    const canonical = canonicalResponseBytes({ replacements })
    if (
      canonical.length !== bytes.length ||
      canonical.some((byte, index) => byte !== bytes[index])
    ) {
      return null
    }
    return {
      requestHash: page.requestHash,
      responseHash: page.responseHash,
      replacements
    }
  } catch {
    return null
  }
}

async function assertProviderResponse(response: TranslatedPageResponse): Promise<Uint8Array> {
  if (!SHA256.test(response.requestHash) || !SHA256.test(response.responseHash)) {
    throw new Error('Provider returned an invalid translation hash')
  }
  const bytes = canonicalResponseBytes(response)
  if ((await sha256(bytes)) !== response.responseHash) {
    throw new Error('Provider response hash does not attest canonical replacements')
  }
  validateReplacements(JSON.parse(new TextDecoder().decode(bytes)))
  return bytes
}

function aggregateGuarantees(
  pages: readonly TranslationPageRecord[],
  ready: boolean,
  linguistic: TranslationGuarantees['linguistic']
): TranslationGuarantees {
  const issues = pages.flatMap((page) => page.issues)
  const blocking = issues.some(
    ({ severity, code }) => severity === 'blocking' && code !== 'provider-failure'
  )
  const warning = issues.some(({ severity }) => severity === 'warning')
  return {
    pdfStructure: blocking ? 'failed' : ready ? 'passed' : 'pending',
    layout: blocking ? 'failed' : warning ? 'warning' : ready ? 'passed' : 'not-checked',
    linguistic
  }
}

async function persistTransition(
  manifest: TranslationJobManifest,
  deps: Pick<TranslationJobDeps, 'persist'>,
  onChange: (manifest: TranslationJobManifest) => void
): Promise<void> {
  const snapshot = cloneManifest(manifest)
  await deps.persist(snapshot)
  onChange(cloneManifest(snapshot))
}

async function failPage(
  manifest: TranslationJobManifest,
  pageIndex: number,
  issue: TranslationIssue,
  deps: Pick<TranslationJobDeps, 'persist'>,
  onChange: (manifest: TranslationJobManifest) => void
): Promise<void> {
  manifest.pages[pageIndex] = {
    ...manifest.pages[pageIndex],
    state: 'failed',
    issues: [...modificationIssues(manifest.pages[pageIndex]), cloneIssue(issue)]
  }
  manifest.guarantees = aggregateGuarantees(manifest.pages, false, manifest.guarantees.linguistic)
  await persistTransition(manifest, deps, onChange)
}

async function bindAndStageSources(
  manifest: TranslationJobManifest,
  deps: TranslationJobDeps,
  signal: AbortSignal,
  onChange: (manifest: TranslationJobManifest) => void
): Promise<boolean> {
  const bound = manifest.pages.every((page) => page.sourcePageIndex !== undefined)
  const unbound = manifest.pages.every((page) => page.sourcePageIndex === undefined)
  if (!bound && !unbound) {
    throw new Error('Translation page source identity is only partially bound')
  }

  const firstSnapshots = new Map<string, { bytes: Uint8Array; pageIndex: number; hash: string }>()
  if (unbound) {
    signal.throwIfAborted()
    for (const page of manifest.pages) {
      signal.throwIfAborted()
      const current = await deps.readCurrentPage(page.pageId)
      if (!current || !Number.isInteger(current.pageIndex) || current.pageIndex < 0) {
        throw new Error(`Cannot freeze current source for page ${page.pageId}`)
      }
      const bytes = Uint8Array.from(current.bytes)
      firstSnapshots.set(page.pageId, {
        bytes,
        pageIndex: current.pageIndex,
        hash: await sha256(bytes)
      })
      signal.throwIfAborted()
    }
    signal.throwIfAborted()
    manifest.pages = manifest.pages.map((page) => {
      const snapshot = firstSnapshots.get(page.pageId)
      if (!snapshot) throw new Error(`Missing source snapshot for page ${page.pageId}`)
      return {
        ...page,
        sourceHash: snapshot.hash,
        sourcePageIndex: snapshot.pageIndex
      }
    })
    manifest.state = 'running'
    signal.throwIfAborted()
    await persistTransition(manifest, deps, onChange)
  } else if (manifest.state !== 'running') {
    signal.throwIfAborted()
    manifest.state = 'running'
    signal.throwIfAborted()
    await persistTransition(manifest, deps, onChange)
  }

  for (const [index, page] of manifest.pages.entries()) {
    signal.throwIfAborted()
    let bytes = firstSnapshots.get(page.pageId)?.bytes
    if (!bytes) {
      const current = await deps.readCurrentPage(page.pageId)
      signal.throwIfAborted()
      if (
        !current ||
        current.pageIndex !== page.sourcePageIndex ||
        (await sha256(current.bytes)) !== page.sourceHash
      ) {
        await failPage(
          manifest,
          index,
          blockingIssue(
            page.pageId,
            'page-geometry',
            'Current page no longer matches the frozen source identity'
          ),
          deps,
          onChange
        )
        return false
      }
      const staged = await deps.artifacts.read(page.sourceHash, 'source.pdf')
      signal.throwIfAborted()
      if (staged && (await sha256(staged)) === page.sourceHash) {
        signal.throwIfAborted()
        continue
      }
      bytes = Uint8Array.from(current.bytes)
    }
    await deps.artifacts.write(page.sourceHash, 'source.pdf', bytes)
    signal.throwIfAborted()
  }
  return true
}

async function recoverCorruptReadyManifest(
  manifest: TranslationJobManifest,
  deps: TranslationJobDeps,
  signal: AbortSignal,
  onChange: (manifest: TranslationJobManifest) => void
): Promise<boolean> {
  if (manifest.state !== 'ready') return false
  for (let index = 0; index < manifest.pages.length; index++) {
    signal.throwIfAborted()
    const page = manifest.pages[index]
    if (!page.candidateHash || page.issues.some(({ severity }) => severity === 'blocking')) {
      throw new Error('Ready translation job requires QA before retry')
    }
    const bytes = await deps.artifacts.read(page.candidateHash, 'candidate.pdf')
    signal.throwIfAborted()
    if (bytes && (await candidateBlobMatchesHash(bytes, page.candidateHash))) {
      signal.throwIfAborted()
      continue
    }
    manifest.pages[index] = {
      ...page,
      state: 'failed',
      issues: [
        blockingIssue(
          page.pageId,
          'page-geometry',
          'Staged candidate is missing or corrupt and must be rebuilt'
        )
      ]
    }
    manifest.state = 'failed'
    manifest.guarantees = aggregateGuarantees(manifest.pages, false, manifest.guarantees.linguistic)
    signal.throwIfAborted()
    await persistTransition(manifest, deps, onChange)
    return false
  }
  return true
}

export async function runTranslationJob(
  incoming: TranslationJobManifest,
  deps: TranslationJobDeps,
  signal: AbortSignal,
  onChange: (manifest: TranslationJobManifest) => void
): Promise<TranslationJobManifest> {
  if (incoming.state === 'applied' || incoming.state === 'cancelled') {
    throw new Error(`Cannot prepare a terminal translation job in state ${incoming.state}`)
  }
  const manifest = cloneManifest(incoming)
  signal.throwIfAborted()
  if (await recoverCorruptReadyManifest(manifest, deps, signal, onChange)) {
    return cloneManifest(manifest)
  }
  if (!(await bindAndStageSources(manifest, deps, signal, onChange))) {
    manifest.state = 'failed'
    await persistTransition(manifest, deps, onChange)
    return cloneManifest(manifest)
  }

  let failed = false
  for (let index = 0; index < manifest.pages.length; index++) {
    signal.throwIfAborted()
    let page = manifest.pages[index]

    if (page.state === 'candidate-ready' && page.candidateHash) {
      const stagedCandidate = await deps.artifacts.read(page.candidateHash, 'candidate.pdf')
      if (
        stagedCandidate &&
        (await candidateBlobMatchesHash(stagedCandidate, page.candidateHash))
      ) {
        signal.throwIfAborted()
        continue
      }
    }

    let response: TranslatedPageResponse | null = null
    if (page.responseHash && page.requestHash) {
      response = await responseFromArtifact(
        page,
        await deps.artifacts.read(page.responseHash, 'response.json')
      )
      signal.throwIfAborted()
    }

    if (!response) {
      let responseBytes: Uint8Array
      try {
        signal.throwIfAborted()
        response = await deps.translatePage(page.pageId, signal)
        signal.throwIfAborted()
        responseBytes = await assertProviderResponse(response)
      } catch (error) {
        if (isAbortError(error, signal)) throw error
        await failPage(
          manifest,
          index,
          blockingIssue(
            page.pageId,
            'provider-failure',
            `Translation provider failed: ${errorMessage(error)}`
          ),
          deps,
          onChange
        )
        failed = true
        break
      }
      await deps.artifacts.write(response.responseHash, 'response.json', responseBytes)
      signal.throwIfAborted()
    }

    page = {
      ...manifest.pages[index],
      requestHash: response.requestHash,
      responseHash: response.responseHash,
      candidateHash: undefined,
      state: 'translated',
      issues: modificationIssues(manifest.pages[index])
    }
    manifest.pages[index] = page
    signal.throwIfAborted()
    await persistTransition(manifest, deps, onChange)

    let candidate: CandidateResult
    let candidateBytes: Uint8Array
    let blobMatches: boolean
    let eligible: boolean
    try {
      signal.throwIfAborted()
      candidate = await deps.buildCandidate(page.pageId, response)
      signal.throwIfAborted()
      candidateBytes = candidate.bytes
      blobMatches =
        SHA256.test(candidate.hash) &&
        (await candidateBlobMatchesHash(candidateBytes, candidate.hash))
      eligible =
        candidate.pageId === page.pageId && blobMatches && (await isCandidateEligible(candidate))
      signal.throwIfAborted()
    } catch (error) {
      if (isAbortError(error, signal)) throw error
      await failPage(
        manifest,
        index,
        blockingIssue(
          page.pageId,
          'page-geometry',
          `Candidate construction failed: ${errorMessage(error)}`
        ),
        deps,
        onChange
      )
      failed = true
      break
    }

    if (blobMatches) {
      await deps.artifacts.write(candidate.hash, 'candidate.pdf', candidateBytes)
      signal.throwIfAborted()
    }
    if (!eligible) {
      const candidateIssues = candidate.issues.some(({ severity }) => severity === 'blocking')
        ? candidate.issues.map(cloneIssue)
        : [
            ...candidate.issues.map(cloneIssue),
            blockingIssue(
              page.pageId,
              'page-geometry',
              'Candidate failed integrity or structural eligibility checks'
            )
          ]
      const issues = [...modificationIssues(page), ...candidateIssues]
      manifest.pages[index] = {
        ...page,
        candidateHash: blobMatches ? candidate.hash : undefined,
        state: 'failed',
        issues
      }
      manifest.guarantees = aggregateGuarantees(
        manifest.pages,
        false,
        manifest.guarantees.linguistic
      )
      signal.throwIfAborted()
      await persistTransition(manifest, deps, onChange)
      failed = true
      break
    }

    manifest.pages[index] = {
      ...page,
      candidateHash: candidate.hash,
      state: 'candidate-ready',
      issues: candidate.issues.map(cloneIssue)
    }
    manifest.guarantees = aggregateGuarantees(manifest.pages, false, manifest.guarantees.linguistic)
    signal.throwIfAborted()
    await persistTransition(manifest, deps, onChange)
  }

  manifest.state =
    !failed && manifest.pages.every((page) => page.state === 'candidate-ready') ? 'ready' : 'failed'
  manifest.guarantees = aggregateGuarantees(
    manifest.pages,
    manifest.state === 'ready',
    manifest.guarantees.linguistic
  )
  signal.throwIfAborted()
  await persistTransition(manifest, deps, onChange)
  return cloneManifest(manifest)
}

function candidateForApply(
  page: TranslationPageRecord,
  bytes: Uint8Array,
  linguistic: TranslationGuarantees['linguistic']
): CandidateResult {
  const hasWarning = page.issues.some(({ severity }) => severity === 'warning')
  return {
    pageId: page.pageId,
    bytes: Uint8Array.from(bytes),
    hash: page.candidateHash as string,
    guarantees: {
      pdfStructure: 'passed',
      layout: hasWarning ? 'warning' : 'passed',
      linguistic
    },
    issues: page.issues.map(cloneIssue)
  }
}

export async function applyPreparedTranslationJob(
  incoming: TranslationJobManifest,
  deps: TranslationJobDeps,
  signal: AbortSignal,
  onChange: (manifest: TranslationJobManifest) => void
): Promise<TranslationJobManifest> {
  const manifest = cloneManifest(incoming)
  if (
    manifest.state !== 'ready' ||
    manifest.guarantees.pdfStructure !== 'passed' ||
    manifest.pages.some(
      (page) =>
        page.state !== 'candidate-ready' ||
        page.sourcePageIndex === undefined ||
        !page.candidateHash ||
        page.issues.some(({ code }) => code === 'modified-after-check') ||
        page.issues.some(({ severity }) => severity === 'blocking')
    )
  ) {
    throw new Error('Translation job is not ready for atomic apply')
  }

  signal.throwIfAborted()
  const identities: Array<'source' | 'candidate' | 'both' | 'stale'> = []
  const expectedSources: ExpectedPageSource[] = []
  for (const page of manifest.pages) {
    const current = await deps.readCurrentPage(page.pageId)
    signal.throwIfAborted()
    if (!current) {
      identities.push('stale')
      continue
    }
    if (
      typeof current.revision !== 'string' ||
      current.revision.length === 0 ||
      !Number.isInteger(current.pageIndex) ||
      current.pageIndex < 0
    ) {
      identities.push('stale')
      continue
    }
    const hash = await sha256(current.bytes)
    signal.throwIfAborted()
    expectedSources.push({
      pageId: page.pageId,
      expectedRevision: current.revision,
      expectedPageIndex: current.pageIndex
    })
    const isSource = hash === page.sourceHash && current.pageIndex === page.sourcePageIndex
    const isCandidate = hash === page.candidateHash && current.pageIndex === 0
    if (isSource && isCandidate) {
      identities.push('both')
    } else if (isSource) {
      identities.push('source')
    } else if (isCandidate) {
      identities.push('candidate')
    } else {
      identities.push('stale')
    }
  }

  if (identities.some((identity) => identity === 'stale')) {
    throw new Error('Current page source is stale and does not match frozen identity')
  }
  const hasSource = identities.some((identity) => identity === 'source')
  const hasCandidate = identities.some((identity) => identity === 'candidate')
  if (hasSource && hasCandidate) {
    throw new Error('Current pages contain a mixed source and candidate state')
  }

  signal.throwIfAborted()
  // A page whose source and candidate hashes are identical is a no-op. It can
  // accompany either homogeneous state without creating a false mixed result.
  if (hasSource) {
    const candidates: CandidateResult[] = []
    for (const page of manifest.pages) {
      const bytes = await deps.artifacts.read(page.candidateHash as string, 'candidate.pdf')
      signal.throwIfAborted()
      if (!bytes || !(await candidateBlobMatchesHash(bytes, page.candidateHash as string))) {
        throw new Error(`Staged candidate is missing or corrupt for page ${page.pageId}`)
      }
      signal.throwIfAborted()
      candidates.push(candidateForApply(page, bytes, manifest.guarantees.linguistic))
    }
    signal.throwIfAborted()
    await deps.applyBatch(candidates, expectedSources)
  }

  manifest.state = 'applied'
  manifest.pages = manifest.pages.map((page) => ({ ...page, state: 'accepted' }))
  await deps.persist(cloneManifest(manifest))
  onChange(cloneManifest(manifest))
  return cloneManifest(manifest)
}

export async function cancelTranslationJob(
  incoming: TranslationJobManifest,
  deps: Pick<TranslationJobDeps, 'persist'>,
  onChange: (manifest: TranslationJobManifest) => void
): Promise<TranslationJobManifest> {
  const manifest = cloneManifest(incoming)
  manifest.state = 'cancelled'
  await deps.persist(cloneManifest(manifest))
  onChange(cloneManifest(manifest))
  return cloneManifest(manifest)
}

export function invalidateTranslationManifestForPages(
  incoming: TranslationJobManifest,
  pageIds: readonly string[]
): TranslationJobManifest {
  const manifest = cloneManifest(incoming)
  if (manifest.state === 'applied' || manifest.state === 'cancelled') return manifest
  const affected = new Set(pageIds)
  let invalidated = false
  manifest.pages = manifest.pages.map((page) => {
    if (!affected.has(page.pageId) || !page.candidateHash) return page
    invalidated = true
    const issues = page.issues.some(({ code }) => code === 'modified-after-check')
      ? page.issues
      : [
          ...page.issues,
          {
            code: 'modified-after-check' as const,
            severity: 'blocking' as const,
            pageId: page.pageId,
            message: 'Page content changed after structural translation checks'
          }
        ]
    return {
      ...page,
      candidateHash: undefined,
      state: 'failed',
      issues
    }
  })
  if (invalidated) {
    manifest.guarantees.pdfStructure = 'not-checked'
    if (manifest.state === 'ready' || manifest.state === 'running') {
      manifest.state = 'failed'
    }
  }
  return manifest
}

export function createPageMutationChannel(): PageMutationChannel {
  const listeners = new Set<(event: PageMutationEvent) => void>()
  return {
    emit(event) {
      const pageIds = [...new Set(event.pageIds)]
      if (pageIds.length === 0) return
      for (const listener of [...listeners]) {
        const listenerPageIds = Object.freeze([...pageIds]) as unknown as string[]
        const snapshot = Object.freeze({ ...event, pageIds: listenerPageIds })
        listener(snapshot)
      }
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }
  }
}
