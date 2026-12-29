"""Read-only music browser, versioned results and interrupted SMB reads."""

from types import SimpleNamespace

import hap_extras
import hap_quality
import pytest


def test_same_name_files_need_an_unambiguous_folder():
    rows = [{"folder": "A", "trackid": 1}, {"folder": "B", "trackid": 2}]
    cat = dict(names={"x.flac": rows}, file_counts={"x.flac": 2})
    assert hap_extras.match(cat, "HAP_Internal/A", "x.flac") == rows[0]
    assert hap_extras.match(cat, "HAP_Internal/C", "x.flac") is None
    cat["names"]["x.flac"] = [{"folder": "", "trackid": 1}]
    assert hap_extras.match(cat, "HAP_Internal/B", "x.flac") is None


def test_works_recordings_and_unknown_tags():
    rows = [
        dict(name=f"Symphony No. 5 Op. 67: {i}", composer="Beethoven", aid=a, disc=i)
        for a in [1, 2, 3]
        for i in [1, 2]
    ]
    rows += [dict(rows[0], composer="", aid=4), dict(rows[0], composer="", aid=5)]
    works = hap_extras.classical(rows, "")
    assert len(works) == 3
    assert [r["disc"] for r in works[0]["tracks"]] == [1, 2] * 3
    assert len(hap_extras.classical(rows, "Beethoven 67")) == 1


class Share:
    stamp = 1
    calls = 0

    def getAttributes(self, share, remote):
        return SimpleNamespace(file_size=4, last_write_time=self.stamp)

    def retrieveFileFromOffset(self, share, remote, stream, **kwargs):
        self.calls += 1
        stream.write(b"data")


def test_job_reuses_only_unchanged_results(tmp_path, monkeypatch):
    monkeypatch.setattr(hap_quality, "USER_CACHE_DIR", tmp_path)
    monkeypatch.setattr(
        hap_quality, "analyze", lambda file, cancel: dict(image=["ff"], result="unknown")
    )
    job = hap_quality.Job("localhost")
    job.cache.mkdir(parents=True)
    share = Share()
    args = (share, "HAP_Internal/example", "demo.wav", 4)
    row = job.one(*args)
    assert job.detail(row["key"])["image"] == ["ff"]
    assert job.one(*args) == row and share.calls == 1
    share.stamp = 2
    assert job.one(*args) != row and share.calls == 2
    with pytest.raises(ValueError):
        job.one(share, "HAP_Internal/../example", "demo.wav", 4)


def test_cancel_does_not_cache_partial_audio(tmp_path, monkeypatch):
    monkeypatch.setattr(hap_quality, "USER_CACHE_DIR", tmp_path)
    job = hap_quality.Job("localhost")
    job.cache.mkdir(parents=True)
    share = Share()

    def interrupt(*args, **kwargs):
        args[2].write(b"da")
        job.cancel.set()

    monkeypatch.setattr(share, "retrieveFileFromOffset", interrupt)
    with pytest.raises(InterruptedError):
        job.one(share, "HAP_Internal/example", "demo.wav", 4)
    assert not list(job.cache.iterdir())


def test_pause_resume_cancel_and_repeated_submissions(tmp_path, monkeypatch):
    import threading

    monkeypatch.setattr(hap_quality, "USER_CACHE_DIR", tmp_path)
    job = hap_quality.Job("localhost")
    started = threading.Event()
    stopped = threading.Event()

    def fake_scan(hap, params):
        started.set()
        assert job.cancel.wait(5)
        try:
            job.check()
        finally:
            stopped.set()

    monkeypatch.setattr(job, "scan", fake_scan)
    job.command(None, {"op": "scan"})
    try:
        assert started.wait(5)
        for _ in range(100):
            with pytest.raises(ValueError, match="Busy"):
                job.command(None, {"op": "scan"})
        assert job.command(None, {"op": "pause"})["state"] == "paused"
        assert not job.resume.is_set()
        assert job.command(None, {"op": "resume"})["state"] == "running"
        assert job.resume.is_set()
        job.command(None, {"op": "pause"})
    finally:
        job.command(None, {"op": "cancel"})
    assert stopped.wait(5)
    assert job.resume.is_set()


def test_file_replaced_mid_read_is_not_analyzed(tmp_path, monkeypatch):
    monkeypatch.setattr(hap_quality, "USER_CACHE_DIR", tmp_path)
    job = hap_quality.Job("localhost")
    job.cache.mkdir(parents=True)
    share = Share()
    original = share.retrieveFileFromOffset

    def replace(*args, **kwargs):
        original(*args, **kwargs)
        share.stamp += 1

    monkeypatch.setattr(share, "retrieveFileFromOffset", replace)
    with pytest.raises(ValueError, match="File changed"):
        job.one(share, "HAP_Internal/example", "demo.wav", 4)
    assert not list(job.cache.iterdir())


def test_index_transitions_from_37_to_external_then_saved(tmp_path, monkeypatch):
    import hap_fixit

    monkeypatch.setattr(hap_fixit, "USER_CACHE_DIR", tmp_path)
    monkeypatch.setattr(hap_quality, "USER_CACHE_DIR", tmp_path)
    job = hap_quality.Job("localhost")
    job.status = dict(state="running", op="index")
    phases = []

    class Connection:
        def listPath(self, share, path):
            phases.append(job.snapshot())
            if share == "HAP_External":
                raise OSError("No USB")
            if path == "/":
                return [SimpleNamespace(filename=str(i), isDirectory=True) for i in range(37)]
            return [SimpleNamespace(filename="x.flac", isDirectory=False, file_size=42)]

        def close(self):
            phases.append(job.snapshot())

    monkeypatch.setattr(hap_fixit, "connect_smb", lambda *a, **kw: (Connection(), 445))
    job.run(None, {"op": "index"})
    assert any(p.get("done") == p.get("total") == 37 for p in phases)
    assert phases[-1]["name"] == "HAP_External" and phases[-1]["total"] == 0
    assert phases[-1]["phase"] == "listing"
    saved = job.snapshot()
    assert saved["state"] == "done" and saved["files"] == 37
    assert saved["counts"] == {"HAP_Internal": 37, "HAP_External": 0}
    assert saved["unavailable"] == ["HAP_External"]
    assert not {"done", "total", "name", "phase"}.intersection(saved)
    assert len(hap_fixit.load_index(job.host)["shares"]["HAP_Internal"]) == 37


@pytest.mark.parametrize("cancel", [True, False])
def test_index_interrupt_or_missing_previous_drive_retains_old_copy(tmp_path, monkeypatch, cancel):
    import hap_fixit

    monkeypatch.setattr(hap_fixit, "USER_CACHE_DIR", tmp_path)
    monkeypatch.setattr(hap_quality, "USER_CACHE_DIR", tmp_path)
    job = hap_quality.Job("localhost")
    old = {"host": job.host, "shares": {"HAP_External": [["/A", "old.wav", 5]]}}
    hap_fixit.save_index(old)

    def crawl(host, progress, *, stage, checkpoint):
        progress("HAP_Internal", 37, 37, 12345)
        if cancel:
            job.cancel.set()
        stage("connecting", "HAP_External")
        return dict(shares={"HAP_Internal": [["/B", "new.wav", 4]]}, unavailable=["HAP_External"])

    monkeypatch.setattr(hap_fixit, "crawl_shares", crawl)
    job.run(None, {"op": "index"})
    assert job.snapshot()["state"] == ("cancelled" if cancel else "error")
    assert hap_fixit.load_index(job.host) == old


def test_quality_history_chart_limit_version_and_clear(tmp_path, monkeypatch):
    monkeypatch.setattr(hap_quality, "USER_CACHE_DIR", tmp_path)
    monkeypatch.setattr(hap_quality, "CHARTS", 1)
    monkeypatch.setattr(hap_quality, "PAGE", 1)
    monkeypatch.setattr(hap_quality, "analyzer_id", lambda: "version1")
    monkeypatch.setattr(
        hap_quality, "analyze", lambda file, cancel: dict(image=["ff"], result="unknown")
    )
    job = hap_quality.Job("localhost")
    job.cache.mkdir(parents=True)
    share = Share()
    first = job.one(share, "HAP_Internal", "a.wav", 4)
    second = job.one(share, "HAP_Internal", "b.wav", 4)
    assert job.detail(first["key"])["image"] is None
    assert job.detail(second["key"])["image"] == ["ff"]
    reopened = hap_quality.Job("localhost")
    assert reopened.snapshot()["more"]
    assert reopened.snapshot(1)["rows"][0]["name"] == "a.wav"
    reopened.one(share, "HAP_Internal", "a.wav", 4, refresh_chart=False)
    assert share.calls == 2
    reopened.one(share, "HAP_Internal", "a.wav", 4)
    assert share.calls == 3
    monkeypatch.setattr(hap_quality, "analyzer_id", lambda: "version2")
    assert not reopened.snapshot()["rows"]
    assert not reopened.detail(first["key"])
    assert reopened.one(share, "HAP_Internal", "a.wav", 4)["key"] != first["key"]
    legacy = job.cache / ("0" * 64 + ".json.gz")
    legacy.touch()
    other = job.cache / "keep.json.gz"
    other.touch()
    reopened.status["state"] = "paused"
    with pytest.raises(ValueError, match="Busy"):
        reopened.command(None, {"op": "clear-quality"})
    assert legacy.exists()
    reopened.status["state"] = "idle"
    assert not reopened.command(None, {"op": "clear-quality"})["rows"]
    assert not legacy.exists() and other.exists()


@pytest.mark.skipif(hap_quality.sys.platform != "darwin", reason="Mac helper workspace")
def test_quality_crash_cleanup_skips_other_writers(tmp_path, monkeypatch):
    monkeypatch.setattr(hap_quality, "USER_CACHE_DIR", tmp_path)
    job = hap_quality.Job("localhost")
    with job.workspace():
        orphan = job.cache / "input-12345.tmp.wav"
        orphan.touch()
        unrelated = job.cache / "keep.wav"
        unrelated.touch()
        other = hap_quality.Job("localhost")
        with pytest.raises(BlockingIOError):
            other.clear()
        assert orphan.exists()
    hap_quality.Job("localhost")
    assert not orphan.exists() and unrelated.exists()
