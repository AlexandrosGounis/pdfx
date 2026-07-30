# Reliable Translation Jobs Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development
> (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use
> checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace whole-document translation through an incremental chat loop with a resumable,
atomic workflow that proves PDF structural integrity without claiming that linguistic quality has
been human-reviewed.

**Architecture:** A headless job runner prepares immutable page candidates in local staging,
validates deterministic invariants, and swaps the visible document only after the entire accepted
batch passes. A durable manifest and content hashes support restart recovery and bind every report
to the exact page sources and exported bytes. The existing chat remains available for ad-hoc
edits, but any later mutation invalidates the structural-check status for that page.

**Tech Stack:** Electron 38, React 19, TypeScript 5.9, AI SDK 7 `generateObject`, Zod 4, pdf.js
5.7, pdf-lib 1.17, Node test runner, existing PDFx translation/redaction pipeline.

## Global Constraints

- Call the feature **Reliable Translation**, not **Verified Translation**.
- UI guarantees must be separate: `PDF structure passed`, `layout review advised`, and
  `linguistic review not performed`.
- The first supported envelope is text-native, unencrypted PDFs whose text segments can be
  extracted. OCR pages are classified before provider calls and require a separate future plan.
- Translation candidates stay outside the visible collection until an explicit atomic apply.
- Network retries must never repeat a local mutation.
- The job store is local-only and permission-restricted. Apply or cancel deletes all source,
  candidate, and provider-response artifacts immediately; a lightweight manifest may remain until
  export provenance is recorded, for at most 24 hours.
- Raster comparison is advisory until corpus measurements justify a blocking threshold.
- Every new failure class adds a failing-then-passing regression test and updates
  `docs/translation-regression-policy.md`.
- Before completion run `yarn test`, `yarn typecheck`, and `yarn build`, then render and inspect
  every page of a real translated fixture.

## Contrarian Review Incorporated

The initial proposal received a **Needs rework** verdict. This plan incorporates the material
objections:

- “Verified Translation” was replaced by explicit structural, layout, and linguistic guarantees.
- Per-page commit was replaced by immutable staging and one atomic batch apply.
- In-memory recovery was replaced by a durable, expiring manifest and content-addressed artifacts.
- The regression corpus moved to Task 1 so it calibrates QA architecture.
- Raster comparison is advisory until measured; deterministic structural failures are blocking.
- Text-native preflight prevents unsupported scans from failing after provider calls have begun.
- OCR pages are classified for an honest preflight but cannot enter a translation job in this
  MVP.
- Any later page mutation invalidates the report unless QA is rerun.
- Export reports are bound to the exact exported byte hash.

## File Structure

- `src/renderer/src/translation/types.ts`: durable domain contracts and guarantee labels.
- `src/renderer/src/translation/hash.ts`: SHA-256 helpers for sources, requests, candidates, and
  exports.
- `src/renderer/src/translation/preflight.ts`: supported-page classification and frozen document
  plan.
- `src/renderer/src/translation/critical-tokens.ts`: deterministic preservation of numbers, URLs,
  symbols, and citation markers.
- `src/renderer/src/translation/provider.ts`: structured page translation, job glossary, response
  cache, and retry classification.
- `src/renderer/src/translation/candidate.ts`: candidate rewrite and deterministic QA without
  visible mutation.
- `src/renderer/src/translation/job.ts`: pure job state machine and atomic apply contract.
- `src/renderer/src/translation/job-store-client.ts`: renderer wrapper around durable job IPC.
- `src/main/translation-job-store.ts`: permission-restricted manifest and artifact storage.
- `src/renderer/src/app/useTranslationJob.ts`: React lifecycle, recovery, and provenance
  invalidation.
- `src/renderer/src/components/translation/TranslationPanel.tsx`: progress, guarantees, issues,
  apply, cancel, and recovery UI.
- `tests/helpers/translation-fixtures.mjs`: minimal synthetic PDFs for every known failure class.
- `tests/translation-*.test.mjs`: corpus, preflight, provider, candidate, job, and recovery tests.

---

### Task 1: Turn the known failures into a headless regression corpus

**Files:**

- Create: `tests/helpers/translation-fixtures.mjs`
- Create: `tests/translation-regression-corpus.test.mjs`
- Modify: `docs/translation-regression-policy.md`

**Interfaces:**

- Produces: `buildTranslationFixture(caseName): Promise<Uint8Array>`
- Produces: corpus cases for multi-run reflow, accents, superscript citations, Form XObject
  artwork, original colours, and second-pass editability.

- [ ] **Step 1: Add a corpus test that fails because the helper does not exist**

```js
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildTranslationFixture } from './helpers/translation-fixtures.mjs'

test('the regression corpus names every known translation failure class', async () => {
  const names = [
    'multi-run-reflow',
    'accent-fallback',
    'superscript-citation',
    'form-artwork',
    'source-colour',
    'second-pass-editability'
  ]
  for (const name of names) {
    const bytes = await buildTranslationFixture(name)
    assert.ok(bytes.length > 100, `${name} should produce a PDF`)
  }
})
```

- [ ] **Step 2: Run the focused test and verify the red state**

Run: `node --test tests/translation-regression-corpus.test.mjs`  
Expected: FAIL with `Cannot find module './helpers/translation-fixtures.mjs'`.

- [ ] **Step 3: Build fixtures from pdf-lib primitives**

Implement `buildTranslationFixture` as a switch over the six literal case names. Reuse
`@pdf-lib/fontkit`, `resources/pdf/DejaVuSans.ttf`, and Form XObjects from
`tests/redact-form.test.mjs`; every fixture must be generated in memory and contain no customer
document content.

```js
export async function buildTranslationFixture(name) {
  const builders = {
    'multi-run-reflow': buildMultiRun,
    'accent-fallback': buildAccentFallback,
    'superscript-citation': buildSuperscriptCitation,
    'form-artwork': buildFormArtwork,
    'source-colour': buildSourceColour,
    'second-pass-editability': buildSecondPass
  }
  const build = builders[name]
  if (!build) throw new Error(`Unknown translation fixture: ${name}`)
  return build()
}
```

- [ ] **Step 4: Reuse the corpus from the existing focused regression tests**

Refactor shared fixture construction out of `tests/redact-form.test.mjs`,
`tests/translate-fonts.test.mjs`, and `tests/translate-superscript.test.mjs` without weakening
their assertions. Keep geometry assertions in the focused files; the corpus test proves that each
class is reproducible headlessly.

- [ ] **Step 5: Record the corpus as the first gate**

Add to `docs/translation-regression-policy.md`: architecture and QA thresholds must be calibrated
against failing and corrected corpus outputs before becoming blocking.

- [ ] **Step 6: Verify and commit**

Run: `yarn test`  
Expected: all existing tests plus the corpus test pass.

```bash
git add tests/helpers/translation-fixtures.mjs tests/translation-regression-corpus.test.mjs \
  tests/redact-form.test.mjs tests/translate-fonts.test.mjs \
  tests/translate-superscript.test.mjs docs/translation-regression-policy.md
git commit -m "test(translate): establish regression corpus"
```

---

### Task 2: Define guarantee labels, hashes, and the durable job manifest

**Files:**

- Create: `src/renderer/src/translation/types.ts`
- Create: `src/renderer/src/translation/hash.ts`
- Create: `tests/translation-manifest.test.mjs`

**Interfaces:**

- Produces: `TranslationJobManifest`, `TranslationPageRecord`, `TranslationIssue`,
  `TranslationGuarantees`
- Produces: `sha256(bytes: Uint8Array | string): Promise<string>`
- Consumes later: all job, QA, UI, persistence, and export tasks.

- [ ] **Step 1: Write the manifest round-trip test**

```js
test('a job manifest separates structural checks from linguistic review', async () => {
  const manifest = makeManifest({
    sourceHash: 'source-sha256',
    targetLanguage: 'fr',
    pageIds: ['page-1'],
    provider: 'mock',
    model: 'mock',
    now: new Date('2026-07-30T09:00:00Z')
  })
  assert.deepEqual(manifest.guarantees, {
    pdfStructure: 'pending',
    layout: 'not-checked',
    linguistic: 'not-reviewed'
  })
  assert.equal(manifest.pages[0].state, 'pending')
  assert.equal(manifest.schema, 1)
})
```

- [ ] **Step 2: Run the focused test**

Run: `node --test tests/translation-manifest.test.mjs`  
Expected: FAIL because `translation/types.ts` does not exist.

- [ ] **Step 3: Add exact contracts**

```ts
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

export function makeManifest(input: MakeManifestInput): TranslationJobManifest
```

`makeManifest` assigns a UUID when `jobId` is omitted, sets `expiresAt` exactly 24 hours after
`now`, and creates one pending page record per `pageId`.

- [ ] **Step 4: Add stable SHA-256 helpers**

Use `crypto.subtle.digest('SHA-256', bytes)` in the renderer. Canonicalize request JSON by sorting
object keys before hashing so the same page plan produces the same request hash.

- [ ] **Step 5: Verify and commit**

Run: `node --test tests/translation-manifest.test.mjs && yarn typecheck`

```bash
git add src/renderer/src/translation/types.ts src/renderer/src/translation/hash.ts \
  tests/translation-manifest.test.mjs
git commit -m "feat(translate): define durable job contracts"
```

---

### Task 3: Add local durable staging with bounded retention

**Files:**

- Create: `src/main/translation-job-store.ts`
- Modify: `src/main/register-ipc.ts`
- Modify: `src/preload/index.ts`
- Modify: `src/preload/index.d.ts`
- Create: `src/renderer/src/translation/job-store-client.ts`
- Create: `tests/translation-job-store.test.mjs`

**Interfaces:**

- Produces main-process IPC:
  - `translation-job:write-manifest`
  - `translation-job:read-manifest`
  - `translation-job:write-artifact`
  - `translation-job:read-artifact`
  - `translation-job:list-recoverable`
  - `translation-job:delete`
- Artifacts are addressed as `<jobId>/<sha256>.<kind>` where `kind` is one of `source.pdf`,
  `candidate.pdf`, or `response.json`; manifests are `<jobId>/manifest.json`.

- [ ] **Step 1: Write a store test using a temporary root**

```js
test('the job store survives recreation and purges expired jobs', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pdfx-job-store-'))
  const activeManifest = makeManifest({
    jobId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    sourceHash: 'a'.repeat(64),
    targetLanguage: 'fr',
    pageIds: ['page-1'],
    provider: 'mock',
    model: 'mock',
    now: new Date('2026-07-30T09:00:00Z')
  })
  const candidateBytes = new Uint8Array([37, 80, 68, 70, 45, 49, 46, 55])
  const candidateHash = 'b'.repeat(64)
  const first = createTranslationJobStore(root, () => new Date('2026-07-30T09:00:00Z'))
  await first.writeManifest(activeManifest)
  await first.writeArtifact(activeManifest.jobId, candidateHash, candidateBytes)

  const second = createTranslationJobStore(root, () => new Date('2026-07-30T09:01:00Z'))
  assert.equal((await second.readManifest(activeManifest.jobId)).jobId, activeManifest.jobId)
  assert.deepEqual(await second.readArtifact(activeManifest.jobId, candidateHash), candidateBytes)

  await second.purgeExpired()
  assert.equal((await second.listRecoverable()).length, 1)
})
```

- [ ] **Step 2: Run the test and verify failure**

Run: `node --test tests/translation-job-store.test.mjs`  
Expected: FAIL because `createTranslationJobStore` is undefined.

- [ ] **Step 3: Implement permission-restricted local storage**

Create the root under `app.getPath('userData')/translation-jobs`. Use `mkdir(..., { mode: 0o700,
recursive: true })`, write to a sibling `.tmp` file with mode `0o600`, then `rename` atomically.
Reject job IDs and hashes that do not match `/^[a-f0-9-]{16,64}$/`.

- [ ] **Step 4: Enforce retention and cleanup**

Incomplete jobs expire 24 hours after `createdAt`. Apply or cancel immediately deletes every
source, candidate, and provider-response artifact. After apply, retain only the lightweight
manifest until a successful export records `exportHash`, then delete it; if no export occurs, the
manifest expires 24 hours after `createdAt`. Never persist raster QA images or crop pixels. The
MVP persists only the `TranslationIssue` summary supported by the manifest; scalar raster metrics
and normalized crop coordinates remain job-local in memory.

- [ ] **Step 5: Expose narrow preload methods**

Do not expose arbitrary paths. Preload methods accept validated job IDs, hashes, manifests, and
`Uint8Array` artifacts only.

- [ ] **Step 6: Verify and commit**

Run: `node --test tests/translation-job-store.test.mjs && yarn typecheck`

```bash
git add src/main/translation-job-store.ts src/main/register-ipc.ts src/preload/index.ts \
  src/preload/index.d.ts src/renderer/src/translation/job-store-client.ts \
  tests/translation-job-store.test.mjs
git commit -m "feat(translate): persist recoverable staging jobs"
```

---

### Task 4: Preflight the supported envelope and freeze document context

**Files:**

- Create: `src/renderer/src/translation/preflight.ts`
- Create: `src/renderer/src/translation/critical-tokens.ts`
- Create: `tests/translation-preflight.test.mjs`
- Modify: `src/renderer/src/ai/page-segments.ts`

**Interfaces:**

- Produces:

```ts
export interface TranslationDocumentPlan {
  sourceHash: string
  targetLanguage: string
  protectedTokens: string[]
  repeatedTerms: string[]
  pages: Array<{
    pageId: string
    kind: 'text-native' | 'ocr-review' | 'unsupported'
    segments: PageSegment[]
  }>
}
```

- [ ] **Step 1: Write preflight tests for text-native and scan-only pages**

Assert that a page with extracted segments is `text-native`, a page with no extracted segments
but available OCR words is `ocr-review`, and an unreadable page is `unsupported`. Assert that no
provider callback is invoked when any selected page is `ocr-review` or `unsupported`; both classes
are excluded from the MVP translation job.

- [ ] **Step 2: Write preservation-token tests**

```js
test('critical tokens preserve multiplicity', () => {
  const source = 'Dose 0.03% — refs 5, 5 — https://example.test/a'
  const translated = 'Dose 0,03 % ; références 5 et 5 ; https://example.test/a'
  assert.deepEqual(compareCriticalTokens(source, translated), [])
})

test('a missing repeated citation blocks the candidate', () => {
  assert.deepEqual(compareCriticalTokens('Refs 5, 5', 'Réf. 5'), [
    { token: '5', expected: 2, actual: 1 }
  ])
})
```

- [ ] **Step 3: Implement deterministic extraction**

Normalize decimal punctuation and surrounding spaces, but preserve token multiplicity. Extract
URLs, percentages, numbers, form codes, registered/trademark symbols, citation markers, and
all-caps identifiers. Do not compare ordinary words in this layer.

- [ ] **Step 4: Freeze document-level context**

Collect repeated source terms and proper-name candidates deterministically from all pages before
the first provider call. This context belongs only to this job and is not reused as a translation
memory.

- [ ] **Step 5: Verify and commit**

Run: `node --test tests/translation-preflight.test.mjs && yarn typecheck`

```bash
git add src/renderer/src/translation/preflight.ts \
  src/renderer/src/translation/critical-tokens.ts \
  src/renderer/src/ai/page-segments.ts tests/translation-preflight.test.mjs
git commit -m "feat(translate): preflight pages before provider calls"
```

---

### Task 5: Generate structured translations with cached, classified retries

**Files:**

- Create: `src/renderer/src/translation/provider.ts`
- Create: `src/renderer/src/translation/retry.ts`
- Create: `tests/translation-provider.test.mjs`
- Modify: `src/renderer/src/ai/provider.ts`

**Interfaces:**

- Produces:

```ts
export interface TranslatedPageResponse {
  requestHash: string
  responseHash: string
  replacements: Replacement[]
}

export interface PageTranslator {
  translatePage(
    plan: TranslationDocumentPlan,
    pageId: string,
    signal: AbortSignal
  ): Promise<TranslatedPageResponse>
}
```

- [ ] **Step 1: Write retry classification tests**

Use an injected `sleep(ms)` and fake provider. Prove:

- HTTP 429 and 5xx retry at most three total attempts.
- Abort, authentication, schema validation, and unsupported-page errors never retry.
- A response already stored under the request hash is returned without another provider call.

- [ ] **Step 2: Run the provider test in red**

Run: `node --test tests/translation-provider.test.mjs`

- [ ] **Step 3: Use one structured response per page**

Use `generateObject` with:

```ts
const schema = z.object({
  replacements: z.array(
    z.object({
      segment: z.number().int().nonnegative(),
      text: z.string().min(1)
    })
  )
})
```

The prompt contains the frozen job context, every source segment with its budget, target language,
and protected tokens. Validate exactly one replacement for every non-empty source segment; reject
unknown, duplicate, missing, merged, or reordered indexes before candidate construction.

- [ ] **Step 4: Persist complete responses before local transformation**

Hash the canonical request, check staging for an existing complete response, call the provider,
validate the object, serialize it, write it under its response hash, then return it. Never persist
partial streams.

- [ ] **Step 5: Add cancellation and concurrency bounds**

Use one shared `AbortController` per job and a maximum of two in-flight page calls. Aborting stops
new calls and leaves complete cached responses available for recovery.

- [ ] **Step 6: Verify and commit**

Run: `node --test tests/translation-provider.test.mjs && yarn typecheck`

```bash
git add src/renderer/src/translation/provider.ts src/renderer/src/translation/retry.ts \
  src/renderer/src/ai/provider.ts tests/translation-provider.test.mjs
git commit -m "feat(translate): add resumable structured page translation"
```

---

### Task 6: Build and validate immutable page candidates

**Files:**

- Create: `src/renderer/src/translation/candidate.ts`
- Create: `src/renderer/src/translation/qa-geometry.ts`
- Create: `src/renderer/src/translation/qa-artwork.ts`
- Create: `tests/translation-candidate.test.mjs`
- Modify: `src/renderer/src/pdfx/translate.ts`
- Modify: `src/renderer/src/pdfx/translate-fit.ts`

**Interfaces:**

- Produces:

```ts
export interface CandidateResult {
  pageId: string
  bytes: Uint8Array
  hash: string
  guarantees: TranslationGuarantees
  issues: TranslationIssue[]
}
```

- [ ] **Step 1: Write blocking structural QA tests**

Use corpus fixtures to prove that changed page dimensions, missing protected tokens, unknown
segments, unresolved overflow, and missing glyphs create `blocking` issues and no candidate is
eligible for apply.

- [ ] **Step 2: Expose rewrite diagnostics without breaking callers**

Add:

```ts
export interface RewriteDiagnostics {
  minimumScale: number
  fallbackSegments: number[]
  unresolvedSegments: number[]
}

export async function rewritePageSegmentsDetailed(...): Promise<{
  bytes: Uint8Array
  diagnostics: RewriteDiagnostics
}>
```

Keep `rewritePageSegments` as a wrapper returning `.bytes` so current chat tools remain compatible.

- [ ] **Step 3: Validate candidate extraction**

Load candidate bytes with `loadSource`, extract segments again, compare page box and rotation,
compare critical-token multisets, and ensure every source replacement has readable output.
Classify suspicious new rectangle intersections as `possible-overlap` warnings until corpus
precision is measured.

- [ ] **Step 4: Add raster artwork drift in shadow mode**

Render source and candidate at a fixed 144 DPI. Mask the union of source and candidate text
rectangles with a two-pixel bleed. Record changed-pixel ratio and mean RGB delta outside the mask
as `possible-artwork-drift`; never block the MVP on this metric. Keep scalar metrics and normalized
issue-crop coordinates in memory only; do not retain crop pixels or full rendered pages.

- [ ] **Step 5: Calibrate against the corpus**

Assert blocking checks catch every known broken structural fixture. Assert artwork drift warns on
the broken Form XObject fixture and stays below the warning threshold on its corrected output.
Use a single renderer and fixed bundled fonts in tests.

- [ ] **Step 6: Verify and commit**

Run: `node --test tests/translation-candidate.test.mjs && yarn test && yarn typecheck`

```bash
git add src/renderer/src/translation/candidate.ts \
  src/renderer/src/translation/qa-geometry.ts \
  src/renderer/src/translation/qa-artwork.ts \
  src/renderer/src/pdfx/translate.ts src/renderer/src/pdfx/translate-fit.ts \
  tests/translation-candidate.test.mjs
git commit -m "feat(translate): validate immutable page candidates"
```

---

### Task 7: Add the recoverable job runner and atomic document apply

**Files:**

- Create: `src/renderer/src/translation/job.ts`
- Create: `tests/translation-job.test.mjs`
- Modify: `src/renderer/src/app/undo.ts`
- Modify: `src/renderer/src/app/useCollection.ts`
- Modify: `src/renderer/src/App.tsx`

**Interfaces:**

- Produces:

```ts
export interface TranslationJobDeps {
  translatePage(pageId: string, signal: AbortSignal): Promise<TranslatedPageResponse>
  buildCandidate(pageId: string, response: TranslatedPageResponse): Promise<CandidateResult>
  persist(manifest: TranslationJobManifest): Promise<void>
  applyBatch(
    candidates: CandidateResult[],
    expectedSources: Array<{
      pageId: string
      expectedRevision: string
      expectedPageIndex: number
    }>
  ): Promise<void>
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

export function runTranslationJob(
  manifest: TranslationJobManifest,
  deps: TranslationJobDeps,
  signal: AbortSignal,
  onChange: (manifest: TranslationJobManifest) => void
): Promise<TranslationJobManifest>

export function applyPreparedTranslationJob(
  manifest: TranslationJobManifest,
  deps: TranslationJobDeps,
  signal: AbortSignal,
  onChange: (manifest: TranslationJobManifest) => void
): Promise<TranslationJobManifest>

export function cancelTranslationJob(
  manifest: TranslationJobManifest,
  deps: Pick<TranslationJobDeps, 'persist'>,
  onChange: (manifest: TranslationJobManifest) => void
): Promise<TranslationJobManifest>
```

`runTranslationJob` prepares only. Calling `applyPreparedTranslationJob` is the explicit user
acceptance boundary. An interrupted run remains recoverable; only `cancelTranslationJob` writes
the terminal cancelled state that triggers artifact cleanup.

`revision` is a runtime compare-and-swap guard supplied by the collection adapter (`PdfSource.id`
in Task 8). Durable recovery continues to use the source and candidate hashes. `applyBatch` must
validate every expected revision and page index synchronously before its single collection state
update and undo entry.

- [ ] **Step 1: Write atomicity and recovery tests**

Prove:

- A page-3 failure leaves the visible collection unchanged.
- Restarting with pages 1 and 2 cached performs provider work only for page 3 onward.
- A candidate is always reloaded from staging and re-hashed immediately before apply.
- Apply swaps all page sources in one state update and one undo entry.
- Undo restores every original source in one action.
- Cancel deletes staging and leaves the collection unchanged.

- [ ] **Step 2: Implement prepare-first execution**

The runner snapshots each source as `{sourceHash, sourcePageIndex}`, stages the source PDF,
translates and validates candidates, and persists after every state transition. It never calls
`applyBatch` and never commits page by page. `applyPreparedTranslationJob` first reads and hashes
every current source while capturing its runtime revision. If every page already matches its
candidate, it finalizes the manifest without requiring staged artifacts. If a batch is required,
it then reloads and re-hashes every candidate and calls `applyBatch` exactly once with the captured
expected revisions and page indexes. If a previous atomic apply succeeded but manifest
persistence failed, a retry therefore recognizes the candidate sources even after terminal
artifact cleanup and only finalizes the manifest.

- [ ] **Step 3: Add batch page-source undo**

Add `ACTIONS.PAGE_SOURCE_BATCH` with arrays of before/after `PageSourceSwap`. Implement
`collection.replacePageSources` as one `setDocs` transformation and one undo entry; implement
undo/redo in `App.tsx`.

- [ ] **Step 4: Bind reports to current page hashes**

After any chat, manual, undo, redo, or form mutation affecting a translated page, compare current
source hashes to the manifest candidate hashes. For a non-terminal job, mark that page
`modified-after-check`, move it to `failed`, clear its `candidateHash`, and remove its passed
structural status while retaining the staged request/response. A retry must rebuild and validate a
new candidate; only an eligible candidate may replace the invalidation issue and restore
`candidate-ready`.

Expose a small page-mutation event boundary from the collection/App layer so Task 8 can subscribe
the active manifest. Translation apply itself is exempt; its later undo/redo is not. Invalidation
is irreversible until QA reruns, even if redo restores candidate bytes.

- [ ] **Step 5: Verify and commit**

Run: `node --test tests/translation-job.test.mjs && yarn test && yarn typecheck`

```bash
git add src/renderer/src/translation/job.ts tests/translation-job.test.mjs \
  src/renderer/src/app/undo.ts src/renderer/src/app/useCollection.ts src/renderer/src/App.tsx
git commit -m "feat(translate): apply translation jobs atomically"
```

---

### Task 8: Add the minimal progress, recovery, and guarantee UI

**Files:**

- Create: `src/renderer/src/app/useTranslationJob.ts`
- Create: `src/renderer/src/components/translation/TranslationPanel.tsx`
- Create: `src/renderer/src/components/translation/GuaranteeBadge.tsx`
- Modify: `src/renderer/src/components/Toolbar.tsx`
- Modify: `src/renderer/src/components/PageView.tsx`
- Modify: `src/renderer/src/App.tsx`
- Modify: `src/renderer/src/styles.css`
- Create: `tests/translation-ui-state.test.mjs`

**Interfaces:**

- Consumes: job runner and manifest from Tasks 2–7.
- Produces: dedicated `Translate` action, recoverable job prompt, page issue navigation, and
  explicit apply/cancel controls.

- [ ] **Step 1: Test the view-model language**

```js
test('the UI never labels structural QA as translation verified', () => {
  const readyManifest = makeManifest({
    jobId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    sourceHash: 'a'.repeat(64),
    targetLanguage: 'fr',
    pageIds: ['page-1'],
    provider: 'mock',
    model: 'mock',
    now: new Date('2026-07-30T09:00:00Z')
  })
  readyManifest.state = 'ready'
  readyManifest.guarantees = {
    pdfStructure: 'passed',
    layout: 'warning',
    linguistic: 'not-reviewed'
  }
  const labels = translationGuaranteeLabels(readyManifest)
  assert.deepEqual(labels, [
    'PDF structure passed',
    'Layout review advised',
    'Linguistic review not performed'
  ])
  assert.equal(
    labels.some((label) => /translation verified/i.test(label)),
    false
  )
})
```

- [ ] **Step 2: Add a dedicated toolbar action**

Open the panel with target-language selection and preflight summary. Show supported page count,
pages requiring review, provider/model, estimated page calls, local staging retention, and a
plain statement that document contents are sent to the configured provider.

- [ ] **Step 3: Show durable progress**

Render one row per page with `pending`, `translated`, `candidate ready`, `warning`, or `failed`.
Display request attempt count and issue codes. Provide `Cancel`, `Retry failed`, `Discard`, and
`Apply all accepted pages`; do not silently auto-apply.

- [ ] **Step 4: Add restart recovery**

On launch, list unexpired manifests whose source hashes match an opened document. Offer `Resume`
or `Discard`. If hashes do not match, show the job as non-resumable and allow only deletion.

- [ ] **Step 5: Add page provenance badges**

Pages may display `structure passed`, `warning`, or `modified after check`. Clicking a badge opens
the issue list and focuses the page. A later chat/manual mutation immediately changes the badge.

- [ ] **Step 6: Verify accessibility and commit**

Run: `node --test tests/translation-ui-state.test.mjs && yarn test && yarn typecheck && yarn build`

```bash
git add src/renderer/src/app/useTranslationJob.ts \
  src/renderer/src/components/translation/TranslationPanel.tsx \
  src/renderer/src/components/translation/GuaranteeBadge.tsx \
  src/renderer/src/components/Toolbar.tsx src/renderer/src/components/PageView.tsx \
  src/renderer/src/App.tsx src/renderer/src/styles.css tests/translation-ui-state.test.mjs
git commit -m "feat(translate): add reliable translation workflow"
```

---

### Task 9: Bind QA to export and prove crash recovery end to end

**Files:**

- Create: `tests/translation-recovery.test.mjs`
- Create: `tests/translation-export-report.test.mjs`
- Modify: `src/renderer/src/app/useExport.ts`
- Modify: `src/renderer/src/translation/job.ts`
- Modify: `docs/translation-regression-policy.md`
- Modify: `README.md`

**Interfaces:**

- Produces: export hash and report whose `sourceHash`, `candidateHash` values, and `exportHash`
  identify the exact artifact.

- [ ] **Step 1: Simulate a forced restart**

Run half a job with a mock provider, stop after persisted page 2, create a fresh store and runner,
resume, and assert pages 1–2 use cached responses while page 3 makes one provider call.

- [ ] **Step 2: Prove stale QA cannot survive later edits**

Apply a job, mutate one page through `replaceText`, export, and assert the report labels that page
`modified-after-check` and does not claim `pdfStructure: passed`.

- [ ] **Step 3: Hash the actual export**

After `buildPdfx`, hash the bytes that are passed to `writeFile`. Store that hash in the report
only after `writeFile` succeeds. Never derive it from candidate hashes.

- [ ] **Step 4: Document the guarantee boundary**

README must state:

- structural invariants are checked automatically;
- raster artwork comparison is advisory;
- linguistic correctness is not automatically verified;
- text-native PDFs are the supported MVP envelope;
- incomplete local staging expires after 24 hours.

- [ ] **Step 5: Run the final gate**

Run:

```bash
yarn test
yarn typecheck
yarn build
```

Then translate a permitted multi-page text-native fixture with the mock provider, force-close and
resume once, apply atomically, export, render every page to PNG, and inspect the corpus defect
areas. Record the commands and observed hashes in the commit message body or pull-request notes.

- [ ] **Step 6: Commit**

```bash
git add tests/translation-recovery.test.mjs tests/translation-export-report.test.mjs \
  src/renderer/src/app/useExport.ts src/renderer/src/translation/job.ts \
  docs/translation-regression-policy.md README.md
git commit -m "test(translate): prove recovery and export provenance"
```

## Deferred follow-up plans

These are explicitly outside this implementation plan:

1. Side-by-side original/candidate review and manual per-segment acceptance.
2. Making raster artwork drift blocking; first measure precision, recall, and override rate.
3. OCR/scanned-page translation guarantees.
4. Human glossary editing and linguistic consistency review.
5. Persistent cross-document translation memory.
6. Encrypted staging beyond user-directory permissions and bounded retention.

## Self-Review

- **Spec coverage:** The plan covers corpus-first development, explicit guarantee boundaries,
  text-native preflight, durable recovery, cached provider responses, immutable staging, atomic
  apply, post-edit invalidation, export provenance, and final visual QA.
- **Scope boundary:** Linguistic verification, OCR guarantees, rich comparison UI, and blocking
  raster thresholds are deferred rather than implied.
- **Type consistency:** `TranslationJobManifest`, `TranslationPageRecord`, `CandidateResult`,
  `TranslationDocumentPlan`, and `TranslationJobDeps` are defined before consumers.
- **Placeholder scan:** The plan contains no deferred implementation markers; every deferred
  capability is named in the follow-up section and excluded from the MVP contract.
