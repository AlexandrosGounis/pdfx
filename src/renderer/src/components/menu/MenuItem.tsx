interface MenuItemProps {
  label: string
  icon: React.ReactNode
  onSelect: () => void
}

export function MenuItem({ label, icon, onSelect }: MenuItemProps): React.JSX.Element {
  return (
    <button className="menu-item" type="button" role="menuitem" onClick={onSelect}>
      {icon}
      {label}
    </button>
  )
}
