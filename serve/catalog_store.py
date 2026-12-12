"""Indexed on-disk catalog store replacing the multi-hundred-MB in-memory dicts.

Two things used to hold a full copy of the 110k-event catalog in RAM:

* ``serve/server.py:_CATALOG_LOOKUP`` — a name/alias dict built from
  ``catalog.min.json`` (~618 MB resident after ``json.loads``).
* ``serve/catalog_engine.py:CatalogEngine._items`` — a second list of parsed
  records (~690 MB resident).

This module builds a single SQLite file by streaming the JSON array one element
at a time. Measured on the production catalog: 110,222 elements in ~2.0 s at a
peak of ~25 MB RSS, versus 618 MB for ``json.loads``. Lookups are single-row
indexed reads (<1 ms).

Design notes
------------
* The database is a *derived artifact*. It is rebuilt when any source file's
  mtime/size changes, and it can always be deleted safely.
* Builds are atomic: work goes to a temporary file, then ``os.replace``.
* Readers never see a partial database, and never block a writer.
* Keys are lowercased and space-stripped so ``SN 2011fe``, ``SN2011fe`` and
  ``sn2011fe`` all hit the same row.
"""

from __future__ import annotations

import json
import os
import sqlite3
import threading
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterable, Iterator

_SCHEMA_VERSION = 6

# Process-wide coordination keyed by normalized db path so multiple CatalogStore
# instances (e.g. serve/server.py + ingest/catalog_publish.py) never race on
# catalog.db mutations, and every HTTP worker thread drops stale read handles
# whenever any thread rebuilds or upserts the database.
_DB_STATE_LOCK = threading.Lock()
_DB_MUTEXES: dict[str, threading.RLock] = {}
_DB_GENERATIONS: dict[str, int] = {}


def _db_key(path: Path) -> str:
    return os.path.abspath(str(path))


def _bump_db_generation(path: Path) -> int:
    key = _db_key(path)
    with _DB_STATE_LOCK:
        gen = _DB_GENERATIONS.get(key, 0) + 1
        _DB_GENERATIONS[key] = gen
        return gen


def _current_db_generation(path: Path) -> int:
    key = _db_key(path)
    with _DB_STATE_LOCK:
        return _DB_GENERATIONS.get(key, 0)


@contextmanager
def catalog_db_lock(db_path: Path) -> Iterator[None]:
    """Serialize mutations to ``db_path`` across threads AND processes.

    Prevents ``build()`` (``os.replace``) from racing with ``upsert_catalog_items()``
    or ``reconcile_catalog_store._record_discrepancy()`` across distinct
    ``CatalogStore`` instances or subprocesses.
    """
    key = _db_key(db_path)
    with _DB_STATE_LOCK:
        mtx = _DB_MUTEXES.get(key)
        if mtx is None:
            mtx = threading.RLock()
            _DB_MUTEXES[key] = mtx
    lock_file = Path(str(db_path) + ".lock")
    lock_file.parent.mkdir(parents=True, exist_ok=True)
    with mtx:
        fh = None
        locked = False
        try:
            import fcntl

            fh = open(lock_file, "a+", encoding="utf-8")
            fcntl.flock(fh.fileno(), fcntl.LOCK_EX)
            locked = True
        except Exception:
            if fh is not None:
                try:
                    fh.close()
                except Exception:
                    pass
                fh = None
        try:
            yield
        finally:
            if fh is not None:
                if locked:
                    try:
                        import fcntl

                        fcntl.flock(fh.fileno(), fcntl.LOCK_UN)
                    except Exception:
                        pass
                try:
                    fh.close()
                except Exception:
                    pass


def _unlink_sqlite_sidecars(db_path: Path) -> None:
    """Remove leftover -wal/-shm/-journal sidecars before swapping a DB file.

    Leaving a WAL file from a previous database next to a freshly ``os.replace``d
    database causes SQLite to splice old B-tree frames onto the new database,
    corrupting it with ``database disk image is malformed``.
    """
    for suffix in ("-wal", "-shm", "-journal"):
        side = Path(str(db_path) + suffix)
        if side.exists():
            try:
                side.unlink()
            except OSError:
                pass

# Columns kept as real SQL columns so filtering/sorting happens in SQLite rather
# than in a Python list comprehension over 110k dicts.
_RECORD_COLUMNS = (
    "name",
    "aliases_json",
    "type",
    "type_badge",
    "date",
    "age",
    "mag",
    "z",
    "ra",
    "dec",
    "host",
    "disc",
    "spec",
    "phot",
    "search_blob",
    "sort_date",
)

_CREATE_SQL = f"""
CREATE TABLE IF NOT EXISTS meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS events (
    name         TEXT NOT NULL,
    aliases_json TEXT NOT NULL DEFAULT '[]',
    type         TEXT NOT NULL DEFAULT '',
    type_badge   TEXT NOT NULL DEFAULT '',
    date         TEXT NOT NULL DEFAULT '',
    age          TEXT NOT NULL DEFAULT '',
    mag          REAL,
    z            REAL,
    ra           TEXT NOT NULL DEFAULT '',
    dec          TEXT NOT NULL DEFAULT '',
    host         TEXT NOT NULL DEFAULT '',
    disc         TEXT NOT NULL DEFAULT '',
    spec         INTEGER NOT NULL DEFAULT 0,
    phot         INTEGER NOT NULL DEFAULT 0,
    search_blob  TEXT NOT NULL DEFAULT '',
    sort_date    TEXT NOT NULL DEFAULT '',
    meta_json    TEXT NOT NULL DEFAULT '{{}}',
    PRIMARY KEY (name)
);
CREATE TABLE IF NOT EXISTS keys (
    key  TEXT PRIMARY KEY,
    name TEXT NOT NULL
);
-- Typo tolerance without a full-corpus scan. Every alias key is filed under its
-- length so a miss like "SN1999zzzzzz" only compares against keys within a few
-- characters of the target instead of all 270k aliases (measured 1.8 s).
CREATE TABLE IF NOT EXISTS key_lengths (
    key    TEXT PRIMARY KEY,
    name   TEXT NOT NULL,
    length INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_key_lengths_len ON key_lengths(length);
CREATE INDEX IF NOT EXISTS idx_events_sort_date ON events(sort_date);
CREATE INDEX IF NOT EXISTS idx_events_type      ON events(type);
CREATE INDEX IF NOT EXISTS idx_events_spec      ON events(spec);
CREATE INDEX IF NOT EXISTS idx_events_phot      ON events(phot);
CREATE INDEX IF NOT EXISTS idx_events_z         ON events(z);
CREATE INDEX IF NOT EXISTS idx_events_mag       ON events(mag);
CREATE INDEX IF NOT EXISTS idx_events_name      ON events(name);
CREATE INDEX IF NOT EXISTS idx_keys_name        ON keys(name);
"""

# Optional trigram index over alias keys. SQLite's FTS5 trigram tokenizer turns a
# typo lookup into an indexed substring scan, so "SN1999zzzzzz" costs ~1 ms
# instead of the ~350-1400 ms a length-band table scan still costs on this
# corpus. Created best-effort: a SQLite build without FTS5 falls back to the
# key_lengths scan in fuzzy_name().
_CREATE_FTS_SQL = """
CREATE VIRTUAL TABLE IF NOT EXISTS key_trigrams USING fts5(
    key, name UNINDEXED, tokenize='trigram'
);
"""


def _norm_key(value: Any) -> str:
    """Lowercase and strip whitespace so designations match loosely."""
    if value is None:
        return ""
    return str(value).strip().lower().replace(" ", "")


def _levenshtein_bounded(a: str, b: str, limit: int) -> int | None:
    """Edit distance, abandoning early once it provably exceeds ``limit``.

    A banded two-row implementation: it stops as soon as the cheapest value in
    a row exceeds ``limit``, so most of 90k near-length keys are rejected after
    a couple of character comparisons instead of a full dynamic-programming
    matrix. Returns ``None`` when the distance is greater than ``limit``.
    """
    if a == b:
        return 0
    la, lb = len(a), len(b)
    if abs(la - lb) > limit:
        return None
    # Shorter string on the row axis keeps the band narrow.
    if la > lb:
        a, b, la, lb = b, a, lb, la
    prev = list(range(la + 1))
    for i in range(1, lb + 1):
        bc = b[i - 1]
        cur = [i] + [0] * la
        row_min = cur[0]
        for j in range(1, la + 1):
            cost = 0 if a[j - 1] == bc else 1
            v = min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost)
            cur[j] = v
            if v < row_min:
                row_min = v
        if row_min > limit:
            return None
        prev = cur
    d = prev[la]
    return d if d <= limit else None


def _best_edit(
    candidates: "Iterable[tuple[str, str]]",
    target: str,
    limit: int,
) -> str | None:
    """Canonical name of the closest candidate within ``limit`` edits."""
    best: tuple[int, str] | None = None
    for key, name in candidates:
        if abs(len(key) - len(target)) > limit:
            continue
        d = _levenshtein_bounded(key, target, limit)
        if d is None:
            continue
        if best is None or d < best[0]:
            best = (d, name)
            if d == 0:
                break
    return best[1] if best else None


def _extract_val(obj: Any, key: str) -> str:
    if not isinstance(obj, dict):
        return ""
    v = obj.get(key)
    if not v:
        return ""
    if isinstance(v, list) and v:
        item = v[0]
        if isinstance(item, dict):
            return str(item.get("value", "")).strip()
        return str(item).strip()
    if isinstance(v, dict):
        return str(v.get("value", "")).strip()
    return str(v).strip()


def _extract_float(value: Any) -> float | None:
    if value is None:
        return None
    s = str(value).strip()
    if not s or s in ("—", "None", "nan", "null"):
        return None
    try:
        f = float(s)
        return None if f != f else f
    except (ValueError, TypeError):
        return None


def _extract_int_count(value: Any) -> int:
    if not value:
        return 0
    s = str(value).strip()
    if not s or s == "—":
        return 0
    try:
        return max(0, int(s.split(",")[0].strip()))
    except (ValueError, TypeError, IndexError):
        return 0


def _clean_date_for_sort(d: str, reverse: bool) -> str:
    if not d or d in ("—", "None", "null") or not d[0].isdigit():
        return "0000/00/00" if reverse else "9999/99/99"
    parts = d.replace("-", "/").split("/")
    if len(parts) >= 3:
        return f"{parts[0].zfill(4)}/{parts[1].zfill(2)}/{parts[2].zfill(2)}"
    return parts[0].zfill(4)


def _classify_type_badge(claimed_type: str) -> str:
    ct = (claimed_type or "").lower()
    if not ct or ct == "—":
        return "badge-unknown"
    if "ia" in ct or "i-a" in ct:
        return "badge-ia"
    if "ii" in ct:
        return "badge-ii"
    if "ib" in ct or "ic" in ct:
        return "badge-ibc"
    if "slsn" in ct or "superluminous" in ct:
        return "badge-slsn"
    if "tde" in ct or "tidal" in ct:
        return "badge-tde"
    return "badge-other"


def _format_relative_age(date_str: str) -> str:
    if not date_str:
        return ""
    clean = date_str.replace("/", "-").strip()
    parts = clean.split("-")
    if len(parts) < 3:
        return ""
    try:
        import datetime as _dt

        y, m, d = int(parts[0]), int(parts[1]), int(parts[2])
        ev_dt = _dt.datetime(y, m, d, tzinfo=_dt.timezone.utc)
        days = (_dt.datetime.now(_dt.timezone.utc) - ev_dt).days
        if days <= 0:
            return "today"
        if days == 1:
            return "1d ago"
        if days < 30:
            return f"{days}d ago"
        if days < 365:
            return f"{days // 30}mo ago"
        return f"{days // 365}y ago"
    except Exception:
        return ""


def _row_from_catalog_item(item: dict[str, Any]) -> tuple | None:
    """Build an ``events`` row from a catalog.min.json element."""
    name = item.get("name") or ""
    if not name:
        return None
    aliases = []
    raw_aliases = item.get("alias")
    if isinstance(raw_aliases, list):
        for a in raw_aliases:
            aval = a.get("value", a) if isinstance(a, dict) else str(a)
            if aval and aval != name and aval not in aliases:
                aliases.append(str(aval))

    c_type = _extract_val(item, "claimedtype")
    disc_date = _extract_val(item, "discoverdate")
    search_tokens = [name.lower()] + [a.lower() for a in aliases]
    if c_type:
        search_tokens.append(c_type.lower())
    host = _extract_val(item, "host")
    if host:
        search_tokens.append(host.lower())
    disc = _extract_val(item, "discoverer")
    if disc:
        search_tokens.append(disc.lower())

    return (
        name,
        json.dumps(aliases, separators=(",", ":")),
        c_type or "—",
        _classify_type_badge(c_type),
        disc_date or "—",
        _format_relative_age(disc_date),
        _extract_float(_extract_val(item, "maxappmag")),
        _extract_float(_extract_val(item, "redshift")),
        _extract_val(item, "ra") or "—",
        _extract_val(item, "dec") or "—",
        host or "—",
        disc or "—",
        _extract_int_count(item.get("spectralink")),
        _extract_int_count(item.get("photolink")),
        " ".join(search_tokens),
        _clean_date_for_sort(disc_date, reverse=True),
        json.dumps(item, separators=(",", ":")),
    )


def _iter_json_array(path: Path) -> Iterator[Any]:
    """Yield elements of a top-level JSON array without loading it all.

    ``json.loads`` on the 53 MB catalog costs ~521 MB of transient allocations.
    Decoding one element at a time keeps peak RSS near the size of the read
    buffer plus the largest single element.
    """
    decoder = json.JSONDecoder()
    with open(path, "r", encoding="utf-8", errors="replace") as fh:
        head = fh.read(1)
        while head and head.isspace():
            head = fh.read(1)
        if head != "[":
            raise ValueError(f"{path} is not a JSON array")
        buf = ""
        eof = False
        while not eof:
            chunk = fh.read(1 << 20)
            if chunk:
                buf += chunk
            else:
                eof = True
            while True:
                stripped = buf.lstrip()
                if stripped is not buf:
                    buf = stripped
                if not buf:
                    break
                ch = buf[0]
                if ch in ",]":
                    buf = buf[1:]
                    continue
                if ch == "[" and not buf.startswith("["):
                    break
                try:
                    obj, end = decoder.raw_decode(buf)
                except ValueError:
                    if eof:
                        buf = ""
                    break
                yield obj
                buf = buf[end:]


class CatalogStore:
    """Read-only SQLite catalog index with an atomic streaming builder."""

    def __init__(self, db_path: Path) -> None:
        self.db_path = Path(db_path)
        self._local = threading.local()
        self._build_lock = threading.Lock()
        self._ready = False
        self._sources: tuple[tuple[str, int, int], ...] = ()
        self._sources_gen: int = -1

    # -- connections -----------------------------------------------------

    def _conn(self) -> sqlite3.Connection:
        cur_gen = _current_db_generation(self.db_path)
        try:
            cur_ino = self.db_path.stat().st_ino
        except OSError:
            cur_ino = None
        conn = getattr(self._local, "conn", None)
        if (
            conn is not None
            and getattr(self._local, "gen", -1) == cur_gen
            and getattr(self._local, "ino", None) == cur_ino
        ):
            return conn
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass
            self._local.conn = None
            self._local.has_fts = None
        # Do NOT open with ?mode=ro: on POSIX, mixing O_RDONLY and O_RDWR fds to
        # the same SQLite DB inside one process in DELETE journal mode causes
        # fcntl lock collisions (3850 SQLITE_IOERR_LOCK). PRAGMA query_only=ON
        # enforces read-only queries safely without triggering POSIX lock errors.
        conn = sqlite3.connect(
            str(self.db_path),
            timeout=10.0,
            check_same_thread=False,
        )
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA query_only=ON")
        conn.execute("PRAGMA cache_size=-8192")  # 8 MB page cache per thread
        conn.execute("PRAGMA temp_store=MEMORY")
        self._local.conn = conn
        self._local.gen = cur_gen
        self._local.ino = cur_ino
        return conn

    def close(self) -> None:
        conn = getattr(self._local, "conn", None)
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass
            self._local.conn = None
            self._local.has_fts = None
            self._local.gen = -1
            self._local.ino = None

    # -- build -----------------------------------------------------------

    def _reload_sources_from_meta(self) -> None:
        """Refresh ``_sources`` from ``meta.sources`` after another instance upserted."""
        if not self.db_path.is_file():
            return
        try:
            row = self._conn().execute(
                "SELECT value FROM meta WHERE key = 'sources'"
            ).fetchone()
            if row and row["value"]:
                self._sources = tuple(
                    (str(t[0]), int(t[1]), int(t[2])) for t in json.loads(row["value"])
                )
            self._sources_gen = _current_db_generation(self.db_path)
        except (sqlite3.Error, ValueError, TypeError, IndexError):
            pass

    def load_existing(self) -> bool:
        """Adopt an index left by a previous run without rebuilding it.

        A container restart should serve lookups immediately instead of paying a
        multi-second build. The schema version, journal mode, and table scans are
        checked so a stale, WAL-contaminated, or corrupt database falls through
        to a clean rebuild.
        """
        if not self.db_path.is_file():
            return False
        # Reject databases left with stale WAL sidecars (historical source of
        # os.replace page-splice corruption).
        if Path(str(self.db_path) + "-wal").exists():
            return False
        try:
            conn = sqlite3.connect(str(self.db_path), timeout=5.0)
            conn.execute("PRAGMA query_only=ON")
            conn.row_factory = sqlite3.Row
            try:
                meta = {
                    str(r["key"]): str(r["value"])
                    for r in conn.execute("SELECT key, value FROM meta").fetchall()
                }
                # Verify events/keys/sort indexes do not hit corrupt B-tree pages.
                conn.execute("SELECT COUNT(*) FROM events").fetchone()
                conn.execute("SELECT name FROM events ORDER BY sort_date DESC, name ASC LIMIT 5").fetchall()
                conn.execute("SELECT name FROM events WHERE search_blob LIKE '%1987a%' LIMIT 1").fetchone()
                conn.execute("SELECT name FROM events ORDER BY name COLLATE NOCASE ASC LIMIT 1").fetchone()
                conn.execute("SELECT name FROM keys LIMIT 1").fetchone()
            finally:
                conn.close()
        except sqlite3.Error:
            return False
        if meta.get("schema_version") != str(_SCHEMA_VERSION):
            return False
        try:
            events = int(meta.get("event_count") or 0)
        except (TypeError, ValueError):
            events = 0
        if events <= 0:
            return False
        # Restore the persisted source fingerprint so is_stale() can answer without
        # rebuilding. Previously ``_sources`` was left empty, which made every
        # restart look stale and forced a full 6-10 s rebuild on each boot.
        raw_sources = meta.get("sources")
        if raw_sources:
            try:
                self._sources = tuple(
                    (str(t[0]), int(t[1]), int(t[2])) for t in json.loads(raw_sources)
                )
            except (ValueError, TypeError, IndexError):
                self._sources = ()
        self._sources_gen = _current_db_generation(self.db_path)
        self._ready = True
        return True

    @staticmethod
    def _fingerprint(sources: Iterable[Path]) -> tuple[tuple[str, int, int], ...]:
        out = []
        for src in sources:
            try:
                st = src.stat()
                out.append((str(src), st.st_mtime_ns, st.st_size))
            except OSError:
                continue
        return tuple(sorted(out))

    def is_stale(self, sources: Iterable[Path]) -> bool:
        if not self._ready or not self.db_path.is_file():
            return True
        if self._sources_gen != _current_db_generation(self.db_path):
            self._reload_sources_from_meta()
        return self._fingerprint(sources) != self._sources

    def build(self, sources: Iterable[Path], force: bool = False) -> bool:
        """(Re)build the index from catalog JSON array sources. Returns True if rebuilt."""
        sources = [Path(p) for p in sources]
        with catalog_db_lock(self.db_path):
            with self._build_lock:
                fingerprint = self._fingerprint(sources)
                if not force and self._ready and self.db_path.is_file() and fingerprint == self._sources:
                    return False

                tmp = self.db_path.with_name(f".{self.db_path.name}.building.{os.getpid()}.{threading.get_ident()}")
                for suffix in ("", "-wal", "-shm", "-journal"):
                    p = Path(str(tmp) + suffix)
                    if p.exists():
                        try:
                            p.unlink()
                        except OSError:
                            pass

                t0 = time.time()
                count = 0
                conn = sqlite3.connect(str(tmp), timeout=30.0)
                try:
                    conn.execute("PRAGMA journal_mode=OFF")
                    conn.execute("PRAGMA synchronous=OFF")
                    conn.execute("PRAGMA temp_store=MEMORY")
                    conn.executescript(_CREATE_SQL)
                    fts_enabled = False
                    try:
                        conn.executescript(_CREATE_FTS_SQL)
                        fts_enabled = True
                    except sqlite3.Error:
                        fts_enabled = False

                    # Source merge policy (not naive first/last wins):
                    #   primary catalog   → seed
                    #   recent-catalog    → insert/update names absent from primary
                    #                      (TNS stubs refresh photo_count after enrich,
                    #                      but must not overwrite historical primary rows)
                    #   published-updates → always replace (enriched event JSON wins)
                    # First-wins across all sources previously let recent stubs
                    # (photolink=1) permanently shadow published-updates on rebuild.
                    by_name: dict[str, tuple] = {}
                    primary_names: set[str] = set()

                    def _src_kind(path: Path) -> str:
                        n = path.name.lower()
                        if "published-updates" in n:
                            return "published"
                        if "recent-catalog" in n:
                            return "recent"
                        return "primary"

                    for src in sources:
                        if not src.is_file():
                            continue
                        kind = _src_kind(src)
                        for item in _iter_json_array(src):
                            row = _row_from_catalog_item(item) if isinstance(item, dict) else None
                            if row is None:
                                continue
                            name = row[0]
                            if kind == "published":
                                by_name[name] = row
                            elif kind == "recent":
                                if name not in primary_names:
                                    by_name[name] = row
                            else:
                                if name not in by_name:
                                    by_name[name] = row
                                    primary_names.add(name)

                    pending_events: list[tuple] = []
                    pending_keys: list[tuple] = []
                    key_len_rows: list[tuple] = []
                    pending_trigrams: list[tuple] = []

                    def _flush() -> None:
                        if pending_events:
                            conn.executemany(
                                "INSERT OR REPLACE INTO events VALUES "
                                "(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                                pending_events,
                            )
                            pending_events.clear()
                        if pending_keys:
                            conn.executemany(
                                "INSERT OR IGNORE INTO keys VALUES (?,?)",
                                pending_keys,
                            )
                            pending_keys.clear()
                        if key_len_rows:
                            conn.executemany(
                                "INSERT OR IGNORE INTO key_lengths VALUES (?,?,?)",
                                key_len_rows,
                            )
                            key_len_rows.clear()
                        if pending_trigrams:
                            try:
                                conn.executemany(
                                    "INSERT INTO key_trigrams (key, name) VALUES (?,?)",
                                    pending_trigrams,
                                )
                            except sqlite3.Error:
                                pass
                            pending_trigrams.clear()
                        conn.commit()

                    for name, row in by_name.items():
                        pending_events.append(row)

                        key_rows = set()
                        for k in (
                            _norm_key(name),
                            _norm_key(name).replace(" ", ""),
                        ):
                            if k:
                                key_rows.add((k, name))
                        for alias in json.loads(row[1]):
                            ak = _norm_key(alias)
                            if ak:
                                key_rows.add((ak, name))
                                key_rows.add((ak.replace(" ", ""), name))
                        pending_keys.extend(sorted(key_rows))
                        for k, n in key_rows:
                            key_len_rows.append((k, n, len(k)))
                            if fts_enabled and len(k) >= 3:
                                pending_trigrams.append((k, n))

                        count += 1
                        if len(pending_events) >= 2000:
                            _flush()

                    _flush()

                    conn.execute(
                        "INSERT OR REPLACE INTO meta VALUES ('schema_version', ?)",
                        (str(_SCHEMA_VERSION),),
                    )
                    conn.execute(
                        "INSERT OR REPLACE INTO meta VALUES ('built_at', ?)",
                        (str(int(time.time())),),
                    )
                    conn.execute(
                        "INSERT OR REPLACE INTO meta VALUES ('event_count', ?)",
                        (str(count),),
                    )
                    # Persist the source fingerprint so a restart can prove the index is
                    # still current instead of rebuilding unconditionally. JSON keeps it
                    # readable and stable across runs.
                    conn.execute(
                        "INSERT OR REPLACE INTO meta VALUES ('sources', ?)",
                        (json.dumps([list(t) for t in fingerprint]),),
                    )
                    conn.commit()
                    conn.execute("PRAGMA optimize")
                    conn.execute("PRAGMA journal_mode=DELETE")
                    conn.commit()
                finally:
                    conn.close()

                # Remove any stale sidecars BEFORE atomic swap so SQLite can never
                # replay old WAL frames onto the newly built B-tree.
                _unlink_sqlite_sidecars(self.db_path)
                os.replace(tmp, self.db_path)
                _unlink_sqlite_sidecars(self.db_path)

                self._sources = fingerprint
                self._ready = True
                self._sources_gen = _bump_db_generation(self.db_path)
                self.close()  # drop this thread's old read handle
                print(
                    f"[CatalogStore] indexed {count} events in {time.time() - t0:.2f}s "
                    f"({self.db_path.stat().st_size / 1e6:.1f} MB) -> {self.db_path}",
                    flush=True,
                )
                return True

    # -- lookups ---------------------------------------------------------

    def get_meta(self, raw_name: str) -> dict | None:
        """Return the catalog metadata dict for a name or alias."""
        if not self._ready:
            return None
        key = _norm_key(raw_name)
        if not key:
            return None
        try:
            row = self._conn().execute(
                "SELECT e.meta_json FROM keys k JOIN events e ON e.name = k.name "
                "WHERE k.key = ? LIMIT 1",
                (key,),
            ).fetchone()
            if row is None and " " in key:
                row = self._conn().execute(
                    "SELECT e.meta_json FROM keys k JOIN events e ON e.name = k.name "
                    "WHERE k.key = ? LIMIT 1",
                    (key.replace(" ", ""),),
                ).fetchone()
            if row is None:
                return None
            return json.loads(row["meta_json"])
        except (sqlite3.Error, json.JSONDecodeError):
            return None

    def canonical_name(self, raw_name: str) -> str | None:
        key = _norm_key(raw_name)
        if not key or not self._ready:
            return None
        try:
            row = self._conn().execute(
                "SELECT name FROM keys WHERE key = ? LIMIT 1", (key,)
            ).fetchone()
            return row["name"] if row else None
        except sqlite3.Error:
            return None

    def db_signature(self) -> tuple[int, int | None, int, int]:
        """Lightweight change-detection key for caches backed by this DB."""
        cur_gen = _current_db_generation(self.db_path)
        try:
            st = self.db_path.stat()
            return (cur_gen, st.st_ino, st.st_mtime_ns, st.st_size)
        except OSError:
            return (cur_gen, None, 0, 0)

    def existing_names(self, names: Iterable[str]) -> set[str]:
        """Return the subset of ``names`` already present in ``events`` or ``keys``.

        Runs inside a single read snapshot in 900-item SQL ``IN`` chunks to
        avoid both O(N) query storms and repeated lock acquisition under
        concurrent writes.
        """
        if not self._ready:
            return set()
        raw_list = [str(n) for n in names if n]
        if not raw_list:
            return set()
        found: set[str] = set()
        in_tx = False
        conn = None
        try:
            conn = self._conn()
            if not conn.in_transaction:
                conn.execute("BEGIN")
                in_tx = True
            # 1. Exact primary-key hits in events (fastest)
            for i in range(0, len(raw_list), 900):
                chunk = raw_list[i : i + 900]
                placeholders = ",".join("?" for _ in chunk)
                for r in conn.execute(
                    f"SELECT name FROM events WHERE name IN ({placeholders})", chunk
                ):
                    found.add(r[0])
            # 2. Check normalized aliases in keys for any remaining names
            missing = [n for n in raw_list if n not in found]
            if missing:
                norm_to_orig: dict[str, list[str]] = {}
                for n in missing:
                    k = _norm_key(n)
                    if k:
                        norm_to_orig.setdefault(k, []).append(n)
                keys_list = list(norm_to_orig.keys())
                for i in range(0, len(keys_list), 900):
                    chunk = keys_list[i : i + 900]
                    placeholders = ",".join("?" for _ in chunk)
                    for r in conn.execute(
                        f"SELECT key FROM keys WHERE key IN ({placeholders})", chunk
                    ):
                        for orig in norm_to_orig.get(r[0], ()):
                            found.add(orig)
        except sqlite3.Error:
            return found
        finally:
            if in_tx and conn is not None:
                try:
                    conn.rollback()
                except sqlite3.Error:
                    pass
        return found

    def count(self) -> int:
        if not self._ready:
            return 0
        try:
            row = self._conn().execute("SELECT COUNT(*) AS n FROM events").fetchone()
            return int(row["n"]) if row else 0
        except sqlite3.Error:
            return 0

    def fuzzy_name(self, raw_name: str, max_distance: int = 2) -> str | None:
        """Best canonical name within ``max_distance`` edits of ``raw_name``.

        Replaces the 270k-alias Levenshtein sweep that cost ~1.8 s on every 404.
        Candidate keys are narrowed by an indexed length band first, so the edit
        loop only runs over near-length designations. Returns ``None`` when no
        key is close enough, which keeps a genuine 404 cheap.
        """
        if not self._ready:
            return None
        target = _norm_key(raw_name)
        if not target or len(target) < 3:
            return None

        # Exact key first: cheapest possible answer for the common case.
        try:
            row = self._conn().execute(
                "SELECT name FROM key_lengths WHERE key = ? LIMIT 1", (target,)
            ).fetchone()
            if row is not None:
                return row["name"]
        except sqlite3.Error:
            pass

        # Trigram index: a one-character typo still shares most trigrams with the
        # intended key, so the OR query returns it near the top of the ranking.
        candidates = self._trigram_candidates(target)
        if candidates:
            return _best_edit(candidates, target, max_distance)

        # No shared trigrams at all means the name is not a near-miss of anything
        # in the corpus. Scanning the length band here cost ~600 ms to prove the
        # same thing, so skip it whenever the trigram index is actually present.
        if self._has_fts():
            return None

        # Fallback for SQLite builds without FTS5: indexed length band.
        lo, hi = len(target) - max_distance, len(target) + max_distance
        try:
            rows = self._conn().execute(
                "SELECT key, name FROM key_lengths WHERE length BETWEEN ? AND ?",
                (lo, hi),
            ).fetchall()
        except sqlite3.Error:
            return None
        return _best_edit(((r["key"], r["name"]) for r in rows), target, max_distance)

    def _has_fts(self) -> bool:
        cached = getattr(self._local, "has_fts", None)
        if cached is not None:
            return cached
        try:
            row = self._conn().execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='key_trigrams'"
            ).fetchone()
            result = row is not None
        except sqlite3.Error:
            result = False
        self._local.has_fts = result
        return result

    def _trigram_candidates(self, target: str, limit: int = 120) -> list[tuple[str, str]]:
        """Keys sharing trigrams with ``target``, via the FTS5 trigram index.

        A phrase query requires *every* trigram to match, so a single-character
        typo returns nothing and would drop us back onto the slow table scan. An
        OR over the target's trigrams matches near-misses and ranks them, which
        is what we want for "did you mean". Each trigram is quoted so punctuation
        in a designation cannot be parsed as an FTS operator.
        """
        if len(target) < 3:
            return []
        trigrams = list(dict.fromkeys(target[i : i + 3] for i in range(len(target) - 2)))
        if not trigrams:
            return []
        expr = " OR ".join('"' + t.replace('"', '""') + '"' for t in trigrams[:16])
        try:
            rows = self._conn().execute(
                "SELECT key, name FROM key_trigrams WHERE key MATCH ? "
                "ORDER BY rank LIMIT ?",
                (expr, limit),
            ).fetchall()
        except sqlite3.Error:
            return []
        return [(r["key"], r["name"]) for r in rows]

    def iter_meta(self) -> Iterator[dict]:
        """Stream every catalog metadata dict (used by /api/by-type)."""
        if not self._ready:
            return
        try:
            for row in self._conn().execute("SELECT meta_json FROM events"):
                try:
                    yield json.loads(row["meta_json"])
                except json.JSONDecodeError:
                    continue
        except sqlite3.Error:
            return

    def query(
        self,
        q: str = "",
        type_filter: str = "",
        has_spectra: bool | None = None,
        has_photometry: bool | None = None,
        sort: str = "discoverdate",
        order: str = "desc",
        page: int = 1,
        limit: int = 50,
    ) -> dict[str, Any]:
        """Indexed multi-criteria search with SQL-side filtering and sorting."""
        limit = max(1, min(int(limit), 250))
        page = max(1, int(page))
        reverse = str(order).lower() == "desc"

        where: list[str] = []
        params: list[Any] = []

        q_clean = (q or "").strip().lower()
        if q_clean:
            where.append("search_blob LIKE ?")
            params.append(f"%{q_clean}%")

        type_clean = (type_filter or "").strip().lower()
        if type_clean and type_clean not in ("all", "any"):
            if type_clean == "ia":
                where.append("(type LIKE '%ia%' OR type LIKE '%i-a%')")
            elif type_clean == "ii":
                where.append("type LIKE '%ii%'")
            elif type_clean in ("ibc", "ib/c"):
                where.append("(type LIKE '%ib%' OR type LIKE '%ic%')")
            elif type_clean == "slsn":
                where.append("(type LIKE '%slsn%' OR type LIKE '%superluminous%')")
            elif type_clean == "tde":
                where.append("(type LIKE '%tde%' OR type LIKE '%tidal%')")
            else:
                where.append("type LIKE ?")
                params.append(f"%{type_clean}%")

        if has_spectra is True:
            where.append("spec > 0")
        elif has_spectra is False:
            where.append("spec = 0")
        if has_photometry is True:
            where.append("phot > 0")
        elif has_photometry is False:
            where.append("phot = 0")

        where_sql = (" WHERE " + " AND ".join(where)) if where else ""

        sort_key = str(sort).lower()
        direction = "DESC" if reverse else "ASC"
        if sort_key in ("discoverdate", "date"):
            order_sql = f"sort_date {direction}, name ASC"
        elif sort_key == "name":
            order_sql = f"name COLLATE NOCASE {direction}"
        elif sort_key in ("claimedtype", "type"):
            order_sql = f"type COLLATE NOCASE {direction}"
        elif sort_key in ("redshift", "z"):
            # NULLs last in both directions, matching the in-memory behaviour.
            order_sql = f"(z IS NULL) ASC, z {direction}"
        elif sort_key in ("maxappmag", "mag"):
            order_sql = f"(mag IS NULL) ASC, mag {direction}"
        elif sort_key in ("spectralink", "spec"):
            order_sql = f"spec {direction}"
        elif sort_key in ("photolink", "phot"):
            order_sql = f"phot {direction}"
        else:
            order_sql = f"sort_date {direction}"

        last_exc: sqlite3.Error | None = None
        for attempt in range(2):
            try:
                conn = self._conn()
                if not where and self._ready:
                    total_n = int(self.census().get("events") or 0)
                else:
                    total = conn.execute(
                        f"SELECT COUNT(*) AS n FROM events{where_sql}", params
                    ).fetchone()
                    total_n = int(total["n"]) if total else 0
                pages = max(1, -(-total_n // limit))
                page = min(page, pages)
                offset = (page - 1) * limit
                rows = conn.execute(
                    f"SELECT * FROM events{where_sql} ORDER BY {order_sql} "
                    f"LIMIT ? OFFSET ?",
                    params + [limit, offset],
                ).fetchall()
                last_exc = None
                break
            except sqlite3.Error as exc:
                last_exc = exc
                self.close()
                msg = str(exc).lower()
                if "malformed" in msg or "corrupt" in msg or "not a database" in msg:
                    print(f"[CatalogStore] corrupt DB detected during query: {exc}", flush=True)
                    self._ready = False
                    _bump_db_generation(self.db_path)
                    raise
                if attempt == 0:
                    time.sleep(0.05)
                    continue
        if last_exc is not None:
            print(f"[CatalogStore] query failed: {last_exc}", flush=True)
            raise last_exc

        items = []
        for row in rows:
            try:
                aliases = json.loads(row["aliases_json"])
            except json.JSONDecodeError:
                aliases = []
            pub_rev = None
            try:
                meta = json.loads(row["meta_json"] or "{}")
                if isinstance(meta, dict) and meta.get("publish_revision") is not None:
                    pub_rev = float(meta["publish_revision"])
            except (json.JSONDecodeError, TypeError, ValueError):
                pub_rev = None
            item = {
                "name": row["name"],
                "aliases": aliases,
                "type": row["type"],
                "type_badge": row["type_badge"],
                "date": row["date"],
                "age": row["age"],
                "mag": row["mag"],
                "z": row["z"],
                "ra": row["ra"],
                "dec": row["dec"],
                "host": row["host"],
                "disc": row["disc"],
                "spec": row["spec"],
                "phot": row["phot"],
                "search_blob": row["search_blob"],
            }
            if pub_rev is not None:
                item["publish_revision"] = pub_rev
            items.append(item)

        return {
            "total": total_n,
            "page": page,
            "limit": limit,
            "pages": pages,
            "has_next": page < pages,
            "has_prev": page > 1,
            "items": items,
        }

    def stats(self) -> dict[str, Any]:
        if not self._ready:
            return {"ready": False, "events": 0}
        try:
            rows = {
                r["key"]: r["value"]
                for r in self._conn().execute("SELECT key, value FROM meta")
            }
        except sqlite3.Error:
            rows = {}
        try:
            size = self.db_path.stat().st_size
        except OSError:
            size = 0
        return {
            "ready": True,
            "events": rows.get("event_count"),
            "built_at": rows.get("built_at"),
            "schema_version": rows.get("schema_version"),
            "overlay_mtime": rows.get("overlay_mtime"),
            "db_bytes": size,
            "db_path": str(self.db_path),
        }

    def census(self) -> dict[str, Any]:
        """Authoritative aggregate counts from the published SQLite table.

        Cached per DB generation + inode so repeated API/homepage reads are O(1)
        while automatically refreshing after every ingest or rebuild.
        """
        if not self._ready:
            return {
                "ready": False,
                "events": 0,
                "events_with_photometry": 0,
                "events_with_spectra": 0,
                "photometry_points": 0,
                "spectra_count": 0,
                "latest_discovery_date": "",
            }
        cur_gen = _current_db_generation(self.db_path)
        try:
            st = self.db_path.stat()
            cur_sig = (cur_gen, st.st_ino, st.st_mtime_ns, st.st_size)
        except OSError:
            cur_sig = (cur_gen, None, 0, 0)

        cached = getattr(self, "_census_cache", None)
        if cached is not None and cached[0] == cur_sig:
            return dict(cached[1])

        try:
            row = self._conn().execute(
                """
                SELECT
                    COUNT(*) AS events,
                    COALESCE(SUM(CASE WHEN phot > 0 THEN 1 ELSE 0 END), 0) AS events_with_photometry,
                    COALESCE(SUM(CASE WHEN spec > 0 THEN 1 ELSE 0 END), 0) AS events_with_spectra,
                    COALESCE(SUM(phot), 0) AS photometry_points,
                    COALESCE(SUM(spec), 0) AS spectra_count,
                    COALESCE(MAX(CASE WHEN sort_date GLOB '[12][0-9][0-9][0-9]/[01][0-9]/[0-3][0-9]*' THEN sort_date ELSE NULL END), '') AS latest_sort_date
                FROM events
                """
            ).fetchone()
            latest_raw = str(row["latest_sort_date"] or "").strip() if row else ""
            latest_date = latest_raw[:10].replace("/", "-") if len(latest_raw) >= 10 else latest_raw.replace("/", "-")
            result = {
                "ready": True,
                "events": int(row["events"] or 0) if row else 0,
                "events_with_photometry": int(row["events_with_photometry"] or 0) if row else 0,
                "events_with_spectra": int(row["events_with_spectra"] or 0) if row else 0,
                "photometry_points": int(row["photometry_points"] or 0) if row else 0,
                "spectra_count": int(row["spectra_count"] or 0) if row else 0,
                "latest_discovery_date": latest_date,
            }
            self._census_cache = (cur_sig, result)
            return dict(result)
        except sqlite3.Error:
            return {
                "ready": False,
                "events": 0,
                "events_with_photometry": 0,
                "events_with_spectra": 0,
                "photometry_points": 0,
                "spectra_count": 0,
                "latest_discovery_date": "",
            }

    def iter_sitemap_rows(self) -> list[tuple[str, str, int, str]]:
        """Return lightweight (name, date, phot_count, claimed_type) tuples for sitemap generation."""
        if not self._ready:
            return []
        try:
            rows = self._conn().execute(
                "SELECT name, date, phot, type FROM events"
            ).fetchall()
            return [
                (str(r["name"] or ""), str(r["date"] or ""), int(r["phot"] or 0), str(r["type"] or ""))
                for r in rows
                if r["name"]
            ]
        except sqlite3.Error:
            return []

    def upsert_catalog_items(self, items: Iterable[dict[str, Any]]) -> int:
        """Incrementally replace catalog rows without a full 110k rebuild.

        Uses rollback journal mode (``DELETE``, never ``WAL``) under the shared
        ``catalog_db_lock`` so ``build()`` (``os.replace``) can never race with
        stale ``-wal``/``-shm`` files. Bumps the process-wide DB generation so
        every HTTP worker thread refreshes its read handle automatically.
        Idempotent: re-upserting the same items yields the same rows.
        """
        rows_in: list[tuple] = []
        for item in items:
            if not isinstance(item, dict):
                continue
            row = _row_from_catalog_item(item)
            if row is not None:
                rows_in.append(row)
        if not rows_in:
            return 0

        with catalog_db_lock(self.db_path):
            with self._build_lock:
                if not self.db_path.is_file():
                    # No base index yet — caller should build() first.
                    return 0
                conn = sqlite3.connect(str(self.db_path), timeout=60.0)
                try:
                    conn.execute("PRAGMA journal_mode=DELETE")
                    conn.execute("PRAGMA synchronous=NORMAL")
                    fts_enabled = False
                    try:
                        fts_row = conn.execute(
                            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='key_trigrams'"
                        ).fetchone()
                        fts_enabled = fts_row is not None
                    except sqlite3.Error:
                        fts_enabled = False

                    inserted_new = 0
                    for idx, row in enumerate(rows_in, 1):
                        name = row[0]
                        if conn.execute(
                            "SELECT 1 FROM events WHERE name = ? LIMIT 1", (name,)
                        ).fetchone() is None:
                            inserted_new += 1
                        old_keys = {
                            r[0]
                            for r in conn.execute(
                                "SELECT key FROM keys WHERE name = ?", (name,)
                            )
                        }
                        conn.execute(
                            "INSERT OR REPLACE INTO events VALUES "
                            "(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                            row,
                        )
                        new_keys: set[str] = set()
                        for k in (_norm_key(name), _norm_key(name).replace(" ", "")):
                            if k:
                                new_keys.add(k)
                        for alias in json.loads(row[1]):
                            ak = _norm_key(alias)
                            if ak:
                                new_keys.add(ak)
                                new_keys.add(ak.replace(" ", ""))

                        # Diff-based key maintenance: avoids 270k-row full table scans
                        # on key_lengths (no name index) and key_trigrams (FTS5 name
                        # UNINDEXED) that previously held an exclusive SQLite write
                        # lock for minutes during large TNS backfills.
                        removed_keys = old_keys - new_keys
                        added_keys = new_keys - old_keys

                        for k in removed_keys:
                            conn.execute("DELETE FROM keys WHERE key = ?", (k,))
                            conn.execute("DELETE FROM key_lengths WHERE key = ?", (k,))
                            if fts_enabled and len(k) >= 3:
                                try:
                                    escaped = k.replace('"', '""')
                                    conn.execute(
                                        "DELETE FROM key_trigrams WHERE rowid IN ("
                                        "SELECT rowid FROM key_trigrams WHERE key MATCH ? AND name = ?"
                                        ")",
                                        (f'"{escaped}"', name),
                                    )
                                except sqlite3.Error:
                                    pass

                        for k in sorted(added_keys):
                            conn.execute(
                                "INSERT OR REPLACE INTO keys(key, name) VALUES (?,?)", (k, name)
                            )
                            conn.execute(
                                "INSERT OR REPLACE INTO key_lengths(key, name, length) "
                                "VALUES (?,?,?)",
                                (k, name, len(k)),
                            )
                            if fts_enabled and len(k) >= 3:
                                try:
                                    conn.execute(
                                        "INSERT INTO key_trigrams(key, name) VALUES (?,?)",
                                        (k, name),
                                    )
                                except sqlite3.Error:
                                    pass

                        # Chunk commits every 100 rows so HTTP readers never block on a
                        # long exclusive SQLite write lock during multi-thousand-row backfills.
                        if idx % 100 == 0 and idx < len(rows_in):
                            conn.commit()
                            time.sleep(0.005)

                    conn.execute(
                        "INSERT OR REPLACE INTO meta VALUES ('overlay_mtime', ?)",
                        (str(time.time()),),
                    )
                    conn.execute(
                        "INSERT OR REPLACE INTO meta VALUES ('built_at', ?)",
                        (str(int(time.time())),),
                    )
                    # Keep event_count accurate without a 110k-row COUNT(*) scan
                    # inside the exclusive write lock on every small upsert.
                    try:
                        prev_row = conn.execute(
                            "SELECT value FROM meta WHERE key = 'event_count'"
                        ).fetchone()
                        prev_n = int(prev_row[0]) if (prev_row and str(prev_row[0]).isdigit()) else 0
                        if prev_n > 0:
                            n = prev_n + inserted_new
                        else:
                            n = int(conn.execute("SELECT COUNT(*) FROM events").fetchone()[0])
                        conn.execute(
                            "INSERT OR REPLACE INTO meta VALUES ('event_count', ?)",
                            (str(int(n)),),
                        )
                    except (sqlite3.Error, ValueError, TypeError):
                        pass
                    # Refresh stored fingerprints for overlay files (including newly
                    # created published-updates.min.json / recent-catalog.min.json)
                    # so an incremental upsert never triggers a redundant 110k rebuild.
                    try:
                        src_row = conn.execute(
                            "SELECT value FROM meta WHERE key = 'sources'"
                        ).fetchone()
                        if src_row and src_row[0]:
                            parsed = json.loads(src_row[0])
                            by_path: dict[str, list] = {}
                            for entry in parsed:
                                sp = Path(str(entry[0]))
                                low = sp.name.lower()
                                if ("recent-catalog" in low or "published-updates" in low) and sp.is_file():
                                    try:
                                        st = sp.stat()
                                        by_path[str(sp)] = [str(sp), st.st_mtime_ns, st.st_size]
                                        continue
                                    except OSError:
                                        pass
                                by_path[str(sp)] = list(entry)
                            # Ensure runtime overlays created after the initial build
                            # are also recorded in meta.sources with their current stat.
                            rt_env = (os.environ.get("SNE_RUNTIME_DIR") or "").strip()
                            rt_dir = Path(rt_env).expanduser() if rt_env else self.db_path.parent
                            for ov_name in ("recent-catalog.min.json", "published-updates.min.json"):
                                ov_path = rt_dir / ov_name
                                if ov_path.is_file():
                                    try:
                                        st = ov_path.stat()
                                        by_path[str(ov_path)] = [str(ov_path), st.st_mtime_ns, st.st_size]
                                    except OSError:
                                        pass
                            updated_sources = sorted(by_path.values(), key=lambda t: str(t[0]))
                            conn.execute(
                                "INSERT OR REPLACE INTO meta VALUES ('sources', ?)",
                                (json.dumps(updated_sources),),
                            )
                            self._sources = tuple(
                                (str(t[0]), int(t[1]), int(t[2])) for t in updated_sources
                            )
                    except Exception:
                        pass
                    conn.commit()
                finally:
                    conn.close()

                self._ready = True
                self._sources_gen = _bump_db_generation(self.db_path)
                self.close()  # force readers to reopen
                return len(rows_in)
