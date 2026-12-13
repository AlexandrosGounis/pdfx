import { useEffect, useRef } from 'react'
import { focusFirstMenuItem, moveMenuFocus } from './move-menu-focus'
import './menu.css'

interface MenuProps {
  label: string
  children: React.ReactNode
}

export function Menu({ label, children }: MenuProps): React.JSX.Element {
  const menuRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (menuRef.current) focusFirstMenuItem(menuRef.current)
  }, [])

  return (
    <div className="menu" role="menu" aria-label={label} ref={menuRef} onKeyDown={moveMenuFocus}>
      {children}
    </div>
  )
}
