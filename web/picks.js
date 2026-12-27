/**
 * picks.js — what was last chosen on each of the neck's pages, so that a page opens as I left it and
 * one page can open another on something ("see E minor on the neck"). Kept in this browser and
 * nowhere else; without storage it lasts until the page is reloaded.
 */

const kept = new Map();

export function picksOf(page, start) {
  try {
    return { ...start, ...(kept.get(page) ?? JSON.parse(localStorage.getItem(`practice.${page}`) ?? '{}')) };
  } catch { return { ...start }; }
}

/** Remember *some* of a page's picks, on top of those it has. */
export function pick(page, some) {
  const all = picksOf(page, {});
  Object.assign(all, some);
  kept.set(page, all);
  try { localStorage.setItem(`practice.${page}`, JSON.stringify(all)); } catch { /* until a reload */ }
}
