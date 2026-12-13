import { ArchiveIcon, FileIcon } from '../icons-file'
import { ChevronDownIcon } from '../icons'
import { Menu } from '../menu/Menu'
import { MenuItem } from '../menu/MenuItem'
import { useMenu } from '../menu/useMenu'

const EXPORT_LABEL = 'Export'
const EXPORT_PDF_LABEL = 'Export PDF'
const EXPORT_ZIP_LABEL = 'Export ZIP'
const CARET_SIZE = 14

interface ExportMenuProps {
  isDisabled: boolean
  onExportPdf: () => void
  onExportZip: () => void
}

export function ExportMenu({
  isDisabled,
  onExportPdf,
  onExportZip
}: ExportMenuProps): React.JSX.Element {
  const { isOpen, anchorRef, toggleMenu, closeMenu } = useMenu()

  const exportPdfAndClose = (): void => {
    closeMenu()
    onExportPdf()
  }
  const exportZipAndClose = (): void => {
    closeMenu()
    onExportZip()
  }

  return (
    <div className="menu-anchor" ref={anchorRef}>
      <button
        className="btn glass trailing-icon"
        aria-haspopup="menu"
        aria-expanded={isOpen}
        onClick={toggleMenu}
        disabled={isDisabled}
      >
        {EXPORT_LABEL}
        <ChevronDownIcon size={CARET_SIZE} />
      </button>
      {isOpen && (
        <Menu label={EXPORT_LABEL}>
          <MenuItem label={EXPORT_PDF_LABEL} icon={<FileIcon />} onSelect={exportPdfAndClose} />
          <MenuItem label={EXPORT_ZIP_LABEL} icon={<ArchiveIcon />} onSelect={exportZipAndClose} />
        </Menu>
      )}
    </div>
  )
}
