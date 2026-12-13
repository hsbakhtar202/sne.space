"""ESA Gaia Photometric Science Alerts client (G-band all-sky space photometry).

Pulls public epochal G-band light curve CSVs from the Cambridge Gaia Science
Alerts portal (https://gsaweb.ast.cam.ac.uk/alerts/) with local caching and
a network backoff circuit-breaker so transient Cambridge outages never stall
event enrichment.
"""
from __future__ import annotations

import csv
import io
import logging
import math
import os
import re
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence

logger = logging.getLogger(__name__)

from ingest.cache_paths import cache_dir as _cache_dir

CACHE_DIR = _cache_dir("gaia")
LC_CACHE_DIR = CACHE_DIR / "lc"
INDEX_CACHE_PATH = CACHE_DIR / "alerts_index.csv"

_GAIA_ID_RE = re.compile(r"\b(Gaia\d{2}[a-z]{3,})\b")

# Module-level circuit breaker so unreachable upstream doesn't stall batch enrich
_GAIA_BACKOFF_UNTIL: float = 0.0
_GAIA_BACKOFF_SEC: float = 900.0  # 15 minutes


def _gaia_base() -> str:
    return (os.environ.get("SNE_GAIA_ALERTS_BASE") or "https://gsaweb.ast.cam.ac.uk/alerts").rstrip("/")


def extract_gaia_alert_id(aliases: Sequence[str]) -> Optional[str]:
    """Extract a canonical Gaia Photometric Science Alert ID (e.g. ``Gaia19bty``) from aliases."""
    for raw in aliases or ():
        s = str(raw or "").strip()
        m = _GAIA_ID_RE.search(s)
        if m:
            return m.group(1)
    return None


def gaia_g_uncertainty(mag_g: float) -> float:
    """Official Gaia EDR3 Photometric Science Alerts G-band uncertainty (Hodgkin et al. 2021).

    Valid for 13 < G < 21; clamped to [0.01, 0.50] mag outside the polynomial fit domain.
    """
    g = max(13.0, min(21.0, float(mag_g)))
    sigma = (
        3.43779
        - (g / 1.13759)
        + ((g / 3.44123) ** 2)
        - ((g / 6.51996) ** 3)
        + ((g / 11.45922) ** 4)
    )
    if not math.isfinite(sigma):
        return 0.05
    return max(0.01, min(0.50, sigma))


def _angular_sep_arcsec(ra1: float, dec1: float, ra2: float, dec2: float) -> float:
    r1, d1 = math.radians(ra1), math.radians(dec1)
    r2, d2 = math.radians(ra2), math.radians(dec2)
    cos_a = math.sin(d1) * math.sin(d2) + math.cos(d1) * math.cos(d2) * math.cos(r1 - r2)
    cos_a = max(-1.0, min(1.0, cos_a))
    return math.degrees(math.acos(cos_a)) * 3600.0


def _fetch_text(url: str, timeout: int = 8) -> Optional[str]:
    global _GAIA_BACKOFF_UNTIL
    now = time.time()
    if now < _GAIA_BACKOFF_UNTIL:
        return None

    headers = {
        "User-Agent": "OpenSupernovaCatalog-Ingest/2.0 (https://sne.space)",
        "Accept": "text/csv,text/plain,*/*",
    }
    req = urllib.request.Request(url, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            if resp.status == 200:
                return resp.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as e:
        if e.code == 404:
            return None
        logger.debug("Gaia Alerts HTTP %s for %s", e.code, url)
    except Exception as e:
        _GAIA_BACKOFF_UNTIL = time.time() + _GAIA_BACKOFF_SEC
        logger.debug("Gaia Alerts unreachable (%s); backing off for %ds", e, int(_GAIA_BACKOFF_SEC))
    return None


_GAIA_DL_FAILED_UNTIL: float = 0.0
_GAIA_INDEX_MEM_MTIME: float = 0.0
_GAIA_INDEX_BY_TNS: Dict[str, str] = {}
_GAIA_INDEX_COORDS: List[Tuple[str, float, float]] = []


def _load_gaia_index_memory() -> None:
    global _GAIA_INDEX_MEM_MTIME, _GAIA_INDEX_BY_TNS, _GAIA_INDEX_COORDS
    if not INDEX_CACHE_PATH.is_file():
        return
    mtime = INDEX_CACHE_PATH.stat().st_mtime
    if _GAIA_INDEX_MEM_MTIME == mtime and (_GAIA_INDEX_BY_TNS or _GAIA_INDEX_COORDS):
        return
    by_tns: Dict[str, str] = {}
    coords: List[Tuple[str, float, float]] = []
    try:
        with INDEX_CACHE_PATH.open("r", encoding="utf-8", errors="replace") as fh:
            reader = csv.DictReader(fh)
            for row in reader:
                g_name = (row.get("Name") or row.get("#Name") or "").strip()
                if not g_name:
                    continue
                tns_val = (row.get("TNSid") or row.get("TNS") or "").strip()
                if tns_val:
                    bare_tns = re.sub(r"^(SN|AT)\s*", "", tns_val, flags=re.I).lower()
                    if bare_tns:
                        by_tns[bare_tns] = g_name
                try:
                    r_val = float(row.get("RaDeg") or row.get("RA") or "")
                    d_val = float(row.get("DecDeg") or row.get("Dec") or "")
                    coords.append((g_name, r_val, d_val))
                except ValueError:
                    continue
        _GAIA_INDEX_BY_TNS = by_tns
        _GAIA_INDEX_COORDS = coords
        _GAIA_INDEX_MEM_MTIME = mtime
    except Exception as e:
        logger.debug("Error loading Gaia alerts index into memory: %s", e)


def find_gaia_alert_from_index(
    canonical_name: str,
    ra_deg: Optional[float] = None,
    dec_deg: Optional[float] = None,
    radius_arcsec: float = 6.0,
    allow_download: bool = False,
    index_max_age: int = 86400,
    timeout: int = 12,
) -> Optional[str]:
    """Match a transient against the Gaia Alerts CSV index by TNS name or sky coordinates."""
    global _GAIA_DL_FAILED_UNTIL
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    need_dl = not INDEX_CACHE_PATH.is_file() or (time.time() - INDEX_CACHE_PATH.stat().st_mtime) > index_max_age
    if need_dl and allow_download and time.time() >= _GAIA_DL_FAILED_UNTIL:
        txt = _fetch_text(f"{_gaia_base()}/alerts.csv", timeout=timeout)
        if txt and "Name" in txt[:200]:
            try:
                tmp = INDEX_CACHE_PATH.with_name(f".{INDEX_CACHE_PATH.name}.tmp.{os.getpid()}")
                tmp.write_text(txt, encoding="utf-8")
                os.replace(tmp, INDEX_CACHE_PATH)
            except Exception:
                pass
        else:
            # Back off 1 hour on network/timeout failure so workers don't stall
            _GAIA_DL_FAILED_UNTIL = time.time() + 3600.0

    if not INDEX_CACHE_PATH.is_file():
        return None

    _load_gaia_index_memory()
    bare_target = re.sub(r"^(SN|AT)\s*", "", canonical_name.strip(), flags=re.I).lower()
    if bare_target in _GAIA_INDEX_BY_TNS:
        return _GAIA_INDEX_BY_TNS[bare_target]

    if ra_deg is None or dec_deg is None:
        return None

    best_id: Optional[str] = None
    best_sep = radius_arcsec + 1.0
    dec_pad = radius_arcsec / 3600.0 + 0.01
    for g_name, r_val, d_val in _GAIA_INDEX_COORDS:
        if abs(d_val - dec_deg) > dec_pad:
            continue
        sep = _angular_sep_arcsec(ra_deg, dec_deg, r_val, d_val)
        if sep <= radius_arcsec and sep < best_sep:
            best_sep = sep
            best_id = g_name

    return best_id


def get_gaia_alert_lightcurve(
    gaia_id: str,
    timeout: int = 8,
    use_cache: bool = True,
    max_cache_age: Optional[int] = None,
) -> Optional[str]:
    """Download a Gaia Photometric Science Alert lightcurve CSV with local disk caching."""
    clean_id = (gaia_id or "").strip()
    if not _GAIA_ID_RE.fullmatch(clean_id):
        return None

    LC_CACHE_DIR.mkdir(parents=True, exist_ok=True)
    cache_path = LC_CACHE_DIR / f"{clean_id}.csv"

    if use_cache and cache_path.is_file():
        is_fresh = True
        if max_cache_age is not None:
            is_fresh = (time.time() - cache_path.stat().st_mtime) <= max_cache_age
        if is_fresh:
            try:
                return cache_path.read_text(encoding="utf-8", errors="replace")
            except Exception:
                pass

    url = f"{_gaia_base()}/alert/{clean_id}/lightcurve.csv"
    txt = _fetch_text(url, timeout=timeout)
    if txt:
        try:
            tmp = cache_path.with_name(f".{cache_path.name}.tmp.{os.getpid()}")
            tmp.write_text(txt, encoding="utf-8")
            os.replace(tmp, cache_path)
        except Exception:
            pass
    return txt


def parse_gaia_lightcurve_csv(
    csv_text: str,
    source_alias: str,
    gaia_id: str = "",
) -> List[Dict[str, Any]]:
    """Parse a Gaia Science Alerts CSV (Date(TCB), JD(TCB), averagemag) into AstroCats photometry."""
    if not csv_text:
        return []

    photometry: List[Dict[str, Any]] = []
    seen_mjd: set[str] = set()

    for line in csv_text.splitlines():
        s = line.strip()
        if not s or s.startswith("#"):
            continue
        parts = [p.strip() for p in s.split(",")]
        if len(parts) < 3:
            continue
        # Skip header line or null/untrusted epochs
        mag_str = parts[2].lower()
        if mag_str in {"", "null", "untrusted", "nan", "averagemag", "average mag", "mag"}:
            continue
        try:
            jd = float(parts[1])
            mag = float(parts[2])
        except ValueError:
            continue
        if not (math.isfinite(jd) and math.isfinite(mag)):
            continue
        if jd < 2456000.0 or not (5.0 <= mag <= 23.0):
            continue

        mjd = jd - 2400000.5
        mjd_key = f"{mjd:.5f}"
        if mjd_key in seen_mjd:
            continue
        seen_mjd.add(mjd_key)

        emag = gaia_g_uncertainty(mag)
        photometry.append({
            "time": mjd_key,
            "magnitude": f"{mag:.4f}",
            "e_magnitude": f"{emag:.4f}",
            "band": "G",
            "system": "Vega",
            "telescope": "Gaia",
            "instrument": "Gaia",
            "u_time": "MJD",
            "upperlimit": False,
            "kind": "detection",
            "candid": f"gaia:{gaia_id}:{mjd_key}",
            "source": source_alias,
        })

    photometry.sort(key=lambda p: float(p["time"]))
    return photometry
