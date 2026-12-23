/**
 * player.js — the real-time WASM engine and the pass-detection contract.
 * D4's file (RealtimeEngine's body); this run folds what the plan calls
 * D7 into D4, so no separate unit builds pass detection as its own file.
 * BufferEngine (Phase 2's cache-backed engine) is stubbed only — not built
 * this phase; see CLAUDE.md's "Practice speeds are discrete" invariant and
 * the plan's "a stated exception, not a silent breach" note.
 *
 * ---- The pass-detection contract, and who owns which half ----
 * A pass counts when playback reaches the section end having started
 * within 250ms of the section's beginning, with no seek and no pause in
 * between (plan, ~lines 916-923) — or when it is stopped on purpose within
 * `tailToleranceS` of the end (`countTail`). RealtimeEngine — D4 — owns detecting
 * this against AudioContext.currentTime and fires it; screens/practice.js
 * — D6 — is a LISTENER ONLY:
 *
 *     engine.addEventListener('pass', (e) => { ...POST /api/rep... })
 *
 * D6 must not re-derive or second-guess "was this a pass" from its own
 * timers — the whole reason this split exists is so exactly one piece of
 * code decides that, and D4/D6 built independently (per D0's contract)
 * must not quietly duplicate or disagree about who owns it. `pass` fires
 * once per satisfying loop boundary, never once per raw timeupdate.
 *
 * How that boundary was observed through Phase 1: this engine had no
 * arbitrary seek/scrub method on its public surface (only play/pause/
 * restartSection), so every lap it played started at exactly one of two
 * positions: sample 0 of the loaded section (pre-roll included, on load
 * or restart) or `loopStartFrame` (every natural loop wrap, produced by
 * web/vendor/rubberband/worklet.js, which owns the source samples and
 * reports each wrap with the worklet's own `currentTime` — not
 * `performance.now()`, which does not exist inside AudioWorkletGlobalScope).
 * Both of those starting positions were exactly the section's beginning,
 * not merely close to it, so "started within 250ms" was structurally
 * satisfied rather than measured against a tolerance window.
 *
 * Phase 1.5's P1 adds seek(sourceSeconds) (waveform click-to-seek,
 * screens/practice.js) and that is no longer true — a seek can land
 * anywhere in the loaded slice, not only at the two qualifying positions.
 * seek() therefore disqualifies the in-flight lap exactly like pause()
 * does (this is PASS_START_TOLERANCE_S's reserved purpose, now live: see
 * the constant below), and relies on the SAME re-qualification _onBoundary()
 * already does for a post-pause resume — a fresh natural wrap re-arms the
 * next lap regardless of why the previous one was disqualified. No change
 * to _onBoundary() itself was needed for this; the state machine already
 * generalizes. What genuinely needs tracking, unchanged: pause() and now
 * seek() disqualify whatever lap is in flight; a fresh natural wrap
 * re-qualifies the next one. See _onBoundary() below.
 *
 * ---- Units ----
 * setSpeedPct takes a PERCENT (50.0 = 50%) — CLAUDE.md: "speed is a
 * percent everywhere except clock.Render.speed", and Render's fraction
 * form is server-side only. This file is entirely on the percent side of
 * that boundary and must never see or produce the 0.4-1.0 fraction.
 *
 * ---- Implementation shape ----
 * The actual AudioWorkletProcessor lives at
 * web/vendor/rubberband/worklet.js — a worklet can only be loaded from
 * its own script URL (audioWorklet.addModule), never imported here as a
 * normal ES module, and it is documented in full there (message
 * protocol, the pull-driven feed loop, the start-of-stream warm-up
 * drop). This file: decodes the section's audio, slices the span the
 * worklet needs, drives that message protocol, and turns the worklet's
 * loop-boundary reports into (or withholds) the 'pass' event.
 */

import { rawFetch } from './api.js';
import { MIN_SPEED_PCT, MAX_SPEED_PCT } from './ladder.js';

/**
 * @typedef {Object} SectionLoad
 * @property {string} sectionId
 * @property {string} audioUrl - GET /api/audio/<slug>, range-served (see
 *   server.py's _audio / _send_file — seekable via byte-range requests)
 * @property {number} startS - source seconds, section start (pre-roll NOT
 *   included — clock.py's Render.start_s)
 * @property {number} endS - source seconds, section end (Render.end_s)
 * @property {number} preRollS - source seconds of lead-in rendered ahead
 *   of startS (Render.pre_roll_s)
 * @property {boolean} [preRollEveryPass] - Phase 1, G2
 *   (clock.Render.pre_roll_every_pass, mirrored). false (default): the
 *   lead-in plays once, on load/restart, and every natural wrap loops from
 *   AFTER it (loopStartFrame = preRollS in sample frames). true: every
 *   wrap loops from sample 0 instead, replaying the lead-in each pass.
 * @property {boolean} [loop] - Phase 1.5, R1. true (default): loops
 *   forever, fires 'pass' — practice.js's engine. false: plays through
 *   once and fires 'ended' instead of wrapping — screens/song.js's plain
 *   preview player. Never fires 'pass' by construction (see worklet.js's
 *   own module doc): this is the mechanism that lets that screen's
 *   transport never write a rep, not a check either file has to remember.
 * @property {number} [loudnessGainDb] - 0 (default): unity gain. Otherwise
 *   the per-song playback gain computed server-side (`payload.loudness_gain_db`,
 *   `server.py`'s `_song` handler, derived from `woodshed.loudness.gain_db` —
 *   never stored, only ever computed at request time) so songs measured at
 *   different source loudness sound similarly loud without manual volume
 *   riding. Applied at the SAME gain node(s) each engine already creates for
 *   its own purposes (RealtimeEngine's otherwise-unused pass-through, or
 *   BufferEngine's per-source/crossfade gain — see each engine's own note)
 *   rather than a new master-gain node, so nothing about the audio graph or
 *   the crossfade math changes shape. See CLAUDE.md's loudness-matching
 *   invariant: gain is applied at PLAYBACK time only, never baked into a
 *   stored file or the render cache — this field is the one place that
 *   happens.
 * @property {number} [clipOffsetS] - Phase 1.5, S3. 0 (default): audioUrl
 *   is the whole recording (GET /api/audio/<slug>), and startS/endS/
 *   preRollS already are absolute positions into it — the ordinary case.
 *   Non-zero: audioUrl is instead a CLIP that starts `clipOffsetS` seconds
 *   into the original recording (GET /api/stem/<slug>/<section>, the
 *   isolated-guitar clip `separate.isolate_guitar` cuts as
 *   `[start_s - pre_roll_s, end_s]` — so callers pass
 *   `clipOffsetS = max(0, section.start_s - preRollSourceSeconds)`,
 *   the same clamp `isolate_guitar` itself applies).
 *   `computeSliceFrames` (below) is the ONE place this offset is
 *   subtracted before slicing and added back before being stored as
 *   `_sliceStartS`/`_sliceEndS` — `seek(sourceSeconds)` takes an ABSOLUTE
 *   source-seconds position (the waveform's own coordinate, unaffected by
 *   which physical file backs playback), so those two fields must stay in
 *   that same absolute clock regardless of `clipOffsetS`, or a click on
 *   the waveform while playing the isolated clip would seek to the wrong
 *   place. This is CLAUDE.md's "two clocks" invariant, applied to a THIRD
 *   file-local clock (clip-relative frame position) rather than a second
 *   named one — same rule, same discipline: convert once, at this one
 *   boundary, never re-derive it elsewhere.
 */

/**
 * How far short of a section's end a deliberate stop still counts as a pass
 * (Paolo, 2026-12-23: "there might be a tail of a second or 2"). Source
 * seconds, since the tail belongs to the recording: 3s, or a tenth of a
 * section shorter than 30s so a short lick has to be nearly finished.
 */
export function tailToleranceS(startS, endS) {
  return Math.min(3, (endS - startS) * 0.1);
}

function inTail(section, sourceS) {
  return !!section && sourceS != null && sourceS >= section.endS - tailToleranceS(section.startS, section.endS);
}

/**
 * `section.loudnessGainDb` (a dB value) to a linear gain multiplier a
 * GainNode's `.gain` actually wants. Pure, exported for the same
 * test-without-a-DOM reason `computeSliceFrames` is.
 * @param {number} db
 * @returns {number}
 */
export function dbToLinear(db) {
  return 10 ** (db / 20);
}

/**
 * The one function that knows how a SectionLoad's absolute source-second
 * bounds become frame indices into a buffer that may itself start
 * `clipOffsetS` seconds into the original recording — see the typedef
 * above. Pure and exported so it can be tested directly (this repo has no
 * DOM library to drive a real decodeAudioData/AudioWorkletNode through —
 * same trade `computeSeekPosition` in screens/practice.js already made).
 * `decodedLength` is the fetched buffer's own frame count, needed to clamp
 * `endFrame` the same way `loadSection` always has.
 * @param {SectionLoad} section
 * @param {number} sr
 * @param {number} decodedLength
 */
export function computeSliceFrames(section, sr, decodedLength) {
  const offsetS = section.clipOffsetS || 0;
  // [start_s - pre_roll_s, end_s] in SOURCE seconds -> sample indices,
  // re-based onto the fetched buffer's own t=0 (offsetS seconds later
  // than the recording's own t=0) — CLAUDE.md's two-clock rule: everything
  // in this line starts as source time, converted to slice-relative here
  // and nowhere else.
  let rawStartFrame = Math.round((section.startS - section.preRollS - offsetS) * sr);
  let loopStartFrame = Math.round(section.preRollS * sr);
  if (rawStartFrame < 0) {
    // The pre-roll would reach before the start of whatever was fetched
    // (the source file's own start when offsetS is 0; the isolated clip's
    // own start otherwise — isolate_guitar clamps identically server-side,
    // so this is the expected case for a guitar-only clip, not only an
    // edge case). Clamp the slice to what actually exists and shrink the
    // lead-in played to match, rather than reading negative indices or
    // silently moving the section's start to compensate.
    loopStartFrame += rawStartFrame; // rawStartFrame is negative here
    rawStartFrame = 0;
  }
  if (section.preRollEveryPass) {
    // G2: every wrap replays the lead-in, so it always loops from the
    // very start of what was sliced -- overrides whatever the "skip the
    // pre-roll" computation above landed on, clamped or not.
    loopStartFrame = 0;
  }
  const endFrame = Math.min(Math.round((section.endS - offsetS) * sr), decodedLength);
  return {
    rawStartFrame,
    loopStartFrame,
    endFrame,
    // Converted back to ABSOLUTE source seconds (+offsetS) so seek()'s own
    // coordinate never has to know a clip offset exists at all.
    sliceStartS: rawStartFrame / sr + offsetS,
    sliceEndS: endFrame / sr + offsetS,
  };
}

// tuning.MAX_SHIFT (Python, src/woodshed/tuning.py) mirrored here — this
// file has no way to import a Python module, and the number is a design
// constant ("range-limited to ±6"), not something worth round-tripping
// through an endpoint just to avoid saying 6 twice.
const MAX_SHIFT = 6;

// The ladder runs 50-100% (CLAUDE.md); the slider this engine drives
// during "exploring" is documented as accepting any value in that same
// span (see player.js's stub JSDoc history) rather than only the
// ladder's discrete rungs — discreteness is a cache-rendering property
// (invariant: "practice speeds are discrete, so the renders are"), not a
// restriction on the live real-time engine.
// MIN_SPEED_PCT / MAX_SPEED_PCT (40-140%) come from ladder.js, which owns
// the range for every screen. The ladder's auto-advance still stops at the
// section's own target_speed (ladder.py's "nothing advances past
// target_speed"); the ceiling only bounds what a target or a manual
// speed_up press can reach.

// Phase 1.5, P1: seek() exists now, and the module doc's pass-detection
// contract requires "no seek ... in between" independently of where the
// seek landed — the opening docstring's "and" is deliberate, not "or".
// So this constant is STILL not read in a numeric comparison anywhere:
// disqualifying every seek, unconditionally, is a simpler and correct
// reading of that contract than re-qualifying a seek that happens to land
// within tolerance of the true beginning would be — a click a few pixels
// into the section is still a seek, not a restart. Left defined (not
// deleted) because it is still the number the contract's prose names, and
// because a future "a seek onto exactly loopStartFrame behaves like
// restartSection" refinement — not asked for here — would want it.
const PASS_START_TOLERANCE_S = 0.25;

/**
 * The compiled Rubber Band WASM module, shared across every
 * RealtimeEngine instance in the page — compiling it is real work
 * (parsing 265KB of WASM) and the bytes never change between sections or
 * engines, so there is exactly one compile no matter how many sections
 * get practised in one session.
 * @type {Promise<WebAssembly.Module> | null}
 */
let wasmModulePromise = null;

function getWasmModule() {
  if (!wasmModulePromise) {
    const url = new URL('./vendor/rubberband/rubberband.wasm', import.meta.url);
    wasmModulePromise = fetch(url)
      .then((res) => {
        if (!res.ok) {
          throw new Error(`player.js: fetch rubberband.wasm: ${res.status} ${res.statusText}`);
        }
        return res.arrayBuffer();
      })
      .then((bytes) => WebAssembly.compile(bytes));
  }
  return wasmModulePromise;
}

/**
 * `audioWorklet.addModule()` may be called only once per processor name
 * per BaseAudioContext (a second call throws). Track readiness per
 * context rather than globally, since a caller is free to construct more
 * than one AudioContext (each RealtimeEngine can own its own, or share
 * one passed in).
 * @type {WeakMap<AudioContext, Promise<void>>}
 */
const workletReady = new WeakMap();

function ensureWorkletModule(ctx) {
  let ready = workletReady.get(ctx);
  if (!ready) {
    const url = new URL('./vendor/rubberband/worklet.js', import.meta.url);
    ready = ctx.audioWorklet.addModule(url);
    workletReady.set(ctx, ready);
  }
  return ready;
}

/**
 * The real-time engine: WASM Rubber Band worklet (rubberband-wasm@3.3.0,
 * per docs/03-audio-engine.md's measured build choice), speed settable
 * live for dragging the slider. This is NOT the practice cache
 * (BufferEngine, below) — invariant 9 is knowingly not yet satisfied by
 * this engine; Phase 0's manual gate loops on it anyway (see the plan's
 * "a stated exception, not a silent breach").
 *
 * D4 must respect three constraints measured in docs/03-audio-engine.md:
 * the worklet instantiates its WebAssembly.Module synchronously in the
 * processor constructor (no glue code, no async init); preferredStartPad/
 * startDelay (2048 frames on R3, 2170 with a pitch shift, 1024 on R2)
 * belong in clock.py's conversion, not in this file; and `performance`
 * does not exist inside AudioWorkletGlobalScope.
 *
 * Fires:
 *   - 'pass' — CustomEvent<{sectionId: string}> — see the module doc's
 *     pass-detection contract above. Only ever fires for a `loop: true`
 *     section (the default; SectionLoad's own doc).
 *   - 'ended' — CustomEvent<{sectionId: string}> — Phase 1.5, R1: fires
 *     once when a `loop: false` section's single playthrough reaches its
 *     end. Structurally separate from 'pass' (the worklet's 'boundary'
 *     message, the only thing _onBoundary() reads, is never posted for a
 *     non-looping section — see worklet.js's own module doc) — a preview
 *     player cannot produce a 'pass' by forgetting a check here, because
 *     there is no check to forget.
 *   - 'error' — CustomEvent<{error: Error}> — NOT in D0's fixed contract;
 *     added here so a worklet crash (an AudioWorkletProcessor throwing
 *     after construction) is observable rather than silent. D6 is not
 *     required to listen to it — nothing about the fixed contract
 *     changes if it never does.
 * @extends EventTarget
 */
export class RealtimeEngine extends EventTarget {
  /** @param {AudioContext} [audioContext] - reused if supplied, else created */
  constructor(audioContext) {
    super();
    this._ownsContext = !audioContext;
    this.ctx = audioContext || new AudioContext();
    /** @type {AudioWorkletNode | null} */
    this._node = null;
    /** @type {GainNode | null} */
    this._gain = null;
    /** @type {SectionLoad | null} */
    this._section = null;
    this._speedPct = 100;
    this._semitones = 0;
    // Does the lap currently in flight still qualify as a pass? See the
    // module doc and _onBoundary() below for the full state machine.
    this._qualified = false;
    this._destroyed = false;
    /** The worklet's latest {frame, contextTime, playing}: the input frame
     *  audible at that AudioContext time. See sourcePosition(). */
    this._report = null;
  }

  /**
   * Fetch, decode and prepare *section* for looped playback. Resolves once
   * the worklet graph exists and play() can be called.
   * @param {SectionLoad} section
   * @returns {Promise<void>}
   */
  async loadSection(section) {
    if (this._destroyed) {
      throw new Error('RealtimeEngine.loadSection: engine already destroyed');
    }

    // A section change is a hard cut in this engine, not a crossfaded
    // hand-off — that is Phase 2's BufferEngine ("queue the new buffer,
    // start it at the exact currentTime the current loop ends"), not
    // this one's job.
    this._teardownNode();

    const res = await rawFetch(section.audioUrl);
    if (!res.ok) {
      throw new Error(`RealtimeEngine.loadSection: fetch ${section.audioUrl}: ${res.status} ${res.statusText}`);
    }
    const arrayBuffer = await res.arrayBuffer();
    const decoded = await this.ctx.decodeAudioData(arrayBuffer);

    // [start_s - pre_roll_s, end_s] in SOURCE seconds -> sample indices —
    // CLAUDE.md's two-clock rule (plus S3's third, clip-local one when
    // section.clipOffsetS is set — see computeSliceFrames's own doc).
    const sr = decoded.sampleRate;
    const { rawStartFrame, loopStartFrame, endFrame, sliceStartS, sliceEndS } =
      computeSliceFrames(section, sr, decoded.length);
    if (endFrame <= rawStartFrame) {
      throw new Error(
        'RealtimeEngine.loadSection: section end is at or before its start once clamped to the audio'
      );
    }

    // seek()'s coordinate conversion (Phase 1.5, P1): sourceSeconds is
    // absolute — position in the original file, CLAUDE.md's SourceSeconds
    // — and this is the only place that knows the mapping from that to a
    // frame offset within the worklet's own slice (rawStartFrame/sr,
    // fixed above, including the pre-roll-ran-off-the-start clamp). Store
    // the slice's own bounds in source seconds so seek() can clamp against
    // what is actually loaded, not the section's nominal, unclamped span.
    this._sampleRate = sr;
    this._sliceStartS = sliceStartS;
    this._sliceEndS = sliceEndS;
    this._loopStartFrame = loopStartFrame;
    this._sliceFrames = endFrame - rawStartFrame;
    this._report = null;

    const channels = decoded.numberOfChannels;
    const source = [];
    for (let c = 0; c < channels; c++) {
      source.push(decoded.getChannelData(c).slice(rawStartFrame, endFrame));
    }

    await ensureWorkletModule(this.ctx);
    const module = await getWasmModule();

    if (this.ctx.state === 'suspended') {
      await this.ctx.resume();
    }

    const speedFraction = this._speedPct / 100;
    const timeRatio = 1 / speedFraction; // output/input duration -- Rubber Band's own units, independent of pitchScale
    const pitchScale = Math.pow(2, this._semitones / 12);

    const node = new AudioWorkletNode(this.ctx, 'woodshed-rubberband', {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [channels],
      processorOptions: { module, source, channels, loopStartFrame, timeRatio, pitchScale, loop: section.loop },
    });
    const gain = this.ctx.createGain();
    gain.gain.value = dbToLinear(section.loudnessGainDb || 0);
    node.connect(gain).connect(this.ctx.destination);

    const ready = new Promise((resolve, reject) => {
      node.port.onmessage = (e) => this._onWorkletMessage(e.data, resolve);
      node.onprocessorerror = () => {
        const err = new Error('RealtimeEngine: AudioWorkletProcessor crashed');
        reject(err); // no-op if `ready` already settled
        this.dispatchEvent(new CustomEvent('error', { detail: { error: err } }));
      };
    });

    this._node = node;
    this._gain = gain;
    this._section = section;
    // Nothing can produce a boundary before play() is called (the
    // worklet gates on its own `playing` flag), so it is safe to arm the
    // very first lap here rather than in play().
    this._qualified = true;

    await ready;
  }

  /**
   * The rung currently audible. BufferEngine's own accessor of the same
   * name can lag what was last asked for (a render has to be built before
   * it can be heard); here a ratio change is instant, so the two are always
   * equal and `pending` is always false. Mirrored so a caller holding
   * whichever engine `createEngine()` handed it can read "what is actually
   * playing" without branching on which — the same reason the rest of this
   * class shares BufferEngine's shape.
   */
  get speedPct() { return this._speedPct; }

  /** The shift currently audible — BufferEngine's accessor, mirrored. */
  get semitones() { return this._semitones; }

  /** @see speedPct — always equal to it on this engine. */
  get targetSpeedPct() { return this._speedPct; }

  /** @see speedPct — always equal to `semitones` on this engine. */
  get targetSemitones() { return this._semitones; }

  /** Always false: this engine's changes take effect immediately. */
  get pending() { return false; }

  /**
   * @param {number} pct - percent, 50.0 means 50%; range 40-140
   *   (CLAUDE.md: "Practice speeds are discrete" governs the CACHE, not
   *   this slider — the real-time engine may take any value in range).
   */
  setSpeedPct(pct) {
    const clamped = Math.min(MAX_SPEED_PCT, Math.max(MIN_SPEED_PCT, pct));
    this._speedPct = clamped;
    if (this._node) {
      this._node.port.postMessage({ type: 'setRatio', ratio: 1 / (clamped / 100) });
    }
    this._announceRung();
  }

  /** @param {number} n - semitones, clamped to ±6 (tuning.MAX_SHIFT) */
  setSemitones(n) {
    const clamped = Math.min(MAX_SHIFT, Math.max(-MAX_SHIFT, Math.round(n)));
    this._semitones = clamped;
    if (this._node) {
      this._node.port.postMessage({ type: 'setPitch', scale: Math.pow(2, clamped / 12) });
    }
    this._announceRung();
  }

  /** BufferEngine's 'rung' event, mirrored — always already landed here.
   *  A screen can listen to one event name on either engine. */
  _announceRung() {
    this.dispatchEvent(new CustomEvent('rung', {
      detail: {
        speedPct: this._speedPct,
        semitones: this._semitones,
        targetSpeedPct: this._speedPct,
        targetSemitones: this._semitones,
        pending: false,
      },
    }));
  }

  /** Resume or start playback from the current position. */
  play() {
    this._requireNode('play');
    this._node.port.postMessage({ type: 'play' });
    // Deliberately does not touch _qualified: a first play() after
    // loadSection is already armed (see loadSection); a resume after
    // pause() stays disqualified until the next natural loop boundary
    // re-arms it (see _onBoundary) because it resumed mid-lap, not at
    // the section's beginning.
  }

  /**
   * Count the lap in flight if it is within `tailToleranceS` of the end. The
   * screen calls this before a DELIBERATE pause, restart or leave; it is not
   * part of pause() because HybridEngine pauses its engines on its own.
   */
  countTail() {
    if (!this._qualified || !this._report?.playing || !inTail(this._section, this.sourcePosition())) return;
    this._qualified = false;
    this.dispatchEvent(new CustomEvent('pass', { detail: { sectionId: this._section.sectionId } }));
  }

  /** Pause. Per the pass-detection contract, a pause before the section
   *  end disqualifies the pass in progress (bar `countTail`, above). */
  pause() {
    this._requireNode('pause');
    this._node.port.postMessage({ type: 'pause' });
    this._qualified = false;
  }

  /**
   * Seek to the section's pre-roll start and begin a fresh pass-detection
   * window (equivalent to a seek, for pass-detection purposes).
   *
   * FOUND LIVE 2026-09-10, fixed here: this engine keeps no local playing
   * flag of its own (module doc, decision 3 -- playback state lives only in
   * the worklet and, cosmetically, in screens/practice.js's own `playing`).
   * The worklet's 'restart' handler used to hardcode `playing = true`, so a
   * restart pressed while paused made the room audibly play regardless --
   * the foot-strip icon still said "paused", but sound came out. There is
   * nothing on THIS side to read "was it playing" from, so the caller (the
   * one place that already tracks it) must say so explicitly.
   * @param {boolean} [playing] - whether playback should be running after
   *   the restart; defaults to true only for a caller that doesn't say
   *   (matches this method's behaviour before *playing* existed).
   */
  restartSection(playing) {
    this._requireNode('restartSection');
    this._node.port.postMessage({ type: 'restart', playing: playing !== false });
    this._report = { frame: 0, contextTime: this.ctx.currentTime, playing: playing !== false };
    this._qualified = true; // back at the true beginning -- a fresh window starts now
  }

  /**
   * Jump to *sourceSeconds* (CLAUDE.md's SourceSeconds — absolute position
   * in the original file, the same clock section.startS/endS are in), and
   * disqualify the in-flight lap: see the module doc's pass-detection
   * contract and PASS_START_TOLERANCE_S's comment above for why this is
   * unconditional rather than tolerance-gated. Clamps to the loaded
   * slice's own bounds rather than throwing on an out-of-range value —
   * screens/practice.js's click math is expected to stay in range, but a
   * stray click just past either edge should still do something sane.
   * @param {number} sourceSeconds
   */
  seek(sourceSeconds) {
    this._requireNode('seek');
    const clampedS = Math.min(this._sliceEndS, Math.max(this._sliceStartS, sourceSeconds));
    const frame = Math.round((clampedS - this._sliceStartS) * this._sampleRate);
    this._node.port.postMessage({ type: 'seek', frame });
    // Reflected at once: the worklet's own report is one message away, and
    // extrapolating the pre-seek one would jump the playhead back for it.
    this._report = { frame, contextTime: this.ctx.currentTime, playing: !!this._report?.playing };
    this._qualified = false;
  }

  /**
   * Where the AUDIBLE output is, in SOURCE seconds, or null before the
   * worklet has reported. The worklet counts real output frames at the
   * current time ratio (worklet.js's playPos), so this lags its read
   * pointer by exactly what the stretcher is holding -- which is the
   * difference between the playhead and the music. Between ~23ms reports it
   * extrapolates at the current speed, wrapping at the loop the same way the
   * worklet does.
   * @returns {number | null}
   */
  sourcePosition() {
    const r = this._report;
    if (!r || !this._sampleRate) return null;
    let frame = r.frame;
    if (r.playing) frame += (this.ctx.currentTime - r.contextTime) * this._sampleRate * (this._speedPct / 100);
    const len = this._sliceFrames;
    if (frame >= len) {
      const lap = len - this._loopStartFrame;
      frame = this._section?.loop === false || lap <= 0
        ? len
        : this._loopStartFrame + ((frame - len) % lap);
    }
    return this._sliceStartS + frame / this._sampleRate;
  }

  /** Tear down the audio graph and worklet. No further events fire after this. */
  destroy() {
    if (this._destroyed) return;
    this._destroyed = true;
    this._teardownNode();
    if (this._ownsContext) {
      this.ctx.close().catch(() => {
        // already closed or never resumed -- nothing left to clean up
      });
    }
  }

  /**
   * A lap ended (the worklet's readPos reached the section end and
   * wrapped). Count it if nothing disqualified it since the last
   * boundary/restart/load, then re-arm: the lap that just began starts
   * at exactly loopStartFrame, by construction of this engine's looping
   * (see the module doc), so it is unconditionally eligible until
   * something disqualifies it in turn.
   */
  _onBoundary() {
    if (this._qualified && this._section) {
      this.dispatchEvent(new CustomEvent('pass', { detail: { sectionId: this._section.sectionId } }));
    }
    this._qualified = true;
  }

  /**
   * Dispatch table for the worklet's port messages, pulled out of
   * loadSection() so it can be driven directly in a synthetic-worklet
   * test without a real AudioWorkletNode (see web/tests/test_ended.mjs and
   * test_seek.mjs, which do exactly that for _onBoundary/seek already).
   * @param {{type: string, [key: string]: any}} msg
   * @param {() => void} onReady - resolves loadSection's `ready` promise;
   *   only ever called once (the worklet posts 'ready' exactly once).
   */
  _onWorkletMessage(msg, onReady) {
    if (msg.type === 'ready') {
      onReady();
    } else if (msg.type === 'position') {
      this._report = msg;
    } else if (msg.type === 'boundary') {
      this._onBoundary();
    } else if (msg.type === 'ended') {
      // 'ended' never touches _qualified/_onBoundary -- see the class
      // doc's Fires list and worklet.js's own module doc: a `loop: false`
      // section cannot produce a 'pass' event, because nothing here reads
      // 'ended' as a boundary. This section is done; a fresh loadSection()
      // is required to play again (screens/song.js's ensureEngine reloads
      // per press, matching its own selection, which can change between
      // presses).
      this.dispatchEvent(new CustomEvent('ended', { detail: { sectionId: this._section.sectionId } }));
    }
  }

  _requireNode(method) {
    if (!this._node) {
      throw new Error(`RealtimeEngine.${method}: call loadSection() first`);
    }
  }

  _teardownNode() {
    if (this._node) {
      try {
        this._node.port.postMessage({ type: 'destroy' });
      } catch {
        // port already closed -- node is on its way out anyway
      }
      this._node.port.onmessage = null;
      this._node.onprocessorerror = null;
      this._node.disconnect();
    }
    if (this._gain) {
      this._gain.disconnect();
    }
    this._node = null;
    this._gain = null;
  }
}

/**
 * The clock for one rendered section, in PLAYBACK seconds — the exact
 * mirror of `clock.Render`'s three properties (src/woodshed/clock.py),
 * which is the module CLAUDE.md invariant 3 owns. Mirrored rather than
 * fetched for the same reason screens/practice.js mirrors ladder.py's
 * rung maths: this file cannot import a Python module, and the arithmetic
 * is four lines that a round trip would only make later, not safer. If
 * clock.py changes, this changes with it — tests/test_clock.py and
 * web/tests/test_buffer_engine.mjs assert the same numbers from the two
 * sides.
 *
 * `loopEnd` is measured from the SECTION's own end, never from `loopStart`
 * — see clock.py's own note: a lap that replays the lead-in begins earlier
 * and therefore lasts longer; the section does not end any sooner for it.
 *
 * @param {SectionLoad & {crossfadeMs?: number}} section
 * @param {number} speedPct - percent (55 means 55%)
 */
export function renderClock(section, speedPct) {
  const speed = speedPct / 100;
  const crossfadeS = (section.crossfadeMs ?? 10) / 1000;
  const preRollS = effectivePreRollS(section.startS, section.preRollS);
  const loopStart = section.preRollEveryPass ? 0 : preRollS / speed;
  const total = (preRollS + (section.endS - section.startS)) / speed;
  const loopEnd = total - crossfadeS;
  // Source seconds at playback t=0 -- clock.to_playback/to_source's offset.
  const origin = section.startS - preRollS;
  return {
    speed, loopStart, loopEnd, total, lap: loopEnd - loopStart, crossfadeS, preRollS, origin,
    /** clock.to_playback: SOURCE seconds -> PLAYBACK seconds in this render. */
    toPlayback: (sourceS) => (sourceS - origin) / speed,
    /** clock.to_source: PLAYBACK seconds in this render -> SOURCE seconds. */
    toSource: (playbackS) => playbackS * speed + origin,
  };
}

/**
 * `clock.Render.effective_pre_roll_s`: the lead-in that actually exists. The
 * server cuts [max(0, start_s - pre_roll_s), end_s], so a section 0.5s into a
 * recording has 0.5s of lead-in however many beats the song asks for.
 * FOUND BY REVIEW 2026-09-07, and again LIVE 2026-09-26 when the practice
 * screen had its own unclamped copy -- use this, never re-derive it.
 */
export function effectivePreRollS(startS, preRollS) {
  return Math.max(0, Math.min(preRollS, startS));
}

/**
 * `GET /api/v1/songs/<id>/sections/<key>/render?speed=&shift=&codec=flac`
 * (docs/09 section 4.3). It is a JSON endpoint, not the audio:
 *
 *   * `200 {key, url}` — built; `url` is the immutable file (`private,
 *     max-age=31536000, immutable`), fetched as a SECOND step.
 *   * `202 {rendering: true, key}` — being built; poll this same URL.
 *   * `422` — the speed or shift is off the server's grid (multiples of 2.5%,
 *     shifts within ±6). Final for this rung: the screen stays on the real-time
 *     engine for it (BufferEngine._fetchRender throws an error with
 *     `status === 422`; HybridEngine handles it).
 *
 * `section.slug` carries the SONG ID (the hosted payload keeps the old field name)
 * and `section.sectionId` the section's key. There is no `source`: hosted has no
 * guitar-only render.
 * @param {SectionLoad & {slug: string}} section
 * @param {number} speedPct
 * @param {number} semitones
 */
export function renderUrl(section, speedPct, semitones) {
  const q = new URLSearchParams({
    speed: String(speedPct),
    shift: String(semitones),
    codec: 'flac',
  });
  return `/api/v1/songs/${encodeURIComponent(section.slug)}`
    + `/sections/${encodeURIComponent(section.sectionId)}/render?${q}`;
}

/**
 * J3's arithmetic, exposed so it can be asserted directly. With a NATIVE
 * loop there is no boundary event to listen for — the browser splices in
 * the audio thread and tells nobody — so the *n*th seam is computed:
 *
 *     startTime + (loopEnd - offset) + n * (loopEnd - loopStart)
 *
 * `offset` is where in the buffer the current node was started, which is 0
 * for a first pass (the lead-in is part of the buffer), `loopStart` for a
 * node that joined at a swap, and anything at all after a seek. Everything
 * else is a property of the render, not of when anyone looked.
 * @param {{startTime: number, offset: number, clock: ReturnType<typeof renderClock>}} anchor
 * @param {number} n
 */
export function seamTimeAt(anchor, n) {
  return anchor.startTime + (anchor.clock.loopEnd - anchor.offset) + n * anchor.clock.lap;
}

/**
 * Where in the buffer a node started at `anchor` has reached by
 * AudioContext time `t`, accounting for however many native wraps have
 * happened since. PLAYBACK seconds.
 */
export function playbackPositionAt(anchor, t) {
  const { clock } = anchor;
  const raw = anchor.offset + (t - anchor.startTime);
  if (raw < clock.loopEnd || clock.lap <= 0) return raw;
  return clock.loopStart + ((raw - clock.loopEnd) % clock.lap);
}

/**
 * One half of an equal-power crossfade, sampled at `points` values:
 * `sin(theta)` rising, `cos(theta)` falling, over the same theta 0..pi/2 —
 * so the two squares sum to 1 at every point and perceived loudness holds
 * through the middle of the fade (a linear pair dips there). The same
 * curve `render._bake_crossfade` bakes into the file, applied here to the
 * two source nodes that overlap across a rung change.
 * @param {number} points
 * @param {"in" | "out"} direction
 * @returns {Float32Array}
 */
export function equalPowerCurve(points, direction) {
  const curve = new Float32Array(points);
  for (let i = 0; i < points; i++) {
    const theta = (i / (points - 1)) * (Math.PI / 2);
    curve[i] = direction === 'in' ? Math.sin(theta) : Math.cos(theta);
  }
  return curve;
}

/** How many points the crossfade curves are sampled at — 128 over 10ms is
 *  far finer than the ear or the sample rate needs, and costs nothing. */
const CROSSFADE_POINTS = 128;

/** How far ahead of `currentTime` a swap must be scheduled to be reliable.
 *  Web Audio schedules on the audio thread, but a seam already inside the
 *  current render quantum cannot be honoured, so a swap that close waits
 *  for the next seam instead. */
const SWAP_MIN_LEAD_S = 0.05;

/** Slack when comparing a polled `currentTime` against a computed seam.
 *  The tick interval is coarser than this by two orders of magnitude; the
 *  epsilon only guards float equality at the exact boundary. */
const SEAM_EPS = 1e-6;

/** How often the seam clock is polled. Nothing audible depends on it — the
 *  loop and the swap are both scheduled on the audio thread — so this only
 *  bounds how late a rep is COUNTED, and 50ms is imperceptible for that. */
const TICK_MS = 50;

/**
 * How many decoded renders BufferEngine keeps in memory at once.
 *
 * FOUND LIVE 2026-09-11: `_buffers` was unbounded, and a decoded render is
 * not small — tutti-in-fila's 88s "Full solo" at 40% is 226 seconds of
 * stereo float32, ~87MB, and the thirteen rungs the cache had built that
 * evening would be most of a gigabyte held live if every one were visited.
 * Four is enough that stepping a rung up and back down never refetches
 * (the common shape of a practice session) without the page carrying a
 * whole ladder's worth of PCM. Eviction is insertion-ordered and never
 * touches the buffer currently playing or the one queued at a seam.
 */
const MAX_DECODED_RENDERS = 4;

/**
 * How far under `renderClock().total` a decoded render may land and still
 * be the whole thing.
 *
 * A render's duration is arithmetic — the section's span plus its lead-in,
 * divided by the speed — and ffmpeg's cut and rubberband's output land a
 * few milliseconds either side of it. MEASURED on the file that caused
 * this check to exist (tutti-in-fila/1431dc68 at 60%): the clock says
 * 21.790s, the FLAC is 21.780s. 250ms is twenty-five times that slack and
 * still three orders of magnitude above what a truncated fetch produces.
 *
 * FOUND LIVE 2026-09-12, Paolo: "a constant 'sine' sound as if a few
 * milliseconds were looping". `server._render` reports a render ready when
 * its cache file EXISTS, and the render's last step used to encode
 * straight onto that path, so a poll landing mid-encode was served a
 * prefix of a FLAC with a 200. The browser decodes the frames that
 * arrived; this engine then loops that fragment, because loop points that
 * fall outside the buffer are ignored and the whole (tiny) buffer loops
 * instead. src/woodshed/atomic.py fixes the server end — a render is now
 * renamed onto its cache path, so it is never visible half-written. This
 * is the check that means the room cannot be lied to about it anyway.
 */
const SHORT_RENDER_TOLERANCE_S = 0.25;

/**
 * Phase 2's cache-backed engine, and CLAUDE.md invariant 9 made real: "a
 * loop plays from a pre-rendered, decoded AudioBuffer with a native
 * sample-exact loop — never from a real-time stretcher, which cannot put
 * the seam in the same place twice". docs/03-audio-engine.md's Trap 3 is
 * the whole argument; this class is the answer to it.
 *
 * Shares RealtimeEngine's shape (constructor, loadSection/setSpeedPct/
 * setSemitones/play/pause/restartSection/seek/destroy, 'pass'/'error'
 * events) so a caller holding whichever engine createEngine() handed it
 * never branches on which. Two differences are real and deliberate:
 *
 *  - `setSpeedPct`/`setSemitones` are ASYNC here and take effect at the
 *    next loop boundary, never mid-loop (docs/03-audio-engine.md: "Speed
 *    changes at the boundary, never mid-loop"). They resolve once the new
 *    buffer is decoded and its node is scheduled — not once it is audible.
 *  - A speed the cache has not rendered yet costs a fetch and a render
 *    (the endpoint answers 202 while rubberband works), which is why the
 *    server pre-renders the next rung. That is a property of the
 *    architecture, not a bug to smooth over with `playbackRate`: NEVER
 *    `playbackRate` a stretched buffer (trap 1 on top of a correct
 *    render), and a lint test in tests/test_web_lint.py greps this whole
 *    directory to keep it that way.
 *
 * Fires 'rendering' — CustomEvent<{stage, speedPct, semitones, polls}> —
 * while the server answers 202, and once more with `stage: null` when the
 * wait ends however it ends. A cache hit fires nothing at all, so a
 * listener that shows `detail.stage` shows something exactly when there is
 * something to say.
 *
 * The 'pass' contract is unchanged from RealtimeEngine's — only the clock
 * it reads. A native loop fires no boundary event, so the seam is computed
 * (`seamTimeAt`) and polled; pause() and seek() disqualify the lap in
 * flight, and the next natural wrap re-arms the one after it.
 * @extends EventTarget
 */
export class BufferEngine extends EventTarget {
  /** @param {AudioContext} [audioContext] - reused if supplied, else created */
  constructor(audioContext) {
    super();
    this._ownsContext = !audioContext;
    this.ctx = audioContext || new AudioContext();
    /** @type {(SectionLoad & {slug: string, crossfadeMs?: number}) | null} */
    this._section = null;
    /** @type {AudioBuffer | null} */
    this._buffer = null;
    /** decoded buffers by render URL — returning to a rung never refetches.
     *  Insertion-ordered and capped at MAX_DECODED_RENDERS; see `_remember`. */
    this._buffers = new Map();
    /** In-flight `_render` promises by URL, so two presses that want the
     *  same file share one fetch and one 202 poll loop rather than racing
     *  two of each at the server. */
    this._renderWaits = new Map();
    /** Renders the server is still building, by URL — the 'rendering'
     *  event's whole state. A scalar here is what made the status bar flap
     *  between two speeds and blank while one was still going. */
    this._waits = new Map();
    /** @type {{source: AudioBufferSourceNode, gain: GainNode, anchor: any} | null} */
    this._active = null;
    /** @type {any} */
    this._pendingSwap = null;
    this._readySwap = null;
    this._speedPct = 100;
    this._semitones = 0;
    // What was last ASKED for, latched synchronously by `_changeRender`
    // before it awaits anything. `_speedPct` is what is audible; these two
    // are where it is going. Keeping both is what lets a render that
    // finishes after a newer press be recognised as stale and dropped —
    // and what lets the screen say "playing 50%, heading for 80%" instead
    // of showing a number the room is not making.
    this._targetSpeedPct = 100;
    this._targetSemitones = 0;
    this._playing = false;
    this._position = 0; // playback seconds, where a play() would resume from
    this._qualified = false;
    this._nextSeam = null;
    this._timer = null;
    this._destroyed = false;
    /** Poll interval while the server answers 202. Overridden in tests. */
    this.pollMs = 400;
    /** Give up after this many polls — long enough for a Demucs separation
     *  (minutes) rather than only a render (seconds), since `source:
     *  "guitar"` renders behind one. */
    this.maxPolls = 900;
    /** Set by HybridEngine. A 422 (an off-grid rung the server will never
     *  render) is then not a failed render: the target stays latched, an
     *  'offgrid' event says so, and the live stretcher covers it. Standalone, a
     *  422 is an ordinary failed render (error event, target rolled back). */
    this.fallbackOnOffGrid = false;
    /** `speed|semitones` of the last render the server refused with 422. */
    this._offGridKey = null;
  }

  /** Is the CURRENT target a rung the server refused (422)? */
  get targetOffGrid() {
    return this._offGridKey === `${this._targetSpeedPct}|${this._targetSemitones}`;
  }

  /** The rung currently AUDIBLE, as a percent — what the room is playing,
   *  which is not the same as what was last pressed while a render builds.
   *  Every clock on this side of the wire is derived from this one, so a
   *  caller that wants a playhead to match the music reads it, not the
   *  target below. */
  get speedPct() { return this._speedPct; }

  /** The rung last ASKED for. Equal to `speedPct` except while a render is
   *  building or a swap is queued for the next seam. */
  get targetSpeedPct() { return this._targetSpeedPct; }

  /** The shift last asked for. Same relationship as `targetSpeedPct`. */
  get targetSemitones() { return this._targetSemitones; }

  /** Whether the engine itself believes it is playing right now. Exposed
   *  so a caller that optimistically flipped its own `playing` flag before
   *  play() settled (screens/practice.js's play_pause handler, called
   *  synchronously from the click/keydown so the AudioContext gets a real
   *  user gesture to resume against) can be told when play() rolled itself
   *  back — a blocked resume, verified asynchronously by `_verifyResumed`
   *  below — instead of the screen going on showing "playing" after the
   *  engine gave up. */
  get playing() { return this._playing; }

  /** Whether what was asked for has yet to become audible. */
  get pending() {
    return this._speedPct !== this._targetSpeedPct || this._semitones !== this._targetSemitones;
  }

  /**
   * Where playback actually is, in PLAYBACK seconds, right now — the
   * position accessor RealtimeEngine has never had (which is why
   * screens/practice.js animates its ring from a wall-clock estimate
   * resynced at each 'pass'). Exact here rather than estimated, because a
   * native loop's position is arithmetic: where the node started, plus
   * elapsed AudioContext time, wrapped at the loop points.
   * @returns {number} playback seconds, 0 when nothing is loaded or playing
   */
  position() {
    if (!this._active) return this._position;
    if (!this._playing) return this._position;
    return playbackPositionAt(this._active.anchor, this.ctx.currentTime);
  }

  /** `position()` converted back to SOURCE seconds — the recording's own
   *  clock, what the waveform and the section boundaries are in. */
  sourcePosition() {
    // null, not 0, before anything is loaded: "don't know" must not read as
    // "at the top of the recording".
    if (!this._section) return null;
    return this._clock().toSource(this.position());
  }
  /** The shift currently loaded, in semitones. */
  get semitones() { return this._semitones; }

  /**
   * Fetch the render for *section* at the current speed/semitones, decode
   * it, and be ready to play. Does not start playback.
   * @param {SectionLoad & {slug: string, crossfadeMs?: number, source?: string}} section
   */
  async loadSection(section) {
    if (this._destroyed) {
      throw new Error('BufferEngine.loadSection: engine already destroyed');
    }
    this._stopEverything();
    // `_stopEverything` tore the graph down, so nothing is playing any
    // more and this must say so. FOUND BY REVIEW 2026-09-07: it did not,
    // so the play() that follows a reload hit its own "already playing"
    // guard and created no node -- toggling "Guitar only" mid-practice
    // (screens/practice.js does exactly loadSection-then-play) went
    // permanently silent, and pause() no-oped too.
    this._playing = false;
    this._section = section;
    // A new section invalidates every decoded render held for the old one
    // (they are different files, keyed by a URL that names the section), so
    // nothing here is worth carrying over -- and holding it would count
    // against MAX_DECODED_RENDERS for renders that can never be asked for
    // again from this engine.
    this._buffers.clear();
    this._buffer = await this._render(this._speedPct, this._semitones);
    this._position = 0;
    this._qualified = true;
    this._targetSpeedPct = this._speedPct;
    this._targetSemitones = this._semitones;
    this._announceRung();
  }

  /** Start (or resume) playback. */
  play() {
    this._require('play');
    if (this._playing) return;
    if (this.ctx.state === 'suspended') {
      // Fire-and-forget was the bug: a browser can refuse this resume
      // outside a fresh user gesture (RealtimeEngine.loadSection awaits
      // the same call, above, for exactly this reason), and an unawaited,
      // uncaught rejection -- or a resume that simply resolves with the
      // context still stuck 'suspended' -- left `_playing` true and the
      // nodes scheduled below against a clock that never advances:
      // rendered, "playing", and silent, with nothing anywhere to say
      // why. FOUND LIVE 2026-09-12, Paolo, i-want-it-all. Scheduling
      // itself stays synchronous below -- sample-exact timing depends on
      // `ctx.currentTime` read in THIS call, not after an await -- this
      // only verifies, once the promise settles, that the resume it
      // depended on actually landed.
      this.ctx.resume().then(
        () => this._verifyResumed(),
        (error) => this._verifyResumed(error),
      );
    }
    this._startAt(this._position);
    this._playing = true;
    this._startTimer();
  }

  /** Confirm a resume() kicked off by play() actually left the context
   *  running, and undo the optimistic start above if it did not. A no-op
   *  once playback has moved on without it (a pause in between already
   *  tore the graph down, and there is nothing left here to unwind). */
  _verifyResumed(error) {
    if (!this._playing || this.ctx.state === 'running') return;
    this._stopEverything();
    this._playing = false;
    this._stopTimer();
    this.dispatchEvent(new CustomEvent('error', {
      detail: {
        error: error
          || new Error('BufferEngine.play: the browser blocked audio (AudioContext stuck suspended)'),
      },
    }));
  }

  /** @see RealtimeEngine.countTail */
  countTail() {
    if (!this._qualified || !this._playing || !inTail(this._section, this.sourcePosition())) return;
    this._qualified = false;
    this.dispatchEvent(new CustomEvent('pass', { detail: { sectionId: this._section.sectionId } }));
  }

  /**
   * Pause. Per the pass-detection contract, this disqualifies the lap in
   * flight — it will resume mid-section, not at the section's beginning.
   *
   * A swap that was scheduled but has not reached its seam yet must not be
   * silently discarded here: `_stopEverything()` below cancels it via
   * `_cancelPendingSwap()`, and nothing else ever writes `_speedPct`/
   * `_semitones` except `_adoptSwap()` at a seam — a seam a paused engine's
   * audio thread will now never reach. Left alone, the readout (driven by
   * these fields) would say the requested rung forever while play() resumed
   * the stale one. #4. Since pausing already tears the graph down, there is
   * no audio thread state to preserve either: adopt the swap's target
   * immediately instead.
   */
  pause() {
    if (!this._playing || !this._active) return;
    const activeClock = this._active.anchor.clock;
    const playbackPos = playbackPositionAt(this._active.anchor, this.ctx.currentTime);
    const swap = this._takeSwap();
    if (swap) {
      // `playbackPos` is PLAYBACK seconds under the OLD clock, and playback
      // seconds are not comparable across a speed change — two clocks,
      // mixing them up is silent (docs/03-audio-engine.md). Convert through
      // SOURCE seconds, the same boundary crossing seek() already makes, so
      // resuming lands on the same instant in the recording rather than on
      // the same raw number re-read against a different clock.
      const sourceS = activeClock.toSource(playbackPos);
      this._speedPct = swap.speedPct;
      this._semitones = swap.semitones;
      this._buffer = swap.buffer;
      const newClock = this._clock();
      this._position = Math.min(newClock.loopEnd, Math.max(0, newClock.toPlayback(sourceS)));
    } else {
      this._position = playbackPos;
    }
    this._stopEverything();
    this._playing = false;
    this._qualified = false;
    if (swap) this._announceRung(); // the swap's rung was adopted above
  }

  /**
   * Back to sample 0 of the buffer (the lead-in included) and a fresh
   * pass-detection window. Keeps playing if it was playing, stays paused if
   * it was paused -- read off `this._playing`, which this engine already
   * tracks itself, so unlike RealtimeEngine.restartSection() the caller
   * does not need to pass it in (an argument here would just be ignored).
   *
   * A swap scheduled but not yet at its seam must not be silently discarded
   * here: `_stopEverything()` below cancels it via `_cancelPendingSwap()`,
   * and nothing else ever writes `_speedPct`/`_semitones` except
   * `_adoptSwap()`, at a seam a torn-down graph will now never reach. Same
   * bug shape as pause() (#4), same fix -- and cheaper here, because a
   * restart always lands on sample 0, which is exactly where the queued
   * buffer would have joined at its OWN loop start anyway: adopt it instead
   * of waiting out the lap the button was pressed to skip.
   */
  restartSection() {
    this._require('restartSection');
    const wasPlaying = this._playing;
    const swap = this._takeSwap();
    if (swap) {
      this._speedPct = swap.speedPct;
      this._semitones = swap.semitones;
      this._buffer = swap.buffer;
    }
    this._stopEverything();
    this._position = 0;
    this._qualified = true;
    if (wasPlaying) {
      this._startAt(0);
      this._playing = true;
    }
    if (swap) this._announceRung(); // the swap's rung was adopted above
  }

  /**
   * Start playing from exactly this render's own `loopStart` — the pre-roll-
   * skipped position every ORDINARY natural wrap already begins from (see
   * `_onBoundary`'s own "the lap that just began starts at exactly
   * loopStartFrame... unconditionally eligible" rule) — freshly qualified,
   * as if a natural wrap had just happened.
   *
   * The one caller (Group HybridEngine, below): a hard-cut handoff FROM
   * RealtimeEngine, at the exact moment its own natural loop wrap fires —
   * the incoming lap on this engine begins at loopStart by construction,
   * never at sample 0 (that would replay the lead-in, which an ordinary
   * wrap never does either, `preRollEveryPass` aside). Deliberately not
   * folded into `restartSection()` (which starts at 0, the lead-in
   * included, by design) or `play()` (which resumes from wherever
   * `_position` already was) -- this is its own third starting position,
   * used only for this one handoff.
   */
  playFromLoopStart({ fromStart = false, play = true } = {}) {
    // `fromStart` is the Restart button's own position (sample 0, the
    // lead-in included); `play: false` adopts the render while paused.
    this._position = fromStart ? 0 : this._clock().loopStart;
    this._qualified = true;
    if (play) this.play();
  }

  /**
   * Jump to *sourceSeconds* (CLAUDE.md's SourceSeconds — absolute position
   * in the original recording) and disqualify the lap in flight, exactly
   * as pause() does and for the same reason. This is `clock.to_playback`,
   * the one conversion between the two clocks on this side of the wire.
   * @param {number} sourceSeconds
   */
  seek(sourceSeconds) {
    this._require('seek');
    const clock = this._clock();
    const clamped = Math.min(clock.loopEnd, Math.max(0, clock.toPlayback(sourceSeconds)));
    const wasPlaying = this._playing;
    this._stopEverything();
    this._position = clamped;
    this._qualified = false;
    if (wasPlaying) {
      this._startAt(clamped);
      this._playing = true;
    }
  }

  /**
   * Move to a different rung. Takes effect at the next loop boundary when
   * playing (queueing the newly decoded buffer and starting it at the exact
   * `currentTime` the current loop ends, the two overlapping for one
   * crossfade); immediately, with nothing to swap at, when stopped.
   * @param {number} pct - percent, 50 means 50%
   * @param {{atSeam?: boolean}} [opts] - `atSeam`: this call is a direct
   *   reaction to the 'pass' that just fired (the ladder auto-advancing at
   *   a clean rep), not a fresh press mid-lap. See `_scheduleSwap`'s own
   *   doc for what that changes.
   * @returns {Promise<void>} resolves once the new buffer is scheduled
   */
  setSpeedPct(pct, opts) {
    const clamped = Math.min(MAX_SPEED_PCT, Math.max(MIN_SPEED_PCT, pct));
    // Compose against the TARGET semitones (what was last asked for), not
    // the audible one. A speed change can be pressed while a pitch change
    // is still pending -- reading `this._semitones` here would silently
    // drop that pending pitch back to whatever is still playing, so the
    // rung this settles on is a combination nobody asked for. FOUND LIVE
    // 2026-09-13: symmetric to the bug fixed in `setSemitones` below.
    return this._changeRender(clamped, this._targetSemitones, opts);
  }

  /**
   * Move to a different shift. Same boundary discipline as setSpeedPct —
   * a shift change is a different rendered FILE here, not a live parameter.
   * @param {number} n - semitones, clamped to ±6 (tuning.MAX_SHIFT)
   * @param {{atSeam?: boolean}} [opts] - see setSpeedPct
   * @returns {Promise<void>}
   */
  setSemitones(n, opts) {
    const clamped = Math.min(MAX_SHIFT, Math.max(-MAX_SHIFT, Math.round(n)));
    // Compose against the TARGET speed, not the audible one -- see
    // setSpeedPct's comment. FOUND LIVE 2026-09-13, Paolo, on
    // tutti-in-fila/1431dc68: a speed change was still rendering (not yet
    // adopted, so `this._speedPct` was still the OLD speed) when a pitch
    // change came in. Reading `this._speedPct` here retargeted the engine
    // at (old speed, new pitch) and threw the speed change away entirely;
    // the section settled at the wrong combination once the (unrelated,
    // now-stale) original speed render happened to land. The engine must
    // chase the combination last asked for, not whichever axis happened
    // to finish rendering first.
    return this._changeRender(this._targetSpeedPct, clamped, opts);
  }

  /** Tear down the audio graph. No further events fire after this. */
  destroy() {
    if (this._destroyed) return;
    this._destroyed = true;
    this._stopEverything();
    this._stopTimer();
    this._buffers.clear();
    if (this._ownsContext) {
      this.ctx.close().catch(() => {
        // already closed or never resumed -- nothing left to clean up
      });
    }
  }

  // ── internals ─────────────────────────────────────────────────────────

  _clock(speedPct = this._speedPct) {
    return renderClock(this._section, speedPct);
  }

  /**
   * Fetch + decode the render for one (speed, semitones), polling while the
   * server answers 202 because rubberband (or Demucs before it) is still
   * working.
   *
   * Two callers wanting the same URL share ONE request and one poll loop.
   * FOUND LIVE 2026-09-11: without that, an up-down-up press sequence asked
   * the server for the same file twice and ran two independent 202 loops
   * over it, each firing its own 'rendering' events at the status bar.
   */
  _render(speedPct, semitones) {
    const url = renderUrl(this._section, speedPct, semitones);
    const cached = this._buffers.get(url);
    if (cached) {
      // Re-insert so the insertion-ordered eviction below treats a rung
      // just returned to as the freshest, not the stalest.
      this._buffers.delete(url);
      this._buffers.set(url, cached);
      return Promise.resolve(cached);
    }
    const inFlight = this._renderWaits.get(url);
    if (inFlight) return inFlight;
    const wait = this._fetchRender(url, speedPct, semitones).finally(() => {
      this._renderWaits.delete(url);
      this._endWait(url);
    });
    this._renderWaits.set(url, wait);
    return wait;
  }

  async _fetchRender(url, speedPct, semitones) {
    // A fetch of the immutable file is bypassed from the HTTP cache only after a
    // truncated one, so a retry cannot be handed the same fragment back.
    let bypassCache = false;
    for (let poll = 0; poll < this.maxPolls; poll++) {
      const res = await rawFetch(url);
      if (res.status === 422) {
        // Off the grid: final, never polled, no 'rendering' status.
        this._offGridKey = `${speedPct}|${semitones}`;
        const err = new Error(`BufferEngine: ${url}: ${speedPct}% / shift ${semitones} is not on the render grid (422)`);
        err.status = 422;
        throw err;
      }
      if (res.status === 202) {
        // Say so. A render is seconds and a Demucs separation ahead of one
        // is minutes, and until this event existed, pressing play during
        // either was silence with no explanation. The server's own 202 body
        // carries the only two stages it can honestly report (`separating`
        // then `rendering` -- Demucs has no progress readout, and inventing
        // a percentage would be a measurement the tool cannot make).
        let stage = 'rendering';
        try {
          const body = await res.json();
          if (body && body.stage) stage = body.stage;
        } catch {
          // A 202 with no JSON body still means "not built yet".
        }
        this._beginWait(url, { stage, speedPct, semitones, polls: poll + 1 });
        await new Promise((resolve) => setTimeout(resolve, this.pollMs));
        continue;
      }
      if (!res.ok) {
        throw new Error(`BufferEngine: fetch ${url}: ${res.status} ${res.statusText}`);
      }
      // Step two: the endpoint named the file ({key, url}); the bytes are there.
      const named = await res.json();
      const fileRes = await rawFetch(named.url, bypassCache ? { cache: 'reload' } : undefined);
      if (!fileRes.ok) {
        throw new Error(`BufferEngine: fetch ${named.url}: ${fileRes.status} ${fileRes.statusText}`);
      }
      const bytes = await fileRes.arrayBuffer();
      const buffer = await this.ctx.decodeAudioData(bytes);
      if (this._isTruncated(buffer, speedPct)) {
        bypassCache = true;
        // Served, but not finished: treat it exactly as a 202 and poll
        // again. Deliberately NOT remembered — `_buffers` is keyed by URL,
        // so caching this would keep the fragment for the session.
        // TEMP diagnostic for the 2026-09-12 "sine noise" hunt.
        console.warn(
          `[player] TRUNCATED ${url} bytes=${bytes.byteLength} decoded=${buffer?.duration}s `
          + `expected>=${renderClock(this._section, speedPct).total - SHORT_RENDER_TOLERANCE_S}s`,
        );
        this._beginWait(url, { stage: 'rendering', speedPct, semitones, polls: poll + 1 });
        await new Promise((resolve) => setTimeout(resolve, this.pollMs));
        continue;
      }
      // TEMP diagnostic for the 2026-09-12 "sine noise" hunt -- remove once
      // the repeat on tutti-in-fila/1431dc68@60% is understood.
      console.debug(
        `[player] fetched ${url} bytes=${bytes.byteLength} decoded=${buffer.duration}s`,
      );
      this._remember(url, buffer);
      return buffer;
    }
    throw new Error(`BufferEngine: gave up waiting for the render at ${url}`);
  }

  /**
   * Is this decoded render shorter than the section it is supposed to be?
   *
   * The only question that distinguishes "the file was still being
   * written" from "the file is fine", asked where the answer is known: the
   * clock is arithmetic over the section's own span, so nothing has to be
   * fetched to check it. See SHORT_RENDER_TOLERANCE_S for the drone this
   * prevents and the measurement behind the slack.
   */
  _isTruncated(buffer, speedPct) {
    if (!this._section) return false; // nothing to compare against
    if (!buffer || !(buffer.duration > 0)) return true;
    const expected = renderClock(this._section, speedPct).total;
    return buffer.duration < expected - SHORT_RENDER_TOLERANCE_S;
  }

  /** Keep `_buffers` bounded, never evicting what is playing or queued.
   *  See MAX_DECODED_RENDERS for the measurement behind the number. */
  _remember(url, buffer) {
    this._buffers.set(url, buffer);
    for (const [key, held] of this._buffers) {
      if (this._buffers.size <= MAX_DECODED_RENDERS) break;
      if (held === buffer || held === this._buffer || held === this._pendingSwap?.buffer) continue;
      this._buffers.delete(key);
    }
  }

  /** Record that *url* is still building and re-announce the status. */
  _beginWait(url, detail) {
    this._waits.set(url, detail);
    this._announceWait();
  }

  /** *url* is no longer building, however it ended. The status only goes
   *  quiet when NOTHING is left — a wait that finishes while another is
   *  still running must not blank the bar. */
  _endWait(url) {
    if (!this._waits.delete(url)) return;
    if (this._waits.size) this._announceWait();
    else this.dispatchEvent(new CustomEvent('rendering', { detail: { stage: null } }));
  }

  /** Announce the wait that matches what was last asked for, if one does —
   *  the bar should name the press the user is waiting on, not whichever
   *  render happened to poll most recently. */
  _announceWait() {
    if (!this._waits.size) return;
    const target = renderUrl(this._section, this._targetSpeedPct, this._targetSemitones);
    const detail = this._waits.get(target) ?? [...this._waits.values()].pop();
    this.dispatchEvent(new CustomEvent('rendering', { detail: { ...detail } }));
  }

  /** Tell a listener where the engine is and where it is going. Fired
   *  whenever either moves, so a screen never has to poll to find out that
   *  the rung it asked for has become audible. */
  _announceRung() {
    this.dispatchEvent(new CustomEvent('rung', {
      detail: {
        speedPct: this._speedPct,
        semitones: this._semitones,
        targetSpeedPct: this._targetSpeedPct,
        targetSemitones: this._targetSemitones,
        pending: this.pending,
      },
    }));
  }

  async _changeRender(speedPct, semitones, { atSeam = false } = {}) {
    // Latch the target SYNCHRONOUSLY, before anything is awaited. This is
    // the fix for the whole class of bug this method used to have: it
    // compared against `_pendingSwap ?? this`, and `_pendingSwap` is only
    // assigned AFTER the await below, so N presses in rapid succession all
    // got past the guard and started N concurrent renders. Each called
    // `_scheduleSwap` (cancelling the previous) whenever ITS render
    // finished -- and the shortest output renders fastest, so the LAST
    // press came back FIRST and the FIRST press won. The engine settled on
    // a rung nobody asked for while the screen showed the one they did.
    // FOUND LIVE 2026-09-11, Paolo, on tutti-in-fila/full-solo.
    this._targetSpeedPct = speedPct;
    this._targetSemitones = semitones;
    this._announceRung();

    if (speedPct === this._speedPct && semitones === this._semitones) {
      // Asking for exactly what is already playing is "never mind": drop
      // any queued node and put the outgoing one back.
      if (this._pendingSwap) {
        this._cancelPendingSwap();
        this._announceRung();
      }
      return;
    }
    if (this._pendingSwap
      && speedPct === this._pendingSwap.speedPct
      && semitones === this._pendingSwap.semitones) {
      return; // already queued for the next seam
    }
    if (this._pendingSwap) {
      // The target just moved to a rung that does not match what is
      // already scheduled to swap in at the next seam. That scheduled
      // swap is for a rung nobody wants any more, and it does not know
      // that yet -- left in place, it can still fire (at ITS seam, on
      // the audio thread, on a 50ms poll this main-thread code does not
      // control) before the render for the NEW target has even resolved.
      // The room hears the old rung adopted, however briefly, then a
      // second swap to the right one once its render lands.
      //
      // FOUND LIVE 2026-09-13 on tutti-in-fila/1431dc68: a speed change
      // reached `_scheduleSwap` and sat waiting for its seam; a pitch
      // change arrived mid-wait, latching a new target above but (this
      // branch not existing yet) leaving that old speed-only swap
      // scheduled. Its seam arrived before the new speed+pitch render
      // did, so the section swapped to the new speed at the OLD pitch,
      // then swapped again to the right pitch a lap later. Cancelling
      // here, the instant intent changes, means only the most recently
      // asked-for target can ever reach a seam -- never one superseded
      // before it got there.
      this._cancelPendingSwap();
    }
    if (!this._section) {
      this._speedPct = speedPct;
      this._semitones = semitones;
      this._announceRung();
      return;
    }
    let buffer;
    try {
      buffer = await this._render(speedPct, semitones);
    } catch (error) {
      if (error && error.status === 422 && this.fallbackOnOffGrid) {
        // Not a failure: this rung is simply not on the cache grid. Keep the
        // target latched (the screen asked for it; the live stretcher will
        // play it) and let the owner cover it. Nothing is audible-changed here.
        this._announceRung();
        this.dispatchEvent(new CustomEvent('offgrid', { detail: { speedPct, semitones } }));
        return;
      }
      // A rung whose render will not build must not take practice down
      // with it: keep playing what is already loaded and say so once.
      //
      // "Say so once" is not enough on its own, though: `_targetSpeedPct`/
      // `_targetSemitones` were latched at the top of this method, before
      // any of this was known to be able to fail, and nothing else ever
      // writes them back. Left latched at a rung that will never arrive,
      // `pending` (speedPct !== targetSpeedPct) can never become false
      // again — the screen's "ghost" number for this press stays hollow
      // forever, with no visible sign anything went wrong once the status
      // bar's own wait (already ended by `_render`'s `.finally()`, above)
      // goes quiet. Roll the target back to what is actually audible so
      // the ghost clears, the same way a fresh press would.
      this._targetSpeedPct = this._speedPct;
      this._targetSemitones = this._semitones;
      this.dispatchEvent(new CustomEvent('error', { detail: { error } }));
      this._announceRung();
      return;
    }
    if (this._destroyed) return;
    // Stale: something newer was asked for while this was building. Drop
    // it -- it is already decoded and in `_buffers`, so pressing back to it
    // costs nothing, but adopting it now would override a later press.
    if (speedPct !== this._targetSpeedPct || semitones !== this._targetSemitones) return;
    if (speedPct === this._speedPct && semitones === this._semitones) return;

    if (!this._playing || !this._active) {
      // Stopped: adopt immediately, but carry the paused position across
      // the clock change. Playback seconds are NOT comparable across a
      // speed change -- the same conversion through source seconds that
      // pause() makes, and for the same reason (CLAUDE.md's two clocks).
      // FOUND LIVE 2026-09-11: without it, pausing at 50% and pressing up
      // to 100% resumed at an offset from the old, longer clock, past the
      // new render's loopEnd, where Web Audio plays to the end of the
      // buffer and stops rather than looping -- "the section looping for
      // the first few seconds and getting stuck".
      const sourceS = this._clock().toSource(this._position);
      this._speedPct = speedPct;
      this._semitones = semitones;
      this._buffer = buffer;
      const newClock = this._clock();
      this._position = Math.min(newClock.loopEnd, Math.max(0, newClock.toPlayback(sourceS)));
      this._announceRung();
      return;
    }
    try {
      this._scheduleSwap(buffer, speedPct, semitones, atSeam);
    } catch (err) {
      // Scheduling the crossfade threw (Web Audio refuses overlapping value
      // curves, a stale node...). Left unhandled, the render sat decoded
      // but unreachable: no swap queued, the screen showing "swaps at the
      // next lap" forever and Restart having nothing to adopt. FOUND LIVE
      // 2026-12-21, Paolo, john-holmes 90% -> 60%, both renders cached.
      // Keep it for the next seam-free moment: restart/pause adopt it.
      console.error('[player] scheduling the swap failed; will adopt on restart', err);
      this._cancelPendingSwap();
      this._readySwap = { buffer, speedPct, semitones };
    }
  }

  /** The swap to adopt at a restart/pause: the queued one, else a decoded
   *  render whose crossfade could not be scheduled (see `_changeRender`). */
  _takeSwap() {
    const swap = this._pendingSwap || this._readySwap;
    this._readySwap = null;
    if (swap && swap.speedPct === this._targetSpeedPct && swap.semitones === this._targetSemitones) return swap;
    return this._pendingSwap || null;
  }

  /**
   * J2: queue the next buffer and start it at the exact AudioContext time
   * the current loop ends, the two overlapping for one crossfade.
   *
   * `atSeam` is the ladder's own case: this call is a direct reaction to
   * the 'pass' the OLD anchor's loop just fired, not a fresh press
   * somewhere mid-lap. The default search below (`seamTimeAt(anchor, n)`
   * for the smallest `n` still ahead of `now`) is right for a mid-lap
   * press -- there is no musically valid place to cut in except the OLD
   * buffer's own next natural wrap, a full lap away. But by the time this
   * runs, that wrap has ALREADY happened (that is what 'pass' means), and
   * the next one the search can find is a full OTHER lap further out --
   * so a ladder advance with its render already cached kept the room
   * hearing the OLD speed for one whole extra lap, "swaps at the next
   * lap" showing the whole time, before FOUND LIVE 2026-09-13, Paolo. The
   * fix is not to search forward at all here: the wrap this is trying to
   * catch is the one just gone, and the new buffer starting at its own
   * `loopStart` right now is exactly as musically valid as it would have
   * been at that wrap -- both are "the top of the section" -- so schedule
   * as soon as Web Audio can take it instead.
   */
  _scheduleSwap(buffer, speedPct, semitones, atSeam = false) {
    this._cancelPendingSwap();
    const anchor = this._active.anchor;
    const now = this.ctx.currentTime;
    let seamTime;
    if (atSeam) {
      seamTime = now + SWAP_MIN_LEAD_S;
    } else {
      let n = 0;
      while (seamTimeAt(anchor, n) < now + SWAP_MIN_LEAD_S) n++;
      seamTime = seamTimeAt(anchor, n);
    }

    const clock = this._clock(speedPct);
    // TEMP diagnostic for the 2026-09-12 "sine noise" hunt -- remove once
    // the repeat on tutti-in-fila/1431dc68@60% is understood.
    console.debug(
      `[player] scheduleSwap ${this._speedPct}%->${speedPct}% bufferDuration=${buffer.duration}s `
      + `loopStart=${clock.loopStart} loopEnd=${clock.loopEnd} crossfadeS=${clock.crossfadeS} `
      + `seamTime=${seamTime} ctxNow=${now}`,
    );
    const crossfadeS = clock.crossfadeS;
    // The loudness gain is baked INTO the crossfade curve itself, not a
    // second gain stage on top of it -- one curve, one writer of
    // `gain.gain`, rather than a static loudness gain competing with the
    // crossfade envelope's own scheduled values. See the SectionLoad
    // typedef's `loudnessGainDb` doc.
    const loudnessGain = dbToLinear(this._section?.loudnessGainDb || 0);
    const gain = this.ctx.createGain();
    const source = this.ctx.createBufferSource();
    source.buffer = buffer;
    source.loop = true;
    source.loopStart = clock.loopStart;
    source.loopEnd = clock.loopEnd;
    source.connect(gain).connect(this.ctx.destination);
    gain.gain.value = 0;
    gain.gain.setValueCurveAtTime(
      equalPowerCurve(CROSSFADE_POINTS, 'in').map((v) => v * loudnessGain), seamTime, crossfadeS,
    );
    // The new node joins at its own loop start: a rung change mid-practice
    // is not a restart, so the lead-in does not replay for it.
    source.start(seamTime, clock.loopStart);

    // Clear any fade a previous (now replaced) swap left scheduled in this
    // window -- Web Audio refuses a value curve that overlaps another.
    this._active.gain.gain.cancelScheduledValues(seamTime);
    this._active.gain.gain.setValueCurveAtTime(
      equalPowerCurve(CROSSFADE_POINTS, 'out').map((v) => v * loudnessGain), seamTime, crossfadeS,
    );
    // The FADE is what retires the old node: its gain reaches 0 at
    // seamTime + crossfadeS on the audio thread and holds there, so the
    // node is inaudible from that instant whatever the main thread is
    // doing. stop()/disconnect() is only cleanup, and it is deferred to a
    // timer rather than done when the seam is *observed* -- the seam clock
    // is polled every 50ms and the crossfade is 10ms, so retiring the node
    // on observation cut roughly one fade in five off partway through, at
    // ~0.98 gain. That is precisely the click Phase 2's listening gate
    // exists to catch, generated by the code meant to prevent it. FOUND BY
    // REVIEW 2026-09-07.
    const outgoing = this._active;
    const retireIn = Math.max(0, (seamTime + crossfadeS) - this.ctx.currentTime) * 1000;
    const retireTimer = setTimeout(() => this._retire(outgoing), retireIn + 20);
    if (retireTimer && typeof retireTimer.unref === 'function') retireTimer.unref();

    this._pendingSwap = {
      seamTime, source, gain, clock, buffer, speedPct, semitones,
      outgoing, retireTimer, atSeam,
    };
  }

  /** Stop and unhook a node that has finished fading out. Idempotent. */
  _retire(node) {
    if (!node || node.retired) return;
    node.retired = true;
    try { node.source.stop(); } catch { /* already stopped */ }
    node.source.disconnect();
    node.gain.disconnect();
  }

  /**
   * Drop a swap that was scheduled but has not been adopted, and undo what
   * scheduling it did to the node still playing: the queued node is
   * stopped before it ever sounds, its retirement timer is cleared, and
   * the outgoing node's fade-out is cancelled and its gain put back to 1.
   *
   * That last part is why the old node is no longer *stopped* at the seam
   * (see `_scheduleSwap`): a scheduled stop cannot be reliably taken back,
   * so cancelling a swap would have left the music simply ending at a seam
   * nothing ever crossed.
   */
  _cancelPendingSwap() {
    if (!this._pendingSwap) return;
    const { source, gain, seamTime, outgoing, retireTimer } = this._pendingSwap;
    clearTimeout(retireTimer);
    try { source.stop(); } catch { /* never started, or already stopped */ }
    source.disconnect();
    gain.disconnect();
    if (outgoing && !outgoing.retired) {
      outgoing.gain.gain.cancelScheduledValues(seamTime);
      // Not a bare 1 -- this node's own steady-state level already
      // includes the loudness gain (see `_scheduleSwap`), and cancelling a
      // swap must restore exactly that, or the still-playing node jumps to
      // unity for an instant.
      outgoing.gain.gain.setValueAtTime(dbToLinear(this._section?.loudnessGainDb || 0), seamTime);
    }
    this._pendingSwap = null;
  }

  /** The scheduled swap's seam has arrived: the new node is already
   *  playing (the audio thread started it), so this is bookkeeping only. */
  _adoptSwap() {
    const swap = this._pendingSwap;
    this._pendingSwap = null;
    // TEMP diagnostic for the 2026-09-12 "sine noise" hunt -- remove once
    // the repeat on tutti-in-fila/1431dc68@60% is understood.
    console.debug(`[player] adoptSwap now audible at ${swap.speedPct}% (was ${this._speedPct}%)`);
    // Deliberately does NOT tear the outgoing node down: it is still
    // fading, and `_scheduleSwap`'s own timer retires it once it has
    // finished. See that function for the click this caused.
    this._speedPct = swap.speedPct;
    this._semitones = swap.semitones;
    this._buffer = swap.buffer;
    this._active = {
      source: swap.source,
      gain: swap.gain,
      anchor: { startTime: swap.seamTime, offset: swap.clock.loopStart, clock: swap.clock },
    };
    this._nextSeam = seamTimeAt(this._active.anchor, 0);
    // The rung asked for is audible from this instant -- the one moment a
    // screen can stop showing it as pending.
    this._announceRung();
  }

  _startAt(offset) {
    const clock = this._clock();
    // Clamp into the render that is actually loaded. Web Audio, handed an
    // offset past `loopEnd`, plays to the end of the buffer and stops
    // instead of looping -- and `seamTimeAt(anchor, 0)` for such an offset
    // lands in the PAST, so `_tick` would read a lap as already complete
    // and fire 'pass' on its very first call. That writes a rep nobody
    // played into an append-only ledger, which is the one file this repo
    // cannot repair. Every caller should be passing something in range;
    // this is the belt to that brace. FOUND LIVE 2026-09-11.
    const safeOffset = Math.min(clock.loopEnd, Math.max(0, offset));
    if (safeOffset !== offset) {
      // The position handed in was not inside the render that is loaded, so
      // where playback actually resumes is a guess. A lap that begins from
      // a guess is not a lap anyone played: disqualify it and let the next
      // natural wrap re-arm the one after, exactly as a seek does.
      this._qualified = false;
    }
    const gain = this.ctx.createGain();
    gain.gain.value = dbToLinear(this._section?.loudnessGainDb || 0);
    const source = this.ctx.createBufferSource();
    source.buffer = this._buffer;
    source.loop = true;
    source.loopStart = clock.loopStart;
    source.loopEnd = clock.loopEnd;
    source.connect(gain).connect(this.ctx.destination);
    const startTime = this.ctx.currentTime;
    source.start(startTime, safeOffset);
    this._active = { source, gain, anchor: { startTime, offset: safeOffset, clock } };
    this._nextSeam = seamTimeAt(this._active.anchor, 0);
  }

  _stopEverything() {
    // Retire whatever is mid-fade first: a node left over from a swap that
    // was adopted moments ago is still connected on purpose, and a
    // teardown has to take it with it rather than wait for its timer.
    const retiring = this._pendingSwap?.outgoing;
    this._cancelPendingSwap();
    if (retiring && retiring !== this._active) this._retire(retiring);
    this._retire(this._active);
    this._active = null;
    this._nextSeam = null;
  }

  _startTimer() {
    if (this._timer) return;
    this._timer = setInterval(() => this._tick(), TICK_MS);
    // Node (the tests) hands back a Timeout, not a number; an unref'd one
    // does not hold the process open. No-op in a browser.
    if (this._timer && typeof this._timer.unref === 'function') this._timer.unref();
  }

  _stopTimer() {
    if (!this._timer) return;
    clearInterval(this._timer);
    this._timer = null;
  }

  /**
   * J3: count the seams the computed clock says have passed. Exposed
   * (rather than closed over inside the interval) so a test can drive it
   * against a synthetic AudioContext — the whole reason the seam is
   * arithmetic and not an event is that there IS no event to wait for.
   */
  _tick() {
    if (!this._playing || !this._active) return;
    const now = this.ctx.currentTime;
    // An `atSeam` swap (_scheduleSwap's own doc) is scheduled moments from
    // now, decoupled from the OLD anchor's own periodicity -- `_nextSeam`
    // below still names that anchor's next NATURAL wrap, a full lap away,
    // so a swap sitting at `now + SWAP_MIN_LEAD_S` would starve behind it
    // forever if adoption only happened inside that loop. Checked here,
    // outside it and before the `_nextSeam` guard, and NOT through the
    // qualified/'pass' machinery below: the pass for this lap already
    // fired (that is the whole reason this swap exists), so firing another
    // one here would count a lap nobody played twice.
    if (this._pendingSwap && this._pendingSwap.atSeam && now >= this._pendingSwap.seamTime - SEAM_EPS) {
      this._adoptSwap();
    }
    if (this._nextSeam === null) return;
    let guard = 0;
    while (this._nextSeam !== null && now >= this._nextSeam - SEAM_EPS && guard++ < 1000) {
      const seam = this._nextSeam;
      if (this._qualified) {
        this.dispatchEvent(
          new CustomEvent('pass', { detail: { sectionId: this._section.sectionId } }),
        );
      }
      // Whatever disqualified the last lap, the one starting now begins at
      // loopStart by construction of a native loop — so it is eligible.
      this._qualified = true;
      if (this._pendingSwap && this._pendingSwap.seamTime <= seam + SEAM_EPS) {
        this._adoptSwap();
      } else {
        this._nextSeam = seam + this._active.anchor.clock.lap;
      }
    }
  }

  _require(method) {
    if (!this._section || !this._buffer) {
      throw new Error(`BufferEngine.${method}: call loadSection() first`);
    }
  }
}

/**
 * Phase 1.5: instant playback while the cache is cold. Wraps one
 * `BufferEngine` (eager — owns the shared `AudioContext`) and one
 * `RealtimeEngine` (lazy — created only the first time a fallback is
 * actually needed) behind the SAME external surface every caller already
 * uses (`loadSection`/`play`/`pause`/`restartSection`/`seek`/
 * `setSpeedPct`/`setSemitones`/`destroy`, the `speedPct`/`semitones`/
 * `targetSpeedPct`/`targetSemitones`/`pending`/`playing` getters, and the
 * `'pass'`/`'rung'`/`'rendering'`/`'error'` events), plus one new getter,
 * `kind` (`'buffer'|'realtime'` — whichever engine is audible right now),
 * and a new `'kind'` event (`detail: {kind}`) fired whenever it changes.
 *
 * The trigger this whole class hangs off already exists and needed no
 * changes: `BufferEngine._fetchRender` fires `'rendering'` with a non-null
 * `stage` the INSTANT a fetch first comes back 202 — before any poll delay.
 * A cache HIT never fires it at all. So:
 *
 *  - `loadSection()` races `_buffer.loadSection()` against that event. No
 *    `'rendering'` before the buffer resolves -> cache hit, stay on
 *    `_buffer`, `_realtime` is never even constructed (the common case
 *    costs nothing extra). `'rendering'` fires first -> cache miss, load
 *    `_realtime` instead and resolve `loadSection()` once IT is ready; the
 *    still-building buffer promise is awaited separately in the
 *    background and arms `_pendingBufferReady` on success.
 *  - The swap back to the sample-exact loop is a HARD CUT (no crossfade —
 *    the two node graphs are too different to blend) timed to
 *    `_realtime`'s own next natural `'pass'` (its worklet's loop wrap): the
 *    lap that just finished on realtime still counts, and the incoming
 *    buffer lap starts at exactly `loopStart` via the new
 *    `BufferEngine.playFromLoopStart()` — the same position every ORDINARY
 *    natural wrap already begins from.
 *  - The same `'rendering'` signal, still listened to after the initial
 *    load, is also what triggers the reverse drop (buffer -> realtime)
 *    for a MID-SESSION press that lands on an uncached rung/shift/source —
 *    immediate, mid-phrase, not deferred to the old rung's own loop end
 *    (that deferral is `BufferEngine`'s own `_scheduleSwap` behaviour,
 *    unchanged for the common case of a rung that's already built).
 *
 * `_buffer.targetSpeedPct`/`targetSemitones`/`pending` are the source of
 * truth for "what is this session building toward" regardless of which
 * engine is currently audible — `_buffer` keeps tracking them even while
 * paused mid-fallback, which is exactly what `screens/practice.js`'s
 * pending-swap status text already expects to read.
 * @extends EventTarget
 */
export class HybridEngine extends EventTarget {
  /** @param {AudioContext} [audioContext] - reused if supplied, else created */
  constructor(audioContext) {
    super();
    this._ownsContext = !audioContext;
    this.ctx = audioContext || new AudioContext();
    this._buffer = new BufferEngine(this.ctx);
    /** @type {RealtimeEngine | null} */
    this._realtime = null;
    /** @type {'buffer' | 'realtime' | null} */
    this._active = null;
    this._section = null;
    this._playing = false;
    // A background render finished and is waiting for _realtime's next
    // natural 'pass' to hard-cut in -- see _swapToBuffer().
    this._pendingBufferReady = false;
    // False once _buffer has failed OUTRIGHT for this section (no
    // rubberband binary at all, or a build that ultimately errors) --
    // permanently on realtime for the rest of this section once false,
    // same degrade path this class replaces from ensureEngine()'s old
    // try/catch.
    this._bufferUsable = true;
    // Set by loadSection() while its own race is undecided; consumed
    // exactly once by _onBufferRendering() if a cache MISS is confirmed
    // before the buffer promise itself settles. Kept as a field (not a
    // closure-local) because _onBufferRendering is a permanent listener,
    // not scoped to one loadSection() call.
    this._loadDecision = null;
    this._destroyed = false;

    this._buffer.addEventListener('pass', (e) => {
      if (this._active === 'buffer') this.dispatchEvent(new CustomEvent('pass', { detail: e.detail }));
    });
    this._buffer.addEventListener('rung', () => {
      if (this._active === 'buffer') this._announceRung();
    });
    this._buffer.addEventListener('rendering', (e) => this._onBufferRendering(e));
    // A 422 is "this rung is off the render grid", not a failed render: the buffer
    // engine keeps the target latched and says so instead of raising 'error', and a
    // press that was audible on the buffer drops to the live stretcher at once. There
    // is nothing to swap back to, so no background watch is armed.
    this._buffer.fallbackOnOffGrid = true;
    this._buffer.addEventListener('offgrid', () => {
      if (this._active === 'buffer') this._dropToRealtime({ arm: false });
    });
    this._buffer.addEventListener('error', (e) => {
      if (this._active === 'buffer') {
        this.dispatchEvent(new CustomEvent('error', { detail: e.detail }));
      } else {
        // The background build failed while realtime is already covering
        // for it -- the room is still playing fine, nothing here is worth
        // alarming the user about (statusBarState's "engine crashed"
        // message would be actively wrong: nothing crashed).
        console.warn(`HybridEngine: background render failed (${e.detail?.error?.message}) — staying on the live stretcher.`);
        this._bufferUsable = false;
      }
    });
  }

  /** Whichever engine is audible right now — 'buffer' before anything has
   *  been decided too (loadSection() always settles this before it
   *  resolves, so callers never actually observe the null default). */
  get kind() { return this._active === 'realtime' ? 'realtime' : 'buffer'; }

  _activeEngine() {
    if (this._active === 'realtime' && this._realtime) return this._realtime;
    return this._buffer;
  }

  get speedPct() { return this._activeEngine().speedPct; }
  get semitones() { return this._activeEngine().semitones; }
  // What this SESSION is building toward, regardless of which engine is
  // currently audible -- _buffer keeps tracking these even while paused
  // mid-fallback (see the class doc).
  get targetSpeedPct() { return this._buffer.targetSpeedPct; }
  get targetSemitones() { return this._buffer.targetSemitones; }
  get pending() { return this._buffer.pending; }
  get playing() { return this._playing; }

  /**
   * Fetch/decode and prepare *section*, deciding within this one call
   * whether the room starts on the sample-exact cache (a hit) or the
   * live stretcher (a miss) -- see the class doc.
   * @param {SectionLoad & {slug: string, crossfadeMs?: number, source?: string}} section
   */
  async loadSection(section) {
    if (this._destroyed) {
      throw new Error('HybridEngine.loadSection: engine already destroyed');
    }
    this._section = section;
    this._pendingBufferReady = false;
    this._bufferUsable = true;
    this._active = null;
    delete this.position;

    const bufferPromise = this._buffer.loadSection(section);

    await new Promise((resolve) => {
      let settled = false;
      const settle = (fn) => { if (settled) return; settled = true; fn(); };

      // Triggered by _onBufferRendering the moment a cache MISS is
      // confirmed (a 202) -- the earliest possible signal, before any poll
      // delay.
      this._loadDecision = () => settle(() => resolve(this._startRealtimeForLoad()));

      bufferPromise.then(
        () => settle(() => { this._setActive('buffer'); resolve(); }),
        (err) => settle(() => resolve(this._startRealtimeForLoad().then(() => {
          if (err && err.status === 422) {
            // Off-grid target (docs/09 5.2: multiples of 2.5%, shift within +-6).
            // Realtime covers THIS rung; the cache is still good for the on-grid ones,
            // so _bufferUsable stays true and no swap-back is armed for it.
            console.info(`HybridEngine: ${err.message} — on the live stretcher for this rung.`);
            return;
          }
          // Total, immediate failure -- no 'rendering' ever fired, so this
          // is the "no rubberband binary at all" degrade path, not a
          // mid-build failure. The section stays playable, just only on
          // the fallback engine for its whole lifetime (see _bufferUsable).
          this._bufferUsable = false;
          console.warn(`HybridEngine: no render cache for this section (${err && err.message}) — falling back to the live stretcher; the loop seam will not be sample-exact.`);
        }))),
      );
    });
    this._loadDecision = null;

    // Settled on realtime because of a genuine cache MISS (not the
    // total-failure branch above, which already marked _bufferUsable
    // false) -- the background render is still building; arm the swap-back
    // watch on the SAME promise this loadSection() call kicked off.
    if (this._active === 'realtime' && this._bufferUsable && !this._buffer.targetOffGrid) {
      this._armBackgroundBuffer(bufferPromise, this._buffer.targetSpeedPct, this._buffer.targetSemitones);
    }
  }

  /** Lazily create `_realtime`, wiring its 'pass'/'rung'/'error' listeners
   *  exactly once -- the swap-back trigger (its own 'pass') and the
   *  rung-forwarding gate both live here so every call site that needs
   *  `_realtime` shares the same wiring. */
  _ensureRealtime() {
    if (this._realtime) return this._realtime;
    this._realtime = new RealtimeEngine(this.ctx);
    this._realtime.addEventListener('pass', (e) => {
      // The lap that just finished on realtime still counts, whether or
      // not a swap is about to follow it.
      this.dispatchEvent(new CustomEvent('pass', { detail: e.detail }));
    });
    // Hooked at the BOUNDARY itself, not the (conditional) 'pass' event
    // above: the swap belongs at the very next loop boundary regardless of
    // whether that lap also qualified as a pass. A mid-session drop
    // (_dropToRealtime) seeks to carry position across, and a seek always
    // disqualifies the lap it lands in (RealtimeEngine's own existing
    // contract) -- that must not also delay the hard-cut by an extra lap.
    const onBoundary = this._realtime._onBoundary.bind(this._realtime);
    this._realtime._onBoundary = () => {
      onBoundary();
      if (this._pendingBufferReady && this._active === 'realtime') this._swapToBuffer();
    };
    this._realtime.addEventListener('rung', () => {
      if (this._active === 'realtime') this._announceRung();
    });
    this._realtime.addEventListener('error', (e) => {
      // A worklet crash matters regardless of which engine the room
      // THOUGHT it was on -- always forward.
      this.dispatchEvent(new CustomEvent('error', { detail: e.detail }));
    });
    return this._realtime;
  }

  /** Load `_realtime` at the session's current target speed/semitones and
   *  make it the active engine -- shared by loadSection()'s cache-miss/
   *  total-failure branches, both of which start fresh (nothing has played
   *  yet, so there is no position to carry over). */
  async _startRealtimeForLoad() {
    this._ensureRealtime();
    this._realtime.setSpeedPct(this._buffer.targetSpeedPct);
    this._realtime.setSemitones(this._buffer.targetSemitones);
    this._setActive('realtime');
    await this._realtime.loadSection(this._section);
  }

  /**
   * `'rendering'` always forwards outward (the status bar's existing
   * listener needs no changes regardless of which engine is audible). A
   * non-null `stage` additionally means "a build just started" -- during
   * loadSection()'s own race that resolves the pending decision; once
   * already settled on `_active === 'buffer'`, it means a MID-SESSION
   * press just landed on an uncached combo, and triggers the drop.
   */
  _onBufferRendering(e) {
    this.dispatchEvent(new CustomEvent('rendering', { detail: e.detail }));
    if (!e.detail.stage) return;
    if (this._loadDecision) { this._loadDecision(); return; }
    if (this._active === 'buffer') this._dropToRealtime();
  }

  /**
   * A MID-SESSION press (setSpeedPct/setSemitones) landed on a combo the
   * cache doesn't have yet, discovered via `_buffer`'s own 'rendering'
   * event. Drops to the live stretcher IMMEDIATELY -- mid-phrase, not
   * deferred to the old rung's own loop end -- carrying position across
   * through SOURCE seconds (the one clock both engines agree on).
   */
  async _dropToRealtime({ arm = true } = {}) {
    const sourceSeconds = this._buffer.sourcePosition();
    const wasPlaying = this._playing;
    this._buffer.pause();
    const targetSpeed = this._buffer.targetSpeedPct;
    const targetSemi = this._buffer.targetSemitones;
    this._ensureRealtime();
    this._realtime.setSpeedPct(targetSpeed);
    this._realtime.setSemitones(targetSemi);
    // Set BEFORE the await: a second 'rendering' event (another poll tick
    // on the same still-building render) must see _active !== 'buffer' so
    // _onBufferRendering doesn't re-enter this method concurrently.
    this._setActive('realtime');
    try {
      await this._realtime.loadSection(this._section);
      this._realtime.seek(sourceSeconds);
      if (wasPlaying) this._realtime.play();
    } catch (err) {
      this.dispatchEvent(new CustomEvent('error', { detail: { error: err } }));
      return;
    }
    // Reuses the SAME in-flight render the 'rendering' event we just
    // reacted to came from -- BufferEngine._render already dedupes two
    // callers wanting the same (speed, semitones) into one shared
    // promise/poll loop (its own doc), so this costs no extra fetch.
    if (arm) {
      this._armBackgroundBuffer(this._buffer._render(targetSpeed, targetSemi), targetSpeed, targetSemi);
    }
  }

  /** Watch *promise* (a render build) and arm `_pendingBufferReady` once it
   *  resolves, guarded against a STALE resolve: if the target has moved
   *  again by the time it lands, this specific build is no longer wanted
   *  and must not trigger a swap to the wrong rung. */
  _armBackgroundBuffer(promise, speedPct, semitones) {
    promise.then(
      () => {
        if (this._buffer.targetSpeedPct === speedPct && this._buffer.targetSemitones === semitones
          && !this._buffer.targetOffGrid) {
          this._pendingBufferReady = true;
        }
      },
      (err) => {
        if (err && err.status === 422) return; // off-grid: nothing will ever build, and that is fine
        this._bufferUsable = false;
        console.warn(`HybridEngine: background render failed (${err && err.message}) — staying on the live stretcher.`);
      },
    );
  }

  /** The hard-cut handoff, realtime -> buffer: triggered only from
   *  `_realtime`'s own 'pass' listener (see _ensureRealtime), so realtime
   *  is, by construction, playing at this exact moment. */
  _swapToBuffer() {
    this._pendingBufferReady = false;
    this._realtime.pause();
    this._setActive('buffer');
    this._buffer.playFromLoopStart();
  }

  /** Set which engine is audible, keep the `position` duck-typing contract
   *  `screens/practice.js` already relies on intact (`typeof engine.position
   *  === 'function'` — present only while there is an honest one to give,
   *  i.e. only while `_buffer` is active; RealtimeEngine has never had one,
   *  deliberately, per its own module doc), and announce both the rung and
   *  the kind change. */
  _setActive(kind) {
    this._active = kind;
    if (kind === 'buffer') {
      this.position = () => this._buffer.position();
    } else {
      delete this.position;
    }
    this._announceRung();
    this.dispatchEvent(new CustomEvent('kind', { detail: { kind } }));
  }

  /** Re-derive the 'rung' detail off whichever engine is active right now,
   *  rather than forwarding each sub-engine's own event verbatim -- a
   *  single source of truth for "what is audible" that's correct exactly
   *  when `_active` changes as well as when a sub-engine's own target
   *  moves. */
  _announceRung() {
    const src = this._activeEngine();
    this.dispatchEvent(new CustomEvent('rung', {
      detail: {
        speedPct: src.speedPct,
        semitones: src.semitones,
        targetSpeedPct: this._buffer.targetSpeedPct,
        targetSemitones: this._buffer.targetSemitones,
        pending: this._buffer.pending,
      },
    }));
  }

  /** @see RealtimeEngine.countTail — the 'pass' comes out through the usual forwarding. */
  countTail() {
    if (this._active) this._activeEngine().countTail();
  }

  /** SOURCE seconds from whichever engine is audible; null before load.
   *  (RealtimeEngine's is an estimate good to a few ms -- fine for a
   *  playhead, still not trusted to schedule a metronome click.) */
  sourcePosition() {
    if (!this._active) return null;
    return this._activeEngine().sourcePosition();
  }

  /**
   * @param {number} pct
   * @param {{atSeam?: boolean}} [opts]
   * @returns {Promise<void>}
   */
  setSpeedPct(pct, opts) {
    return this._changeTarget(() => this._buffer.setSpeedPct(pct, opts));
  }

  /**
   * @param {number} n
   * @param {{atSeam?: boolean}} [opts]
   * @returns {Promise<void>}
   */
  setSemitones(n, opts) {
    return this._changeTarget(() => this._buffer.setSemitones(n, opts));
  }

  /** Always delegates the target/fetch bookkeeping to `_buffer` (so
   *  `pending`/`targetSpeedPct`/a cache-miss `'rendering'` all keep working
   *  exactly as today, whichever engine is currently audible — see
   *  `_onBufferRendering` for what a cache miss triggers while `_buffer`
   *  is the active one). Additionally, if a SECOND press arrives while
   *  ALREADY in the realtime fallback, applies it live (instant — no
   *  debounce needed at this layer, `screens/practice.js` already
   *  debounces the press) and re-arms the background watch for the NEW
   *  target, discarding whatever was pending for the superseded one. */
  _changeTarget(applyToBuffer) {
    const promise = applyToBuffer();
    if (this._active === 'realtime' && this._realtime) {
      const targetSpeed = this._buffer.targetSpeedPct;
      const targetSemi = this._buffer.targetSemitones;
      this._realtime.setSpeedPct(targetSpeed);
      this._realtime.setSemitones(targetSemi);
      this._pendingBufferReady = false; // whatever was pending is stale now
      this._armBackgroundBuffer(promise, targetSpeed, targetSemi);
    }
    return promise;
  }

  /** Start (or resume) playback on whichever engine is audible. */
  play() {
    this._playing = true;
    this._activeEngine().play();
  }

  /** Pause whichever engine is audible. */
  pause() {
    this._playing = false;
    this._activeEngine().pause();
  }

  /**
   * @param {boolean} [playing] - whether playback should be running after
   *   the restart; forwarded to RealtimeEngine.restartSection() exactly as
   *   screens/practice.js already calls it (BufferEngine.restartSection()
   *   ignores the argument and reads its own `_playing` instead — same as
   *   today).
   */
  restartSection(playing) {
    if (playing !== undefined) this._playing = playing !== false;
    // The status bar offers "swaps at the next lap, or press Restart now"
    // while a finished render waits for the live stretcher's next wrap.
    // Restart IS that "now": restarting only the realtime engine left the
    // render queued (and the bar up) for another full lap. FOUND LIVE
    // 2026-12-21, Paolo, john-holmes@60%.
    if (this._active === 'realtime' && this._pendingBufferReady && this._bufferUsable) {
      this._pendingBufferReady = false;
      this._realtime.pause();
      this._setActive('buffer');
      this._buffer.playFromLoopStart({ fromStart: true, play: this._playing });
      return;
    }
    this._activeEngine().restartSection(playing);
  }

  /** @param {number} sourceSeconds */
  seek(sourceSeconds) {
    this._activeEngine().seek(sourceSeconds);
  }

  /** Tear down both sub-engines. No further events fire after this. */
  destroy() {
    if (this._destroyed) return;
    this._destroyed = true;
    this._buffer.destroy();
    if (this._realtime) this._realtime.destroy();
    if (this._ownsContext) {
      this.ctx.close().catch(() => {
        // already closed or never resumed -- nothing left to clean up
      });
    }
  }
}

/**
 * Factory, D0's judgement call per the plan's brief: routing construction
 * through one function rather than importing a class directly means a
 * caller never has to change its import to change engine.
 *
 * `kind` picks which of the two docs/03-audio-engine.md describes:
 * `"realtime"` (the default) for EXPLORING — dragging the speed slider,
 * scrubbing, auditioning a boundary, where instant response matters and
 * seams do not — and `"buffer"` for PRACTISING, where the seam is the
 * whole point and the speed is one of a handful of discrete rungs. The
 * table in that document is the decision; this parameter is only how it
 * gets expressed.
 *
 * A third kind, `"hybrid"`, is `"buffer"` with `"realtime"` standing in
 * whenever the render cache is cold (Phase 1.5) — `screens/practice.js`'s
 * own choice, since PRACTISING should never sit silent waiting for a
 * build. `screens/song.js`'s preview transport has no cache to be cold and
 * keeps using the plain `"realtime"` kind unchanged.
 * @param {AudioContext} [audioContext]
 * @param {{kind?: "realtime" | "buffer" | "hybrid"}} [options]
 * @returns {RealtimeEngine | BufferEngine | HybridEngine}
 */
export function createEngine(audioContext, { kind = 'realtime' } = {}) {
  if (kind === 'hybrid') return new HybridEngine(audioContext);
  return kind === 'buffer' ? new BufferEngine(audioContext) : new RealtimeEngine(audioContext);
}
