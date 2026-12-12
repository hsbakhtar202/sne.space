"""Regression tests for the Nov-Dec 2026 production auto-update outage.

Covers the four root causes verified against live sne.space:
  1. Intra-process 3-way deadlock in ``provider_quota`` when background
     ``backfill_mode()`` workers ran in the same process as
     ``recent_ingest_priority()`` (global ``_backfill_depth`` made discovery
     wait on its own priority lock forever).
  2. SQLite ``catalog.db`` corruption when ``upsert_catalog_items()`` enabled
     WAL mode and ``CatalogStore.build()`` ran ``os.replace`` without clearing
     sidecars or serializing across instances, plus stale thread-local handles
     and silent empty fallback in ``CatalogEngine.query()``.
  3. Startup purge and passive request-path caps preventing crawler floods in
     ``DurableEnrichmentQueue``.
"""
from __future__ import annotations

import json
import os
import sqlite3
import sys
import tempfile
import threading
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))


def test_provider_quota_no_intra_process_deadlock(tmp_path: Path, monkeypatch) -> None:
    """Discovery inside recent_ingest_priority() must NEVER deadlock when another
    thread in the same process is inside backfill_mode()."""
    monkeypatch.setenv("SNE_INGEST_LOCK_DIR", str(tmp_path))
    from ingest import provider_quota

    bf_entered = threading.Event()
    disc_holding = threading.Event()
    disc_done = threading.Event()
    bf_done = threading.Event()
    errors: list[BaseException] = []

    def backfill_worker() -> None:
        try:
            with provider_quota.backfill_mode():
                bf_entered.set()
                # Wait until discovery holds priority, then call acquire()
                assert disc_holding.wait(timeout=5.0)
                provider_quota.acquire("tns")
                bf_done.set()
        except BaseException as exc:  # noqa: BLE001
            errors.append(exc)

    def discovery_worker() -> None:
        try:
            assert bf_entered.wait(timeout=5.0)
            with provider_quota.recent_ingest_priority():
                disc_holding.set()
                # Nested re-entry must also not self-deadlock
                with provider_quota.recent_ingest_priority():
                    provider_quota.acquire("tns")
                time.sleep(0.25)
                # Backfill must still be waiting while discovery holds priority
                assert not bf_done.is_set(), "backfill bypassed discovery priority"
            disc_done.set()
        except BaseException as exc:  # noqa: BLE001
            errors.append(exc)

    t_bf = threading.Thread(target=backfill_worker, daemon=True)
    t_disc = threading.Thread(target=discovery_worker, daemon=True)
    t_bf.start()
    t_disc.start()

    assert disc_done.wait(timeout=5.0), "discovery deadlocked while backfill_mode() was active!"
    assert bf_done.wait(timeout=5.0), "backfill failed to resume after discovery released priority"
    t_disc.join(timeout=2.0)
    t_bf.join(timeout=2.0)
    assert not errors, f"unexpected worker errors: {errors}"
    assert not provider_quota.discovery_priority_held()


def test_catalog_store_concurrent_upsert_and_build_no_wal_corruption(tmp_path: Path) -> None:
    """Concurrent build() + upsert_catalog_items() across distinct CatalogStore
    instances must never leave -wal/-shm files or corrupt catalog.db, and
    existing reader threads must see updated rows immediately."""
    from serve.catalog_store import CatalogStore

    primary = tmp_path / "catalog.min.json"
    recent = tmp_path / "recent-catalog.min.json"
    db_path = tmp_path / "catalog.db"

    base_items = [
        {
            "name": f"SN2026a{i:03d}",
            "discoverdate": [{"value": f"2026/11/{(i % 28) + 1:02d}"}],
            "claimedtype": [{"value": "Ia"}],
            "photolink": "1,0",
            "spectralink": "0",
        }
        for i in range(120)
    ]
    primary.write_text(json.dumps(base_items), encoding="utf-8")
    recent.write_text(json.dumps([]), encoding="utf-8")

    store1 = CatalogStore(db_path)
    assert store1.build([primary, recent], force=True) is True
    assert not Path(str(db_path) + "-wal").exists()
    assert not Path(str(db_path) + "-shm").exists()

    # Open a persistent read-only handle on this thread.
    res0 = store1.query(limit=5)
    assert res0["total"] == 120

    # Upsert via a *separate* CatalogStore instance (as publish_catalog_items does)
    # and run a forced rebuild concurrently to stress-test locking and generation tracking.
    store2 = CatalogStore(db_path)
    store2.load_existing()

    new_item = {
        "name": "SN2026zzzz",
        "discoverdate": [{"value": "2026/12/11"}],
        "claimedtype": [{"value": "Ia"}],
        "photolink": "12,0",
        "spectralink": "2",
    }
    recent.write_text(json.dumps([new_item]), encoding="utf-8")

    errs: list[BaseException] = []

    def do_upserts() -> None:
        try:
            for k in range(5):
                item = dict(new_item)
                item["photolink"] = f"{12 + k},0"
                assert store2.upsert_catalog_items([item]) == 1
        except BaseException as exc:  # noqa: BLE001
            errs.append(exc)

    def do_rebuilds() -> None:
        try:
            for _ in range(3):
                store1.build([primary, recent], force=True)
        except BaseException as exc:  # noqa: BLE001
            errs.append(exc)

    t1 = threading.Thread(target=do_upserts)
    t2 = threading.Thread(target=do_rebuilds)
    t1.start()
    t2.start()
    t1.join(timeout=20.0)
    t2.join(timeout=20.0)
    assert not errs, f"concurrent build/upsert errors: {errs}"

    # No WAL sidecars left behind
    assert not Path(str(db_path) + "-wal").exists()
    assert not Path(str(db_path) + "-shm").exists()

    # Integrity check must pass
    conn = sqlite3.connect(str(db_path))
    try:
        ic = conn.execute("PRAGMA integrity_check").fetchall()
        assert ic == [("ok",)], f"integrity_check failed: {ic}"
    finally:
        conn.close()

    # Original thread-local reader handle automatically refreshes via generation counter
    res1 = store1.query(q="SN2026zzzz", limit=5)
    assert res1["total"] == 1
    assert res1["items"][0]["name"] == "SN2026zzzz"

    # Incremental upsert refreshes overlay fingerprint so is_stale() stays False
    recent.write_text(json.dumps([new_item]), encoding="utf-8")
    assert store2.upsert_catalog_items([new_item]) == 1
    assert store1.is_stale([primary, recent]) is False


def test_catalog_engine_recovers_instead_of_returning_empty_on_store_error(tmp_path: Path, monkeypatch) -> None:
    """When CatalogStore.query() raises, CatalogEngine must invoke recovery_cb and
    fall back to recent-catalog.min.json instead of returning total=0."""
    from serve import catalog_engine

    recent_file = tmp_path / "recent-catalog.min.json"
    recent_file.write_text(
        json.dumps([
            {
                "name": "SN2026amtm",
                "discoverdate": [{"value": "2026/12/10"}],
                "claimedtype": [{"value": "SN Ia"}],
                "photolink": "5,0",
                "spectralink": "1",
            }
        ]),
        encoding="utf-8",
    )
    monkeypatch.setattr(catalog_engine, "_runtime_recent_path", lambda: recent_file)

    class _BrokenStore:
        def query(self, **_kwargs):
            raise sqlite3.DatabaseError("database disk image is malformed")

    recovered = {"called": 0}
    eng = catalog_engine.CatalogEngine()
    eng.attach_store(_BrokenStore(), recovery_cb=lambda: recovered.__setitem__("called", recovered["called"] + 1))

    res = eng.query(limit=10)
    assert recovered["called"] == 1
    assert res["total"] == 1
    assert res["items"][0]["name"] == "SN2026amtm"


def test_durable_queue_startup_purge_caps_flooded_backlog(tmp_path: Path) -> None:
    """A flooded queue (>1000 rows from bots/crawlers) must be trimmed on startup."""
    from ingest.durable_enrich_queue import DurableEnrichmentQueue

    db = tmp_path / "enrich_queue.db"
    # Pre-seed 1500 rows directly (800 historical pre-2025 + 700 recent 2026)
    q0 = DurableEnrichmentQueue(db=db)
    now = time.time()
    rows = []
    for i in range(800):
        rows.append((f"SN2015a{i:04d}", 1, 1, "queued", 0, 3, 0, 0.0, 0.0, now - i, now - i, None))
    for i in range(700):
        rows.append((f"SN2026b{i:04d}", 1, 1, "queued", 0, 3, 0, 0.0, 0.0, now - i, now - i, None))
    with q0._conn:
        q0._conn.executemany(
            "INSERT INTO enrich_jobs VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
            rows,
        )
    q0.stop()

    q1 = DurableEnrichmentQueue(db=db)
    try:
        st = q1.stats()
        assert st["pending_total"] == 500
        # Zero pre-2025 rows remain
        pre = q1._conn.execute(
            "SELECT COUNT(*) FROM enrich_jobs WHERE name LIKE 'SN2015%'"
        ).fetchone()[0]
        assert pre == 0
    finally:
        q1.stop()


def test_tns_fetch_page_rejects_html_challenge_instead_of_silent_empty(monkeypatch) -> None:
    """If TNS returns HTTP 200 HTML instead of CSV, _fetch_page must raise a
    clear diagnostic error rather than silently yielding 0 rows."""
    import io
    import pytest
    from ingest import pull_recent, provider_quota

    monkeypatch.setattr(provider_quota, "acquire", lambda *_a, **_kw: None)
    monkeypatch.setattr(provider_quota, "record_success", lambda *_a, **_kw: None)

    class _FakeResp:
        status = 200
        headers = {"Content-Type": "text/html; charset=UTF-8"}

        def read(self):
            return b"<html><title>Access Denied</title><body>Blocked</body></html>"

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

    monkeypatch.setattr(pull_recent.urllib.request, "urlopen", lambda *a, **kw: _FakeResp())
    with pytest.raises(RuntimeError, match="non-CSV"):
        pull_recent._fetch_page("https://www.wis-tns.org/search?format=csv")


def test_rochester_fallback_parsers_produce_valid_tns_rows() -> None:
    """Rochester Astronomy fallback rows must convert cleanly via pull_recent._row()."""
    from ingest import pull_recent

    sndate_html = (
        "<table><tr><td>13:04:00.676</td><td>-11:29:23.37</td><td>2026/12/10.248</td>"
        "<td>2461384.748</td><td>2026/12/10</td><td>2461384</td><td>NGC 4933C</td>"
        "<td>unk</td><td>19.1</td><td>19.1</td>"
        '<td><a href="../supernova.html#2026amwc">AT2026amwc</a></td><td>ATLAS26ozb</td></tr></table>'
    )
    snactive_html = (
        '<table><tr><td><a href="../supernova.html#2026amms">2026amms</a></td>'
        "<td>ESO 217-G14</td><td>11:55:24.475</td><td>-50:18:07.56</td><td>0.0</td>"
        "<td>15.3</td><td>2026/12/07</td><td>Ia</td><td>0.014410</td><td>15.3</td>"
        "<td>2026/12/07</td><td>2026/12/07</td><td>ASAS-SN</td><td>ASASSN-26gm</td></tr></table>"
    )

    d_rows = pull_recent._parse_rochester_sndate(sndate_html, "2026-11-01")
    a_rows = pull_recent._parse_rochester_snactive(snactive_html, "2026-11-01")
    assert len(d_rows) == 1
    assert len(a_rows) == 1
    assert d_rows[0]["Name"] == "AT 2026amwc"
    assert d_rows[0]["Sender"] == "ATLAS"
    assert pull_recent._row(d_rows[0]) is not None
    sn_row = next(iter(a_rows.values()))
    assert sn_row["Name"] == "SN 2026amms"
    assert sn_row["Obj. Type"] == "SN Ia"
    assert sn_row["Redshift"] == "0.014410"
    assert pull_recent._row(sn_row) is not None


def test_recent_names_in_store_cached_and_invalidates_on_upsert(tmp_path: Path, monkeypatch) -> None:
    """/api/transients page=1 must cache existing_names() between writes and invalidate on upsert."""
    from serve import catalog_engine
    from serve.catalog_store import CatalogStore

    def _item(name: str, phot: str = "2,0") -> dict:
        return {
            "name": name,
            "discoverdate": [{"value": "2026/12/10"}],
            "claimedtype": [{"value": "SN Ia"}],
            "photolink": phot,
            "spectralink": "0",
        }

    src = tmp_path / "catalog.min.json"
    src.write_text(json.dumps([_item("SN2026a")]), encoding="utf-8")
    recent_file = tmp_path / "recent-catalog.min.json"
    recent_file.write_text(
        json.dumps([_item("SN2026a"), _item("AT2026b")]),
        encoding="utf-8",
    )
    monkeypatch.setattr(catalog_engine, "_runtime_recent_path", lambda: recent_file)
    monkeypatch.setattr(catalog_engine, "_RECENT_ITEMS_CACHE_KEY", None)
    monkeypatch.setattr(catalog_engine, "_RECENT_IN_STORE_CACHE_KEY", None)

    store = CatalogStore(tmp_path / "catalog.db")
    store.build([src], force=True)

    calls = {"n": 0}
    orig_existing = store.existing_names

    def _counting_existing(names):
        calls["n"] += 1
        return orig_existing(names)

    monkeypatch.setattr(store, "existing_names", _counting_existing)
    eng = catalog_engine.CatalogEngine()
    eng.attach_store(store)

    r1 = eng.query(page=1, limit=5)
    r2 = eng.query(page=1, limit=5)
    r_p2 = eng.query(page=2, limit=5)
    assert calls["n"] == 1, "Repeat page=1 and page=2 must not re-run existing_names()"
    assert r1["total"] == 2
    assert r2["total"] == 2
    assert r_p2["page"] == 1 or r_p2["total"] == 1

    # Upserting AT2026b bumps DB generation + mtime and invalidates the cache.
    store.upsert_catalog_items([_item("AT2026b")])
    assert int(store.stats()["events"]) == 2
    r3 = eng.query(page=1, limit=5)
    assert calls["n"] == 2
    assert r3["total"] == 2
    # Overwriting an existing row must not inflate event_count.
    store.upsert_catalog_items([_item("AT2026b", phot="7,0")])
    assert int(store.stats()["events"]) == 2
    store.close()


def test_durable_queue_force_priority_bypasses_done_ttl(tmp_path: Path) -> None:
    """Explicit ?enrich=1 (priority=True, force=True) must re-queue recently done jobs."""
    from ingest.durable_enrich_queue import DurableEnrichmentQueue

    q = DurableEnrichmentQueue(db=tmp_path / "enrich_queue.db", done_ttl_seconds=3600.0)
    try:
        assert q.enqueue("AT2026aljm", priority=False) is True
        q._finish_ok("AT2026aljm")
        # Passive enqueue within TTL is deduped
        assert q.enqueue("AT2026aljm", priority=False, force=False) is False
        # Explicit user click with force=True, priority=True re-queues immediately
        assert q.enqueue("AT2026aljm", priority=True, force=True) is True
        row = q._conn.execute(
            "SELECT status, priority FROM enrich_jobs WHERE name = ?", ("AT2026aljm",)
        ).fetchone()
        assert row == ("queued", 1)
    finally:
        q.stop()
