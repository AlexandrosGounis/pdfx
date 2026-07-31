import { useEffect, useRef } from 'react'
import type {
  RecoverableTranslationJob,
  TranslationJobView,
  TranslationPageRow
} from '../../app/useTranslationJob'

interface TranslationPanelProps {
  job: TranslationJobView
}

const LANGUAGES = [
  ['fr', 'French'],
  ['en', 'English'],
  ['de', 'German'],
  ['es', 'Spanish'],
  ['it', 'Italian'],
  ['pt', 'Portuguese']
] as const

const LINGUISTIC_LABEL = 'Linguistic review not performed'

function displayPageState(row: TranslationPageRow): string {
  return row.state[0].toUpperCase() + row.state.slice(1)
}

function RecoveryRow({
  recoverable,
  onResume,
  onDiscard
}: {
  recoverable: RecoverableTranslationJob
  onResume: () => void
  onDiscard: () => void
}): React.JSX.Element {
  const { manifest, match } = recoverable
  return (
    <li className="translation-recovery-row">
      <div>
        <strong>
          {manifest.targetLanguage.toUpperCase()} · {manifest.pages.length}{' '}
          {manifest.pages.length === 1 ? 'page' : 'pages'}
        </strong>
        <span>{match.resumable ? 'Source pages matched. Work can continue.' : match.reason}</span>
      </div>
      <div className="translation-inline-actions">
        {match.resumable && (
          <button type="button" className="btn ghost" onClick={onResume}>
            Resume
          </button>
        )}
        <button type="button" className="btn ghost" onClick={onDiscard}>
          {match.resumable ? 'Discard' : 'Delete'}
        </button>
      </div>
    </li>
  )
}

export function TranslationPanel({ job }: TranslationPanelProps): React.JSX.Element {
  const panelRef = useRef<HTMLElement>(null)
  const pageRefs = useRef(new Map<string, HTMLButtonElement>())

  useEffect(() => {
    panelRef.current?.focus()
    return () => {
      document.getElementById('translate-button')?.focus()
    }
  }, [])

  useEffect(() => {
    if (!job.focusedIssue) return
    const row = pageRefs.current.get(job.focusedIssue.pageId)
    row?.focus()
    row?.scrollIntoView({
      block: 'nearest',
      behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth'
    })
  }, [job.focusedIssue])

  useEffect(() => {
    const closeOnEscape = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      job.closePanel()
    }
    window.addEventListener('keydown', closeOnEscape)
    return () => window.removeEventListener('keydown', closeOnEscape)
  }, [job])

  const manifest = job.manifest
  const currentPages = new Map(manifest?.pages.map((page) => [page.pageId, page]) ?? [])
  const progressKey = job.rows.map((row) => `${row.pageId}:${row.state}`).join('|')
  const progressAnnouncement = job.rows
    .map((row, index) => `Page ${index + 1}: ${displayPageState(row)}`)
    .join('. ')

  return (
    <aside
      id="translation-panel"
      ref={panelRef}
      className="translation-panel"
      aria-label="Reliable translation"
      tabIndex={-1}
    >
      <header className="translation-panel-header">
        <div>
          <h2>Reliable translation</h2>
          <p>Prepare, inspect, then apply once.</p>
        </div>
        <button
          type="button"
          className="icon-btn translation-panel-close"
          aria-label="Close translation panel"
          title="Close (Esc)"
          onClick={job.closePanel}
        >
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            aria-hidden="true"
          >
            <path d="M6 6l12 12M18 6 6 18" />
          </svg>
        </button>
      </header>

      <div className="translation-panel-scroll">
        {(job.error || job.preflight.error || job.configError) && (
          <div className="translation-error" role="alert">
            <strong>Translation needs attention</strong>
            <span>{job.error || job.configError || job.preflight.error}</span>
          </div>
        )}

        {job.recoverableJobs.length > 0 && (
          <section className="translation-section" aria-labelledby="translation-recovery-title">
            <h3 id="translation-recovery-title">Recoverable work</h3>
            <ul className="translation-recovery-list">
              {job.recoverableJobs.map((recoverable) => (
                <RecoveryRow
                  key={recoverable.manifest.jobId}
                  recoverable={recoverable}
                  onResume={() => void job.resume(recoverable.manifest.jobId)}
                  onDiscard={() => void job.discard(recoverable.manifest.jobId)}
                />
              ))}
            </ul>
          </section>
        )}

        {!manifest ? (
          <>
            <section className="translation-section" aria-labelledby="translation-preflight-title">
              <h3 id="translation-preflight-title">Preflight</h3>
              <label className="translation-field">
                <span>Target language</span>
                <select
                  value={job.targetLanguage}
                  disabled={job.running}
                  onChange={(event) => job.setTargetLanguage(event.target.value)}
                >
                  {LANGUAGES.map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
              <dl className="translation-summary">
                <div>
                  <dt>Supported pages</dt>
                  <dd>{job.preflight.supportedPages}</dd>
                </div>
                <div>
                  <dt>Pages to review</dt>
                  <dd>{job.preflight.reviewPages}</dd>
                </div>
                <div>
                  <dt>Provider</dt>
                  <dd>{job.config.provider}</dd>
                </div>
                <div>
                  <dt>Model</dt>
                  <dd title={job.config.model}>{job.config.model}</dd>
                </div>
                <div>
                  <dt>Estimated page calls</dt>
                  <dd>{job.preflight.estimatedCalls}</dd>
                </div>
                <div>
                  <dt>Local staging retention</dt>
                  <dd>24 hours</dd>
                </div>
              </dl>
              {job.preflight.reviewItems.length > 0 && (
                <div className="translation-preflight-review">
                  <strong>Review required before provider calls</strong>
                  <ul>
                    {job.preflight.reviewItems.map((item) => (
                      <li key={item.pageId}>
                        <button
                          type="button"
                          className="translation-review-row"
                          onClick={() => job.focusIssue(item.pageId)}
                        >
                          <span>
                            Page {item.pageNumber} · {item.kind}
                          </span>
                          <small>{item.reason}</small>
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              <p className="translation-provider-notice">
                Document content is sent to the configured provider. Source files, candidates, and
                complete response cache entries remain in local staging for up to 24 hours.
              </p>
              <p className="translation-linguistic-boundary">{LINGUISTIC_LABEL}</p>
            </section>
            <div className="translation-primary-action">
              <button
                type="button"
                className="btn primary"
                disabled={
                  job.running ||
                  job.preflight.status === 'loading' ||
                  job.preflight.status === 'error' ||
                  job.preflight.reviewPages > 0 ||
                  Boolean(job.configError)
                }
                onClick={() => void job.start()}
              >
                {job.preflight.status === 'loading' ? 'Checking pages…' : 'Prepare translation'}
              </button>
              <button
                type="button"
                className="btn ghost"
                disabled={job.running}
                onClick={() => void job.refreshPreflight()}
              >
                Run preflight again
              </button>
            </div>
          </>
        ) : (
          <>
            <section className="translation-section" aria-labelledby="translation-progress-title">
              <div className="translation-section-heading">
                <h3 id="translation-progress-title">Page progress</h3>
                <span>{manifest.targetLanguage.toUpperCase()}</span>
              </div>
              <div className="translation-guarantees" aria-label="Translation guarantees">
                {job.guarantees.map((label) => (
                  <span key={label}>{label}</span>
                ))}
                {!job.guarantees.includes(LINGUISTIC_LABEL) && <span>{LINGUISTIC_LABEL}</span>}
              </div>
              <ul className="translation-page-list">
                {job.rows.map((row, index) => {
                  const page = currentPages.get(row.pageId)
                  const selected = job.focusedIssue?.pageId === row.pageId
                  return (
                    <li key={row.pageId}>
                      <button
                        ref={(node) => {
                          if (node) pageRefs.current.set(row.pageId, node)
                          else pageRefs.current.delete(row.pageId)
                        }}
                        type="button"
                        className={`translation-page-row${selected ? ' selected' : ''}`}
                        aria-current={selected ? 'true' : undefined}
                        onClick={() => job.focusIssue(row.pageId, page?.issues[0]?.code)}
                      >
                        <span
                          className={`translation-state-marker ${row.state.replaceAll(' ', '-')}`}
                          aria-hidden="true"
                        />
                        <span className="translation-page-main">
                          <strong>Page {index + 1}</strong>
                          <span>{displayPageState(row)}</span>
                        </span>
                        <span className="translation-attempts">
                          {row.attempts !== null
                            ? `${row.attempts} request ${row.attempts === 1 ? 'attempt' : 'attempts'} this session`
                            : page?.responseHash
                              ? 'Cached result · prior attempts unavailable'
                              : 'No provider request yet'}
                        </span>
                        {page && page.issues.length > 0 && (
                          <span className="translation-issues">
                            {page.issues.map((issue, issueIndex) => (
                              <span
                                key={`${issue.code}:${issueIndex}`}
                                className={`translation-issue ${issue.severity}${
                                  selected && job.focusedIssue?.issueCode === issue.code
                                    ? ' focused'
                                    : ''
                                }`}
                              >
                                <span>
                                  <code>{issue.code}</code>
                                  <strong>{issue.severity}</strong>
                                </span>
                                <small>{issue.message}</small>
                              </span>
                            ))}
                          </span>
                        )}
                      </button>
                    </li>
                  )
                })}
              </ul>
            </section>
            <div className="translation-actions">
              <button
                type="button"
                className="btn ghost"
                disabled={!job.controls?.canCancel}
                onClick={() => void job.cancel()}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn ghost"
                disabled={!job.controls?.canRetry}
                onClick={() => void job.retryFailed()}
              >
                Retry failed
              </button>
              {manifest.state === 'applied' ? (
                <button
                  type="button"
                  className="btn ghost"
                  disabled={!job.controls?.canDiscard}
                  onClick={() => void job.discard()}
                >
                  Delete job record
                </button>
              ) : (
                <button
                  type="button"
                  className="btn ghost"
                  disabled={!job.controls?.canDiscard}
                  onClick={() => void job.discard()}
                >
                  Discard
                </button>
              )}
              <button
                type="button"
                className="btn primary translation-apply"
                disabled={!job.controls?.canApply}
                onClick={() => void job.apply()}
              >
                Apply all accepted pages
              </button>
            </div>
          </>
        )}

        <div
          className="translation-live-status"
          aria-live="polite"
          aria-atomic="true"
          data-progress={progressKey}
        >
          {job.running
            ? `Translation preparation is in progress. ${progressAnnouncement}`
            : manifest
              ? `Translation job is ${manifest.state}. ${progressAnnouncement}`
              : job.preflight.status === 'ready'
                ? 'Preflight is ready.'
                : ''}
        </div>
      </div>
    </aside>
  )
}
