"""Host galaxy & host redshift resolver for transient enrichment.

Queries live, public astronomical catalog mirrors (cached locally on disk):
  1. SIMBAD TAP (Harvard CfA mirror ``simbad.cfa.harvard.edu/simbad/sim-tap/sync``)
     for catalogued galaxies within ``radius_arcsec`` (default 60"), including
     spectroscopic redshift ``rvz_redshift`` when available.
  2. VizieR GLADE+ (``VII/281/glade2`` on ``vizier.cfa.harvard.edu``) for host
     galaxy name, spectroscopic redshift ``z``, and luminosity distance ``Dist``.
  3. VizieR HyperLEDA PGC (``VII/237/pgc`` on ``vizier.cfa.harvard.edu``) +
     CDS Sesame canonical name lookup.

Every call is bounded by short timeouts, polite rate-limiting via
``provider_quota``, and persistent JSON caching under ``ingest/cache/hosts/``.
"""
from __future__ import annotations

import json
import logging
import math
import os
import re
import time
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Dict, Optional

try:
    from ingest import provider_quota
except Exception:  # noqa: BLE001
    provider_quota = None  # type: ignore

logger = logging.getLogger(__name__)

from ingest.cache_paths import cache_dir as _cache_dir

CACHE_DIR = _cache_dir("hosts")
_DEFAULT_CACHE_TTL_S = 30 * 86400  # Galaxy positions/redshifts are static

# SIMBAD object types corresponding to galaxies
_GALAXY_OTYPES = {
    "G", "GiG", "GiC", "GiP", "BiC", "IG", "PaG", "H2G", "LSB", "AG?",
    "AGN", "SyG", "Sy1", "Sy2", "rG", "EmG", "SBG", "bCG", "LIN", "QSO",
}


def _angular_sep_arcsec(ra1: float, dec1: float, ra2: float, dec2: float) -> float:
    r1, d1 = math.radians(ra1), math.radians(dec1)
    r2, d2 = math.radians(ra2), math.radians(dec2)
    cos_sep = (
        math.sin(d1) * math.sin(d2)
        + math.cos(d1) * math.cos(d2) * math.cos(r1 - r2)
    )
    cos_sep = max(-1.0, min(1.0, cos_sep))
    return math.degrees(math.acos(cos_sep)) * 3600.0


def _deg_to_hms_dms(ra_deg: float, dec_deg: float) -> tuple[str, str]:
    ra_h = (ra_deg % 360.0) / 15.0
    h = int(ra_h)
    m = int((ra_h - h) * 60)
    s = ((ra_h - h) * 60 - m) * 60
    ra_str = f"{h:02d}:{m:02d}:{s:05.2f}"

    sign = "+" if dec_deg >= 0 else "-"
    ad = abs(dec_deg)
    d = int(ad)
    dm = int((ad - d) * 60)
    ds = ((ad - d) * 60 - dm) * 60
    dec_str = f"{sign}{d:02d}:{dm:02d}:{ds:04.1f}"
    return ra_str, dec_str


def _http_get(url: str, timeout: float = 6.0) -> Optional[str]:
    if provider_quota is not None:
        try:
            provider_quota.acquire("host")
        except Exception:
            pass
    req = urllib.request.Request(
        url,
        headers={"User-Agent": "sne.space/astronomy-engine (academic supernova catalog)"},
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            if resp.status != 200:
                return None
            if provider_quota is not None:
                try:
                    provider_quota.record_success("host")
                except Exception:
                    pass
            return resp.read().decode("utf-8", errors="replace")
    except Exception as exc:
        logger.debug("Host lookup request failed for %s: %s", url, exc)
        return None


def _query_simbad_host(ra_deg: float, dec_deg: float, radius_arcsec: float = 60.0) -> Optional[Dict[str, Any]]:
    radius_deg = radius_arcsec / 3600.0
    adql = (
        "SELECT TOP 8 main_id, otype, ra, dec, rvz_redshift, "
        f"DISTANCE(POINT('ICRS', ra, dec), POINT('ICRS', {ra_deg:.6f}, {dec_deg:.6f}))*3600 AS sep "
        "FROM basic "
        f"WHERE CONTAINS(POINT('ICRS', ra, dec), CIRCLE('ICRS', {ra_deg:.6f}, {dec_deg:.6f}, {radius_deg:.6f}))=1 "
        "ORDER BY sep ASC"
    )
    base = (os.environ.get("SNE_SIMBAD_TAP_URL") or "https://simbad.cfa.harvard.edu/simbad/sim-tap/sync").rstrip("?")
    url = f"{base}?" + urllib.parse.urlencode({
        "request": "doQuery",
        "lang": "adql",
        "format": "json",
        "query": adql,
    })
    raw = _http_get(url, timeout=6.0)
    if not raw:
        return None
    try:
        payload = json.loads(raw)
    except Exception:
        return None
    rows = payload.get("data") or []
    for row in rows:
        if not isinstance(row, list) or len(row) < 6:
            continue
        main_id, otype, h_ra, h_dec, z_val, sep = row[:6]
        ot = str(otype or "").strip()
        if ot not in _GALAXY_OTYPES and "G" not in ot:
            continue
        name = re.sub(r"\s+", " ", str(main_id or "")).strip()
        if not name:
            continue
        if name.startswith("NAME "):
            name = name[5:].strip()
        out: Dict[str, Any] = {
            "host": name,
            "source_name": "SIMBAD",
            "source_url": "https://simbad.cfa.harvard.edu/simbad/",
        }
        try:
            hra_f, hdec_f = float(h_ra), float(h_dec)
            ra_s, dec_s = _deg_to_hms_dms(hra_f, hdec_f)
            out["hostra"] = ra_s
            out["hostdec"] = dec_s
            sep_f = float(sep) if sep is not None else _angular_sep_arcsec(ra_deg, dec_deg, hra_f, hdec_f)
            out["hostoffsetang"] = f"{sep_f:.2f}"
        except (TypeError, ValueError):
            pass
        try:
            if z_val is not None and 0.0 < float(z_val) < 5.0:
                out["redshift"] = f"{float(z_val):.6f}".rstrip("0").rstrip(".")
        except (TypeError, ValueError):
            pass
        return out
    return None


def _query_vizier_glade_host(ra_deg: float, dec_deg: float, radius_arcsec: float = 60.0) -> Optional[Dict[str, Any]]:
    base = (os.environ.get("SNE_VIZIER_VOTABLE_URL") or "https://vizier.cfa.harvard.edu/viz-bin/votable").rstrip("?")
    url = (
        f"{base}?-source=VII/281/glade2"
        f"&-c={ra_deg:.5f}{dec_deg:+.5f}&-c.rs={radius_arcsec:.0f}"
        "&-out=PGC,GWGC,HyperLEDA,2MASS,RAJ2000,DEJ2000,z,Dist&-out.max=5"
    )
    xml_txt = _http_get(url, timeout=6.0)
    if not xml_txt or "<TR>" not in xml_txt:
        return None
    best: Optional[tuple[float, Dict[str, Any]]] = None
    for tr in re.findall(r"<TR>(.*?)</TR>", xml_txt, re.S):
        tds = [re.sub(r"<[^>]+>", "", td).strip() for td in re.findall(r"<TD[^>]*>(.*?)</TD>", tr, re.S)]
        if len(tds) < 8:
            continue
        pgc, gwgc, hl, twomass, hra, hdec, z_s, dist_s = tds[:8]
        name = gwgc or hl or (f"PGC {pgc}" if pgc else "") or (f"2MASX J{twomass}" if twomass else "")
        if not name or name.lower() in ("null", "none"):
            continue
        try:
            hra_f, hdec_f = float(hra), float(hdec)
            sep = _angular_sep_arcsec(ra_deg, dec_deg, hra_f, hdec_f)
        except (TypeError, ValueError):
            continue
        rec: Dict[str, Any] = {
            "host": name,
            "source_name": "GLADE+ (VizieR VII/281)",
            "source_url": "https://vizier.cfa.harvard.edu/viz-bin/VizieR?-source=VII/281",
        }
        ra_s, dec_s = _deg_to_hms_dms(hra_f, hdec_f)
        rec["hostra"] = ra_s
        rec["hostdec"] = dec_s
        rec["hostoffsetang"] = f"{sep:.2f}"
        try:
            if z_s and 0.0 < float(z_s) < 5.0:
                rec["redshift"] = f"{float(z_s):.6f}".rstrip("0").rstrip(".")
        except ValueError:
            pass
        try:
            if dist_s and float(dist_s) > 0:
                rec["lumdist"] = f"{float(dist_s):.2f}"
        except ValueError:
            pass
        if best is None or sep < best[0]:
            best = (sep, rec)
    return best[1] if best else None


def resolve_host_for_coords(
    ra_deg: float,
    dec_deg: float,
    radius_arcsec: float = 60.0,
    use_cache: bool = True,
    max_cache_age: Optional[int] = _DEFAULT_CACHE_TTL_S,
) -> Optional[Dict[str, Any]]:
    """Resolve nearest catalogued host galaxy (+ redshift if known) for (ra, dec)."""
    if ra_deg is None or dec_deg is None:
        return None
    cache_key = f"{ra_deg:.4f}_{dec_deg:.4f}_{int(radius_arcsec)}"
    cache_file = CACHE_DIR / f"{cache_key}.json"
    if use_cache and cache_file.is_file():
        try:
            fresh = True
            if max_cache_age is not None:
                fresh = (time.time() - cache_file.stat().st_mtime) <= max_cache_age
            if fresh:
                cached = json.loads(cache_file.read_text(encoding="utf-8"))
                return cached if isinstance(cached, dict) and cached.get("host") else None
        except Exception:
            pass

    result = _query_simbad_host(ra_deg, dec_deg, radius_arcsec=radius_arcsec)
    if not result:
        result = _query_vizier_glade_host(ra_deg, dec_deg, radius_arcsec=radius_arcsec)

    if use_cache:
        try:
            CACHE_DIR.mkdir(parents=True, exist_ok=True)
            tmp = cache_file.with_name(f".{cache_file.name}.tmp.{os.getpid()}")
            tmp.write_text(json.dumps(result or {}), encoding="utf-8")
            os.replace(tmp, cache_file)
        except Exception:
            pass
    return result
