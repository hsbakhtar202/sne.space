"""Pan-STARRS1 / Young Supernova Experiment (YSE DR1) & Lasair photometry ingest.

Two complementary optical survey connectors (pure Python standard library):
1. **YSE DR1** (Aleo et al. 2023, ApJS 266, 9; ``2023ApJS..266....9A``):
   1,975 supernovae (2019–2021) with Pan-STARRS1 ``g,r,i,z`` + ZTF ``g,r``
   SNANA light curves hosted publicly on Zenodo (``record/7317476``, 1.76 MB).
   Downloaded once on demand into ``ingest/cache/yse_dr1/`` when an event in
   2019–2022 is enriched (or when ``SNE_YSE_DR1_DOWNLOAD=1``).
2. **Lasair ZTF/LSST API** (Smith et al. 2019, RNAAS 3, 26; ``2019RNAAS...3...26S``):
   Optional live cone + light-curve fetch when ``LASAIR_API_TOKEN`` (or
   ``SNE_LASAIR_API_TOKEN``) is configured in the environment.
"""
from __future__ import annotations

import json
import logging
import math
import os
import re
import tarfile
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Tuple

logger = logging.getLogger(__name__)

YSE_DR1_URL = "https://zenodo.org/api/records/7317476/files/yse_dr1_zenodo_snr_geq_4.tar.gz/content"
YSE_DR1_BIBCODE = "2023ApJS..266....9A"
YSE_DR1_REFERENCE = "Aleo et al. (2023)"
YSE_DR1_HOMEPAGE = "https://zenodo.org/records/7317476"

LASAIR_API_BASE = "https://lasair-ztf.lsst.ac.uk/api"
LASAIR_BIBCODE = "2019RNAAS...3...26S"
LASAIR_REFERENCE = "Smith et al. (2019)"

from ingest.cache_paths import cache_dir as _cache_dir

CACHE_DIR = _cache_dir("yse_dr1")
LASAIR_CACHE_DIR = _cache_dir("lasair")

# YSE DR1 SNANA filter mapping per official README:
# g, r, i, z -> Pan-STARRS1 (GPC1); X -> ZTF-g; Y -> ZTF-r
_YSE_FLT_MAP: Dict[str, Tuple[str, str, str]] = {
    "g": ("g", "Pan-STARRS1", "GPC1"),
    "r": ("r", "Pan-STARRS1", "GPC1"),
    "i": ("i", "Pan-STARRS1", "GPC1"),
    "z": ("z", "Pan-STARRS1", "GPC1"),
    "y": ("y", "Pan-STARRS1", "GPC1"),
    "X": ("g", "P48", "ZTF"),
    "Y": ("r", "P48", "ZTF"),
}

_SNID_YEAR_RE = re.compile(r"(?:^|[^0-9])(20\d{2})[a-z]{1,5}$", re.IGNORECASE)


def _extract_snid_candidates(canonical_name: str, aliases: Optional[Iterable[str]] = None) -> List[str]:
    """Return bare YSE SNID stems like ``2020abim`` from canonical name + aliases."""
    out: List[str] = []
    seen = set()
    names = [canonical_name] + (list(aliases) if aliases else [])
    for raw in names:
        s = re.sub(r"\s+", "", str(raw or ""))
        if not s:
            continue
        low = s.lower()
        for pref in ("sn", "at"):
            if low.startswith(pref) and len(s) > 4 and s[2:6].isdigit():
                stem = s[2:]
                if stem.lower() not in seen:
                    seen.add(stem.lower())
                    out.append(stem)
        if len(s) > 4 and s[:4].isdigit() and s.lower() not in seen:
            seen.add(s.lower())
            out.append(s)
    return out


def _in_yse_dr1_era(snids: List[str]) -> bool:
    for s in snids:
        if len(s) >= 4 and s[:4].isdigit():
            yr = int(s[:4])
            if 2019 <= yr <= 2022:
                return True
    return False


def ensure_yse_dr1_cache(*, allow_download: bool = True) -> Optional[Path]:
    """Ensure the YSE DR1 SNANA directory exists locally; return extracted root."""
    extract_dir = CACHE_DIR / "snana"
    marker = extract_dir / ".extracted"
    if marker.is_file():
        return extract_dir

    if not allow_download:
        return None
    if (os.environ.get("SNE_YSE_DR1_DOWNLOAD", "1")).strip().lower() in {"0", "false", "no"}:
        return None

    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    tar_path = CACHE_DIR / "yse_dr1_zenodo_snr_geq_4.tar.gz"
    try:
        if not tar_path.is_file():
            req = urllib.request.Request(
                YSE_DR1_URL,
                headers={"User-Agent": "sne.space/2.0 (+https://sne.space)"},
            )
            with urllib.request.urlopen(req, timeout=30.0) as resp:
                data = resp.read()
            tmp = tar_path.with_suffix(".gz.tmp")
            tmp.write_bytes(data)
            tmp.replace(tar_path)

        extract_dir.mkdir(parents=True, exist_ok=True)
        with tarfile.open(tar_path, "r:gz") as tf:
            for member in tf.getmembers():
                if not member.isfile():
                    continue
                name_clean = Path(member.name).name
                if not name_clean or name_clean.startswith("."):
                    continue
                if not (name_clean.endswith(".dat") or name_clean.endswith(".txt")):
                    continue
                fobj = tf.extractfile(member)
                if fobj is None:
                    continue
                (extract_dir / name_clean).write_bytes(fobj.read())
        marker.write_text(str(int(time.time())), encoding="utf-8")
        return extract_dir
    except Exception as exc:
        logger.debug("YSE DR1 cache download/extract failed: %s", exc)
        return None


def find_yse_dr1_file(
    canonical_name: str,
    aliases: Optional[Iterable[str]] = None,
    *,
    allow_download: bool = True,
) -> Optional[Path]:
    """Locate a matching YSE DR1 SNANA light-curve file for ``canonical_name``."""
    snids = _extract_snid_candidates(canonical_name, aliases)
    if not snids:
        return None
    # Do not trigger archive download for events outside the 2019-2022 YSE DR1 window
    extract_dir = CACHE_DIR / "snana"
    if not (extract_dir / ".extracted").is_file():
        if not allow_download or not _in_yse_dr1_era(snids):
            return None
        extract_dir = ensure_yse_dr1_cache(allow_download=allow_download)
        if extract_dir is None:
            return None

    for snid in snids:
        for cand in (f"{snid}.snana.dat", f"{snid}.dat", f"SN{snid}.snana.dat"):
            p = extract_dir / cand
            if p.is_file():
                return p
    # Case-insensitive fallback scan over cached filenames
    wanted = {f"{s.lower()}.snana.dat" for s in snids} | {f"{s.lower()}.dat" for s in snids}
    try:
        for p in extract_dir.iterdir():
            if p.name.lower() in wanted:
                return p
    except Exception:
        pass
    return None


def parse_yse_snana_lightcurve(
    snana_text: str,
    source_alias: str = "1",
    *,
    include_ztf: bool = False,
) -> Tuple[Dict[str, Any], List[Dict[str, Any]]]:
    """Parse a YSE DR1 SNANA light curve into ``(metadata, photometry)``.

    By default keeps Pan-STARRS1 ``g,r,i,z,y`` rows (``include_ztf=False``) so
    ZTF observations already ingested from ALeRCE/Fink are not duplicated, while
    still allowing ``include_ztf=True`` when desired.
    """
    meta: Dict[str, Any] = {}
    photometry: List[Dict[str, Any]] = []
    if not snana_text:
        return meta, photometry

    col_idx: Dict[str, int] = {}
    for line in snana_text.splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        if stripped.startswith("VARLIST:"):
            cols = stripped[len("VARLIST:"):].strip().split()
            col_idx = {c.upper(): i for i, c in enumerate(cols)}
            continue
        if stripped.startswith("OBS:"):
            vals = stripped[len("OBS:"):].strip().split()
            if not col_idx:
                continue

            def _col(name: str) -> Optional[str]:
                idx = col_idx.get(name)
                if idx is None or idx >= len(vals):
                    return None
                return vals[idx]

            flt_raw = (_col("FLT") or _col("BAND") or "").strip()
            flt_info = _YSE_FLT_MAP.get(flt_raw)
            if flt_info is None:
                continue
            band, telescope, instrument = flt_info
            if not include_ztf and telescope == "P48":
                continue

            mjd_s = _col("MJD")
            try:
                mjd = float(mjd_s) if mjd_s is not None else None
            except ValueError:
                mjd = None
            if mjd is None or mjd < 50000.0 or mjd > 80000.0:
                continue

            mag_val: Optional[float] = None
            err_val: Optional[float] = None
            is_limit = False

            mag_s = _col("MAG")
            err_s = _col("MAGERR")
            if mag_s is not None:
                try:
                    mv = float(mag_s)
                    if 5.0 < mv < 35.0:
                        mag_val = mv
                except ValueError:
                    pass
            if err_s is not None:
                try:
                    ev = float(err_s)
                    if 0.0 <= ev < 5.0:
                        err_val = ev
                except ValueError:
                    pass

            # Fallback to SNANA FLUXCAL / FLUXCALERR (ZP = 27.5 AB)
            if mag_val is None:
                f_s = _col("FLUXCAL")
                fe_s = _col("FLUXCALERR")
                try:
                    flux = float(f_s) if f_s is not None else None
                    ferr = float(fe_s) if fe_s is not None else None
                except ValueError:
                    flux, ferr = None, None
                if flux is not None and ferr is not None and ferr > 0:
                    if flux >= 3.0 * ferr:
                        mag_val = 27.5 - 2.5 * math.log10(flux)
                        err_val = (2.5 / math.log(10.0)) * (ferr / flux)
                    else:
                        mag_val = 27.5 - 2.5 * math.log10(3.0 * ferr)
                        is_limit = True

            if mag_val is None or not (5.0 < mag_val < 35.0):
                continue

            entry: Dict[str, Any] = {
                "time": f"{mjd:.5f}",
                "u_time": "MJD",
                "band": band,
                "magnitude": f"{mag_val:.4f}",
                "system": "AB",
                "telescope": telescope,
                "instrument": instrument,
                "survey": "YSE",
                "upperlimit": is_limit,
                "source": source_alias,
            }
            if is_limit:
                entry["upperlimitsigma"] = "3"
                entry["kind"] = "non_detection"
            elif err_val is not None:
                entry["e_magnitude"] = f"{err_val:.4f}"
            photometry.append(entry)
        elif ":" in stripped and not stripped.startswith(("NOBS:", "NVAR:", "END:")):
            k, _, v = stripped.partition(":")
            key = k.strip().upper()
            val = v.strip()
            if key == "SPEC_CLASS" and val and val.upper() not in {"NONE", "UNKNOWN", "NAN", "-"}:
                meta["claimedtype"] = val
            elif key == "REDSHIFT_FINAL" and val:
                m_z = re.match(r"([0-9.eE+-]+)", val)
                if m_z:
                    try:
                        zv = float(m_z.group(1))
                        if 0.0 < zv < 5.0:
                            meta["redshift"] = f"{zv:.6g}"
                    except ValueError:
                        pass
            elif key == "VETTED_HOST_GALAXY_NAME" and val and val.upper() not in {"NONE", "UNKNOWN", "NAN", "-"}:
                meta["host"] = val

    photometry.sort(key=lambda p: (float(p["time"]), p.get("band", "")))
    return meta, photometry


def get_yse_dr1_photometry(
    canonical_name: str,
    aliases: Optional[Iterable[str]] = None,
    source_alias: str = "1",
    *,
    allow_download: bool = True,
    include_ztf: bool = False,
) -> Tuple[Dict[str, Any], List[Dict[str, Any]]]:
    """Fetch and parse YSE DR1 Pan-STARRS1 photometry for ``canonical_name``."""
    fp = find_yse_dr1_file(canonical_name, aliases=aliases, allow_download=allow_download)
    if fp is None:
        return {}, []
    try:
        text = fp.read_text(encoding="utf-8", errors="replace")
    except Exception:
        return {}, []
    return parse_yse_snana_lightcurve(text, source_alias=source_alias, include_ztf=include_ztf)


# ---------------------------------------------------------------------------
# Optional Lasair ZTF/LSST Public API connector (token-gated)
# ---------------------------------------------------------------------------

def get_lasair_api_token() -> Optional[str]:
    for key in ("LASAIR_API_TOKEN", "SNE_LASAIR_API_TOKEN"):
        val = (os.environ.get(key) or "").strip()
        if val:
            return val
    return None


def parse_lasair_object_payload(
    payload: Dict[str, Any],
    source_alias: str = "1",
) -> Tuple[Optional[str], List[Dict[str, Any]]]:
    """Parse Lasair ``/api/object/`` payload (both ``candidates`` and ``forcedphot``)."""
    if not isinstance(payload, dict):
        return None, []

    oid = payload.get("_lasair_objectId") or payload.get("objectId")
    photometry: List[Dict[str, Any]] = []
    fid_map = {1: "g", 2: "r", 3: "i"}

    # 1. Alert packet detections & non-detection limits
    for c in payload.get("candidates") or []:
        if not isinstance(c, dict):
            continue
        jd = c.get("jd")
        fid = c.get("fid")
        band = fid_map.get(int(fid)) if fid in (1, 2, 3, "1", "2", "3") else None
        if jd is None or band is None:
            continue
        try:
            mjd = float(jd) - 2400000.5
        except (TypeError, ValueError):
            continue
        mag = c.get("magpsf")
        emag = c.get("sigmapsf")
        lim = c.get("diffmaglim")
        if mag is not None:
            try:
                mv = float(mag)
                if not (5.0 < mv < 35.0):
                    continue
                entry: Dict[str, Any] = {
                    "time": f"{mjd:.5f}",
                    "u_time": "MJD",
                    "band": band,
                    "magnitude": f"{mv:.4f}",
                    "system": "AB",
                    "telescope": "P48",
                    "instrument": "ZTF",
                    "survey": "Lasair",
                    "upperlimit": False,
                    "source": source_alias,
                }
                if emag is not None:
                    entry["e_magnitude"] = f"{float(emag):.4f}"
                photometry.append(entry)
            except (TypeError, ValueError):
                continue
        elif lim is not None:
            try:
                lv = float(lim)
                if 5.0 < lv < 35.0:
                    photometry.append({
                        "time": f"{mjd:.5f}",
                        "u_time": "MJD",
                        "band": band,
                        "magnitude": f"{lv:.4f}",
                        "system": "AB",
                        "telescope": "P48",
                        "instrument": "ZTF",
                        "survey": "Lasair",
                        "upperlimit": True,
                        "kind": "non_detection",
                        "source": source_alias,
                    })
            except (TypeError, ValueError):
                continue

    # 2. ZTF Forced Photometry (forcediffimflux / forcediffimfluxunc + magzpsci)
    for fp in payload.get("forcedphot") or []:
        if not isinstance(fp, dict):
            continue
        jd = fp.get("jd")
        fid = fp.get("fid")
        band = fid_map.get(int(fid)) if fid in (1, 2, 3, "1", "2", "3") else None
        flux = fp.get("forcediffimflux")
        flux_unc = fp.get("forcediffimfluxunc")
        zp = fp.get("magzpsci")
        if jd is None or band is None or flux is None or flux_unc is None or zp is None:
            continue
        try:
            mjd = float(jd) - 2400000.5
            fl = float(flux)
            fl_u = float(flux_unc)
            zp_v = float(zp)
        except (TypeError, ValueError):
            continue
        if not (math.isfinite(mjd) and math.isfinite(fl) and math.isfinite(fl_u) and math.isfinite(zp_v)):
            continue
        if fl_u <= 0 or zp_v <= 10.0:
            continue
        if fl >= 3.0 * fl_u:
            mv = zp_v - 2.5 * math.log10(fl)
            ev = (2.5 / math.log(10.0)) * (fl_u / fl)
            if 5.0 < mv < 35.0:
                photometry.append({
                    "time": f"{mjd:.5f}",
                    "u_time": "MJD",
                    "band": band,
                    "magnitude": f"{mv:.4f}",
                    "e_magnitude": f"{ev:.4f}",
                    "system": "AB",
                    "telescope": "P48",
                    "instrument": "ZTF",
                    "survey": "Lasair Forced",
                    "upperlimit": False,
                    "source": source_alias,
                })
        else:
            lv = zp_v - 2.5 * math.log10(3.0 * fl_u)
            if 5.0 < lv < 35.0:
                photometry.append({
                    "time": f"{mjd:.5f}",
                    "u_time": "MJD",
                    "band": band,
                    "magnitude": f"{lv:.4f}",
                    "system": "AB",
                    "telescope": "P48",
                    "instrument": "ZTF",
                    "survey": "Lasair Forced",
                    "upperlimit": True,
                    "upperlimitsigma": "3",
                    "kind": "non_detection",
                    "source": source_alias,
                })

    photometry.sort(key=lambda p: (float(p["time"]), p.get("band", "")))
    return (str(oid) if oid else None), photometry


def fetch_lasair_photometry(
    canonical_name: str,
    ra_deg: float,
    dec_deg: float,
    source_alias: str = "1",
    *,
    radius_arcsec: float = 5.0,
    use_cache: bool = True,
) -> Tuple[Optional[str], List[Dict[str, Any]]]:
    """Query Lasair ZTF cone + object (candidates + forcedphot) when ``LASAIR_API_TOKEN`` is set."""
    LASAIR_CACHE_DIR.mkdir(parents=True, exist_ok=True)
    safe = re.sub(r"[^A-Za-z0-9._-]", "_", canonical_name)
    cache_path = LASAIR_CACHE_DIR / f"{safe}.json"

    payload: Optional[Dict[str, Any]] = None
    if use_cache and cache_path.is_file():
        try:
            payload = json.loads(cache_path.read_text(encoding="utf-8"))
        except Exception:
            payload = None

    if payload is None:
        token = get_lasair_api_token()
        if not token:
            return None, []
        headers = {
            "Authorization": f"Token {token}",
            "User-Agent": "sne.space/2.0 (+https://sne.space)",
            "Accept": "application/json",
        }
        try:
            cone_url = (
                f"{LASAIR_API_BASE}/cone/?ra={ra_deg:.6f}&dec={dec_deg:.6f}"
                f"&radius={radius_arcsec:.1f}&requestType=nearest&format=json"
            )
            req = urllib.request.Request(cone_url, headers=headers)
            with urllib.request.urlopen(req, timeout=15.0) as resp:
                cone_res = json.loads(resp.read().decode("utf-8", errors="replace"))
            oid = cone_res.get("object") if isinstance(cone_res, dict) else None
            if not oid:
                return None, []
            obj_url = f"{LASAIR_API_BASE}/object/?objectId={urllib.parse.quote(str(oid))}&format=json"
            req2 = urllib.request.Request(obj_url, headers=headers)
            with urllib.request.urlopen(req2, timeout=15.0) as resp2:
                payload = json.loads(resp2.read().decode("utf-8", errors="replace"))
            if isinstance(payload, dict):
                payload["_lasair_objectId"] = str(oid)
                cache_path.write_text(json.dumps(payload), encoding="utf-8")
        except Exception as exc:
            logger.debug("Lasair API request failed for %s: %s", canonical_name, exc)
            return None, []

    return parse_lasair_object_payload(payload, source_alias=source_alias)


def parse_lasair_sherlock_payload(payload: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """Parse Lasair ``/api/sherlock/position/`` response into a clean context dict."""
    if not isinstance(payload, dict):
        return None
    classes = payload.get("classifications") or {}
    xmatches = payload.get("crossmatches") or []
    top_class = None
    description = None
    if isinstance(classes, dict) and classes:
        first_val = next(iter(classes.values()))
        if isinstance(first_val, list) and first_val:
            top_class = str(first_val[0]) if first_val[0] else None
            if len(first_val) >= 2 and first_val[1]:
                # Strip HTML tags from Sherlock summary prose cleanly
                description = re.sub(r"<[^>]+>", "", str(first_val[1])).strip()

    best = xmatches[0] if (isinstance(xmatches, list) and xmatches and isinstance(xmatches[0], dict)) else {}
    if not top_class and not best:
        return None

    out: Dict[str, Any] = {
        "classification": top_class or best.get("association_type"),
        "description": description,
        "catalogue_table": best.get("catalogue_table_name"),
        "host": best.get("catalogue_object_id"),
        "host_type": best.get("catalogue_object_type"),
        "separation_arcsec": best.get("separationArcsec"),
        "physical_separation_kpc": best.get("physical_separation_kpc"),
        "direct_distance_mpc": best.get("direct_distance"),
        "redshift_distance_mpc": best.get("distance"),
        "z": best.get("z"),
        "photo_z": best.get("photoZ"),
        "photo_z_err": best.get("photoZErr"),
        "major_axis_arcsec": best.get("major_axis_arcsec"),
        "reliability": best.get("classificationReliability"),
    }
    return {k: v for k, v in out.items() if v is not None and v != ""}


def fetch_lasair_sherlock(
    canonical_name: str,
    ra_deg: float,
    dec_deg: float,
    *,
    use_cache: bool = True,
) -> Optional[Dict[str, Any]]:
    """Query Lasair all-sky Sherlock contextual host & direct-distance classifier.

    Works on BOTH northern and southern hemispheres (independent of ZTF footprint)
    whenever ``LASAIR_API_TOKEN`` is configured.
    """
    sh_dir = LASAIR_CACHE_DIR / "sherlock"
    sh_dir.mkdir(parents=True, exist_ok=True)
    safe = re.sub(r"[^A-Za-z0-9._-]", "_", canonical_name)
    cache_path = sh_dir / f"{safe}.json"

    payload: Optional[Dict[str, Any]] = None
    if use_cache and cache_path.is_file():
        try:
            payload = json.loads(cache_path.read_text(encoding="utf-8"))
        except Exception:
            payload = None

    if payload is None:
        token = get_lasair_api_token()
        if not token:
            return None
        headers = {
            "Authorization": f"Token {token}",
            "User-Agent": "sne.space/2.0 (+https://sne.space)",
            "Accept": "application/json",
        }
        try:
            url = (
                f"{LASAIR_API_BASE}/sherlock/position/"
                f"?ra={ra_deg:.6f}&dec={dec_deg:.6f}&lite=true&format=json"
            )
            req = urllib.request.Request(url, headers=headers)
            with urllib.request.urlopen(req, timeout=15.0) as resp:
                payload = json.loads(resp.read().decode("utf-8", errors="replace"))
            if isinstance(payload, dict):
                cache_path.write_text(json.dumps(payload), encoding="utf-8")
        except Exception as exc:
            logger.debug("Lasair Sherlock request failed for %s: %s", canonical_name, exc)
            return None

    return parse_lasair_sherlock_payload(payload)
