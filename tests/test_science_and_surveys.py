"""Tests for Swift UVOT/SOUSA, Pan-STARRS/YSE DR1, all-sky backfill, pure-stdlib
astrophysics analysis engine, MCP tool registration, and upgraded event renderer."""
from __future__ import annotations

import json
import math
from pathlib import Path

from ingest import backfill_all_sky, panstarrs_yse, swift_uvot
from serve import astro_analysis, event_render, server
from serve.agent_relay import MCP_TOOLS


def test_swift_sousa_ranking_and_parser() -> None:
    # Prefer galaxy-subtracted over nogalsub, and newest pipeline version
    assert swift_uvot._filename_rank("SN2024ggi_uvotB24.5.dat") > swift_uvot._filename_rank("SN2024ggi_uvotB23.1.dat")
    assert swift_uvot._filename_rank("SN2024ggi_uvotB15.1.dat") > swift_uvot._filename_rank("SN2024ggi_uvotB25.0.nogalsub.dat")

    sample_dat = """# SN2024ggi magnitudes from Swift UVOT
# Filter MJD[days] Mag MagErr 3SigMagLim 0.98SatLim[mag] Rate[c/s] RateErr[c/s] Ap[arcsec] Frametime[s] Exp[s] Telapse[s]
UVW2     60412.1000    NULL    NULL  19.405  11.096   0.090   0.053  3.0  0.0110     314.73     319.78
UVM2     60412.5000  13.120   0.045  19.200  11.000  42.100   1.200  5.0  0.0110     200.00     202.00
V        60413.0000  12.481   0.030  17.814  11.615 145.726   4.014  5.0  0.0110      74.58      75.77
"""
    photo = swift_uvot.parse_sousa_lightcurve(sample_dat, source_alias="9")
    assert len(photo) == 3
    lim, uvm2, vband = photo[0], photo[1], photo[2]
    assert lim["band"] == "UVW2"
    assert lim["upperlimit"] is True
    assert lim["upperlimitsigma"] == "3"
    assert math.isclose(float(lim["magnitude"]), 19.405, abs_tol=1e-4)

    assert uvm2["band"] == "UVM2"
    assert uvm2["upperlimit"] is False
    assert uvm2["telescope"] == "Swift"
    assert uvm2["instrument"] == "UVOT"
    assert uvm2["system"] == "Vega"
    assert math.isclose(float(uvm2["magnitude"]), 13.120, abs_tol=1e-4)
    assert math.isclose(float(uvm2["e_magnitude"]), 0.045, abs_tol=1e-4)
    assert vband["band"] == "V"


def test_yse_dr1_snana_parser_and_lasair_unconfigured(monkeypatch, tmp_path: Path) -> None:
    sample_snana = """SURVEY: YSE
SNID: 2020abim
SPEC_CLASS: SN Ia
REDSHIFT_FINAL: 0.0312 +- 0.005 (SN)
VETTED_HOST_GALAXY_NAME: NGC 1234
VARLIST: MJD FLT FIELD FLUXCAL FLUXCALERR MAG MAGERR
OBS: 59100.250 g 101 1000.0 20.0 20.00 0.022
OBS: 59101.250 r 101 2500.0 25.0 19.01 0.011
OBS: 59102.250 i 101 1800.0 30.0 19.36 0.018
OBS: 59102.300 X 101 1500.0 30.0 19.56 0.020
OBS: 59103.250 z 101 10.0 20.0 NA NA
"""
    meta, photo_ps1 = panstarrs_yse.parse_yse_snana_lightcurve(sample_snana, source_alias="4", include_ztf=False)
    assert meta["claimedtype"] == "SN Ia"
    assert meta["host"] == "NGC 1234"
    assert math.isclose(float(meta["redshift"]), 0.0312, abs_tol=1e-5)

    # ZTF X row excluded by default, PS1 g/r/i + z upper limit included
    bands = [p["band"] for p in photo_ps1]
    assert bands == ["g", "r", "i", "z"]
    assert all(p["telescope"] == "Pan-STARRS1" for p in photo_ps1)
    assert photo_ps1[-1]["upperlimit"] is True

    _, photo_all = panstarrs_yse.parse_yse_snana_lightcurve(sample_snana, source_alias="4", include_ztf=True)
    assert len(photo_all) == 5

    # Lasair without token returns (None, []) cleanly
    monkeypatch.setattr(panstarrs_yse, "LASAIR_CACHE_DIR", tmp_path / "lasair")
    monkeypatch.delenv("LASAIR_API_TOKEN", raising=False)
    monkeypatch.delenv("SNE_LASAIR_API_TOKEN", raising=False)
    oid, lphoto = panstarrs_yse.fetch_lasair_photometry("SN2026test", 180.0, 20.0)
    assert oid is None and lphoto == []

    # Lasair forcedphot + Sherlock parsers handle real Lasair schemas
    lasair_payload = {
        "objectId": "ZTF23aaklqou",
        "candidates": [{"jd": 2460280.5, "fid": 1, "magpsf": 15.2, "sigmapsf": 0.04}],
        "forcedphot": [
            {"jd": 2460288.5, "fid": 1, "forcediffimflux": 1000.0, "forcediffimfluxunc": 20.0, "magzpsci": 26.3},
            {"jd": 2460200.5, "fid": 2, "forcediffimflux": 5.0, "forcediffimfluxunc": 25.0, "magzpsci": 26.3},
        ],
    }
    oid_p, lp = panstarrs_yse.parse_lasair_object_payload(lasair_payload, source_alias="8")
    assert oid_p == "ZTF23aaklqou"
    assert len(lp) == 3
    assert lp[0]["upperlimit"] is True and lp[0]["band"] == "r"
    assert lp[2]["upperlimit"] is False and math.isclose(float(lp[2]["magnitude"]), 26.3 - 2.5 * math.log10(1000.0), abs_tol=1e-3)

    sh_payload = {
        "classifications": {"transient_00000": ["SN", "Associated with <em>NGC3621</em> at 6.7 Mpc."]},
        "crossmatches": [{
            "association_type": "SN",
            "catalogue_table_name": "NED D/LASR",
            "catalogue_object_id": "NGC3621",
            "separationArcsec": 110.05,
            "physical_separation_kpc": 3.59,
            "direct_distance": 6.73,
            "z": 0.002,
        }],
    }
    sh = panstarrs_yse.parse_lasair_sherlock_payload(sh_payload)
    assert sh is not None
    assert sh["classification"] == "SN"
    assert sh["host"] == "NGC3621"
    assert math.isclose(sh["direct_distance_mpc"], 6.73, abs_tol=1e-3)
    assert "<em>" not in sh["description"]


def test_backfill_all_sky_candidate_priority_and_dry_run(tmp_path: Path) -> None:
    sub = tmp_path / "sne-2024-2024"
    sub.mkdir()
    # Southern classified bright SN missing asassn/swift_uvot -> highest priority
    (sub / "SN2024south.json").write_text(json.dumps({
        "SN2024south": {
            "name": "SN2024south",
            "claimedtype": [{"value": "II"}],
            "discoverdate": [{"value": "2024/04/11"}],
            "ra": [{"value": "11:18:22.0"}],
            "dec": [{"value": "-32:50:15.0"}],
            "maxappmag": [{"value": "12.5"}],
            "photometry": [{"time": "60412.0", "band": "o", "magnitude": "18.9"}],
        }
    }), encoding="utf-8")
    # Northern unclassified faint candidate -> lower priority
    (sub / "AT2024north.json").write_text(json.dumps({
        "AT2024north": {
            "name": "AT2024north",
            "discoverdate": [{"value": "2024/05/01"}],
            "ra": [{"value": "14:00:00.0"}],
            "dec": [{"value": "+45:00:00.0"}],
            "maxappmag": [{"value": "20.2"}],
            "photometry": [{"time": "60430.0", "band": "g", "magnitude": "20.2"}],
        }
    }), encoding="utf-8")
    # Already upgraded event -> skipped
    (sub / "SN2024done.json").write_text(json.dumps({
        "SN2024done": {
            "name": "SN2024done",
            "claimedtype": [{"value": "Ia"}],
            "discoverdate": [{"value": "2024/06/01"}],
            "photometry_ingest": {"asassn": {"status": "ok"}, "swift_uvot": {"status": "empty"}},
            "spectra": [{"time": "60460.0", "u_fluxes": "erg/s/cm^2/Angstrom", "data": [["5000", "1e-15"]]}],
        }
    }), encoding="utf-8")

    res = backfill_all_sky.run_backfill(
        root=tmp_path,
        years={2024},
        dry_run=True,
        resume=False,
        checkpoint_path=tmp_path / "ckpt.json",
    )
    assert res["total_candidates"] == 2
    assert res["sample"][0]["name"] == "SN2024south"
    assert res["sample"][1]["name"] == "AT2024north"

    south_only = backfill_all_sky.collect_candidates(tmp_path, years={2024}, southern_only=True)
    assert [c[1] for c in south_only] == ["SN2024south"]


def test_bazin_lightcurve_fit_recovers_peak_and_dm15() -> None:
    # Synthesize a clean Type Ia-like Bazin light curve (peak ~ MJD 60000, m_peak ~ 14.0)
    t0_true = 59994.0
    tr_true = 4.0
    tf_true = 24.0
    dt_max_true = tr_true * math.log(tf_true / tr_true - 1.0)
    t_max_true = t0_true + dt_max_true
    f_peak_true = astro_analysis._bazin_flux(t_max_true, 2.0, 0.0, t0_true, tr_true, tf_true)
    m_zero = 14.0 + 2.5 * math.log10(f_peak_true)

    phot = []
    for k in range(-12, 46, 2):
        t = t_max_true + k
        f = astro_analysis._bazin_flux(t, 2.0, 0.0, t0_true, tr_true, tf_true)
        if f > 0.01:
            m = m_zero - 2.5 * math.log10(f)
            phot.append({
                "time": f"{t:.3f}",
                "band": "g",
                "magnitude": f"{m:.4f}",
                "e_magnitude": "0.03",
                "upperlimit": False,
            })

    ev = {"redshift": [{"value": "0.01"}], "lumdist": [{"value": "43.0"}], "ebv": [{"value": "0.02"}], "photometry": phot}
    fit = astro_analysis.fit_bazin_lightcurve("SN2026synth", ev, band="g")
    assert "error" not in fit
    assert math.isclose(fit["t_max_mjd"], t_max_true, abs_tol=0.6)
    assert math.isclose(fit["m_peak_app"], 14.0, abs_tol=0.06)
    assert fit["delta_m15_mag"] is not None and 0.4 < fit["delta_m15_mag"] < 2.0
    assert fit["m_peak_abs_dered"] is not None
    assert len(fit["fit_curve_mjd_mag"]) >= 20


def test_blackbody_sed_recovers_temperature_and_bolometric_luminosity() -> None:
    # Synthesize a 10,000 K blackbody with R = 1.0e15 cm at d_L = 10 Mpc, z = 0, E(B-V) = 0.10
    temp_true = 10000.0
    r_true = 1.0e15
    dl_mpc = 10.0
    dl_cm = dl_mpc * astro_analysis.MPC_TO_CM
    omega_true = (r_true / dl_cm) ** 2
    ebv_true = 0.10
    l_bol_true = 4.0 * math.pi * (r_true ** 2) * astro_analysis.SIGMA_SB * (temp_true ** 4)

    phot = []
    for band in ("UVW1", "B", "g", "V", "r", "i"):
        lam_a, r_lam, vega_ab = astro_analysis.FILTER_TABLE[band]
        flam_intrinsic = omega_true * math.pi * astro_analysis._planck_blam_cgs_per_angstrom(lam_a, temp_true)
        m_ab_intrinsic = -2.5 * math.log10(flam_intrinsic / astro_analysis._ab_flam0(lam_a))
        m_ab_obs = m_ab_intrinsic + r_lam * ebv_true
        phot.append({
            "time": "60500.25",
            "band": band,
            "magnitude": f"{m_ab_obs:.4f}",
            "e_magnitude": "0.03",
            "system": "AB",
            "upperlimit": False,
        })

    ev = {"redshift": [{"value": "0.0"}], "lumdist": [{"value": str(dl_mpc)}], "ebv": [{"value": str(ebv_true)}], "photometry": phot}
    res = astro_analysis.compute_bolometric_sed("SN2026bb", ev)
    assert "error" not in res
    assert res["n_epochs"] == 1
    ep = res["epochs"][0]
    assert math.isclose(ep["temp_k"], temp_true, rel_tol=0.03)
    assert math.isclose(ep["l_bol_erg_s"], l_bol_true, rel_tol=0.06)
    assert math.isclose(ep["radius_cm"], r_true, rel_tol=0.06)


def test_measure_spectral_lines_recovers_si_ii_velocity() -> None:
    # Synthesize a Type Ia spectrum at z = 0.02 with a Si II 6355 trough at v_ej = 11,000 km/s
    z = 0.02
    v_true = 11000.0
    beta = v_true / astro_analysis.C_KMS
    lam_trough_rest = 6355.0 * math.sqrt((1.0 - beta) / (1.0 + beta))
    data = []
    for i in range(500):
        lam_rest = 4000.0 + i * 7.0  # 4000 to 7493 A rest frame
        # Smooth continuum with Gaussian Si II absorption (depth 45%, sigma 55 A)
        flux = 1.0e-15 * (1.0 - 0.45 * math.exp(-0.5 * ((lam_rest - lam_trough_rest) / 55.0) ** 2))
        lam_obs = lam_rest * (1.0 + z)
        data.append([f"{lam_obs:.2f}", f"{flux:.4e}"])

    ev = {
        "redshift": [{"value": str(z)}],
        "spectra": [{
            "time": "60500.0",
            "telescope": "Keck-I",
            "instrument": "LRIS",
            "u_wavelengths": "Angstrom",
            "u_fluxes": "erg/s/cm^2/Angstrom",
            "observer": "J. Doe",
            "airmass": "1.15",
            "publish": "2026ApJ...999L..01A",
            "data": data,
        }],
    }
    res = astro_analysis.measure_spectral_lines("SN2026ia", ev, epoch_index=0)
    assert "error" not in res
    si_hits = [m for m in res["detected_lines"] if m["line"] == "Si II 6355"]
    assert len(si_hits) == 1
    assert math.isclose(si_hits[0]["velocity_kms"], v_true, abs_tol=200.0)
    assert si_hits[0]["pew_angstrom"] > 40.0

    # Also test summarize_spectra_catalog
    cat = astro_analysis.summarize_spectra_catalog("SN2026ia", ev)
    assert cat["total_spectra"] == 1
    assert cat["calibrated_count"] == 1
    assert cat["epochs"][0]["observer"] == "J. Doe"
    assert cat["epochs"][0]["publish"] == "2026ApJ...999L..01A"


def test_event_render_upgraded_spectra_explorer_and_mcp_registry(monkeypatch) -> None:
    # Verify MCP_TOOLS includes all 4 new tools
    names = {t.get("name") for t in MCP_TOOLS}
    assert {"list_spectra", "fit_lightcurve", "compute_bolometric_sed", "measure_spectral_lines"}.issubset(names)

    # Verify _deployed_revision picks up RAILWAY_GIT_COMMIT_SHA
    monkeypatch.setattr(server, "_DEPLOYED_REVISION", None)
    monkeypatch.delenv("SNE_GIT_REVISION", raising=False)
    monkeypatch.setenv("RAILWAY_GIT_COMMIT_SHA", "abcdef1234567890")
    assert server._deployed_revision() == "abcdef123456"

    # Verify event_render generates upgraded spectra controls & provenance table without error
    ev = {
        "name": "SN2024test",
        "ra": [{"value": "11:18:22.0"}],
        "dec": [{"value": "-32:50:15.0"}],
        "claimedtype": [{"value": "II"}],
        "redshift": [{"value": "0.0024"}],
        "discoverdate": [{"value": "2024/04/11"}],
        "photometry": [
            {"time": "60412.0", "band": "UVW2", "magnitude": "12.5", "e_magnitude": "0.04"},
            {"time": "60412.0", "band": "G", "magnitude": "12.1", "e_magnitude": "0.03"},
        ],
        "spectra": [
            {
                "time": "60412.5",
                "telescope": "SALT",
                "instrument": "RSS",
                "u_wavelengths": "Angstrom",
                "u_fluxes": "erg/s/cm^2/Angstrom",
                "observer": "A. Astronomer",
                "airmass": "1.20",
                "exptime": "600",
                "publish": "2024ApJ...970L..18Z",
                "data": [["4000.0", "1.2e-14", "5.0e-16"], ["6500.0", "1.0e-14", "4.0e-16"]],
            }
        ],
        "sources": [{"alias": "1", "name": "WISeREP", "bibcode": "2012PASP..124..668Y"}],
    }
    html_out = event_render.render_pro_cockpit("SN2024test", ev, legacy_html_exists=False, allow_network=False)
    assert 'id="sel-spec-epoch"' in html_out
    assert 'id="btn-flux-mode"' in html_out
    assert "Spectral Epochs &amp; Calibration Metadata (1 epochs)" in html_out
    assert "2024ApJ...970L..18Z" in html_out
    assert "A. Astronomer" in html_out
    assert "'UVW2': '#a855f7'" in html_out


def test_corpus_upgrade_feeder_and_modern_staleness(monkeypatch, tmp_path: Path) -> None:
    from ingest import corpus_upgrade_feeder as feeder
    from ingest import manager

    monkeypatch.delenv("ATLAS_API_TOKEN", raising=False)
    monkeypatch.delenv("SNE_ATLAS_API_TOKEN", raising=False)
    monkeypatch.delenv("LASAIR_API_TOKEN", raising=False)
    monkeypatch.delenv("SNE_LASAIR_API_TOKEN", raising=False)

    e2025 = tmp_path / "sne-2025-2029"
    e2020 = tmp_path / "sne-2020-2024"
    e2025.mkdir()
    e2020.mkdir()

    # Old historical event lacking modern photometry_ingest -> MUST be considered stale once!
    legacy_path = e2020 / "SN2024old.json"
    legacy_doc = {
        "SN2024old": {
            "name": "SN2024old",
            "claimedtype": [{"value": "II"}],
            "discoverdate": [{"value": "2024/04/11"}],
            "lumdist": [{"value": "10.0"}],
            "ebv": [{"value": "0.05"}],
            "photometry": [
                {"time": "60412.0", "band": "o", "magnitude": "15.0"},
                {"time": "60413.0", "band": "o", "magnitude": "14.8"},
            ],
        }
    }
    legacy_path.write_text(json.dumps(legacy_doc), encoding="utf-8")
    stale, _ = manager.is_event_stale(legacy_doc, legacy_path)
    assert stale is True

    # Already upgraded historical event -> NOT stale!
    done_path = e2025 / "SN2025done.json"
    done_doc = {
        "SN2025done": {
            "name": "SN2025done",
            "claimedtype": [{"value": "Ia"}],
            "discoverdate": [{"value": "2025/01/01"}],
            "lumdist": [{"value": "50.0"}],
            "ebv": [{"value": "0.02"}],
            "photometry": [
                {"time": "60676.0", "band": "g", "magnitude": "16.0"},
                {"time": "60677.0", "band": "g", "magnitude": "15.8"},
            ],
            "photometry_ingest": {"asassn": {"status": "ok"}, "swift_uvot": {"status": "empty"}},
            "spectra": [{"time": "60677.0", "u_fluxes": "erg/s/cm^2/Angstrom", "data": [["5000", "1e-15"]]}],
        }
    }
    done_path.write_text(json.dumps(done_doc), encoding="utf-8")
    stale_done, _ = manager.is_event_stale(done_doc, done_path)
    assert stale_done is False

    # Un-upgraded 2025 event -> picked BEFORE 2020-2024 epoch!
    (e2025 / "SN2025new.json").write_text(json.dumps({
        "SN2025new": {
            "name": "SN2025new",
            "claimedtype": [{"value": "Ia"}],
            "discoverdate": [{"value": "2025/02/01"}],
            "photometry": [],
        }
    }), encoding="utf-8")

    class _FakeQueue:
        def __init__(self, queued: int = 0) -> None:
            self.queued = queued
            self.items: list[tuple[str, bool]] = []

        def stats(self) -> dict:
            return {"queued": self.queued}

        def enqueue(self, name: str, fetch_lightcurve: bool = True, fetch_spectra: bool = True, priority: bool = False) -> bool:
            self.items.append((name, priority))
            return True

    state_file = tmp_path / "state.json"

    # Throttles cleanly when queue >= watermark
    busy_q = _FakeQueue(queued=30)
    r_busy = feeder.feed_next_batch(queue=busy_q, root=tmp_path, batch_size=5, queue_watermark=25, state_path=state_file)
    assert r_busy["enqueued"] == 0 and r_busy.get("skipped") == "queue_busy"

    # Pass 1 picks newest epoch (sne-2025-2029) -> SN2025new (skips SN2025done), priority=False
    q = _FakeQueue(queued=0)
    r1 = feeder.feed_next_batch(queue=q, root=tmp_path, batch_size=5, queue_watermark=25, state_path=state_file)
    assert r1["names"] == ["SN2025new"]
    assert q.items == [("SN2025new", False)]

    # Pass 2 moves seamlessly to next epoch (sne-2020-2024) -> SN2024old
    r2 = feeder.feed_next_batch(queue=q, root=tmp_path, batch_size=5, queue_watermark=25, state_path=state_file)
    assert r2["names"] == ["SN2024old"]

    # Pass 3 respects 7-day cooldown -> caught_up (0 enqueued)
    r3 = feeder.feed_next_batch(queue=q, root=tmp_path, batch_size=5, queue_watermark=25, state_path=state_file)
    assert r3["enqueued"] == 0

