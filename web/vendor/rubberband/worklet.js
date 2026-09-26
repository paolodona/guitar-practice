/**
 * worklet.js — the pull-driven Rubber Band AudioWorkletProcessor that
 * actually plays a practice section for web/player.js's RealtimeEngine
 * (plan unit D4). It lives beside rubberband.wasm because the two are
 * one unit — this file's whole job is driving that binary correctly —
 * and separately from player.js because a worklet processor can only be
 * loaded from its own script URL (`audioWorklet.addModule(...)`), never
 * imported as a normal ES module into the main thread.
 *
 * Adapted from tools/rb-probe/rb-worklet.js, the measured prototype
 * (docs/03-audio-engine.md, 2026-09-05) that proved this exact
 * pull-driven shape survives ratio 2.0 in real time on this build. This
 * version drops the probe's timing/stats instrumentation — that
 * question is already answered — and adds what a practice loop needs
 * and a throughput probe never had to: play/pause gating, looping the
 * section indefinitely, live ratio/pitch changes, a restart, and
 * correctly dropping the engine's start-of-stream warm-up output.
 *
 * ---- Why pull-driven, not push-driven ----
 * A processor that takes one quantum from an upstream node and hands one
 * quantum back cannot hold any ratio but 1.0: at ratio 2.0 the stretcher
 * emits two output frames per input frame, so a quantum-in/quantum-out
 * shape accumulates a frame of surplus per frame of input and its
 * latency grows without bound (below 1.0 it starves instead). That is
 * why the published `rubberband-web` worklet does not work here, and why
 * this processor takes no audio input at all (`numberOfInputs: 0`) and
 * instead owns the section's decoded source samples itself, pulling
 * exactly as many as `rb_get_samples_required()` asks for until
 * `rb_available()` covers the quantum. See docs/03-audio-engine.md.
 *
 * ---- Looping the section ----
 * The section — pre-roll included — lives in `this.source`, one
 * Float32Array per channel, decoded and sliced by player.js on the main
 * thread (this processor never touches an AudioBuffer or the network).
 * `readPos` is the next source frame to feed the stretcher. The first
 * lap runs [0, sourceLen) — pre-roll included, per CLAUDE.md's "pre-roll
 * is part of the buffer, not a separate source". Every lap after that
 * runs [loopStartFrame, sourceLen) — the pre-roll is a lead-in played
 * once, not on every pass. Reaching `sourceLen` never sets `done`: it
 * wraps `readPos` back to `loopStartFrame` and keeps feeding the same
 * never-finalized Rubber Band stream (rb_process's `final` argument is
 * always 0 here — a continuous stream is exactly what "loop" means to a
 * pull-driven stretcher). Each lap posts `{type:'boundary', contextTime}`
 * once its end has been HEARD (`playPos`, not `readPos`, which leads the
 * audio by the stretcher's latency)
 * to the main thread; player.js's RealtimeEngine turns that into a
 * `pass` event, or withholds one, per the pass-detection contract in its
 * own module doc — this file only reports "reached the end", it does
 * not decide whether the lap counts.
 *
 * A phase vocoder's analysis window has no idea the content just looped,
 * so the seam lands wherever the window happens to be — not sample-exact
 * — and that is the expected, already-documented Phase 0 defect (a tick
 * once per loop; docs/03-audio-engine.md, trap 3). Fixing that means a
 * pre-rendered AudioBuffer with a native, sample-exact loop, which is
 * Phase 2's BufferEngine, not this one — CLAUDE.md's "practice speeds
 * are discrete" invariant and the plan's "a stated exception, not a
 * silent breach" cover why that is deliberate here.
 *
 * ---- The start-of-stream warm-up, and why it is handled here ----
 * R3 requires `preferredStartPad` frames of silence fed before the first
 * real input so its analysis windows have context, and reports
 * `startDelay` frames of output that correspond to that pad and must be
 * discarded before what comes out means anything (measured
 * 2026-09-05: 2048/2048 frames on R3, 2170 with a pitch shift, 1024/1024
 * on R2 — docs/03-audio-engine.md). That accounting is mechanical — it
 * is how the WASM API is driven correctly at all, on every reset of the
 * stream (construction, and every restart()) — and is a different thing
 * from the source-time/playback-time mapping clock.py owns for the
 * offline-rendered cache (Phase 2): this engine has no rendered file and
 * makes no claim about mapping its output frames back to source seconds.
 * `toDrop` below is this file's own bookkeeping for the mechanical half;
 * nothing here recomputes or second-guesses the clock.py half.
 *
 * ---- What this file must never do ----
 * Call `performance.now()`. `performance` does not exist in
 * AudioWorkletGlobalScope (measured, docs/03-audio-engine.md) — there is
 * no timing instrumentation left in this file for exactly that reason.
 * The one clock this scope has, and the one `boundary` messages carry,
 * is `currentTime` — the global that already mirrors the owning
 * AudioContext's currentTime, with no `performance` involved.
 *
 * ---- Message protocol (AudioWorkletNode.port) ----
 * Main -> worklet: {type:'play'} {type:'pause'} {type:'restart'}
 *   {type:'setRatio', ratio} {type:'setPitch', scale} {type:'destroy'}
 *   {type:'seek', frame} (Phase 1.5, P1 -- see below)
 * Worklet -> main: {type:'ready'} (once, after construction succeeds)
 *   {type:'boundary', contextTime} (once per completed lap, `loop: true` only)
 *   {type:'ended'} (once, `loop: false` only -- see below)
 *   {type:'position', frame, contextTime, playing} (~every 23ms, and at once
 *     after play/pause/seek/restart/setRatio): `frame` is the input frame
 *     audible at `contextTime` -- RealtimeEngine.sourcePosition()'s input
 *
 * ---- seek (Phase 1.5, P1) ----
 * player.js converts the clicked position from absolute source seconds to
 * a frame offset *within this processor's own `source` slice* (the only
 * place that conversion can happen, since it needs rawStartFrame/sr from
 * loadSection) and sends that frame here -- this processor owns the
 * source samples and the frame-accurate clock, so the actual jump (and
 * the authoritative clamp against sourceLen) happens here, not in
 * player.js. Handled like `restart` (rb_reset, re-feed the warm-up pad)
 * because the jump is just as much a discontinuity for the phase
 * vocoder's analysis history as a restart is -- the difference is only
 * which frame `readPos` lands on afterwards, and that seek does not
 * force `playing` true (a seek while paused stays paused). Does not post
 * a `boundary` itself -- a seek is not a completed lap, and player.js's
 * RealtimeEngine.seek() disqualifies the in-flight lap on its own side of
 * the port, per the pass-detection contract in player.js's module doc.
 *
 * ---- Non-looping playback (Phase 1.5, R1) ----
 * `processorOptions.loop` (default true) governs what happens when
 * `readPos` reaches `sourceLen`: `true` wraps to `loopStartFrame` and posts
 * `boundary`, as above -- unchanged, still what practice.js's looping
 * engine uses. `false` is screens/song.js's plain preview player: there is
 * nothing to wrap to, so this processor instead flushes Rubber Band's own
 * internal buffer once (`rb_process(..., final=1)`, never used by the
 * looping path, which never finalizes its stream) and stops feeding
 * (`this.ended`). `process()` keeps draining already-buffered output as
 * normal until `rb_available()` is genuinely exhausted, then posts
 * `{type:'ended'}` exactly once and gates `playing` false, the same gate
 * `pause` uses -- so nothing downstream has to distinguish "paused" from
 * "reached the end" to know playback has stopped. `ended` is a separate
 * message from `boundary` on purpose: only `boundary` ever reaches
 * RealtimeEngine's pass-qualification bookkeeping, so a non-looping
 * preview cannot produce a `pass` event by construction, not by a check
 * someone has to remember to add on the main-thread side.
 */

const OPT = {
  ProcessRealTime: 0x00000001,
  ThreadingNever: 0x00010000,
  FormantPreserved: 0x01000000,
  EngineFiner: 0x20000000, // R3 -- CLAUDE.md: "Rubber Band, --fine, --formant"
};

class RubberBandLooper extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const o = options.processorOptions;
    this.channels = o.channels;
    this.source = o.source; // one Float32Array per channel, pre-roll included
    this.sourceLen = o.source[0].length;
    this.loopStartFrame = o.loopStartFrame; // index into `source` where the pre-roll ends
    this.blockSize = o.blockSize || 1024;
    this.loop = o.loop !== false; // Phase 1.5, R1: false -> plays once, posts 'ended', never 'boundary'
    this.ended = false; // set once the non-looping source has been fully fed
    this.endedPosted = false; // 'ended' fires exactly once, when rb_available() also finally drains
    this.playing = false; // gate: while false, process() emits silence and consumes nothing
    this.destroyed = false;

    // Standalone instantiation, no Emscripten glue: nine imports, none of
    // which this path ever actually calls (see web/vendor/README.md for
    // provenance). `module` arrived through processorOptions -- it is
    // structured-cloneable, so there is no fetch and no async gap here.
    const inst = new WebAssembly.Instance(o.module, {
      env: { emscripten_notify_memory_growth: () => this._refresh() },
      wasi_snapshot_preview1: {
        fd_close: () => 0, fd_write: () => 0, fd_seek: () => 0, fd_read: () => 0,
        environ_sizes_get: () => 0, environ_get: () => 0, clock_time_get: () => 0,
        proc_exit: () => { throw new Error('proc_exit'); },
      },
    });
    this.x = inst.exports;
    if (this.x._initialize) this.x._initialize();
    this._refresh();

    const rbOpts = OPT.ProcessRealTime | OPT.ThreadingNever | OPT.FormantPreserved | OPT.EngineFiner;
    this.rb = this.x.rb_new(sampleRate, this.channels, rbOpts, o.timeRatio, o.pitchScale || 1.0);
    this.x.rb_set_max_process_size(this.rb, this.blockSize);

    // Scratch in WASM memory: one pointer array plus one buffer per
    // channel, each direction (input to Rubber Band, output from it).
    this.inPtrs = this.x.wasm_malloc(this.channels * 4);
    this.outPtrs = this.x.wasm_malloc(this.channels * 4);
    this.inBuf = [];
    this.outBuf = [];
    for (let c = 0; c < this.channels; c++) {
      this.inBuf.push(this.x.wasm_malloc(this.blockSize * 4));
      this.outBuf.push(this.x.wasm_malloc(this.blockSize * 4));
    }
    this._refresh();
    for (let c = 0; c < this.channels; c++) {
      this.HEAPU32[(this.inPtrs >> 2) + c] = this.inBuf[c];
      this.HEAPU32[(this.outPtrs >> 2) + c] = this.outBuf[c];
    }

    this.startDelay = this.x.rb_get_start_delay(this.rb);
    this.preferredStartPad = this.x.rb_get_preferred_start_pad(this.rb);
    this.readPos = 0;
    this.toDrop = this.startDelay; // output frames still to discard before real audio begins
    this._feedSilence(this.preferredStartPad);

    // The input frame the AUDIBLE output corresponds to. `readPos` leads it
    // by whatever the stretcher is holding; once the warm-up is dropped,
    // every real output frame advances this by 1/timeRatio input frames.
    // This, not readPos, decides the lap boundary and the reported position.
    this.timeRatio = o.timeRatio;
    this.playPos = 0;
    this.quantaSinceReport = 0;

    this.port.onmessage = (e) => this._onMessage(e.data);
    this.port.postMessage({ type: 'ready' });
    this._reportPosition();
  }

  _reportPosition() {
    this.quantaSinceReport = 0;
    this.port.postMessage({ type: 'position', frame: this.playPos, contextTime: currentTime, playing: this.playing });
  }

  /** Advance the audible position by `got` real output frames, wrapping the
   *  lap (and posting its boundary) when the end has actually been heard. */
  _advancePlayPos(got) {
    this.playPos += got / this.timeRatio;
    if (this.playPos < this.sourceLen) return;
    if (!this.loop) {
      this.playPos = this.sourceLen;
      return;
    }
    this.playPos = this.loopStartFrame + (this.playPos - this.sourceLen);
    this.port.postMessage({ type: 'boundary', contextTime: currentTime });
  }

  _refresh() {
    const b = this.x.memory.buffer;
    this.HEAPF32 = new Float32Array(b);
    this.HEAPU32 = new Uint32Array(b);
  }

  // ALLOW_MEMORY_GROWTH can detach the buffer views; re-derive them
  // whenever the underlying ArrayBuffer has been replaced.
  _heaps() {
    if (this.HEAPF32.buffer !== this.x.memory.buffer) this._refresh();
  }

  _feedSilence(n) {
    while (n > 0) {
      const k = Math.min(n, this.blockSize);
      this._heaps();
      for (let c = 0; c < this.channels; c++) {
        this.HEAPF32.fill(0, this.inBuf[c] >> 2, (this.inBuf[c] >> 2) + k);
      }
      this.x.rb_process(this.rb, this.inPtrs, k, 0);
      n -= k;
    }
  }

  /**
   * Feed up to n frames from `source`. When `loop` is true (unchanged,
   * looping practice engine): wraps `readPos` to `loopStartFrame` (never
   * back to 0 -- the pre-roll is a first-lap-only lead-in) each time it
   * reaches `sourceLen`, and posts the boundary that is this file's half
   * of the pass-detection contract. When `loop` is false (Phase 1.5, R1's
   * plain preview player): there is nowhere to wrap to, so reaching
   * `sourceLen` instead flushes Rubber Band's own buffer once (`final=1`,
   * the one call site that ever passes it) and sets `this.ended` -- see
   * the module doc's "Non-looping playback" section.
   */
  _feedSource(n) {
    if (this.ended) return; // non-looping source already fully fed
    while (n > 0) {
      const k = Math.min(n, this.blockSize, this.sourceLen - this.readPos);
      this._heaps();
      for (let c = 0; c < this.channels; c++) {
        const src = this.source[c].subarray(this.readPos, this.readPos + k);
        this.HEAPF32.set(src, this.inBuf[c] >> 2);
      }
      this.readPos += k;
      this.x.rb_process(this.rb, this.inPtrs, k, 0); // final only below, once, on non-loop exhaustion
      n -= k;
      if (this.readPos >= this.sourceLen) {
        if (this.loop) {
          // No boundary here: this is the INPUT wrapping, ahead of the
          // audio by the stretcher's latency. _advancePlayPos posts it.
          this.readPos = this.loopStartFrame;
        } else {
          this.x.rb_process(this.rb, this.inPtrs, 0, 1); // final -- flush what's left inside Rubber Band
          this.ended = true;
        }
        return;
      }
    }
  }

  _onMessage(msg) {
    switch (msg.type) {
      case 'play':
        this.playing = true;
        this._reportPosition();
        break;
      case 'pause':
        this.playing = false;
        this._reportPosition();
        break;
      case 'restart':
        // Back to the true beginning, pre-roll included, with a fresh
        // analysis state -- rb_reset clears the phase-vocoder history so
        // the old position's content cannot smear into the new one.
        this.x.rb_reset(this.rb);
        this.readPos = 0;
        this.playPos = 0;
        this.toDrop = this.startDelay;
        this.ended = false; // R1: a restarted non-looping source can end again
        this.endedPosted = false;
        this._feedSilence(this.preferredStartPad);
        // FOUND LIVE 2026-09-10: this used to hardcode `this.playing = true`,
        // so a restart pressed while paused made the worklet audibly play
        // anyway -- player.js's RealtimeEngine.restartSection() now sends
        // the caller's actual playing state instead of assuming one.
        this.playing = msg.playing !== false;
        this._reportPosition();
        break;
      case 'seek': {
        // Authoritative clamp -- player.js clamps too (against the section's
        // own bounds), but this processor is the one that actually knows
        // sourceLen, so a bad frame from a stale/future caller still lands
        // somewhere real rather than corrupting readPos.
        const clamped = Math.max(0, Math.min(this.sourceLen - 1, msg.frame | 0));
        this.x.rb_reset(this.rb);
        this.readPos = clamped;
        this.playPos = clamped;
        this.toDrop = this.startDelay;
        this.ended = false; // R1: seeking back into range un-ends a non-looping source
        this.endedPosted = false;
        this._feedSilence(this.preferredStartPad);
        this._reportPosition();
        break;
      }
      case 'setRatio':
        this.x.rb_set_time_ratio(this.rb, msg.ratio);
        this.timeRatio = msg.ratio;
        this._reportPosition();
        break;
      case 'setPitch':
        this.x.rb_set_pitch_scale(this.rb, msg.scale);
        break;
      case 'destroy':
        this._teardown();
        break;
      default:
        break;
    }
  }

  _teardown() {
    if (this.destroyed) return;
    this.destroyed = true;
    for (const p of this.inBuf) this.x.wasm_free(p);
    for (const p of this.outBuf) this.x.wasm_free(p);
    this.x.wasm_free(this.inPtrs);
    this.x.wasm_free(this.outPtrs);
    this.x.rb_delete(this.rb);
  }

  process(inputs, outputs) {
    if (this.destroyed) return false;
    const out = outputs[0];
    const need = out[0].length;

    if (!this.playing) {
      for (let c = 0; c < out.length; c++) out[c].fill(0);
      return true;
    }

    // ~23ms at 128-frame quanta: often enough that the main thread's
    // extrapolation between reports is tiny, rare enough to cost nothing.
    if (++this.quantaSinceReport >= 8) this._reportPosition();

    let filled = 0;
    let guard = 0;
    // Two things this loop can be doing on any given iteration: discarding
    // warm-up output (toDrop > 0) or filling real output (toDrop == 0) --
    // both pull from the same rb_retrieve, so one loop covers both, and
    // "ensure something is available" (feeding the stretcher from `source`)
    // is common to either. guard bounds it against ever spinning forever.
    while ((this.toDrop > 0 || filled < need) && guard++ < 512) {
      while (this.x.rb_available(this.rb) <= 0 && !this.ended && guard++ < 512) {
        const req = this.x.rb_get_samples_required(this.rb);
        this._feedSource(Math.min(this.blockSize, Math.max(req, 128)));
      }
      const avail = this.x.rb_available(this.rb);
      if (avail <= 0) {
        // For a looping section this should not happen (it loops forever)
        // -- guard, not expected. For a non-looping one (R1) this is the
        // normal, expected way playback finishes: Rubber Band has nothing
        // left to give after the final=1 flush in _feedSource().
        if (this.ended && !this.endedPosted) {
          this.endedPosted = true;
          this.playing = false; // same gate pause() uses -- nothing more to fill after this
          this.port.postMessage({ type: 'ended' });
        }
        break;
      }
      const want = this.toDrop > 0
        ? Math.min(avail, this.blockSize, this.toDrop)
        : Math.min(avail, this.blockSize, need - filled);
      const got = this.x.rb_retrieve(this.rb, this.outPtrs, want);
      this._heaps();
      if (this.toDrop > 0) {
        this.toDrop -= got; // warm-up output, discarded -- see module doc
      } else {
        for (let c = 0; c < this.channels; c++) {
          const dst = out[Math.min(c, out.length - 1)];
          const base = this.outBuf[c] >> 2;
          for (let i = 0; i < got; i++) dst[filled + i] = this.HEAPF32[base + i];
        }
        filled += got;
        this._advancePlayPos(got);
      }
    }
    for (let c = 0; c < out.length; c++) {
      for (let i = filled; i < need; i++) out[c][i] = 0;
    }
    return true;
  }
}

registerProcessor('woodshed-rubberband', RubberBandLooper);
