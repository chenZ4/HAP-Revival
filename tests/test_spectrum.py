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
    source = Path(__file__).resolve().parents[1] / "tools/mac/spectrum.c"
    subprocess.run(  # noqa: S603 - compile the checked-in helper
        [
            shutil.which("clang"),
            "-O2",
            str(source),
            "-framework",
            "AudioToolbox",
            "-framework",
            "Accelerate",
            "-framework",
            "CoreFoundation",
            "-o",
            str(binary),
        ],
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
