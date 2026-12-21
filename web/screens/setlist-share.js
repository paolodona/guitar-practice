/**
 * screens/setlist-share.js — sharing a setlist: the invite link, who is in it, leaving, and
 * (owner) the defaults every member starts from (docs/09 task 3.6, section 4.3).
 *
 * Route `#/share/<setlist id>`; app.js's loadPayload resolves
 *   { setlist: GET /setlists/{id}, members: GET /setlists/{id}/members,
 *     invites: GET /setlists/{id}/invites (owner only, else null) }.
 *
 * What this screen promises, and says out loud: a setlist shares the SONGS and their running
 * order. Sections, reps and speeds are each person's own and stay private; leaving or being
 * removed touches none of them (`PRIVACY_NOTE`).
 *
 * Every owner action that can hurt somebody else (removing a member, changing a default that
 * members have not overridden) goes through web/confirm.js, which resends with
 * `confirm_affected`. The invite token is shown once, in the response that creates it; the list
 * afterwards can only show status, expiry and uses. Pure helpers are exported for
 * web/tests/test_setlist_share.mjs; the DOM below is not exercised under node.
 */
import { get, post, patch, del } from '../app.js';
import { withConfirm, withAffected } from '../confirm.js';
import { overrideBody } from '../overrides.js';
import { onSetlistChanged } from '../live.js';

export const PRIVACY_NOTE = 'Everyone in this setlist sees the same songs in the same order. '
  + 'Your sections, reps and speeds are private to you: nobody else can see them, and leaving '
  + 'or being removed never touches them.';

const DAY_MS = 86400000;
const HOUR_MS = 3600000;

export function roleLabel(role) { return role === 'owner' ? 'Owner' : 'Member'; }

export function expiryLabel(expiresAt, now = new Date()) {
  if (!expiresAt) return 'Never expires';
  const diff = new Date(expiresAt).getTime() - now.getTime();
  if (!(diff > 0)) return 'Expired';
  const days = Math.floor(diff / DAY_MS);
  if (days >= 2) return `Expires in ${days} days`;
  if (days === 1) return 'Expires tomorrow';
  const hours = Math.floor(diff / HOUR_MS);
  if (hours < 1) return 'Expires in under an hour';
  return `Expires in ${hours} hour${hours === 1 ? '' : 's'}`;
}

export function inviteStatusLabel(invite, now = new Date()) {
  if (invite.status === 'revoked') return 'Revoked';
  if (invite.status === 'expired') return 'Expired';
  if (invite.status === 'used_up') return `All ${invite.max_uses} uses taken`;
  const uses = invite.max_uses == null
    ? `${invite.uses ?? 0} joined`
    : `${invite.uses ?? 0} of ${invite.max_uses} joined`;
  return `${expiryLabel(invite.expires_at, now)} \u00b7 ${uses}`;
}

/** 'leave' (me, not the owner), 'remove' (the owner, someone else) or null. */
export function memberAction(member, viewerRole) {
  if (member.me) return member.role === 'owner' ? null : 'leave';
  return viewerRole === 'owner' && member.role !== 'owner' ? 'remove' : null;
}

/** Parse one default's input. '' clears it (back to what the tuning derives). */
export function defaultsPatch(field, raw) {
  const r = overrideBody(field.replace(/^default_/, ''), raw);
  return r.error ? { error: r.error } : { value: Object.values(r.body)[0] };
}

/** Copy *text*; false when the browser will not let us (the caller leaves it selected). */
export async function copyText(text, nav = globalThis.navigator) {
  try {
    if (nav && nav.clipboard && nav.clipboard.writeText) {
      await nav.clipboard.writeText(text);
      return true;
    }
  } catch { /* fall through */ }
  return false;
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

const STYLE_ID = 'setlist-share-style';
function ensureStyle() {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = `
    .ws-share { font-family:Archivo,'Helvetica Neue',Arial,sans-serif;min-height:100vh;box-sizing:border-box;
      background:var(--ground,#0C1211);color:var(--ink,#E8EEEB);padding:34px 48px 40px }
    .ws-share .mono { font-family:'IBM Plex Mono',ui-monospace,Menlo,Consolas,monospace }
    .ws-share .lbl { font-family:'IBM Plex Mono',ui-monospace,Menlo,Consolas,monospace;
      letter-spacing:.2em;text-transform:uppercase;color:var(--ink-3,#6A7873);font-size:11px }
    .ws-share section { max-width:46rem;margin-top:30px }
    .ws-share .card { background:var(--surface,#131B19);border:1px solid var(--hairline,#1C2523);
      border-radius:5px;padding:16px 20px }
    .ws-share .line { display:flex;align-items:center;gap:14px;padding:11px 0;border-bottom:1px solid var(--hairline,#1C2523) }
    .ws-share .line:last-child { border-bottom:none }
    .ws-share .grow { flex:1;min-width:0 }
    .ws-share .sub { font-size:13px;color:var(--ink-3,#6A7873) }
    .ws-share .btn { background:var(--raised,#1B2422);color:var(--ink,#E8EEEB);border:1px solid var(--line,#26302E);
      border-radius:4px;padding:7px 14px;font:inherit;font-size:14px;cursor:pointer }
    .ws-share .btn:hover { background:#222d2a }
    .ws-share .btn.primary { background:var(--accent,#E0913F);color:var(--ground,#0C1211);border:none;font-weight:600 }
    .ws-share .btn.primary:hover { background:var(--accent-hover,#EFA95C) }
    .ws-share .btn.danger { color:var(--warn,#C9805E);border-color:var(--warn,#C9805E);background:var(--warn-tint,#2A1D17) }
    .ws-share .fld { background:var(--sunken,#0F1614);border:1px solid var(--line,#26302E);border-radius:4px;
      padding:7px 10px;font:inherit;font-size:14px;color:var(--ink,#E8EEEB) }
    .ws-share .num-fld { width:64px;text-align:right }
    .ws-share .err { font-size:13px;color:var(--warn,#C9805E);min-height:1em;margin-top:8px }
    .ws-share .badge { font-family:'IBM Plex Mono',monospace;font-size:11px;letter-spacing:.12em;text-transform:uppercase;
      padding:3px 8px;border-radius:3px;background:var(--raised,#1B2422);color:var(--ink-2,#9CAAA4) }
    .ws-share a { color:var(--accent,#E0913F);text-decoration:none }
  `;
  document.head.appendChild(style);
}

const DEFAULT_FIELDS = [
  { field: 'default_shift', label: 'Shift', unit: 'semitones', placeholder: 'tuning' },
  { field: 'default_tempo_pct', label: 'Tempo', unit: '%', placeholder: '100' },
  { field: 'default_gain_db', label: 'Volume', unit: 'dB', placeholder: '0' },
];

/** @param {HTMLElement} el @param {any} payload */
export function mount(el, payload) {
  ensureStyle();
  const setlistId = payload.setlist.id;
  const state = {
    setlist: payload.setlist,
    members: payload.members,
    invites: payload.invites,
    freshInvite: null, // {url, expires_at}: the one time the link is visible
    error: '',
    leaving: false,
    busy: false,
  };
  const path = (suffix = '') => `/setlists/${encodeURIComponent(setlistId)}${suffix}`;
  const isOwner = () => state.setlist.role === 'owner';

  async function reload() {
    const [setlist, members] = await Promise.all([get(path()), get(path('/members'))]);
    state.setlist = setlist;
    state.members = members;
    state.invites = setlist.role === 'owner' ? await get(path('/invites')) : null;
    render();
  }

  async function run(fn) {
    state.error = '';
    try {
      await fn();
    } catch (err) {
      state.error = (err && err.status === 409 && err.body && err.body.error === 'stale')
        ? 'This setlist just changed. It has been reloaded; try again.'
        : (err && err.message) || 'Something went wrong';
      try { await reload(); } catch { render(); }
      return;
    }
    render();
  }

  function render() {
    const s = state.setlist;
    const now = new Date();
    const me = state.members.find((m) => m.me);
    const memberLines = state.members.map((m) => {
      const action = memberAction(m, s.role);
      return `<div class="line" data-member="${escapeHtml(m.user_id)}">
        <div class="grow"><div style="font-size:16px">${escapeHtml(m.display_name)}${m.me ? ' <span class="sub">(you)</span>' : ''}</div></div>
        <div class="badge">${roleLabel(m.role)}</div>
        ${action === 'remove' ? `<button class="btn danger" data-remove-member="${escapeHtml(m.user_id)}" data-name="${escapeHtml(m.display_name)}">Remove</button>` : ''}
      </div>`;
    }).join('');

    const inviteBlock = !isOwner() ? '' : `
      <section>
        <div class="lbl">Invite link</div>
        <div class="card" style="margin-top:10px">
          <div class="sub" style="margin-bottom:12px">Anyone with the link can join after signing in. The link is shown once, when you make it: copy it then.</div>
          ${state.freshInvite ? `
            <div style="display:flex;gap:8px;margin-bottom:6px">
              <input class="fld grow mono" data-invite-url readonly value="${escapeHtml(state.freshInvite.url)}">
              <button class="btn primary" data-copy>Copy</button>
            </div>
            <div class="sub" data-copied>${escapeHtml(expiryLabel(state.freshInvite.expires_at, now))}</div>` : ''}
          <form data-new-invite style="display:flex;gap:8px;align-items:center;margin-top:${state.freshInvite ? '14px' : '0'}">
            <select class="fld" data-days aria-label="Link lifetime">
              <option value="7">Expires in 7 days</option>
              <option value="14" selected>Expires in 14 days</option>
              <option value="30">Expires in 30 days</option>
            </select>
            <button class="btn${state.freshInvite ? '' : ' primary'}" type="submit">${state.freshInvite ? 'Make another link' : 'Make an invite link'}</button>
          </form>
          ${(state.invites || []).length ? `<div style="margin-top:14px">${(state.invites || []).map((inv) => `
            <div class="line" data-invite="${escapeHtml(inv.id)}">
              <div class="grow sub">${escapeHtml(inviteStatusLabel(inv, now))}</div>
              ${inv.status === 'live' ? `<button class="btn" data-revoke="${escapeHtml(inv.id)}">Revoke</button>` : ''}
            </div>`).join('')}</div>
            <div class="sub" style="margin-top:8px">Revoking a link stops new people joining. Nobody already in is removed.</div>` : ''}
        </div>
      </section>`;

    const defaultsBlock = !isOwner() || s.entries.length === 0 ? '' : `
      <section>
        <div class="lbl">Starting settings for each song</div>
        <div class="card" style="margin-top:10px">
          <div class="sub" style="margin-bottom:6px">What members begin with. Anyone can override it for themselves, and an override is never touched. Leave a box empty to use the setlist tuning.</div>
          ${s.entries.map((e) => `
            <div class="line" data-entry="${escapeHtml(e.id)}">
              <div class="grow" style="font-size:15px">${escapeHtml(e.title ?? e.song_id)}</div>
              ${DEFAULT_FIELDS.map((f) => `
                <label class="sub" style="display:flex;align-items:center;gap:6px">${f.label}
                  <input class="fld num-fld mono" data-default="${f.field}" data-entry-id="${escapeHtml(e.id)}"
                         data-title="${escapeHtml(e.title ?? '')}" inputmode="decimal"
                         value="${e[f.field] ?? ''}" placeholder="${f.placeholder}" aria-label="${f.label} (${f.unit})">
                </label>`).join('')}
            </div>`).join('')}
        </div>
      </section>`;

    const leaveBlock = isOwner() ? `
      <section><div class="sub">You own this setlist, so you cannot leave it. To stop sharing, revoke the link and remove people, or delete the setlist from its dashboard.</div></section>`
      : `<section>
        ${state.leaving ? `
          <div class="card" style="display:flex;align-items:center;gap:12px">
            <div class="grow">Leave this setlist? Your sections and reps stay yours.</div>
            <button class="btn" data-leave-cancel>Stay</button>
            <button class="btn danger" data-leave-confirm>Leave</button>
          </div>` : '<button class="btn" data-leave>Leave this setlist</button>'}
      </section>`;

    el.innerHTML = `
      <div class="ws-share">
        <div style="display:flex;align-items:center;gap:16px;padding-bottom:20px;border-bottom:1px solid var(--line,#26302E)">
          <a href="#/" title="Back to the dashboard" style="font-size:20px;line-height:1;padding:2px 6px;color:var(--ink-3,#6A7873)">&#8249;</a>
          <div style="font-size:26px;font-weight:600;letter-spacing:-.015em">${escapeHtml(s.name)}</div>
          <div class="sub">${isOwner() ? 'You own this setlist' : `Shared by ${escapeHtml(s.owner.display_name)}`}</div>
        </div>
        <section><div class="card" data-privacy style="font-size:15px;line-height:1.5;color:var(--ink-2,#9CAAA4)">${escapeHtml(PRIVACY_NOTE)}</div></section>
        ${inviteBlock}
        <section>
          <div class="lbl">People &middot; ${state.members.length}</div>
          <div class="card" style="margin-top:10px">${memberLines}</div>
        </section>
        ${defaultsBlock}
        ${leaveBlock}
        <div class="err" data-error role="alert">${escapeHtml(state.error)}</div>
      </div>`;
    wire(me);
  }

  function wire(me) {
    const q = (sel) => el.querySelector(sel);

    const form = q('[data-new-invite]');
    if (form) {
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        run(async () => {
          const days = Number(q('[data-days]').value) || 14;
          state.freshInvite = await post(path('/invites'), { expires_days: days });
          state.invites = await get(path('/invites'));
        });
      });
    }
    const copy = q('[data-copy]');
    if (copy) {
      copy.addEventListener('click', async () => {
        const input = q('[data-invite-url]');
        const ok = await copyText(input.value);
        if (!ok) { input.focus(); input.select(); }
        q('[data-copied]').textContent = ok ? 'Copied' : 'Press Ctrl+C to copy the selected link';
      });
    }
    for (const b of el.querySelectorAll('[data-revoke]')) {
      b.addEventListener('click', () => run(async () => {
        await del(path(`/invites/${encodeURIComponent(b.dataset.revoke)}`));
        state.invites = await get(path('/invites'));
      }));
    }

    for (const b of el.querySelectorAll('[data-remove-member]')) {
      b.addEventListener('click', () => run(async () => {
        const uid = b.dataset.removeMember;
        const name = b.dataset.name;
        const out = await withConfirm(
          (n) => del(path(`/members/${encodeURIComponent(uid)}`), withAffected({}, n)),
          { lead: `removing ${name}`, scope: 'from this setlist', hideNames: true, confirmLabel: 'Yes, remove them' },
        );
        if (!out.cancelled) await reload();
      }));
    }

    const leave = q('[data-leave]');
    if (leave) leave.addEventListener('click', () => { state.leaving = true; render(); });
    const leaveCancel = q('[data-leave-cancel]');
    if (leaveCancel) leaveCancel.addEventListener('click', () => { state.leaving = false; render(); });
    const leaveOk = q('[data-leave-confirm]');
    if (leaveOk && me) {
      leaveOk.addEventListener('click', async () => {
        try {
          await del(path(`/members/${encodeURIComponent(me.user_id)}`));
          location.hash = '#/';
        } catch (err) {
          state.leaving = false;
          state.error = (err && err.message) || 'Could not leave';
          render();
        }
      });
    }

    for (const input of el.querySelectorAll('[data-default]')) {
      input.addEventListener('change', () => run(async () => {
        const field = input.dataset.default;
        const parsed = defaultsPatch(field, input.value);
        if (parsed.error) throw new Error(`${input.getAttribute('aria-label')}: ${parsed.error}`);
        const entryId = input.dataset.entryId;
        const title = input.dataset.title || 'this song';
        const out = await withConfirm(
          (n) => patch(path(`/entries/${encodeURIComponent(entryId)}`),
            withAffected({ [field]: parsed.value, expected_version: state.setlist.version }, n)),
          { lead: `changing the starting settings of "${title}"`, confirmLabel: 'Yes, change them' },
        );
        if (!out.cancelled) await reload();
        else render();
      }));
    }
  }

  // Someone joined, left, or the owner changed something: refresh what this screen shows.
  const unsubscribe = onSetlistChanged((event) => {
    if (event.setlist_id !== setlistId) return;
    // A 404 here means the setlist is gone or I was removed: nothing left to show.
    reload().catch(() => { location.hash = '#/'; });
  });

  render();
  return () => { unsubscribe(); };
}
