"""Tests for all-sky & southern-hemisphere photometry clients:
ASAS-SN Sky Patrol V3, ESA Gaia Photometric Science Alerts, and ATLAS Forced Photometry.
"""
from __future__ import annotations

import math
import sys
from pathlib import Path

_ROOT = str(Path(__file__).resolve().parent.parent)
if _ROOT not in sys.path:
    sys.path.insert(0, _ROOT)

from ingest import asassn, atlas, gaia_alerts


def test_asassn_resolve_guards_coordinates_and_tries_sn_at_prefixes(monkeypatch, tmp_path: Path) -> None:
    monkeypatch.setattr(asassn, "RESOLVE_CACHE_DIR", tmp_path / "resolve")
    queried = []

    def fake_get(url: str, timeout: int = 10):
        queried.append(url)
        if "AT%202026amms" in url:
            return {
                "candidates": [
                    {
                        "type": "transient",
                        "transient_id": 177276,
                        "name": "ASASSN-26gm",
                        "tns_name": "AT 2026amms",
                        "ra": 178.85198,
                        "dec": -50.30210,
                    }
                ]
            }
        return {"candidates": []}

    monkeypatch.setattr(asassn, "_http_get_json", fake_get)
    # Canonical name is SN2026amms, ASAS-SN V3 still indexes it as AT 2026amms
    match = asassn.resolve_asassn_transient("SN2026amms", ra_deg=178.8520, dec_deg=-50.3020, use_cache=True)
    assert match is not None
    assert match["transient_id"] == 177276
    assert any("AT%202026amms" in u for u in queried)

    # Coordinate guard rejects false cross-match > 15 arcsec away
    bad = asassn.resolve_asassn_transient("SN2026amms_far", aliases=["AT 2026amms"], ra_deg=10.0, dec_deg=10.0, use_cache=True)
    assert bad is None


def test_asassn_visit_stacking_quality_mask_window_and_metadata() -> None:
    disc_mjd = 61381.0
    disc_jd = disc_mjd + 2400000.5
    payload = {
        "source": {"id": 177276, "name": "ASASSN-26gm"},
        "flux_unit": "mJy",
        "columns": [
            "jd", "bjd", "image", "camera", "band", "flux_mjy",
            "native_total_flux_err_mjy", "native_quality", "good_image",
            "field", "reference_id", "flux_err_mjy", "reference_index",
        ],
        "transient_meta": {
            "discovery_name": "ASASSN-26gm",
            "classification": "SN Ia",
            "redshift": 0.01441,
            "discovery_jd": disc_jd,
        },
        "rows": [
            # 10 years before explosion -> MUST be excluded by window!
            [2457000.5, 2457000.5, "img0", "bp", "g", 5.0, 0.2, 0, 1, "F1", "ref1", 0.2, 0],
            # Bad quality bit (0x01) -> MUST be excluded!
            [disc_jd + 1.0, disc_jd + 1.0, "img_bad", "bp", "g", 10.0, 0.2, 1, 1, "F1", "ref1", 0.2, 0],
            # good_image == 0 -> MUST be excluded!
            [disc_jd + 1.0, disc_jd + 1.0, "img_bad2", "bp", "g", 10.0, 0.2, 0, 0, "F1", "ref1", 0.2, 0],
            # Pre-discovery non-detection (5 days before discovery, flux ~ 0, err = 0.2 mJy) -> 3-sigma limit!
            [disc_jd - 5.0, disc_jd - 5.0, "img_lim", "bp", "g", 0.1, 0.2, 0, 1, "F1", "ref1", 0.2, 0],
            # 4 dithered 90s exposures on discovery+2d (within 0.01d) -> stacked into ONE detection!
            [disc_jd + 2.001, disc_jd + 2.001, "img1", "bp", "g", 4.0, 0.2, 0, 1, "F1", "ref1", 0.2, 0],
            [disc_jd + 2.002, disc_jd + 2.002, "img2", "bp", "g", 4.0, 0.2, 0, 1, "F1", "ref1", 0.2, 0],
            [disc_jd + 2.003, disc_jd + 2.003, "img3", "bp", "g", 4.0, 0.2, 0, 1, "F1", "ref1", 0.2, 0],
            [disc_jd + 2.004, disc_jd + 2.004, "img4", "bp", "g", 4.0, 0.2, 0, 1, "F1", "ref1", 0.2, 0],
        ],
    }

    meta = asassn.extract_asassn_metadata(payload)
    assert meta["discovery_name"] == "ASASSN-26gm"
    assert meta["claimedtype"] == "SN Ia"
    assert meta["redshift"] == "0.01441"

    photo = asassn.convert_asassn_to_astrocats_photometry(payload, source_alias="5")
    assert len(photo) == 2  # 1 pre-discovery upper limit + 1 stacked detection
    lim, det = photo[0], photo[1]

    assert lim["upperlimit"] is True
    assert lim["kind"] == "non_detection"
    assert lim["band"] == "g"
    # 3 * 0.2 = 0.6 mJy -> 16.40006 - 2.5*log10(0.6) = 16.9547
    assert math.isclose(float(lim["magnitude"]), 16.40006 - 2.5 * math.log10(0.6), abs_tol=1e-3)

    assert det["upperlimit"] is False
    assert det["kind"] == "detection"
    assert det["telescope"] == "ASAS-SN"
    assert det["instrument"] == "bp"
    # Stacked 4 equal exposures: flux = 4.0 mJy, sigma = 0.2 / sqrt(4) = 0.1 mJy
    expected_mag = 16.40006 - 2.5 * math.log10(4.0)
    expected_emag = 1.0857362 * (0.1 / 4.0)
    assert math.isclose(float(det["magnitude"]), expected_mag, abs_tol=1e-3)
    assert math.isclose(float(det["e_magnitude"]), expected_emag, abs_tol=1e-3)


def test_gaia_alerts_id_extraction_index_and_csv_parsing(monkeypatch, tmp_path: Path) -> None:
    assert gaia_alerts.extract_gaia_alert_id(["SN 2019enz", "PS19cys", "Gaia19bty", "ATLAS19ine"]) == "Gaia19bty"
    assert gaia_alerts.extract_gaia_alert_id(["ZTF26abcde"]) is None

    # Test index matching by TNS name and coordinates
    idx_path = tmp_path / "alerts_index.csv"
    idx_path.write_text(
        "Name,Date,RaDeg,DecDeg,AlertMag,HistoricMag,HistoricStdDev,Class,Published,Comment,TNSid\n"
        "Gaia25aef,2025-01-14 23:18:46,31.74006,-46.05037,18.82,,,SN Ia,2025-01-16,,AT2025xyz\n",
        encoding="utf-8",
    )
    monkeypatch.setattr(gaia_alerts, "CACHE_DIR", tmp_path)
    monkeypatch.setattr(gaia_alerts, "INDEX_CACHE_PATH", idx_path)

    assert gaia_alerts.find_gaia_alert_from_index("SN2025xyz") == "Gaia25aef"
    assert gaia_alerts.find_gaia_alert_from_index("AT2025other", ra_deg=31.7401, dec_deg=-46.0504) == "Gaia25aef"
    assert gaia_alerts.find_gaia_alert_from_index("AT2025far", ra_deg=120.0, dec_deg=10.0) is None

    # Test CSV lightcurve parsing (skips null/untrusted/comments, computes Hodgkin+2021 sigma)
    csv_text = """# Lightcurve for alert Gaia25aef
# Date(TCB),JD(TCB),averagemag
2024-12-20 10:00:00,2460664.91667,null
2025-01-01 12:00:00,2460677.00000,untrusted
2025-01-14 23:18:46,2460690.47137,18.82
2025-01-25 06:00:00,2460700.75000,19.15
"""
    photo = gaia_alerts.parse_gaia_lightcurve_csv(csv_text, source_alias="6", gaia_id="Gaia25aef")
    assert len(photo) == 2
    assert photo[0]["band"] == "G"
    assert photo[0]["telescope"] == "Gaia"
    assert math.isclose(float(photo[0]["time"]), 2460690.47137 - 2400000.5, abs_tol=1e-4)
    assert math.isclose(float(photo[0]["magnitude"]), 18.82, abs_tol=1e-4)
    assert 0.01 <= float(photo[0]["e_magnitude"]) <= 0.15


def test_atlas_forced_photometry_raw_and_csv_mad_clipping(monkeypatch, tmp_path: Path) -> None:
    monkeypatch.setattr(atlas, "CACHE_DIR", tmp_path / "atlas_cache")
    monkeypatch.delenv("ATLAS_API_TOKEN", raising=False)
    monkeypatch.delenv("SNE_ATLAS_API_TOKEN", raising=False)

    # Unconfigured without cache returns None immediately
    assert atlas.fetch_atlas_forced_photometry("SN2026test", 10.0, -40.0) is None

    # Raw ATLAS whitespace table with:
    # - 1 rogue cosmic-ray outlier (9999 uJy) in a 4-exposure quad on MJD 60412 (MAD-clipped!)
    # - 1 bad-quality row (err=1) and 1 bad chi/N row (chi/N=50) -> rejected
    # - 1 pre-explosion non-detection night on MJD 60405 -> 3-sigma upper limit
    raw_table = """###MJD          m      dm     uJy    duJy F err chi/N
60405.10000  20.10   0.50     2.0    15.0 o   0  1.10
60405.11000  20.20   0.50    -3.0    15.0 o   0  1.05
60412.10000  17.50   0.05   363.0    12.0 o   0  1.20
60412.11000  17.50   0.05   365.0    12.0 o   0  1.15
60412.12000  17.50   0.05   361.0    12.0 o   0  1.18
60412.13000  13.90   0.05  9999.0    12.0 o   0  1.10
60412.14000  16.00   0.05  1000.0    12.0 o   1  1.10
60412.15000  16.00   0.05  1000.0    12.0 o   0 50.00
"""
    photo = atlas.parse_atlas_forced_photometry(raw_table, source_alias="7")
    assert len(photo) == 2
    lim, det = photo[0], photo[1]

    assert lim["upperlimit"] is True
    assert lim["band"] == "o"
    assert lim["telescope"] == "ATLAS"

    assert det["upperlimit"] is False
    assert det["band"] == "o"
    # Rogue 9999 uJy was MAD-clipped, leaving ~363 uJy -> AB mag = 23.9 - 2.5*log10(363) ≈ 17.50
    expected_mag = 23.9 - 2.5 * math.log10(363.0)
    assert math.isclose(float(det["magnitude"]), expected_mag, abs_tol=0.02)

    # Stacked CSV format also parses cleanly
    csv_table = "MJD,uJy,duJy,F,n\n59139.47,144.50,5.50,c,4\n"
    photo_csv = atlas.parse_atlas_forced_photometry(csv_table, source_alias="7")
    assert len(photo_csv) == 1
    assert photo_csv[0]["band"] == "c"
    assert math.isclose(float(photo_csv[0]["magnitude"]), 23.9 - 2.5 * math.log10(144.5), abs_tol=1e-3)


def test_tns_build_event_dict_all_sky_and_calibrated_spectra(monkeypatch) -> None:
    from ingest import tns as tns_mod

    # Stub out network-facing ALeRCE/Fink/host/dust/TNS-phot calls
    monkeypatch.setattr(tns_mod, "find_ztf_object_by_coords", lambda ra, dec: None)
    monkeypatch.setattr(tns_mod, "find_fink_ztf_object_by_coords", lambda ra, dec: None)
    monkeypatch.setattr(tns_mod, "find_fink_lsst_object_by_coords", lambda ra, dec: None)
    monkeypatch.setattr(tns_mod, "resolve_tns_via_fink", lambda name: None)
    monkeypatch.setattr(tns_mod, "resolve_host_for_coords", lambda ra, dec: None)
    monkeypatch.setattr(tns_mod, "fetch_irsa_dust", lambda ra, dec: None)

    # Mock ASAS-SN V3 (exact V3 columnar schema)
    disc_jd = 61041.0 + 2400000.5  # 2026-01-01
    monkeypatch.setattr(
        tns_mod,
        "resolve_asassn_transient",
        lambda name, aliases=None, ra_deg=None, dec_deg=None: {"transient_id": 99001},
    )
    monkeypatch.setattr(
        tns_mod,
        "get_asassn_transient_lightcurve",
        lambda tid: {
            "source": {"id": tid, "name": "ASASSN-26zz"},
            "flux_unit": "mJy",
            "columns": [
                "jd", "bjd", "image", "camera", "band", "flux_mjy",
                "native_total_flux_err_mjy", "native_quality", "good_image",
                "field", "reference_id", "flux_err_mjy", "reference_index",
            ],
            "transient_meta": {
                "discovery_name": "ASASSN-26zz",
                "classification": "SN Ia",
                "redshift": 0.015,
                "discovery_jd": disc_jd,
            },
            "rows": [
                [disc_jd + 1.0, disc_jd + 1.0, "img1", "bp", "g", 10.0, 0.2, 0, 1, "F1", "ref1", 0.2, 0],
            ],
        },
    )

    # Mock Gaia Science Alerts
    monkeypatch.setattr(
        tns_mod,
        "get_gaia_alert_lightcurve",
        lambda gid: "# Gaia26abc\n# Date(TCB),JD(TCB),averagemag\n2026-01-02 00:00:00,2461002.5,14.20\n",
    )

    # Mock ATLAS Forced Photometry
    monkeypatch.setattr(
        tns_mod,
        "fetch_atlas_forced_photometry",
        lambda name, ra_deg, dec_deg, mjd_min=None, mjd_max=None: "MJD,uJy,duJy,F,n\n61001.0,2000.0,20.0,o,4\n",
    )

    # Mock WISeREP (later epoch + ADS bibcode) and TNS (earlier epoch + duplicate of WISeREP epoch)
    monkeypatch.setattr(tns_mod, "search_wiserep_spectra", lambda name, max_cache_age=3600: [{"id": "w1"}])

    def _fake_wiserep_convert(rows, source_alias="1", max_spectra=50, source_resolver=None):
        assert max_spectra >= 20
        pub_alias = source_resolver("2026ApJ...999L..01A") if source_resolver else source_alias
        return [{
            "time": "61005.00000",
            "u_time": "MJD",
            "u_wavelengths": "Angstrom",
            "u_fluxes": "erg/s/cm^2/Angstrom",
            "telescope": "Magellan-Baade",
            "instrument": "IMACS",
            "data": [["4000.0", "1.20e-15"], ["5000.0", "1.40e-15"]],
            "source": f"{source_alias},{pub_alias}",
        }]

    monkeypatch.setattr(tns_mod, "convert_wiserep_to_astrocats_spectra", _fake_wiserep_convert)
    monkeypatch.setattr(tns_mod, "search_tns_spectra", lambda name, max_cache_age=3600: [{"id": "t1"}])
    monkeypatch.setattr(
        tns_mod,
        "convert_tns_to_astrocats_spectra",
        lambda rows, source_alias="1", max_spectra=50: [
            # Earlier epoch -> should sort before 61005.0
            {
                "time": "61001.00000",
                "u_time": "MJD",
                "u_wavelengths": "Angstrom",
                "u_fluxes": "Uncalibrated",
                "telescope": "LCO-2m",
                "instrument": "FLOYDS-S",
                "data": [["4100.0", "10.0"], ["5100.0", "12.0"]],
                "source": source_alias,
            },
            # Same epoch/instrument as WISeREP but uncalibrated -> WISeREP calibrated copy must win
            {
                "time": "61005.00000",
                "u_time": "MJD",
                "u_wavelengths": "Angstrom",
                "u_fluxes": "Uncalibrated",
                "telescope": "Magellan-Baade",
                "instrument": "IMACS",
                "data": [["4000.0", "1.0"], ["5000.0", "1.1"]],
                "source": source_alias,
            },
        ],
    )

    row = {
        "name_prefix": "SN",
        "name": "2026zzz",
        "ra": "168.0",
        "declination": "-35.0",
        "discoverydate": "2026-01-01 00:00:00",
        "internal_names": "Gaia26abc",
        "type": "SN Ia",
    }
    cname, wrapped = tns_mod.build_event_dict(
        row,
        enrich_alerce=True,
        enrich_wiserep=True,
        enrich_tns_spectra=True,
        tns_photometry_result={"status": "empty", "detections": [], "upper_limits": []},
    )

    assert cname == "SN2026zzz"
    event = wrapped[cname]
    ingest_map = event["photometry_ingest"]
    assert ingest_map["asassn"]["status"] == "ok"
    assert ingest_map["gaia"]["status"] == "ok"
    assert ingest_map["atlas"]["status"] == "ok"

    bands = {p.get("band") for p in event["photometry"]}
    assert {"g", "G", "o"}.issubset(bands)
    # Peak mag derived from brightest point (ASAS-SN g ~12.2 or 13.5 depending on flux->mag)
    assert event.get("maxappmag")

    # Spectra sorted chronologically & calibrated WISeREP copy preserved over uncalibrated TNS duplicate
    specs = event["spectra"]
    assert len(specs) == 2
    assert float(specs[0]["time"]) < float(specs[1]["time"])
    assert specs[1]["u_fluxes"] == "erg/s/cm^2/Angstrom"

    bibcodes = {s.get("bibcode") for s in event["sources"] if s.get("bibcode")}
    assert "2017PASP..129j4502K" in bibcodes
    assert "2021A&A...652A..76H" in bibcodes
    assert "2018PASP..130f4505T" in bibcodes
    assert "2026ApJ...999L..01A" in bibcodes


def test_tns_build_event_dict_stub_mode_skips_network_sources(monkeypatch) -> None:
    from ingest import tns as tns_mod

    def _boom(*args, **kwargs):
        raise AssertionError("Should not invoke enrichment network helper in stub mode")

    monkeypatch.setattr(tns_mod, "resolve_asassn_transient", _boom)
    monkeypatch.setattr(tns_mod, "get_gaia_alert_lightcurve", _boom)
    monkeypatch.setattr(tns_mod, "fetch_atlas_forced_photometry", _boom)

    row = {
        "name_prefix": "AT",
        "name": "2026stub",
        "ra": "10.0",
        "declination": "-20.0",
        "discoverydate": "2026-01-01 00:00:00",
        "internal_names": "Gaia26stub",
    }
    cname, wrapped = tns_mod.build_event_dict(
        row,
        enrich_alerce=False,
        enrich_wiserep=False,
        enrich_tns_spectra=False,
        tns_photometry_result={"status": "empty", "detections": [], "upper_limits": []},
    )
    assert cname == "AT2026stub"
    event = wrapped[cname]
    assert "asassn" not in event.get("photometry_ingest", {})
    assert "gaia" not in event.get("photometry_ingest", {})
    assert "atlas" not in event.get("photometry_ingest", {})

