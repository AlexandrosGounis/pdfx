import { useCallback, useEffect, useRef, useState } from 'react'

const ESCAPE_KEY = 'Escape'
const CAPTURE_PHASE = true

export interface MenuControls {
  isOpen: boolean
  anchorRef: React.RefObject<HTMLDivElement | null>
  toggleMenu: () => void
  closeMenu: () => void
}

export function useMenu(): MenuControls {
  const [isOpen, setIsOpen] = useState(false)
  const anchorRef = useRef<HTMLDivElement | null>(null)
  const toggleMenu = useCallback(() => setIsOpen((wasOpen) => !wasOpen), [])
  const closeMenu = useCallback(() => setIsOpen(false), [])

  useEffect(() => {
    if (!isOpen) return
    const closeOnOutsidePress = (event: PointerEvent): void => {
      const isInside = event.target instanceof Node && anchorRef.current?.contains(event.target)
      if (!isInside) closeMenu()
    }
    const closeOnEscape = (event: KeyboardEvent): void => {
      if (event.key === ESCAPE_KEY) closeMenu()
    }
    document.addEventListener('pointerdown', closeOnOutsidePress, CAPTURE_PHASE)
    document.addEventListener('keydown', closeOnEscape, CAPTURE_PHASE)
    return () => {
      document.removeEventListener('pointerdown', closeOnOutsidePress, CAPTURE_PHASE)
      document.removeEventListener('keydown', closeOnEscape, CAPTURE_PHASE)
    }
  }, [isOpen, closeMenu])

  return { isOpen, anchorRef, toggleMenu, closeMenu }
}
