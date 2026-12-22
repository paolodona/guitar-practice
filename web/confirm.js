// web/confirm.js — the generic confirm dialog for the confirm protocol (docs/09 section 3.3,
// task 3.6).
//
// A destructive edit to a shared setlist is answered 409 {"error":"confirm", affected, names,
// message} and nothing is written (web/api.js turns that into a ConfirmNeeded). The person is
// told, in plain words, how many people it touches and asked once. On Confirm the SAME request
// is resent with `confirm_affected` = the count they were shown. If somebody joined meanwhile
// the server answers a fresh 409 with the new number, and the dialog opens again with it: a
// confirmation is only ever valid for the state the person actually saw.
//
//   const out = await withConfirm(
//     (n) => del(`/setlists/${id}/entries/${eid}`, withAffected({ expected_version }, n)),
//     { lead: 'removing this song' });
//   if (out.cancelled) return;
//
// `confirmModel` (the words) and `withConfirm` (the resend loop) are pure and run under node;
// `showConfirmDialog` is the DOM, written once and shared by every caller.
//
// It is also the app's ONE dialog (docs/11 A): `confirmDialog` and `alertDialog` replace every
// `window.confirm` / `window.alert`, and `confirmOnce` is how a destructive action asks exactly
// once -- the person's first answer already carries the count the 409 protocol would ask for.

import { ConfirmNeeded } from './api.js';

export const MAX_NAMES = 5;
const MAX_ROUNDS = 5;

export function peopleWord(n) { return n === 1 ? 'person' : 'people'; }

/** "Ana", "Ana and Ben", "Ana, Ben and Cleo", "A, B, C, D, E and 3 others". */
export function namesSentence(names, affected) {
  const shown = (names || []).slice(0, MAX_NAMES);
  if (shown.length === 0) return '';
  const rest = Math.max(0, (affected ?? shown.length) - shown.length);
  if (rest > 0) return `${shown.join(', ')} and ${rest} other${rest === 1 ? '' : 's'}`;
  if (shown.length === 1) return shown[0];
  return `${shown.slice(0, -1).join(', ')} and ${shown[shown.length - 1]}`;
}

/**
 * What the dialog says. `ctx.lead` completes "You are ..." ("removing this song");
 * `ctx.scope` replaces the default "for N people" ("from this setlist"); `ctx.hideNames`
 * drops the "That includes ..." line; `ctx.confirmLabel` names the button.
 */
export function confirmModel(err, ctx = {}) {
  const n = err.affected;
  const names = (err.names || []).slice(0, MAX_NAMES);
  const question = 'Do you really want to do that?';
  const message = ctx.lead
    ? `You are ${ctx.lead} ${ctx.scope ?? `for ${n} ${peopleWord(n)}`}. ${question}`
    : `${err.message || `This affects ${n} ${peopleWord(n)}`}. ${question}`;
  const who = ctx.hideNames ? '' : namesSentence(names, n);
  return {
    title: ctx.title || 'Other people are affected',
    message,
    detail: who ? `That includes ${who}.` : '',
    names,
    affected: n,
    confirmLabel: ctx.confirmLabel || 'Yes, go ahead',
    cancelLabel: 'Cancel',
  };
}

/** Add `confirm_affected` to a request body once a count has been confirmed. */
export function withAffected(body, confirmAffected) {
  return confirmAffected === undefined ? body : { ...body, confirm_affected: confirmAffected };
}

function isConfirmNeeded(err) {
  return err instanceof ConfirmNeeded || (!!err && err.name === 'ConfirmNeeded' && typeof err.affected === 'number');
}

/**
 * Run `send(confirmAffected)` (undefined on the first try). A ConfirmNeeded is shown through
 * `ask(model)`; true resends with the count the server just gave, false stops. Resolves
 * `{cancelled:true}` or `{cancelled:false, result}`; every other error rejects untouched.
 */
export async function withConfirm(send, ctx = {}, ask = showConfirmDialog) {
  // `ctx.startAffected`: a count the person has ALREADY been shown and agreed to (see
  // confirmOnce). Sent on the first try; a server that counts differently answers a fresh 409
  // and the dialog opens with its number, exactly as for a stale count.
  let confirmAffected = ctx.startAffected > 0 ? ctx.startAffected : undefined;
  for (let round = 0; round < MAX_ROUNDS; round += 1) {
    try {
      return { cancelled: false, result: await send(confirmAffected) };
    } catch (err) {
      if (!isConfirmNeeded(err)) throw err;
      if (!(await ask(confirmModel(err, ctx)))) return { cancelled: true, result: undefined };
      confirmAffected = err.affected;
    }
  }
  throw new Error('The number of people affected keeps changing. Try again in a moment.');
}

/**
 * Ask ONCE, then send. For a destructive action where the screen already knows (or has just
 * worked out) how many other people it touches: the person sees that count in the first and
 * only question, and the request goes out carrying it as `confirm_affected`, so the server's
 * 409 confirm does not ask a second time. `expected` 0 / undefined = nobody else, nothing is
 * sent. If the server counts differently (somebody joined or left meanwhile) its 409 opens the
 * dialog again with the real number -- a second question only when the state really changed.
 *
 *   const out = await confirmOnce(send, { model: dialogModel({...}), expected: 2, ctx });
 *   if (out.cancelled) return;
 */
export async function confirmOnce(send, { model, expected, ctx = {} } = {}, ask = showConfirmDialog) {
  if (!(await ask(model))) return { cancelled: true, result: undefined };
  return withConfirm(send, { ...ctx, startAffected: expected }, ask);
}

/**
 * The words of a plain question or notice, in the same shape `confirmModel` gives the dialog.
 * `danger` (default true) styles the confirm button as destructive. `alert: true` is a notice
 * with a single OK button (`cancelLabel` null).
 */
export function dialogModel({ title, body, detail, confirmLabel, cancelLabel, danger = true, alert = false } = {}) {
  return {
    title: title || (alert ? 'Something went wrong' : 'Are you sure?'),
    message: body || '',
    detail: detail || '',
    confirmLabel: confirmLabel || (alert ? 'OK' : 'Yes, go ahead'),
    cancelLabel: alert ? null : (cancelLabel || 'Cancel'),
    danger: alert ? false : danger !== false,
  };
}

/** The app's one confirmation question, in place of `window.confirm`. Resolves true / false. */
export function confirmDialog(opts = {}, doc = globalThis.document) {
  return showConfirmDialog(dialogModel(opts), doc);
}

/** The app's one notice (an error, mostly), in place of `window.alert`. Resolves when closed. */
export async function alertDialog(opts = {}, doc = globalThis.document) {
  const model = dialogModel({ ...(typeof opts === 'string' ? { body: opts } : opts), alert: true });
  await showConfirmDialog(model, doc);
}

/** The dialog. Resolves true on Confirm, false on Cancel, Escape or a click outside.
 * Cancel has the focus: the careful answer is the one Enter gives. A model with no
 * `cancelLabel` is a notice: one OK button, which has the focus, and every way out resolves. */
export function showConfirmDialog(model, doc = globalThis.document) {
  return new Promise((resolve) => {
    const previous = doc.activeElement;
    const overlay = doc.createElement('div');
    overlay.setAttribute('data-confirm-overlay', '');
    overlay.style.cssText = 'position:fixed;inset:0;z-index:1000;display:flex;align-items:center;'
      + 'justify-content:center;background:rgba(12,18,17,.78)';
    const box = doc.createElement('div');
    box.setAttribute('role', 'alertdialog');
    box.setAttribute('aria-modal', 'true');
    box.setAttribute('aria-labelledby', 'confirm-title');
    box.setAttribute('aria-describedby', 'confirm-message');
    box.style.cssText = "width:min(30rem,92vw);box-sizing:border-box;padding:26px 28px;border-radius:6px;"
      + "background:var(--surface,#131B19);border:1px solid var(--line,#26302E);color:var(--ink,#E8EEEB);"
      + "font-family:Archivo,'Helvetica Neue',Arial,sans-serif";
    const title = doc.createElement('div');
    title.id = 'confirm-title';
    title.className = 'lbl';
    const isAlert = !model.cancelLabel;
    const danger = model.danger !== false && !isAlert;
    title.style.cssText = `font-size:11px;color:${danger ? 'var(--warn,#C9805E)' : 'var(--ink-3,#6A7873)'};margin-bottom:12px`;
    title.textContent = model.title;
    const message = doc.createElement('div');
    message.id = 'confirm-message';
    message.style.cssText = 'font-size:19px;line-height:1.4;font-weight:500;white-space:pre-line';
    message.textContent = model.message;
    box.append(title, message);
    if (model.detail) {
      const detail = doc.createElement('div');
      detail.style.cssText = 'margin-top:10px;font-size:15px;color:var(--ink-2,#9CAAA4)';
      detail.textContent = model.detail;
      box.append(detail);
    }
    const row = doc.createElement('div');
    row.style.cssText = 'display:flex;gap:10px;justify-content:flex-end;flex-wrap:wrap;margin-top:24px';
    const BTN = 'min-height:44px;padding:0 18px;border-radius:4px;font:inherit;font-weight:600;cursor:pointer;';
    const PRIMARY = 'border:none;background:var(--accent,#E0913F);color:var(--ground,#0C1211)';
    const QUIET = 'background:var(--raised,#1B2422);color:var(--ink,#E8EEEB);border:1px solid var(--line,#26302E)';
    const DANGER = 'background:var(--warn-tint,#2A1D17);color:var(--warn,#C9805E);border:1px solid var(--warn,#C9805E)';
    const ok = doc.createElement('button');
    ok.type = 'button';
    ok.setAttribute('data-dialog-ok', '');
    ok.textContent = model.confirmLabel;
    // The careful answer is the highlighted one: Cancel on a destructive question, the
    // action itself on a harmless one, OK on a notice.
    ok.style.cssText = BTN + (danger ? DANGER : PRIMARY);
    let cancel = null;
    if (!isAlert) {
      cancel = doc.createElement('button');
      cancel.type = 'button';
      cancel.setAttribute('data-dialog-cancel', '');
      cancel.textContent = model.cancelLabel;
      cancel.style.cssText = BTN + (danger ? PRIMARY : QUIET);
      row.append(ok, cancel);
    } else {
      row.append(ok);
    }
    box.append(row);
    overlay.append(box);

    function finish(value) {
      doc.removeEventListener('keydown', onKey, true);
      overlay.remove();
      if (previous && typeof previous.focus === 'function') previous.focus();
      resolve(value);
    }
    function onKey(e) {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(isAlert); }
      else if (e.key === 'Tab') {
        // keep focus inside the dialog's buttons
        e.preventDefault();
        (cancel && doc.activeElement === cancel ? ok : (cancel || ok)).focus();
      } else if (e.key.length === 1 || e.key === 'Enter') {
        // the dialog is modal: the screen's own shortcuts must not fire behind it
        e.stopPropagation();
      }
    }
    if (cancel) cancel.addEventListener('click', () => finish(false));
    ok.addEventListener('click', () => finish(true));
    overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) finish(isAlert); });
    doc.addEventListener('keydown', onKey, true);
    doc.body.append(overlay);
    (danger && cancel ? cancel : ok).focus();
  });
}
