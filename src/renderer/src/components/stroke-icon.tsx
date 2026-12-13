import { DEFAULT_SIZE, DEFAULT_STROKE_WIDTH, type IconProps } from './icon-base'

interface StrokeIconProps extends IconProps {
  children: React.ReactNode
}

export function StrokeIcon({
  size = DEFAULT_SIZE,
  strokeWidth = DEFAULT_STROKE_WIDTH,
  children
}: StrokeIconProps): React.JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {children}
    </svg>
  )
}
