import { Fragment } from 'react'
import { registeredHeaderActions } from './registry'

export function FeatureHeaderActions(): React.JSX.Element | null {
  const actions = registeredHeaderActions()
  if (actions.length === 0) return null
  return (
    <>
      {actions.map((action) => {
        const button = (
          <button
            className={`btn glass${action.icon ? ' square' : ''}`}
            title={action.title ?? action.label}
            onClick={action.onTrigger}
          >
            {action.icon ?? action.label}
          </button>
        )
        return <Fragment key={action.id}>{action.render ? action.render(button) : button}</Fragment>
      })}
    </>
  )
}
