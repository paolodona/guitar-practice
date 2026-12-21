# practice-agent

The local device agent for the hosted practice server (docs/09 section 6, task 5.3).

```powershell
practice-agent pair ABCD-EFGH --server https://practice.example.com   # code from Settings -> Devices
practice-agent allow-pc gx100 on      # local Program Change key (default OFF); `off` to revoke
practice-agent run                    # outbound websocket; reconnects 1 s .. 60 s with jitter
practice-agent status
```

Files: `%APPDATA%\practice-agent\credentials.json` (user-only ACL; the token is never printed)
and `config.json` (`allow_pc` per driver). `PRACTICE_AGENT_HOME` overrides the directory.
Exit codes: 2 = expected error, 3 = server needs a newer agent (close 4001), 4 = credentials
revoked (close 4003; nothing is deleted).

## Drivers

Discovered through the entry-point group `practice_agent.drivers`; the contract is
`drivers/base.py` (`Driver`, `Device`, `InputEvent`) and `drivers/fake.py` is the reference.
A driver package declares:

```toml
[project.entry-points."practice_agent.drivers"]
gx100 = "package.module:Gx100Driver"
```

### gx100 driver (`drivers/gx100.py`)

Optional extra `[gx100]` (mido, python-rtmidi) plus the sibling `gx100` repo's light core
(`gx100lab.device`; its heavy stack is that repo's `lab` extra and is not needed). Install both
into the agent's environment from the guitar-practice checkout (PowerShell):

```powershell
uv pip install -e ".\agent[gx100]"
uv pip install -e C:\Users\paolo\prj\gx100      # the path to your gx100 checkout; core deps only
```

Without them the agent starts anyway and prints one line naming the fix; `run` then has no GX-100
device. Behaviour (docs/05-foot-control.md, all hardware-verified):

- `select_patch` sends a **bare Program Change 0-127** and nothing else; `U33-1` and above, and
  P-bank presets, are refused. CC#0 / CC#32 (Bank Select) are never sent: a CC pair wedged the
  pedal. It runs only when the agent's local toggle is on (`practice-agent allow-pc gx100 on`).
- Port choice is by name: the playing port (`GX-100`) is preferred over `GX-100 DAW CTRL`, and
  the chosen ports are logged (`practice_agent.gx100`).
- `list_patches` reads `gx100-patches.json` in the agent directory and never touches the pedal.
- `sync_patches` is the slow explicit read: it steps the pedal through all 128 memories over
  SysEx and **always** restores the patch it started on, even when a read fails. The cache is
  replaced only by a complete sync.
- Footswitch messages (CC, PC, note-on) are emitted raw as `InputEvent`s; MIDI channel 0 is used
  for Program Changes (`Gx100Driver(channel=...)`; the pedal's RX channel must match).
