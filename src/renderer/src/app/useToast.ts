import { useCallback, useEffect, useRef, useState } from 'react'

const TOAST_VISIBLE_MS = 4000

type ToastTimer = ReturnType<typeof setTimeout>

export interface ToastControls {
  toastMessage: string | null
  showToast: (message: string) => void
}

export function useToast(): ToastControls {
  const [toastMessage, setToastMessage] = useState<string | null>(null)
  const hideTimer = useRef<ToastTimer | null>(null)

  const cancelHide = useCallback(() => {
    if (hideTimer.current) clearTimeout(hideTimer.current)
  }, [])

  const showToast = useCallback(
    (message: string) => {
      cancelHide()
      setToastMessage(message)
      hideTimer.current = setTimeout(() => setToastMessage(null), TOAST_VISIBLE_MS)
    },
    [cancelHide]
  )

  useEffect(() => cancelHide, [cancelHide])

  return { toastMessage, showToast }
}
