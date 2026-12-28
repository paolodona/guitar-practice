/**
 * screens/fretboard.js — learn the fretboard: a note and a string are called, I find it, and the
 * neck lights up as I get faster. `#/fretboard`; design/Fretboard.mockup.html is the design.
 *
 * Three views in one screen: the neck (home), a round, and the round's result. Home is the neck and
 * Start and nothing else; numbers are behind Stats, and set-once things behind the ⋯. What I know comes
 * from the server (`GET /fretboard`, replayed by `woodshed.fretboard`); the round is
 * web/fretboard.js, the ear is web/pitch.js, and this file is the DOM, the sound and the clock.
 *
 * The app's own voice and tone would be heard as an answer, so while it is calling it does not
 * listen, and the clock starts when it stops. A note I play during the call still counts if it is
 * ringing at that moment, timed from when the call appeared on screen.
 */

import { on } from '../actions.js';
import { get, post } from '../app.js';
import { ApiError } from '../api.js';
import { randomHex } from '../ids.js';
import {
  changeSetting, fieldsHtml, offsetsOf, sheetHtml, tuningText,
} from '../instrument.js';
import { cellAttrs, neckHtml, playTone, preload, TAP_S, TONE_S } from '../neck.js';
import { listen, meterShare, midiOf, NoteTracker } from '../pitch.js';
import { toolBarHtml } from '../tools.js';
import { escapeHtml } from '../ui.js';
import {
  comeBack, judge, pacer, patience, pickRound, pool, sayInTurn, slowest, sounding, spoken, warmingUp,
} from '../fretboard.js';

const TONE_MS = 850; // the tone, and time for a slow speaker and the room to be done with it
const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const SAY_GAP_MS = 250; // between the note and the string
const secs = (s) => `${s.toFixed(1)} s`;
const fretName = (p) => (p.fret ? `fret ${p.fret}` : 'open');

/** Answers not on the server yet. Kept across visits to the page, so a lost connection during a
 * round costs nothing: each has its own id, and sending one twice is harmless. */
const unsent = [];
let sending = null;

/** Send what is waiting, in order. True when nothing is left. */
function flush() {
  // cleared by .finally, not inside: with nothing to send the function ends before `sending` is
  // set, and would leave it set for good
  sending ??= send().finally(() => { sending = null; });
  return sending;
}

async function send() {
  while (unsent.length) {
    try {
      await post('/fretboard/answers', unsent[0]);
    } catch (err) {
      if (!(err instanceof ApiError) || err.status >= 500 || err.status === 429) return false;
      console.error('fretboard.js: the server refused an answer', err); // it always will
    }
    unsent.shift();
  }
  return true;
}

export function mount(el, payload) {
  let state = payload.state;
  const settings = { ...payload.settings };
  let kind = 'mix'; // or 'weak' or 'sweep', started from Stats
  let round = null; // the round being played, or null
  let asking = null; // a round stopped early, waiting for Keep or Discard
  let gone = false;
  let audio = null;
  let stopMic = () => {};
  let micOn = false;
  let raf = 0;
  let wakeLock = null;

  const $ = (q) => el.querySelector(q);
  const offsets = () => offsetsOf(state, settings);
  const stringName = (p) => state.strings[p.string].name;

  // ---------------------------------------------------------------- sound
  function context() {
    audio ??= new (window.AudioContext || window.webkitAudioContext)();
    if (audio.state === 'suspended') audio.resume();
    return audio;
  }

  const onBass = () => state.instrument !== 'guitar';

  async function playNote(midi, seconds = TONE_S) {
    try { await playTone(context(), midi, { bass: onBass(), seconds }); } catch (err) { console.warn('fretboard.js: no sound', err); }
  }

  const voice = window.speechSynthesis;
  voice?.getVoices(); // the first ask is what makes some browsers load them

  /** Say it; resolves when it has been said, or would have been. */
  function speak(text) {
    if (!voice) return Promise.resolve();
    return new Promise((resolve) => {
      const words = new SpeechSynthesisUtterance(text);
      words.lang = 'en-GB';
      words.rate = 0.95; // 1.15 was too quick to catch (Paolo, 2026-12-28)
      words.onend = resolve;
      words.onerror = resolve;
      voice.speak(words);
      setTimeout(resolve, voice.getVoices().length ? 3000 : 600); // some browsers never say "end"
    });
  }

  const tracker = new NoteTracker((midi, since) => heard(midi, since));
  let heard = () => {};
  let meter = () => {}; // every frame, while Check mic is on

  /** The pitches this instrument can make, tuned as it is, with a tone to spare. */
  function heardRange() {
    const pitches = state.positions.map((p) => sounding(p, offsets()));
    return [Math.min(...pitches) - 2, Math.max(...pitches) + 2];
  }

  async function startMic() {
    if (micOn) return true;
    try {
      const stop = await listen(context(), tracker, { range: heardRange, onFrame: (f) => meter(f) });
      if (gone) { stop(); return false; }
      micOn = true;
      stopMic = () => { micOn = false; stopMic = () => {}; stop(); meter({ rms: 0, hz: null }); meter = () => {}; };
      return true;
    } catch (err) {
      console.warn('fretboard.js: no microphone', err);
      return false;
    }
  }

  // ---------------------------------------------------------------- drawing
  const lookup = (cell) => (place) => cell(state.positions.find((p) => p.string === place.string && p.fret === place.fret));

  const asked = (p) => (p.open ?? p.stage <= state.stage) || p.answers > 0;

  /** Only as much neck as I have got to: more of it appears as steps open. */
  const lastFret = () => Math.max(...state.positions.filter(asked).map((p) => p.fret));

  function noteCell(p) {
    if (!p) return '';
    if (!asked(p)) return '';
    const look = `${p.faded ? ' fb-cell--faded' : ` fb-cell--${p.level}`}${p.solid ? ' fb-cell--solid' : ''}`;
    return `<button type="button" ${cellAttrs(p, look)} data-place="${p.string}.${p.fret}" aria-label="${p.sharp}, ${stringName(p)}, ${fretName(p)}"><span>${p.sharp}</span></button>`;
  }

  function aboutHtml(p) {
    const time = !p.answers ? 'not played yet'
      : `usually ${secs(p.usual_s)}, missed ${p.misses} of ${p.answers}${p.faded ? `, not played for ${state.limits.fade_days} days` : ''}`;
    return `<b>${p.sharp}</b>, ${stringName(p)}, ${fretName(p)} <span class="ui-sub">${time}${p.solid ? ', solid' : ''}</span>`;
  }

  const bar = () => toolBarHtml('fretboard');

  const answerText = () => (settings.answer_with === 'mic' ? `Listening, ${state.instruments[state.instrument].toLowerCase()}, ${settings.tuning}` : 'Answering with taps');

  function page(html, cls = '') {
    el.innerHTML = `<div class="fb ui-page ${cls}">${html}</div>`;
  }

  function home() {
    round = null;
    heard = () => {};
    const here = state.stages[state.stage];
    const { step } = state;
    preload(onBass());
    page(`${bar()}
      <div class="fb-top">
        <div><div class="fb-big">${here.lit} of ${here.total} lit</div>
          <p class="ui-sub">Stage ${state.stage + 1}, ${here.name.toLowerCase()}</p>
          ${step ? `<p class="ui-sub">Now: ${step.name}.${step.more ? ` ${step.more} more to open ${step.next}` : ''}</p>` : ''}
          ${warmingUp(state) ? '<p class="ui-sub">Welcome back: warming up what you knew. New notes after that.</p>' : ''}</div>
        <button type="button" class="ui-btn ui-btn--ghost fb-stats" data-sheet="stats">Stats</button>
        <div><button type="button" class="ui-btn ui-btn--primary fb-go" data-go="mix">Start</button>
          <button type="button" class="fb-how ui-sub" data-sheet="settings" data-answer-text>${escapeHtml(answerText())}</button></div>
      </div>
      ${neckHtml({ strings: state.strings, to: lastFret(), cell: lookup(noteCell) })}
      <div class="fb-about ui-sub" data-about aria-live="polite">Tap a note to hear it.</div>`, 'fb-home');
  }

  // ---------------------------------------------------------------- stats and settings
  let opener = null;

  function openSheet(which) {
    opener = document.activeElement;
    const title = which === 'stats' ? 'Stats' : 'Settings';
    $('.fb').insertAdjacentHTML('beforeend', sheetHtml(title, which === 'stats' ? statsHtml() : settingsHtml()));
    $('[data-close]').focus();
  }

  function closeSheet() {
    const sheet = $('[data-sheet-back]');
    if (!sheet) return;
    stopMic();
    heard = round ? onHeard : () => {};
    sheet.remove();
    opener?.focus?.();
  }

  function statsHtml() {
    const { limits, rounds } = state;
    const slow = slowest(state).slice(0, 5);
    const most = Math.max(1, ...rounds.map((x) => x.per_minute));
    return `${rounds.length ? `<section><h2>Notes a minute</h2><div class="fb-bars">${rounds.map((x) => `<div style="height:${(100 * x.per_minute) / most}%"><span class="mono">${x.per_minute}</span></div>`).join('')}</div></section>
      <section><h2>Slowest</h2>${slow.map((p) => lineHtml(`${p.sharp}, ${stringName(p)}, ${fretName(p)}`, p.usual_s / 5, secs(p.usual_s))).join('')}
        <button type="button" class="ui-btn" data-go="weak">Practise these</button></section>` : ''}
      <section><h2>Stages</h2>${state.stages.map((x, i) => lineHtml(x.name, x.lit / x.total, `${x.lit}/${x.total}`, i < state.stage ? 'done' : i === state.stage ? 'now' : 'later')).join('')}
        <p class="ui-sub">The next stage opens when 9 in 10 are lit.</p>
        <button type="button" class="ui-btn" data-go="sweep">Play this whole stage once</button></section>
      <section><h2>Colours</h2><div class="fb-key ui-sub">
        <span><i class="fb-key--0"></i>Not played</span><span><i class="fb-key--1"></i>Over ${limits.slow_s} s</span><span><i class="fb-key--2"></i>Under ${limits.slow_s} s</span><span><i class="fb-key--3"></i>Under ${limits.quick_s} s, lit</span><span><i class="fb-key--4"></i>Under ${limits.instant_s} s, instant</span><span><i class="fb-key--faded"></i>Faded, not played for 3 weeks</span><span><i class="fb-key--solid"></i>Solid, quick on ${limits.solid_days} different days</span></div></section>`;
  }

  const settingsHtml = () => `<div class="fb-set">
      ${fieldsHtml(state, settings)}
      <label>Answer with<select class="ui-field" data-set="answer_with"><option value="mic"${settings.answer_with === 'mic' ? ' selected' : ''}>My instrument</option><option value="tap"${settings.answer_with === 'tap' ? ' selected' : ''}>Taps on the neck</option></select></label>
      <label>Say the note aloud<input type="checkbox" data-set="say"${settings.say ? ' checked' : ''}></label>
      <label>Play the note when called<input type="checkbox" data-set="play"${settings.play ? ' checked' : ''}></label>
      <div class="ui-err" data-set-error></div>
      <div class="fb-mic"><button type="button" class="ui-btn" data-mic>Check mic</button><span class="ui-sub" data-heard>See what the app hears.</span></div>
      <div class="fb-meter" aria-hidden="true"><span data-level></span></div>
      <div class="fb-live mono" data-live></div>
    </div>`;

  function lineHtml(name, share, value, cls = '') {
    return `<div class="fb-line ${cls ? `fb-line--${cls}` : ''}"><span>${name}</span><span class="fb-track"><span style="width:${Math.min(100, 100 * share)}%"></span></span><span class="mono">${value}</span></div>`;
  }

  // ---------------------------------------------------------------- a round
  async function begin(which) {
    closeSheet();
    kind = which;
    // All three need this tap: sound, speech (iOS) and the microphone's question.
    context();
    if (settings.say && voice) voice.speak(new SpeechSynthesisUtterance(''));
    stopMic();
    const mine = { id: randomHex(16), tap: settings.answer_with === 'tap', note: '', held: [] };
    round = mine;
    if (!mine.tap && !(await startMic())) {
      mine.tap = true;
      mine.note = 'No microphone: allow it for this site, or tap the neck.';
    }
    if (gone || round !== mine) return;
    const calls = pickRound(state, kind);
    Object.assign(mine, {
      calls, at: 0, spent: 0, clean: 0, missedNotes: [], phase: 'calling', shownAt: 0, openedAt: 0,
      raced: state.rounds.length > 0,
    });
    heard = onHeard;
    lockScreen();
    drawRound();
    tick();
    callNext();
  }

  function drawRound() {
    const { calls, tap, note, raced } = round;
    const to = Math.max(...pool(state).map((p) => p.fret), ...calls.map((c) => c.fret));
    const cell = (p) => (!p ? '' : tap
      ? `<button type="button" ${cellAttrs(p)} data-place="${p.string}.${p.fret}" aria-label="${stringName(p)}, ${fretName(p)}"><span></span></button>`
      : `<div ${cellAttrs(p)} data-place="${p.string}.${p.fret}"><span></span></div>`);
    page(`<div class="fb-head mono"><button type="button" class="ui-back" data-quit aria-label="Stop the round">&#10005;</button><span data-count></span></div>
      <div class="fb-race" aria-hidden="true">${calls.map((_, i) => `<i style="left:${(100 * i) / calls.length}%"></i>`).join('')}<i style="left:100%"></i>
        <div class="fb-usual"><span>${raced ? 'usual you' : 'pace'}</span></div><div class="fb-you"><span>you</span></div></div>
      <div class="fb-call" data-call><div class="fb-note"></div><div class="fb-on"></div><div class="fb-said" aria-live="polite"></div></div>
      ${neckHtml({ strings: state.strings, cls: `fb-neck--play${tap ? '' : ' fb-neck--flat'}`, to, cell: lookup(cell) })}
      <div class="fb-heard ui-sub" data-heard>${note || (tap ? 'Tap where the note is.' : '')}</div>`, `fb-round${tap ? ' fb-round--tap' : ''}`);
    window.scrollTo(0, 0);
  }

  function look(cls, text) {
    $('[data-call]').className = `fb-call ${cls}`;
    $('.fb-said').textContent = text;
  }

  function markCell(cls, string, fret, text) {
    const cell = $(`[data-place="${string}.${fret}"]`);
    if (!cell) return;
    cell.classList.add(cls);
    cell.firstChild.textContent = text;
    cell.scrollIntoView({ block: 'nearest', inline: 'nearest' }); // an upright phone shows part of the neck
  }

  async function callNext() {
    const mine = round;
    const c = mine.calls[mine.at];
    if (!c) { finish(); return; }
    Object.assign(mine, { phase: 'calling', missed: false, shown: false, wrong: 0, shownAt: performance.now() });
    tracker.expect = sounding(c, offsets());
    look('', '');
    $('.fb-note').textContent = c.label;
    $('.fb-on').innerHTML = `${stringName(c)}${c.octave ? `, <b>${c.octave}</b>` : ''}`;
    $('[data-count]').textContent = `${mine.at + 1}/${mine.calls.length}`;
    for (const cell of el.querySelectorAll('.fb-neck--play .fb-cell')) {
      cell.classList.remove('fb-cell--answer', 'fb-cell--wrong');
      cell.classList.toggle('fb-cell--on', cell.style.getPropertyValue('--s') === String(c.string));
      if (cell.firstChild) cell.firstChild.textContent = '';
    }
    if (c.meet) { // a new one: here it is, play it
      markCell('fb-cell--answer', c.string, c.fret, c.label);
      look('', `New one: it\u2019s at ${c.fret ? `fret ${c.fret}` : 'the open string'}. Play it.`);
    }
    const calling = [];
    if (settings.say) {
      voice?.cancel(); // whatever is left of the last call
      const at = mine.at;
      calling.push(sayInTurn(spoken(c, stringName(c)), speak, () => wait(SAY_GAP_MS),
        () => !gone && round === mine && mine.at === at));
    }
    if (settings.play) { calling.push(playNote(tracker.expect).then(() => wait(TONE_MS))); }
    // Tapping cannot be confused with the app's own voice, so there is nothing to wait for.
    if (!mine.tap && calling.length) await Promise.all(calling);
    if (gone || round !== mine) return;
    mine.phase = 'open';
    mine.openedAt = performance.now();
    // Our own tone is the very note we are waiting for: what was heard while it played is not an answer.
    if (settings.play && tracker.sounding === tracker.expect) tracker.forgetSound();
    if (!mine.tap && tracker.sounding === tracker.expect && tracker.since > mine.shownAt) {
      onHeard(tracker.sounding, tracker.since);
    }
  }

  function onHeard(midi, since) {
    if (!round || round.phase !== 'open') return;
    answer({ midi, since });
  }

  function answer({ midi, tap = null, since = performance.now() }) {
    const mine = round;
    const c = mine.calls[mine.at];
    // before the clock opened: timed from when the call appeared
    const took = Math.max(0.1, (since - (since < mine.openedAt ? mine.shownAt : mine.openedAt)) / 1000);
    const result = judge(c, offsets(), { midi, tap });
    if (result.kind === 'hit') { (c.meet ? met : hit)(mine, c, took); return; }
    if (result.kind === 'octave') {
      look($('[data-call]').classList.contains('fb-call--miss') ? 'fb-call--miss' : '', `Right note, wrong octave. Go ${result.higher ? 'higher' : 'lower'}.`);
      return;
    }
    const string = tap ? tap.string : c.string;
    const fret = tap ? tap.fret : midi - offsets()[string] - state.strings[string].open;
    const played = nameOf(midi - offsets()[string]);
    if (c.meet) { look('', `That was ${played}. It\u2019s the one lit up.`); return; } // not a miss
    for (const cell of el.querySelectorAll('.fb-cell--wrong')) {
      cell.classList.remove('fb-cell--wrong');
      cell.firstChild.textContent = '';
    }
    markCell('fb-cell--wrong', string, fret, played);
    mine.wrong += 1;
    miss(result.kind === 'string' ? 'Right note, wrong string.' : `That was ${played}.`, mine.wrong > 1);
  }

  function nameOf(midi) { return state.positions.find((p) => p.midi % 12 === ((midi % 12) + 12) % 12).sharp; }

  /** A shown note played: nothing to remember or time, the asking comes next. */
  function met(mine, c) {
    mine.phase = 'between';
    look('fb-call--hit', 'That\u2019s it');
    if (mine.tap) playNote(sounding(c, offsets()));
    next(mine, 420);
  }

  function next(mine, after) {
    mine.at += 1;
    setTimeout(() => { if (!gone && round === mine) callNext(); }, after);
  }

  function hit(mine, c, took) {
    mine.phase = 'between';
    mine.spent += took;
    if (!mine.missed) mine.clean += 1;
    const first = !mine.missed;
    look('fb-call--hit', first
      ? `${secs(took)}${took < state.limits.instant_s ? ', instant' : c.answers && took < c.expected ? ', faster than usual' : ''}`
      : 'There it is');
    markCell('fb-cell--answer', c.string, c.fret, c.label);
    if (mine.tap) playNote(sounding(c, offsets()));
    mine.held.push({
      id: randomHex(16), round: mine.id, t: new Date().toISOString(), string: c.string, fret: c.fret,
      seconds: Math.round(took * 1000) / 1000, missed: mine.missed, source: mine.tap ? 'tap' : 'mic', tuning: settings.tuning,
      instrument: state.instrument,
    });
    next(mine, first ? 420 : 1000);
  }

  /** Wrong, or out of time: counted once a call, and the answer shown when it is no use guessing. */
  function miss(text, show) {
    const mine = round;
    const c = mine.calls[mine.at];
    if (!mine.missed) {
      mine.missed = true;
      mine.missedNotes.push(c);
      comeBack(mine.calls, mine.at, kind);
    }
    if (show) {
      mine.shown = true;
      markCell('fb-cell--answer', c.string, c.fret, c.label);
    }
    look('fb-call--miss', text + (show ? ` It\u2019s at ${c.fret ? `fret ${c.fret}` : 'the open string'}.` : ' Try again.'));
  }

  function tick() {
    const mine = round;
    if (gone || !mine || !mine.calls) return;
    raf = requestAnimationFrame(tick);
    const usual = $('.fb-usual');
    if (!usual) return;
    const timed = mine.phase === 'open' && !mine.calls[mine.at]?.meet;
    const live = timed ? (performance.now() - mine.openedAt) / 1000 : 0;
    const n = mine.calls.length;
    usual.style.left = `${(100 * pacer(mine.calls, mine.spent + live)) / n}%`;
    $('.fb-you').style.left = `${(100 * mine.at) / n}%`;
    const c = mine.calls[mine.at];
    if (!c) return;
    if (timed && !mine.shown && live >= patience(c)) miss('Time.', true);
  }

  /** A round's answers are held until it ends, so one gone wrong can be dropped: the history they
   * join is never edited. */
  function keep(mine) { unsent.push(...mine.held.splice(0)); }

  async function finish() {
    const mine = round;
    cancelAnimationFrame(raf);
    stopMic();
    unlockScreen();
    const before = state;
    keep(mine);
    let saved = await flush();
    if (saved && unsent.length) saved = await flush(); // one that arrived as the last send ended
    if (saved) {
      try { state = await get(`/fretboard?instrument=${state.instrument}`); } catch (err) { console.warn('fretboard.js: could not re-read the neck', err); saved = false; }
    }
    if (gone || round !== mine) return;
    round = null;
    result(mine, before, saved);
  }

  function result(mine, before, saved) {
    const n = mine.calls.filter((c) => !c.meet).length; // shown ones are not answers
    const ahead = mine.calls.reduce((sum, c) => sum + c.expected, 0) - mine.spent;
    const perMinute = Math.round((60 * n) / mine.spent);
    const gained = state.lit - before.lit;
    const missed = [...new Map(mine.missedNotes.map((c) => [`${c.string}.${c.fret}`, c])).values()];
    const headline = !mine.raced ? `${perMinute} notes a minute. That\u2019s the one to beat.`
      : ahead >= 0 ? `You beat your usual self by ${secs(ahead)}` : `Your usual self won by ${secs(-ahead)}`;
    const under = !saved ? 'Not saved yet: there is no connection. It will be sent with your next round.'
      : state.stage > before.stage ? `Stage ${state.stage + 1} is open: ${state.stages[state.stage].name.toLowerCase()}.`
        : mine.raced ? 'Same notes, at the speed you normally find each one.' : 'From now on you race your own usual speed.';
    page(`${bar()}<div class="fb-result">
      <div><div class="fb-big">${headline}</div><p class="ui-prose" role="status">${under}</p></div>
      <div class="fb-figures"><div><b>${perMinute}</b><span>notes a minute</span></div><div><b>${mine.clean}/${n}</b><span>right first time</span></div>
        <div><b>${saved ? `${gained > 0 ? '+' : ''}${gained}` : '\u2013'}</b><span>notes lit, now ${state.lit}</span></div></div>
      ${missed.length ? '<section><h2>Missed</h2>' : ''}${missed.slice(0, 6).map((c) => `<div class="fb-line fb-line--plain"><span>${c.label}, ${stringName(c)}</span><span class="mono">${fretName(c)}</span></div>`).join('')}${missed.length ? '</section>' : ''}
      <div class="fb-actions"><button type="button" class="ui-btn ui-btn--primary" data-go="${kind}">Next round</button><button type="button" class="ui-btn" data-home>See the neck</button></div></div>`);
    window.scrollTo(0, 0);
    $('[data-go]').focus();
  }

  function quit() {
    const mine = round;
    cancelAnimationFrame(raf);
    voice?.cancel();
    stopMic();
    unlockScreen();
    round = null;
    if (!mine.held.length) { leave(); return; }
    asking = mine;
    const n = mine.held.length;
    page(`<div class="fb-result">
      <div><div class="fb-big">Keep this round?</div><p class="ui-prose">${n} ${n === 1 ? 'answer' : 'answers'} so far. Discard if something went wrong, such as the microphone not hearing you.</p></div>
      <div class="fb-actions"><button type="button" class="ui-btn ui-btn--primary" data-keep>Keep</button><button type="button" class="ui-btn" data-discard>Discard</button></div></div>`);
    window.scrollTo(0, 0);
    $('[data-keep]').focus();
  }

  /** Back to the neck after a round stopped early, sending whatever is to be sent. */
  function leave() {
    asking = null;
    home();
    flush().then(async (ok) => {
      if (!ok) return;
      const fresh = await get(`/fretboard?instrument=${state.instrument}`);
      if (gone || round || fresh.instrument !== state.instrument || !$('[data-go]') || $('.fb-result')) return;
      state = fresh;
      if (!$('[data-sheet-back]')) home();
    }).catch((err) => console.warn('fretboard.js: could not re-read the neck', err));
  }

  async function lockScreen() {
    if (wakeLock || !navigator.wakeLock) return;
    try { wakeLock = await navigator.wakeLock.request('screen'); } catch { /* refused: the screen may dim */ }
    if (gone || !round) unlockScreen();
  }
  function unlockScreen() {
    wakeLock?.release().catch(() => {});
    wakeLock = null;
  }

  /** The pitch of this very frame, and how far out of tune: more than 40 cents is never a note. */
  function hearing(exact) {
    const midi = Math.round(exact);
    const cents = Math.round(100 * (exact - midi));
    const name = state.positions.find((p) => (sounding(p, offsets()) - midi) % 12 === 0)?.sharp ?? '?';
    return `Hearing ${name}${Math.abs(cents) > 15 ? `, ${Math.abs(cents)} cents ${cents > 0 ? 'sharp' : 'flat'}` : ''}`;
  }

  async function checkMic(button) {
    const said = $('[data-sheet-back] [data-heard]');
    if (micOn) {
      stopMic();
      button.textContent = 'Check mic';
      said.textContent = 'Stopped.';
      return;
    }
    said.textContent = 'Waiting for permission.';
    const ok = await startMic();
    if (gone || round || !said?.isConnected) { if (!round) stopMic(); return; }
    if (!ok) { said.textContent = 'No microphone. Allow it for this site in the browser, or answer with taps.'; return; }
    button.textContent = 'Stop';
    said.textContent = 'Play any note.';
    tracker.expect = null;
    meter = ({ rms, hz }) => {
      const bar = $('[data-level]');
      if (!bar) return;
      bar.style.width = `${100 * meterShare(rms)}%`;
      $('[data-live]').textContent = hz ? hearing(midiOf(hz)) : '';
    };
    heard = (midi) => {
      const places = state.positions.filter((p) => sounding(p, offsets()) === midi);
      said.textContent = places.length
        ? `Heard ${places[0].sharp}: ${places.map((p) => `${stringName(p)} ${fretName(p)}`).join(', or ')}.`
        : 'Heard a note outside this neck.';
    };
  }

  // ---------------------------------------------------------------- events
  el.addEventListener('click', onClick);
  el.addEventListener('change', onChange);
  document.addEventListener('keydown', onKey);
  document.addEventListener('visibilitychange', onHide);
  // The play/pause foot switch or Space starts a round, so the hands stay on the instrument.
  const offPlay = on('play_pause', () => { if (!round && !asking && !$('[data-sheet-back]')) begin('mix'); });

  function onClick(ev) {
    if ('sheetBack' in ev.target.dataset) { closeSheet(); return; }
    const button = ev.target.closest('button');
    if (!button) return;
    const { dataset } = button;
    if ('go' in dataset) begin(dataset.go);
    else if ('sheet' in dataset) openSheet(dataset.sheet);
    else if ('close' in dataset) closeSheet();
    else if ('quit' in dataset) quit();
    else if ('keep' in dataset) { keep(asking); leave(); }
    else if ('discard' in dataset) leave();
    else if ('home' in dataset) { home(); window.scrollTo(0, 0); }
    else if ('mic' in dataset) checkMic(button);
    else if (dataset.place) {
      const [string, fret] = dataset.place.split('.').map(Number);
      const p = state.positions.find((q) => q.string === string && q.fret === fret);
      if (round) {
        if (round.tap && round.phase === 'open') answer({ midi: sounding(p, offsets()), tap: { string, fret } });
        return;
      }
      playNote(sounding(p, offsets()), TAP_S);
      $('.fb-cell--selected')?.classList.remove('fb-cell--selected');
      button.classList.add('fb-cell--selected');
      $('[data-about]').innerHTML = aboutHtml(p);
    }
  }

  async function onChange(ev) {
    const field = ev.target;
    const key = field.dataset.set;
    if (!key) return;
    const another = key === 'instrument';
    if (another) { field.disabled = true; stopMic(); }
    const pending = changeSetting(state, settings, key, field.type === 'checkbox' ? field.checked : field.value);
    showSettings();
    const changed = await pending;
    if (gone || round) return;
    state = changed.state;
    const sheet = $('[data-sheet-back]');
    if (another && !changed.error) { // another neck: the page behind is about the old one
      home();
      if (sheet) { openSheet('settings'); $('[data-set=instrument]').focus(); }
    } else if (another && sheet) { field.disabled = false; field.value = state.instrument; }
    showSettings();
    const error = $('[data-set-error]');
    if (error) error.textContent = changed.error;
  }

  /** What the page says about the settings, wherever it is showing. */
  function showSettings() {
    const text = $('[data-tuning-text]');
    if (text) text.textContent = tuningText(state, settings);
    const how = $('[data-answer-text]'); // not on the result page
    if (how) how.textContent = answerText();
  }

  function onKey(ev) {
    if (ev.key !== 'Escape') return;
    if ($('[data-sheet-back]')) closeSheet(); else if (round) quit();
  }

  /** Out of sight, nobody is playing: stop, and do not keep listening. */
  function onHide() {
    if (document.visibilityState !== 'hidden') return;
    if (round) quit();
    else if (micOn) {
      stopMic();
      const button = $('[data-mic]');
      if (button) button.textContent = 'Check mic';
    }
  }

  home();
  if (unsent.length) flush();

  return () => {
    gone = true;
    cancelAnimationFrame(raf);
    voice?.cancel();
    stopMic();
    const open = asking ?? round;
    if (open?.held.length) { keep(open); flush(); } // left without choosing: keep
    asking = null;
    round = null;
    unlockScreen();
    audio?.close().catch(() => {});
    el.removeEventListener('click', onClick);
    el.removeEventListener('change', onChange);
    document.removeEventListener('keydown', onKey);
    document.removeEventListener('visibilitychange', onHide);
    offPlay();
  };
}
