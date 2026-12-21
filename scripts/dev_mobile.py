"""Dev-only: serve the hosted app on http://localhost:8765 with fixture songs.

No Google, no real data. Run: uv run python scripts/dev_mobile.py, then set the printed
cookie in DevTools > Application > Cookies.
"""

import sys
import tempfile
import threading
import time
from pathlib import Path

sys.path.insert(0, "tests/hosted")  # run from the repo root
import httpx
import uvicorn
from migration_fixture import build_repo, wav_probe
from sqlmodel import Session

from woodshed import migrate
from woodshed.hosted.app import create_app
from woodshed.hosted.auth.google import open_session
from woodshed.hosted.db.models import User
from woodshed.hosted.db.session import make_engine
from woodshed.hosted.db.session import migrate as dbmigrate
from woodshed.hosted.settings import Settings
from woodshed.migrate import Hosted

tmp = Path(tempfile.mkdtemp())
eng = make_engine(tmp / "practice.db")
dbmigrate(eng)
s = Settings(
    _env_file=None,
    data_dir=tmp,
    google_client_id="x.apps.googleusercontent.com",
    google_client_secret="x",
    public_url="http://localhost:8765",
)
app = create_app(s, engine=eng, probe=wav_probe)
with Session(eng) as db:
    u = User(google_sub="s1", email="p@example.com", display_name="Paolo")
    db.add(u)
    db.flush()
    cli = open_session(db, u.id, kind="cli", days=30)
    br = open_session(db, u.id, kind="browser", days=30)
    db.commit()
srv = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=8765, log_level="warning"))
threading.Thread(target=srv.run, daemon=True).start()
time.sleep(2)
repo = build_repo(tmp / "repo")
with httpx.Client(base_url="http://localhost:8765") as c:
    print(migrate.migrate_local(repo, Hosted(c, cli, "http://localhost:8765")))
print("COOKIE practice_session =", br)
print("READY", flush=True)
while True:
    time.sleep(60)
