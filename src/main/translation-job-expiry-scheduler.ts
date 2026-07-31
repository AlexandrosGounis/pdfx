export interface TranslationJobExpiryStore {
  purgeExpired(): Promise<number | null>
}

export interface TranslationJobExpiryLogger {
  error(message: string, error: unknown): void
}

export interface TranslationJobExpirySchedulerOptions {
  now?: () => number
  setTimer?: (callback: () => void, delay: number) => unknown
  clearTimer?: (timer: unknown) => void
  logger?: TranslationJobExpiryLogger
  retryDelayMs?: number
}

export interface TranslationJobExpiryScheduler {
  start(): void
  refresh(): void
  stop(): void
}

const DEFAULT_RETRY_DELAY_MS = 60_000

function defaultSetTimer(callback: () => void, delay: number): unknown {
  const timer = setTimeout(callback, delay)
  timer.unref()
  return timer
}

function defaultClearTimer(timer: unknown): void {
  clearTimeout(timer as ReturnType<typeof setTimeout>)
}

export function createTranslationJobExpiryScheduler(
  store: TranslationJobExpiryStore,
  options: TranslationJobExpirySchedulerOptions = {}
): TranslationJobExpiryScheduler {
  const now = options.now ?? Date.now
  const setTimer = options.setTimer ?? defaultSetTimer
  const clearTimer = options.clearTimer ?? defaultClearTimer
  const logger = options.logger ?? console
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS
  if (!Number.isFinite(retryDelayMs) || retryDelayMs <= 0) {
    throw new Error('translation job expiry retry delay must be positive')
  }

  let stopped = true
  let timer: unknown | null = null
  let running: Promise<void> | null = null
  let refreshRequested = false

  function clearScheduledSweep(): void {
    if (timer === null) return
    clearTimer(timer)
    timer = null
  }

  function schedule(deadline: number | null): void {
    clearScheduledSweep()
    if (stopped || deadline === null) return
    const delay = Math.max(0, deadline - now())
    timer = setTimer(() => {
      timer = null
      requestSweep()
    }, delay)
  }

  async function sweepUntilCurrent(): Promise<void> {
    let nextDeadline: number | null = null
    do {
      refreshRequested = false
      try {
        nextDeadline = await store.purgeExpired()
        if (nextDeadline !== null && !Number.isFinite(nextDeadline)) {
          throw new Error('translation job store returned an invalid expiry deadline')
        }
      } catch (error) {
        logger.error('Failed to purge expired translation jobs', error)
        nextDeadline = now() + retryDelayMs
      }
    } while (refreshRequested && !stopped)
    schedule(nextDeadline)
  }

  function requestSweep(): void {
    if (stopped) return
    clearScheduledSweep()
    if (running) {
      refreshRequested = true
      return
    }
    const operation = sweepUntilCurrent()
    running = operation
    void operation.then(
      () => finishSweep(operation),
      (error) => {
        logger.error('Translation job expiry scheduler failed', error)
        finishSweep(operation)
      }
    )
  }

  function finishSweep(operation: Promise<void>): void {
    if (running !== operation) return
    running = null
    if (refreshRequested && !stopped) {
      refreshRequested = false
      requestSweep()
    }
  }

  return {
    start(): void {
      if (!stopped) return
      stopped = false
      requestSweep()
    },
    refresh(): void {
      requestSweep()
    },
    stop(): void {
      stopped = true
      refreshRequested = false
      clearScheduledSweep()
    }
  }
}
