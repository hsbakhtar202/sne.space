"""Fink broker client for Rubin/LSST and ZTF photometry and crossmatches.

Supports:
  1. Rubin/LSST alerts via ``https://api.lsst.fink-portal.org/api/v1/``:
     - Direct lookup by Rubin ``diaObjectId`` (e.g. extracted from TNS alias
       ``LSST-AP-DO-171281929198895229``)
     - Coordinate cone search fallback (``/api/v1/conesearch``) for southern-sky
       and Rubin discoveries that lack a numeric alias
     - Exact AB magnitude conversion from calibrated ``r:psfFlux`` (nanoJanskys):
       ``m_AB = 31.4 - 2.5 * log10(psfFlux_nJy)``
       ``sigma_m = (2.5 / ln(10)) * (psfFluxErr / psfFlux)``
     - Built-in host/catalog crossmatch extraction (Mangrove HyperLEDA / 2MASS
       host galaxy name, luminosity distance, Legacy DR8 photo-z).
  2. ZTF alerts via ``https://api.ztf.fink-portal.org/api/v1/``:
     - Complements ALeRCE for fresh ZTF alerts that ALeRCE has not indexed yet.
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
from typing import Any, Dict, List, Optional, Tuple

try:
    from ingest import provider_quota
except Exception:  # noqa: BLE001
    provider_quota = None  # type: ignore

logger = logging.getLogger(__name__)

from ingest.cache_paths import cache_dir as _cache_dir

CACHE_DIR = _cache_dir("fink")
LSST_CACHE_DIR = CACHE_DIR / "lsst"
LSST_CONE_CACHE_DIR = CACHE_DIR / "lsst_cones"
ZTF_CACHE_DIR = CACHE_DIR / "ztf"
ZTF_CONE_CACHE_DIR = CACHE_DIR / "ztf_cones"
TNS_RESOLVER_CACHE_DIR = CACHE_DIR / "tns_resolver"

_ZTF_FID_TO_BAND = {1: "g", 2: "r", 3: "i"}
_LN10_FACTOR = 2.5 / math.log(10.0)  # 1.0857362047581294
_NJY_ZEROPOINT = 31.4  # AB mag zeropoint for flux in nanoJanskys (3631 Jy = 3.631e12 nJy)
_LSST_ID_RE = re.compile(r"(?:LSST[-_A-Z]*[-_])?(\d{15,20})\b")


def _fink_lsst_base() -> str:
    return (os.environ.get("SNE_FINK_LSST_BASE") or "https://api.lsst.fink-portal.org/api/v1").rstrip("/")


def _fink_ztf_base() -> str:
    return (os.environ.get("SNE_FINK_ZTF_BASE") or "https://api.ztf.fink-portal.org/api/v1").rstrip("/")


def extract_lsst_dia_object_id(aliases: List[str]) -> Optional[str]:
    """Extract a Rubin/LSST numeric ``diaObjectId`` from event aliases."""
    for raw in aliases or []:
        if not raw:
            continue
        s = str(raw).strip()
        if "LSST" not in s.upper():
            continue
        m = _LSST_ID_RE.search(s)
        if m:
            return m.group(1)
    return None


def _http_get_json(url: str, timeout: int = 10) -> Optional[Any]:
    if provider_quota is not None:
        try:
            provider_quota.acquire("fink")
        except Exception:
            pass
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": "OpenSupernovaCatalog-Ingest/2.0 (https://sne.space)",
            "Accept": "application/json",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            if resp.status != 200:
                return None
            if provider_quota is not None:
                try:
                    provider_quota.record_success("fink")
                except Exception:
                    pass
            return json.loads(resp.read().decode("utf-8", errors="replace"))
    except urllib.error.HTTPError as e:
        if e.code == 429 and provider_quota is not None:
            reset = None
            try:
                reset = float(e.headers.get("retry-after") or 0) or None
            except Exception:
                reset = None
            try:
                provider_quota.record_429("fink", reset)
            except Exception:
                pass
        logger.debug("Fink HTTP %s for %s", e.code, url)
    except Exception as e:
        logger.debug("Fink request failed for %s: %s", url, e)
    return None


def _read_cache(path: Path, max_cache_age: Optional[int]) -> Optional[Any]:
    if not path.is_file():
        return None
    if max_cache_age is not None:
        try:
            if (time.time() - path.stat().st_mtime) > max_cache_age:
                return None
        except OSError:
            return None
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return None


def _write_cache(path: Path, payload: Any) -> None:
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_name(f".{path.name}.tmp.{os.getpid()}")
        tmp.write_text(json.dumps(payload), encoding="utf-8")
        os.replace(tmp, path)
    except Exception:
        pass


def find_fink_lsst_object_by_coords(
    ra_deg: float,
    dec_deg: float,
    radius_arcsec: float = 6.0,
    timeout: int = 8,
    use_cache: bool = True,
    max_cache_age: Optional[int] = 86400,
) -> Optional[str]:
    """Query Fink LSST conesearch to find a Rubin ``diaObjectId`` near (ra, dec)."""
    if ra_deg is None or dec_deg is None:
        return None
    # Rubin Observatory is in Chile (Cerro Pachon, lat -30.2°); sky reach is dec <= +25°.
    if dec_deg > 25.0:
        return None

    coord_key = f"{ra_deg:.5f}_{dec_deg:.5f}_{radius_arcsec:.1f}"
    cache_file = LSST_CONE_CACHE_DIR / f"{coord_key}.json"
    if use_cache:
        cached = _read_cache(cache_file, max_cache_age)
        if isinstance(cached, dict) and "diaObjectId" in cached:
            return cached.get("diaObjectId")

    qs = urllib.parse.urlencode({
        "ra": f"{ra_deg:.6f}",
        "dec": f"{dec_deg:.6f}",
        "radius": f"{radius_arcsec:.1f}",
        "output-format": "json",
    })
    url = f"{_fink_lsst_base()}/conesearch?{qs}"
    data = _http_get_json(url, timeout=timeout)
    oid: Optional[str] = None
    if isinstance(data, list) and data:
        first = data[0] if isinstance(data[0], dict) else {}
        raw_id = first.get("r:diaObjectId") or first.get("diaObjectId")
        if raw_id is not None:
            oid = str(raw_id).strip()
    if use_cache and data is not None:
        _write_cache(cache_file, {"diaObjectId": oid})
    return oid


def get_fink_lsst_sources(
    dia_object_id: str,
    timeout: int = 10,
    use_cache: bool = True,
    max_cache_age: Optional[int] = 86400,
) -> Optional[List[Dict[str, Any]]]:
    """Fetch Rubin/LSST alert detections for a ``diaObjectId`` from Fink."""
    oid = str(dia_object_id or "").strip()
    if not oid or not oid.isdigit():
        return None

    cache_file = LSST_CACHE_DIR / f"{oid}.json"
    if use_cache:
        cached = _read_cache(cache_file, max_cache_age)
        if isinstance(cached, list):
            return cached

    qs = urllib.parse.urlencode({"diaObjectId": oid, "output-format": "json"})
    url = f"{_fink_lsst_base()}/sources?{qs}"
    data = _http_get_json(url, timeout=timeout)
    if isinstance(data, list):
        if use_cache:
            _write_cache(cache_file, data)
        return data
    return None


def convert_fink_lsst_to_astrocats_photometry(
    sources: List[Dict[str, Any]],
    source_alias: str,
) -> List[Dict[str, Any]]:
    """Convert Fink Rubin/LSST source rows into AstroCats photometry entries."""
    photometry: List[Dict[str, Any]] = []
    seen: set[str] = set()
    for row in sources or []:
        if not isinstance(row, dict):
            continue
        mjd = row.get("r:midpointMjdTai")
        flux = row.get("r:psfFlux")
        flux_err = row.get("r:psfFluxErr")
        band_raw = str(row.get("r:band") or "").strip()
        if mjd is None or flux is None:
            continue
        try:
            mjd_f = float(mjd)
            flux_f = float(flux)
        except (TypeError, ValueError):
            continue
        if flux_f <= 0.0:
            continue
        mag = _NJY_ZEROPOINT - 2.5 * math.log10(flux_f)
        if not (5.0 <= mag <= 30.0):
            continue
        band = f"{band_raw}-LSST" if (band_raw and "LSST" not in band_raw) else (band_raw or "LSST")
        sid = row.get("r:diaSourceId")
        dedupe = f"{sid}" if sid is not None else f"{mjd_f:.5f}:{band}:{mag:.3f}"
        if dedupe in seen:
            continue
        seen.add(dedupe)

        entry: Dict[str, Any] = {
            "time": f"{mjd_f:.5f}",
            "magnitude": f"{mag:.4f}",
            "band": band,
            "telescope": "Rubin_LSSTCam",
            "instrument": "LSSTCam",
            "u_time": "MJD",
            "source": source_alias,
            "upperlimit": False,
            "kind": "detection",
        }
        if flux_err is not None:
            try:
                err_f = float(flux_err)
                if err_f > 0:
                    e_mag = _LN10_FACTOR * (err_f / flux_f)
                    if 0 < e_mag < 5.0:
                        entry["e_magnitude"] = f"{e_mag:.4f}"
            except (TypeError, ValueError):
                pass
        if sid is not None:
            entry["candid"] = f"fink-lsst:{sid}"
        photometry.append(entry)

    photometry.sort(key=lambda x: float(x.get("time", 0)))
    return photometry


def extract_fink_lsst_crossmatch(sources: List[Dict[str, Any]]) -> Dict[str, Any]:
    """Extract verified host/catalog crossmatch metadata from Fink LSST rows."""
    out: Dict[str, Any] = {}
    for row in sources or []:
        if not isinstance(row, dict):
            continue
        hl = str(row.get("f:xm_mangrove_HyperLEDA_name") or "").strip()
        twomass = str(row.get("f:xm_mangrove_2MASS_name") or "").strip()
        if not out.get("host"):
            if hl and hl.lower() not in ("none", "nan", "null"):
                out["host"] = hl
            elif twomass and twomass.lower() not in ("none", "nan", "null"):
                out["host"] = f"2MASX J{twomass}" if not twomass.upper().startswith("2MAS") else twomass
        if "lumdist" not in out:
            ld = row.get("f:xm_mangrove_lum_dist")
            try:
                if ld is not None and float(ld) > 0:
                    out["lumdist"] = round(float(ld), 2)
            except (TypeError, ValueError):
                pass
        if "zphot" not in out:
            zp = row.get("f:xm_legacydr8_zphot")
            try:
                if zp is not None and 0.0 < float(zp) < 5.0:
                    out["zphot"] = round(float(zp), 4)
            except (TypeError, ValueError):
                pass
        if out.get("host") and "lumdist" in out:
            break
    return out


def get_fink_ztf_lightcurve(
    ztf_oid: str,
    timeout: int = 10,
    use_cache: bool = True,
    max_cache_age: Optional[int] = 86400,
) -> Optional[List[Dict[str, Any]]]:
    """Fetch ZTF detections for a ZTF OID from Fink ZTF API."""
    oid = str(ztf_oid or "").strip().split()[0]
    if not (oid.startswith("ZTF") and len(oid) >= 12):
        return None

    cache_file = ZTF_CACHE_DIR / f"{oid}.json"
    if use_cache:
        cached = _read_cache(cache_file, max_cache_age)
        if isinstance(cached, list):
            return cached

    qs = urllib.parse.urlencode({"objectId": oid, "output-format": "json"})
    url = f"{_fink_ztf_base()}/objects?{qs}"
    data = _http_get_json(url, timeout=timeout)
    if isinstance(data, list):
        if use_cache:
            _write_cache(cache_file, data)
        return data
    return None


def convert_fink_ztf_to_astrocats_photometry(
    rows: List[Dict[str, Any]],
    source_alias: str,
) -> List[Dict[str, Any]]:
    """Convert Fink ZTF object rows into AstroCats photometry entries."""
    photometry: List[Dict[str, Any]] = []
    seen: set[str] = set()
    for row in rows or []:
        if not isinstance(row, dict):
            continue
        jd = row.get("i:jd")
        mag = row.get("i:magpsf")
        sig = row.get("i:sigmapsf")
        fid = row.get("i:fid")
        if jd is None or mag is None:
            continue
        try:
            mjd = float(jd) - 2400000.5
            mag_f = float(mag)
        except (TypeError, ValueError):
            continue
        band = _ZTF_FID_TO_BAND.get(int(fid) if str(fid).isdigit() else -1, str(fid or ""))
        candid = row.get("i:candid")
        dedupe = str(candid) if candid is not None else f"{mjd:.5f}:{band}:{mag_f:.3f}"
        if dedupe in seen:
            continue
        seen.add(dedupe)
        entry: Dict[str, Any] = {
            "time": f"{mjd:.5f}",
            "magnitude": f"{mag_f:.4f}",
            "band": band,
            "telescope": "ZTF",
            "instrument": "ZTF",
            "u_time": "MJD",
            "source": source_alias,
            "upperlimit": False,
            "kind": "detection",
        }
        if sig is not None:
            try:
                entry["e_magnitude"] = f"{float(sig):.4f}"
            except (TypeError, ValueError):
                pass
        if candid is not None:
            entry["candid"] = str(candid)
        photometry.append(entry)

    photometry.sort(key=lambda x: float(x.get("time", 0)))
    return photometry


def find_fink_ztf_object_by_coords(
    ra_deg: float,
    dec_deg: float,
    radius_arcsec: float = 6.0,
    timeout: int = 8,
    use_cache: bool = True,
    max_cache_age: Optional[int] = 86400,
) -> Optional[str]:
    """Query Fink ZTF conesearch to find a ZTF OID near (ra, dec) when ALeRCE misses it."""
    if ra_deg is None or dec_deg is None or dec_deg < -32.0:
        return None

    coord_key = f"{ra_deg:.5f}_{dec_deg:.5f}_{radius_arcsec:.1f}"
    cache_file = ZTF_CONE_CACHE_DIR / f"{coord_key}.json"
    if use_cache:
        cached = _read_cache(cache_file, max_cache_age)
        if isinstance(cached, dict) and "objectId" in cached:
            return cached.get("objectId")

    qs = urllib.parse.urlencode({
        "ra": f"{ra_deg:.6f}",
        "dec": f"{dec_deg:.6f}",
        "radius": f"{radius_arcsec:.1f}",
        "output-format": "json",
    })
    url = f"{_fink_ztf_base()}/conesearch?{qs}"
    data = _http_get_json(url, timeout=timeout)
    oid: Optional[str] = None
    if isinstance(data, list) and data:
        for row in data:
            if not isinstance(row, dict):
                continue
            cand = str(row.get("i:objectId") or row.get("objectId") or "").strip()
            if cand.startswith("ZTF") and len(cand) >= 12:
                oid = cand
                break
    if use_cache and data is not None:
        _write_cache(cache_file, {"objectId": oid})
    return oid


def extract_fink_ztf_crossmatch(rows: List[Dict[str, Any]]) -> Dict[str, Any]:
    """Extract Mangrove host galaxy / distance and TNS classification from Fink ZTF rows."""
    out: Dict[str, Any] = {}
    for row in rows or []:
        if not isinstance(row, dict):
            continue
        hl = str(row.get("d:mangrove_HyperLEDA_name") or "").strip()
        twomass = str(row.get("d:mangrove_2MASS_name") or "").strip()
        if not out.get("host"):
            if hl and hl.lower() not in ("none", "nan", "null", "fail"):
                out["host"] = hl
            elif twomass and twomass.lower() not in ("none", "nan", "null", "fail"):
                out["host"] = f"2MASX J{twomass}" if not twomass.upper().startswith("2MAS") else twomass
        if "lumdist" not in out:
            ld = row.get("d:mangrove_lum_dist")
            try:
                if ld is not None and str(ld).lower() not in ("none", "nan", "null", ""):
                    if float(ld) > 0:
                        out["lumdist"] = round(float(ld), 2)
            except (TypeError, ValueError):
                pass
        if not out.get("tns_type"):
            tns_val = str(row.get("d:tns") or "").strip()
            if tns_val and tns_val.lower() not in ("none", "nan", "null", "fail"):
                out["tns_type"] = tns_val
        if out.get("host") and "lumdist" in out:
            break
    return out


def resolve_tns_via_fink(
    object_name: str,
    timeout: int = 8,
    use_cache: bool = True,
    max_cache_age: Optional[int] = 86400,
) -> Optional[Dict[str, str]]:
    """Query Fink's public TNS mirror (``/api/v1/resolver?resolver=tns``).

    Works without a TNS API key and without datacenter-IP 403 blocks, returning
    official TNS ``type``, ``redshift``, ``internalname`` (ZTF/LSST/ATLAS/GOTO),
    and ``discoverydate`` when present in Fink's TNS catalog.
    """
    raw = str(object_name or "").strip()
    if not raw:
        return None
    bare = raw[2:].strip() if raw.upper().startswith(("SN", "AT")) else raw
    bare = bare.lstrip()
    if not bare:
        return None

    cache_file = TNS_RESOLVER_CACHE_DIR / f"{bare}.json"
    if use_cache:
        cached = _read_cache(cache_file, max_cache_age)
        if isinstance(cached, dict):
            return cached if cached.get("found") else None

    candidates = [f"SN {bare}", f"AT {bare}"] if raw.upper().startswith("SN") else [f"AT {bare}", f"SN {bare}"]
    hit: Optional[Dict[str, Any]] = None
    for cand in candidates:
        qs = urllib.parse.urlencode({"resolver": "tns", "name": cand, "output-format": "json"})
        url = f"{_fink_ztf_base()}/resolver?{qs}"
        data = _http_get_json(url, timeout=timeout)
        if isinstance(data, list) and data and isinstance(data[0], dict):
            hit = data[0]
            break

    if not hit:
        if use_cache:
            _write_cache(cache_file, {"found": False})
        return None

    out: Dict[str, str] = {"found": "1"}
    for src_k, dst_k in (
        ("d:fullname", "fullname"),
        ("d:type", "type"),
        ("d:redshift", "redshift"),
        ("d:internalname", "internalname"),
        ("d:discoverydate", "discoverydate"),
        ("d:ra", "ra"),
        ("d:declination", "dec"),
    ):
        val = str(hit.get(src_k) or "").strip()
        if val and val.lower() not in ("nan", "none", "null", "---", "-"):
            out[dst_k] = val

    if use_cache:
        _write_cache(cache_file, out)
    return out
