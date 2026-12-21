// Standalone, no build step. Decodes fixtures/impulse.opus and fixtures/impulse.flac
// with the browser's own decodeAudioData, locates the first click in each, and
// reports the offset in samples, the decoded lengths, and the largest
// sample-to-sample jump around 100 native loop wraps of the Opus buffer.
'use strict';

const $ = (id) => document.getElementById(id);
let ctx = null, opusBuf = null, meta = null, playing = null, lastResult = null;

const fetchBuf = async (url) => {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status} (run make_fixtures.py first?)`);
  return r.arrayBuffer();
};

// First sample at or above half the peak across channels -- same rule as tests/test_opus_seam.py.
function firstImpulse(buf) {
  const chans = [];
  for (let c = 0; c < buf.numberOfChannels; c++) chans.push(buf.getChannelData(c));
  const n = buf.length, m = new Float32Array(n);
  let peak = 0;
  for (let i = 0; i < n; i++) {
    let v = 0;
    for (const ch of chans) v = Math.max(v, Math.abs(ch[i]));
    m[i] = v; if (v > peak) peak = v;
  }
  for (let i = 0; i < n; i++) if (m[i] >= 0.5 * peak) return i;
  return -1;
}

// Play the buffer with loop=true for `wraps` laps in an OfflineAudioContext, then look at
// +-64 samples around every wrap point. The fixture is silent there, so any jump is the seam.
async function wrapJump(buf, loopStart, loopEnd, wraps) {
  const rate = buf.sampleRate, L = loopEnd - loopStart;
  const total = loopEnd + (wraps - 1) * L + 0.1;
  const off = new OfflineAudioContext(buf.numberOfChannels, Math.ceil(total * rate), rate);
  const src = off.createBufferSource();
  src.buffer = buf; src.loop = true; src.loopStart = loopStart; src.loopEnd = loopEnd;
  src.connect(off.destination); src.start(0);
  const out = await off.startRendering();
  const x = out.getChannelData(0);
  let worst = 0, worstAt = -1;
  for (let k = 0; k < wraps; k++) {
    const w = Math.round((loopEnd + k * L) * rate);
    for (let i = Math.max(1, w - 64); i < Math.min(x.length, w + 64); i++) {
      const d = Math.abs(x[i] - x[i - 1]);
      if (d > worst) { worst = d; worstAt = w; }
    }
  }
  return { worst, worstAt, wraps };
}

async function run() {
  $('verdict').textContent = ''; $('out').textContent = 'running...';
  meta = await (await fetch('fixtures/meta.json')).json();
  ctx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: meta.sampleRate });
  const [opusAB, flacAB] = await Promise.all([fetchBuf('fixtures/impulse.opus'), fetchBuf('fixtures/impulse.flac')]);
  const res = {
    userAgent: navigator.userAgent, date: new Date().toISOString(),
    contextRate: ctx.sampleRate,
    canPlayOpus: document.createElement('audio').canPlayType('audio/ogg; codecs=opus'),
    meta,
  };
  let flacBuf;
  try { flacBuf = await ctx.decodeAudioData(flacAB.slice(0)); } catch (e) { res.flacError = String(e); }
  try { opusBuf = await ctx.decodeAudioData(opusAB.slice(0)); } catch (e) { res.opusError = String(e); }
  if (res.opusError || res.flacError) { return finish(res, false); }

  res.flac = { length: flacBuf.length, rate: flacBuf.sampleRate, firstImpulse: firstImpulse(flacBuf) };
  res.opus = { length: opusBuf.length, rate: opusBuf.sampleRate, firstImpulse: firstImpulse(opusBuf) };
  res.offsetSamples = res.opus.firstImpulse - res.flac.firstImpulse;
  res.expectedFirstImpulse = meta.expectedFirstImpulse;
  res.lengthOk = res.opus.length >= meta.loopEndSamples;
  const jump = await wrapJump(opusBuf, meta.loopStart, meta.loopEnd, 100);
  res.wrapJumpOpus = jump;
  res.wrapJumpFlac = await wrapJump(flacBuf, meta.loopStart, meta.loopEnd, 100);
  // Pass: offset within 1 sample, long enough, and the seam no louder than a click-free 0.01.
  res.pass = Math.abs(res.offsetSamples) <= 1 && res.lengthOk && jump.worst < 0.01
    && res.contextRate === meta.sampleRate;
  finish(res, true);
}

function finish(res, decoded) {
  lastResult = res;
  $('out').textContent = JSON.stringify(res, null, 2);
  $('verdict').innerHTML = res.pass
    ? '<span class="pass">PASS</span> offset within 1 sample, length >= loopEnd, no seam jump.'
    : `<span class="fail">FAIL</span>${decoded ? '' : ' (decode error)'} see numbers below.`;
  $('play').disabled = !opusBuf; $('save').disabled = false;
}

function play() {
  stop();
  const s = ctx.createBufferSource();
  s.buffer = opusBuf; s.loop = true; s.loopStart = meta.loopStart; s.loopEnd = meta.loopEnd;
  s.connect(ctx.destination); ctx.resume(); s.start(0, meta.loopStart);
  playing = s; $('stop').disabled = false;
}
function stop() { if (playing) { playing.stop(); playing = null; } $('stop').disabled = true; }

function save() {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify(lastResult, null, 2)], { type: 'application/json' }));
  a.download = 'results.json'; a.click();
}

$('run').onclick = () => run().catch((e) => { $('out').textContent = String(e); });
$('play').onclick = play; $('stop').onclick = stop; $('save').onclick = save;
