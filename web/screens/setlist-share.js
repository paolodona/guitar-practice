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
import { confirmDialog, withConfirm, withAffected } from '../confirm.js';
import { overrideBody } from '../overrides.js';
import { onSetlistChanged } from '../live.js';
import { go } from '../nav.js';
import { barHtml, escapeHtml } from '../ui.js';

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

const DEFAULT_FIELDS = [
  { field: 'default_shift', label: 'Transpose', unit: 'semitones', placeholder: 'tuning' },
  { field: 'default_tempo_pct', label: 'Tempo', unit: '%', placeholder: '100' },
  { field: 'default_gain_db', label: 'Volume', unit: 'dB', placeholder: '0' },
];

/** @param {HTMLElement} el @param {any} payload */
export function mount(el, payload) {
  const setlistId = payload.setlist.id;
  const state = {
    setlist: payload.setlist,
    members: payload.members,
    invites: payload.invites,
    freshInvite: null, // {url, expires_at}: the one time the link is visible
    error: '',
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

  // Layout: web/ui.css only (page, bar, cards, rows, buttons, fields), mobile-first (docs/11 B).
  function render() {
    const s = state.setlist;
    const now = new Date();
    const me = state.members.find((m) => m.me);
    const memberLines = state.members.map((m) => {
      const action = memberAction(m, s.role);
      return `<div class="ui-row" data-member="${escapeHtml(m.user_id)}">
        <div class="ui-row-main"><span class="ui-row-name">${escapeHtml(m.display_name)}${m.me ? ' <span class="ui-sub">(you)</span>' : ''}</span></div>
        <div class="ui-badge">${roleLabel(m.role)}</div>
        ${action === 'remove' ? `<button class="ui-btn ui-btn--danger" type="button" data-remove-member="${escapeHtml(m.user_id)}" data-name="${escapeHtml(m.display_name)}">Remove</button>` : ''}
      </div>`;
    }).join('');

    const inviteBlock = !isOwner() ? '' : `
      <section class="ui-section ui-col">
        <div class="ui-lbl">Invite link</div>
        <div class="ui-card ui-stack">
          <div class="ui-sub">Anyone with the link can join after signing in. The link is shown once, when you make it: copy it then.</div>
          ${state.freshInvite ? `
            <div>
              <div class="ui-inline">
                <input class="ui-field mono" data-invite-url readonly value="${escapeHtml(state.freshInvite.url)}" aria-label="Invite link">
                <button class="ui-btn ui-btn--primary" type="button" data-copy>Copy</button>
              </div>
              <div class="ui-sub" data-copied>${escapeHtml(expiryLabel(state.freshInvite.expires_at, now))}</div>
            </div>` : ''}
          <form class="ui-actions" data-new-invite>
            <select class="ui-field" data-days aria-label="Link lifetime">
              <option value="7">Expires in 7 days</option>
              <option value="14" selected>Expires in 14 days</option>
              <option value="30">Expires in 30 days</option>
            </select>
            <button class="ui-btn${state.freshInvite ? '' : ' ui-btn--primary'}" type="submit">${state.freshInvite ? 'Make another link' : 'Make an invite link'}</button>
          </form>
          ${(state.invites || []).length ? `<div>${(state.invites || []).map((inv) => `
            <div class="ui-row" data-invite="${escapeHtml(inv.id)}">
              <div class="ui-row-main ui-sub">${escapeHtml(inviteStatusLabel(inv, now))}</div>
              ${inv.status === 'live' ? `<button class="ui-btn" type="button" data-revoke="${escapeHtml(inv.id)}">Revoke</button>` : ''}
            </div>`).join('')}</div>
            <div class="ui-sub">Revoking a link stops new people joining. Nobody already in is removed.</div>` : ''}
        </div>
      </section>`;

    const defaultsBlock = !isOwner() || s.entries.length === 0 ? '' : `
      <section class="ui-section ui-col">
        <div class="ui-lbl">Starting settings for each song</div>
        <div class="ui-card">
          <div class="ui-sub">What members begin with. Anyone can override it for themselves, and an override is never touched. Leave a box empty to use the setlist tuning.</div>
          ${s.entries.map((e) => `
            <div class="ui-row" data-entry="${escapeHtml(e.id)}">
              <div class="ui-row-main"><span class="ui-row-name">${escapeHtml(e.title ?? e.song_id)}</span></div>
              <div class="ui-inline">${DEFAULT_FIELDS.map((f) => `
                <label class="ui-numfld">${f.label}
                  <input class="ui-field mono" data-default="${f.field}" data-entry-id="${escapeHtml(e.id)}"
                         data-title="${escapeHtml(e.title ?? '')}" inputmode="decimal"
                         value="${e[f.field] ?? ''}" placeholder="${f.placeholder}" aria-label="${f.label} (${f.unit})">
                </label>`).join('')}</div>
            </div>`).join('')}
        </div>
      </section>`;

    const leaveBlock = isOwner() ? `
      <section class="ui-section ui-col"><div class="ui-sub">You own this setlist, so you cannot leave it. To stop sharing, revoke the link and remove people, or delete the setlist from its dashboard.</div></section>`
      : `<section class="ui-section ui-col">
        <button class="ui-btn ui-btn--block" type="button" data-leave>Leave this setlist</button>
      </section>`;

    el.innerHTML = `
      <div class="ui-page ws-share">
        ${barHtml({
          back: '#/', backLabel: 'Back to setlists', title: s.name,
          sub: isOwner() ? 'You own this setlist' : `Shared by ${s.owner.display_name}`,
        })}
        <section class="ui-section ui-col"><div class="ui-card ui-prose" data-privacy>${escapeHtml(PRIVACY_NOTE)}</div></section>
        ${inviteBlock}
        <section class="ui-section ui-col">
          <div class="ui-lbl">People &middot; ${state.members.length}</div>
          <div class="ui-card">${memberLines}</div>
        </section>
        ${defaultsBlock}
        ${leaveBlock}
        <div class="ui-err" data-error role="alert">${escapeHtml(state.error)}</div>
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

    // Leaving asks through the app's one confirmation dialog (docs/11 A), not a card of its own.
    const leave = q('[data-leave]');
    if (leave && me) {
      leave.addEventListener('click', async () => {
        const ok = await confirmDialog({
          title: 'Leave this setlist?',
          body: 'Your sections and reps stay yours.',
          confirmLabel: 'Leave',
          cancelLabel: 'Stay',
        });
        if (!ok) return;
        try {
          await del(path(`/members/${encodeURIComponent(me.user_id)}`));
          go('#/');
        } catch (err) {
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
    reload().catch(() => { go('#/'); });
  });

  render();
  return () => { unsubscribe(); };
}
