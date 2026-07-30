import type { LanguageModel } from 'ai'
import { z } from 'zod'
import type { Replacement } from '../ai/doc-bridge'
import { generateAiObject } from '../ai/provider'
import { MIN_CONDENSE } from '../pdfx/translate-fit'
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
      protectedTokens: [...plan.protectedTokens],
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

  if (canonicalizeJson(parsed) !== source) {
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

export function createPageTranslator(
  options: CreatePageTranslatorOptions
): TranslationJobPageTranslator {
  const controller = new AbortController()
  const semaphore = new Semaphore(2)
  const generateObject = options.generateObject ?? defaultGenerateObject
  const sleep = options.sleep ?? defaultSleep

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
      const cached = await options.cache.read(requestHash)

      if (cached) {
        if (cached.requestHash !== requestHash) {
          throw new TranslationResponseValidationError('Cached request hash does not match request')
        }
        const actualResponseHash = await sha256(cached.bytes)
        if (actualResponseHash !== cached.responseHash) {
          throw new TranslationResponseValidationError(
            'Cached response hash does not attest cached bytes'
          )
        }
        const object = validateStructuredResponse(
          decodeCanonicalResponse(cached.bytes),
          expectedIndexes
        )
        return {
          requestHash,
          responseHash: cached.responseHash,
          replacements: object.replacements
        }
      }

      const providerSignal = combinedSignal(controller.signal, signal)
      providerSignal.throwIfAborted()
      const release = await semaphore.acquire(providerSignal)
      try {
        providerSignal.throwIfAborted()
        const object = await retryProviderCall(
          async () => {
            const generated = await generateObject({
              model: options.model,
              schema: structuredPageSchema,
              prompt,
              abortSignal: providerSignal
            })
            return validateStructuredResponse(generated, expectedIndexes)
          },
          { signal: providerSignal, sleep }
        )
        const bytes = new TextEncoder().encode(canonicalizeJson(object))
        const responseHash = await sha256(bytes)
        await options.cache.write(requestHash, responseHash, bytes)
        return {
          requestHash,
          responseHash,
          replacements: object.replacements
        }
      } finally {
        release()
      }
    }
  }
}
