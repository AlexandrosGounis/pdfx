import type { IconProps } from './icon-base'
import { StrokeIcon } from './stroke-icon'

export function FileIcon(props: IconProps): React.JSX.Element {
  return (
    <StrokeIcon {...props}>
      <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
      <path d="M14 2v4a2 2 0 0 0 2 2h4" />
    </StrokeIcon>
  )
}

export function ArchiveIcon(props: IconProps): React.JSX.Element {
  return (
    <StrokeIcon {...props}>
      <rect width="20" height="5" x="2" y="3" rx="1" />
      <path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8" />
      <path d="M10 12h4" />
    </StrokeIcon>
  )
}
