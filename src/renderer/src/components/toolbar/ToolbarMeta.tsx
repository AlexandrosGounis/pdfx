const DOCUMENT_NOUN = 'doc'
const PAGE_NOUN = 'page'
const PLURAL_SUFFIX = 's'

interface ToolbarMetaProps {
  documentCount: number
  pageCount: number
}

function formatCount(count: number, noun: string): string {
  return `${count} ${count === 1 ? noun : noun + PLURAL_SUFFIX}`
}

export function ToolbarMeta({ documentCount, pageCount }: ToolbarMetaProps): React.JSX.Element {
  return (
    <div className="toolbar-meta">
      <span>{formatCount(documentCount, DOCUMENT_NOUN)}</span>
      <span>{formatCount(pageCount, PAGE_NOUN)}</span>
    </div>
  )
}
