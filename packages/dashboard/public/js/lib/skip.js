/**
 * Handle the skip link's click: move focus to the main region instead of
 * letting `#main` reach the hash router and replace the current view.
 * Returns true when the event was the skip link and was handled.
 */
export function handleSkipClick(event, doc) {
  const target = event?.target;
  const el = target && typeof target.closest === 'function' ? target.closest('a.skip') : null;
  if (!el) return false;
  event.preventDefault();
  const main = doc.getElementById('main');
  if (main) main.focus();
  return true;
}
