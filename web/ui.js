/**
 * ui.js — markup helpers for the shared components in web/ui.css (docs/11 B).
 *
 * Only what more than one screen draws the same way lives here; everything is pure (strings in,
 * a string out) so web/tests/test_ui_components.mjs can run it under node.
 */

export function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

/** Days since *iso* (a last_practised timestamp), or null if never. */
export function daysSince(iso, now = Date.now()) {
  if (!iso) return null;
  return Math.max(0, Math.floor((now - new Date(iso).getTime()) / 86400000));
}

/** "today" / "yesterday" / "N days" / "N weeks", or null for never: when something was last
 * practised, worded the same on the song list and on a song's section list
 * (design/Dashboard.dc.html's examples: "yesterday", "16 days", "4 days"). */
export function relativeLabel(iso, now = Date.now()) {
  const days = daysSince(iso, now);
  if (days === null) return null;
  if (days === 0) return 'today';
  if (days === 1) return 'yesterday';
  if (days < 14) return `${days} days`;
  const weeks = Math.floor(days / 7);
  return `${weeks} week${weeks === 1 ? '' : 's'}`;
}

/**
 * The top bar every screen opens with: a 44px ‹ back link, the title with an optional sub line,
 * then optionally `end` (trusted markup, e.g. range chips) and a 44px ⋯ button.
 *
 * @param {{back: string, backLabel?: string, title: string, sub?: string,
 *          more?: string, moreLabel?: string, end?: string}} opts
 *   `more` is the attribute the ⋯ button carries for the screen to find it (e.g. 'data-more');
 *   leave it out for a screen with nothing behind ⋯.
 */
export function barHtml({ back, backLabel = 'Back', title, sub = '', more = '', moreLabel = 'More', end = '' }) {
  const label = escapeHtml(backLabel);
  return `<header class="ui-bar">`
    + `<a class="ui-back" href="${escapeHtml(back)}" aria-label="${label}" title="${label}">&#8249;</a>`
    + `<div class="ui-title"><div class="ui-title-name">${escapeHtml(title)}</div>`
    + (sub ? `<div class="ui-title-sub">${escapeHtml(sub)}</div>` : '')
    + `</div>`
    + (end ? `<div class="ui-bar-end">${end}</div>` : '')
    + (more ? `<button class="ui-more" type="button" ${more} aria-label="${escapeHtml(moreLabel)}">&#8943;</button>` : '')
    + `</header>`;
}
