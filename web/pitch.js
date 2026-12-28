/**
 * pitch.js — which note is the microphone hearing? For the fretboard trainer only.
 *
 * The rest of the app never listens to the playing (CLAUDE.md, "The tool never judges the
 * playing"); this is the one exception, and it answers one narrow question: what pitch is
 * sounding. It cannot say which string made it -- G string fret 2 and D string fret 7 are the
 * same sound -- and nothing here pretends to.
 *
 * `detect` and `NoteTracker` are pure, so web/tests/test_pitch.mjs runs them under node.
 */

/** What to listen for when nobody says: a guitar in B standard up to its fret 19, as MIDI notes. */
const GUITAR = [33, 85];
const WINDOW_S = 0.05;
const SETTLE_S = 0.03; // for the filters to forget where the buffer began
const SILENCE_RMS = 0.0003; // only digital silence: an unplugged electric is barely above the room
const UNCLEAR = 0.22; // YIN's threshold: above it there is no one clear pitch
const FRAME_MS = 35;
const NEARLY = 0.03; // a repeat this much worse than the best one there is, is an overtone's (docs/09)

const SURE = { frames: 5, cents: 25 }; // the note being waited for
const DOUBTFUL = { frames: 8, cents: 20 }; // any other: about 0.3 s, held as still as a string holds
const GAP = 3; // frames a note may drop out for (talk over it) and still be the same note
const AGAIN = 1.8; // times louder than it had faded to: struck again
const RING_MS = 4000;
const OVERTONES = new Set([12, 19, 24, 28, 31]); // semitones above a string that its ringing can leave

/** One second-order filter over *x*, in place (the usual cookbook forms, Q = 0.707). */
function filter(x, sampleRate, hz, high) {
  const w = (2 * Math.PI * hz) / sampleRate;
  const cos = Math.cos(w);
  const alpha = Math.sin(w) * Math.SQRT1_2;
  const a0 = 1 + alpha;
  const b1 = (high ? -(1 + cos) : 1 - cos) / a0;
  const b0 = Math.abs(b1) / 2;
  const a1 = (-2 * cos) / a0;
  const a2 = (1 - alpha) / a0;
  let [x1, x2, y1, y2] = [x[0], x[0], high ? 0 : x[0], high ? 0 : x[0]];
  for (let i = 0; i < x.length; i++) {
    const y = b0 * (x[i] + x2) + b1 * x1 - a1 * y1 - a2 * y2;
    x2 = x1; x1 = x[i]; y2 = y1; y1 = y;
    x[i] = y;
  }
}

/**
 * YIN pitch detection over the newest samples of *samples*, after removing what is below a guitar
 * (mains hum, handling) and above its fundamentals (hiss, pick noise, consonants).
 * @param {[number, number]} [range] the lowest and highest note there can be: a bass is looked for
 *   further down, and its overtones not at all
 * @param {(rms: number) => void} [level] told how loud it is after filtering, note or no note
 * @returns {{hz: number, rms: number} | null} null for silence or no clear pitch
 */
export function detect(samples, sampleRate, range = GUITAR, level = () => {}) {
  const [lowest, highest] = range.map(hzOf);
  const need = samplesNeeded(sampleRate, lowest);
  const x = Float32Array.from(samples.subarray(Math.max(0, samples.length - need)));
  filter(x, sampleRate, 70, true);
  filter(x, sampleRate, 70, true);
  filter(x, sampleRate, 1500, false);
  filter(x, sampleRate, 1500, false);
  const window = Math.round(WINDOW_S * sampleRate);
  const longest = Math.floor(sampleRate / lowest);
  const shortest = Math.floor(sampleRate / highest);
  const from = x.length - window - longest;
  let energy = 0;
  for (let i = 0; i < window; i++) energy += x[from + longest + i] ** 2;
  const rms = Math.sqrt(energy / window);
  level(rms);
  if (rms < SILENCE_RMS) return null;
  const d = new Float32Array(longest + 1);
  d[0] = 1;
  let sum = 0;
  for (let lag = 1; lag <= longest; lag++) {
    let diff = 0;
    for (let i = from; i < from + window; i += 2) { // every other one: nothing is left up there
      const e = x[i] - x[i + lag];
      diff += e * e;
    }
    sum += diff;
    d[lag] = sum > 0 ? (diff * lag) / sum : 1;
  }
  // The shortest repeat that is clear AND nearly the best: a strong third harmonic repeats well
  // enough to pass for the note, but never as well as the note itself.
  let best = 1;
  for (let lag = shortest; lag < longest; lag++) best = Math.min(best, d[lag]);
  const clear = Math.min(UNCLEAR, best + NEARLY);
  for (let lag = shortest; lag < longest; lag++) {
    if (d[lag] >= clear) continue;
    while (lag + 1 < longest && d[lag + 1] < d[lag]) lag++;
    const [a, b, c] = [d[lag - 1], d[lag], d[lag + 1]];
    return { hz: sampleRate / (lag + (a - c) / (2 * (a - 2 * b + c) || 1)), rms };
  }
  return null;
}

function hzOf(midi) { return 440 * 2 ** ((midi - 69) / 12); }

function samplesNeeded(sampleRate, lowest) { return Math.ceil((WINDOW_S + SETTLE_S + 1 / lowest) * sampleRate); }

/** How far along a level meter *rms* is, 0 to 1: -70 dB (as good as silent) to -10 dB. */
export function meterShare(rms) { return Math.min(1, Math.max(0, (20 * Math.log10(rms || 1e-9) + 70) / 60)); }

export function midiOf(hz) { return 69 + 12 * Math.log2(hz / 440); }

/**
 * Turns frames into notes: one event per note played, never one for a note still ringing.
 *
 * What tells a string from a voice is that a fretted string holds its pitch and a voice glides,
 * even within one vowel. So a note counts once it has held still for a few frames: loosely and
 * briefly for the note being waited for (`expect`), strictly for any other, because a wrong
 * "wrong" costs a miss while a wrong note overheard late costs nothing. Measured in
 * docs/09-web-multiuser.md.
 */
export class NoteTracker {
  constructor(onNote) {
    this.onNote = onNote;
    this.expect = null;
    this.reset();
  }

  reset() {
    this.drop();
    this.gap = 0;
    this.sounding = null; // the note last reported, while it still rings
    this.since = 0; // when it was first heard
    this.quietest = 0;
    this.lastAt = -Infinity; // when it was last heard
  }

  drop() {
    this.candidate = null;
    this.recent = []; // its last few pitches
    this.heardAt = 0;
  }

  /** Hear the note now sounding as if it were new: what was heard so far was the app itself. */
  forgetSound() {
    this.sounding = null;
    this.drop();
  }

  frame(sound, now) {
    const exact = sound ? midiOf(sound.hz) : NaN;
    const note = Math.round(exact);
    if (!(Math.abs(exact - note) <= 0.4)) {
      this.gap += 1;
      if (this.gap > GAP) this.drop();
      return;
    }
    this.gap = 0;
    if (this.sounding !== null && now - this.lastAt < RING_MS
      && OVERTONES.has(note - this.sounding) && sound.rms <= this.quietest * AGAIN) {
      this.lastAt = now; // the same string, its fundamental gone first
      this.quietest = Math.min(this.quietest, sound.rms);
      return;
    }
    if (note !== this.candidate) {
      this.candidate = note;
      this.recent = [];
      this.heardAt = now;
    }
    this.recent.push(exact);
    if (this.recent.length > DOUBTFUL.frames) this.recent.shift();
    if (note === this.sounding && now - this.lastAt < RING_MS) {
      this.lastAt = now;
      this.quietest = Math.min(this.quietest, sound.rms);
      if (sound.rms <= this.quietest * AGAIN) return;
      this.sounding = null; // struck again
      this.recent = [exact];
      this.heardAt = now;
    }
    const { frames, cents } = note === this.expect ? SURE : DOUBTFUL;
    if (this.recent.length < frames) return;
    const held = this.recent.slice(-frames);
    if (Math.max(...held) - Math.min(...held) > cents / 100) return;
    this.sounding = note;
    this.since = this.heardAt;
    this.lastAt = now;
    this.quietest = sound.rms;
    this.onNote(note, this.since);
  }
}

/** The microphone, unprocessed: a phone's voice clean-up would gate and bend a string. *range* is
 * asked every time, so a change of tuning counts at once; *onFrame* gets every frame, for a meter. */
export async function listen(ctx, tracker, { range = () => GUITAR, onFrame = () => {}, mediaDevices = globalThis.navigator?.mediaDevices } = {}) {
  if (!mediaDevices || !mediaDevices.getUserMedia) throw new Error('no microphone');
  const stream = await mediaDevices.getUserMedia({
    audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
  });
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 2 ** Math.ceil(Math.log2(samplesNeeded(ctx.sampleRate, 20))); // for any instrument
  const source = ctx.createMediaStreamSource(stream);
  source.connect(analyser);
  const buffer = new Float32Array(analyser.fftSize);
  const timer = setInterval(() => {
    analyser.getFloatTimeDomainData(buffer);
    let rms = 0;
    const sound = detect(buffer, ctx.sampleRate, range(), (x) => { rms = x; });
    tracker.frame(sound, performance.now());
    onFrame({ rms, hz: sound?.hz ?? null });
  }, FRAME_MS);
  return () => {
    clearInterval(timer);
    source.disconnect();
    for (const track of stream.getTracks()) track.stop();
    tracker.reset();
  };
}
