/**
 * screens/progress.js — range chips, readiness area chart, the section
 * table with sparklines, the cold list and this week's totals
 * (design/Progress.dc.html). Phase 2, K2.
 *
 * mount(el, payload) — app.js's contract 1. `payload` is the body of
 * `GET /api/progress/<slug>?weeks=` (server.py's `_progress`) with the
 * router's `params: {slug}` merged in:
 *
 * {
 *   slug, title, artist, weeks,
 *   readiness_series: Array<[isoDate, 0..1]>,
 *   totals: {passes, cleans, minutes},      // all time, this song
 *   week:   {passes, cleans, minutes},      // the last seven days
 *   rungs_gained: number,                   // this week, compared not counted
 *   sections: Array<{id, name, target_speed, reps, cleans, minutes,
 *     best_sustained, reached, last_speed, last_practised, days_since,
 *     cold, series: Array<[isoDate, speedPct]>}>,   // furthest from target first
 *   params: {slug},
 * }
 *
 * Three scope decisions:
 *
 * 1. **This screen is per SONG, and the artboard's header is per set.**
 *    The plan's module map fixes the endpoint as
 *    `GET /api/progress/<slug> -> per-section series from the ledger`, and
 *    `<slug>` there is a song — so the artboard's "Ramba S.S. — the set"
 *    becomes this song's title and artist, and the section table lists
 *    this song's sections rather than a whole setlist's. A set-wide
 *    version would be a second endpoint over `practice.next_up`'s own
 *    per-setlist walk; it is not invented here.
 * 2. **The range chips re-fetch.** 12 / 26 weeks / All is a server-side
 *    window (it changes what the readiness replay covers), so a chip click
 *    re-requests `?weeks=` and re-renders in place — the same
 *    bypass-the-router move dashboard.js's setlist pills make, and for the
 *    same reason: the window is a view preference, not a location.
 * 3. **Nothing here is a stored number.** Every figure is a fresh read of
 *    practice/reps.jsonl (CLAUDE.md invariant 6), including "rungs gained",
 *    which is a comparison of best-sustained speed before and after the
 *    window rather than a counter anyone increments. So a retraction moves
 *    the chart, which is the point of an append-only ledger.
 */
import { get } from '../app.js';
import { barHtml, escapeHtml } from '../ui.js';
import { MIN_SPEED_PCT, MAX_SPEED_PCT } from '../ladder.js';

// Layout lives in web/ui.css (the page, the bar, cards, chips) and web/css/progress.css (the
// chart and the section list), mobile-first: on a phone each section is a card with its four
// numbers labelled in the markup; on a wide screen the same markup lines up as a table under one
// header row (docs/11 B).

/** "today" / "yesterday" / "N days" / "N weeks" — the artboard's own
 *  vocabulary, and dashboard.js's, kept identical rather than shared: the
 *  two screens are separate units and a shared helper module for one
 *  format string would be the wrong kind of coupling. */
export function relativeLabel(days) {
  if (days === null || days === undefined) return 'never';
  const d = Math.floor(days);
  if (d <= 0) return 'today';
  if (d === 1) return 'yesterday';
  if (d < 14) return `${d} days`;
  return `${Math.floor(d / 7)} weeks`;
}

/** Minutes as "4:12" — hours and minutes, the artboard's "This week" figure. */
export function hoursLabel(minutes) {
  const total = Math.max(0, Math.round(minutes));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

/**
 * Map a series of values onto an SVG polyline inside `width` x `height`,
 * with `pad` at every edge. Pure, and exported because it is the one bit
 * of this screen with arithmetic worth asserting directly: an off-by-one
 * on the domain silently flattens or clips a chart rather than failing.
 *
 * `min`/`max` fix the domain (0..1 for readiness, 40..140 for a speed
 * sparkline) so two rows are comparable by eye — auto-scaling each row to
 * its own extremes would make a section that crawled from 50 to 55 look
 * exactly like one that went 50 to 100, which is the opposite of what the
 * chart is for.
 * @param {number[]} values
 * @returns {{points: Array<[number, number]>, d: string, area: string}}
 */
export function plot(values, { width, height, pad = 2, min = 0, max = 1 }) {
  const n = values.length;
  if (n === 0) return { points: [], d: '', area: '' };
  const span = max - min || 1;
  const x = (i) => (n === 1 ? pad : pad + (i * (width - 2 * pad)) / (n - 1));
  const y = (v) => {
    const clamped = Math.min(max, Math.max(min, v));
    return pad + (1 - (clamped - min) / span) * (height - 2 * pad);
  };
  const points = values.map((v, i) => [x(i), y(v)]);
  const d = points.map(([px, py], i) => `${i === 0 ? 'M' : 'L'}${px.toFixed(1)} ${py.toFixed(1)}`).join(' ');
  const area = n < 2 ? '' : `${d} L${x(n - 1).toFixed(1)} ${(height - pad).toFixed(1)} `
    + `L${x(0).toFixed(1)} ${(height - pad).toFixed(1)} Z`;
  return { points, d, area };
}

const RANGES = [
  { label: '12 weeks', weeks: 12 },
  { label: '26 weeks', weeks: 26 },
  { label: 'All', weeks: 0 },
];

/**
 * @param {HTMLElement} el
 * @param {any} payload
 * @returns {void | (() => void)}
 */
export function mount(el, payload) {
  render(el, payload);
}

async function reload(el, slug, weeks) {
  const query = weeks > 0 ? `?weeks=${weeks}` : '?weeks=all';
  const data = await get(`/songs/${encodeURIComponent(slug)}/progress${query}`);
  render(el, { ...data, params: { slug }, selectedWeeks: weeks });
}

function render(el, payload) {
  const slug = payload.params?.slug ?? payload.slug;
  const selected = payload.selectedWeeks ?? payload.weeks;
  const readiness = payload.readiness_series ?? [];
  const values = readiness.map(([, v]) => v);
  const chart = plot(values, { width: 1180, height: 150, pad: 6, min: 0, max: 1 });
  const latest = values.length ? values[values.length - 1] : 0;
  const chips = RANGES.map((r) => `<button class="ui-chip" type="button" data-weeks="${r.weeks}"
      aria-pressed="${String(r.weeks === selected || (r.weeks === 0 && selected !== 12 && selected !== 26))}"
      >${r.label}</button>`).join('');
  const songLine = `${payload.title ?? slug}${payload.artist ? ` \u2014 ${payload.artist}` : ''}`;

  el.innerHTML = `
    <div class="ui-page ws-prog">
      ${barHtml({ back: `#/song/${encodeURIComponent(slug)}`, backLabel: 'Back to the song', title: 'Practice history', sub: songLine, end: chips })}

      <section class="pg-chart">
        <div class="pg-h">
          <div class="pg-h-title">Up to speed</div>
          <div class="mono pg-h-note">LAST ${payload.weeks} WEEKS</div>
        </div>
        <div class="pg-plot">
          <svg viewBox="0 0 1180 150" preserveAspectRatio="none" aria-label="up to speed over time">
            <line x1="6" y1="6" x2="1174" y2="6" stroke="var(--hairline,#1C2523)" stroke-width="1"></line>
            <line x1="6" y1="75" x2="1174" y2="75" stroke="var(--hairline,#1C2523)" stroke-width="1"></line>
            <line x1="6" y1="144" x2="1174" y2="144" stroke="var(--line,#26302E)" stroke-width="1"></line>
            ${chart.area ? `<path d="${chart.area}" fill="rgba(224,145,63,.13)" stroke="none"></path>` : ''}
            ${chart.d ? `<path d="${chart.d}" fill="none" stroke="var(--accent,#E0913F)" stroke-width="2"></path>` : ''}
            ${chart.points.length ? `<circle cx="${chart.points[chart.points.length - 1][0].toFixed(1)}"
              cy="${chart.points[chart.points.length - 1][1].toFixed(1)}" r="4.5"
              fill="var(--accent,#E0913F)" stroke="var(--ground,#0C1211)" stroke-width="2"></circle>` : ''}
          </svg>
          <div class="mono pg-tick pg-tick--top">100%</div>
          <div class="mono pg-tick pg-tick--mid">50%</div>
          <div class="mono num pg-latest">${Math.round(latest * 100)}%</div>
        </div>
        <div class="pg-axis">
          <div class="mono">${readiness.length ? escapeHtml(readiness[0][0]) : ''}</div>
          <div class="mono">NOW</div>
        </div>
      </section>

      <div class="pg-cols">
        <div class="pg-main">
          <div class="pg-h">
            <div class="pg-h-title">Furthest from target first</div>
            <div class="mono pg-h-note">SPEED PER PRACTISED DAY</div>
          </div>
          ${sectionHeadHtml()}
          ${(payload.sections ?? []).map((row) => sectionRowHtml(slug, row)).join('')}
        </div>

        <aside class="pg-side">
          ${coldCard(payload.sections ?? [])}
          <div class="ui-card pg-week">
            <div class="ui-lbl">This week</div>
            <div class="pg-week-total">
              <div class="num pg-week-hours">${hoursLabel(payload.week?.minutes ?? 0)}</div>
              <div class="pg-week-word">practised</div></div>
            <div class="pg-week-stats">
              ${statCell(payload.week?.passes ?? 0, 'REPS')}
              ${statCell(payload.week?.cleans ?? 0, 'CLEAN')}
              ${statCell(payload.rungs_gained ?? 0, 'SPEED-UPS', true)}
            </div>
            <div class="mono pg-alltime">
              ALL TIME &middot; ${payload.totals?.passes ?? 0} REPS &middot;
              ${payload.totals?.cleans ?? 0} CLEAN &middot; ${hoursLabel(payload.totals?.minutes ?? 0)}</div>
          </div>
        </aside>
      </div>
    </div>`;

  for (const chip of el.querySelectorAll('[data-weeks]')) {
    chip.addEventListener('click', () => {
      reload(el, slug, Number(chip.dataset.weeks)).catch((err) => {
        console.error('progress.js: reload failed', err);
      });
    });
  }
}

function statCell(value, label, accent = false) {
  return `<div><div class="num pg-stat-val${accent ? ' pg-stat-val--accent' : ''}">${value}</div>
    <div class="mono pg-stat-lbl">${label}</div></div>`;
}

const COLUMNS = ['Reps', 'Best', 'Target', 'Last'];

/** The wide screen's one header row; a phone hides it (each card labels its own numbers). */
export function sectionHeadHtml() {
  return `<div class="pg-row pg-row--head" aria-hidden="true">
      <div class="ui-lbl">Section</div><div class="ui-lbl">Speed</div>
      <div class="pg-stats">${COLUMNS.map((c) => `<div class="ui-lbl">${c}</div>`).join('')}</div>
    </div>`;
}

/** One section: a card on a phone, a table row on a wide screen; the same markup for both. */
export function sectionRowHtml(slug, row) {
  const atTarget = row.best_sustained >= row.target_speed && row.target_speed > 0;
  const stroke = atTarget ? 'var(--good,#5FA88F)' : 'var(--accent,#E0913F)';
  const speeds = (row.series ?? []).map(([, speed]) => speed);
  const spark = plot(speeds, { width: 152, height: 40, pad: 3, min: MIN_SPEED_PCT, max: MAX_SPEED_PCT });
  const last = spark.points.length ? spark.points[spark.points.length - 1] : null;
  const stat = (label, value, cls = '') => `<div class="pg-stat"><dt class="pg-k">${label}</dt><dd class="pg-v${cls}">${value}</dd></div>`;
  return `
    <div class="pg-row">
      <div class="pg-name">
        <a href="#/practice/${encodeURIComponent(slug)}/${encodeURIComponent(row.id)}">${escapeHtml(row.name)}</a>
        <div class="pg-name-sub">${row.cold ? 'getting rusty' : `${Math.round(row.reached * 100)}% of target`}</div>
      </div>
      <svg class="pg-spark" width="152" height="40" viewBox="0 0 152 40" aria-label="speed per practised day">
        ${spark.d ? `<path d="${spark.d}" fill="none" stroke="${stroke}" stroke-width="2"
             stroke-linejoin="round"/>` : ''}
        ${last ? `<circle cx="${last[0].toFixed(1)}" cy="${last[1].toFixed(1)}" r="3.5" fill="${stroke}"
             stroke="var(--ground,#0C1211)" stroke-width="2"/>` : ''}
      </svg>
      <dl class="pg-stats">${
        stat('Reps', row.reps, ' mono num pg-v--dim')
        + stat('Best', `${row.best_sustained}%`, ` mono num${atTarget ? ' pg-v--good' : ''}`)
        + stat('Target', `${row.target_speed}%`, ' mono num pg-v--faint')
        + stat('Last', relativeLabel(row.days_since), ' pg-v--dim')
      }</dl>
    </div>`;
}

function coldCard(sections) {
  const cold = sections.filter((row) => row.cold);
  return `
    <div class="ui-card pg-cold">
      <div class="ui-lbl pg-cold-lbl">Getting rusty</div>
      <div class="pg-cold-note">Learned (above 80% of target), but not played in 2 weeks.</div>
      ${cold.length === 0
        ? '<div class="pg-cold-none">Nothing is getting rusty.</div>'
        : cold.map((row) => `
        <div class="pg-cold-row">
          <div>${escapeHtml(row.name)}</div>
          <div class="mono num pg-cold-days">${Math.round(row.days_since)} d</div></div>`).join('')}
    </div>`;
}
