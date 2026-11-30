// The owner's choice to collapse the left navigation to icons, kept across visits.
// theme-boot.js applies it before first paint as <html data-nav="min">; main.js toggles it.

export const NAV_KEY = 'gator-nav';

/** @param {{ getItem(k: string): string|null }|undefined} storage */
export function navCollapsed(storage) {
  try { return storage?.getItem(NAV_KEY) === 'min'; } catch { return false; }
}

/** @param {{ setItem(k: string, v: string): void, removeItem(k: string): void }|undefined} storage @param {boolean} on */
export function saveNavCollapsed(storage, on) {
  try { on ? storage?.setItem(NAV_KEY, 'min') : storage?.removeItem(NAV_KEY); } catch { /* private mode */ }
}

/** Attributes for the toggle button in a given state. @param {boolean} collapsed */
export function navToggleAttrs(collapsed) {
  return { expanded: String(!collapsed), label: collapsed ? 'Expand sidebar' : 'Collapse sidebar to icons', title: collapsed ? 'Expand sidebar' : 'Collapse sidebar' };
}
