import type { LanguageModel } from 'ai'
import { z } from 'zod'
import type { Replacement } from '../ai/doc-bridge'
import { generateAiObject } from '../ai/provider'
import { MIN_CONDENSE } from '../pdfx/translate-fit'
import { extractCriticalTokens } from './critical-tokens'
import { canonicalizeJson, sha256 } from './hash'
import type { TranslationDocumentPlan } from './preflight'
import { retryProviderCall, type Sleep } from './retry'

const structuredPageSchema = z
  .object({
    replacements: z.array(
      z
        .object({
          segment: z.number().int().nonnegative(),
          text: z
            .string()
            .min(1)
            .refine((text) => text.trim().length > 0, 'replacement text must not be blank')
        })
        .strict()
    )
  })
  .strict()

type StructuredPageObject = z.output<typeof structuredPageSchema>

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

export interface CachedTranslationResponse {
  requestHash: string
  responseHash: string
  bytes: Uint8Array
}

export interface TranslationResponseCache {
  read(requestHash: string): Promise<CachedTranslationResponse | null>
  write(requestHash: string, responseHash: string, bytes: Uint8Array): Promise<void>
}

export interface TranslationObjectGenerationInput {
  model: LanguageModel
  schema: typeof structuredPageSchema
  prompt: string
  abortSignal: AbortSignal
}

export type TranslationObjectGenerator = (
  input: TranslationObjectGenerationInput
) => Promise<unknown>

export interface CreatePageTranslatorOptions {
  model: LanguageModel
  cache: TranslationResponseCache
  generateObject?: TranslationObjectGenerator
  sleep?: Sleep
  onAttempt?: (pageId: string, attempt: number) => void
}

export interface TranslationJobPageTranslator extends PageTranslator {
  readonly signal: AbortSignal
  abort(reason?: unknown): void
}

export class TranslationResponseValidationError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'TranslationResponseValidationError'
  }
}

export type TranslationResponseCacheOperation = 'read' | 'write'

export class TranslationResponseCacheError extends Error {
  constructor(
    readonly operation: TranslationResponseCacheOperation,
    cause: unknown
  ) {
    super(
      `Local translation response cache ${operation} failed: ${
        cause instanceof Error ? cause.message : String(cause)
      }`,
      { cause }
    )
    this.name = 'TranslationResponseCacheError'
  }
}

export class UnsupportedTranslationPageError extends Error {
  constructor(pageId: string) {
    super(`Translation page is outside the supported text-native plan: ${pageId}`)
    this.name = 'UnsupportedTranslationPageError'
  }
}

interface CanonicalPageRequest {
  schema: 1
  task: 'translate-page'
  instructions: string[]
  context: {
    sourceHash: string
    targetLanguage: string
    protectedTokens: string[]
    repeatedTerms: string[]
  }
  page: {
    pageId: string
    segments: Array<{
      segment: number
      text: string
      budget: number
    }>
  }
}

interface InFlightTranslation {
  controller: AbortController
  promise: Promise<TranslatedPageResponse>
  settled: boolean
  waiters: number
}

class Semaphore {
  private active = 0
  private readonly waiting: Array<{
    signal: AbortSignal
    resolve: (release: () => void) => void
    reject: (reason?: unknown) => void
    onAbort: () => void
  }> = []

  constructor(private readonly limit: number) {}

  acquire(signal: AbortSignal): Promise<() => void> {
    signal.throwIfAborted()
    if (this.active < this.limit) {
      this.active++
      return Promise.resolve(this.releaseOnce())
    }

    return new Promise<() => void>((resolve, reject) => {
      const waiter = {
        signal,
        resolve,
        reject,
        onAbort: (): void => {
          const index = this.waiting.indexOf(waiter)
          if (index >= 0) this.waiting.splice(index, 1)
          reject(signal.reason)
        }
      }
      this.waiting.push(waiter)
      signal.addEventListener('abort', waiter.onAbort, { once: true })
    })
  }

  private releaseOnce(): () => void {
    let released = false
    return () => {
      if (released) return
      released = true
      this.active--
      this.startNext()
    }
  }

  private startNext(): void {
    const waiter = this.waiting.shift()
    if (!waiter) return
    waiter.signal.removeEventListener('abort', waiter.onAbort)
    if (waiter.signal.aborted) {
      waiter.reject(waiter.signal.reason)
      this.startNext()
      return
    }
    this.active++
    waiter.resolve(this.releaseOnce())
  }
}

function findSupportedPage(plan: TranslationDocumentPlan, pageId: string) {
  const page = plan.pages.find((candidate) => candidate.pageId === pageId)
  if (!page || page.kind !== 'text-native') {
    throw new UnsupportedTranslationPageError(pageId)
  }
  return page
}

function canonicalPageRequest(plan: TranslationDocumentPlan, pageId: string): string {
  const page = findSupportedPage(plan, pageId)
  const pageProtectedTokens = page.segments
    .filter((segment) => segment.text.trim().length > 0)
    .flatMap((segment) => extractCriticalTokens(segment.text))
  const request: CanonicalPageRequest = {
    schema: 1,
    task: 'translate-page',
    instructions: [
      'Translate every non-empty source segment into the target language.',
      'Return exactly one replacement per non-empty source segment, preserving indexes and order.',
      'Keep each replacement within its character budget when possible.',
      'Preserve every protected token and use the frozen repeated-term context consistently.'
    ],
    context: {
      sourceHash: plan.sourceHash,
      targetLanguage: plan.targetLanguage,
      protectedTokens: pageProtectedTokens,
      repeatedTerms: [...plan.repeatedTerms]
    },
    page: {
      pageId: page.pageId,
      segments: page.segments.map((segment) => ({
        segment: segment.index,
        text: segment.text,
        budget: Math.ceil(segment.text.length / MIN_CONDENSE)
      }))
    }
  }

  return canonicalizeJson(request)
}

function expectedReplacementIndexes(plan: TranslationDocumentPlan, pageId: string): number[] {
  const page = findSupportedPage(plan, pageId)
  const indexes = page.segments
    .filter((segment) => segment.text.trim().length > 0)
    .map((segment) => segment.index)
  if (new Set(indexes).size !== indexes.length) {
    throw new TranslationResponseValidationError('Source page contains duplicate segment indexes')
  }
  return indexes
}

function validateStructuredResponse(
  value: unknown,
  expectedIndexes: readonly number[]
): StructuredPageObject {
  const parsed = structuredPageSchema.safeParse(value)
  if (!parsed.success) {
    throw new TranslationResponseValidationError('Invalid structured translation response', {
      cause: parsed.error
    })
  }

  const replacements = parsed.data.replacements
  if (
    replacements.length !== expectedIndexes.length ||
    replacements.some((replacement, index) => replacement.segment !== expectedIndexes[index])
  ) {
    throw new TranslationResponseValidationError(
      'Translation replacements must match every source segment index exactly and in order'
    )
  }

  return parsed.data
}

function decodeCanonicalResponse(bytes: Uint8Array): unknown {
  let source: string
  let parsed: unknown
  try {
    source = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    parsed = JSON.parse(source)
  } catch (error) {
    throw new TranslationResponseValidationError('Cached translation response is not valid JSON', {
      cause: error
    })
  }

  const canonicalBytes = new TextEncoder().encode(canonicalizeJson(parsed))
  if (
    canonicalBytes.length !== bytes.length ||
    canonicalBytes.some((byte, index) => byte !== bytes[index])
  ) {
    throw new TranslationResponseValidationError(
      'Cached translation response is not canonically serialized'
    )
  }
  return parsed
}

function combinedSignal(jobSignal: AbortSignal, callSignal: AbortSignal): AbortSignal {
  return jobSignal === callSignal ? jobSignal : AbortSignal.any([jobSignal, callSignal])
}

const defaultSleep: Sleep = (milliseconds) =>
  new Promise((resolve) => {
    setTimeout(resolve, milliseconds)
  })

const defaultGenerateObject: TranslationObjectGenerator = async (input) =>
  generateAiObject({
    model: input.model,
    schema: input.schema,
    prompt: input.prompt,
    abortSignal: input.abortSignal
  })

async function readCachedTranslation(
  cache: TranslationResponseCache,
  requestHash: string,
  expectedIndexes: readonly number[]
): Promise<TranslatedPageResponse | null> {
  let cached: CachedTranslationResponse | null
  try {
    cached = await cache.read(requestHash)
  } catch (cause) {
    throw new TranslationResponseCacheError('read', cause)
  }
  if (!cached) return null

  if (cached.requestHash !== requestHash) {
    throw new TranslationResponseValidationError('Cached request hash does not match request')
  }
  const actualResponseHash = await sha256(cached.bytes)
  if (actualResponseHash !== cached.responseHash) {
    throw new TranslationResponseValidationError(
      'Cached response hash does not attest cached bytes'
    )
  }
  const object = validateStructuredResponse(decodeCanonicalResponse(cached.bytes), expectedIndexes)
  return {
    requestHash,
    responseHash: cached.responseHash,
    replacements: object.replacements
  }
}

function waitForPromiseWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const finish = (callback: (value: T) => void, value: T): void => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      callback(value)
    }
    const fail = (error: unknown): void => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      reject(error)
    }
    const onAbort = (): void => fail(signal.reason)

    promise.then(
      (value) => finish(resolve, value),
      (error) => fail(error)
    )
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  })
}

function waitForSharedTranslation(
  entry: InFlightTranslation,
  signal: AbortSignal
): Promise<TranslatedPageResponse> {
  signal.throwIfAborted()
  entry.waiters++

  return new Promise<TranslatedPageResponse>((resolve, reject) => {
    let settled = false
    const detach = (): void => {
      signal.removeEventListener('abort', onAbort)
      entry.waiters--
      if (entry.waiters === 0 && !entry.settled) {
        entry.controller.abort()
      }
    }
    const succeed = (response: TranslatedPageResponse): void => {
      if (settled) return
      settled = true
      detach()
      resolve(response)
    }
    const fail = (error: unknown): void => {
      if (settled) return
      settled = true
      detach()
      reject(error)
    }
    const onAbort = (): void => fail(signal.reason)

    signal.addEventListener('abort', onAbort, { once: true })
    entry.promise.then(succeed, fail)
  })
}

export function createPageTranslator(
  options: CreatePageTranslatorOptions
): TranslationJobPageTranslator {
  const controller = new AbortController()
  const semaphore = new Semaphore(2)
  const inFlight = new Map<string, InFlightTranslation>()
  const generateObject = options.generateObject ?? defaultGenerateObject
  const sleep = options.sleep ?? defaultSleep

  async function translateUncached(
    pageId: string,
    requestHash: string,
    prompt: string,
    expectedIndexes: readonly number[],
    signal: AbortSignal
  ): Promise<TranslatedPageResponse> {
    const release = await semaphore.acquire(signal)
    try {
      signal.throwIfAborted()
      const cached = await readCachedTranslation(options.cache, requestHash, expectedIndexes)
      if (cached) return cached

      signal.throwIfAborted()
      const object = await retryProviderCall(
        async () => {
          const generated = await waitForPromiseWithSignal(
            generateObject({
              model: options.model,
              schema: structuredPageSchema,
              prompt,
              abortSignal: signal
            }),
            signal
          )
          return validateStructuredResponse(generated, expectedIndexes)
        },
        {
          signal,
          sleep,
          onAttempt: (attempt) => options.onAttempt?.(pageId, attempt)
        }
      )
      signal.throwIfAborted()
      const bytes = new TextEncoder().encode(canonicalizeJson(object))
      const responseHash = await sha256(bytes)
      try {
        await options.cache.write(requestHash, responseHash, bytes)
      } catch (cause) {
        throw new TranslationResponseCacheError('write', cause)
      }
      return {
        requestHash,
        responseHash,
        replacements: object.replacements
      }
    } finally {
      release()
    }
  }

  function createInFlightTranslation(
    pageId: string,
    requestHash: string,
    prompt: string,
    expectedIndexes: readonly number[]
  ): InFlightTranslation {
    const operationController = new AbortController()
    const operationSignal = combinedSignal(controller.signal, operationController.signal)
    let entry: InFlightTranslation
    const promise = Promise.resolve()
      .then(() => translateUncached(pageId, requestHash, prompt, expectedIndexes, operationSignal))
      .finally(() => {
        entry.settled = true
        if (inFlight.get(requestHash) === entry) {
          inFlight.delete(requestHash)
        }
      })
    entry = {
      controller: operationController,
      promise,
      settled: false,
      waiters: 0
    }
    inFlight.set(requestHash, entry)
    return entry
  }

  return {
    signal: controller.signal,
    abort(reason?: unknown): void {
      controller.abort(reason)
    },
    async translatePage(
      plan: TranslationDocumentPlan,
      pageId: string,
      signal: AbortSignal
    ): Promise<TranslatedPageResponse> {
      const prompt = canonicalPageRequest(plan, pageId)
      const expectedIndexes = expectedReplacementIndexes(plan, pageId)
      const requestHash = await sha256(prompt)
      const cached = await readCachedTranslation(options.cache, requestHash, expectedIndexes)
      if (cached) return cached

      controller.signal.throwIfAborted()
      signal.throwIfAborted()
      let entry = inFlight.get(requestHash)
      if (entry?.controller.signal.aborted) {
        if (inFlight.get(requestHash) === entry) inFlight.delete(requestHash)
        entry = undefined
      }
      entry ??= createInFlightTranslation(pageId, requestHash, prompt, expectedIndexes)
      return waitForSharedTranslation(entry, signal)
    }
  }
}
