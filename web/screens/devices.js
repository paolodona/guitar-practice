/**
 * screens/devices.js — Settings → Devices (docs/09 section 6.2 / 6.5, task 5.5). Route `#/devices`.
 *
 * Kept small on purpose. Four things:
 *   1. Pair a device: `POST /me/pairing-codes {kind:'agent'}` shows the code (ABCD-EFGH), a
 *      10-minute countdown, and the exact command to type on the computer the pedal is plugged into.
 *   2. The devices that have paired, with whether each is online right now.
 *   3. The "Send Program Changes" switch per device (`PATCH /me/devices/{id}`), with the plain
 *      statement that TWO switches must both be on: this one, and the agent's own local one.
 *   4. Revoke (`DELETE /me/devices/{id}`), and, for a device that reports `patches`, "Read names
 *      from the device" (confirmed first; the device steps through every memory).
 *
 * The online state is the server's (`GET /me/devices`), refreshed whenever web/devices.js hears
 * the `agent` frame change. Pure helpers are exported for web/tests/test_devices_screen.mjs; the
 * DOM below is not exercised under node.
 */
import { get, post, patch, del } from '../app.js';
import bridge from '../bridge.js';
import { onChange, syncPatches } from '../devices.js';
import { confirmDialog } from '../confirm.js';
import { barHtml, escapeHtml } from '../ui.js';

export const PAIR_TTL_MS = 10 * 60 * 1000;

export const TWO_KEYS_NOTE = 'Program Changes switch the patch on your device when you move between sections. '
  + 'They are off until you turn them on, and BOTH of these must be on: the “Send Program Changes” '
  + 'switch here, and the agent’s own switch on the computer it runs on (practice-agent allow-pc '
  + '<driver> on). If either is off, nothing is sent.';

export const SYNC_WARNING = 'This reads the name of every patch from the device. The device will step '
  + 'through all 128 memories while it does, and returns to the one it started on. Carry on?';

/** One line on where the GX-100 Bridge stands, from bridge.state(). */
export function bridgeStatusLine(s) {
  if (!s.paired) return 'Not connected yet.';
  if (s.refused) return 'The Bridge refused that code. Copy it again from its window.';
  if (!s.connected) return 'Looking for the Bridge. Check that it is running on this computer, and that this browser allows this site to reach the local network.';
  if (!s.pedal) return 'Connected to the Bridge. It cannot find the pedal.';
  const at = s.memory ? ` on ${s.memory}${s.name ? ` ${s.name}` : ''}` : '';
  if (!s.allowed) return `Connected, pedal${at}. Patch changes are switched off in the Bridge window.`;
  return `Connected, pedal${at}. Patch changes are on.`;
}

/** The command to run on the computer the device is plugged into. */
export function pairCommand(code) {
  return `practice-agent pair ${code}`;
}

/** The two PowerShell lines that move the local library (songs, setlists, practice history) to
 * this server, run from the repo on the computer that holds it. `import` uses a CLI code once;
 * `verify` changes nothing and needs a fresh code. */
export function migrateCommands(code, origin) {
  const base = `uv run woodshed migrate-local --server ${origin}`;
  return { import: `${base} --code ${code}`, verify: `${base} --verify` };
}

/** "9:41" left of a code's life, or null once it has expired. */
export function countdownLabel(expiresAt, now = Date.now()) {
  const left = new Date(expiresAt).getTime() - now;
  if (!(left > 0)) return null;
  const total = Math.ceil(left / 1000);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

/** The one line that says which Program Change key is still missing for a device, or ''. */
export function pcStatus(device) {
  if (!device.send_program_changes) {
    return 'Program Changes are off for this device (switch 1 of 2). Turn on “Send Program Changes” to allow them.';
  }
  if (device.online && device.pc_allowed_locally === false) {
    return `Switch 1 of 2 is on, but the agent’s own switch is off. On its computer run: practice-agent allow-pc ${device.driver} on`;
  }
  if (!device.online) {
    return 'Switch 1 of 2 is on. The agent’s own switch (practice-agent allow-pc) is checked when it is online.';
  }
  return 'Both switches are on: Program Changes will be sent.';
}

/** @param {HTMLElement} el */
export function mount(el) {
  const state = { devices: null, pairing: null, cliPairing: null, error: '', progress: {}, code: '', oldOpen: false };
  let unmounted = false;
  let tickTimer = null;

  async function reload() {
    try {
      const out = await get('/me/devices');
      if (unmounted) return;
      state.devices = out.devices || [];
    } catch (err) {
      if (unmounted) return;
      state.error = (err && err.message) || 'Could not load your devices';
      state.devices = state.devices || [];
    }
    render();
  }

  async function run(fn) {
    state.error = '';
    try { await fn(); } catch (err) { state.error = (err && err.message) || 'Something went wrong'; }
    if (!unmounted) await reload();
  }


  // Layout: web/ui.css only (page, bar, cards, rows, buttons), mobile-first (docs/11 B).
  function pairingHtml() {
    const p = state.pairing;
    if (!p) return '';
    const left = countdownLabel(p.expires_at);
    if (left === null) {
      return '<div class="ui-sub" data-pair-expired>That code has expired. Make a new one.</div>';
    }
    return `
      <div>
        <div class="ui-code" data-pair-code>${escapeHtml(p.code)}</div>
        <div class="ui-sub" data-pair-countdown>Valid for ${escapeHtml(left)}</div>
      </div>
      <div class="ui-sub">On the computer the device is plugged into, run:</div>
      <div class="ui-cmd" data-pair-command>${escapeHtml(pairCommand(p.code))}</div>`;
  }

  /** The migration card's code and the two commands. A CLI code is single use: the second
   *  command (verify) needs a new one, so the button stays and says so. */
  function cliPairingHtml() {
    const p = state.cliPairing;
    if (!p) return '';
    const left = countdownLabel(p.expires_at);
    if (left === null) {
      return '<div class="ui-sub" data-cli-expired>That code has expired. Make a new one.</div>';
    }
    const cmd = migrateCommands(p.code, globalThis.location.origin);
    return `
      <div>
        <div class="ui-code" data-cli-code>${escapeHtml(p.code)}</div>
        <div class="ui-sub" data-cli-countdown>Valid for ${escapeHtml(left)}, and for one use</div>
      </div>
      <div class="ui-sub">In PowerShell, from the repo that holds your songs:</div>
      <div class="ui-cmd" data-cli-command>${escapeHtml(cmd.import)}</div>
      <div class="ui-sub">Then make a new code and check that nothing differs:</div>
      <div class="ui-cmd" data-cli-verify>${escapeHtml(cmd.verify)}</div>`;
  }

  function deviceHtml(d) {
    const progress = state.progress[d.id];
    const canRead = d.online && (d.capabilities || []).includes('patches');
    return `
      <div class="ui-row ui-stack" data-device="${escapeHtml(d.id)}">
        <div class="ui-actions">
          <div class="ui-row-main ui-inline">
            <span class="ui-dot${d.online ? ' ui-dot--on' : ''}" title="${d.online ? 'Online' : 'Offline'}"></span>
            <div>
              <span class="ui-row-name">${escapeHtml(d.name || d.device_id)}</span>
              <span class="ui-row-sub">${escapeHtml(d.driver)}${d.agent_label ? ` · ${escapeHtml(d.agent_label)}` : ''} · ${d.online ? 'online' : 'offline'}${
                (d.capabilities || []).length ? ` · ${escapeHtml(d.capabilities.join(', '))}` : ''}</span>
            </div>
          </div>
          ${canRead ? '<button class="ui-btn" type="button" data-read-names>Read names from the device</button>' : ''}
          <button class="ui-btn ui-btn--danger" type="button" data-revoke>Revoke</button>
        </div>
        <div>
          <label class="ui-check">
            <input type="checkbox" data-pc ${d.send_program_changes ? 'checked' : ''}>
            Send Program Changes
          </label>
          <div class="ui-sub" data-pc-status>${escapeHtml(pcStatus(d))}</div>
          ${progress ? `<div class="ui-sub" data-sync-progress>${escapeHtml(progress)}</div>` : ''}
        </div>
      </div>`;
  }

  function bridgeHtml() {
    const s = bridge.state();
    return `
        <section class="ui-section ui-col">
          <div class="ui-lbl">GX-100 Bridge on this computer</div>
          <div class="ui-card ui-stack">
            <div class="ui-sub">This is all the GX-100 needs. Start the Bridge app on this computer, copy the
              connection code from its window and paste it here, once. Patch changes are switched on there.</div>
            <div class="ui-sub" data-bridge-status>${escapeHtml(bridgeStatusLine(s))}</div>
            ${s.connected ? `<div><a class="ui-btn" href="#/recordings" data-recordings>Recordings${s.takes ? ` (${s.takes})` : ''}</a></div>` : ''}
            ${s.paired && !s.refused
              ? '<div><button class="ui-btn" type="button" data-bridge-forget>Forget this Bridge</button></div>'
              : `<input class="ui-field" type="text" data-bridge-code autocomplete="off" spellcheck="false"
                   aria-label="Connection code" placeholder="Connection code" value="${escapeHtml(state.code)}">
                 <div><button class="ui-btn ui-btn--primary ui-btn--block" type="button" data-bridge-connect>Connect</button></div>`}
          </div>
        </section>`;
  }

  function render() {
    const list = state.devices;
    el.innerHTML = `
      <div class="ui-page ws-dev">
        ${barHtml({ back: '#/', backLabel: 'Back to setlists', title: 'Devices', sub: 'Settings' })}
        ${bridgeHtml()}
        <section class="ui-section ui-col">
          <div class="ui-lbl">Move your local library here</div>
          <div class="ui-card ui-stack">
            <div class="ui-sub">One-off: upload the songs, setlists and practice history from the old local
              practice app on your computer. It only reads your files, and running it twice counts nothing twice.</div>
            <div><button class="ui-btn ui-btn--primary ui-btn--block" type="button" data-pair-cli>Make a code for the import</button></div>
            ${cliPairingHtml()}
          </div>
        </section>
        <details class="ui-col" data-old-agent${state.oldOpen || (list && list.length) ? ' open' : ''}>
          <summary class="ui-sub">Other pedals: the older agent program (not needed for the GX-100 Bridge)</summary>
        <section class="ui-section ui-col">
          <div class="ui-lbl">Pair a device</div>
          <div class="ui-card ui-stack">
            <div class="ui-sub">Pair the small agent program that runs on the computer your foot controller or
              patch device is plugged into. It gives this page a way to hear the pedal and, if you allow it,
              change patches.</div>
            <div><button class="ui-btn ui-btn--primary ui-btn--block" type="button" data-pair>Pair a device</button></div>
            ${pairingHtml()}
          </div>
        </section>
        <section class="ui-section ui-col">
          <div class="ui-lbl">Your devices</div>
          <div class="ui-card">
            ${list === null ? '<div class="ui-sub">Loading…</div>'
              : list.length === 0 ? '<div class="ui-sub" data-no-devices>No devices paired yet.</div>'
              : list.map(deviceHtml).join('')}
          </div>
          <div class="ui-sub ui-note" data-two-keys>${escapeHtml(TWO_KEYS_NOTE)}</div>
        </section>
        </details>
        <div class="ui-err" data-error>${escapeHtml(state.error)}</div>
      </div>`;
    wire();
  }

  function wire() {
    el.querySelector('[data-old-agent]')?.addEventListener('toggle', (e) => { state.oldOpen = e.target.open; });
    el.querySelector('[data-bridge-code]')?.addEventListener('input', (e) => { state.code = e.target.value; });
    el.querySelector('[data-bridge-connect]')?.addEventListener('click', () => {
      if (!state.code.trim()) return;
      bridge.pair(state.code);
      state.code = '';
      render();
    });
    el.querySelector('[data-bridge-forget]')?.addEventListener('click', () => { bridge.forget(); render(); });
    el.querySelector('[data-pair]')?.addEventListener('click', () => run(async () => {
      state.pairing = await post('/me/pairing-codes', { kind: 'agent' });
    }));
    el.querySelector('[data-pair-cli]')?.addEventListener('click', () => run(async () => {
      state.cliPairing = await post('/me/pairing-codes', { kind: 'cli' });
    }));
    el.querySelectorAll('[data-device]').forEach((row) => {
      const id = row.dataset.device;
      const dev = (state.devices || []).find((d) => d.id === id);
      row.querySelector('[data-pc]')?.addEventListener('change', (e) => run(async () => {
        await patch(`/me/devices/${encodeURIComponent(id)}`, { send_program_changes: e.target.checked });
      }));
      row.querySelector('[data-revoke]')?.addEventListener('click', async () => {
        const ok = await confirmDialog({
          title: 'Revoke device',
          body: `Revoke “${(dev && (dev.name || dev.device_id)) || 'this device'}”? Its agent is disconnected and must be paired again.`,
          confirmLabel: 'Revoke',
        });
        if (!ok) return;
        run(async () => { await del(`/me/devices/${encodeURIComponent(id)}`); });
      });
      row.querySelector('[data-read-names]')?.addEventListener('click', async () => {
        if (!(await confirmDialog({ title: 'Read patch names', body: SYNC_WARNING, confirmLabel: 'Read names', danger: false }))) return;
        state.progress[id] = 'Starting…';
        render();
        const out = await syncPatches(({ done, total }) => {
          state.progress[id] = `Reading ${done} of ${total}…`;
          if (!unmounted) render();
        });
        state.progress[id] = out.ok ? 'Done: the device’s patch names are up to date.' : out.message;
        if (!unmounted) render();
      });
    });
  }

  render();
  reload();
  const off = onChange(() => { reload(); });
  const offBridge = bridge.onChange(() => { if (!unmounted) render(); });
  // One tick a second, only while a code is showing: it moves the countdown and the expiry.
  tickTimer = setInterval(() => {
    const node = el.querySelector('[data-pair-countdown]');
    if (state.pairing && node) {
      const left = countdownLabel(state.pairing.expires_at);
      if (left === null) render();
      else node.textContent = `Valid for ${left}`;
    }
    const cliNode = el.querySelector('[data-cli-countdown]');
    if (state.cliPairing && cliNode) {
      const left = countdownLabel(state.cliPairing.expires_at);
      if (left === null) render();
      else cliNode.textContent = `Valid for ${left}, and for one use`;
    }
  }, 1000);

  return function unmount() {
    unmounted = true;
    off();
    offBridge();
    clearInterval(tickTimer);
  };
}
