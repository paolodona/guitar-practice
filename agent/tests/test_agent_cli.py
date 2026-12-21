"""pair / credentials / allow-pc / status / run's exit codes. No network."""

from __future__ import annotations

import getpass
import json
import os
import stat
import subprocess

import httpx
import pytest
from agent_helpers import scripted_connector
from practice_agent import cli, config, credentials, paths
from practice_agent.errors import AgentError
from practice_agent.pairing import agent_ws_url, normalise_server, redeem

TOKEN = "tok-SECRET-0123456789"


def test_redeem_posts_the_exact_server_shape():
    seen = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["url"], seen["body"] = str(request.url), json.loads(request.content)
        seen["origin"] = request.headers.get("origin")
        return httpx.Response(200, json={"token": TOKEN})

    client = httpx.Client(transport=httpx.MockTransport(handler))
    assert redeem("https://practice.test/", " ABCD-EFGH ", "studio-pc", client=client) == TOKEN
    assert seen["url"] == "https://practice.test/api/v1/auth/pair"
    assert seen["body"] == {"code": "ABCD-EFGH", "kind": "agent", "label": "studio-pc"}
    assert seen["origin"] is None  # a device is not a web page


@pytest.mark.parametrize("status,words", [(401, "wrong"), (429, "too many"), (500, "500")])
def test_redeem_errors_say_what_to_do(status, words):
    client = httpx.Client(transport=httpx.MockTransport(lambda r: httpx.Response(status)))
    with pytest.raises(AgentError, match=words):
        redeem("https://practice.test", "X", "l", client=client)


def test_server_url_rules():
    assert agent_ws_url("practice.test") == "wss://practice.test/api/v1/agent"
    assert agent_ws_url("http://localhost:8000") == "ws://localhost:8000/api/v1/agent"
    with pytest.raises(AgentError, match="plain http"):
        normalise_server("http://practice.test")


def test_pair_saves_credentials_and_never_prints_the_token(monkeypatch, capsys):
    monkeypatch.setattr(cli, "redeem", lambda server, code, label: TOKEN)
    assert cli.main(["pair", "ABCD-EFGH", "--server", "https://practice.test"]) == 0
    out = capsys.readouterr()
    assert TOKEN not in out.out + out.err
    saved = credentials.load()
    assert saved.token == TOKEN and saved.server == "https://practice.test"
    assert TOKEN not in repr(saved)


def test_wrong_code_exits_2_with_one_line(monkeypatch, capsys):
    def boom(*a):
        raise AgentError("that code is wrong")

    monkeypatch.setattr(cli, "redeem", boom)
    assert cli.main(["pair", "X", "--server", "https://practice.test"]) == 2
    assert capsys.readouterr().err.strip() == "practice-agent: that code is wrong"
    assert not paths.credentials_path().exists()


@pytest.mark.skipif(os.name != "nt", reason="ACLs are checked with icacls on Windows only")
def test_credentials_file_acl_is_user_only_windows():
    credentials.save(credentials.Credentials("https://practice.test", TOKEN))
    for target in (paths.credentials_path(), paths.config_dir()):
        out = subprocess.run(["icacls", str(target)], capture_output=True, text=True).stdout
        aces = [ln for ln in out.splitlines() if ":(" in ln]
        assert len(aces) == 1, out
        assert getpass.getuser().lower() in aces[0].lower()
        for broad in ("Everyone", "BUILTIN\\Users", "Authenticated Users", "Administrators"):
            assert broad.lower() not in out.lower()
    assert json.loads(paths.credentials_path().read_text())["token"] == TOKEN


@pytest.mark.skipif(os.name == "nt", reason="mode bits are checked with stat on POSIX only")
def test_credentials_file_mode_is_600_posix():
    credentials.save(credentials.Credentials("https://practice.test", TOKEN))
    assert stat.S_IMODE(paths.credentials_path().stat().st_mode) == 0o600
    assert stat.S_IMODE(paths.config_dir().stat().st_mode) == 0o700


def test_failed_restriction_leaves_no_credentials_behind(monkeypatch):
    from practice_agent.security import SecurityError

    calls = {"n": 0}

    def fail_on_file(path, *, directory=False):
        calls["n"] += 1
        if not directory:
            raise SecurityError("denied")

    monkeypatch.setattr(credentials, "restrict_to_user", fail_on_file)
    if os.name != "nt":  # POSIX path restricts the directory only; force the failure there too
        monkeypatch.setattr(credentials, "restrict_to_user",
                            lambda p, *, directory=False: (_ for _ in ()).throw(SecurityError("x")))
    with pytest.raises(AgentError):
        credentials.save(credentials.Credentials("https://practice.test", TOKEN))
    assert not paths.credentials_path().exists()


def test_allow_pc_defaults_off_and_round_trips(capsys):
    assert config.pc_allowed("gx100") is False
    assert cli.main(["allow-pc", "gx100", "on"]) == 0
    assert config.pc_allowed("gx100") is True and config.pc_allowed("other") is False
    assert cli.main(["allow-pc", "gx100", "off"]) == 0
    assert config.pc_allowed("gx100") is False
    assert cli.main(["allow-pc", "Bad Name", "on"]) == 2


def test_status_without_pairing(capsys):
    assert cli.main(["status"]) == 0
    assert "paired:   no" in capsys.readouterr().out


def test_status_never_prints_the_token(capsys):
    credentials.save(credentials.Credentials("https://practice.test", TOKEN, "pc"))
    cli.main(["status"])
    out = capsys.readouterr()
    assert "paired:   yes, https://practice.test" in out.out and TOKEN not in out.out + out.err


def test_run_without_credentials_exits_2(capsys):
    assert cli.main(["run"]) == 2
    assert "not paired" in capsys.readouterr().err


@pytest.mark.parametrize("code,exit_code,words", [(4001, 3, "update the agent"),
                                                   (4003, 4, "revoked")])
def test_run_stops_with_a_message_on_4001_and_4003(monkeypatch, capsys, code, exit_code, words):
    credentials.save(credentials.Credentials("https://practice.test", TOKEN))
    monkeypatch.setattr(cli, "load_drivers", lambda: [])

    async def script(conn):
        await conn.server_recv()
        conn.server_close(code)

    connector = scripted_connector(script)
    assert cli.cmd_run(None, connector=connector) == exit_code
    out = capsys.readouterr()
    assert words in out.err and TOKEN not in out.out + out.err
    assert len(connector.connects) == 1
    assert paths.credentials_path().exists()  # 4003 deletes nothing
