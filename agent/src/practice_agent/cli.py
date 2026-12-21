"""practice-agent: pair, run, allow-pc, status (docs/09 section 6, task 5.3).

The token is never printed or logged. A message that says what to do next, one line, exit 2
for an expected failure (the `WoodshedError` convention); 3 = update the agent, 4 = revoked."""

from __future__ import annotations

import argparse
import asyncio
import sys
from collections.abc import Sequence

from . import __version__, config, credentials, paths, session
from .drivers.registry import load_drivers
from .errors import AgentError
from .handler import Devices
from .pairing import agent_ws_url, default_label, normalise_server, redeem
from .transport import websocket_connector

EXIT_UPDATE, EXIT_REVOKED = 3, 4


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="practice-agent", description=__doc__.splitlines()[0])
    p.add_argument("--version", action="version", version=__version__)
    sub = p.add_subparsers(dest="cmd", required=True)
    pair = sub.add_parser("pair", help="pair this PC with a server using a code from Settings")
    pair.add_argument("code")
    pair.add_argument("--server", required=True, help="e.g. https://practice.example.com")
    pair.add_argument("--label", default=None, help="name shown in Settings (default: PC name)")
    sub.add_parser("run", help="connect to the server and serve devices until stopped")
    allow = sub.add_parser("allow-pc", help="local Program Change toggle (default off)")
    allow.add_argument("driver")
    allow.add_argument("state", choices=["on", "off"])
    sub.add_parser("status", help="show pairing, local toggles and discovered drivers")
    return p


def cmd_pair(args) -> int:
    server = normalise_server(args.server)
    token = redeem(server, args.code, args.label or default_label())
    credentials.save(credentials.Credentials(server=server, token=token,
                                             label=args.label or default_label()))
    print(f"Paired with {server}. Credentials saved to {paths.credentials_path()}")
    return 0


def cmd_allow_pc(args) -> int:
    config.set_pc_allowed(args.driver, args.state == "on")
    print(f"Program Change for driver {args.driver!r}: {args.state.upper()}")
    return 0


def cmd_status(args) -> int:
    try:
        creds = credentials.load()
        print(f"paired:   yes, {creds.server}  (label: {creds.label or '-'})")
    except AgentError:
        print("paired:   no  (run `practice-agent pair <CODE> --server <URL>`)")
    toggles = config.all_pc_settings()
    drivers = load_drivers()
    print(f"drivers:  {', '.join(f'{d.name} {d.version}' for d in drivers) or 'none installed'}")
    for d in drivers:
        print(f"  {d.name}: program changes {'ON' if toggles.get(d.name) else 'off'} locally")
    return 0


def cmd_run(args, connector=websocket_connector) -> int:
    creds = credentials.load()
    url = agent_ws_url(creds.server)

    async def main() -> session.Stop | None:
        devices = Devices(load_drivers())
        devices.open_all()
        print(f"practice-agent {__version__}: connecting to {url}", file=sys.stderr)
        try:
            return await session.run_forever(devices, url, creds.token, connector)
        finally:
            devices.close_all()

    try:
        stop = asyncio.run(main())
    except KeyboardInterrupt:
        return 0
    if stop is None:
        return 0
    print(session.STOP_MESSAGES[stop], file=sys.stderr)
    return EXIT_UPDATE if stop is session.Stop.UPDATE_AGENT else EXIT_REVOKED


def main(argv: Sequence[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    handler = {"pair": cmd_pair, "run": cmd_run, "allow-pc": cmd_allow_pc,
               "status": cmd_status}[args.cmd]
    try:
        return handler(args)
    except AgentError as exc:
        print(f"practice-agent: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
