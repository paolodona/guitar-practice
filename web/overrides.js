// web/overrides.js — a member's own settings for one song in one setlist (docs/09 tasks 3.4
// and 3.6): shift, tempo % and gain dB, `PUT /setlists/{id}/my-overrides/{song_id}`. Private to
// the person (no version bump, nobody is told); `null` clears a field so the owner's default (or
// the tuning-derived value) applies again. Ranges mirror the server's.

export const OVERRIDE_RANGES = {
  shift: { min: -6, max: 6, integer: true },
  tempo_pct: { min: 25, max: 150, integer: false },
  gain_db: { min: -24, max: 24, integer: false },
};

export const OVERRIDE_LABELS = { shift: 'Transpose', tempo_pct: 'Tempo', gain_db: 'Volume' };

/** Which layer supplied a value (`shift.source`): override > entry > derived. */
export function sourceLabel(source) {
  if (source === 'override') return 'Your own setting';
  if (source === 'entry') return 'Set by the setlist owner';
  if (source === 'derived') return 'From the setlist tuning';
  return '';
}

/** Validate one field. `raw` may be '' / null (clear), a number or a numeric string. Returns
 * `{body:{[field]:value}}` or `{error}`. */
export function overrideBody(field, raw) {
  const range = OVERRIDE_RANGES[field];
  if (!range) return { error: `Unknown setting ${field}` };
  if (raw === null || raw === undefined || raw === '') return { body: { [field]: null } };
  const value = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (!Number.isFinite(value)) return { error: 'Enter a number' };
  if (range.integer && !Number.isInteger(value)) return { error: 'Enter a whole number' };
  if (value < range.min || value > range.max) return { error: `Between ${range.min} and ${range.max}` };
  return { body: { [field]: value } };
}
