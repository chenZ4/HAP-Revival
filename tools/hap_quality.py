"""One read-only, interruptible SMB job per player. No audio in the result cache."""

from __future__ import annotations

import gzip
import hashlib
import json
import re
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
from contextlib import closing, contextmanager, suppress
from functools import lru_cache
from pathlib import Path

import hap_extras
import hap_screening

import hap_fixit
from hap_common import USER_CACHE_DIR, connect_smb, safe_name, write_json

HELPER = Path(__file__).with_name("spectrum")
FORMATS = {".flac", ".wav", ".aiff", ".aif", ".alac", ".m4a"}


SCHEMA = 3
CHARTS = 100
PAGE = 100


@lru_cache(maxsize=4)
def _fingerprint(path, stamp, size):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def analyzer_id():
    if not HELPER.is_file():
        return "missing"
    st = HELPER.stat()
    return f"{SCHEMA}.{hap_screening.POLICY}:" + _fingerprint(HELPER, st.st_mtime_ns, st.st_size)


def analyze(file, cancel=None):
    # Drain stdout while the helper works, including plots larger than a pipe.
    deadline = time.monotonic() + 180
    with subprocess.Popen(  # noqa: S603 - bundled helper, private input
        [str(HELPER), str(file)], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL
    ) as process:
        try:
            while True:
                if cancel and cancel.is_set():
                    raise InterruptedError
                if time.monotonic() >= deadline:
                    raise TimeoutError("Audio analysis")
                try:
                    output, _ = process.communicate(timeout=0.25)
                    break
                except subprocess.TimeoutExpired:
                    continue
        finally:
            if process.poll() is None:
                process.kill()
                process.communicate()
        if process.returncode:
            raise ValueError("Audio decoding failed")
    data = json.loads(output)
    if data.get("schema") != SCHEMA:
        raise ValueError("Incompatible spectrum helper")
    return data


class Job:
    def __init__(self, host):
        self.host = host
        self.lock = threading.Lock()
        self.cancel = threading.Event()
        self.resume = threading.Event()
        self.resume.set()
        name = safe_name(host)
        if name in ("", ".", ".."):
            raise ValueError("Invalid host")
        self.cache = USER_CACHE_DIR / "quality" / name
        self.db = self.cache / "screening.sqlite"
        self.status = {"state": "idle"}
        if self.cache.is_dir():
            with suppress(OSError), self.workspace():
                pass

    @contextmanager
    def workspace(self):
        """One writer per Mac and host. A crash releases the advisory lock."""
        self.cache.mkdir(mode=0o700, parents=True, exist_ok=True)
        with (self.cache / ".scan.lock").open("a") as lock:
            if sys.platform == "darwin":
                import fcntl

                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            for path in self.cache.glob("input-*.tmp.*"):
                if path.suffix.lower() in FORMATS and path.is_file():
                    path.unlink()
            yield

    @contextmanager
    def database(self):
        with closing(sqlite3.connect(self.db)) as db, db:
            db.execute("""CREATE TABLE IF NOT EXISTS results (
                path TEXT PRIMARY KEY, id TEXT UNIQUE, analyzer TEXT,
                summary TEXT NOT NULL, chart BLOB, flags INTEGER NOT NULL DEFAULT 0)""")
            if "flags" not in {r[1] for r in db.execute("PRAGMA table_info(results)")}:
                db.execute("ALTER TABLE results ADD COLUMN flags INTEGER NOT NULL DEFAULT 0")
            db.execute("CREATE INDEX IF NOT EXISTS triage ON results(analyzer, flags)")
            db.execute(
                "CREATE INDEX IF NOT EXISTS charts ON results(analyzer) WHERE chart IS NOT NULL"
            )
            yield db

    def snapshot(self, page=0, category="all"):
        if not 0 <= page <= 100000:
            raise ValueError("Invalid page")
        with self.lock:
            status = dict(self.status)
        mask = hap_screening.FILTERS.get(category)
        if mask is None:
            raise ValueError("Unknown result filter")
        counts = dict.fromkeys(hap_screening.FILTERS, 0)
        rows = []
        if self.db.is_file():
            with self.database() as db:
                analyzer = analyzer_id()
                for flags, count in db.execute(
                    "SELECT flags,count(*) FROM results WHERE analyzer=? GROUP BY flags",
                    (analyzer,),
                ):
                    for label, bits in hap_screening.FILTERS.items():
                        if not bits or flags & bits:
                            counts[label] += count
                for summary, present in db.execute(
                    """SELECT summary, chart IS NOT NULL FROM results
                       WHERE analyzer=? AND (?=0 OR flags & ?)
                       ORDER BY rowid DESC LIMIT ? OFFSET ?""",
                    (analyzer, mask, mask, PAGE + 1, page * PAGE),
                ):
                    rows.append(dict(json.loads(summary), chart=bool(present)))
        return dict(
            status,
            rows=rows[:PAGE][::-1],
            more=len(rows) > PAGE,
            page=page,
            category=category,
            countsByType=counts,
            available=HELPER.is_file(),
        )

    def record(self, folder, name, row, image=None, wave=None):
        summary = json.dumps(dict(row, name=name, folder=folder))
        plots = {"image": image, "wave": wave}
        chart = gzip.compress(json.dumps(plots).encode(), compresslevel=1) if image else None
        with self.database() as db:
            db.execute(
                """INSERT OR REPLACE INTO results(path,id,analyzer,summary,chart,flags)
                   VALUES (?,?,?,?,?,?)""",
                (
                    folder + "/" + name,
                    row.get("key"),
                    analyzer_id(),
                    summary,
                    chart,
                    row.get("flags", 8),
                ),
            )
            if chart:
                db.execute(
                    """UPDATE results SET chart=NULL WHERE rowid IN
                           (SELECT rowid FROM results WHERE chart IS NOT NULL
                            ORDER BY rowid DESC LIMIT -1 OFFSET ?)""",
                    (CHARTS,),
                )

    def clear(self):
        with self.workspace():
            if self.db.is_file():
                with self.database() as db:
                    db.execute("DELETE FROM results")
                    db.commit()
                    db.execute("VACUUM")
            # Only the exact filenames written by the previous cache format.
            for path in self.cache.iterdir():
                if (
                    re.fullmatch(r"[a-f0-9]{64}\.json\.(gz|part)|recent\.json(\.tmp)?", path.name)
                    and path.is_file()
                ):
                    path.unlink()
        self.status = {"state": "idle"}

    def command(self, hap, p):
        op = p["op"]
        with self.lock:
            if self.status.get("phase") == "saving":
                raise ValueError("Saving index")
            if self.status["state"] in ("running", "paused", "stopping"):
                if op == "cancel":
                    self.cancel.set()
                    self.resume.set()
                    self.status["state"] = "stopping"
                elif op in ("pause", "resume") and not self.cancel.is_set():
                    (self.resume.clear if op == "pause" else self.resume.set)()
                    self.status["state"] = "paused" if op == "pause" else "running"
                else:
                    raise ValueError("Busy")
            elif op == "clear-quality":
                self.clear()
            elif op in ("scan", "index"):
                self.cancel.clear()
                self.resume.set()
                self.status = dict(state="running", op=op, done=0, failed=0, total=0)
                threading.Thread(target=self.run, args=(hap, p), daemon=True).start()
            else:
                raise ValueError("No active job")
        return self.snapshot()

    def check(self):
        self.resume.wait()
        if self.cancel.is_set():
            raise InterruptedError

    def run(self, hap, p):
        result = "done"
        try:
            if p["op"] == "index":
                counts = {}

                def stage(phase, share):
                    self.check()
                    with self.lock:
                        if self.cancel.is_set():
                            raise InterruptedError
                        self.status.update(phase=phase, name=share, done=0, total=0)

                def progress(share, done, total, files):
                    self.check()
                    counts[share] = files
                    with self.lock:
                        self.status.update(
                            phase="walking",
                            name=share,
                            done=done,
                            total=total,
                            files=sum(counts.values()),
                        )

                data = hap_fixit.crawl_shares(
                    self.host, progress, stage=stage, checkpoint=self.check
                )
                self.check()
                shares = data["shares"]
                unavailable = data.get("unavailable", [])
                if (
                    data.get("warnings")
                    or not any(shares.values())
                    or "HAP_Internal" in unavailable
                ):
                    raise ValueError("Index incomplete")
                if unavailable:
                    previous = hap_fixit.load_index(self.host) or {}
                    if any(previous.get("shares", {}).get(s) for s in unavailable):
                        raise ValueError("Previously indexed share unavailable")
                stage("saving", "")
                write_json(hap_fixit.index_path(self.host), data, atomic=True)
                with self.lock:
                    self.status.update(
                        files=sum(map(len, shares.values())),
                        counts={k: len(v) for k, v in shares.items()},
                        unavailable=unavailable,
                    )
            else:
                with self.workspace():
                    self.scan(hap, p)
        except InterruptedError:
            result = "cancelled"
        except Exception as exc:
            self.status["error"] = type(exc).__name__
            result = "error"
        finally:
            with self.lock:
                if p["op"] == "index":
                    for key in ("phase", "done", "total", "name"):
                        self.status.pop(key, None)
                self.status["state"] = "cancelled" if self.cancel.is_set() else result

    def scan(self, hap, p):
        cat = hap_extras.catalogue(self.host)
        folder = str(p.get("folder", ""))
        name = p.get("name")
        todo = [
            (k, n, b)
            for k, entries in cat["paths"].items()
            if not folder or k == folder or (not name and k.startswith(folder + "/"))
            for n, b in entries
            if (not name or n == name) and Path(n).suffix.lower() in FORMATS
        ]
        if not todo or not HELPER.is_file():
            raise ValueError("No supported audio")
        if p.get("pilot") and len(todo) > 100:
            todo = [todo[round(i * (len(todo) - 1) / 99)] for i in range(100)]
        self.status["total"] = len(todo)
        self.cache.mkdir(parents=True, exist_ok=True)
        conn, _ = connect_smb(self.host, "hap-quality", timeout=15)
        try:
            for i, (path, filename, size) in enumerate(todo):
                self.check()
                self.status["name"] = filename
                try:
                    track = (
                        hap_extras.match(cat, path, filename)
                        if cat.get("file_counts", {}).get(filename) == 1
                        else None
                    )
                    self.one(
                        conn,
                        path,
                        filename,
                        size,
                        refresh_chart=bool(name),
                        expected=hap_screening.declared(track),
                    )
                except InterruptedError:
                    raise
                except Exception as exc:
                    self.record(path, filename, dict(result="error", error=type(exc).__name__))
                    self.status["failed"] += 1
                with self.lock:
                    self.status["done"] = i + 1
                if self.status["failed"] >= 5 and self.status["failed"] == i + 1:
                    raise OSError("Share unavailable")
                if i + 1 < len(todo):
                    if i % 5 == 0:
                        playing = hap.now_playing().state == "PLAYING"
                    self.cancel.wait(3 if playing else 0.1)
        finally:
            conn.close()

    def one(self, conn, folder, name, size, *, refresh_chart=True, expected=None):
        expected = expected or {}
        share, _, path = folder.partition("/")
        if (
            share not in hap_fixit.SHARES
            or "/" in name
            or any(s in (".", "..") or chr(92) in s for s in (path + "/" + name).split("/"))
        ):
            raise ValueError("Invalid path")
        remote = "/" + "/".join(filter(None, [path, name]))
        before = conn.getAttributes(share, remote)
        if before.file_size != size or not 0 < size <= 2**31:
            raise ValueError("Stale index or file too large")
        key = hashlib.sha256(
            repr((SCHEMA, analyzer_id(), folder, name, size, before.last_write_time)).encode()
        ).hexdigest()
        report = self.detail(key)
        if report and (
            not refresh_chart or report.get("image") or report["result"] == "unsupported"
        ):
            cached = {
                k: v for k, v in report.items() if k not in ("name", "folder", "image", "wave")
            }
            if refresh_chart or report.get("expected") != expected:
                cached = hap_screening.classify(cached, name, expected)
                self.record(folder, name, cached, report.get("image"), report.get("wave"))
            return cached
        with tempfile.NamedTemporaryFile(
            dir=self.cache, prefix="input-", suffix=".tmp" + Path(name).suffix
        ) as stream:
            while stream.tell() < size:
                self.check()
                start = stream.tell()
                conn.retrieveFileFromOffset(
                    share,
                    remote,
                    stream,
                    offset=start,
                    max_length=min(4194304, size - start),
                )
                if stream.tell() <= start:
                    raise OSError("Short read")
            after = conn.getAttributes(share, remote)
            if (after.file_size, after.last_write_time) != (size, before.last_write_time):
                raise ValueError("File changed")
            if stream.tell() != size:
                raise ValueError("Unexpected download length")
            self.check()
            stream.flush()
            report = analyze(Path(stream.name), self.cancel)
            self.check()
        image = report.pop("image", None)
        wave = report.pop("wave", None)
        row = hap_screening.classify(dict(report, key=key), name, expected)
        self.record(folder, name, row, image, wave)
        return row

    def detail(self, key):
        if not re.fullmatch("[a-f0-9]{64}", key):
            raise ValueError("Invalid result")
        if not self.db.is_file():
            return {}
        with self.database() as db:
            row = db.execute(
                "SELECT summary,chart FROM results WHERE id=? AND analyzer=?", (key, analyzer_id())
            ).fetchone()
        if not row:
            return {}
        plots = json.loads(gzip.decompress(row[1])) if row[1] else {"image": None, "wave": None}
        return dict(json.loads(row[0]), **plots)


@lru_cache(maxsize=8)
def job(host):
    return Job(host)
