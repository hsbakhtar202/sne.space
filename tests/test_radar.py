from __future__ import annotations

import json
from datetime import datetime, timezone
from pathlib import Path

from serve import radar


def _write_event(epoch_dir: Path, name: str, payload: dict) -> None:
    epoch_dir.mkdir(parents=True, exist_ok=True)
    (epoch_dir / f"{name}.json").write_text(json.dumps({name: payload}), encoding="utf-8")


def test_observability_excludes_twilight_and_sun_targets() -> None:
    dec11 = datetime(2026, 12, 11, 10, 0, tzinfo=timezone.utc)
    targets = [
        # SN2026acpj: RA=19:23:31 (290.88 deg), Dec=+43:58:57 — only high during civil/nautical twilight
        {"name": "SN2026acpj", "ra_deg": 290.879, "dec_deg": 43.983},
        # Right next to the Sun on Dec 11 (RA ~ 17h15m = 258.75 deg, Dec ~ -23 deg)
        {"name": "SUN_PROX", "ra_deg": 258.75, "dec_deg": -23.0},
        # Transits directly overhead at Keck midnight on Dec 11 (RA ~ 05h00m = 75 deg, Dec=+20 deg)
        {"name": "OVERHEAD", "ra_deg": 75.0, "dec_deg": 20.0},
        # Deep southern target invisible from Keck, visible from Paranal
        {"name": "DEEP_SOUTH", "ra_deg": 75.0, "dec_deg": -70.0},
    ]

    keck = {t["name"]: t for t in radar.compute_observability_for_targets(targets, obs_key="keck", now=dec11)}
    assert keck["SN2026acpj"]["observable_hours"] == 0.0
    assert keck["SN2026acpj"]["is_observable_tonight"] is False
    assert keck["SUN_PROX"]["observable_hours"] == 0.0
    assert keck["SUN_PROX"]["min_airmass"] is None
    assert keck["OVERHEAD"]["is_observable_tonight"] is True
    assert 7.0 <= keck["OVERHEAD"]["observable_hours"] <= keck["OVERHEAD"]["dark_night_hours"] <= 11.0
    assert keck["OVERHEAD"]["min_airmass"] == 1.0
    assert keck["DEEP_SOUTH"]["observable_hours"] == 0.0
    assert keck["DEEP_SOUTH"]["is_observable_tonight"] is False

    paranal = {t["name"]: t for t in radar.compute_observability_for_targets(targets, obs_key="paranal", now=dec11)}
    assert paranal["DEEP_SOUTH"]["is_observable_tonight"] is True
    assert paranal["DEEP_SOUTH"]["observable_hours"] >= 4.0


def test_scan_uses_sne_data_dir_and_discoverymag_fallback_and_isolated_cache(monkeypatch, tmp_path: Path) -> None:
    epoch_dir = tmp_path / "sne-2025-2029"
    now = datetime.now(timezone.utc)
    today_str = now.strftime("%Y/%m/%d")
    now_mjd = 40587.0 + now.timestamp() / 86400.0

    # 1. Brand-new TNS alert with only an upper-limit non-detection + discoverymag
    _write_event(epoch_dir, "AT2026fresh", {
        "name": "AT2026fresh",
        "ra": [{"value": "05:00:00.000"}],
        "dec": [{"value": "+20:00:00.00"}],
        "discoverdate": [{"value": today_str}],
        "discoverymag": [{"value": "17.9", "band": "g-Sloan", "time": f"{now_mjd:.5f}"}],
        "photometry": [
            {"time": f"{now_mjd - 10:.5f}", "magnitude": "20.5", "band": "cyan-ATLAS", "upperlimit": True}
        ],
    })
    # 2. Fading 90-day-old SN with bright historical mag < 18.5
    _write_event(epoch_dir, "SN2026fade", {
        "name": "SN2026fade",
        "ra": [{"value": "05:10:00.000"}],
        "dec": [{"value": "+20:00:00.00"}],
        "claimedtype": [{"value": "Ia"}],
        "discoverdate": [{"value": "2026/09/10"}],
        "photometry": [
            {"time": f"{now_mjd - 90:.5f}", "magnitude": "16.5", "band": "r"}
        ],
    })
    # 3. Extinguished 400-day-old SN that should be excluded from live radar
    _write_event(epoch_dir, "SN2025dead", {
        "name": "SN2025dead",
        "ra": [{"value": "05:20:00.000"}],
        "dec": [{"value": "+20:00:00.00"}],
        "claimedtype": [{"value": "Ia"}],
        "discoverdate": [{"value": "2025/10/01"}],
        "photometry": [
            {"time": f"{now_mjd - 400:.5f}", "magnitude": "15.2", "band": "r"}
        ],
    })

    monkeypatch.setenv("SNE_DATA_DIR", str(tmp_path))
    radar.invalidate_radar_cache()

    # Small limit call must NOT poison cache for larger calls
    one = radar.scan_catalog_targets(limit=1)
    assert len(one) == 1
    assert one[0]["name"] == "AT2026fresh"

    all_recent = radar.scan_catalog_targets(limit=50)
    names = [r["name"] for r in all_recent]
    assert "AT2026fresh" in names
    assert "SN2026fade" in names
    assert "SN2025dead" not in names

    # Render page on "all" filter and verify fading target does NOT say "Active Transient"
    html_all = radar.render_radar_page(obs_key="keck", filter_mode="all")
    assert "AT2026fresh" in html_all
    assert "Late-Phase / Fading" in html_all
    assert "SN2025dead" not in html_all

    # Render page on "bright" filter: active bright AT2026fresh is shown; 90d fading SN2026fade is excluded
    html_bright = radar.render_radar_page(obs_key="keck", filter_mode="bright")
    assert "AT2026fresh" in html_bright
    assert "SN2026fade" not in html_bright


def test_radar_reads_fresh_discoveries_from_catalog_db_without_json_files(monkeypatch, tmp_path: Path) -> None:
    from serve import catalog_store

    runtime_dir = tmp_path / "runtime"
    runtime_dir.mkdir(parents=True)
    empty_data = tmp_path / "empty_data"
    (empty_data / "sne-2025-2029").mkdir(parents=True)

    today_str = datetime.now(timezone.utc).strftime("%Y/%m/%d")
    seed = tmp_path / "seed.json"
    seed.write_text(
        json.dumps([
            {
                "name": "AT2026amwh",
                "ra": [{"value": "05:00:00.000"}],
                "dec": [{"value": "+20:00:00.00"}],
                "discoverdate": [{"value": today_str}],
                "maxappmag": [{"value": "17.8"}],
                "claimedtype": [{"value": "unclassified"}],
            }
        ]),
        encoding="utf-8",
    )
    store = catalog_store.CatalogStore(runtime_dir / "catalog.db")
    assert store.build([seed]) is True
    store.close()

    monkeypatch.setenv("SNE_RUNTIME_DIR", str(runtime_dir))
    monkeypatch.setenv("SNE_DATA_DIR", str(empty_data))
    radar.invalidate_radar_cache()

    targets = radar.scan_catalog_targets(limit=50)
    assert any(t["name"] == "AT2026amwh" for t in targets)
    rec = next(t for t in targets if t["name"] == "AT2026amwh")
    assert rec["lifecycle"] == "active"
    assert rec["days_since_obs"] <= 1
    assert rec["latest_mag"] == 17.8

    html = radar.render_radar_page(obs_key="keck", filter_mode="discoveries")
    assert "AT2026amwh" in html
    assert "Fresh Discoveries (&lt;30d) (1)" in html
