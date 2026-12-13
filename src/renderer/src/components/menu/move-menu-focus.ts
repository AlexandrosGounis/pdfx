const MENU_ITEM_SELECTOR = '[role="menuitem"]:not(:disabled)'
const FOCUS_STEP_BY_KEY: Partial<Record<string, number>> = { ArrowDown: 1, ArrowUp: -1 }

function listMenuItems(menu: HTMLElement): HTMLElement[] {
  return Array.from(menu.querySelectorAll<HTMLElement>(MENU_ITEM_SELECTOR))
}

export function focusFirstMenuItem(menu: HTMLElement): void {
  listMenuItems(menu).at(0)?.focus()
}

export function moveMenuFocus(event: React.KeyboardEvent<HTMLElement>): void {
  const focusStep = FOCUS_STEP_BY_KEY[event.key]
  if (focusStep === undefined) return
  event.preventDefault()
  const items = listMenuItems(event.currentTarget)
  const focusedIndex = items.findIndex((item) => item === document.activeElement)
  const nextIndex = (focusedIndex + focusStep + items.length) % items.length
  items.at(nextIndex)?.focus()
}
