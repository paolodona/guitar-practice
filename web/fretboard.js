/**
 * fretboard.js — the fretboard trainer's round: what to call, and what an answer was. Pure.
 *
 * What I know (my usual time for a note, which are lit, the stage) is NOT worked out here: that is
 * `woodshed.fretboard` on the server, replayed from the answers. This file only chooses calls from
 * that state and compares a note with a call.
 */

export const ROUND = 20;
const WEAK = 10; // half a mixed round, and all a weak-spots round draws from
const FRESH = 5; // never played, or faded
const RETURN_AFTER = 3; // a missed note is called again this many calls later
const AGAIN = 5; // the slowest unlit notes a mixed round calls twice

const placeOf = (p) => `${p.string}.${p.fret}`;

/** The positions my current stage asks for. */
export function pool(state) { return state.positions.filter((p) => p.stage <= state.stage); }

/** Played but not lit, or lit and fading, slowest first; then the lit ones, slowest first. */
export function slowest(state) {
  return pool(state).filter((p) => p.answers > 0)
    .sort((a, b) => (Number(a.lit) - Number(b.lit)) || (b.usual_s - a.usual_s));
}

export function expected(state, p) { return p.usual_s ?? state.limits.start_s; }

function shuffled(list, rnd) {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** How many more notes to light to open the next stage; 0 when there is none to open. */
export function moreToOpen(state) {
  if (state.stage >= state.stages.length - 1) return 0;
  const { lit, total } = state.stages[state.stage];
  return Math.max(0, Math.ceil(state.limits.stage_share * total) - lit);
}

/** Reorder so no two calls in a row are the same sound: the second would still be ringing. */
function spread(calls) {
  const rest = [...calls];
  const out = [];
  while (rest.length) {
    const last = out[out.length - 1];
    let i = rest.findIndex((p) => !last || p.midi !== last.midi);
    if (i < 0) {
      // only repeats left: slot this one in where neither neighbour is the same sound
      const p = rest[0];
      const at = out.findIndex((q, k) => q.midi !== p.midi && (k === 0 || out[k - 1].midi !== p.midi));
      rest.shift();
      if (at < 0) out.push(p); else out.splice(at, 0, p);
      continue;
    }
    out.push(...rest.splice(i, 1));
  }
  return out;
}

/** Fill up to *n* by going round *list* again: the first stage has only eight notes. */
function repeatTo(list, n, rnd) {
  const out = [];
  while (list.length && out.length < n) out.push(...shuffled(list, rnd));
  return out.slice(0, n);
}

/**
 * The calls of a round.
 *   mix    half my slowest notes, some I have never played or that have faded, the rest those I
 *          have gone longest without
 *   weak   only my slowest
 * In both, the notes not yet lit are called more often than the lit ones.
 *   sweep  every note of the stage once
 */
export function pickRound(state, kind, rnd = Math.random) {
  const all = pool(state);
  let picked;
  if (kind === 'sweep') picked = shuffled(all, rnd);
  else {
    const weak = slowest(state).slice(0, WEAK);
    const unlit = weak.filter((p) => !p.lit);
    if (kind === 'weak' && weak.length) picked = repeatTo([...unlit, ...weak], ROUND, rnd);
    else {
      const used = new Set(weak.map(placeOf));
      const fresh = shuffled(all.filter((p) => (p.answers === 0 || p.faded) && !used.has(placeOf(p))), rnd).slice(0, FRESH);
      for (const p of fresh) used.add(placeOf(p));
      // the others in order of how long ago they were played, so the whole stage keeps coming round
      // (more never-played ones only when there is nothing else to fill the round with)
      const others = shuffled(all.filter((p) => !used.has(placeOf(p))), rnd)
        .sort((a, b) => (Date.parse(a.last) || Infinity) - (Date.parse(b.last) || Infinity) || 0);
      const first = [...weak, ...fresh, ...unlit.slice(0, AGAIN)];
      picked = [...first, ...others.slice(0, Math.max(0, ROUND - first.length))];
      // a stage with few notes: fill the round, leaning to the unlit ones
      picked.push(...repeatTo([...unlit, ...picked], ROUND - picked.length, rnd));
    }
  }
  return spread(picked).map((p) => call(state, p, rnd));
}

/** One call: the position, how to name it, and which of the string's two octaves is meant. */
function call(state, p, rnd) {
  const twin = pool(state).some((q) => q.string === p.string && Math.abs(q.fret - p.fret) === 12);
  return {
    ...p,
    label: rnd() < 0.5 ? p.sharp : p.flat,
    octave: twin ? (p.fret >= 12 ? 'high' : 'low') : '',
    expected: expected(state, p),
  };
}

/** Call a missed note again a little later, in place of what was there. Never next to its own
 * sound, and not in a sweep, which promises every note once. Returns whether it was placed. */
export function comeBack(calls, at, kind) {
  const to = at + RETURN_AFTER;
  if (kind === 'sweep' || to >= calls.length) return false;
  const p = calls[at];
  if (calls[to - 1].midi === p.midi || calls[to + 1]?.midi === p.midi) return false;
  calls[to] = { ...p };
  return true;
}

/** What to say aloud, in two parts: "B flat", "A string, high". */
export function spoken(c, stringName) {
  const note = c.label.replace('♯', ' sharp').replace('♭', ' flat');
  return [note, `${stringName}${c.octave ? `, ${c.octave}` : ''}`];
}

/** Say the parts one by one with a *pause* between, since a voice runs "B, A string" together.
 * Stops as soon as the call is no longer *wanted*. */
export async function sayInTurn(parts, say, pause, wanted) {
  for (const [i, part] of parts.entries()) {
    if (i) await pause();
    if (!wanted()) return;
    await say(part);
  }
}

/** The pitch a position sounds at on this instrument. */
export function sounding(p, offsets) { return p.midi + offsets[p.string]; }

/**
 * Was that the note? A tap knows its string and fret; the microphone knows only the pitch.
 * An octave out is the right note in the wrong place: said, not counted as a miss.
 * @returns {{kind: 'hit'|'octave'|'string'|'wrong', higher?: boolean}}
 */
export function judge(c, offsets, { midi, tap = null }) {
  const want = sounding(c, offsets);
  if (tap) {
    if (tap.string === c.string && tap.fret === c.fret) return { kind: 'hit' };
    if (tap.string !== c.string) return { kind: midi === want ? 'string' : 'wrong' };
  } else if (midi === want) return { kind: 'hit' };
  if ((midi - want) % 12 === 0) return { kind: 'octave', higher: midi < want };
  return { kind: 'wrong' };
}

/** How long a call waits before it shows the answer. */
export function patience(c) { return Math.max(4, Math.min(9, 2.5 * c.expected)); }

/** Where "usual me" is after *t* seconds of finding notes, in calls (2.5 = halfway to the third). */
export function pacer(calls, t) {
  let left = t;
  for (let i = 0; i < calls.length; i++) {
    if (left < calls[i].expected) return i + left / calls[i].expected;
    left -= calls[i].expected;
  }
  return calls.length;
}
