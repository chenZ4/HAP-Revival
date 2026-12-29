"""Conservative triage of native measurements. Flags are independent, not a score."""

from __future__ import annotations

from pathlib import Path

# Bump for changes to classification even if the native executable is identical.
POLICY = 1
FILTERS = {"all": 0, "review": 7, "dynamics": 1, "spec": 2, "source": 4, "errors": 8}
GRIDS = ("mp3Grid", "sineGrid", "kbdGrid")
LOSSY = {"mp3", "aac"}


def declared(track):
    """Only compare fields actually reported by HAP for an unambiguous file."""
    if not track:
        return {}
    values = {"rate": track.get("hz"), "bits": track.get("bits"), "codec": track.get("codec")}
    if isinstance(values["codec"], str):
        values["codec"] = values["codec"].lower()
    for key in ("rate", "bits"):
        if isinstance(values[key], str) and values[key].isdigit():
            values[key] = int(values[key])
    return {k: v for k, v in values.items() if v}


def _dynamics(d):
    reasons = []
    if d.get("clips"):
        reasons.append("clipping")
    if d.get("spikes"):
        reasons.append("impulse")
    if (d.get("truePeak") or 0) > 0.1:
        reasons.append("over")
    blocks, plr = d.get("blocks", 0), d.get("plr")
    if blocks >= 10 and plr is not None:
        dense = d["denseBlocks"] >= 0.6 * blocks
        ceiling = d["peakBlocks"] >= 0.5 * blocks or d["clips"] >= 3
        if plr < 6 and dense and ceiling and (d.get("richFrames", 0) >= 32 or d["clips"] >= 3):
            reasons.insert(0, "compressed")
        elif plr < 8 and (dense or ceiling):
            reasons.insert(0, "lowPlr")
    return reasons


def _spec(d, suffix, expected):
    reasons = []
    container = d.get("container")
    codec = d.get("codec")
    actual = container if codec == "pcm" else codec
    named = {"aif": "aiff", "alac": "m4a"}.get(suffix, suffix)
    if (container and container != named) or (suffix == "alac" and codec != "alac"):
        reasons.append("extension")
    if expected.get("codec") and actual and actual != "other" and expected["codec"] != actual:
        reasons.append("codec")
    for field in ("rate", "bits"):
        if expected.get(field) and d.get(field) and expected[field] != d[field]:
            reasons.append(field)
    occupied, depth = d.get("occupiedBits"), d.get("bits")
    if occupied and depth and depth >= 20 and depth - occupied >= 4:
        reasons.append("padding")
    if d.get("sourceRate"):
        reasons.append("resampled")
    return reasons


def _source(d):
    if d.get("codec") in LOSSY:
        return ["lossyCodec"]
    if d.get("result") in ("unknown", "unsupported", "error"):
        return []
    reasons = []
    # An isolated low-pass or occasional spectral gaps cannot establish provenance.
    edge = d.get("result") == "limited"
    rich = d.get("richFrames", 0)
    gaps = rich >= 64 and d["gapFrames"] >= 0.15 * rich
    if edge:
        reasons.append("lowpass" if d["hz"] <= 17000 else "edge")
    if gaps:
        reasons.append("gaps")
    if rich >= 32:
        for key in GRIDS:
            grid = d.get(key)
            if not grid or grid["ratio"] < 2.5 or grid["repeat"] < 2:
                continue
            reasons.append(key)
            # Both interleaved groups peak at the same alignment. Cases closer
            # to the background require additional evidence in a different domain.
            if "transcode" not in reasons and (
                grid["repeat"] >= 5 or (grid["repeat"] >= 3 and (edge or gaps))
            ):
                reasons.insert(0, "transcode")
    return reasons


def classify(report, filename, expected):
    if report.get("dop"):
        return dict(report, dynamics=[], spec=[], source=[], flags=8, expected=expected)
    dynamics = _dynamics(report)
    spec = _spec(report, Path(filename).suffix[1:].lower(), expected)
    source = _source(report)
    flags = (1 if dynamics else 0) | (2 if spec else 0) | (4 if source else 0)
    if report["result"] in ("unsupported", "error", "unknown"):
        flags |= 8
    return dict(report, dynamics=dynamics, spec=spec, source=source, flags=flags, expected=expected)
