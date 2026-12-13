import { useMemo } from 'react'
import { FeatureHeaderActions } from '../../features/HeaderActions'
import { registeredToolbar } from '../../features/registry'
import { isWeb } from '../../platform/web/install'
import { BoltIcon } from '../icons'
import { ExportMenu } from './ExportMenu'
import { LeadingButton } from './LeadingButton'
import { StarLink } from './StarLink'
import { ToolbarMeta } from './ToolbarMeta'
import { ZoomCluster } from './ZoomCluster'
import './toolbar.css'

interface ToolbarProps {
  documentCount: number
  pageCount: number
  isBusy: boolean
  zoom: number
  isAiOpen: boolean
  isAiEnabled: boolean
  onZoomIn: () => void
  onZoomOut: () => void
  onZoomReset: () => void
  onOpen: () => void
  onExportPdf: () => void
  onExportZip: () => void
  onToggleAi: () => void
}

const IS_MAC = window.api.platform === 'darwin'
const TOOLBAR_CLASS = IS_MAC ? 'toolbar mac' : 'toolbar'
const AI_ICON_SIZE = 18

export function Toolbar({
  documentCount,
  pageCount,
  isBusy,
  zoom,
  isAiOpen,
  isAiEnabled,
  onZoomIn,
  onZoomOut,
  onZoomReset,
  onOpen,
  onExportPdf,
  onExportZip,
  onToggleAi
}: ToolbarProps): React.JSX.Element {
  const { leadingAction, hidesStarLink } = useMemo(registeredToolbar, [])
  const hasDocuments = documentCount > 0
  return (
    <header className={TOOLBAR_CLASS}>
      <LeadingButton action={leadingAction} isBusy={isBusy} onOpen={onOpen} />
      {hasDocuments && <ToolbarMeta documentCount={documentCount} pageCount={pageCount} />}
      <div className="toolbar-spacer" />
      {hasDocuments && (
        <ZoomCluster
          zoom={zoom}
          onZoomIn={onZoomIn}
          onZoomOut={onZoomOut}
          onZoomReset={onZoomReset}
        />
      )}
      <ExportMenu
        isDisabled={isBusy || !hasDocuments}
        onExportPdf={onExportPdf}
        onExportZip={onExportZip}
      />
      <FeatureHeaderActions />
      {isWeb && !hidesStarLink && <StarLink />}
      {isAiEnabled && (
        <button
          className={`btn glass square ai-btn${isAiOpen ? ' active' : ''}`}
          title="AI assistant"
          onClick={onToggleAi}
        >
          <BoltIcon size={AI_ICON_SIZE} />
        </button>
      )}
    </header>
  )
}
