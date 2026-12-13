"""Tests for calibrated spectra ingestion (WISeREP, TNS, unit normalization,
Flux Unit Coefficient, e_flux/Variance/ivar, 1D FITS fallback, Host filtering,
flux-conserving binning, representative epoch selection, and upgrade-aware merge).
"""
from __future__ import annotations

import math
import struct
from pathlib import Path
from typing import Any, Dict, List

from ingest import spectra_utils, tns_spectra, wiserep


def _make_1d_fits_bytes(
    fluxes: List[float],
    crval1: float = 4000.0,
    cdelt1: float = 2.0,
    crpix1: float = 1.0,
    bunit: str = "erg/s/cm^2/Angstrom",
    dc_flag: int = 0,
) -> bytes:
    cards = [
        f"{'SIMPLE':8}= {'T':>20}",
        f"{'BITPIX':8}= {-32:>20}",
        f"{'NAXIS':8}= {1:>20}",
        f"{'NAXIS1':8}= {len(fluxes):>20}",
        f"{'CRVAL1':8}= {crval1:>20.6f}",
        f"{'CDELT1':8}= {cdelt1:>20.6f}",
        f"{'CRPIX1':8}= {crpix1:>20.6f}",
        f"{'DC-FLAG':8}= {dc_flag:>20}",
        f"{'BUNIT':8}= '{bunit}'",
        "END",
    ]
    hdr_str = "".join(c.ljust(80) for c in cards)
    pad_len = (2880 - (len(hdr_str) % 2880)) % 2880
    hdr_bytes = (hdr_str + " " * pad_len).encode("ascii")
    data_bytes = struct.pack(f">{len(fluxes)}f", *fluxes)
    data_pad = (2880 - (len(data_bytes) % 2880)) % 2880
    return hdr_bytes + data_bytes + b"\x00" * data_pad


def test_unit_normalization_and_flux_coefficient() -> None:
    assert spectra_utils.normalize_wavelength_unit("Angstrom") == ("Angstrom", 1.0)
    assert spectra_utils.normalize_wavelength_unit("Nanometre") == ("Angstrom", 10.0)
    assert spectra_utils.normalize_wavelength_unit("Micrometre") == ("Angstrom", 10000.0)
    assert spectra_utils.normalize_wavelength_unit("GHz") == ("GHz", 1.0)

    assert spectra_utils.normalize_flux_unit("erg cm(-2) sec(-1) Ang(-1)") == "erg/s/cm^2/Angstrom"
    assert spectra_utils.normalize_flux_unit("mJy") == "mJy"
    assert spectra_utils.normalize_flux_unit("Counts") == "Uncalibrated"
    assert spectra_utils.normalize_flux_unit("Arbitrary") == "Uncalibrated"
    assert spectra_utils.normalize_flux_unit("") == "Uncalibrated"
    assert spectra_utils.normalize_flux_unit("", "Std-star") == "erg/s/cm^2/Angstrom"

    assert spectra_utils.parse_flux_coefficient("1e-17") == 1e-17
    assert spectra_utils.parse_flux_coefficient("10^-16") == 1e-16
    assert spectra_utils.parse_flux_coefficient("1") == 1.0
    assert spectra_utils.parse_flux_coefficient("") == 1.0


def test_parse_ascii_ecsv_scaling_and_error_kinds() -> None:
    # 1. DESI-like ECSV with Flux Unit Coefficient = 1e-17 and inverse variance (ivar)
    ecsv_text = """# %ECSV 1.0
# ---
# datatype:
# - {name: wavelength, unit: Angstrom, datatype: float64}
# - {name: flux, datatype: float64}
# - {name: ivar, datatype: float64}
wavelength flux ivar
4000.0 5.0 4.0
4002.0 6.0 16.0
"""
    parsed = spectra_utils.parse_ascii_spectrum(ecsv_text, flux_coeff=1e-17)
    assert parsed is not None
    assert parsed["has_errors"] is True
    assert parsed["err_kind"] == "sigma"
    assert len(parsed["data"]) == 2
    assert math.isclose(float(parsed["data"][0][1]), 5.0e-17, rel_tol=1e-4)
    # 1/sqrt(4.0) * 1e-17 = 0.5e-17
    assert math.isclose(float(parsed["data"][0][2]), 5.0e-18, rel_tol=1e-4)
    # 1/sqrt(16.0) * 1e-17 = 0.25e-17
    assert math.isclose(float(parsed["data"][1][2]), 2.5e-18, rel_tol=1e-4)

    # 2. Fritz P60/SEDM spectrum: header says "fluxerr" but values are variance (~flux^2)
    sedm_text = """# COLUMNS: wavelength flux fluxerr
3800.0 2.0e-16 4.0e-32
3825.0 1.5e-16 2.25e-32
3850.0 3.0e-16 9.0e-32
"""
    parsed_sedm = spectra_utils.parse_ascii_spectrum(sedm_text)
    assert parsed_sedm is not None
    assert parsed_sedm["has_errors"] is True
    assert parsed_sedm["err_kind"] == "variance"
    assert len(parsed_sedm["data"][0]) == 3

    # 3. Standard 1-sigma flux errors (UH88/SNIFS)
    snifs_text = """# TELESCOPE = UH88
# Wavelengths: AIR
# Reduced by C. Lidman
3500.0 3.96e-16 4.01e-17
3502.0 4.10e-16 3.80e-17
"""
    parsed_snifs = spectra_utils.parse_ascii_spectrum(snifs_text)
    assert parsed_snifs is not None
    assert parsed_snifs["has_errors"] is True
    assert parsed_snifs["err_kind"] == "sigma"
    assert parsed_snifs["header_hints"]["wl_medium"] == "Air"
    assert parsed_snifs["header_hints"]["reducer"] == "C. Lidman"

    # 4. Dummy all-zero 3rd column should be omitted cleanly
    dummy_text = """# wavelength flux fluxerr
9400.0 1.2e-16 0.0
9405.0 1.3e-16 0.0
"""
    parsed_dummy = spectra_utils.parse_ascii_spectrum(dummy_text)
    assert parsed_dummy is not None
    assert parsed_dummy["has_errors"] is False
    assert len(parsed_dummy["data"][0]) == 2


def test_flux_conserving_binning_preserves_narrow_emission_line() -> None:
    # 20 points binned down to max_points=5 -> step=4
    # Put a sharp H-alpha spike at index 5 (which [::4] striding would completely miss!)
    lines = []
    for i in range(20):
        wl = 6500.0 + i * 2.0
        fl = 10.0e-16 if i == 5 else 1.0e-16
        err = 0.2e-16
        lines.append(f"{wl} {fl} {err}")
    parsed = spectra_utils.parse_ascii_spectrum("\n".join(lines), max_points=5)
    assert parsed is not None
    assert len(parsed["data"]) == 5
    # Bin 1 covers indices 4,5,6,7 -> mean flux = (1+10+1+1)/4 = 3.25e-16
    assert math.isclose(float(parsed["data"][1][1]), 3.25e-16, rel_tol=1e-4)
    # Propagated 1-sigma error of mean of 4 points = sqrt(4 * 0.2^2) / 4 = 0.1e-16
    assert math.isclose(float(parsed["data"][1][2]), 0.1e-16, rel_tol=1e-4)


def test_1d_fits_primary_hdu_parser() -> None:
    raw = _make_1d_fits_bytes([1.0e-16, 2.0e-16, 3.0e-16, 4.0e-16], crval1=4000.0, cdelt1=2.5)
    parsed = spectra_utils.parse_1d_fits_spectrum(raw)
    assert parsed is not None
    assert len(parsed["data"]) == 4
    assert parsed["data"][0][0] == "4000.00"
    assert parsed["data"][3][0] == "4007.50"
    assert math.isclose(float(parsed["data"][2][1]), 3.0e-16, rel_tol=1e-4)
    assert parsed["header_hints"]["bunit"] == "erg/s/cm^2/Angstrom"


def test_wiserep_conversion_handles_jwst_miri_desi_host_filter_and_bibcodes(monkeypatch, tmp_path: Path) -> None:
    monkeypatch.setattr(wiserep, "CACHE_SPEC_DIR", tmp_path / "wspec")

    fake_files = {
        "https://wiserep.test/jwst_miri.dat": b"5.0 12.5 0.4\n10.0 18.0 0.5\n",
        "https://wiserep.test/desi.ecsv": b"# %ECSV 1.0\nwavelength flux\n4000.0 2.5\n5000.0 3.0\n",
        "https://wiserep.test/fits_only.fits": _make_1d_fits_bytes([1.5e-16, 2.5e-16, 3.5e-16]),
    }
    monkeypatch.setattr(wiserep, "_fetch_cached_bytes", lambda url, timeout=30, use_cache=True: fake_files.get(url))

    rows = [
        # Host galaxy spectrum -> MUST be filtered out!
        {
            "IAU name": "SN 2021aefx",
            "Obs-date": "2022-01-01 00:00:00",
            "JD": "2459580.5",
            "Telescope": "VLT",
            "Instrument": "MUSE",
            "Spec. type": "Host",
            "Spec. units": "erg cm(-2) sec(-1) Ang(-1)",
            "WL Units": "Angstrom",
            "Ascii file": "https://wiserep.test/desi.ecsv",
        },
        # JWST MIRI in Micrometre + mJy + Vacuum + Extinction-Corrected + Publish bibcode
        {
            "IAU name": "SN 2021aefx",
            "Obs-date": "2022-08-11 16:47:59",
            "JD": "2459803.2",
            "Telescope": "JWST",
            "Instrument": "MIRI",
            "Observer/s": "Unknown",
            "Reducer/s": "L. Kwok",
            "Spec. type": "Object",
            "Spec. quality": "High",
            "Spec. units": "mJy",
            "Flux Unit Coefficient": "1",
            "WL Units": "Micrometre",
            "WL Medium": "Vacuum",
            "Extinction-Corrected": "All",
            "Flux Calibrated By": "Other",
            "HA": "[data validation error, please contact site admin]",
            "Publish": "2023ApJ...944L...3K",
            "Ascii file": "https://wiserep.test/jwst_miri.dat",
            "Fits file": "",
        },
        # Mayall DESI with Flux Unit Coefficient = 1e-17
        {
            "IAU name": "SN 2021aefx",
            "Obs-date": "2022-08-12 03:00:00",
            "JD": "2459803.625",
            "Telescope": "Mayall",
            "Instrument": "DESI",
            "Observer/s": "DESIObserver",
            "Reducer/s": "A. Raichoor",
            "Exp-time": "173.1",
            "Airmass": "1.15",
            "Spec. type": "Object",
            "Spec. units": "erg cm(-2) sec(-1) Ang(-1)",
            "Flux Unit Coefficient": "1e-17",
            "WL Units": "Angstrom",
            "WL Medium": "Air",
            "Ascii file": "https://wiserep.test/desi.ecsv",
            "Fits file": "https://wiserep.test/desi.fits",
        },
        # FITS-only spectrum (no Ascii file!)
        {
            "IAU name": "SN 2021aefx",
            "Obs-date": "2022-08-15 00:00:00",
            "JD": "2459806.5",
            "Telescope": "NOT",
            "Instrument": "ALFOSC",
            "Spec. type": "Object",
            "Spec. units": "erg cm(-2) sec(-1) Ang(-1)",
            "Flux Unit Coefficient": "1",
            "WL Units": "Angstrom",
            "Ascii file": "",
            "Fits file": "https://wiserep.test/fits_only.fits",
        },
    ]

    bib_map: Dict[str, str] = {}

    def fake_resolver(bib: str) -> str:
        bib_map[bib] = "9"
        return "9"

    specs = wiserep.convert_wiserep_to_astrocats_spectra(
        rows, source_alias="2", max_spectra=50, source_resolver=fake_resolver
    )
    assert len(specs) == 3  # Host spectrum was filtered out!

    miri, desi, fits_sp = specs[0], specs[1], specs[2]
    # JWST MIRI checks
    assert miri["u_wavelengths"] == "Angstrom"
    assert miri["data"][0][0] == "50000.00"  # 5.0 micron -> 50,000 Angstrom
    assert miri["u_fluxes"] == "mJy"
    assert miri["u_errors"] == "mJy"
    assert miri["wl_medium"] == "Vacuum"
    assert miri["extinction_corrected"] == "All"
    assert "observer" not in miri  # "Unknown" stripped!
    assert miri["reducer"] == "L. Kwok"
    assert miri["publish"] == "2023ApJ...944L...3K"
    assert miri["source"] == "2,9"
    assert "2023ApJ...944L...3K" in bib_map

    # Mayall DESI Flux Unit Coefficient = 1e-17 checks
    assert desi["u_fluxes"] == "erg/s/cm^2/Angstrom"
    assert math.isclose(float(desi["data"][0][1]), 2.5e-17, rel_tol=1e-4)
    assert desi["exptime"] == "173.1"
    assert desi["airmass"] == "1.15"
    assert desi["fits_url"] == "https://wiserep.test/desi.fits"

    # FITS-only spectrum checks
    assert fits_sp["filename"] == "fits_only.fits"
    assert len(fits_sp["data"]) == 3


def test_representative_epoch_selection_spans_full_timeline_and_prefers_published() -> None:
    rows = []
    for day in range(80):
        mjd = 60080.0 + day * 5.0
        rows.append({
            "mjd": mjd,
            "score": (1 if day % 10 == 0 else 0, 1, 1, 2),
            "id": f"day_{day}",
        })
    selected = spectra_utils.select_representative_rows(
        rows,
        get_mjd=lambda r: r["mjd"],
        get_score=lambda r: r["score"],
        max_spectra=20,
    )
    assert len(selected) == 20
    assert selected[0]["mjd"] == 60080.0  # Earliest preserved
    assert selected[-1]["mjd"] == 60080.0 + 79 * 5.0  # Latest preserved
    # Timeline spans > 380 days (not truncated to first few days!)
    assert (selected[-1]["mjd"] - selected[0]["mjd"]) >= 390.0


def test_merge_spectrum_upgrades_bare_tns_with_published_wiserep() -> None:
    existing = [{
        "time": "60084.4332",
        "filename": "tns_2023ixf_lt_sprat.spec",
        "telescope": "LT",
        "instrument": "SPRAT",
        "u_wavelengths": "Angstrom",
        "u_fluxes": "Uncalibrated",
        "source": "1",
        "data": [["4000.00", "100.0"]],
    }]
    wiserep_pub = {
        "time": "60084.4332",
        "filename": "2023ixf_2023-05-19_LT_SPRAT_None.spec",
        "telescope": "LT",
        "instrument": "SPRAT",
        "u_wavelengths": "Angstrom",
        "u_fluxes": "erg/s/cm^2/Angstrom",
        "flux_calibrated_by": "Std-star",
        "publish": "2023ApJ...956L...5B",
        "airmass": "1.13",
        "source": "2,3",
        "data": [["4000.00", "2.1e-15"]],
    }
    status = spectra_utils.merge_spectrum_into_list(wiserep_pub, existing)
    assert status == "upgraded"
    assert len(existing) == 1
    assert existing[0]["u_fluxes"] == "erg/s/cm^2/Angstrom"
    assert existing[0]["publish"] == "2023ApJ...956L...5B"
    assert existing[0]["source"] == "1,2,3"


def test_tns_html_parsing_and_honest_flux_calibration(monkeypatch, tmp_path: Path) -> None:
    monkeypatch.setattr(tns_spectra, "CACHE_SPEC_DIR", tmp_path / "tspec")

    html = """
    <table>
      <tr class="spectrum-row spectrum-row1">
        <td class="cell-id">9001</td>
        <td class="cell-obsdate">2026-11-06 20:32:04</td>
        <td class="cell-tel_inst">P60 / SEDM</td>
        <td class="cell-source_group_name">ZTF</td>
        <td class="cell-observer">ZTF Bot</td>
        <td class="cell-reducer">J. Doe</td>
        <td class="cell-exptime">1800</td>
        <td class="cell-flux_calib">Uncalibrated</td>
        <td class="cell-spec_type">Object</td>
        <td class="cell-asciifile"><a href="/files/uncal.dat">uncal.dat</a></td>
        <td class="cell-fitsfile"><a href="/files/uncal.fits">uncal.fits</a></td>
      </tr>
      <tr class="spectrum-row spectrum-row2">
        <td class="cell-id">9002</td>
        <td class="cell-obsdate">2026-11-07 05:00:00</td>
        <td class="cell-tel_inst">NOT / ALFOSC</td>
        <td class="cell-source_group_name">ePESSTO+</td>
        <td class="cell-spec_type">Object</td>
        <td class="cell-asciifile"><a href="/files/cal.dat">cal.dat</a></td>
      </tr>
      <tr class="spectrum-row spectrum-row3">
        <td class="cell-id">9003</td>
        <td class="cell-obsdate">2026-11-07 06:00:00</td>
        <td class="cell-tel_inst">NOT / ALFOSC</td>
        <td class="cell-spec_type">Host</td>
        <td class="cell-asciifile"><a href="/files/host.dat">host.dat</a></td>
      </tr>
    </table>
    """
    rows = tns_spectra.parse_tns_spectra_html(html)
    assert len(rows) == 3
    assert rows[0]["observer"] == "ZTF Bot"
    assert rows[0]["reducer"] == "J. Doe"
    assert rows[0]["exptime"] == "1800"
    assert rows[0]["flux_calib"] == "Uncalibrated"
    assert rows[0]["fits_url"].endswith("/files/uncal.fits")

    fake_tns = {
        "https://www.wis-tns.org/files/uncal.dat": b"4000.0 520.3\n4010.0 540.1\n",
        "https://www.wis-tns.org/files/cal.dat": b"4000.0 2.5e-16 1.2e-17\n4010.0 2.7e-16 1.1e-17\n",
    }
    monkeypatch.setattr(tns_spectra, "_fetch_tns_cached_bytes", lambda url, timeout=12, use_cache=True: fake_tns.get(url))

    specs = tns_spectra.convert_tns_to_astrocats_spectra(rows, source_alias="4")
    assert len(specs) == 2  # Host row excluded!
    assert specs[0]["u_fluxes"] == "Uncalibrated"
    assert specs[0]["observer"] == "ZTF Bot"
    assert specs[0]["reducer"] == "J. Doe"
    assert specs[1]["u_fluxes"] == "erg/s/cm^2/Angstrom"
    assert specs[1]["u_errors"] == "erg/s/cm^2/Angstrom"
    assert len(specs[1]["data"][0]) == 3
