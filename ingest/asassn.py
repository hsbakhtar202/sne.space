"""ASAS-SN Sky Patrol V3 client for all-sky difference-image transient photometry.

Uses the public, zero-authentication ASAS-SN Sky Patrol V3 HTTP API
(https://asassn-v3.ifa.hawaii.edu/v3/) which covers the entire sky
(-90 <= Dec <= +90) in g and V bands and is especially valuable for bright
and southern-hemisphere supernovae outside ZTF coverage.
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
from typing import Any, Dict, List, Optional, Sequence, Tuple

logger = logging.getLogger(__name__)

from ingest.cache_paths import cache_dir as _cache_dir

RESOLVE_CACHE_DIR = _cache_dir("asassn", "resolve")
LC_CACHE_DIR = _cache_dir("asassn", "lc")

# ASAS-SN V3 Q5 subtraction quality bitmask (bits 0..4, per Sky Patrol V3 docs)
ASASSN_SUB_QUALITY_MASK = 0x17

# Zero points converting flux in mJy to magnitude:
# AB (g-band): 3631 Jy = 3.631e6 mJy -> 2.5 * log10(3.631e6) = 16.40006
# Vega (V-band): 3636 Jy = 3.636e6 mJy -> 2.5 * log10(3.636e6) = 16.40155
_ZP_MJY = {"g": 16.40006, "V": 16.40155}


def _asassn_base() -> str:
    return (os.environ.get("SNE_ASASSN_V3_BASE") or "https://asassn-v3.ifa.hawaii.edu/v3").rstrip("/")


def _http_get_json(url: str, timeout: int = 10) -> Optional[Dict[str, Any]]:
    headers = {
        "User-Agent": "OpenSupernovaCatalog-Ingest/2.0 (https://sne.space)",
        "Accept": "application/json",
    }
    req = urllib.request.Request(url, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            if resp.status == 200:
                return json.loads(resp.read().decode("utf-8", errors="replace"))
    except urllib.error.HTTPError as e:
        if e.code != 404:
            logger.debug("ASAS-SN V3 HTTP %s for %s", e.code, url)
    except Exception as e:
        logger.debug("ASAS-SN V3 request failed for %s: %s", url, e)
    return None


def _angular_sep_arcsec(ra1: float, dec1: float, ra2: float, dec2: float) -> float:
    r1, d1 = math.radians(ra1), math.radians(dec1)
    r2, d2 = math.radians(ra2), math.radians(dec2)
    cos_a = math.sin(d1) * math.sin(d2) + math.cos(d1) * math.cos(d2) * math.cos(r1 - r2)
    cos_a = max(-1.0, min(1.0, cos_a))
    return math.degrees(math.acos(cos_a)) * 3600.0


def _candidate_queries(canonical_name: str, aliases: Sequence[str]) -> List[str]:
    """Build prioritized ASAS-SN V3 /v3/resolve query strings for a transient."""
    queries: List[str] = []
    seen = set()

    def _add(q: str) -> None:
        s = (q or "").strip()
        if s and s.lower() not in seen:
            seen.add(s.lower())
            queries.append(s)

    all_names = [canonical_name] + list(aliases or [])
    # 1. Explicit ASASSN-* designations first
    for n in all_names:
        s = str(n or "").strip()
        if re.match(r"^ASASSN-\d{2}[a-z]+$", s, re.I):
            _add(s)

    # 2. Canonical IAU SN/AT names with standard space (and both SN/AT prefixes,
    # because ASAS-SN V3 sometimes retains the pre-classification AT designation)
    for n in all_names:
        s = str(n or "").strip()
        m = re.match(r"^(SN|AT)\s*(\d{4}[A-Za-z]+)$", s, re.I)
        if m:
            prefix = m.group(1).upper()
            bare = m.group(2)
            _add(f"{prefix} {bare}")
            alt = "AT" if prefix == "SN" else "SN"
            _add(f"{alt} {bare}")

    # 3. Survey internal names (ATLAS, ZTF, Gaia, PS)
    for n in all_names:
        s = str(n or "").strip()
        if re.match(r"^(ATLAS|ZTF|Gaia|PS)\d{2}[A-Za-z0-9]+$", s, re.I):
            _add(s)

    return queries[:6]


def resolve_asassn_transient(
    canonical_name: str,
    aliases: Sequence[str] = (),
    ra_deg: Optional[float] = None,
    dec_deg: Optional[float] = None,
    max_sep_arcsec: float = 15.0,
    timeout: int = 8,
    use_cache: bool = True,
    max_cache_age: Optional[int] = None,
) -> Optional[Dict[str, Any]]:
    """Resolve a transient to its ASAS-SN Sky Patrol V3 ``transient_id``."""
    safe_key = re.sub(r"[^A-Za-z0-9_.\-]+", "_", canonical_name.strip())
    if not safe_key:
        return None

    RESOLVE_CACHE_DIR.mkdir(parents=True, exist_ok=True)
    cache_path = RESOLVE_CACHE_DIR / f"{safe_key}.json"

    if use_cache and cache_path.is_file():
        is_fresh = True
        if max_cache_age is not None:
            is_fresh = (time.time() - cache_path.stat().st_mtime) <= max_cache_age
        if is_fresh:
            try:
                cached = json.loads(cache_path.read_text(encoding="utf-8"))
                return cached if cached else None
            except Exception:
                pass

    base = _asassn_base()
    matched: Optional[Dict[str, Any]] = None

    for q in _candidate_queries(canonical_name, aliases):
        url = f"{base}/resolve?q={urllib.parse.quote(q)}"
        payload = _http_get_json(url, timeout=timeout)
        if not isinstance(payload, dict):
            continue
        candidates = payload.get("candidates") or []
        for cand in candidates:
            if not isinstance(cand, dict) or cand.get("type") != "transient":
                continue
            tid = cand.get("transient_id")
            if tid is None:
                continue
            # Guard against false cross-matches using coordinates when available
            if ra_deg is not None and dec_deg is not None and cand.get("ra") is not None and cand.get("dec") is not None:
                try:
                    sep = _angular_sep_arcsec(ra_deg, dec_deg, float(cand["ra"]), float(cand["dec"]))
                    if sep > max_sep_arcsec:
                        continue
                except (ValueError, TypeError):
                    pass
            matched = cand
            break
        if matched is not None:
            break

    try:
        tmp = cache_path.with_name(f".{cache_path.name}.tmp.{os.getpid()}")
        tmp.write_text(json.dumps(matched or {}, indent=2), encoding="utf-8")
        os.replace(tmp, cache_path)
    except Exception:
        pass

    return matched


def get_asassn_transient_lightcurve(
    transient_id: int,
    timeout: int = 15,
    use_cache: bool = True,
    max_cache_age: Optional[int] = None,
) -> Optional[Dict[str, Any]]:
    """Download ASAS-SN V3 difference-image (``product=sub``) light curve JSON."""
    LC_CACHE_DIR.mkdir(parents=True, exist_ok=True)
    cache_path = LC_CACHE_DIR / f"{int(transient_id)}.json"

    if use_cache and cache_path.is_file():
        is_fresh = True
        if max_cache_age is not None:
            is_fresh = (time.time() - cache_path.stat().st_mtime) <= max_cache_age
        if is_fresh:
            try:
                return json.loads(cache_path.read_text(encoding="utf-8"))
            except Exception:
                pass

    url = f"{_asassn_base()}/transients/{int(transient_id)}/lc?product=sub&format=json"
    data = _http_get_json(url, timeout=timeout)
    if isinstance(data, dict) and data.get("columns") and isinstance(data.get("rows"), list):
        try:
            tmp = cache_path.with_name(f".{cache_path.name}.tmp.{os.getpid()}")
            tmp.write_text(json.dumps(data), encoding="utf-8")
            os.replace(tmp, cache_path)
        except Exception:
            pass
        return data
    return None


def extract_asassn_metadata(lc_payload: Dict[str, Any]) -> Dict[str, Any]:
    """Extract clean discovery/classification/redshift metadata from ``transient_meta``."""
    out: Dict[str, Any] = {}
    if not isinstance(lc_payload, dict):
        return out
    tm = lc_payload.get("transient_meta")
    if not isinstance(tm, dict):
        return out

    disc_name = str(tm.get("discovery_name") or tm.get("display_name") or "").strip()
    if disc_name:
        out["discovery_name"] = disc_name

    cls = str(tm.get("classification") or "").strip()
    if cls and cls.lower() not in {"unknown", "other", "none", "unclassified"}:
        out["claimedtype"] = cls

    z = tm.get("redshift")
    if z is not None:
        try:
            zf = float(z)
            if 0.0 < zf < 10.0:
                out["redshift"] = f"{zf:g}"
        except (ValueError, TypeError):
            pass

    disc_jd = tm.get("discovery_jd")
    if disc_jd is not None:
        try:
            jdf = float(disc_jd)
            if jdf > 2400000.0:
                out["discovery_mjd"] = jdf - 2400000.5
        except (ValueError, TypeError):
            pass

    return out


def _stack_visits(
    points: List[Tuple[float, str, str, float, float]],
    visit_window_days: float = 0.05,
) -> List[Tuple[float, str, str, float, float, int]]:
    """Inverse-variance stack dithered ASAS-SN exposures within ``visit_window_days`` per (band, camera)."""
    if not points:
        return []

    by_key: Dict[Tuple[str, str], List[Tuple[float, float, float]]] = {}
    for mjd, band, cam, flux, err in points:
        by_key.setdefault((band, cam), []).append((mjd, flux, err))

    stacked: List[Tuple[float, str, str, float, float, int]] = []
    for (band, cam), pts in by_key.items():
        pts.sort(key=lambda x: x[0])
        cluster: List[Tuple[float, float, float]] = [pts[0]]
        clusters: List[List[Tuple[float, float, float]]] = []
        for p in pts[1:]:
            if (p[0] - cluster[0][0]) <= visit_window_days:
                cluster.append(p)
            else:
                clusters.append(cluster)
                cluster = [p]
        clusters.append(cluster)

        for cl in clusters:
            w_sum = 0.0
            wf_sum = 0.0
            wt_sum = 0.0
            for mjd, fl, er in cl:
                if er <= 0.0 or not (math.isfinite(fl) and math.isfinite(er)):
                    continue
                w = 1.0 / (er * er)
                w_sum += w
                wf_sum += w * fl
                wt_sum += w * mjd
            if w_sum > 0.0:
                stacked.append((wt_sum / w_sum, band, cam, wf_sum / w_sum, math.sqrt(1.0 / w_sum), len(cl)))

    stacked.sort(key=lambda x: x[0])
    return stacked


def convert_asassn_to_astrocats_photometry(
    lc_payload: Dict[str, Any],
    source_alias: str,
    disc_mjd: Optional[float] = None,
    snr_threshold: float = 3.0,
    pre_disc_det_days: float = 45.0,
    post_disc_det_days: float = 730.0,
    pre_disc_lim_days: float = 30.0,
    post_disc_lim_days: float = 120.0,
) -> List[Dict[str, Any]]:
    """Convert an ASAS-SN V3 ``product=sub`` response into AstroCats photometry records."""
    if not isinstance(lc_payload, dict):
        return []
    cols = lc_payload.get("columns")
    rows = lc_payload.get("rows")
    if not isinstance(cols, list) or not isinstance(rows, list) or not rows:
        return []

    idx = {str(c): i for i, c in enumerate(cols)}
    jd_i = idx.get("jd")
    b_i = idx.get("band")
    f_i = idx.get("flux_mjy", idx.get("flux"))
    e_i = idx.get("flux_err_mjy", idx.get("flux_err"))
    q_i = idx.get("native_quality", idx.get("quality"))
    g_i = idx.get("good_image")
    c_i = idx.get("camera")

    if jd_i is None or b_i is None or f_i is None or e_i is None:
        return []

    meta = extract_asassn_metadata(lc_payload)
    if disc_mjd is None and meta.get("discovery_mjd") is not None:
        disc_mjd = float(meta["discovery_mjd"])

    tid = (lc_payload.get("source") or {}).get("id", "")

    clean_pts: List[Tuple[float, str, str, float, float]] = []
    for r in rows:
        if not isinstance(r, list) or len(r) <= max(jd_i, b_i, f_i, e_i):
            continue
        if g_i is not None and r[g_i] not in (1, True, "1"):
            continue
        if q_i is not None and r[q_i] is not None:
            try:
                if (int(r[q_i]) & ASASSN_SUB_QUALITY_MASK) != 0:
                    continue
            except (ValueError, TypeError):
                pass
        try:
            jd = float(r[jd_i])
            flux = float(r[f_i])
            err = float(r[e_i])
        except (ValueError, TypeError):
            continue
        if not (math.isfinite(jd) and math.isfinite(flux) and math.isfinite(err)) or err <= 0.0:
            continue

        mjd = jd - 2400000.5
        if disc_mjd is not None:
            if mjd < (disc_mjd - pre_disc_det_days) or mjd > (disc_mjd + post_disc_det_days):
                continue

        band = str(r[b_i] or "").strip()
        if band not in ("g", "V"):
            continue
        cam = str(r[c_i] or "").strip() if c_i is not None else ""
        clean_pts.append((mjd, band, cam, flux, err))

    if not clean_pts:
        return []

    stacked = _stack_visits(clean_pts, visit_window_days=0.05)

    # If disc_mjd was unknown, restrict to epochs near actual SNR>=5 detections
    # so we never emit 10 years of unrelated pre-explosion baseline noise.
    if disc_mjd is None:
        bright_mjds = [x[0] for x in stacked if x[3] > 0.0 and (x[3] / x[4]) >= 5.0]
        if bright_mjds:
            t_start = min(bright_mjds) - 30.0
            t_end = max(bright_mjds) + 90.0
            stacked = [x for x in stacked if t_start <= x[0] <= t_end]
        else:
            return []

    photometry: List[Dict[str, Any]] = []
    for mjd, band, cam, flux, err, n_exp in stacked:
        zp = _ZP_MJY.get(band, 16.40006)
        system = "AB" if band == "g" else "Vega"
        snr = flux / err if err > 0 else 0.0

        if flux > 0.0 and snr >= snr_threshold:
            mag = zp - 2.5 * math.log10(flux)
            emag = 1.0857362047581294 * (err / flux)
            if not (5.0 <= mag <= 22.0):
                continue
            entry: Dict[str, Any] = {
                "time": f"{mjd:.5f}",
                "magnitude": f"{mag:.4f}",
                "e_magnitude": f"{emag:.4f}",
                "band": band,
                "system": system,
                "telescope": "ASAS-SN",
                "instrument": cam or "ASAS-SN",
                "u_time": "MJD",
                "upperlimit": False,
                "kind": "detection",
                "candid": f"asassn:{tid}:{band}:{cam}:{mjd:.3f}",
                "source": source_alias,
            }
            photometry.append(entry)
        elif disc_mjd is None or ((disc_mjd - pre_disc_lim_days) <= mjd <= (disc_mjd + post_disc_lim_days)):
            lim_flux = 3.0 * err
            if lim_flux <= 0.0:
                continue
            lim_mag = zp - 2.5 * math.log10(lim_flux)
            if not (10.0 <= lim_mag <= 22.0):
                continue
            entry = {
                "time": f"{mjd:.5f}",
                "magnitude": f"{lim_mag:.4f}",
                "band": band,
                "system": system,
                "telescope": "ASAS-SN",
                "instrument": cam or "ASAS-SN",
                "u_time": "MJD",
                "upperlimit": True,
                "kind": "non_detection",
                "candid": f"asassn-lim:{tid}:{band}:{cam}:{mjd:.3f}",
                "source": source_alias,
            }
            photometry.append(entry)

    photometry.sort(key=lambda p: float(p["time"]))
    return photometry
