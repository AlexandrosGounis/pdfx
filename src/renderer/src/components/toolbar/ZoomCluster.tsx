import { MinusIcon, PlusIcon } from '../icons'

const ZOOM_ICON_SIZE = 14
const PERCENT_SCALE = 100

interface ZoomClusterProps {
  zoom: number
  onZoomIn: () => void
  onZoomOut: () => void
  onZoomReset: () => void
}

export function ZoomCluster({
  zoom,
  onZoomIn,
  onZoomOut,
  onZoomReset
}: ZoomClusterProps): React.JSX.Element {
  return (
    <div className="zoom-cluster">
      <button className="icon-btn" title="Zoom out" onClick={onZoomOut}>
        <MinusIcon size={ZOOM_ICON_SIZE} />
      </button>
      <button className="zoom-value" title="Reset zoom" onClick={onZoomReset}>
        {Math.round(zoom * PERCENT_SCALE)}%
      </button>
      <button className="icon-btn" title="Zoom in" onClick={onZoomIn}>
        <PlusIcon size={ZOOM_ICON_SIZE} />
      </button>
    </div>
  )
}
