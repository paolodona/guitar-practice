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
const NEW = 4; // the most notes shown for the first time in one round
const NEW_ASKS = [1, 5, 11]; // where a new note is asked: soon, then further apart
const PARTNER = 5; // calls from the step before the one being learnt
const NEAR = 2; // reviews from nearby frets in a step ...
const FAR = 1; // ... and from anywhere else: a jump up the neck is as hard as one across it
const REACH = 3; // how many frets beyond the step still count as nearby

const placeOf = (p) => `${p.string}.${p.fret}`;

/** The positions opened so far: earlier stages, and the steps of this one I have reached. */
export function pool(state) { return state.positions.filter((p) => p.open ?? p.stage <= state.stage); }

/** Enough of what I knew has gone quiet that a round only brings it back: after a break there is
 * no backlog and nothing new, just this until most of it is quick again. */
export function warmingUp(state) {
  const all = pool(state);
  const rusty = all.filter((p) => p.faded).length;
  return rusty >= Math.max(6, all.filter((p) => p.answers > 0).length / 4);
}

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

const when = (p) => Date.parse(p.last) || 0;

/** What most wants reviewing first: not lit (slowest first), then due, then longest ago. */
function ranked(list) {
  return [...list].sort((a, b) => (Number(a.lit) - Number(b.lit)) || (Number(!a.due) - Number(!b.due))
    || (a.lit ? when(a) - when(b) : (b.usual_s ?? 0) - (a.usual_s ?? 0)));
}

/** Never the same sound twice running, moving only the calls *free* allows. */
function apart(calls, free) {
  const fits = (at, midi) => calls[at - 1]?.midi !== midi && calls[at + 1]?.midi !== midi;
  for (let i = 1; i < calls.length; i++) {
    if (calls[i].midi !== calls[i - 1].midi) continue;
    const move = free(calls[i]) ? i : i - 1;
    if (!free(calls[move])) continue;
    const j = calls.findIndex((q, k) => Math.abs(k - move) > 1 && free(q)
      && fits(k, calls[move].midi) && fits(move, q.midi));
    if (j >= 0) [calls[move], calls[j]] = [calls[j], calls[move]];
  }
  return calls;
}

/**
 * A round inside a step: up to four new notes, each shown and then asked at widening gaps; the
 * step before; a few reviews, mostly from nearby; and what is left of the step still slow.
 */
function stepRound(state, all, step, rnd) {
  const unseen = step.filter((p) => p.show);
  const shown = shuffled(unseen, rnd).slice(0, NEW);
  const inPlay = step.filter((p) => !p.show);
  const learning = ranked(inPlay.filter((p) => !p.lit));
  const partner = ranked(all.filter((p) => p.partner && !p.show));
  const others = ranked(all.filter((p) => !step.includes(p) && !p.partner && !p.show));
  const frets = step.map((p) => p.fret);
  const near = (p) => p.fret >= Math.min(...frets) - REACH && p.fret <= Math.max(...frets) + REACH;
  const review = [...others.filter(near).slice(0, NEAR), ...others.filter((p) => !near(p)).slice(0, FAR)];
  const known = [...learning, ...learning, ...inPlay, ...partner];
  const meet = (p) => ({ ...call(state, p, rnd), meet: true, expected: 0 });

  if (!known.length && !review.length) { // nothing to mix them with yet: show them all, then ask
    const asked = spread(repeatTo(shown, ROUND, rnd));
    return [...shown.map(meet), ...asked.map((p) => call(state, p, rnd))];
  }
  const room = ROUND - shown.length * NEW_ASKS.length;
  const rest = [...review, ...learning, ...learning, ...partner.slice(0, PARTNER)].slice(0, room);
  rest.push(...repeatTo(known.length ? known : review, room - rest.length, rnd));

  const slots = Array(ROUND).fill(null);
  const first = shown.map((p, i) => NEW_ASKS.map((want) => {
    let at = want + 2 * i;
    while (slots[at % ROUND]) at++;
    slots[at % ROUND] = p;
    return at % ROUND;
  })[0]);
  const others_ = shuffled(rest, rnd);
  for (let i = 0; i < ROUND; i++) slots[i] ??= others_.pop();
  const calls = slots.filter(Boolean).map((p) => call(state, p, rnd));
  // shown one call before it is first asked; from the back, so earlier places do not move
  shown.map((p, i) => ({ p, at: Math.max(0, first[i] - 1) })).sort((a, b) => b.at - a.at)
    .forEach(({ p, at }) => calls.splice(at, 0, meet(p)));
  const fixed = new Set(shown.map(placeOf));
  return apart(calls, (c) => !c.meet && !fixed.has(placeOf(c)));
}

/**
 * The calls of a round.
 *   mix    half my slowest notes, some I have never played or that have faded, the rest those I
 *          have gone longest without
 *   weak   only my slowest
 * In both, the notes not yet lit are called more often than the lit ones.
 *
 * A mix is shaped by where I am: warming up after a break (only what has gone quiet), else
 * learning a step (see stepRound), else everything opened, the due ones first.
 *   sweep  every note of the stage once
 */
export function pickRound(state, kind, rnd = Math.random) {
  const all = pool(state);
  let picked;
  if (kind === 'mix' && warmingUp(state)) {
    const rusty = ranked(all.filter((p) => p.faded));
    picked = rusty.length >= ROUND ? rusty.slice(0, ROUND) : repeatTo(rusty, ROUND, rnd);
  } else if (kind === 'mix' && all.some((p) => p.now || p.show)) {
    const current = all.filter((p) => p.now);
    return stepRound(state, all, current.length ? current : all.filter((p) => p.show), rnd);
  } else if (kind === 'sweep') picked = shuffled(all, rnd);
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
        .sort((a, b) => (Number(!a.due) - Number(!b.due))
          || (Date.parse(a.last) || Infinity) - (Date.parse(b.last) || Infinity) || 0);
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
  if (kind === 'sweep' || to >= calls.length || calls[to].meet) return false;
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
