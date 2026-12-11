from __future__ import annotations

import datetime
import json
import subprocess
from pathlib import Path

from serve import agent_relay, api_render, catalog_store, faq_render, sitemaps


def test_catalog_store_census_updates_live_after_upsert(tmp_path: Path) -> None:
    db_path = tmp_path / "catalog.db"
    primary = tmp_path / "catalog.min.json"
    primary.write_text(
        json.dumps([
            {
                "name": "SN2026aaa",
                "discoverdate": [{"value": "2026/11/01"}],
                "claimedtype": [{"value": "Ia"}],
                "photolink": "12",
                "spectralink": "2",
            },
            {
                "name": "SN2025bbb",
                "discoverdate": [{"value": "2025/05/10"}],
                "claimedtype": [{"value": "II"}],
                "photolink": "0",
                "spectralink": "0",
            },
        ]),
        encoding="utf-8",
    )

    store = catalog_store.CatalogStore(db_path)
    assert store.build([primary]) is True
    c1 = store.census()
    assert c1["events"] == 2
    assert c1["events_with_photometry"] == 1
    assert c1["events_with_spectra"] == 1
    assert c1["photometry_points"] == 12
    assert c1["spectra_count"] == 2
    assert c1["latest_discovery_date"] == "2026-11-01"

    store.upsert_catalog_items([
        {
            "name": "AT2026amwh",
            "discoverdate": [{"value": "2026/12/10"}],
            "claimedtype": [{"value": "Candidate"}],
            "photolink": "5",
            "spectralink": "1",
        }
    ])
    c2 = store.census()
    assert c2["events"] == 3
    assert c2["events_with_photometry"] == 2
    assert c2["events_with_spectra"] == 2
    assert c2["photometry_points"] == 17
    assert c2["spectra_count"] == 3
    assert c2["latest_discovery_date"] == "2026-12-10"
    store.close()


def test_sitemaps_reads_live_catalog_db_without_catalog_min_json(monkeypatch, tmp_path: Path) -> None:
    runtime_dir = tmp_path / "runtime"
    runtime_dir.mkdir(parents=True)
    db_path = runtime_dir / "catalog.db"
    primary = tmp_path / "seed.json"
    primary.write_text(
        json.dumps([
            {
                "name": "AT2026amwh",
                "discoverdate": [{"value": "2026/12/10"}],
                "photometry": 3,
                "claimedtype": [{"value": "Ia"}],
            },
            {
                "name": "SN1987A",
                "discoverdate": [{"value": "1987/02/24"}],
                "photometry": 500,
                "claimedtype": [{"value": "II"}],
            },
        ]),
        encoding="utf-8",
    )
    store = catalog_store.CatalogStore(db_path)
    assert store.build([primary]) is True
    store.close()

    monkeypatch.setenv("SNE_RUNTIME_DIR", str(runtime_dir))
    monkeypatch.setattr(sitemaps, "CATALOG_PATH", tmp_path / "missing/catalog.min.json")
    sitemaps.invalidate_sitemap_cache()

    current_xml = sitemaps.get_sitemap("sitemap_current.xml")
    assert current_xml is not None
    assert b"https://sne.space/sne/AT2026amwh/" in current_xml

    hist_xml = sitemaps.get_sitemap("sitemap_historical_1.xml")
    assert hist_xml is not None
    assert b"https://sne.space/sne/SN1987A/" in hist_xml


def test_faq_and_api_docs_use_live_catalog_stats(monkeypatch, tmp_path: Path) -> None:
    runtime_dir = tmp_path / "runtime"
    runtime_dir.mkdir(parents=True)
    (runtime_dir / "catalog-stats.json").write_text(
        json.dumps({"total": 123456, "spectra_count": 25000, "photometry_points": 750000}),
        encoding="utf-8",
    )
    monkeypatch.setenv("SNE_RUNTIME_DIR", str(runtime_dir))

    cur_year = str(datetime.datetime.now(datetime.timezone.utc).year)
    faq_html = faq_render.render_faq_page()
    assert "123,456" in faq_html
    assert "110,222" not in faq_html
    assert f"1000 AD to {cur_year}+" in faq_html

    api_html = api_render.render_api_docs_page()
    assert "123,456+" in api_html
    assert "110,000+" not in api_html


def test_agent_relay_no_hardcoded_laptop_path_or_frozen_fallback_date() -> None:
    assert "/Users/haseeb" not in str(agent_relay.AI_LOGS_DIR)
    ts = agent_relay._clean_iso_timestamp(None)
    today_prefix = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT")
    assert ts.startswith(today_prefix)


def test_statistics_page_uses_live_api_not_404_snippets() -> None:
    stats_html = (Path(__file__).resolve().parent.parent / "serve/www/statistics/index.html").read_text(encoding="utf-8")
    assert "/api/catalog-stats" in stats_html
    assert "info-snippets" not in stats_html


def test_homepage_php_syntax_valid() -> None:
    index_php = Path(__file__).resolve().parent.parent / "serve/www/index.php"
    res = subprocess.run(["php", "-l", str(index_php)], capture_output=True, text=True)
    assert res.returncode == 0, res.stderr


def test_bulk_upsert_does_not_throw_ioerr_lock_or_starve_concurrent_readers(tmp_path: Path) -> None:
    import threading
    import time

    seed = tmp_path / "seed.json"
    seed.write_text(
        json.dumps([
            {"name": f"SN202{i % 5}{i:04d}", "alias": [{"value": f"ZTF20{i:05d}"}], "discoverdate": [{"value": "2024/01/01"}]}
            for i in range(2000)
        ]),
        encoding="utf-8",
    )
    store = catalog_store.CatalogStore(tmp_path / "catalog.db")
    assert store.build([seed]) is True

    stop = threading.Event()
    errors: list[str] = []
    max_read_ms = 0.0

    def _reader() -> None:
        nonlocal max_read_ms
        while not stop.is_set():
            t0 = time.time()
            try:
                res = store.query(limit=25)
                if res["total"] <= 0:
                    errors.append("empty_total")
            except Exception as exc:
                errors.append(str(exc))
            max_read_ms = max(max_read_ms, (time.time() - t0) * 1000.0)
            time.sleep(0.005)

    rt = threading.Thread(target=_reader, daemon=True)
    rt.start()
    time.sleep(0.03)
    try:
        batch = [
            {"name": f"AT2026c{i:04d}", "alias": [{"value": f"2026c{i:04d}"}], "discoverdate": [{"value": "2026/12/10"}]}
            for i in range(600)
        ]
        t0 = time.time()
        upserted = store.upsert_catalog_items(batch)
        elapsed_ms = (time.time() - t0) * 1000.0
    finally:
        stop.set()
        rt.join(timeout=2.0)
        store.close()

    assert upserted == 600
    assert errors == []
    assert elapsed_ms < 5000.0
    assert max_read_ms < 1000.0


def test_existing_names_batched_lookup_fast_for_3000_recent_rows(tmp_path: Path) -> None:
    import time
    from serve import catalog_store

    seed = tmp_path / "seed.json"
    seed.write_text(
        json.dumps([{"name": f"AT2026r{i:04d}", "discoverdate": [{"value": "2026/12/10"}]} for i in range(500)]),
        encoding="utf-8",
    )
    store = catalog_store.CatalogStore(tmp_path / "catalog.db")
    assert store.build([seed]) is True
    try:
        probe = [f"AT2026r{i:04d}" for i in range(3000)]
        t0 = time.time()
        found = store.existing_names(probe)
        elapsed_ms = (time.time() - t0) * 1000.0
    finally:
        store.close()

    assert len(found) == 500
    assert "AT2026r0000" in found
    assert "AT2026r2999" not in found
    assert elapsed_ms < 500.0


def test_cone_search_incrementally_refreshes_runtime_overlays(monkeypatch, tmp_path: Path) -> None:
    from serve import cone_search

    data_dir = tmp_path / "data"
    data_dir.mkdir()
    rt_dir = tmp_path / "runtime"
    rt_dir.mkdir()
    (data_dir / "catalog.min.json").write_text(
        json.dumps([
            {"name": "SN2026old", "ra": [{"value": "10:00:00"}], "dec": [{"value": "+10:00:00"}], "discoverdate": [{"value": "2026/11/08"}]}
        ]),
        encoding="utf-8",
    )
    monkeypatch.setenv("SNE_DATA_DIR", str(data_dir))
    monkeypatch.setenv("SNE_RUNTIME_DIR", str(rt_dir))
    monkeypatch.setattr(cone_search, "_BAKED_CAT", data_dir / "catalog.min.json")
    monkeypatch.setattr(cone_search, "_SPATIAL_INDEX", [])
    monkeypatch.setattr(cone_search, "_SPATIAL_SEEN", set())
    monkeypatch.setattr(cone_search, "_OVERLAY_SIGS", {})
    monkeypatch.setattr(cone_search, "_LAST_OVERLAY_CHECK", 0.0)
    monkeypatch.setattr(cone_search, "_INDEX_INITIALIZED", False)

    assert cone_search.init_cone_index() == 1

    # Now pull_recent writes a brand-new Dec 2026 discovery to recent-catalog.min.json
    (rt_dir / "recent-catalog.min.json").write_text(
        json.dumps([
            {"name": "AT2026alze", "ra": [{"value": "09:46:41.88"}], "dec": [{"value": "-24:32:11.8"}], "discoverdate": [{"value": "2026/12/05"}]}
        ]),
        encoding="utf-8",
    )
    monkeypatch.setattr(cone_search, "_LAST_OVERLAY_CHECK", 0.0)
    assert cone_search.init_cone_index() == 2
