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

**gx100 driver: not written here (task 5.4).** It belongs with the `gx100` repo's protocol
(`[lab]` extra, Q14) and the owner's decision; it must send a bare Program Change 0-127 only,
restore the starting patch after `sync_patches`, and never select a patch unless the agent's
local toggle passed. Until a driver is installed, `run` connects with no devices.
