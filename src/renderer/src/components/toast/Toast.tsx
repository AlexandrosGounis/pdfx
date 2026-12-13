import { AnimatePresence, motion } from 'framer-motion'
import './toast.css'

const HIDDEN = { opacity: 0, y: 12, scale: 0.96 }
const VISIBLE = { opacity: 1, y: 0, scale: 1 }
const TRANSITION = { duration: 0.22, ease: 'easeOut' } as const

interface ToastProps {
  message: string | null
}

export function Toast({ message }: ToastProps): React.JSX.Element {
  return (
    <AnimatePresence>
      {message && (
        <motion.div
          className="toast"
          role="status"
          initial={HIDDEN}
          animate={VISIBLE}
          exit={HIDDEN}
          transition={TRANSITION}
        >
          {message}
        </motion.div>
      )}
    </AnimatePresence>
  )
}
