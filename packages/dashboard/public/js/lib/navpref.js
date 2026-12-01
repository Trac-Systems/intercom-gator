// The owner's choice to collapse the left navigation to the icon rail or expand it to labels, kept across visits.
// Without a choice the nav follows the window: labels from 1560 px, the 72 px icon rail below (phone layout from
// 999 px down has no left nav). theme-boot.js applies the same rule before first paint as <html data-nav="rail|full">;
// main.js toggles it. Rocket's page uses the same model (page/lib/navpref.js there).

export const NAV_KEY = 'gator-nav';
export const RAIL_QUERY = '(max-width:1559px)';

/** Saved choice: 'min', 'full' or null (follow the width). @param {{ getItem(k: string): string|null }|undefined} storage */
export function readNavPref(storage) {
  try { const v = storage?.getItem(NAV_KEY); return v === 'min' || v === 'full' ? v : null; } catch { return null; }
}

/** @param {{ setItem(k: string, v: string): void, removeItem(k: string): void }|undefined} storage @param {'min'|'full'|null} v */
export function saveNavPref(storage, v) {
  try { v ? storage?.setItem(NAV_KEY, v) : storage?.removeItem(NAV_KEY); } catch { /* private mode */ }
}

/** Shown state from the choice and whether the window is below 1560 px. @param {'min'|'full'|null} pref @param {boolean} narrow */
export const navMode = (pref, narrow) => (pref === 'min' || (pref !== 'full' && narrow) ? 'rail' : 'full');

/** The choice a click on the toggle stores: the opposite of what is shown. @param {'rail'|'full'} mode */
export const flipNav = (mode) => (mode === 'rail' ? 'full' : 'min');

/** Attributes for the toggle button in a given state. @param {boolean} collapsed */
export function navToggleAttrs(collapsed) {
  return { expanded: String(!collapsed), label: collapsed ? 'Expand sidebar' : 'Collapse sidebar to icons', title: collapsed ? 'Expand sidebar' : 'Collapse sidebar' };
}
