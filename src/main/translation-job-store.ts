import { randomUUID } from 'node:crypto'
import { chmod, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type {
  CheckState,
  TranslationIssue,
  TranslationJobManifest,
  TranslationPageRecord
} from '../renderer/src/translation/types'

export type TranslationArtifactKind = 'source.pdf' | 'candidate.pdf' | 'response.json'

export interface TranslationJobStore {
  writeManifest(manifest: TranslationJobManifest): Promise<void>
  readManifest(jobId: string): Promise<TranslationJobManifest | null>
  writeArtifact(
    jobId: string,
    hash: string,
    bytes: Uint8Array,
    kind?: TranslationArtifactKind
  ): Promise<void>
  readArtifact(
    jobId: string,
    hash: string,
    kind?: TranslationArtifactKind
  ): Promise<Uint8Array | null>
  listRecoverable(): Promise<TranslationJobManifest[]>
  delete(jobId: string): Promise<void>
  purgeExpired(): Promise<number | null>
}

const IDENTIFIER = /^[a-f0-9-]{16,64}$/
const ARTIFACT_KINDS = new Set<TranslationArtifactKind>([
  'source.pdf',
  'candidate.pdf',
  'response.json'
])
const RECOVERABLE_STATES = new Set<TranslationJobManifest['state']>([
  'preflight',
  'running',
  'ready',
  'failed'
])
const TERMINAL_STATES = new Set<TranslationJobManifest['state']>(['applied', 'cancelled'])
const JOB_STATES = new Set<TranslationJobManifest['state']>([
  ...RECOVERABLE_STATES,
  ...TERMINAL_STATES
])
const CHECK_STATES = new Set<CheckState>(['pending', 'passed', 'warning', 'failed', 'not-checked'])
const PAGE_STATES = new Set<TranslationPageRecord['state']>([
  'pending',
  'translated',
  'candidate-ready',
  'failed',
  'accepted'
])
const JOB_TRANSITIONS: Record<
  TranslationJobManifest['state'],
  ReadonlySet<TranslationJobManifest['state']>
> = {
  preflight: new Set(['preflight', 'running', 'cancelled']),
  running: new Set(['running', 'ready', 'failed', 'cancelled']),
  ready: new Set(['ready', 'failed', 'applied', 'cancelled']),
  failed: new Set(['failed', 'running', 'cancelled']),
  applied: new Set(['applied']),
  cancelled: new Set(['cancelled'])
}
const PAGE_TRANSITIONS: Record<
  TranslationPageRecord['state'],
  ReadonlySet<TranslationPageRecord['state']>
> = {
  pending: new Set(['pending', 'translated', 'failed']),
  translated: new Set(['translated', 'candidate-ready', 'failed']),
  'candidate-ready': new Set(['candidate-ready', 'failed', 'accepted']),
  failed: new Set(['failed', 'pending', 'translated']),
  accepted: new Set(['accepted'])
}
const ISSUE_CODES = new Set<TranslationIssue['code']>([
  'unsupported-page',
  'missing-token',
  'unknown-segment',
  'page-geometry',
  'font-fit',
  'possible-overlap',
  'possible-artwork-drift',
  'modified-after-check',
  'local-staging-failure',
  'provider-failure'
])
const ONE_DAY_MS = 24 * 60 * 60 * 1000

function assertIdentifier(value: unknown, label: 'job identifier' | 'artifact hash'): string {
  if (typeof value !== 'string' || !IDENTIFIER.test(value)) {
    throw new Error(`invalid translation ${label}`)
  }
  return value
}

function assertArtifactKind(value: unknown): TranslationArtifactKind {
  if (typeof value !== 'string' || !ARTIFACT_KINDS.has(value as TranslationArtifactKind)) {
    throw new Error('invalid translation artifact kind')
  }
  return value as TranslationArtifactKind
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  const keys = Object.keys(value)
  return keys.length <= allowed.length && keys.every((key) => allowed.includes(key))
}

function isIsoDate(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value
  )
}

function isHash(value: unknown): value is string {
  return typeof value === 'string' && IDENTIFIER.test(value)
}

function isIssue(value: unknown): value is TranslationIssue {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, ['code', 'severity', 'pageId', 'message']) &&
    ISSUE_CODES.has(value.code as TranslationIssue['code']) &&
    (value.severity === 'blocking' || value.severity === 'warning') &&
    typeof value.pageId === 'string' &&
    typeof value.message === 'string'
  )
}

function isPage(value: unknown): value is TranslationPageRecord {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, [
      'pageId',
      'sourceHash',
      'sourcePageIndex',
      'requestHash',
      'responseHash',
      'candidateHash',
      'state',
      'issues'
    ]) &&
    typeof value.pageId === 'string' &&
    isHash(value.sourceHash) &&
    (value.sourcePageIndex === undefined ||
      (typeof value.sourcePageIndex === 'number' &&
        Number.isInteger(value.sourcePageIndex) &&
        value.sourcePageIndex >= 0)) &&
    (value.requestHash === undefined || isHash(value.requestHash)) &&
    (value.responseHash === undefined || isHash(value.responseHash)) &&
    (value.candidateHash === undefined || isHash(value.candidateHash)) &&
    PAGE_STATES.has(value.state as TranslationPageRecord['state']) &&
    Array.isArray(value.issues) &&
    value.issues.every(isIssue)
  )
}

function assertManifest(value: unknown): asserts value is TranslationJobManifest {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, [
      'schema',
      'jobId',
      'createdAt',
      'expiresAt',
      'sourceHash',
      'targetLanguage',
      'provider',
      'model',
      'state',
      'guarantees',
      'pages',
      'exportHash'
    ]) ||
    value.schema !== 1
  ) {
    throw new Error('invalid translation job manifest')
  }

  assertIdentifier(value.jobId, 'job identifier')
  const guarantees = value.guarantees
  if (
    !isIsoDate(value.createdAt) ||
    !isIsoDate(value.expiresAt) ||
    !isHash(value.sourceHash) ||
    typeof value.targetLanguage !== 'string' ||
    typeof value.provider !== 'string' ||
    typeof value.model !== 'string' ||
    !JOB_STATES.has(value.state as TranslationJobManifest['state']) ||
    !isRecord(guarantees) ||
    !hasOnlyKeys(guarantees, ['pdfStructure', 'layout', 'linguistic']) ||
    !CHECK_STATES.has(guarantees.pdfStructure as CheckState) ||
    !CHECK_STATES.has(guarantees.layout as CheckState) ||
    (guarantees.linguistic !== 'not-reviewed' && guarantees.linguistic !== 'human-reviewed') ||
    !Array.isArray(value.pages) ||
    !value.pages.every(isPage) ||
    new Set(value.pages.map((page) => page.pageId)).size !== value.pages.length ||
    !(
      value.pages.every((page) => page.sourcePageIndex === undefined) ||
      value.pages.every((page) => page.sourcePageIndex !== undefined)
    ) ||
    (value.exportHash !== undefined && !isHash(value.exportHash))
  ) {
    throw new Error('invalid translation job manifest')
  }

  assertCoherentManifest(value as unknown as TranslationJobManifest)
}

function hasBlockingIssue(page: TranslationPageRecord): boolean {
  return page.issues.some(({ severity }) => severity === 'blocking')
}

function assertCoherentManifest(manifest: TranslationJobManifest): void {
  if (
    manifest.pages.some((page) =>
      page.issues.some(
        (issue) =>
          issue.pageId !== page.pageId ||
          (issue.code === 'modified-after-check' && issue.severity !== 'blocking')
      )
    )
  ) {
    throw new Error('incoherent translation page issues')
  }

  for (const page of manifest.pages) {
    if (
      page.state === 'translated' &&
      (!page.requestHash || !page.responseHash || page.candidateHash)
    ) {
      throw new Error('incoherent translated page state')
    }
    if (
      page.state === 'candidate-ready' &&
      (!page.requestHash || !page.responseHash || !page.candidateHash)
    ) {
      throw new Error('incoherent candidate-ready page state')
    }
    if (page.state === 'failed' && !hasBlockingIssue(page)) {
      throw new Error('incoherent failed page state')
    }
    if (page.state === 'accepted' && (!page.candidateHash || hasBlockingIssue(page))) {
      throw new Error('incoherent accepted page state')
    }
  }

  if (manifest.state === 'preflight' && manifest.pages.some((page) => page.state !== 'pending')) {
    throw new Error('incoherent preflight translation job')
  }
  if (manifest.state === 'running' && manifest.pages.some((page) => page.state === 'accepted')) {
    throw new Error('incoherent running translation job')
  }
  if (
    manifest.state === 'ready' &&
    (manifest.pages.length === 0 ||
      manifest.guarantees.pdfStructure !== 'passed' ||
      manifest.pages.some((page) => page.state !== 'candidate-ready' || hasBlockingIssue(page)))
  ) {
    throw new Error(
      'incoherent ready translation job requires candidate-ready pages and passed structure'
    )
  }
  if (manifest.state === 'failed' && !manifest.pages.some(hasBlockingIssue)) {
    throw new Error('incoherent failed translation job requires a blocking issue')
  }
  if (
    manifest.state === 'applied' &&
    (manifest.pages.length === 0 ||
      manifest.guarantees.pdfStructure !== 'passed' ||
      manifest.pages.some(
        (page) => page.state !== 'accepted' || !page.candidateHash || hasBlockingIssue(page)
      ))
  ) {
    throw new Error('incoherent applied translation job requires accepted non-blocking pages')
  }
}

function isMissingFile(error: unknown): boolean {
  return isRecord(error) && error.code === 'ENOENT'
}

export function createTranslationJobStore(
  root: string,
  now: () => Date = () => new Date()
): TranslationJobStore {
  const jobQueues = new Map<string, Promise<void>>()

  function serialize<T>(jobId: string, operation: () => Promise<T>): Promise<T> {
    const validatedJobId = assertIdentifier(jobId, 'job identifier')
    const previous = jobQueues.get(validatedJobId) ?? Promise.resolve()
    const result = previous.catch(() => undefined).then(operation)
    const tail = result.then(
      () => undefined,
      () => undefined
    )
    jobQueues.set(validatedJobId, tail)
    return result.finally(() => {
      if (jobQueues.get(validatedJobId) === tail) {
        jobQueues.delete(validatedJobId)
      }
    })
  }

  async function ensurePrivateDirectory(directory: string): Promise<void> {
    await mkdir(directory, { recursive: true, mode: 0o700 })
    await chmod(directory, 0o700)
  }

  async function ensureRoot(): Promise<void> {
    await ensurePrivateDirectory(root)
  }

  function jobDirectory(jobId: string): string {
    return join(root, assertIdentifier(jobId, 'job identifier'))
  }

  function manifestPath(jobId: string): string {
    return join(jobDirectory(jobId), 'manifest.json')
  }

  function artifactPath(
    jobId: string,
    hash: string,
    kind: TranslationArtifactKind = 'candidate.pdf'
  ): string {
    return join(
      jobDirectory(jobId),
      `${assertIdentifier(hash, 'artifact hash')}.${assertArtifactKind(kind)}`
    )
  }

  async function atomicWrite(path: string, bytes: Uint8Array): Promise<void> {
    const tempPath = `${path}.${randomUUID()}.tmp`
    try {
      await writeFile(tempPath, bytes, { mode: 0o600, flag: 'wx' })
      await rename(tempPath, path)
    } finally {
      await rm(tempPath, { force: true })
    }
  }

  async function removeArtifacts(jobId: string): Promise<void> {
    const directory = jobDirectory(jobId)
    let entries
    try {
      entries = await readdir(directory, { withFileTypes: true })
    } catch (error) {
      if (isMissingFile(error)) return
      throw error
    }
    await Promise.all(
      entries
        .filter((entry) => entry.name !== 'manifest.json')
        .map((entry) => rm(join(directory, entry.name), { recursive: true, force: true }))
    )
  }

  async function readManifestFile(jobId: string): Promise<TranslationJobManifest | null> {
    let bytes
    try {
      bytes = await readFile(manifestPath(jobId))
    } catch (error) {
      if (isMissingFile(error)) return null
      throw error
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(bytes.toString('utf8'))
    } catch {
      throw new Error('invalid translation job manifest')
    }
    assertManifest(parsed)
    return parsed
  }

  async function deleteJobFiles(jobId: string): Promise<void> {
    await rm(jobDirectory(jobId), { recursive: true, force: true })
  }

  function isExpired(manifest: TranslationJobManifest, currentTime: Date): boolean {
    return currentTime.getTime() >= Date.parse(manifest.createdAt) + ONE_DAY_MS
  }

  function hasInvalidRetention(manifest: TranslationJobManifest, currentTime: Date): boolean {
    return (
      Date.parse(manifest.createdAt) > currentTime.getTime() ||
      Date.parse(manifest.expiresAt) !== Date.parse(manifest.createdAt) + ONE_DAY_MS
    )
  }

  function assertInitialRetention(manifest: TranslationJobManifest, currentTime: Date): void {
    const createdAt = Date.parse(manifest.createdAt)
    if (createdAt > currentTime.getTime()) {
      throw new Error('translation job creation date cannot be in the future')
    }
    if (Date.parse(manifest.expiresAt) !== createdAt + ONE_DAY_MS) {
      throw new Error('translation job retention deadline must be exactly 24 hours')
    }
    if (isExpired(manifest, currentTime)) {
      throw new Error('translation job has expired')
    }
  }

  function assertImmutableIdentity(
    existing: TranslationJobManifest,
    replacement: TranslationJobManifest
  ): void {
    if (
      replacement.jobId !== existing.jobId ||
      replacement.createdAt !== existing.createdAt ||
      replacement.expiresAt !== existing.expiresAt ||
      replacement.sourceHash !== existing.sourceHash
    ) {
      throw new Error('immutable translation job identity cannot be changed')
    }

    if (
      replacement.pages.length !== existing.pages.length ||
      replacement.pages.some((page, index) => page.pageId !== existing.pages[index].pageId)
    ) {
      throw new Error('immutable translation page identity cannot be changed')
    }

    const existingIsBound = existing.pages.every((page) => page.sourcePageIndex !== undefined)
    const replacementIsBound = replacement.pages.every((page) => page.sourcePageIndex !== undefined)
    if (existingIsBound) {
      if (
        !replacementIsBound ||
        replacement.pages.some(
          (page, index) =>
            page.sourceHash !== existing.pages[index].sourceHash ||
            page.sourcePageIndex !== existing.pages[index].sourcePageIndex
        )
      ) {
        throw new Error('immutable translation page identity cannot be changed')
      }
      return
    }

    if (replacementIsBound) {
      if (existing.state !== 'preflight') {
        throw new Error('translation page identity may only bind from preflight')
      }
      return
    }

    if (
      replacement.pages.some((page, index) => page.sourceHash !== existing.pages[index].sourceHash)
    ) {
      throw new Error('immutable translation page identity cannot be changed')
    }
  }

  function assertStateTransition(
    existing: TranslationJobManifest,
    replacement: TranslationJobManifest
  ): void {
    if (!JOB_TRANSITIONS[existing.state].has(replacement.state)) {
      throw new Error(
        `invalid translation job transition ${existing.state} -> ${replacement.state}`
      )
    }
    for (const [index, page] of replacement.pages.entries()) {
      const previous = existing.pages[index]
      if (!PAGE_TRANSITIONS[previous.state].has(page.state)) {
        throw new Error(`invalid translation page transition ${previous.state} -> ${page.state}`)
      }
    }
  }

  async function readManifestLocked(jobId: string): Promise<TranslationJobManifest | null> {
    const manifest = await readManifestFile(jobId)
    if (!manifest) return null
    const currentTime = now()
    if (
      hasInvalidRetention(manifest, currentTime) ||
      isExpired(manifest, currentTime) ||
      manifest.exportHash
    ) {
      await deleteJobFiles(jobId)
      return null
    }
    if (TERMINAL_STATES.has(manifest.state)) {
      await removeArtifacts(jobId)
    }
    return manifest
  }

  async function readArtifactFile(
    jobId: string,
    hash: string,
    kind: TranslationArtifactKind
  ): Promise<Uint8Array | null> {
    let bytes
    try {
      bytes = await readFile(artifactPath(jobId, hash, kind))
    } catch (error) {
      if (isMissingFile(error)) return null
      throw error
    }
    return Uint8Array.from(bytes)
  }

  async function readManifest(jobId: string): Promise<TranslationJobManifest | null> {
    return serialize(jobId, () => readManifestLocked(jobId))
  }

  async function writeManifest(manifest: TranslationJobManifest): Promise<void> {
    assertManifest(manifest)
    return serialize(manifest.jobId, async () => {
      await ensureRoot()
      const currentTime = now()
      const existing = await readManifestFile(manifest.jobId)
      if (existing) {
        assertImmutableIdentity(existing, manifest)
        assertStateTransition(existing, manifest)
        if (hasInvalidRetention(existing, currentTime)) {
          await deleteJobFiles(manifest.jobId)
          throw new Error('translation job has invalid retention metadata')
        }
        if (isExpired(existing, currentTime)) {
          await deleteJobFiles(manifest.jobId)
          throw new Error('translation job has expired')
        }
        if (
          TERMINAL_STATES.has(existing.state) &&
          (existing.state !== 'applied' ||
            manifest.state !== 'applied' ||
            existing.exportHash !== undefined ||
            manifest.exportHash === undefined)
        ) {
          throw new Error('terminal translation job cannot be changed')
        }
      } else {
        assertInitialRetention(manifest, currentTime)
      }

      await ensurePrivateDirectory(jobDirectory(manifest.jobId))
      if (TERMINAL_STATES.has(manifest.state)) {
        // The per-job queue blocks new artifact writes. Delete sensitive artifacts
        // before publishing the terminal manifest so a crash can leave an active
        // manifest with missing staging, never a terminal manifest with staging.
        await removeArtifacts(manifest.jobId)
      }
      await atomicWrite(
        manifestPath(manifest.jobId),
        new TextEncoder().encode(JSON.stringify(manifest))
      )
      if (manifest.exportHash) {
        await deleteJobFiles(manifest.jobId)
      }
    })
  }

  async function writeArtifact(
    jobId: string,
    hash: string,
    bytes: Uint8Array,
    kind: TranslationArtifactKind = 'candidate.pdf'
  ): Promise<void> {
    if (!(bytes instanceof Uint8Array)) {
      throw new Error('invalid translation artifact payload')
    }
    assertIdentifier(hash, 'artifact hash')
    assertArtifactKind(kind)
    return serialize(jobId, async () => {
      await ensureRoot()
      const manifest = await readManifestFile(jobId)
      if (!manifest || TERMINAL_STATES.has(manifest.state) || manifest.exportHash) {
        throw new Error('translation job is not accepting artifacts')
      }
      const currentTime = now()
      if (hasInvalidRetention(manifest, currentTime) || isExpired(manifest, currentTime)) {
        await deleteJobFiles(jobId)
        throw new Error('translation job has expired')
      }
      await atomicWrite(artifactPath(jobId, hash, kind), bytes)
    })
  }

  async function readArtifact(
    jobId: string,
    hash: string,
    kind: TranslationArtifactKind = 'candidate.pdf'
  ): Promise<Uint8Array | null> {
    assertIdentifier(hash, 'artifact hash')
    assertArtifactKind(kind)
    return serialize(jobId, async () => {
      const manifest = await readManifestLocked(jobId)
      if (!manifest || TERMINAL_STATES.has(manifest.state)) return null
      return readArtifactFile(jobId, hash, kind)
    })
  }

  async function deleteJob(jobId: string): Promise<void> {
    return serialize(jobId, () => deleteJobFiles(jobId))
  }

  async function jobIds(): Promise<string[]> {
    await ensureRoot()
    const entries = await readdir(root, { withFileTypes: true })
    return entries
      .filter((entry) => entry.isDirectory() && IDENTIFIER.test(entry.name))
      .map((entry) => entry.name)
      .sort()
  }

  async function purgeExpired(): Promise<number | null> {
    let nextExpiryAt: number | null = null
    for (const jobId of await jobIds()) {
      await serialize(jobId, async () => {
        let manifest
        try {
          manifest = await readManifestFile(jobId)
        } catch {
          await deleteJobFiles(jobId)
          return
        }
        if (!manifest) {
          await deleteJobFiles(jobId)
          return
        }

        const currentTime = now()
        if (
          hasInvalidRetention(manifest, currentTime) ||
          isExpired(manifest, currentTime) ||
          manifest.exportHash
        ) {
          await deleteJobFiles(jobId)
        } else {
          const expiresAt = Date.parse(manifest.expiresAt)
          nextExpiryAt = nextExpiryAt === null ? expiresAt : Math.min(nextExpiryAt, expiresAt)
          if (TERMINAL_STATES.has(manifest.state)) {
            await removeArtifacts(jobId)
          }
        }
      })
    }
    return nextExpiryAt
  }

  async function listRecoverable(): Promise<TranslationJobManifest[]> {
    await purgeExpired()
    const manifests = await Promise.all(
      (await jobIds()).map((jobId) => serialize(jobId, () => readManifestLocked(jobId)))
    )
    return manifests
      .filter(
        (manifest): manifest is TranslationJobManifest =>
          manifest !== null && RECOVERABLE_STATES.has(manifest.state)
      )
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt))
  }

  return {
    writeManifest,
    readManifest,
    writeArtifact,
    readArtifact,
    listRecoverable,
    delete: deleteJob,
    purgeExpired
  }
}
