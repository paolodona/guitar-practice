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

const LOWEST_HZ = 55; // B standard's low string is 61.7
const HIGHEST_HZ = 1300; // fret 19 of the high E is 988
const WINDOW_S = 0.034;
const SILENCE_RMS = 0.006;
const UNCLEAR = 0.15; // YIN's threshold: above it there is no one clear pitch
const FRAME_MS = 35;

/**
 * YIN pitch detection over the newest samples of *samples*.
 * @returns {{hz: number, rms: number} | null} null for silence or no clear pitch
 */
export function detect(samples, sampleRate) {
  const window = Math.round(WINDOW_S * sampleRate);
  const longest = Math.min(Math.floor(sampleRate / LOWEST_HZ), samples.length - window);
  const shortest = Math.floor(sampleRate / HIGHEST_HZ);
  const from = samples.length - window - longest;
  let energy = 0;
  for (let i = 0; i < window; i++) energy += samples[from + longest + i] ** 2;
  const rms = Math.sqrt(energy / window);
  if (rms < SILENCE_RMS) return null;
  const d = new Float32Array(longest + 1);
  d[0] = 1;
  let sum = 0;
  for (let lag = 1; lag <= longest; lag++) {
    let diff = 0;
    for (let i = from; i < from + window; i++) {
      const x = samples[i] - samples[i + lag];
      diff += x * x;
    }
    sum += diff;
    d[lag] = sum > 0 ? (diff * lag) / sum : 1;
  }
  for (let lag = shortest; lag < longest; lag++) {
    if (d[lag] >= UNCLEAR) continue;
    while (lag + 1 < longest && d[lag + 1] < d[lag]) lag++;
    const [a, b, c] = [d[lag - 1], d[lag], d[lag + 1]];
    return { hz: sampleRate / (lag + (a - c) / (2 * (a - 2 * b + c) || 1)), rms };
  }
  return null;
}

export function midiOf(hz) { return 69 + 12 * Math.log2(hz / 440); }

/**
 * Turns frames into notes: one event per note played, never one for a note still ringing.
 *
 * A note counts once it has held for a few frames, and then only if it is a different pitch from
 * the last one or was struck again. The note being waited for (`expect`) needs 3 frames (about a
 * tenth of a second); any other needs 6, because sliding or lifting off passes through wrong
 * notes that nobody played.
 */
export class NoteTracker {
  constructor(onNote) {
    this.onNote = onNote;
    this.expect = null;
    this.reset();
  }

  reset() {
    this.candidate = null;
    this.held = 0;
    this.heardAt = 0;
    this.sounding = null; // the note last reported, while it still rings
    this.since = 0; // when it was first heard
    this.quietest = 0;
  }

  frame(sound, now) {
    if (!sound) { this.reset(); return; }
    const exact = midiOf(sound.hz);
    const note = Math.round(exact);
    if (Math.abs(exact - note) > 0.4) { this.held = 0; return; }
    if (note !== this.candidate) { this.candidate = note; this.held = 0; }
    if (this.held === 0) this.heardAt = now;
    this.held += 1;
    if (note === this.sounding) {
      this.quietest = Math.min(this.quietest, sound.rms);
      if (sound.rms > this.quietest * 1.8 && sound.rms > SILENCE_RMS * 1.5) { // struck again
        this.sounding = null;
        this.held = 1;
        this.heardAt = now;
      }
      return;
    }
    if (this.held < (note === this.expect ? 3 : 6)) return;
    this.sounding = note;
    this.since = this.heardAt;
    this.quietest = sound.rms;
    this.onNote(note, this.since);
  }
}

/** The microphone, unprocessed: a phone's voice clean-up would gate and bend a guitar. */
export async function listen(ctx, tracker, { mediaDevices = globalThis.navigator?.mediaDevices } = {}) {
  if (!mediaDevices || !mediaDevices.getUserMedia) throw new Error('no microphone');
  const stream = await mediaDevices.getUserMedia({
    audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
  });
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 8192;
  const source = ctx.createMediaStreamSource(stream);
  source.connect(analyser);
  const buffer = new Float32Array(analyser.fftSize);
  const timer = setInterval(() => {
    analyser.getFloatTimeDomainData(buffer);
    tracker.frame(detect(buffer, ctx.sampleRate), performance.now());
  }, FRAME_MS);
  return () => {
    clearInterval(timer);
    source.disconnect();
    for (const track of stream.getTracks()) track.stop();
    tracker.reset();
  };
}
