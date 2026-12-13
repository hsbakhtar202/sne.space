"""WISeREP client for public classification and follow-up spectra."""
from __future__ import annotations

import io
import json
import logging
import os
import time
import urllib.error
import urllib.request
import zipfile
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple

from ingest.coordinates import parse_iso_datetime
from ingest.spectra_utils import (
    clean_meta_str,
    is_non_object_spectrum,
    normalize_flux_unit,
    normalize_wavelength_unit,
    parse_1d_fits_spectrum,
    parse_ascii_spectrum,
    parse_flux_coefficient,
    select_representative_rows,
)

logger = logging.getLogger(__name__)

from ingest.cache_paths import cache_dir as _cache_dir

CACHE_META_DIR = _cache_dir("wiserep", "metadata")
CACHE_SPEC_DIR = _cache_dir("wiserep", "spectra")


def clean_object_name_for_wiserep(name: str) -> str:
    """Extract standard year+suffix or strip leading SN/AT for query."""
    s = name.strip()
    if s.startswith("SN ") or s.startswith("AT "):
        return s[3:].strip()
    if s.startswith("SN") or s.startswith("AT"):
        return s[2:].strip()
    return s


def search_wiserep_spectra(
    object_name: str,
    timeout: int = 6,
    use_cache: bool = True,
    max_cache_age: Optional[int] = None,
) -> List[Dict[str, str]]:
    """Query WISeREP for spectra records of a transient object with TTL support."""
    clean_name = clean_object_name_for_wiserep(object_name)
    if not clean_name:
        return []

    CACHE_META_DIR.mkdir(parents=True, exist_ok=True)
    cache_path = CACHE_META_DIR / f"{clean_name}.json"

    if use_cache and cache_path.is_file():
        is_fresh = True
        if max_cache_age is not None:
            is_fresh = (time.time() - cache_path.stat().st_mtime) <= max_cache_age
        if is_fresh:
            try:
                cached = json.loads(cache_path.read_text(encoding="utf-8"))
                # Never cache an empty WISeREP result forever: newly discovered
                # transients often receive classification spectra 1-3 days later.
                if cached or (time.time() - cache_path.stat().st_mtime) <= (
                    max_cache_age if max_cache_age is not None else 3600
                ):
                    return cached
            except Exception as e:
                logger.debug(f"Cache read error for WISeREP {clean_name}: {e}")

    url = f"https://www.wiserep.org/search/spectra?name={clean_name}&format=tsv"
    headers = {
        "User-Agent": "Mozilla/5.0 (OpenSupernovaCatalog-Ingest/2.0; https://sne.space)",
        "Accept": "*/*",
    }
    req = urllib.request.Request(url, headers=headers)
    results: List[Dict[str, str]] = []

    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            data = resp.read()
            with zipfile.ZipFile(io.BytesIO(data)) as z:
                with z.open("wiserep_spectra.tsv") as f:
                    content = f.read().decode("utf-8", errors="replace")
                    lines = [line for line in content.splitlines() if line.strip()]
                    if len(lines) > 1:
                        header = lines[0].split("\t")
                        for line in lines[1:]:
                            parts = line.split("\t")
                            if len(parts) >= len(header):
                                row = dict(zip(header, parts))
                                ascii_url = row.get("Ascii file", "").strip()
                                fits_url = row.get("Fits file", "").strip()
                                # Keep rows matching the object that have an ASCII or FITS file
                                row_obj = row.get("IAU name", "").strip()
                                if (ascii_url or fits_url) and clean_name.lower() in row_obj.lower().replace(" ", ""):
                                    results.append(row)

        tmp_path = cache_path.with_name(f".{cache_path.name}.tmp.{os.getpid()}")
        tmp_path.write_text(json.dumps(results, indent=2), encoding="utf-8")
        os.replace(tmp_path, cache_path)
        return results
    except Exception as e:
        logger.warning(f"WISeREP search failed for {clean_name}: {e}")
        return []


def _fetch_cached_bytes(url: str, timeout: int = 30, use_cache: bool = True) -> Optional[bytes]:
    if not url or not url.startswith("http"):
        return None
    CACHE_SPEC_DIR.mkdir(parents=True, exist_ok=True)
    filename = url.split("/")[-1]
    if not filename:
        return None
    cache_path = CACHE_SPEC_DIR / filename

    if use_cache and cache_path.is_file():
        try:
            return cache_path.read_bytes()
        except Exception:
            pass

    headers = {"User-Agent": "Mozilla/5.0 (sne.space ingest)"}
    req = urllib.request.Request(url, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read()
            tmp_cache = cache_path.with_name(f".{filename}.tmp.{os.getpid()}")
            tmp_cache.write_bytes(raw)
            os.replace(tmp_cache, cache_path)
            return raw
    except Exception as e:
        logger.warning(f"Failed to download spectrum from {url}: {e}")
        return None


def download_ascii_spectrum_detailed(
    url: str,
    timeout: int = 30,
    max_points: int = 5000,
    use_cache: bool = True,
    wl_scale: float = 1.0,
    wl_unit: str = "Angstrom",
    flux_coeff: float = 1.0,
) -> Optional[Dict[str, Any]]:
    """Download and parse an ASCII/ECSV spectrum with unit scaling, e_flux, and binning."""
    raw = _fetch_cached_bytes(url, timeout=timeout, use_cache=use_cache)
    if raw is None:
        return None
    text = raw.decode("utf-8", errors="replace")
    return parse_ascii_spectrum(
        text,
        wl_scale=wl_scale,
        wl_unit=wl_unit,
        flux_coeff=flux_coeff,
        max_points=max_points,
    )


def download_fits_spectrum_detailed(
    url: str,
    timeout: int = 30,
    max_points: int = 5000,
    use_cache: bool = True,
    wl_scale: float = 1.0,
    wl_unit: str = "Angstrom",
    flux_coeff: float = 1.0,
) -> Optional[Dict[str, Any]]:
    """Download and parse a 1D Primary-HDU FITS spectrum when no ASCII file is available."""
    raw = _fetch_cached_bytes(url, timeout=timeout, use_cache=use_cache)
    if raw is None:
        return None
    return parse_1d_fits_spectrum(
        raw,
        wl_scale=wl_scale,
        wl_unit=wl_unit,
        flux_coeff=flux_coeff,
        max_points=max_points,
    )


def download_ascii_spectrum(
    url: str,
    timeout: int = 30,
    max_points: int = 5000,
    use_cache: bool = True,
    wl_scale: float = 1.0,
    wl_unit: str = "Angstrom",
    flux_coeff: float = 1.0,
) -> Optional[List[List[str]]]:
    """Download and parse an ASCII spectrum file into ``[[wavelength, flux(, err)], ...]``."""
    parsed = download_ascii_spectrum_detailed(
        url,
        timeout=timeout,
        max_points=max_points,
        use_cache=use_cache,
        wl_scale=wl_scale,
        wl_unit=wl_unit,
        flux_coeff=flux_coeff,
    )
    return parsed["data"] if parsed else None


def _row_mjd(row: Dict[str, str]) -> Optional[float]:
    jd_str = clean_meta_str(row.get("JD"))
    if jd_str:
        try:
            jd_val = float(jd_str)
            if jd_val > 2000000.0:
                return jd_val - 2400000.5
        except ValueError:
            pass
    obs_date = clean_meta_str(row.get("Obs-date"))
    if obs_date:
        parsed = parse_iso_datetime(obs_date)
        if parsed:
            return float(parsed[1])
    return None


def _row_priority_score(row: Dict[str, str]) -> Tuple[int, int, int, int, int]:
    has_pub = 1 if clean_meta_str(row.get("Publish")) else 0
    u_flux = normalize_flux_unit(row.get("Spec. units"), row.get("Flux Calibrated By"))
    is_cal = 1 if u_flux.lower() != "uncalibrated" else 0
    has_cal_by = 1 if clean_meta_str(row.get("Flux Calibrated By")) else 0
    q_map = {"high": 3, "medium": 2, "low": 1}
    qual = q_map.get(clean_meta_str(row.get("Spec. quality")).lower(), 0)
    has_ascii = 1 if clean_meta_str(row.get("Ascii file")) else 0
    return (has_pub, is_cal, has_cal_by, qual, has_ascii)


def _extract_publish_bibcodes(publish_val: str) -> List[str]:
    raw = clean_meta_str(publish_val)
    if not raw:
        return []
    out: List[str] = []
    for tok in raw.split(","):
        t = tok.strip()
        if t and len(t) >= 10 and t not in out:
            out.append(t)
    return out


def convert_wiserep_to_astrocats_spectra(
    wiserep_rows: List[Dict[str, str]],
    source_alias: str,
    max_spectra: Optional[int] = 50,
    include_host: bool = False,
    source_resolver: Optional[Callable[[str], Optional[str]]] = None,
) -> List[Dict[str, Any]]:
    """Convert WISeREP search rows into AstroCats spectrum dictionaries with true calibration metadata."""
    filtered_rows: List[Dict[str, str]] = []
    skipped_non_obj = 0
    for row in wiserep_rows:
        if not include_host and is_non_object_spectrum(row.get("Spec. type")):
            skipped_non_obj += 1
            continue
        if not clean_meta_str(row.get("Ascii file")) and not clean_meta_str(row.get("Fits file")):
            continue
        filtered_rows.append(row)

    if skipped_non_obj:
        logger.info("Filtered %d non-Object WISeREP spectra (Host/Sky/Synthetic/Calib).", skipped_non_obj)

    selected_rows = select_representative_rows(
        filtered_rows,
        get_mjd=_row_mjd,
        get_score=_row_priority_score,
        max_spectra=max_spectra,
    )

    spectra: List[Dict[str, Any]] = []

    for row in selected_rows:
        ascii_url = clean_meta_str(row.get("Ascii file"))
        fits_url = clean_meta_str(row.get("Fits file"))

        wl_unit, wl_scale = normalize_wavelength_unit(row.get("WL Units"))
        flux_coeff = parse_flux_coefficient(row.get("Flux Unit Coefficient"))
        u_fluxes = normalize_flux_unit(row.get("Spec. units"), row.get("Flux Calibrated By"))

        parsed: Optional[Dict[str, Any]] = None
        used_filename = ""

        if ascii_url:
            parsed = download_ascii_spectrum_detailed(
                ascii_url,
                wl_scale=wl_scale,
                wl_unit=wl_unit,
                flux_coeff=flux_coeff,
            )
            used_filename = ascii_url.split("/")[-1]

        if not parsed and fits_url:
            parsed = download_fits_spectrum_detailed(
                fits_url,
                wl_scale=wl_scale,
                wl_unit=wl_unit,
                flux_coeff=flux_coeff,
            )
            used_filename = fits_url.split("/")[-1]

        if not parsed or not parsed.get("data"):
            continue

        data_points = parsed["data"]
        hints = parsed.get("header_hints") or {}
        final_wl_unit = parsed.get("u_wavelengths") or wl_unit

        # If WISeREP didn't specify Spec. units but the file header did, honour header BUNIT
        if u_fluxes == "Uncalibrated" and not clean_meta_str(row.get("Spec. units")) and hints.get("bunit"):
            u_fluxes = normalize_flux_unit(hints["bunit"], row.get("Flux Calibrated By"))

        u_errors = ""
        if parsed.get("has_errors"):
            u_errors = "Variance" if parsed.get("err_kind") == "variance" else u_fluxes

        obs_date = clean_meta_str(row.get("Obs-date"))
        mjd_flt = _row_mjd(row)
        mjd_val = f"{mjd_flt:.4f}" if mjd_flt is not None else ""

        # Link WISeREP source alias plus any ADS publication bibcodes in Publish column
        pub_bibcodes = _extract_publish_bibcodes(row.get("Publish", ""))
        src_aliases: List[str] = [source_alias] if source_alias else []
        if source_resolver is not None:
            for bib in pub_bibcodes:
                try:
                    pub_alias = source_resolver(bib)
                    if pub_alias and pub_alias not in src_aliases:
                        src_aliases.append(pub_alias)
                except Exception:
                    pass

        observer = clean_meta_str(row.get("Observer/s")) or clean_meta_str(hints.get("observer"))
        reducer = clean_meta_str(row.get("Reducer/s")) or clean_meta_str(hints.get("reducer"))
        survey = clean_meta_str(row.get("Source group")) or clean_meta_str(row.get("Associated groups"))
        exptime = clean_meta_str(row.get("Exp-time")) or clean_meta_str(hints.get("exptime"))
        airmass = clean_meta_str(row.get("Airmass")) or clean_meta_str(hints.get("airmass"))
        wl_medium = clean_meta_str(row.get("WL Medium")) or clean_meta_str(hints.get("wl_medium"))
        ext_corr = clean_meta_str(row.get("Extinction-Corrected"))
        calib_by = clean_meta_str(row.get("Flux Calibrated By"))
        spec_quality = clean_meta_str(row.get("Spec. quality"))
        spec_type = clean_meta_str(row.get("Spec. type"))
        slit = clean_meta_str(row.get("Aperture (slit)"))
        grism = clean_meta_str(row.get("Grism"))
        grating = clean_meta_str(row.get("Grating"))
        dichroic = clean_meta_str(row.get("Dichroic"))
        wiserep_id = clean_meta_str(row.get("Spec. ID"))

        z_str = clean_meta_str(row.get("Redshift"))
        if z_str:
            try:
                zf = float(z_str)
                if not (0.0 <= zf < 15.0):
                    z_str = ""
            except ValueError:
                z_str = ""

        spec_entry: Dict[str, Any] = {
            "time": mjd_val or obs_date,
            "filename": used_filename,
            "telescope": clean_meta_str(row.get("Telescope")),
            "instrument": clean_meta_str(row.get("Instrument")),
            "u_time": "MJD" if mjd_val else "",
            "u_wavelengths": final_wl_unit,
            "u_fluxes": u_fluxes,
            "u_errors": u_errors,
            "observer": observer,
            "reducer": reducer,
            "survey": survey,
            "exptime": exptime,
            "slit": slit,
            "airmass": airmass,
            "grism": grism,
            "grating": grating,
            "dichroic": dichroic,
            "wl_medium": wl_medium,
            "extinction_corrected": ext_corr,
            "flux_calibrated_by": calib_by,
            "spec_quality": spec_quality,
            "spec_type": spec_type,
            "redshift": z_str,
            "publish": ", ".join(pub_bibcodes) if pub_bibcodes else "",
            "wiserep_id": wiserep_id,
            "ascii_url": ascii_url,
            "fits_url": fits_url,
            "source": ",".join(src_aliases),
            "data": data_points,
        }
        spec_entry = {k: v for k, v in spec_entry.items() if v}
        spectra.append(spec_entry)

    return spectra
