"""Offline screening policy, cached summaries, interruption and independent flags."""

import sqlite3
import subprocess
import threading

import hap_quality
import hap_screening
import pytest


def report(**overrides):
    base = dict(
        schema=3,
        result="clear",
        container="flac",
        codec="flac",
        rate=44100,
        bits=16,
        richFrames=150,
        gapFrames=1,
        plr=15.2,
        blocks=50,
        denseBlocks=2,
        peakBlocks=0,
        clips=0,
    )
    return dict(base, **overrides)


def screen(**overrides):
    return hap_screening.classify(report(**overrides), "demo.flac", {})


def test_separate_findings():
    d = screen(plr=4.5, denseBlocks=40, peakBlocks=42, clips=5, spikes=1, truePeak=0.9)
    assert d["flags"] == 1
    assert d["dynamics"] == ["compressed", "clipping", "impulse", "over"]
    assert not d["source"] and not d["spec"]
    assert screen(plr=4.5, denseBlocks=45)["dynamics"] == ["lowPlr"]
    assert not screen(plr=4.5, denseBlocks=1)["dynamics"]
    assert (
        "compressed" not in screen(plr=4.5, denseBlocks=45, peakBlocks=40, richFrames=0)["dynamics"]
    )


def test_single_lowpass_or_weak_alignment_does_not_establish_transcoding():
    d = screen(result="limited", hz=16000, gapFrames=36)
    assert d["source"] == ["lowpass", "gaps"]
    assert "transcode" not in screen(mp3Grid=dict(ratio=9, repeat=1))["source"]
    assert "transcode" not in screen(sineGrid=dict(ratio=4, repeat=3))["source"]
    assert "transcode" not in screen(result="unknown", kbdGrid=dict(ratio=8, repeat=7))["source"]
    assert screen(result="upsample", sourceRate=44100, rate=96000)["flags"] == 2


@pytest.mark.parametrize("key", hap_screening.GRIDS)
def test_grid_detection_does_not_depend_on_cutoff(key):
    d = screen(**{key: dict(ratio=7, repeat=5.8)})
    assert d["source"] == ["transcode", key] and d["flags"] == 4
    d = screen(result="limited", hz=15500, **{key: dict(ratio=4, repeat=3.1)})
    assert "transcode" in d["source"]


def test_metadata_precision_and_codec_mismatch():
    expected = hap_screening.declared(dict(codec="ALAC", hz="48000", bits=16))
    d = hap_screening.classify(report(bits=24, occupiedBits=16), "x.wav", expected)
    assert d["spec"] == ["extension", "codec", "rate", "bits", "padding"]
    assert d["flags"] == 2
    aac = hap_screening.classify(
        dict(codec="aac", container="m4a", result="unsupported"), "x.m4a", {}
    )
    assert aac["source"] == ["lossyCodec"] and not aac["spec"]
    assert screen(dop=True)["flags"] == 8
    assert not screen(bits=24, occupiedBits=24)["spec"]


def test_migrate_filter_page_and_plot_eviction(tmp_path, monkeypatch):
    monkeypatch.setattr(hap_quality, "USER_CACHE_DIR", tmp_path)
    monkeypatch.setattr(hap_quality, "PAGE", 1)
    monkeypatch.setattr(hap_quality, "CHARTS", 1)
    job = hap_quality.Job("localhost")
    job.cache.mkdir(parents=True)
    db = sqlite3.connect(job.db)
    db.execute(
        "CREATE TABLE results(path TEXT PRIMARY KEY,id TEXT UNIQUE,"
        "analyzer TEXT,summary TEXT,chart BLOB)"
    )
    db.execute("INSERT INTO results VALUES ('old','a','old','{}',NULL)")
    db.commit()
    db.close()
    for i, row in enumerate(
        [screen(spikes=1, bits=24, occupiedBits=16), screen(spikes=1), screen()]
    ):
        job.record("demo", str(i), dict(row, key=str(i) * 64), ["ff"], [[0, 1, -15]])
    assert job.snapshot()["countsByType"] == dict(
        all=3, review=2, dynamics=2, spec=1, source=0, errors=0
    )
    assert job.snapshot(0, "dynamics")["more"]
    assert job.snapshot(1, "review")["rows"][0]["name"] == "0"
    assert job.detail("0" * 64)["wave"] is None
    assert job.detail("0" * 64)["dynamics"] == ["impulse"]
    assert job.detail("2" * 64)["wave"] == [[0, 1, -15]]
    assert "wave" not in job.snapshot()["rows"][0]
    with pytest.raises(ValueError):
        job.snapshot(0, "bad")


def test_cancel_or_timeout_reaps_native_helper(monkeypatch, tmp_path):
    cancel = threading.Event()
    killed = []

    class Probe:
        def __enter__(self):
            return self

        def __exit__(self, *exc):
            pass

        def poll(self):
            return None

        def communicate(self, timeout=None):
            if timeout:
                cancel.set()
                raise subprocess.TimeoutExpired("helper", timeout)
            return b"", b""

        def kill(self):
            killed.append(True)

    monkeypatch.setattr(hap_quality.subprocess, "Popen", lambda *a, **kw: Probe())
    with pytest.raises(InterruptedError):
        hap_quality.analyze(tmp_path / "test.wav", cancel)
    assert killed == [True]
