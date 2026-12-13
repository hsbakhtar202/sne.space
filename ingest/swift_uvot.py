"""Swift UVOT Optical/Ultraviolet Supernova Archive (SOUSA) photometry ingest.

Fetches public, template-subtracted Swift/UVOT light curves (UVW2, UVM2, UVW1,
U, B, V in the Breeveld et al. 2011 / Vega system) from Peter Brown's SOUSA
GitHub archive (``pbrown801/SOUSA``; Brown et al. 2014, Ap&SS 354, 89).

Zero authentication required. Pure Python standard library.
"""
from __future__ import annotations

import json
import logging
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Tuple

logger = logging.getLogger(__name__)

SOUSA_TREE_URL = "https://api.github.com/repos/pbrown801/SOUSA/git/trees/master?recursive=1"
SOUSA_RAW_BASE = "https://raw.githubusercontent.com/pbrown801/SOUSA/master/data/"
SOUSA_BIBCODE = "2014Ap&SS.354...89B"
SOUSA_REFERENCE = "Brown et al. (2014)"
SOUSA_HOMEPAGE = "https://pbrown801.github.io/SOUSA/"

from ingest.cache_paths import cache_dir as _cache_dir

CACHE_DIR = _cache_dir("swift")
INDEX_CACHE_PATH = CACHE_DIR / "sousa_index.json"
INDEX_TTL_SECONDS = 86400  # 24 hours
LC_TTL_SECONDS = 86400 * 7  # 7 days

_VALID_UVOT_BANDS = {
    "UVW2": "UVW2",
    "UVM2": "UVM2",
    "UVW1": "UVW1",
    "U": "U",
    "B": "B",
    "V": "V",
    "WHITE": "White",
}

_VERSION_RE = re.compile(r"_uvotB(\d+(?:\.\d+)?)", re.IGNORECASE)


def _norm_key(name: str) -> str:
    """Normalize an event designation for case/punctuation-insensitive matching."""
    return re.sub(r"[^a-z0-9]", "", str(name or "").lower())


def _filename_rank(filename: str) -> Tuple[int, float, str]:
    """Rank multiple SOUSA files for the same SN.

    Prefer galaxy-subtracted reductions over ``.nogalsub`` and newer pipeline
    revisions (e.g., ``uvotB25.0`` > ``uvotB24.5`` > ``uvotB15.1``).
    """
    low = filename.lower()
    galsub_score = 0 if "nogalsub" in low else 1
    m = _VERSION_RE.search(filename)
    ver = float(m.group(1)) if m else 0.0
    return (galsub_score, ver, filename)


def _extract_sn_stem(filename: str) -> str:
    """Extract the supernova stem from ``SN2024ggi_uvotB24.5.dat`` -> ``SN2024ggi``."""
    base = filename.rsplit("/", 1)[-1]
    idx = base.lower().find("_uvot")
    if idx > 0:
        return base[:idx]
    return base.rsplit(".", 1)[0]


def _http_get_text(url: str, timeout: float = 15.0) -> Optional[str]:
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": "sne.space/2.0 (Open Supernova Catalog; +https://sne.space)",
            "Accept": "application/vnd.github+json, text/plain;q=0.9",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.read().decode("utf-8", errors="replace")
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        logger.debug("Swift SOUSA request failed for %s: %s", url, exc)
        return None


def load_sousa_index(
    use_cache: bool = True,
    allow_download: bool = True,
    max_cache_age: int = INDEX_TTL_SECONDS,
) -> Dict[str, str]:
    """Return mapping ``normalized_name -> best_filename`` from the SOUSA archive."""
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    if use_cache and INDEX_CACHE_PATH.is_file():
        age = time.time() - INDEX_CACHE_PATH.stat().st_mtime
        if age < max_cache_age or not allow_download:
            try:
                data = json.loads(INDEX_CACHE_PATH.read_text(encoding="utf-8"))
                if isinstance(data, dict):
                    return data
            except Exception:
                pass

    if not allow_download:
        return {}

    raw = _http_get_text(SOUSA_TREE_URL, timeout=15.0)
    if not raw:
        # Fall back to stale cache if available
        if INDEX_CACHE_PATH.is_file():
            try:
                data = json.loads(INDEX_CACHE_PATH.read_text(encoding="utf-8"))
                if isinstance(data, dict):
                    return data
            except Exception:
                pass
        return {}

    try:
        payload = json.loads(raw)
    except Exception:
        return {}

    tree = payload.get("tree") if isinstance(payload, dict) else None
    if not isinstance(tree, list):
        return {}

    best: Dict[str, Tuple[Tuple[int, float, str], str]] = {}
    for item in tree:
        if not isinstance(item, dict):
            continue
        p = str(item.get("path") or "")
        if not p.startswith("data/") or not p.endswith(".dat"):
            continue
        fname = p[len("data/"):]
        if "/" in fname:
            continue
        stem = _extract_sn_stem(fname)
        key = _norm_key(stem)
        if not key:
            continue
        rank = _filename_rank(fname)
        prev = best.get(key)
        if prev is None or rank > prev[0]:
            best[key] = (rank, fname)

        # Also index bare year+letters form for SN/AT prefixes (e.g. SN2024ggi -> 2024ggi)
        if key.startswith(("sn", "at")) and len(key) > 4 and key[2:6].isdigit():
            bare = key[2:]
            prev_b = best.get(bare)
            if prev_b is None or rank > prev_b[0]:
                best[bare] = (rank, fname)

    index = {k: v[1] for k, v in best.items()}
    if index:
        try:
            tmp = INDEX_CACHE_PATH.with_suffix(".json.tmp")
            tmp.write_text(json.dumps(index, indent=2, sort_keys=True), encoding="utf-8")
            tmp.replace(INDEX_CACHE_PATH)
        except Exception:
            pass
    return index


def resolve_sousa_filename(
    canonical_name: str,
    aliases: Optional[Iterable[str]] = None,
    *,
    use_cache: bool = True,
    allow_download: bool = True,
) -> Optional[str]:
    """Resolve a supernova name or alias to its best SOUSA ``.dat`` filename."""
    index = load_sousa_index(use_cache=use_cache, allow_download=allow_download)
    if not index:
        return None

    candidates: List[str] = [canonical_name]
    if aliases:
        candidates.extend(str(a) for a in aliases if a)

    for cand in candidates:
        k = _norm_key(cand)
        if k in index:
            return index[k]
        if k.startswith(("sn", "at")) and len(k) > 4 and k[2:6].isdigit():
            bare = k[2:]
            if bare in index:
                return index[bare]
    return None


def fetch_sousa_lightcurve_text(
    filename: str,
    *,
    use_cache: bool = True,
    max_cache_age: int = LC_TTL_SECONDS,
) -> Optional[str]:
    """Fetch a raw SOUSA ``.dat`` file with local disk caching."""
    safe_name = re.sub(r"[^A-Za-z0-9._-]", "_", filename)
    lc_dir = CACHE_DIR / "lc"
    lc_dir.mkdir(parents=True, exist_ok=True)
    cache_path = lc_dir / safe_name

    if use_cache and cache_path.is_file():
        if (time.time() - cache_path.stat().st_mtime) < max_cache_age:
            try:
                return cache_path.read_text(encoding="utf-8", errors="replace")
            except Exception:
                pass

    url = SOUSA_RAW_BASE + urllib.parse.quote(filename)
    text = _http_get_text(url, timeout=15.0)
    if text is None:
        if cache_path.is_file():
            try:
                return cache_path.read_text(encoding="utf-8", errors="replace")
            except Exception:
                pass
        return None

    try:
        tmp = cache_path.with_suffix(cache_path.suffix + ".tmp")
        tmp.write_text(text, encoding="utf-8")
        tmp.replace(cache_path)
    except Exception:
        pass
    return text


def _safe_float(val: str) -> Optional[float]:
    s = str(val or "").strip()
    if not s or s.upper() in {"NULL", "NAN", "INF", "-INF", "---", "NA", "NONE"}:
        return None
    try:
        f = float(s)
        if f != f or abs(f) == float("inf"):
            return None
        return f
    except ValueError:
        return None


def parse_sousa_lightcurve(
    dat_text: str,
    source_alias: str = "1",
    *,
    include_upper_limits: bool = True,
) -> List[Dict[str, Any]]:
    """Parse a SOUSA ``_uvotB*.dat`` file into AstroCats photometry entries.

    SOUSA columns:
        ``Filter MJD[days] Mag MagErr 3SigMagLim 0.98SatLim Rate RateErr Ap ...``
    """
    photometry: List[Dict[str, Any]] = []
    if not dat_text:
        return photometry

    for line in dat_text.splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        parts = stripped.split()
        if len(parts) < 5:
            continue

        raw_band = parts[0].strip().upper()
        band = _VALID_UVOT_BANDS.get(raw_band)
        if not band:
            continue

        mjd = _safe_float(parts[1])
        if mjd is None or mjd < 50000.0 or mjd > 80000.0:
            continue

        mag = _safe_float(parts[2])
        mag_err = _safe_float(parts[3])
        lim3 = _safe_float(parts[4])

        if mag is not None and 0.0 < mag < 35.0:
            entry: Dict[str, Any] = {
                "time": f"{mjd:.5f}",
                "u_time": "MJD",
                "band": band,
                "magnitude": f"{mag:.4f}",
                "system": "Vega",
                "telescope": "Swift",
                "instrument": "UVOT",
                "upperlimit": False,
                "source": source_alias,
            }
            if mag_err is not None and 0.0 <= mag_err < 5.0:
                entry["e_magnitude"] = f"{mag_err:.4f}"
            photometry.append(entry)
        elif include_upper_limits and lim3 is not None and 5.0 < lim3 < 35.0:
            photometry.append({
                "time": f"{mjd:.5f}",
                "u_time": "MJD",
                "band": band,
                "magnitude": f"{lim3:.4f}",
                "system": "Vega",
                "telescope": "Swift",
                "instrument": "UVOT",
                "upperlimit": True,
                "upperlimitsigma": "3",
                "kind": "non_detection",
                "source": source_alias,
            })

    photometry.sort(key=lambda p: (float(p["time"]), p.get("band", "")))
    return photometry


def get_swift_uvot_photometry(
    canonical_name: str,
    aliases: Optional[Iterable[str]] = None,
    source_alias: str = "1",
    *,
    use_cache: bool = True,
    allow_download: bool = True,
) -> Tuple[Optional[str], List[Dict[str, Any]]]:
    """Resolve and parse Swift UVOT SOUSA photometry for ``canonical_name``.

    Returns ``(matched_filename, photometry_list)``.
    """
    fname = resolve_sousa_filename(
        canonical_name,
        aliases=aliases,
        use_cache=use_cache,
        allow_download=allow_download,
    )
    if not fname:
        return None, []
    text = fetch_sousa_lightcurve_text(fname, use_cache=use_cache)
    if not text:
        return fname, []
    return fname, parse_sousa_lightcurve(text, source_alias=source_alias)
