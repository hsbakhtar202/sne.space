"""High-throughput, zero-TNS-hammering astronomy broker discovery feeds.

Provides bulk discovery & early-transient streams from official survey brokers
without making per-object requests to ``wis-tns.org``:

1. **Lasair ZTF SQL API** (``POST https://lasair-ztf.lsst.ac.uk/api/query/``)
   Queries Lasair's live ``crossmatch_tns`` mirror (pre-joined with ZTF
   ``objects`` and ``sherlock_classifications`` when desired) in a single bulk
   SQL query when ``LASAIR_API_TOKEN`` / ``SNE_LASAIR_API_TOKEN`` is set.
2. **Fink Broker** (ZTF + Vera C. Rubin LSST — zero auth required)
   - ZTF ``/api/v1/latests`` across ``Early SN Ia candidate``, ``SN candidate``,
     ``(TNS) SN Ia``, ``(TNS) SN II``, ``(TNS) SN IIn``.
   - LSST ``/api/v1/tags`` (``extragalactic_new_candidate``).
3. **ALeRCE Broker** (ZTF — zero auth required)
   - ``/ztf/v1/objects/?classifier=stamp_classifier&class_name=SN`` newest first.
"""
from __future__ import annotations

import datetime as _dt
import json
import logging
import os
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Dict, List, Optional

from ingest.coordinates import deg_to_ra_dec

logger = logging.getLogger(__name__)

LASAIR_QUERY_URL = "https://lasair-ztf.lsst.ac.uk/api/query/"
FINK_ZTF_LATESTS_URL = "https://api.ztf.fink-portal.org/api/v1/latests"
FINK_LSST_TAGS_URL = "https://api.lsst.fink-portal.org/api/v1/tags"
ALERCE_OBJECTS_URL = "https://api.alerce.online/ztf/v1/objects/"

_USER_AGENT = "sne.space/1.0 (+https://sne.space)"


def _lasair_token() -> str:
    return (os.environ.get("SNE_LASAIR_API_TOKEN") or os.environ.get("LASAIR_API_TOKEN") or "").strip()


def lasair_tns_row_to_pull_item(raw: Dict[str, Any]) -> Optional[Dict[str, str]]:
    """Convert one Lasair ``crossmatch_tns`` SQL row into ``pull_recent._row()`` format."""
    tns_name = str(raw.get("tns_name") or "").strip()
    if not tns_name:
        return None
    prefix = str(raw.get("tns_prefix") or "").strip()
    obj_type = str(raw.get("type") or "").strip()
    if not prefix:
        prefix = "SN" if (obj_type and obj_type.lower() not in ("", "none", "null", "unclassified")) else "AT"

    ra = raw.get("ra")
    decl = raw.get("decl")
    disc_date = str(raw.get("disc_date") or "").strip()
    if ra is None or decl is None or not disc_date:
        return None
    if ":" in str(ra) and ":" in str(decl):
        ra_sex, dec_sex = str(ra).strip(), str(decl).strip()
    else:
        try:
            ra_sex, dec_sex = deg_to_ra_dec(float(ra), float(decl))
        except (TypeError, ValueError):
            return None

    z_val = raw.get("z")
    disc_mag = raw.get("disc_mag")
    return {
        "Name": f"{prefix} {tns_name}",
        "RA": ra_sex,
        "DEC": dec_sex,
        "Obj. Type": "" if obj_type.lower() in ("none", "null") else obj_type,
        "Redshift": "" if z_val in (None, "", "None", "null") else str(z_val),
        "Host Name": str(raw.get("host_name") or "").strip(),
        "Discovery Date (UT)": disc_date.replace("T", " ").replace("Z", ""),
        "Discovery Mag/Flux": "" if disc_mag in (None, "", "None", "null") else str(disc_mag),
        "Discovery Filter": str(raw.get("disc_mag_filter") or "").strip(),
        "Disc. Internal Name": str(raw.get("disc_int_name") or "").strip(),
        "Sender": str(raw.get("sender") or raw.get("reporters") or "").strip(),
        "Reporting Group/s": str(raw.get("source_group") or "").strip(),
        "Discovery Bibcode": "",
    }


def query_lasair_sql(
    selected: str,
    tables: str,
    conditions: str,
    *,
    limit: int = 500,
    timeout: float = 20.0,
) -> List[Dict[str, Any]]:
    """Run one authenticated read-only SQL query against Lasair ``/api/query/``."""
    token = _lasair_token()
    if not token:
        return []

    payload = json.dumps({
        "selected": selected,
        "tables": tables,
        "conditions": conditions,
        "limit": int(limit),
    }).encode("utf-8")
    req = urllib.request.Request(
        LASAIR_QUERY_URL,
        data=payload,
        headers={
            "Authorization": f"Token {token}",
            "Content-Type": "application/json",
            "Accept": "application/json",
            "User-Agent": _USER_AGENT,
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        data = json.loads(resp.read().decode("utf-8", errors="replace"))
    if isinstance(data, list):
        return [r for r in data if isinstance(r, dict)]
    if isinstance(data, dict) and isinstance(data.get("results"), list):
        return [r for r in data["results"] if isinstance(r, dict)]
    return []


def fetch_lasair_tns_recent(days: int = 40, limit: int = 500, timeout: float = 20.0) -> List[Dict[str, str]]:
    """Pull recent TNS discoveries & classifications from Lasair's ``crossmatch_tns`` mirror.

    Uses 1 single HTTP request for up to ``limit`` rows — zero requests to ``wis-tns.org``.
    """
    if not _lasair_token():
        return []

    start_date = (_dt.datetime.now(_dt.timezone.utc).date() - _dt.timedelta(days=max(1, int(days)))).isoformat()
    selected = (
        "tns_prefix, tns_name, type, ra, decl, z, host_name, "
        "disc_date, disc_mag, disc_mag_filter, disc_int_name, "
        "sender, source_group, reporters"
    )
    conditions = f"disc_date >= '{start_date}' ORDER BY disc_date DESC"
    try:
        rows = query_lasair_sql(selected, "crossmatch_tns", conditions, limit=limit, timeout=timeout)
    except Exception as exc:  # noqa: BLE001
        logger.warning("Lasair crossmatch_tns query failed: %s", exc)
        return []

    items: List[Dict[str, str]] = []
    seen: set[str] = set()
    for raw in rows:
        item = lasair_tns_row_to_pull_item(raw)
        if not item:
            continue
        key = item["Name"]
        if key not in seen:
            seen.add(key)
            items.append(item)
    return items


def fetch_lasair_tns_object(bare_name: str, timeout: float = 15.0) -> Optional[Dict[str, str]]:
    """Look up a single TNS designation (e.g. ``2026abc``) in Lasair's ``crossmatch_tns``."""
    clean = str(bare_name or "").strip()
    if clean.upper().startswith(("SN ", "AT ")):
        clean = clean[3:].strip()
    elif clean.upper().startswith(("SN", "AT")) and len(clean) > 2 and clean[2].isdigit():
        clean = clean[2:].strip()
    if not clean or not clean.isalnum() or not _lasair_token():
        return None

    selected = (
        "tns_prefix, tns_name, type, ra, decl, z, host_name, "
        "disc_date, disc_mag, disc_mag_filter, disc_int_name, "
        "sender, source_group, reporters"
    )
    try:
        rows = query_lasair_sql(selected, "crossmatch_tns", f"tns_name = '{clean}'", limit=1, timeout=timeout)
    except Exception as exc:  # noqa: BLE001
        logger.debug("Lasair single TNS lookup failed for %s: %s", clean, exc)
        return None
    if not rows:
        return None
    return lasair_tns_row_to_pull_item(rows[0])


def fetch_fink_recent_transients(
    classes: Optional[List[str]] = None,
    n_per_class: int = 50,
    include_lsst: bool = True,
    timeout: float = 15.0,
) -> List[Dict[str, Any]]:
    """Fetch newest transient candidates from Fink (ZTF + Rubin/LSST) with zero auth."""
    if classes is None:
        classes = [
            "Early SN Ia candidate",
            "SN candidate",
            "(TNS) SN Ia",
            "(TNS) SN II",
            "(TNS) SN IIn",
        ]
    out: List[Dict[str, Any]] = []
    seen: set[str] = set()

    for cls in classes:
        try:
            body = json.dumps({"class": cls, "n": int(n_per_class), "output-format": "json"}).encode("utf-8")
            req = urllib.request.Request(
                FINK_ZTF_LATESTS_URL,
                data=body,
                headers={"Content-Type": "application/json", "User-Agent": _USER_AGENT},
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                rows = json.loads(resp.read().decode("utf-8", errors="replace"))
        except Exception as exc:  # noqa: BLE001
            logger.debug("Fink ZTF latests (%s) failed: %s", cls, exc)
            continue
        if not isinstance(rows, list):
            continue
        for r in rows:
            if not isinstance(r, dict):
                continue
            oid = str(r.get("i:objectId") or "").strip()
            if not oid or oid in seen:
                continue
            seen.add(oid)
            jd = r.get("i:jd")
            mjd = (float(jd) - 2400000.5) if isinstance(jd, (int, float)) else None
            out.append({
                "oid": oid,
                "survey": "ZTF",
                "broker": "fink_ztf",
                "fink_class": cls,
                "tns_class": str(r.get("d:tns") or "").strip(),
                "ra": r.get("i:ra"),
                "dec": r.get("i:dec"),
                "mjd": mjd,
                "mag": r.get("i:magpsf"),
                "mag_err": r.get("i:sigmapsf"),
                "fid": r.get("i:fid"),
                "sgscore1": r.get("i:sgscore1"),
                "cdsxmatch": str(r.get("d:cdsxmatch") or "").strip(),
                "rf_snia_vs_nonia": r.get("d:rf_snia_vs_nonia"),
                "snn_snia_vs_nonia": r.get("d:snn_snia_vs_nonia"),
                "snn_sn_vs_all": r.get("d:snn_sn_vs_all"),
            })

    if include_lsst:
        try:
            body = json.dumps({
                "tag": "extragalactic_new_candidate",
                "n": int(n_per_class),
                "output-format": "json",
            }).encode("utf-8")
            req = urllib.request.Request(
                FINK_LSST_TAGS_URL,
                data=body,
                headers={"Content-Type": "application/json", "User-Agent": _USER_AGENT},
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                rows = json.loads(resp.read().decode("utf-8", errors="replace"))
            if isinstance(rows, list):
                for r in rows:
                    if not isinstance(r, dict):
                        continue
                    dia_id = str(r.get("r:diaObjectId") or "").strip()
                    if not dia_id or dia_id in seen:
                        continue
                    seen.add(dia_id)
                    out.append({
                        "oid": f"LSST-{dia_id}",
                        "dia_object_id": dia_id,
                        "survey": "Rubin-LSST",
                        "broker": "fink_lsst",
                        "fink_class": "extragalactic_new_candidate",
                        "tns_class": "",
                        "ra": r.get("r:ra"),
                        "dec": r.get("r:dec"),
                        "mjd": r.get("r:midpointMjdTai"),
                        "band": r.get("r:band"),
                        "psf_flux_njy": r.get("r:psfFlux"),
                        "psf_flux_err_njy": r.get("r:psfFluxErr"),
                    })
        except Exception as exc:  # noqa: BLE001
            logger.debug("Fink LSST tags failed: %s", exc)

    return out


def fetch_alerce_recent_sn_candidates(page_size: int = 100, timeout: float = 15.0) -> List[Dict[str, Any]]:
    """Fetch newest ZTF supernova candidates from ALeRCE with zero auth."""
    qs = urllib.parse.urlencode({
        "classifier": "stamp_classifier",
        "class_name": "SN",
        "page_size": str(max(1, min(int(page_size), 200))),
        "order_by": "firstmjd",
        "order_mode": "DESC",
    })
    req = urllib.request.Request(
        f"{ALERCE_OBJECTS_URL}?{qs}",
        headers={"Accept": "application/json", "User-Agent": _USER_AGENT},
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            payload = json.loads(resp.read().decode("utf-8", errors="replace"))
    except Exception as exc:  # noqa: BLE001
        logger.debug("ALeRCE recent SN query failed: %s", exc)
        return []

    items = payload.get("items") if isinstance(payload, dict) else []
    if not isinstance(items, list):
        return []
    out: List[Dict[str, Any]] = []
    for r in items:
        if not isinstance(r, dict) or not r.get("oid"):
            continue
        out.append({
            "oid": str(r["oid"]),
            "survey": "ZTF",
            "broker": "alerce",
            "ra": r.get("meanra"),
            "dec": r.get("meandec"),
            "firstmjd": r.get("firstmjd"),
            "lastmjd": r.get("lastmjd"),
            "ndet": r.get("ndet"),
            "probability": r.get("probability"),
            "class_name": r.get("class") or "SN",
        })
    return out
