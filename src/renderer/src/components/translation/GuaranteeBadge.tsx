import type { TranslationPageProvenance } from '../../app/useTranslationJob'

export const GUARANTEE_BADGE_LABELS = {
  passed: 'PDF structure passed',
  warning: 'Layout review advised',
  modified: 'Modified after check'
} as const

interface GuaranteeBadgeProps {
  provenance: TranslationPageProvenance
  onClick: () => void
}

export function GuaranteeBadge({ provenance, onClick }: GuaranteeBadgeProps): React.JSX.Element {
  return (
    <button
      type="button"
      className={`translation-guarantee-badge ${provenance.kind}`}
      aria-label={`${GUARANTEE_BADGE_LABELS[provenance.kind]}. Open translation details.`}
      title={GUARANTEE_BADGE_LABELS[provenance.kind]}
      onClick={(event) => {
        event.stopPropagation()
        onClick()
      }}
    >
      <span className="translation-guarantee-dot" aria-hidden="true" />
      <span>{GUARANTEE_BADGE_LABELS[provenance.kind]}</span>
    </button>
  )
}
