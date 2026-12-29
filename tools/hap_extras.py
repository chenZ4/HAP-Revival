"""Player queue operations and local, read-only music views."""

from __future__ import annotations

import json
import re
import threading
from collections import Counter, defaultdict
from contextlib import closing
from functools import lru_cache

import hap_db
import hap_fixit
import hap_library
from hap_client import HAPError
from hap_common import http_open

_queue_lock = threading.Lock()


def play_selection(hap, ids, start):
    """Keep the device's chosen shuffle/repeat modes across play sources."""
    with _queue_lock:
        return hap.play_tracks(ids, start)


def playback_modes(hap):
    return {"shuffle_type": hap.shuffle_type()["type"], "repeat_type": hap.repeat_type()["type"]}


def _get(hap, path):
    url = f"http://{hap.ip}:{hap.port}/sony/contentplayer/v100/{path}"
    try:
        with http_open(url, timeout=hap.timeout) as response:
            return json.load(response)
    except (OSError, ValueError) as exc:
        raise HAPError("Queue unavailable") from exc


def queue(hap):
    meta = _get(hap, "playqueue")["playlist"]
    count = int(meta["number_of_tracks"])
    if not 0 <= count <= 10000:
        raise ValueError("Queue too large")
    rows = []
    while len(rows) < count:
        page = _get(hap, f"playqueue/tracks?offset={len(rows)}&limit=100")["tracks"]
        if not page or len(rows) + len(page) > count:
            raise ValueError("Incomplete queue")
        rows.extend(page)
    np = hap.now_playing()
    pos = int(np.list_index)
    if count and (not 0 <= pos < count or np.uri != f"audio:track?id={rows[pos]['trackid']}"):
        raise ValueError("Queue changed")
    if meta != _get(hap, "playqueue")["playlist"]:
        raise ValueError("Queue changed")
    return dict(
        id=int(meta["playlistid"]),
        version=int(meta["version"]),
        pos=pos,
        shuffle=getattr(np, "shuffle_type", "") in ("track", "album", "folder"),
        shuffle_type=getattr(np, "shuffle_type", "") or "off",
        repeat_type=getattr(np, "repeat_type", "") or "off",
        tracks=[
            dict(
                trackid=int(t["trackid"]),
                name=t.get("name", ""),
                artist=t.get("artist"),
                album=t.get("album"),
                duration=t.get("duration"),
            )
            for t in rows
        ],
    )


def _queue_edit(ids, pos, params):
    """Build a native edit and mirror its expected effect, by position (duplicates are legal)."""
    tid = int(params["track"])
    if tid <= 0:
        raise ValueError("Invalid track")
    op = params["op"]
    if op in ("move", "remove"):
        a = int(params["from"])
        if not pos < a < len(ids) or ids[a] != tid:
            raise ValueError("Queue changed")
        ids.pop(a)
        if op == "remove":
            return f"types=1&trackIds={tid}&positions={a}"
        b = int(params["to"])
        if not pos < b <= len(ids) or a == b:
            raise ValueError("Invalid destination")
        ids.insert(b, tid)
        return f"types=1,0&trackIds=-1,{tid}&positions={a},{b}"
    if op in ("next", "append"):
        kind = 3 if op == "next" else 4
        ids.insert(pos + 1 if kind == 3 else len(ids), tid)
        return f"types={kind}&trackIds={tid}&positions=-1"
    raise ValueError("Unknown queue operation")


def _set_mode(hap, params):
    field, mode = params["field"], params["mode"]
    if (
        field not in ("shuffle_type", "repeat_type")
        or playback_modes(hap)[field] != params["previous"]
    ):
        raise ValueError("Mode changed")
    if field == "shuffle_type" and mode in ("off", "track", "album", "folder"):
        hap.set_shuffle(mode=mode)
    elif field == "repeat_type" and mode in ("off", "one", "all"):
        hap.set_repeat(mode=mode)
    else:
        raise ValueError("Invalid playback mode")
    current = playback_modes(hap)
    if current[field] != mode:
        raise HAPError("Playback mode not confirmed")
    return current


def edit_queue(hap, params):
    with _queue_lock:
        if params["op"] == "mode":
            return _set_mode(hap, params)
        q = queue(hap)
        if any(q[k] != params[k] for k in ("id", "version", "pos")):
            raise ValueError("Queue changed")
        ids = [row["trackid"] for row in q["tracks"]]
        op = params["op"]
        if not ids or q["id"] < 0 or q["version"] < 0:
            raise ValueError("No active queue")
        if op == "jump":
            index = int(params["to"])
            if not 0 <= index < len(ids) or ids[index] != params["track"] or q["shuffle"]:
                raise ValueError("Queue changed")
            hap.play_tracks(ids, index)
            updated = queue(hap)
            if updated["pos"] != index or [r["trackid"] for r in updated["tracks"]] != ids:
                raise HAPError("Queue position not confirmed")
        elif op == "save":
            name = str(params["name"]).strip()
            if not name or len(name) > 120:
                raise ValueError("Invalid name")
            data = "trackIds=" + ",".join(map(str, ids))
            data += "&positions=" + ",".join(map(str, range(len(ids))))
            hap.call(
                "avContent",
                "createPlaylist",
                "1.0",
                [{"name": name}],
                data=data,
                send_client_id=False,
            )
        else:
            if q["shuffle"] and op in ("move", "remove"):
                raise ValueError("Turn off shuffle before reordering")
            data = _queue_edit(ids, q["pos"], params)
            uri = f"audio:list?id={q['id']}&originalVersion={q['version']}"
            hap.call(
                "avContent",
                "updatePlaylist",
                "1.0",
                [{"uri": uri}],
                send_client_id=False,
                data=data,
            )
            updated = queue(hap)
            if updated["id"] != q["id"] or [r["trackid"] for r in updated["tracks"]] != ids:
                raise HAPError("Queue update not confirmed")
        return {"ok": True}


def _stamp(path):
    return path.stat().st_mtime_ns if path.is_file() else 0


def catalogue(host):
    return _catalogue(
        host,
        _stamp(hap_db.cache_path(host)),
        _stamp(hap_library.cache_path(host)),
        _stamp(hap_fixit.index_path(host)),
    )


@lru_cache(maxsize=2)
def _catalogue(host, db_stamp, rest_stamp, index_stamp):
    index = hap_fixit.load_index(host) or {}
    paths = defaultdict(list)
    for share, entries in index.get("shares", {}).items():
        if share in hap_fixit.SHARES:
            for folder, name, size in entries:
                paths[(share + "/" + folder.strip("/")).rstrip("/")].append((name, size))
    tracks = []
    if db_stamp:
        with closing(hap_db._connect(hap_db.cache_path(host), readonly=True)) as db:
            folders = {
                i: (name, ids)
                for i, name, ids in db.execute("SELECT PROP3601, PROP7020, PROP7023 FROM FT0000")
            }
            for row in db.execute("""
                SELECT t.PROP3601,t.PROP7020,t.PROP7007,t.PROP3006,t.PROP10A3,t.PROP2053,
                       a.PROP7020,a.PROP3601,r.PROP7020,c.PROP7020,g.PROP7020,t.PROP6844,
                       t.PROP3047,t.PROP3048,t.PROP10DE,t.PROP304B
                FROM FT0002 t LEFT JOIN FT000A a ON t.PROPB2BB=a.PROP3601
                LEFT JOIN FT5202 r ON t.PROP7052=r.PROP3601
                LEFT JOIN FT6F02 c ON t.PROP706F=c.PROP3601
                LEFT JOIN FT4502 g ON t.PROP7045=g.PROP3601
                ORDER BY t.PROPB2BB,t.PROP10A3,t.PROP2053,t.PROP3601"""):
                (
                    tid,
                    title,
                    file,
                    fid,
                    disc,
                    num,
                    album,
                    aid,
                    artist,
                    composer,
                    genre,
                    year,
                    dur,
                    hz,
                    bits,
                    codec,
                ) = row
                ids = (folders.get(fid, ("", ""))[1] or "").strip("/").split("/")
                folder = "/".join(folders.get(int(i), ("",))[0] or "" for i in ids if i.isdigit())
                tracks.append(
                    dict(
                        trackid=tid,
                        name=title or "",
                        file=file,
                        folder=folder.strip("/"),
                        album=album,
                        aid=aid,
                        artist=artist,
                        composer=composer,
                        genre=genre,
                        year=year,
                        duration=dur,
                        hz=hz,
                        bits=bits,
                        codec=hap_db.CODEC_TYPES.get(codec),
                        disc=disc,
                        num=num,
                    )
                )
    elif rest_stamp:
        for t in (hap_library.load_harvest(host) or {}).get("tracks", []):
            album = t.get("album") or {}
            tracks.append(
                dict(
                    trackid=t["trackid"],
                    name=t.get("name") or "",
                    folder="",
                    file=t.get("filename"),
                    album=album.get("name"),
                    aid=album.get("albumid"),
                    artist=(t.get("artist") or {}).get("name"),
                    duration=t.get("duration"),
                    genre=(t.get("genre") or {}).get("name"),
                    composer="",
                    hz=(t.get("codec") or {}).get("sample_rate"),
                    bits=(t.get("codec") or {}).get("bit_width"),
                    codec=(t.get("codec") or {}).get("codec_type"),
                )
            )
    names = defaultdict(list)
    for t in tracks:
        names[t["file"]].append(t)
    file_counts = Counter(n for entries in paths.values() for n, _ in entries)
    return dict(
        paths=paths,
        names=names,
        tracks=tracks,
        file_counts=file_counts,
        warnings=index.get("warnings", []),
        indexed=index.get("indexed_at"),
    )


def match(cat, folder, name):
    candidates = cat["names"].get(name, [])
    exact = [t for t in candidates if t["folder"] and folder.endswith("/" + t["folder"])]
    if len(exact) == 1:
        return exact[0]
    if len(candidates) == 1 and not candidates[0]["folder"] and cat["file_counts"][name] == 1:
        return candidates[0]
    return None


def browse(cat, folder):
    prefix = folder.rstrip("/") + "/" if folder else ""
    dirs = {k[len(prefix) :].split("/")[0] for k in cat["paths"] if k.startswith(prefix)}
    files = []
    for name, size in sorted(cat["paths"].get(folder, [])):
        t = match(cat, folder, name) or {}
        files.append(dict(name=name, size=size, trackid=t.get("trackid")))
    return dict(
        dirs=sorted(d for d in dirs if d),
        files=files,
        indexed=cat["indexed"],
        warnings=cat["warnings"],
    )


def classical(tracks, query):
    groups = defaultdict(list)
    query = query.strip()[:160]
    genre = re.compile(r"classic|symphon|concerto|sonata|古典|交响|奏鸣|协奏|BWV|op\.\s*\d", re.I)
    for t in tracks:
        title = t["name"]
        composer = t.get("composer") or ""
        text = " ".join(
            str(t.get(k) or "") for k in ("genre", "name", "album", "artist", "composer", "year")
        )
        if query:
            if not all(word.lower() in text.lower() for word in query.split()):
                continue
        elif not genre.search(text):
            continue
        work = re.split(r"[:：]|\s[-–—]\s(?=[IVX0-9]+\.)", title, maxsplit=1)[0].strip()
        work = work or t.get("album") or title
        number = re.search(r"\b(BWV|Op|K|RV|D)\.?\s*(\d+(?:/\d+)?)", work, re.I)
        identity = (number[1].upper(), number[2]) if number and composer else work.casefold()
        key = (composer, identity, None if composer else t["aid"])
        if not groups[key]:
            groups[key] = {"work": work, "composer": composer, "tracks": []}
        groups[key]["tracks"].append(t)
    return list(groups.values())


def summary(cat):
    groups = defaultdict(list)
    for t in cat["tracks"]:
        if t["aid"] and t["name"] and t["duration"]:
            groups[(t["aid"], t["name"], t["duration"])].append(t)
    return dict(
        tracks=len(cat["tracks"]),
        folders=len(cat["paths"]),
        albums=len({t["aid"] for t in cat["tracks"] if t["aid"]}),
        duplicates=[g for g in groups.values() if len(g) > 1],
    )
