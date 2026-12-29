"""Exercise the actual native decoder and FFT with generated PCM, no music fixtures."""

import json
import math
import random
import shutil
import struct
import subprocess
import sys
import wave
from pathlib import Path

import pytest

pytestmark = pytest.mark.skipif(
    sys.platform != "darwin" or not shutil.which("clang"), reason="Mac SDK required"
)


@pytest.fixture(scope="module")
def helper(tmp_path_factory):
    binary = tmp_path_factory.mktemp("audio") / "spectrum"
    source = Path(__file__).resolve().parents[1] / "tools/mac/build_spectrum.sh"
    subprocess.run(  # noqa: S603 - compile the checked-in helper
        ["/bin/sh", str(source), str(binary)],
        check=True,
    )
    return binary


def pcm(path, rate, data, channels=1, copies=42):
    with wave.open(str(path), "wb") as stream:
        stream.setparams((channels, 2, rate, 0, "NONE", ""))
        stream.writeframes(struct.pack(f"<{len(data)}h", *data) * copies)


def signal(rate, cutoff, rng):
    if not cutoff:
        return [0] * 4096
    if cutoff == rate / 2:
        return [rng.randrange(-20000, 20000) for _ in range(4096)]
    # Bin-centred tones end below a band boundary. No lossy codec is involved.
    edge = round(cutoff * 256 / rate) * 16
    data = [0] * 4096
    for freq in [edge - 7, edge - 23, edge - 39, edge - 55, edge - 71, 100, 150, 250]:
        phase = rng.random() * math.tau
        for i in range(4096):
            data[i] += int(math.sin(math.tau * freq * i / 4096 + phase) * 2900)
    return data


@pytest.mark.parametrize(
    ("rate", "cutoff", "result"),
    [
        (44100, 0, "unknown"),
        (48000, 16000, "limited"),
        (96000, 22050, "upsample"),
        (48000, 24000, "clear"),
    ],
)
def test_screening(helper, tmp_path, rate, cutoff, result):
    path = tmp_path / "sample.wav"
    for seed in range(25):
        pcm(path, rate, signal(rate, cutoff, random.Random(seed)))  # noqa: S311
        report = json.loads(subprocess.check_output([helper, path]))  # noqa: S603
        assert report["result"] == result
        assert report["rate"] == rate and report["totalFrames"] == 83
        assert len(report["image"]) == 83 and report["bands"] == 128
        assert report["reference"] == "peak-band-power" and report["floorDb"] == -100
        image = [bytes.fromhex(col) for col in report["image"]]
        assert all(len(col) == 128 for col in image)
        assert max(map(max, image)) == (255 if cutoff else 0)
        if result in ("limited", "upsample"):
            assert abs(report["hz"] - cutoff) <= rate / 256
            assert report["hits"] == report["frames"]


@pytest.mark.parametrize("rate", [44100, 48000, 88200, 96000, 192000])
def test_antiphase_and_short_audio(helper, tmp_path, rate):
    path = tmp_path / "pair.wav"
    tone = [int(12000 * math.sin(math.tau * 512 * i / 4096)) for i in range(4096)]
    pcm(path, rate, [y for x in tone for y in (x, -x)], 2, 4)
    d = json.loads(subprocess.check_output([helper, path]))  # noqa: S603
    assert d["result"] == "unknown" and d["frames"] == 7
    assert d["seconds"] == pytest.approx(16384 / rate, abs=1e-6)
    assert bytes.fromhex(d["image"][0]).index(255) == 32
    assert d["channels"] == 2


def read(helper, path):
    return json.loads(subprocess.check_output([helper, path]))  # noqa: S603


@pytest.mark.parametrize(
    ("rate", "edge", "source"),
    [(192000, 16000, 0), (192000, 48000, 96000), (96000, 24000, 48000), (48000, 22050, 0)],
)
def test_edge_search_uses_hz(helper, tmp_path, rate, edge, source):
    path = tmp_path / "band.wav"
    stop = round(edge * 4096 / rate)
    # A dense set of bin-aligned components ending at a known frequency.
    freqs = range(stop - 65, stop - 2, 2)
    data = [round(sum(450 * math.sin(math.tau * f * i / 4096) for f in freqs)) for i in range(4096)]
    pcm(path, rate, data)
    d = read(helper, path)
    assert d["result"] == ("upsample" if source else "limited")
    assert d["sourceRate"] == source
    assert abs(d["hz"] - edge) < 400 and d["dropDb"] >= 30 and d["slopeDbPerKHz"] > 0
    assert d["minBand"] * rate / (2 * d["analysisBands"]) < 4300


def test_meter_reference_and_tail(helper, tmp_path):
    path = tmp_path / "tone.wav"
    # One full second does not end on a hop boundary. Meter the tail exactly once.
    tone = [round(16384 * math.sin(math.tau * i / 48)) for i in range(48000)]
    pcm(path, 48000, tone, copies=1)
    d = read(helper, path)
    assert d["schema"] == 3 and d["bits"] == d["occupiedBits"] == 16
    assert d["rms"] == pytest.approx(-9.031, abs=0.01)
    assert d["crest"] == pytest.approx(3.01, abs=0.01)
    assert d["truePeak"] == pytest.approx(-6.02, abs=0.15)
    assert d["lufs"] == pytest.approx(-9.0, abs=0.2)
    assert d["plr"] == pytest.approx(d["truePeak"] - d["lufs"], abs=0.01)
    assert d["lra"] is None and d["clips"] == 0 and d["spikes"] == 0
    assert len(d["wave"]) == len(d["image"])
    tone[-3:] = [32767] * 3
    pcm(path, 48000, tone, copies=1)
    d = read(helper, path)
    assert d["clips"] == 1 and d["railSamples"] == 3 and d["firstClip"] > 0.999
    assert d["wave"][-1][1] > 0.99


def test_levels_spikes_clips_and_silence(helper, tmp_path):
    path = tmp_path / "silence.wav"
    data = [0] * 48000
    pcm(path, 48000, data, copies=1)
    d = read(helper, path)
    assert all(d[k] is None for k in ["lufs", "plr", "crest", "truePeak", "rms", "occupiedBits"])
    data[100] = 32767
    data[201:204] = [-32768] * 3
    pcm(path, 48000, data, copies=1)
    d = read(helper, path)
    assert d["clips"] == 1 and d["spikes"] == 1 and d["railSamples"] == 4


@pytest.mark.parametrize("padding", [True, False])
def test_integer_precision(helper, tmp_path, padding):
    path = tmp_path / "precision.wav"
    with wave.open(str(path), "wb") as stream:
        stream.setparams((2, 3, 96000, 0, "NONE", ""))
        # One unpadded sample in the last channel invalidates whole-file padding.
        stream.writeframes(b"\x00\x01\x20" * 9999 + bytes((0 if padding else 1, 1, 32)))
    d = read(helper, path)
    assert d["bits"] == 24
    assert d["occupiedBits"] == (16 if padding else 24)


def test_dop_abstains(helper, tmp_path):
    path = tmp_path / "markers.wav"
    with wave.open(str(path), "wb") as stream:
        stream.setparams((1, 3, 176400, 0, "NONE", ""))
        stream.writeframes(b"\xaa\x5a\x05\x69\xaa\xfa" * 5000)
    d = read(helper, path)
    assert d["result"] == "unsupported" and d["dop"] and "wave" not in d


def test_unencoded_noise_and_loudness_range(helper, tmp_path):
    path = tmp_path / "varying.wav"
    rng = random.Random(123)  # noqa: S311
    data = [rng.randint(-peak, peak) for peak in [1500, 14000] for _ in range(48000 * 7)]
    pcm(path, 48000, data, copies=1)
    d = read(helper, path)
    assert 12 < d["lra"] < 24
    assert all(d[k]["repeat"] < 2 for k in ("mp3Grid", "kbdGrid", "sineGrid"))
    assert d["blocks"] == 35


def test_native_to_cached_summary_with_repeated_full_scale_runs(helper, tmp_path, monkeypatch):
    from types import SimpleNamespace

    import hap_quality

    monkeypatch.setattr(hap_quality, "HELPER", helper)
    monkeypatch.setattr(hap_quality, "USER_CACHE_DIR", tmp_path)
    path = tmp_path / "limiter.wav"
    data = [
        max(-32768, min(32767, round(75000 * math.sin(i * math.tau / 48)))) for i in range(48000)
    ]
    pcm(path, 48000, data, copies=8)
    source = path.read_bytes()

    class MockFile:
        reads = 0

        def getAttributes(self, *args):
            return SimpleNamespace(file_size=len(source), last_write_time=1)

        def retrieveFileFromOffset(self, share, name, stream, offset, max_length):
            self.reads += 1
            stream.write(source[offset : offset + max_length])

    conn = MockFile()
    job = hap_quality.Job("localhost")
    with job.workspace():
        args = (conn, "HAP_Internal", path.name, len(source))
        row = job.one(*args)
        assert "compressed" in row["dynamics"] and "clipping" in row["dynamics"]
        assert job.one(*args, expected={"rate": 44100})["spec"] == ["rate"]
    assert conn.reads == 1 and not list(job.cache.glob("input-*"))
    opened = hap_quality.Job("localhost")
    assert opened.detail(row["key"])["wave"]
    assert opened.snapshot(category="dynamics")["rows"][0]["name"] == path.name
