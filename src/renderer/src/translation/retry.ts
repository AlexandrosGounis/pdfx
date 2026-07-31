import { APICallError } from 'ai'

export type Sleep = (milliseconds: number) => Promise<void>

export interface RetryProviderCallOptions {
  signal: AbortSignal
  sleep: Sleep
  onAttempt?: (attempt: number) => void
}

export class RetryPolicyError extends Error {
  readonly attempts: number

  constructor(attempts: number, cause: unknown) {
    super(`Translation provider failed after ${attempts} attempts`, { cause })
    this.name = 'RetryPolicyError'
    this.attempts = attempts
  }
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException
    ? error.name === 'AbortError'
    : error !== null && typeof error === 'object' && 'name' in error && error.name === 'AbortError'
}

function isRetryableHttpError(error: unknown): boolean {
  if (!APICallError.isInstance(error)) return false
  const status = error.statusCode
  return status === 429 || (status !== undefined && status >= 500 && status <= 599)
}

async function waitForRetry(
  milliseconds: number,
  signal: AbortSignal,
  sleep: Sleep
): Promise<void> {
  signal.throwIfAborted()

  let rejectOnAbort: ((reason?: unknown) => void) | undefined
  const aborted = new Promise<never>((_, reject) => {
    rejectOnAbort = reject
  })
  const onAbort = (): void => rejectOnAbort?.(signal.reason)
  signal.addEventListener('abort', onAbort, { once: true })

  try {
    await Promise.race([sleep(milliseconds), aborted])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
  signal.throwIfAborted()
}

export async function retryProviderCall<T>(
  operation: () => Promise<T>,
  options: RetryProviderCallOptions
): Promise<T> {
  const maximumAttempts = 3

  for (let attempt = 1; attempt <= maximumAttempts; attempt++) {
    options.signal.throwIfAborted()
    options.onAttempt?.(attempt)
    try {
      return await operation()
    } catch (error) {
      options.signal.throwIfAborted()
      if (isAbortError(error)) throw error
      if (!isRetryableHttpError(error)) throw error
      if (attempt === maximumAttempts) {
        throw new RetryPolicyError(attempt, error)
      }

      await waitForRetry(250 * 2 ** (attempt - 1), options.signal, options.sleep)
    }
  }

  throw new Error('unreachable translation retry state')
}
