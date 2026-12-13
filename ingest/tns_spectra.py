"""Transient Name Server (TNS) client for classification and follow-up spectra.

Supports authenticated TNS Bot API first (when ``SNE_TNS_API_KEY`` / ``TNS_API_KEY``
is configured) and falls back cleanly to TNS object HTML parsing.
"""
from __future__ import annotations

import datetime
import json
import logging
import os
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from ingest.spectra_utils import (
    clean_meta_str,
    find_duplicate_spectrum_index,
    infer_tns_flux_unit,
    is_non_object_spectrum,
    merge_spectrum_into_list,
    normalize_wavelength_unit,
    parse_1d_fits_spectrum,
    parse_ascii_spectrum,
    parse_flux_coefficient,
    select_representative_rows,
)

logger = logging.getLogger(__name__)

from ingest.cache_paths import cache_dir as _cache_dir

CACHE_META_DIR = _cache_dir("tns", "metadata")
CACHE_SPEC_DIR = _cache_dir("tns", "spectra")

TNS_USER_AGENT = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36"
)


def clean_object_name(name: str) -> str:
    """Extract standard bare designation (e.g. '2026acow' from 'SN 2026acow' or 'AT2026acow')."""
    s = name.strip()
    if s.startswith("SN ") or s.startswith("AT "):
        return s[3:].strip()
    if s.startswith(("SN", "AT", "sn", "at")):
        return s[2:].strip()
    return s


def parse_tns_datetime_to_mjd(dt_str: str) -> Optional[float]:
    """Convert TNS UTC date string ('YYYY-MM-DD HH:MM:SS') to Modified Julian Date (MJD)."""
    if not dt_str:
        return None
    try:
        clean = dt_str.replace("T", " ").strip().split(".")[0]
        dt = datetime.datetime.strptime(clean, "%Y-%m-%d %H:%M:%S").replace(tzinfo=datetime.timezone.utc)
        return dt.timestamp() / 86400.0 + 40587.0
    except Exception:
        pass
    try:
        parts = dt_str.split()[0].replace("-", "/").split("/")
        if len(parts) >= 3 and parts[0].isdigit():
            y, m, d = int(parts[0]), int(parts[1]), int(parts[2])
            dt = datetime.datetime(y, m, d, tzinfo=datetime.timezone.utc)
            return dt.timestamp() / 86400.0 + 40587.0
    except Exception:
        pass
    return None


def _strip_html(val: str) -> str:
    return re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", val or "")).strip()


def _abs_tns_url(raw_url: str) -> str:
    u = (raw_url or "").strip()
    if not u:
        return ""
    if u.startswith("http"):
        return u
    if u.startswith("/"):
        tns_web = (os.environ.get("SNE_TNS_WEB_BASE") or "https://www.wis-tns.org").rstrip("/")
        return f"{tns_web}{u}"
    return ""


_TNS_SPEC_HTML_FORBIDDEN_UNTIL: float = 0.0
_TNS_SPEC_HTML_FORBIDDEN_COOLDOWN_S: float = 1800.0


def _fetch_tns_api_spectra(clean_name: str, timeout: int) -> Optional[List[Dict[str, Any]]]:
    """Fetch structured spectra metadata via authenticated TNS API when credentials exist."""
    api_key = (os.environ.get("SNE_TNS_API_KEY") or os.environ.get("TNS_API_KEY") or "").strip()
    bot_id = (os.environ.get("SNE_TNS_BOT_ID") or os.environ.get("TNS_BOT_ID") or "").strip()
    bot_name = (os.environ.get("SNE_TNS_BOT_NAME") or os.environ.get("TNS_BOT_NAME") or "").strip()
    if not api_key:
        return None

    api_base = (os.environ.get("SNE_TNS_API_BASE") or "https://www.wis-tns.org/api/get").rstrip("/")
    url = f"{api_base}/object"
    marker: Dict[str, Any] = {"type": "bot"}
    if bot_id:
        marker["tns_id"] = int(bot_id) if bot_id.isdigit() else bot_id
    if bot_name:
        marker["name"] = bot_name
    headers = {
        "Accept": "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": "tns_marker" + json.dumps(marker, separators=(",", ":")),
    }
    payload = json.dumps({"objname": clean_name, "photometry": "0", "spectra": "1"})
    body = urllib.parse.urlencode({"api_key": api_key, "data": payload}).encode("utf-8")
    req = urllib.request.Request(url, data=body, headers=headers, method="POST")

    try:
        try:
            from ingest import provider_quota
            provider_quota.acquire("tns")
        except Exception:
            provider_quota = None  # type: ignore

        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = json.loads(resp.read().decode("utf-8", errors="replace"))
            if provider_quota is not None:
                provider_quota.record_success("tns")
    except urllib.error.HTTPError as e:
        if e.code in (401, 403):
            logger.debug("TNS API unauthorized for spectra %s (%s); falling back to HTML.", clean_name, e.code)
            return None
        logger.warning("TNS API spectra HTTP error for %s: %s", clean_name, e)
        return None
    except Exception as e:
        logger.warning("TNS API spectra request failed for %s: %s", clean_name, e)
        return None

    reply = ((raw.get("data") or {}).get("reply") if isinstance(raw, dict) else None) or {}
    raw_specs = reply.get("spectra") if isinstance(reply, dict) else None
    if not isinstance(raw_specs, list):
        return []

    results: List[Dict[str, Any]] = []
    seen = set()
    for sp in raw_specs:
        if not isinstance(sp, dict):
            continue
        ascii_url = _abs_tns_url(str(sp.get("asciifile") or ""))
        fits_url = _abs_tns_url(str(sp.get("fitsfile") or ""))
        key = ascii_url or fits_url
        if not key or key in seen:
            continue
        seen.add(key)

        tel_obj = sp.get("telescope")
        inst_obj = sp.get("instrument")
        grp_obj = sp.get("source_group")
        fc_obj = sp.get("fluxcalib")
        st_obj = sp.get("spectype")

        tel = tel_obj.get("name", "") if isinstance(tel_obj, dict) else str(tel_obj or "")
        inst = inst_obj.get("name", "") if isinstance(inst_obj, dict) else str(inst_obj or "")
        grp = grp_obj.get("group_name", "") if isinstance(grp_obj, dict) else str(grp_obj or "")
        fc = fc_obj.get("name", "") if isinstance(fc_obj, dict) else str(fc_obj or "")
        st = st_obj.get("name", "") if isinstance(st_obj, dict) else str(st_obj or "")

        results.append({
            "spec_id": str(sp.get("id") or ""),
            "obs_date": str(sp.get("obsdate") or ""),
            "jd": str(sp.get("jd") or ""),
            "telescope": tel.strip(),
            "instrument": inst.strip(),
            "source_group": grp.strip(),
            "observer": str(sp.get("observer") or "").strip(),
            "reducer": str(sp.get("reducer") or "").strip(),
            "exptime": str(sp.get("exptime") or "").strip(),
            "flux_calib": fc.strip(),
            "spec_type": st.strip(),
            "remarks": str(sp.get("remarks") or "").strip(),
            "ascii_url": ascii_url,
            "fits_url": fits_url,
            "filename": (ascii_url or fits_url).split("/")[-1],
        })
    return results


def parse_tns_spectra_html(html: str) -> List[Dict[str, Any]]:
    """Extract spectra metadata records from a TNS object HTML page."""
    rows = re.findall(r'<tr[^>]*class=[\"\'][^\"\']*spectrum-row[^\"\']*[\"\'][^>]*>(.*?)</tr>', html, re.S)
    results: List[Dict[str, Any]] = []
    seen_urls = set()

    def _cell(row_html: str, css_cls: str) -> str:
        m = re.search(rf'<td[^>]*class=[\"\'][^\"\']*{css_cls}[^\"\']*[\"\'][^>]*>(.*?)</td>', row_html, re.S)
        return _strip_html(m.group(1)) if m else ""

    def _cell_href(row_html: str, css_cls: str) -> str:
        m = re.search(
            rf'<td[^>]*class=[\"\'][^\"\']*{css_cls}[^\"\']*[\"\'][^>]*>.*?href=[\"\']([^\"\']+)[\"\']',
            row_html,
            re.S,
        )
        return _abs_tns_url(m.group(1)) if m else ""

    for r in rows:
        ascii_url = _cell_href(r, "cell-asciifile")
        fits_url = _cell_href(r, "cell-fitsfile")
        key = ascii_url or fits_url
        if not key or key in seen_urls:
            continue
        seen_urls.add(key)

        obs_date = _cell(r, "cell-obsdate")
        jd_str = _cell(r, "cell-jd")
        tel_inst = _cell(r, "cell-tel_inst")
        source_grp = _cell(r, "cell-source_group_name")
        spec_id = _cell(r, "cell-id")
        observer = _cell(r, "cell-observer")
        reducer = _cell(r, "cell-reducer")
        exptime = _cell(r, "cell-exptime")
        flux_calib = _cell(r, "cell-flux_calib") or _cell(r, "cell-fluxcalib")
        spec_type = _cell(r, "cell-spec_type") or _cell(r, "cell-spectype")
        remarks = _cell(r, "cell-remarks")

        tel = ""
        inst = ""
        if "/" in tel_inst:
            parts = [p.strip() for p in tel_inst.split("/", 1)]
            tel, inst = parts[0], parts[1]
        elif tel_inst:
            tel = tel_inst

        rec: Dict[str, Any] = {
            "spec_id": spec_id,
            "obs_date": obs_date,
            "jd": jd_str,
            "telescope": tel,
            "instrument": inst,
            "source_group": source_grp,
            "observer": observer,
            "reducer": reducer,
            "exptime": exptime,
            "flux_calib": flux_calib,
            "spec_type": spec_type,
            "remarks": remarks,
            "ascii_url": ascii_url,
            "fits_url": fits_url,
            "filename": key.split("/")[-1],
        }
        results.append(rec)

    return results


def search_tns_spectra(
    object_name: str,
    timeout: int = 12,
    use_cache: bool = True,
    max_cache_age: Optional[int] = None,
) -> List[Dict[str, Any]]:
    """Fetch spectra metadata records for an object from TNS (API first, HTML fallback)."""
    clean_name = clean_object_name(object_name)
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
                return json.loads(cache_path.read_text(encoding="utf-8"))
            except Exception as e:
                logger.debug(f"Cache read error for TNS {clean_name}: {e}")

    api_results = _fetch_tns_api_spectra(clean_name, timeout=timeout)
    if api_results is not None:
        try:
            tmp_path = cache_path.with_name(f".{cache_path.name}.tmp.{os.getpid()}")
            tmp_path.write_text(json.dumps(api_results, indent=2), encoding="utf-8")
            os.replace(tmp_path, cache_path)
        except Exception as e:
            logger.debug(f"Failed to cache TNS API spectra metadata for {clean_name}: {e}")
        return api_results

    global _TNS_SPEC_HTML_FORBIDDEN_UNTIL
    custom_obj_base = (os.environ.get("SNE_TNS_OBJECT_BASE") or "").strip()
    tns_object_base = (custom_obj_base or "https://www.wis-tns.org/object").rstrip("/")
    if not custom_obj_base and time.time() < _TNS_SPEC_HTML_FORBIDDEN_UNTIL:
        return []
    url = f"{tns_object_base}/{clean_name}"
    headers = {"User-Agent": TNS_USER_AGENT, "Accept": "text/html,application/xhtml+xml"}
    req = urllib.request.Request(url, headers=headers)

    html = ""
    for attempt in range(2):
        try:
            try:
                from ingest import provider_quota
                provider_quota.acquire("tns")
            except Exception:
                provider_quota = None  # type: ignore
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                html = resp.read().decode("utf-8", errors="replace")
                if provider_quota is not None:
                    provider_quota.record_success("tns")
                break
        except urllib.error.HTTPError as e:
            if e.code == 429:
                reset_val = e.headers.get("x-rate-limit-reset", "")
                try:
                    wait_sec = float(reset_val) + 1.0
                except (ValueError, TypeError):
                    wait_sec = 10.0 * (attempt + 1)
                if provider_quota is not None:
                    provider_quota.record_429("tns", wait_sec)
                logger.warning(f"TNS 429 rate limit hit for {clean_name}. Backing off for {wait_sec:.1f}s (reset header)...")
                time.sleep(wait_sec)
                continue
            elif e.code == 404:
                logger.debug(f"TNS object {clean_name} not found (404).")
                return []
            elif e.code == 403 and not custom_obj_base:
                _TNS_SPEC_HTML_FORBIDDEN_UNTIL = time.time() + _TNS_SPEC_HTML_FORBIDDEN_COOLDOWN_S
                logger.warning(
                    f"TNS HTML spectra returned HTTP 403 for {clean_name}; pausing unauthenticated TNS HTML scraping for {_TNS_SPEC_HTML_FORBIDDEN_COOLDOWN_S:.0f}s."
                )
                return []
            else:
                logger.warning(f"TNS HTTP error for {clean_name}: {e}")
                return []
        except Exception as e:
            logger.warning(f"TNS request failed for {clean_name}: {e}")
            return []

    if not html:
        return []

    results = parse_tns_spectra_html(html)

    try:
        tmp_path = cache_path.with_name(f".{cache_path.name}.tmp.{os.getpid()}")
        tmp_path.write_text(json.dumps(results, indent=2), encoding="utf-8")
        os.replace(tmp_path, cache_path)
    except Exception as e:
        logger.debug(f"Failed to cache TNS spectra metadata for {clean_name}: {e}")

    return results


def _fetch_tns_cached_bytes(url: str, timeout: int = 12, use_cache: bool = True) -> Optional[bytes]:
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

    headers = {"User-Agent": TNS_USER_AGENT}
    req = urllib.request.Request(url, headers=headers)
    for attempt in range(2):
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                raw = resp.read()
                tmp_cache = cache_path.with_name(f".{filename}.tmp.{os.getpid()}")
                tmp_cache.write_bytes(raw)
                os.replace(tmp_cache, cache_path)
                return raw
        except urllib.error.HTTPError as e:
            if e.code == 429:
                reset_val = e.headers.get("x-rate-limit-reset", "")
                try:
                    wait_sec = float(reset_val) + 1.0
                except (ValueError, TypeError):
                    wait_sec = 10.0 * (attempt + 1)
                logger.warning(f"TNS 429 rate limit hit downloading {filename}. Backing off for {wait_sec:.1f}s...")
                time.sleep(wait_sec)
                continue
            logger.warning(f"Failed to download TNS spectrum from {url}: {e}")
            return None
        except Exception as e:
            logger.warning(f"Failed to download TNS spectrum from {url}: {e}")
            return None
    return None


def download_tns_ascii_spectrum_detailed(
    url: str,
    timeout: int = 12,
    max_points: int = 5000,
    use_cache: bool = True,
    wl_scale: float = 1.0,
    wl_unit: str = "Angstrom",
    flux_coeff: float = 1.0,
) -> Optional[Dict[str, Any]]:
    """Download and parse an ASCII/DAT/TXT/ECSV spectrum from TNS with full error/unit metadata."""
    raw = _fetch_tns_cached_bytes(url, timeout=timeout, use_cache=use_cache)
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


def download_tns_fits_spectrum_detailed(
    url: str,
    timeout: int = 12,
    max_points: int = 5000,
    use_cache: bool = True,
    wl_scale: float = 1.0,
    wl_unit: str = "Angstrom",
    flux_coeff: float = 1.0,
) -> Optional[Dict[str, Any]]:
    """Download and parse a 1D Primary-HDU FITS spectrum from TNS."""
    raw = _fetch_tns_cached_bytes(url, timeout=timeout, use_cache=use_cache)
    if raw is None:
        return None
    return parse_1d_fits_spectrum(
        raw,
        wl_scale=wl_scale,
        wl_unit=wl_unit,
        flux_coeff=flux_coeff,
        max_points=max_points,
    )


def download_tns_ascii_spectrum(
    url: str,
    timeout: int = 12,
    max_points: int = 5000,
    use_cache: bool = True,
) -> Optional[List[List[str]]]:
    """Download and parse an ASCII/DAT/TXT spectrum file from TNS."""
    parsed = download_tns_ascii_spectrum_detailed(url, timeout=timeout, max_points=max_points, use_cache=use_cache)
    return parsed["data"] if parsed else None


def _tns_row_mjd(row: Dict[str, Any]) -> Optional[float]:
    jd_str = clean_meta_str(row.get("jd"))
    if jd_str:
        try:
            jd_val = float(jd_str)
            if jd_val > 2000000.0:
                return jd_val - 2400000.5
        except ValueError:
            pass
    return parse_tns_datetime_to_mjd(str(row.get("obs_date") or ""))


def _tns_row_priority_score(row: Dict[str, Any]) -> Tuple[int, int, int]:
    has_ascii = 1 if clean_meta_str(row.get("ascii_url")) else 0
    fc = clean_meta_str(row.get("flux_calib")).lower()
    is_cal = 1 if fc and fc not in {"no", "false", "0", "none", "uncalibrated"} else 0
    has_meta = sum(1 for k in ("observer", "reducer", "exptime") if clean_meta_str(row.get(k)))
    return (is_cal, has_ascii, has_meta)


def convert_tns_to_astrocats_spectra(
    tns_rows: List[Dict[str, Any]],
    source_alias: str,
    max_spectra: Optional[int] = 50,
    include_host: bool = False,
) -> List[Dict[str, Any]]:
    """Convert TNS spectra records into canonical AstroCats format with honest calibration units."""
    filtered: List[Dict[str, Any]] = []
    for row in tns_rows:
        if not include_host and is_non_object_spectrum(row.get("spec_type")):
            continue
        if not clean_meta_str(row.get("ascii_url")) and not clean_meta_str(row.get("fits_url")):
            continue
        filtered.append(row)

    selected = select_representative_rows(
        filtered,
        get_mjd=_tns_row_mjd,
        get_score=_tns_row_priority_score,
        max_spectra=max_spectra,
    )

    spectra: List[Dict[str, Any]] = []

    for row in selected:
        ascii_url = clean_meta_str(row.get("ascii_url"))
        fits_url = clean_meta_str(row.get("fits_url"))

        wl_unit, wl_scale = normalize_wavelength_unit(row.get("wl_units"))
        flux_coeff = parse_flux_coefficient(row.get("flux_unit_coeff"))

        parsed: Optional[Dict[str, Any]] = None
        used_filename = clean_meta_str(row.get("filename"))

        if ascii_url:
            parsed = download_tns_ascii_spectrum_detailed(
                ascii_url,
                wl_scale=wl_scale,
                wl_unit=wl_unit,
                flux_coeff=flux_coeff,
            )
            if not used_filename:
                used_filename = ascii_url.split("/")[-1]

        if not parsed and fits_url:
            parsed = download_tns_fits_spectrum_detailed(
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

        u_fluxes = infer_tns_flux_unit(
            explicit_unit=row.get("spec_units"),
            flux_calib_flag=row.get("flux_calib"),
            header_hints=hints,
            median_abs_flux=parsed.get("median_abs_flux"),
        )
        u_errors = ""
        if parsed.get("has_errors"):
            u_errors = "Variance" if parsed.get("err_kind") == "variance" else u_fluxes

        obs_date = clean_meta_str(row.get("obs_date"))
        mjd = _tns_row_mjd(row)
        mjd_str = f"{mjd:.4f}" if mjd is not None else ""

        observer = clean_meta_str(row.get("observer")) or clean_meta_str(hints.get("observer"))
        reducer = clean_meta_str(row.get("reducer")) or clean_meta_str(hints.get("reducer"))
        exptime = clean_meta_str(row.get("exptime")) or clean_meta_str(hints.get("exptime"))
        airmass = clean_meta_str(hints.get("airmass"))
        wl_medium = clean_meta_str(hints.get("wl_medium"))
        survey = clean_meta_str(row.get("source_group"))
        calib_by = clean_meta_str(row.get("flux_calib"))
        spec_type = clean_meta_str(row.get("spec_type"))
        spec_id = clean_meta_str(row.get("spec_id"))

        spec_entry: Dict[str, Any] = {
            "time": mjd_str or obs_date,
            "filename": used_filename,
            "telescope": clean_meta_str(row.get("telescope")),
            "instrument": clean_meta_str(row.get("instrument")),
            "u_time": "MJD" if mjd_str else "",
            "u_wavelengths": final_wl_unit,
            "u_fluxes": u_fluxes,
            "u_errors": u_errors,
            "observer": observer,
            "reducer": reducer,
            "survey": survey,
            "exptime": exptime,
            "airmass": airmass,
            "wl_medium": wl_medium,
            "flux_calibrated_by": calib_by,
            "spec_type": spec_type,
            "tns_spec_id": spec_id,
            "ascii_url": ascii_url,
            "fits_url": fits_url,
            "source": source_alias,
            "data": data_points,
        }
        spec_entry = {k: v for k, v in spec_entry.items() if v}
        spectra.append(spec_entry)

    return spectra


def is_duplicate_spectrum(cand: Dict[str, Any], existing_list: List[Dict[str, Any]]) -> bool:
    """Check if candidate spectrum matches an already recorded spectrum (same filename or epoch+instrument)."""
    return find_duplicate_spectrum_index(cand, existing_list) is not None


__all__ = [
    "CACHE_META_DIR",
    "CACHE_SPEC_DIR",
    "TNS_USER_AGENT",
    "clean_object_name",
    "convert_tns_to_astrocats_spectra",
    "download_tns_ascii_spectrum",
    "download_tns_ascii_spectrum_detailed",
    "download_tns_fits_spectrum_detailed",
    "is_duplicate_spectrum",
    "merge_spectrum_into_list",
    "parse_tns_datetime_to_mjd",
    "parse_tns_spectra_html",
    "search_tns_spectra",
]
