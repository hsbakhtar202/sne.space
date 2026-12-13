"""ATLAS Forced Photometry Service client (all-sky c and o bands).

Queries https://fallingstar-data.com/forcedphot/ when ``SNE_ATLAS_API_TOKEN``
or ``ATLAS_API_TOKEN`` is configured in the environment, and also parses cached
or pre-fetched ATLAS forced-photometry tables (both raw whitespace output and
stacked CSV format) with intra-night inverse-variance stacking and MAD clipping.
"""
from __future__ import annotations

import json
import logging
import math
import os
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from statistics import median
from typing import Any, Dict, List, Optional, Tuple

logger = logging.getLogger(__name__)

CACHE_DIR = Path("ingest/cache/atlas")


def _atlas_base() -> str:
    return (os.environ.get("SNE_ATLAS_BASE") or "https://fallingstar-data.com/forcedphot").rstrip("/")


def get_atlas_api_token() -> str:
    return (os.environ.get("SNE_ATLAS_API_TOKEN") or os.environ.get("ATLAS_API_TOKEN") or "").strip()


def fetch_atlas_forced_photometry(
    clean_name: str,
    ra_deg: float,
    dec_deg: float,
    mjd_min: Optional[float] = None,
    mjd_max: Optional[float] = None,
    use_cache: bool = True,
    max_cache_age: Optional[int] = None,
    poll_timeout: float = 45.0,
) -> Optional[str]:
    """Fetch ATLAS forced photometry table for sky coordinates.

    Returns cached table text if present, or submits & polls the ATLAS Forced
    Photometry API when ``ATLAS_API_TOKEN`` / ``SNE_ATLAS_API_TOKEN`` is set.
    Returns ``None`` cleanly without network delay if unconfigured.
    """
    safe_name = re.sub(r"[^A-Za-z0-9_.\-]+", "_", clean_name.strip())
    if not safe_name:
        return None

    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    cache_path = CACHE_DIR / f"{safe_name}.txt"

    if use_cache and cache_path.is_file():
        is_fresh = True
        if max_cache_age is not None:
            is_fresh = (time.time() - cache_path.stat().st_mtime) <= max_cache_age
        if is_fresh:
            try:
                return cache_path.read_text(encoding="utf-8", errors="replace")
            except Exception:
                pass

    token = get_atlas_api_token()
    if not token:
        return None

    base = _atlas_base()
    headers = {
        "Authorization": f"Token {token}",
        "Accept": "application/json",
        "User-Agent": "OpenSupernovaCatalog-Ingest/2.0 (https://sne.space)",
    }

    form_data: Dict[str, Any] = {
        "ra": f"{ra_deg:.6f}",
        "dec": f"{dec_deg:.6f}",
        "send_email": "false",
    }
    if mjd_min is not None:
        form_data["mjd_min"] = f"{mjd_min:.2f}"
    if mjd_max is not None:
        form_data["mjd_max"] = f"{mjd_max:.2f}"

    body = urllib.parse.urlencode(form_data).encode("utf-8")
    req = urllib.request.Request(f"{base}/queue/", data=body, headers=headers, method="POST")

    task_url: Optional[str] = None
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            if resp.status in (200, 201):
                payload = json.loads(resp.read().decode("utf-8", errors="replace"))
                task_url = payload.get("url")
    except urllib.error.HTTPError as e:
        logger.warning("ATLAS queue submit HTTP %s for %s", e.code, clean_name)
        return None
    except Exception as e:
        logger.warning("ATLAS queue submit failed for %s: %s", clean_name, e)
        return None

    if not task_url:
        return None

    # Poll until finishtimestamp is populated or poll_timeout expires
    deadline = time.time() + poll_timeout
    result_url: Optional[str] = None
    while time.time() < deadline:
        try:
            poll_req = urllib.request.Request(task_url, headers=headers)
            with urllib.request.urlopen(poll_req, timeout=12) as resp:
                if resp.status == 200:
                    st = json.loads(resp.read().decode("utf-8", errors="replace"))
                    if st.get("finishtimestamp") and st.get("result_url"):
                        result_url = st["result_url"]
                        break
                    if st.get("error_msg"):
                        logger.warning("ATLAS task error for %s: %s", clean_name, st["error_msg"])
                        break
        except Exception as e:
            logger.debug("ATLAS poll failed for %s: %s", clean_name, e)
            break
        time.sleep(2.5)

    if not result_url:
        return None

    text_data: Optional[str] = None
    try:
        res_req = urllib.request.Request(result_url, headers=headers)
        with urllib.request.urlopen(res_req, timeout=20) as resp:
            if resp.status == 200:
                text_data = resp.read().decode("utf-8", errors="replace")
    except Exception as e:
        logger.warning("ATLAS result download failed for %s: %s", clean_name, e)
        return None

    # Clean up remote task queue politely
    try:
        del_req = urllib.request.Request(task_url, headers=headers, method="DELETE")
        urllib.request.urlopen(del_req, timeout=8).close()
    except Exception:
        pass

    if text_data:
        try:
            tmp = cache_path.with_name(f".{cache_path.name}.tmp.{os.getpid()}")
            tmp.write_text(text_data, encoding="utf-8")
            os.replace(tmp, cache_path)
        except Exception:
            pass
    return text_data


def _clip_and_stack_night(
    pts: List[Tuple[float, float, float]],
) -> Optional[Tuple[float, float, float]]:
    """Sigma-clip (MAD) and inverse-variance stack intra-night ATLAS quad exposures."""
    valid = [(m, f, e) for m, f, e in pts if e > 0.0 and math.isfinite(m) and math.isfinite(f) and math.isfinite(e)]
    if not valid:
        return None

    if len(valid) >= 3:
        med_f = median([p[1] for p in valid])
        mad = median([abs(p[1] - med_f) for p in valid])
        sigma_rob = 1.4826 * mad
        if sigma_rob > 0.0:
            kept = [p for p in valid if abs(p[1] - med_f) <= max(3.5 * sigma_rob, 3.0 * p[2])]
            if kept:
                valid = kept

    w_sum = 0.0
    wf_sum = 0.0
    wt_sum = 0.0
    for m, f, e in valid:
        w = 1.0 / (e * e)
        w_sum += w
        wf_sum += w * f
        wt_sum += w * m
    if w_sum <= 0.0:
        return None
    return (wt_sum / w_sum, wf_sum / w_sum, math.sqrt(1.0 / w_sum))


def parse_atlas_forced_photometry(
    text: str,
    source_alias: str,
    snr_threshold: float = 3.0,
    max_chi_n: float = 10.0,
    stack_nightly: bool = True,
) -> List[Dict[str, Any]]:
    """Parse ATLAS forced-photometry output (raw whitespace or stacked CSV) into AstroCats records.

    Converts microjansky flux ``uJy`` to AB magnitudes via ``m_AB = 23.9 - 2.5 * log10(uJy)``.
    """
    if not text:
        return []

    lines = [ln.strip() for ln in text.splitlines() if ln.strip()]
    if not lines:
        return []

    # Locate header row (raw ATLAS starts with "###MJD m dm uJy duJy F err chi/N ...")
    header: List[str] = []
    data_start = 0
    is_csv = False
    for i, ln in enumerate(lines):
        cleaned = ln.lstrip("#").strip()
        if not cleaned:
            continue
        if "," in cleaned and "MJD" in cleaned and "uJy" in cleaned:
            header = [h.strip() for h in cleaned.split(",")]
            data_start = i + 1
            is_csv = True
            break
        if "MJD" in cleaned and "uJy" in cleaned:
            header = cleaned.split()
            data_start = i + 1
            is_csv = False
            break

    if not header:
        return []

    col_idx = {h: idx for idx, h in enumerate(header)}
    i_mjd = col_idx.get("MJD")
    i_ujy = col_idx.get("uJy")
    i_dujy = col_idx.get("duJy")
    i_f = col_idx.get("F")
    i_err = col_idx.get("err")
    i_chi = col_idx.get("chi/N")

    if i_mjd is None or i_ujy is None or i_dujy is None or i_f is None:
        return []

    raw_by_bucket: Dict[Tuple[str, int], List[Tuple[float, float, float]]] = {}
    unstacked: List[Tuple[str, float, float, float]] = []

    for ln in lines[data_start:]:
        if ln.startswith("#"):
            continue
        parts = [p.strip() for p in (ln.split(",") if is_csv else ln.split())]
        if len(parts) <= max(i_mjd, i_ujy, i_dujy, i_f):
            continue
        if i_err is not None and len(parts) > i_err:
            try:
                if int(float(parts[i_err])) != 0:
                    continue
            except ValueError:
                pass
        if i_chi is not None and len(parts) > i_chi:
            try:
                chi_val = float(parts[i_chi])
                if chi_val < 0 or chi_val > max_chi_n:
                    continue
            except ValueError:
                pass
        try:
            mjd = float(parts[i_mjd])
            ujy = float(parts[i_ujy])
            dujy = float(parts[i_dujy])
        except ValueError:
            continue
        if not (math.isfinite(mjd) and math.isfinite(ujy) and math.isfinite(dujy)) or dujy <= 0.0:
            continue

        band = parts[i_f].strip()
        if band not in ("c", "o"):
            continue

        if stack_nightly:
            raw_by_bucket.setdefault((band, int(math.floor(mjd))), []).append((mjd, ujy, dujy))
        else:
            unstacked.append((band, mjd, ujy, dujy))

    epochs: List[Tuple[str, float, float, float]] = []
    if stack_nightly:
        for (band, _day), pts in raw_by_bucket.items():
            res = _clip_and_stack_night(pts)
            if res is not None:
                epochs.append((band, res[0], res[1], res[2]))
    else:
        epochs = unstacked

    epochs.sort(key=lambda x: x[1])

    photometry: List[Dict[str, Any]] = []
    for band, mjd, ujy, dujy in epochs:
        snr = ujy / dujy
        if ujy > 0.0 and snr >= snr_threshold:
            mag = 23.9 - 2.5 * math.log10(ujy)
            emag = 1.0857362047581294 * (dujy / ujy)
            if not (8.0 <= mag <= 23.0):
                continue
            photometry.append({
                "time": f"{mjd:.5f}",
                "magnitude": f"{mag:.4f}",
                "e_magnitude": f"{emag:.4f}",
                "band": band,
                "system": "AB",
                "telescope": "ATLAS",
                "instrument": "ATLAS",
                "u_time": "MJD",
                "upperlimit": False,
                "kind": "detection",
                "candid": f"atlas:{band}:{mjd:.4f}",
                "source": source_alias,
            })
        else:
            lim_flux = 3.0 * dujy
            if lim_flux <= 0.0:
                continue
            lim_mag = 23.9 - 2.5 * math.log10(lim_flux)
            if not (12.0 <= lim_mag <= 23.0):
                continue
            photometry.append({
                "time": f"{mjd:.5f}",
                "magnitude": f"{lim_mag:.4f}",
                "band": band,
                "system": "AB",
                "telescope": "ATLAS",
                "instrument": "ATLAS",
                "u_time": "MJD",
                "upperlimit": True,
                "kind": "non_detection",
                "candid": f"atlas-lim:{band}:{mjd:.4f}",
                "source": source_alias,
            })

    photometry.sort(key=lambda p: float(p["time"]))
    return photometry
