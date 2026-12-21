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
import { onChange, syncPatches } from '../devices.js';

export const PAIR_TTL_MS = 10 * 60 * 1000;

export const TWO_KEYS_NOTE = 'Program Changes switch the patch on your device when you move between sections. '
  + 'They are off until you turn them on, and BOTH of these must be on: the “Send Program Changes” '
  + 'switch here, and the agent’s own switch on the computer it runs on (practice-agent allow-pc '
  + '<driver> on). If either is off, nothing is sent.';

export const SYNC_WARNING = 'This reads the name of every patch from the device. The device will step '
  + 'through all 128 memories while it does, and returns to the one it started on. Carry on?';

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

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

const STYLE_ID = 'devices-style';
function ensureStyle() {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = `
    .ws-dev { font-family:Archivo,'Helvetica Neue',Arial,sans-serif;min-height:100vh;box-sizing:border-box;
      background:var(--ground,#0C1211);color:var(--ink,#E8EEEB);padding:34px 48px 40px }
    .ws-dev .mono { font-family:'IBM Plex Mono',ui-monospace,Menlo,Consolas,monospace }
    .ws-dev .lbl { font-family:'IBM Plex Mono',ui-monospace,Menlo,Consolas,monospace;
      letter-spacing:.2em;text-transform:uppercase;color:var(--ink-3,#6A7873);font-size:11px }
    .ws-dev section { max-width:46rem;margin-top:30px }
    .ws-dev .card { background:var(--surface,#131B19);border:1px solid var(--hairline,#1C2523);
      border-radius:5px;padding:16px 20px;margin-top:10px }
    .ws-dev .sub { font-size:13px;color:var(--ink-3,#6A7873);line-height:1.45 }
    .ws-dev .btn { background:var(--raised,#1B2422);color:var(--ink,#E8EEEB);border:1px solid var(--line,#26302E);
      border-radius:4px;padding:7px 14px;font:inherit;font-size:14px;cursor:pointer }
    .ws-dev .btn.primary { background:var(--accent,#E0913F);color:var(--ground,#0C1211);border:none;font-weight:600 }
    .ws-dev .btn.danger { color:var(--warn,#C9805E);border-color:var(--warn,#C9805E);background:var(--warn-tint,#2A1D17) }
    .ws-dev .code { font-size:34px;letter-spacing:.18em;margin:8px 0 }
    .ws-dev .cmd { background:var(--sunken,#0F1614);border:1px solid var(--line,#26302E);border-radius:4px;
      padding:8px 12px;display:inline-block;font-size:14px }
    .ws-dev .dev { padding:14px 0;border-bottom:1px solid var(--hairline,#1C2523) }
    .ws-dev .dev:last-child { border-bottom:none }
    .ws-dev .row { display:flex;align-items:center;gap:12px;flex-wrap:wrap }
    .ws-dev .dot { width:9px;height:9px;border-radius:50%;display:inline-block;background:var(--ink-4,#5B6A64) }
    .ws-dev .dot.on { background:var(--good,#5FA88F) }
    .ws-dev .err { font-size:13px;color:var(--warn,#C9805E);min-height:1em;margin-top:8px }
    .ws-dev a { color:var(--accent,#E0913F);text-decoration:none }
  `;
  document.head.appendChild(style);
}

/** @param {HTMLElement} el */
export function mount(el) {
  ensureStyle();
  const state = { devices: null, pairing: null, cliPairing: null, error: '', progress: {} };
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

  function pairingHtml() {
    const p = state.pairing;
    if (!p) return '';
    const left = countdownLabel(p.expires_at);
    if (left === null) {
      return '<div class="sub" data-pair-expired style="margin-top:12px">That code has expired. Make a new one.</div>';
    }
    return `
      <div style="margin-top:14px">
        <div class="code mono" data-pair-code>${escapeHtml(p.code)}</div>
        <div class="sub" data-pair-countdown>Valid for ${escapeHtml(left)}</div>
        <div class="sub" style="margin:12px 0 6px">On the computer the device is plugged into, run:</div>
        <div class="cmd mono" data-pair-command>${escapeHtml(pairCommand(p.code))}</div>
      </div>`;
  }

  /** The migration card's code and the two commands. A CLI code is single use: the second
   *  command (verify) needs a new one, so the button stays and says so. */
  function cliPairingHtml() {
    const p = state.cliPairing;
    if (!p) return '';
    const left = countdownLabel(p.expires_at);
    if (left === null) {
      return '<div class="sub" data-cli-expired style="margin-top:12px">That code has expired. Make a new one.</div>';
    }
    const cmd = migrateCommands(p.code, globalThis.location.origin);
    return `
      <div style="margin-top:14px">
        <div class="code mono" data-cli-code>${escapeHtml(p.code)}</div>
        <div class="sub" data-cli-countdown>Valid for ${escapeHtml(left)}, and for one use</div>
        <div class="sub" style="margin:12px 0 6px">In PowerShell, from the repo that holds your songs:</div>
        <div class="cmd mono" data-cli-command>${escapeHtml(cmd.import)}</div>
        <div class="sub" style="margin:12px 0 6px">Then make a new code and check that nothing differs:</div>
        <div class="cmd mono" data-cli-verify>${escapeHtml(cmd.verify)}</div>
      </div>`;
  }

  function deviceHtml(d) {
    const progress = state.progress[d.id];
    const canRead = d.online && (d.capabilities || []).includes('patches');
    return `
      <div class="dev" data-device="${escapeHtml(d.id)}">
        <div class="row">
          <span class="dot${d.online ? ' on' : ''}" title="${d.online ? 'Online' : 'Offline'}"></span>
          <div style="flex:1;min-width:0">
            <div style="font-size:16px">${escapeHtml(d.name || d.device_id)}</div>
            <div class="sub">${escapeHtml(d.driver)}${d.agent_label ? ` · ${escapeHtml(d.agent_label)}` : ''} · ${d.online ? 'online' : 'offline'}${
              (d.capabilities || []).length ? ` · ${escapeHtml(d.capabilities.join(', '))}` : ''}</div>
          </div>
          ${canRead ? '<button class="btn" data-read-names>Read names from the device</button>' : ''}
          <button class="btn danger" data-revoke>Revoke</button>
        </div>
        <label class="row" style="margin-top:10px;font-size:14px;cursor:pointer">
          <input type="checkbox" data-pc ${d.send_program_changes ? 'checked' : ''}>
          Send Program Changes
        </label>
        <div class="sub" data-pc-status style="margin-top:4px">${escapeHtml(pcStatus(d))}</div>
        ${progress ? `<div class="sub" data-sync-progress style="margin-top:6px">${escapeHtml(progress)}</div>` : ''}
      </div>`;
  }

  function render() {
    const list = state.devices;
    el.innerHTML = `
      <div class="ws-dev">
        <div style="display:flex;align-items:center;gap:10px">
          <a href="#/" title="Back to the dashboard" style="font-size:20px;line-height:1;padding:2px 6px;color:var(--ink-3,#6A7873)">&#8249;</a>
          <div class="lbl">Settings · Devices</div>
        </div>
        <section>
          <div class="lbl">Pair a device</div>
          <div class="card">
            <div class="sub">Pair the small agent program that runs on the computer your foot controller or
              patch device is plugged into. It gives this page a way to hear the pedal and, if you allow it,
              change patches.</div>
            <div style="margin-top:12px"><button class="btn primary" data-pair>Pair a device</button></div>
            ${pairingHtml()}
          </div>
        </section>
        <section>
          <div class="lbl">Move your local library here</div>
          <div class="card">
            <div class="sub">One-off: upload the songs, setlists and practice history from the old local
              Woodshed on your computer. It only reads your files, and running it twice counts nothing twice.</div>
            <div style="margin-top:12px"><button class="btn primary" data-pair-cli>Make a code for the import</button></div>
            ${cliPairingHtml()}
          </div>
        </section>
        <section>
          <div class="lbl">Your devices</div>
          <div class="card">
            ${list === null ? '<div class="sub">Loading…</div>'
              : list.length === 0 ? '<div class="sub" data-no-devices>No devices paired yet.</div>'
              : list.map(deviceHtml).join('')}
          </div>
          <div class="sub" style="margin-top:12px" data-two-keys>${escapeHtml(TWO_KEYS_NOTE)}</div>
          <div class="err" data-error>${escapeHtml(state.error)}</div>
        </section>
      </div>`;
    wire();
  }

  function wire() {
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
      row.querySelector('[data-revoke]')?.addEventListener('click', () => {
        if (!globalThis.confirm(`Revoke “${(dev && (dev.name || dev.device_id)) || 'this device'}”? Its agent is disconnected and must be paired again.`)) return;
        run(async () => { await del(`/me/devices/${encodeURIComponent(id)}`); });
      });
      row.querySelector('[data-read-names]')?.addEventListener('click', async () => {
        if (!globalThis.confirm(SYNC_WARNING)) return;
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
    clearInterval(tickTimer);
  };
}
