import type { ToolbarLeadingAction } from '../../features/toolbar-types'

const OPEN_LABEL = 'Open'

interface LeadingButtonProps {
  action: ToolbarLeadingAction | undefined
  isBusy: boolean
  onOpen: () => void
}

export function LeadingButton({ action, isBusy, onOpen }: LeadingButtonProps): React.JSX.Element {
  if (!action) {
    return (
      <button className="btn glass" onClick={onOpen} disabled={isBusy}>
        {OPEN_LABEL}
      </button>
    )
  }
  return (
    <button
      className={`btn glass${action.icon ? ' leading-icon' : ''}`}
      title={action.title}
      onClick={action.onTrigger}
      disabled={isBusy}
    >
      {action.icon}
      {action.label}
    </button>
  )
}
