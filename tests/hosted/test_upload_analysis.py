"""An upload submits its analysis to `app.state.analysis_queue` (when the app has one) so it
does not wait for a restart's `reenqueue_pending`. The queue here is a recorder: nothing runs."""

from __future__ import annotations

from sqlmodel import Session, select
from test_blobs import fake_probe, post, wav_bytes

from woodshed.hosted.db.models import AudioBlob
from woodshed.hosted.jobs import WAITING


class Recorder:
    def __init__(self) -> None:
        self.calls: list[tuple[str, object, dict]] = []

    def submit(self, key, fn, **kw) -> bool:
        self.calls.append((key, fn, kw))
        return True


def _client(make_client, login):
    client = make_client(probe=fake_probe)
    client.app.state.analysis_queue = Recorder()
    login(client)
    return client, client.app.state.analysis_queue


def test_upload_submits_one_analysis_job_for_the_new_blob(make_client, login, engine) -> None:
    client, queue = _client(make_client, login)
    res = post(client, wav_bytes())
    assert res.status_code == 201, res.text
    with Session(engine) as db:
        sha = db.exec(select(AudioBlob.sha256)).one()
    assert [(k, kw.get("priority")) for k, _, kw in queue.calls] == [
        (f"analysis:{sha}", WAITING)]
    assert callable(queue.calls[0][1])


def test_a_blob_already_analysed_is_not_resubmitted(make_client, login, engine) -> None:
    client, queue = _client(make_client, login)
    post(client, wav_bytes())
    with Session(engine) as db:
        row = db.exec(select(AudioBlob)).one()
        row.analysis_state = "done"
        db.add(row)
        db.commit()
    queue.calls.clear()
    post(client, wav_bytes(), name="again.wav")
    assert queue.calls == []


def test_no_queue_is_fine(make_client, login) -> None:
    client = make_client(probe=fake_probe)  # tests inject an engine: no background queue
    login(client)
    assert not hasattr(client.app.state, "analysis_queue")
    assert post(client, wav_bytes()).status_code == 201


def test_a_full_queue_does_not_fail_the_upload(make_client, login) -> None:
    from woodshed.hosted.jobs import QueueFull

    client, queue = _client(make_client, login)

    def boom(*a, **k):
        raise QueueFull(None)

    queue.submit = boom
    assert post(client, wav_bytes()).status_code == 201


def test_imported_song_with_audio_also_queues_analysis(make_client, login, tmp_path) -> None:
    from migration_fixture import build_repo, wav_probe
    from test_import_api import post_song

    repo = build_repo(tmp_path / "repo")
    client = make_client(probe=wav_probe)
    client.app.state.analysis_queue = queue = Recorder()
    uid, token = login(client, kind="cli")
    res = post_song((client, uid, {"Authorization": f"Bearer {token}"}), repo, "alpha")
    assert res.status_code == 201, res.text
    assert len(queue.calls) == 1
    assert queue.calls[0][0].startswith("analysis:" + res.json()["blob_sha8"])
