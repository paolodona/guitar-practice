"""docs/09 task 1.7: static web, the sign-in page, and `GET /auth/me`."""

from __future__ import annotations

from pathlib import Path

WEB = Path(__file__).resolve().parents[2] / "web"


def test_root_without_a_session_redirects_to_sign_in(client) -> None:
    res = client.get("/")
    assert res.status_code == 302
    assert res.headers["location"] == "/signin.html"
    assert res.headers["cache-control"] == "no-store"


def test_root_with_a_session_serves_the_app_shell(client, login) -> None:
    login(client)
    res = client.get("/")
    assert res.status_code == 200
    # bytes, not text: read_text folds CRLF, and a Windows checkout has it
    assert res.content == (WEB / "index.html").read_bytes()
    assert res.headers["content-type"].startswith("text/html")


def test_an_agent_token_cookie_does_not_open_the_shell(client, login) -> None:
    from woodshed.hosted.auth.google import COOKIE_NAME

    _, token = login(client, kind="agent")
    client.cookies.set(COOKIE_NAME, token)
    assert client.get("/").status_code == 302


def test_signin_page_is_public_and_links_to_google_start(client) -> None:
    res = client.get("/signin.html")
    assert res.status_code == 200
    assert "/api/v1/auth/google/start" in res.text
    assert "return_to" in res.text


def test_web_assets_are_served_under_web(client) -> None:
    res = client.get("/web/tokens.css")
    assert res.status_code == 200 and "--accent" in res.text
    assert client.get("/web/api.js").status_code == 200
    assert client.get("/web/nope.js").status_code == 404


def test_static_files_cannot_escape_the_web_dir(client) -> None:
    for path in ("/web/../pyproject.toml", "/web/%2e%2e/pyproject.toml",
                 "/web/..%5cpyproject.toml"):
        assert client.get(path).status_code in (400, 404)


def test_web_dir_is_configurable(make_client, tmp_path) -> None:
    site = tmp_path / "site"
    site.mkdir()
    (site / "index.html").write_text("<p>hi</p>", "utf-8")
    (site / "signin.html").write_text("<p>in</p>", "utf-8")
    c = make_client(web_dir=site)
    assert c.get("/signin.html").text == "<p>in</p>"


# ---- /auth/me ---------------------------------------------------------------------------


def test_me_signed_out(client) -> None:
    res = client.get("/api/v1/auth/me")
    assert res.status_code == 200
    assert res.json() == {"signed_in": False}
    assert res.headers["cache-control"] == "no-store"


def test_me_signed_in(client, login) -> None:
    uid, _ = login(client, "ada@example.com")
    body = client.get("/api/v1/auth/me").json()
    assert body["signed_in"] is True
    mail = "ada@example.com"
    assert body["user"] == {"id": uid, "email": mail, "display_name": mail}
    assert set(body["capabilities"]) == {"devices", "capture", "library_scan", "spotify_import"}
    assert not any(body["capabilities"].values())  # all hidden in v1 (docs/09 section 6.6)
    assert "google_sub" not in str(body)


def test_me_with_a_revoked_or_agent_session_is_signed_out(client, login) -> None:
    from woodshed.hosted.auth.google import COOKIE_NAME

    _, token = login(client, kind="agent")
    client.cookies.set(COOKIE_NAME, token)
    assert client.get("/api/v1/auth/me").json() == {"signed_in": False}


def test_every_json_response_is_no_store(client, login) -> None:
    login(client)
    for path in ("/api/v1/health", "/api/v1/auth/me"):
        assert client.get(path).headers["cache-control"] == "no-store", path
    # a guard's JSON error too
    client.cookies.clear()
    assert client.post("/api/v1/songs").headers["cache-control"] == "no-store"


def test_sign_in_round_trip_lands_on_the_shell(client, google) -> None:
    google.sign_in(client)
    assert client.get("/").status_code == 200
    assert client.get("/api/v1/auth/me").json()["user"]["email"] == "ada@example.com"


# ---- /web is an allow-list, not a directory listing of the repo's web/ ------------------


def test_the_shell_assets_still_load(client) -> None:
    for path in ("/web/app.js", "/web/tokens.css", "/web/screens/practice.js",
                 "/web/vendor/rubberband/rubberband.wasm", "/web/vendor/rubberband/worklet.js",
                 "/web/vendor/fonts/archivo-variable.woff2"):
        assert client.get(path).status_code == 200, path


def test_tests_and_non_asset_files_are_not_served(client) -> None:
    served = [p for p in (WEB / "tests").iterdir() if p.is_file()]
    assert served, "web/tests should exist for this to mean anything"
    for p in served[:3]:
        assert client.get(f"/web/tests/{p.name}").status_code == 404
    for path in ("/web/vendor/README.md", "/web/vendor/fonts/README.md",
                 "/web/vendor/rubberband/build.sh", "/web/vendor/rubberband/upstream-shim.c",
                 "/web/vendor/rubberband/upstream-LICENSE", "/web/tests/",
                 "/web/tests", "/web/screens/tests/x.js"):
        assert client.get(path).status_code == 404, path


def test_the_allow_list_is_by_extension_and_hides_dotfiles(make_client, tmp_path) -> None:
    site = tmp_path / "site"
    (site / "tests").mkdir(parents=True)
    for name in ("a.js", "a.css", "a.html", "a.woff2", "a.wasm", "a.json", "a.svg", "a.png",
                 "a.ico", "a.md", "a.py", "a.map", "noext", ".secret.js", "tests/t.js",
                 "A.JS"):
        (site / name).write_bytes(b"x")
    (site / "index.html").write_text("i", "utf-8")
    (site / "signin.html").write_text("s", "utf-8")
    c = make_client(web_dir=site)
    ok = {"a.js", "a.css", "a.html", "a.woff2", "a.wasm", "a.json", "a.svg", "a.png", "a.ico"}
    for name in ok:
        assert c.get(f"/web/{name}").status_code == 200, name
    for name in ("a.md", "a.py", "a.map", "noext", ".secret.js", "tests/t.js"):
        assert c.get(f"/web/{name}").status_code == 404, name


# ---- every non-GET API route is same-origin-guarded ---------------------------------------


def test_every_state_changing_api_route_refuses_a_foreign_origin(client, login) -> None:
    """Walk the real route table (via the generated OpenAPI paths, which include every router
    with its prefix): each POST/PUT/PATCH/DELETE under /api/ must answer a foreign `Origin`
    with 403 `bad_origin` before doing anything. Exempt: the CLI-bearer import routes (a bearer
    header is not ambient, so there is no CSRF to guard)."""
    import re

    login(client)
    unguarded, checked = [], 0
    for route, ops in client.app.openapi()["paths"].items():
        if not route.startswith("/api/") or route.startswith("/api/v1/import/"):
            continue
        for method in ops:
            if method.upper() in ("GET", "HEAD", "OPTIONS"):
                continue
            checked += 1
            res = client.request(method.upper(), re.sub(r"\{[^}]+\}", "x", route), json={},
                                 headers={"Origin": "https://evil.example"})
            if res.status_code != 403 or res.json().get("error") != "bad_origin":
                unguarded.append((method.upper(), route, res.status_code))
    assert checked > 20 and unguarded == []


def test_favicon_is_a_play_button_and_every_page_links_it(client) -> None:
    # The browser asked for /favicon.ico on every load and got a 404 in the console.
    res = client.get("/web/favicon.svg")
    assert res.status_code == 200
    assert res.headers["content-type"].startswith("image/svg+xml")
    assert "<path" in res.text and "E0913F" in res.text  # the accent-coloured play triangle
    for page in ("/signin.html", "/web/index.html", "/web/join.html"):
        body = client.get(page).text
        assert '<link rel="icon" type="image/svg+xml" href="/web/favicon.svg">' in body, page


def test_app_files_revalidate_on_every_load_so_a_deploy_reaches_open_browsers(client) -> None:
    """Without a Cache-Control of its own, Cloudflare gives /web/* a 4 h browser TTL and a phone
    keeps running the previous deploy's JS. `no-cache` still allows a 304 off the ETag."""
    for path in ("/web/mobile.css", "/web/app.js", "/web/screens/practice.js"):
        res = client.get(path)
        assert res.status_code == 200, path
        assert res.headers["cache-control"] == "no-cache", path
        assert res.headers["etag"], path
    assert client.get("/web/vendor/fonts/archivo-variable.woff2").headers["cache-control"] == (
        "public, max-age=604800"
    )


def test_the_note_recordings_are_served_cached_and_reach_the_image(client) -> None:
    res = client.get("/web/vendor/notes/guitar/40.mp3")
    assert res.status_code == 200
    assert res.headers["cache-control"] == "public, max-age=604800"
    # "**/*.mp3" keeps the owner's recordings out of the image; these are let back in after it
    lines = (WEB.parent / ".dockerignore").read_text("utf-8").split()
    assert lines.index("!web/vendor/notes/**/*.mp3") > lines.index("**/*.mp3")
