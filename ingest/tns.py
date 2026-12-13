"""IAU Transient Name Server (TNS) ingest and event builder."""
import csv
import io
import json
import logging
import os
import re
import zipfile
from pathlib import Path
from typing import Any, Dict, Generator, List, Optional, Set, Tuple

from ingest.alerce import (
    convert_alerce_to_astrocats_photometry,
    find_ztf_object_by_coords,
    get_alerce_lightcurve,
)
from ingest.asassn import (
    convert_asassn_to_astrocats_photometry,
    extract_asassn_metadata,
    get_asassn_transient_lightcurve,
    resolve_asassn_transient,
)
from ingest.astronomy import compute_cosmology, compute_peak_magnitudes, fetch_irsa_dust
from ingest.atlas import (
    fetch_atlas_forced_photometry,
    get_atlas_api_token,
    parse_atlas_forced_photometry,
)
from ingest.coordinates import deg_to_ra_dec, parse_float_safe, parse_iso_datetime
from ingest.fink import (
    convert_fink_lsst_to_astrocats_photometry,
    convert_fink_ztf_to_astrocats_photometry,
    extract_fink_lsst_crossmatch,
    extract_fink_ztf_crossmatch,
    extract_lsst_dia_object_id,
    find_fink_lsst_object_by_coords,
    find_fink_ztf_object_by_coords,
    get_fink_lsst_sources,
    get_fink_ztf_lightcurve,
    resolve_tns_via_fink,
)
from ingest.gaia_alerts import (
    extract_gaia_alert_id,
    find_gaia_alert_from_index,
    get_gaia_alert_lightcurve,
    parse_gaia_lightcurve_csv,
)
from ingest.host_resolver import resolve_host_for_coords
from ingest.panstarrs_yse import (
    LASAIR_BIBCODE,
    LASAIR_REFERENCE,
    YSE_DR1_BIBCODE,
    YSE_DR1_HOMEPAGE,
    YSE_DR1_REFERENCE,
    fetch_lasair_photometry,
    fetch_lasair_sherlock,
    get_lasair_api_token,
    get_yse_dr1_photometry,
)
from ingest.spectra_utils import merge_spectrum_into_list
from ingest.swift_uvot import (
    SOUSA_BIBCODE,
    SOUSA_HOMEPAGE,
    SOUSA_REFERENCE,
    get_swift_uvot_photometry,
)
from ingest.tns_spectra import convert_tns_to_astrocats_spectra, search_tns_spectra
from ingest.tns_photometry import apply_tns_photometry_to_event, photometry_merge
from ingest.wiserep import convert_wiserep_to_astrocats_spectra, search_wiserep_spectra

logger = logging.getLogger(__name__)

_REPO_ROOT = Path(__file__).resolve().parents[1]
DEFAULT_ZIP_PATH = Path("ingest/cache/tns_public_objects.csv.zip")
OSC_SCHEMA_URL = "https://github.com/astrocatalogs/supernovae/blob/d3ef5fc/SCHEMA.md"
OSC_BIBCODE = "2017ApJ...835...64G"
OSC_REFERENCE = "Guillochon et al. (2017)"
OSC_URL = "https://sne.space"


def resolve_tns_public_zip(zip_path: Optional[Path] = None) -> Path:
    """Locate the TNS public-objects ZIP across env, runtime volume, and repo paths.

    Production images historically omitted ``ingest/cache/`` via ``.dockerignore``,
    so a CWD-relative default alone 404s EnrichQueue. Prefer an explicit env path,
    then the durable runtime volume, then absolute repo-relative locations.

    An explicit ``zip_path`` argument is strict (no fallback): callers that pass a
    path mean that path.
    """
    if zip_path is not None:
        return Path(zip_path)

    candidates: List[Path] = []
    env_zip = (os.environ.get("SNE_TNS_PUBLIC_ZIP") or "").strip()
    if env_zip:
        candidates.append(Path(env_zip))
    runtime_dir = (os.environ.get("SNE_RUNTIME_DIR") or "").strip()
    if runtime_dir:
        candidates.append(Path(runtime_dir) / "tns_public_objects.csv.zip")
    candidates.extend(
        [
            _REPO_ROOT / "ingest" / "cache" / "tns_public_objects.csv.zip",
            Path("/app/ingest/cache/tns_public_objects.csv.zip"),
            Path("ingest/cache/tns_public_objects.csv.zip"),
            DEFAULT_ZIP_PATH,
        ]
    )
    seen: Set[str] = set()
    for cand in candidates:
        key = str(cand)
        if key in seen:
            continue
        seen.add(key)
        if cand.is_file():
            return cand
    return candidates[0] if candidates else DEFAULT_ZIP_PATH


def stream_tns_rows(
    zip_path: Optional[Path] = None,
    target_years: Optional[Set[str]] = None,
    classified_only: bool = True,
    target_names: Optional[Set[str]] = None
) -> Generator[Dict[str, str], None, None]:
    """Stream filtered rows from the TNS public objects CSV archive."""
    resolved = resolve_tns_public_zip(zip_path)
    if not resolved.is_file():
        raise FileNotFoundError(f"TNS ZIP archive not found at {resolved}")

    with zipfile.ZipFile(resolved, "r") as z:
        with z.open("tns_public_objects.csv", "r") as f:
            # Skip timestamp header line
            f.readline()
            reader = csv.DictReader(io.TextIOWrapper(f, encoding="utf-8", errors="replace"))
            for row in reader:
                obj_name = row.get("name", "").strip()
                if not obj_name:
                    continue

                if target_names and obj_name not in target_names and f"SN{obj_name}" not in target_names and f"AT{obj_name}" not in target_names:
                    continue

                disc_date = row.get("discoverydate", "").strip()
                disc_year = disc_date[:4] if disc_date else ""

                if target_years and disc_year not in target_years:
                    continue

                sn_type = row.get("type", "").strip()
                prefix = row.get("name_prefix", "").strip()

                if classified_only and not sn_type and prefix != "SN":
                    continue

                yield row


def parse_aliases(prefix: str, name: str, internal_names: str) -> List[str]:
    """Generate comprehensive alias set from TNS name and survey designations."""
    aliases: Set[str] = set()

    clean_name = name.strip()
    # Canonical forms
    aliases.add(f"{prefix}{clean_name}")
    if prefix == "SN":
        aliases.add(f"AT{clean_name}")
        aliases.add(f"SN {clean_name}")
    elif prefix == "AT":
        aliases.add(f"SN{clean_name}")
        aliases.add(f"AT {clean_name}")
    aliases.add(clean_name)

    if internal_names:
        for item in internal_names.split(","):
            raw = item.strip()
            if raw and raw != "-" and raw.lower() != "none":
                aliases.add(raw)
                # If survey name has variations like 'SN 2024ggi'
                if raw.startswith("SN "):
                    aliases.add(f"SN{raw[3:].strip()}")
                elif raw.startswith("AT "):
                    aliases.add(f"AT{raw[3:].strip()}")

    # Stable sorted return
    return sorted(aliases, key=lambda x: (len(x), x))


def build_event_dict(
    row: Dict[str, str],
    enrich_alerce: bool = False,
    enrich_wiserep: bool = False,
    enrich_tns_spectra: bool = True,
    tns_photometry_result: Optional[Dict[str, Any]] = None,
    enrich_fink: Optional[bool] = None,
    enrich_host: Optional[bool] = None,
    enrich_dust: Optional[bool] = None,
    enrich_asassn: Optional[bool] = None,
    enrich_gaia: Optional[bool] = None,
    enrich_atlas: Optional[bool] = None,
    enrich_swift: Optional[bool] = None,
    enrich_yse: Optional[bool] = None,
) -> Tuple[str, Dict[str, Any]]:
    """Transform a TNS row into a full AstroCats JSON event dict."""
    use_fink = enrich_alerce if enrich_fink is None else bool(enrich_fink)
    use_host = enrich_alerce if enrich_host is None else bool(enrich_host)
    use_dust = enrich_alerce if enrich_dust is None else bool(enrich_dust)
    use_asassn = enrich_alerce if enrich_asassn is None else bool(enrich_asassn)
    use_gaia = enrich_alerce if enrich_gaia is None else bool(enrich_gaia)
    use_atlas = enrich_alerce if enrich_atlas is None else bool(enrich_atlas)
    use_swift = enrich_alerce if enrich_swift is None else bool(enrich_swift)
    use_yse = enrich_alerce if enrich_yse is None else bool(enrich_yse)
    prefix = row.get("name_prefix", "SN").strip() or "SN"
    name = row.get("name", "").strip()
    canonical_name = f"{prefix}{name}"

    sources: List[Dict[str, Any]] = []
    source_counter = 1

    # Source 1: TNS
    tns_source_alias = str(source_counter)
    sources.append({
        "name": "Transient Name Server",
        "url": f"https://www.wis-tns.org/object/{name}",
        "alias": tns_source_alias,
    })
    source_counter += 1

    # Source 2: ADS Discovery Bibcode (if present)
    disc_bibcode = row.get("Discovery_ADS_bibcode", "").strip()
    disc_source_alias = tns_source_alias
    if disc_bibcode:
        disc_source_alias = str(source_counter)
        reporters = row.get("reporters", "").strip()
        ref_text = reporters.split(",")[0].strip() if reporters else "Discovery Report"
        sources.append({
            "name": disc_bibcode,
            "bibcode": disc_bibcode,
            "reference": ref_text,
            "alias": disc_source_alias,
        })
        source_counter += 1

    # Source: Open Supernova Catalog provenance
    osc_source_alias = str(source_counter)
    sources.append({
        "name": "The Open Supernova Catalog",
        "bibcode": OSC_BIBCODE,
        "reference": OSC_REFERENCE,
        "secondary": True,
        "url": OSC_URL,
        "alias": osc_source_alias,
    })
    source_counter += 1

    # Aliases
    internal_names = row.get("internal_names", "")
    alias_list = parse_aliases(prefix, name, internal_names)
    alias_entries = [{"value": a, "source": tns_source_alias} for a in alias_list]

    event: Dict[str, Any] = {
        "schema": OSC_SCHEMA_URL,
        "name": canonical_name,
        "sources": sources,
        "alias": alias_entries,
    }

    # Coordinates
    ra_val = parse_float_safe(row.get("ra"))
    dec_val = parse_float_safe(row.get("declination"))
    if ra_val is not None and dec_val is not None:
        ra_str, dec_str = deg_to_ra_dec(ra_val, dec_val)
        event["ra"] = [{
            "value": ra_str,
            "u_value": "hours",
            "source": tns_source_alias,
        }]
        event["dec"] = [{
            "value": dec_str,
            "u_value": "degrees",
            "source": tns_source_alias,
        }]

    # Claimed Type
    raw_type = row.get("type", "").strip()
    if raw_type:
        clean_type = raw_type
        if clean_type.startswith("SN "):
            clean_type = clean_type[3:].strip()
        elif clean_type.startswith("SN"):
            clean_type = clean_type[2:].strip()
        event["claimedtype"] = [{
            "value": clean_type,
            "source": tns_source_alias,
        }]

    # Redshift
    z_val = parse_float_safe(row.get("redshift"))
    if z_val is not None:
        event["redshift"] = [{
            "value": f"{z_val:.6g}",
            "kind": "spectroscopic",
            "source": tns_source_alias,
        }]

    # Host galaxy name from TNS (when reported). Render-time NED resolution can
    # refine this later; the catalog table needs the value on the event itself.
    host_name = (row.get("host") or "").strip()
    if host_name:
        event["host"] = [{
            "value": host_name,
            "source": tns_source_alias,
        }]

    # Discoverer
    reporters = row.get("reporters", "").strip()
    reporting_group = row.get("reporting_group", "").strip()
    discoverer_text = reporters or reporting_group
    if discoverer_text:
        event["discoverer"] = [{
            "value": discoverer_text,
            "source": tns_source_alias,
        }]

    # Discovery Date
    disc_date_raw = row.get("discoverydate", "").strip()
    parsed_date = parse_iso_datetime(disc_date_raw)
    disc_mjd: Optional[float] = None
    if parsed_date:
        _, disc_mjd, cat_date = parsed_date
        event["discoverdate"] = [{
            "value": cat_date,
            "source": tns_source_alias,
        }]

    # Discovery magnitude is a distinct quantity — never silently promoted to a
    # fitted peak. Persist it with explicit semantics; photometry points come
    # from TNS/ALeRCE observation tables below.
    disc_mag_val = parse_float_safe(row.get("discoverymag"))
    disc_filter = row.get("filter", "").strip()
    photometry: List[Dict[str, Any]] = []

    if disc_mag_val is not None:
        disc_entry: Dict[str, Any] = {
            "value": f"{disc_mag_val:g}",
            "kind": "discovery",
            "source": disc_source_alias,
        }
        if disc_filter:
            disc_entry["band"] = disc_filter
        if disc_mjd is not None:
            disc_entry["time"] = f"{disc_mjd:.5f}"
            disc_entry["u_time"] = "MJD"
        event["discoverymag"] = [disc_entry]

    # Optional Enrichment: ALeRCE ZTF Light Curve
    alerce_cov: Dict[str, Any] = {"status": "unavailable"}
    if enrich_alerce:
        ztf_oid = None
        for a in alias_list:
            # Internal-name fields can be space/comma joined; take a clean ZTF token.
            for token in str(a).replace(",", " ").split():
                if token.startswith("ZTF") and len(token) >= 12 and " " not in token:
                    ztf_oid = token
                    break
            if ztf_oid:
                break

        if not ztf_oid and ra_val is not None and dec_val is not None:
            ztf_oid = find_ztf_object_by_coords(ra_val, dec_val)
            if ztf_oid and ztf_oid not in alias_list:
                alias_list.append(ztf_oid)
                event["alias"].append({"value": ztf_oid, "source": tns_source_alias})

        if ztf_oid:
            alerce_data = get_alerce_lightcurve(ztf_oid)
            if alerce_data:
                alerce_source_alias = str(source_counter)
                sources.append({
                    "name": "ALeRCE / ZTF",
                    "url": f"https://alerce.online/object/{ztf_oid}",
                    "secondary": True,
                    "alias": alerce_source_alias,
                })
                source_counter += 1
                ztf_photo = convert_alerce_to_astrocats_photometry(
                    alerce_data, source_alias=alerce_source_alias
                )
                photometry = photometry_merge(photometry, ztf_photo)
                alerce_cov = {
                    "status": "ok",
                    "n_detections": sum(1 for p in ztf_photo if not p.get("upperlimit")),
                    "n_limits": sum(1 for p in ztf_photo if p.get("upperlimit")),
                }
            else:
                alerce_cov = {"status": "empty", "oid": ztf_oid}
        else:
            alerce_cov = {"status": "empty", "oid": None}

    event["photometry"] = photometry
    event.setdefault("photometry_ingest", {})["alerce"] = alerce_cov

    # Optional Enrichment: Fink Rubin/LSST + ZTF Broker Photometry, TNS Mirror & Crossmatches
    if use_fink:
        fink_sources_used: List[str] = []
        fink_added = 0
        try:
            if (not event.get("claimedtype") or not event.get("redshift") or not any(
                str(a).startswith(("ZTF", "LSST")) for a in alias_list if a
            )):
                fink_tns = resolve_tns_via_fink(canonical_name)
                if fink_tns:
                    fink_tns_alias = str(source_counter)
                    sources.append({
                        "name": "Fink TNS Mirror",
                        "url": "https://fink-portal.org",
                        "secondary": True,
                        "alias": fink_tns_alias,
                    })
                    source_counter += 1
                    if fink_tns.get("type") and not event.get("claimedtype"):
                        event["claimedtype"] = [{"value": fink_tns["type"], "source": fink_tns_alias}]
                    if fink_tns.get("redshift") and not event.get("redshift"):
                        event["redshift"] = [{"value": fink_tns["redshift"], "source": fink_tns_alias}]
                    if fink_tns.get("internalname"):
                        for tok in str(fink_tns["internalname"]).replace(",", " ").split():
                            tok = tok.strip()
                            if tok and tok not in alias_list:
                                alias_list.append(tok)
                                event["alias"].append({"value": tok, "source": fink_tns_alias})

            lsst_oid = extract_lsst_dia_object_id(alias_list)
            if not lsst_oid and ra_val is not None and dec_val is not None and dec_val <= 25.0:
                lsst_oid = find_fink_lsst_object_by_coords(ra_val, dec_val)
                if lsst_oid:
                    lsst_alias = f"LSST-AP-DO-{lsst_oid}"
                    if lsst_alias not in alias_list:
                        alias_list.append(lsst_alias)
                        event["alias"].append({"value": lsst_alias, "source": tns_source_alias})
            if lsst_oid:
                lsst_rows = get_fink_lsst_sources(lsst_oid)
                if lsst_rows:
                    fink_lsst_alias = str(source_counter)
                    sources.append({
                        "name": "Fink / Rubin LSST",
                        "url": f"https://lsst.fink-portal.org/{lsst_oid}",
                        "secondary": True,
                        "alias": fink_lsst_alias,
                    })
                    source_counter += 1
                    lsst_photo = convert_fink_lsst_to_astrocats_photometry(lsst_rows, source_alias=fink_lsst_alias)
                    before = len(photometry)
                    photometry = photometry_merge(photometry, lsst_photo)
                    fink_added += max(0, len(photometry) - before)
                    if lsst_photo:
                        fink_sources_used.append(f"lsst:{lsst_oid}")
                    xm = extract_fink_lsst_crossmatch(lsst_rows)
                    if xm.get("host") and not event.get("host"):
                        event["host"] = [{"value": xm["host"], "derived": True, "source": fink_lsst_alias}]
                    if xm.get("lumdist") and not event.get("lumdist"):
                        event["lumdist"] = [{
                            "value": str(xm["lumdist"]),
                            "derived": True,
                            "u_value": "Mpc",
                            "source": fink_lsst_alias,
                        }]

            ztf_for_fink = None
            for a in alias_list:
                for token in str(a).replace(",", " ").split():
                    if token.startswith("ZTF") and len(token) >= 12 and " " not in token:
                        ztf_for_fink = token
                        break
                if ztf_for_fink:
                    break
            if not ztf_for_fink and ra_val is not None and dec_val is not None and dec_val >= -32.0:
                ztf_for_fink = find_fink_ztf_object_by_coords(ra_val, dec_val)
                if ztf_for_fink and ztf_for_fink not in alias_list:
                    alias_list.append(ztf_for_fink)
                    event["alias"].append({"value": ztf_for_fink, "source": tns_source_alias})
            if ztf_for_fink:
                fink_ztf_rows = get_fink_ztf_lightcurve(ztf_for_fink)
                if fink_ztf_rows:
                    fink_ztf_alias = str(source_counter)
                    sources.append({
                        "name": "Fink / ZTF",
                        "url": f"https://fink-portal.org/{ztf_for_fink}",
                        "secondary": True,
                        "alias": fink_ztf_alias,
                    })
                    source_counter += 1
                    fink_ztf_photo = convert_fink_ztf_to_astrocats_photometry(
                        fink_ztf_rows, source_alias=fink_ztf_alias
                    )
                    before = len(photometry)
                    photometry = photometry_merge(photometry, fink_ztf_photo)
                    fink_added += max(0, len(photometry) - before)
                    if fink_ztf_photo:
                        fink_sources_used.append(f"ztf:{ztf_for_fink}")
                    zxm = extract_fink_ztf_crossmatch(fink_ztf_rows)
                    if zxm.get("host") and not event.get("host"):
                        event["host"] = [{"value": zxm["host"], "derived": True, "source": fink_ztf_alias}]
                    if zxm.get("lumdist") and not event.get("lumdist"):
                        event["lumdist"] = [{
                            "value": str(zxm["lumdist"]),
                            "derived": True,
                            "u_value": "Mpc",
                            "source": fink_ztf_alias,
                        }]
                    if zxm.get("tns_type") and not event.get("claimedtype"):
                        event["claimedtype"] = [{"value": zxm["tns_type"], "source": fink_ztf_alias}]

            event["photometry"] = photometry
            event.setdefault("photometry_ingest", {})["fink"] = {
                "status": "ok" if fink_sources_used else "empty",
                "n_added": fink_added,
                "objects": fink_sources_used,
            }
        except Exception as exc:
            logger.debug("Fink enrich failed in build_event_dict for %s: %s", canonical_name, exc)
            event.setdefault("photometry_ingest", {})["fink"] = {"status": "error", "error": str(exc)}

    # Optional Enrichment: ASAS-SN Sky Patrol V3 (all-sky g/V difference-image photometry)
    if use_asassn:
        try:
            asassn_cand = resolve_asassn_transient(
                canonical_name,
                aliases=alias_list,
                ra_deg=ra_val,
                dec_deg=dec_val,
            )
            if asassn_cand and asassn_cand.get("transient_id") is not None:
                tid = int(asassn_cand["transient_id"])
                asassn_lc = get_asassn_transient_lightcurve(tid)
                if asassn_lc:
                    asassn_alias = str(source_counter)
                    sources.append({
                        "name": "ASAS-SN Sky Patrol",
                        "bibcode": "2017PASP..129j4502K",
                        "reference": "Kochanek et al. (2017)",
                        "url": f"https://asassn-v3.ifa.hawaii.edu/transients/{tid}",
                        "secondary": True,
                        "alias": asassn_alias,
                    })
                    source_counter += 1
                    asassn_photo = convert_asassn_to_astrocats_photometry(
                        asassn_lc,
                        source_alias=asassn_alias,
                        disc_mjd=disc_mjd,
                    )
                    before = len(photometry)
                    photometry = photometry_merge(photometry, asassn_photo)
                    asassn_added = max(0, len(photometry) - before)
                    event["photometry"] = photometry
                    ameta = extract_asassn_metadata(asassn_lc)
                    if ameta.get("discovery_name") and ameta["discovery_name"] not in alias_list:
                        alias_list.append(ameta["discovery_name"])
                        event["alias"].append({"value": ameta["discovery_name"], "source": asassn_alias})
                    if ameta.get("claimedtype") and not event.get("claimedtype"):
                        event["claimedtype"] = [{"value": ameta["claimedtype"], "source": asassn_alias}]
                    if ameta.get("redshift") and not event.get("redshift"):
                        event["redshift"] = [{"value": ameta["redshift"], "source": asassn_alias}]
                    event.setdefault("photometry_ingest", {})["asassn"] = {
                        "status": "ok" if asassn_photo else "empty",
                        "transient_id": tid,
                        "n_added": asassn_added,
                        "n_points": len(asassn_photo),
                    }
                else:
                    event.setdefault("photometry_ingest", {})["asassn"] = {"status": "empty", "transient_id": tid}
            else:
                event.setdefault("photometry_ingest", {})["asassn"] = {"status": "empty"}
        except Exception as exc:
            logger.debug("ASAS-SN V3 enrich failed in build_event_dict for %s: %s", canonical_name, exc)
            event.setdefault("photometry_ingest", {})["asassn"] = {"status": "error", "error": str(exc)}

    # Optional Enrichment: ESA Gaia Photometric Science Alerts (all-sky G-band)
    if use_gaia:
        try:
            gaia_id = extract_gaia_alert_id(alias_list)
            if not gaia_id:
                allow_idx_dl = os.environ.get("SNE_GAIA_INDEX_DOWNLOAD", "0") == "1"
                gaia_id = find_gaia_alert_from_index(
                    canonical_name,
                    ra_deg=ra_val,
                    dec_deg=dec_val,
                    allow_download=allow_idx_dl,
                )
                if gaia_id and gaia_id not in alias_list:
                    alias_list.append(gaia_id)
                    event["alias"].append({"value": gaia_id, "source": tns_source_alias})
            if gaia_id:
                gaia_csv = get_gaia_alert_lightcurve(gaia_id)
                if gaia_csv:
                    gaia_alias = str(source_counter)
                    sources.append({
                        "name": "Gaia Photometric Science Alerts",
                        "bibcode": "2021A&A...652A..76H",
                        "reference": "Hodgkin et al. (2021)",
                        "url": f"https://gsaweb.ast.cam.ac.uk/alerts/alert/{gaia_id}/",
                        "secondary": True,
                        "alias": gaia_alias,
                    })
                    source_counter += 1
                    gaia_photo = parse_gaia_lightcurve_csv(gaia_csv, source_alias=gaia_alias, gaia_id=gaia_id)
                    before = len(photometry)
                    photometry = photometry_merge(photometry, gaia_photo)
                    event["photometry"] = photometry
                    event.setdefault("photometry_ingest", {})["gaia"] = {
                        "status": "ok" if gaia_photo else "empty",
                        "gaia_id": gaia_id,
                        "n_added": max(0, len(photometry) - before),
                        "n_points": len(gaia_photo),
                    }
                else:
                    event.setdefault("photometry_ingest", {})["gaia"] = {"status": "empty", "gaia_id": gaia_id}
            else:
                event.setdefault("photometry_ingest", {})["gaia"] = {"status": "empty"}
        except Exception as exc:
            logger.debug("Gaia Alerts enrich failed in build_event_dict for %s: %s", canonical_name, exc)
            event.setdefault("photometry_ingest", {})["gaia"] = {"status": "error", "error": str(exc)}

    # Optional Enrichment: ATLAS Forced Photometry (all-sky c/o when token or cache exists)
    if use_atlas:
        try:
            if ra_val is not None and dec_val is not None:
                atlas_txt = fetch_atlas_forced_photometry(
                    canonical_name,
                    ra_deg=ra_val,
                    dec_deg=dec_val,
                    mjd_min=(disc_mjd - 30.0) if disc_mjd is not None else None,
                    mjd_max=(disc_mjd + 365.0) if disc_mjd is not None else None,
                )
                if atlas_txt:
                    atlas_alias = str(source_counter)
                    sources.append({
                        "name": "ATLAS Forced Photometry",
                        "bibcode": "2018PASP..130f4505T",
                        "reference": "Tonry et al. (2018)",
                        "url": "https://fallingstar-data.com/forcedphot/",
                        "secondary": True,
                        "alias": atlas_alias,
                    })
                    source_counter += 1
                    atlas_photo = parse_atlas_forced_photometry(atlas_txt, source_alias=atlas_alias)
                    before = len(photometry)
                    photometry = photometry_merge(photometry, atlas_photo)
                    event["photometry"] = photometry
                    event.setdefault("photometry_ingest", {})["atlas"] = {
                        "status": "ok" if atlas_photo else "empty",
                        "n_added": max(0, len(photometry) - before),
                        "n_points": len(atlas_photo),
                    }
                else:
                    event.setdefault("photometry_ingest", {})["atlas"] = {
                        "status": "empty" if get_atlas_api_token() else "unconfigured",
                    }
            else:
                event.setdefault("photometry_ingest", {})["atlas"] = {"status": "empty"}
        except Exception as exc:
            logger.debug("ATLAS enrich failed in build_event_dict for %s: %s", canonical_name, exc)
            event.setdefault("photometry_ingest", {})["atlas"] = {"status": "error", "error": str(exc)}

    # Optional Enrichment: Swift UVOT / SOUSA UV-Optical Photometry
    if use_swift:
        try:
            swift_alias = str(source_counter)
            swift_fname, swift_photo = get_swift_uvot_photometry(
                canonical_name,
                aliases=alias_list,
                source_alias=swift_alias,
            )
            if swift_photo:
                sources.append({
                    "name": "Swift UVOT (SOUSA)",
                    "bibcode": SOUSA_BIBCODE,
                    "reference": SOUSA_REFERENCE,
                    "url": SOUSA_HOMEPAGE,
                    "secondary": True,
                    "alias": swift_alias,
                })
                source_counter += 1
                before = len(photometry)
                photometry = photometry_merge(photometry, swift_photo)
                event["photometry"] = photometry
                event.setdefault("photometry_ingest", {})["swift_uvot"] = {
                    "status": "ok",
                    "file": swift_fname,
                    "n_added": max(0, len(photometry) - before),
                    "n_points": len(swift_photo),
                }
            else:
                event.setdefault("photometry_ingest", {})["swift_uvot"] = {"status": "empty"}
        except Exception as exc:
            logger.debug("Swift UVOT enrich failed in build_event_dict for %s: %s", canonical_name, exc)
            event.setdefault("photometry_ingest", {})["swift_uvot"] = {"status": "error", "error": str(exc)}

    # Optional Enrichment: Pan-STARRS1 / YSE DR1 (2019-2022 optical g/r/i/z)
    if use_yse:
        try:
            yse_alias = str(source_counter)
            yse_meta, yse_photo = get_yse_dr1_photometry(
                canonical_name,
                aliases=alias_list,
                source_alias=yse_alias,
            )
            if yse_photo:
                sources.append({
                    "name": "YSE DR1 / Pan-STARRS1",
                    "bibcode": YSE_DR1_BIBCODE,
                    "reference": YSE_DR1_REFERENCE,
                    "url": YSE_DR1_HOMEPAGE,
                    "secondary": True,
                    "alias": yse_alias,
                })
                source_counter += 1
                before = len(photometry)
                photometry = photometry_merge(photometry, yse_photo)
                event["photometry"] = photometry
                if yse_meta.get("host") and not event.get("host"):
                    event["host"] = [{"value": yse_meta["host"], "source": yse_alias}]
                if yse_meta.get("redshift") and not event.get("redshift"):
                    event["redshift"] = [{"value": yse_meta["redshift"], "source": yse_alias}]
                event.setdefault("photometry_ingest", {})["yse_ps1"] = {
                    "status": "ok",
                    "n_added": max(0, len(photometry) - before),
                    "n_points": len(yse_photo),
                }
            else:
                event.setdefault("photometry_ingest", {})["yse_ps1"] = {"status": "empty"}
        except Exception as exc:
            logger.debug("YSE DR1 enrich failed in build_event_dict for %s: %s", canonical_name, exc)
            event.setdefault("photometry_ingest", {})["yse_ps1"] = {"status": "error", "error": str(exc)}

    # Optional Enrichment: Lasair ZTF Forced Photometry & All-Sky Sherlock Classifier
    if use_yse and ra_val is not None and dec_val is not None:
        try:
            if get_lasair_api_token():
                lasair_alias = str(source_counter)
                lasair_oid, lasair_photo = fetch_lasair_photometry(
                    canonical_name,
                    ra_deg=ra_val,
                    dec_deg=dec_val,
                    source_alias=lasair_alias,
                )
                if lasair_photo:
                    sources.append({
                        "name": "Lasair ZTF/LSST",
                        "bibcode": LASAIR_BIBCODE,
                        "reference": LASAIR_REFERENCE,
                        "url": "https://lasair-ztf.lsst.ac.uk",
                        "secondary": True,
                        "alias": lasair_alias,
                    })
                    source_counter += 1
                    before = len(photometry)
                    photometry = photometry_merge(photometry, lasair_photo)
                    event["photometry"] = photometry
                    event.setdefault("photometry_ingest", {})["lasair"] = {
                        "status": "ok",
                        "object_id": lasair_oid,
                        "n_added": max(0, len(photometry) - before),
                        "n_points": len(lasair_photo),
                    }
                else:
                    event.setdefault("photometry_ingest", {})["lasair"] = {"status": "empty"}

                sherlock = fetch_lasair_sherlock(canonical_name, ra_deg=ra_val, dec_deg=dec_val)
                if sherlock:
                    sh_alias = str(source_counter)
                    sources.append({
                        "name": "Lasair / Sherlock",
                        "bibcode": LASAIR_BIBCODE,
                        "reference": LASAIR_REFERENCE,
                        "url": "https://lasair-ztf.lsst.ac.uk",
                        "secondary": True,
                        "alias": sh_alias,
                    })
                    source_counter += 1
                    event["sherlock"] = sherlock
                    if sherlock.get("host") and not event.get("host"):
                        event["host"] = [{"value": str(sherlock["host"]), "derived": True, "source": sh_alias}]
                    if sherlock.get("separation_arcsec") is not None and not event.get("hostoffsetang"):
                        event["hostoffsetang"] = [{
                            "value": f"{float(sherlock['separation_arcsec']):.2f}",
                            "u_value": "arcsec",
                            "derived": True,
                            "source": sh_alias,
                        }]
                    if sherlock.get("z") and float(sherlock["z"]) > 0 and not event.get("redshift"):
                        event["redshift"] = [{
                            "value": f"{float(sherlock['z']):.6g}",
                            "kind": "host",
                            "derived": True,
                            "source": sh_alias,
                        }]
            else:
                event.setdefault("photometry_ingest", {})["lasair"] = {"status": "unconfigured"}
        except Exception as exc:
            logger.debug("Lasair/Sherlock enrich failed in build_event_dict for %s: %s", canonical_name, exc)
            event.setdefault("photometry_ingest", {})["lasair"] = {"status": "error", "error": str(exc)}

    # TNS object photometry (detections + upper limits). Always attempted so an
    # ALeRCE miss cannot erase real TNS observations for fresh ZTF alerts.
    apply_tns_photometry_to_event(
        event,
        name,
        source_alias=tns_source_alias,
        fetch_result=tns_photometry_result,
    )

    # Host Galaxy & Host Redshift (SIMBAD TAP + VizieR GLADE+)
    if use_host and ra_val is not None and dec_val is not None and (not event.get("host") or not event.get("redshift")):
        try:
            host_rec = resolve_host_for_coords(ra_val, dec_val)
            if host_rec and host_rec.get("host"):
                host_src_alias = str(source_counter)
                sources.append({
                    "name": host_rec.get("source_name") or "SIMBAD / GLADE+",
                    "url": host_rec.get("source_url") or "https://simbad.cfa.harvard.edu/simbad/",
                    "secondary": True,
                    "alias": host_src_alias,
                })
                source_counter += 1
                if not event.get("host"):
                    event["host"] = [{"value": host_rec["host"], "derived": True, "source": host_src_alias}]
                if host_rec.get("hostra") and not event.get("hostra"):
                    event["hostra"] = [{"value": host_rec["hostra"], "derived": True, "source": host_src_alias}]
                if host_rec.get("hostdec") and not event.get("hostdec"):
                    event["hostdec"] = [{"value": host_rec["hostdec"], "derived": True, "source": host_src_alias}]
                if host_rec.get("hostoffsetang") and not event.get("hostoffsetang"):
                    event["hostoffsetang"] = [{
                        "value": host_rec["hostoffsetang"],
                        "u_value": "arcsec",
                        "derived": True,
                        "source": host_src_alias,
                    }]
                if host_rec.get("redshift") and not event.get("redshift"):
                    event["redshift"] = [{
                        "value": str(host_rec["redshift"]),
                        "kind": "host",
                        "derived": True,
                        "source": host_src_alias,
                    }]
        except Exception as exc:
            logger.debug("Host resolution failed in build_event_dict for %s: %s", canonical_name, exc)

    # Cosmology from redshift (Planck 2015)
    dl_val = None
    z_for_cosmo = None
    if event.get("redshift"):
        try:
            z_for_cosmo = float(event["redshift"][0].get("value", 0))
            if z_for_cosmo > 0:
                cosmo = compute_cosmology(z_for_cosmo)
                if cosmo:
                    planck_alias = str(source_counter)
                    sources.append({
                        "name": "Planck 2015",
                        "bibcode": "2016A&A...594A..13P",
                        "reference": "Planck Collaboration (2016)",
                        "secondary": True,
                        "alias": planck_alias,
                    })
                    source_counter += 1
                    dl_val = cosmo["lumdist"]
                    event["lumdist"] = [{"value": str(cosmo["lumdist"]), "derived": True, "u_value": "Mpc", "source": planck_alias}]
                    event["comovingdist"] = [{"value": str(cosmo["comovingdist"]), "derived": True, "u_value": "Mpc", "source": planck_alias}]
                    event["velocity"] = [{"value": str(cosmo["velocity"]), "derived": True, "u_value": "km/s", "source": planck_alias}]
        except (ValueError, TypeError):
            pass

    # NASA/IPAC IRSA Galactic Dust Extinction E(B-V) (Schlafly & Finkbeiner 2011)
    if use_dust and ra_val is not None and dec_val is not None and not event.get("ebv"):
        try:
            ebv_val, ebv_err = fetch_irsa_dust(ra_val, dec_val)
            if ebv_val:
                sandf_alias = str(source_counter)
                sources.append({
                    "name": "Schlafly & Finkbeiner (2011)",
                    "bibcode": "2011ApJ...737..103S",
                    "reference": "Schlafly & Finkbeiner (2011)",
                    "secondary": True,
                    "alias": sandf_alias,
                })
                source_counter += 1
                ebv_entry: Dict[str, Any] = {"value": ebv_val, "derived": True, "source": sandf_alias}
                if ebv_err:
                    ebv_entry["e_value"] = ebv_err
                event["ebv"] = [ebv_entry]
        except Exception:
            pass

    # Magnitude summary fields derived only from persisted detections.
    dets = [
        p for p in (event.get("photometry") or [])
        if isinstance(p, dict)
        and not p.get("upperlimit")
        and p.get("kind") != "non_detection"
        and p.get("magnitude") is not None
        and not str(p.get("magnitude")).startswith(">")
    ]
    if len(dets) >= 2:
        try:
            brightest = min(dets, key=lambda p: float(p["magnitude"]))
            event["maxappmag"] = [{
                "value": str(brightest["magnitude"]),
                "kind": "brightest_observed",
                "source": brightest.get("source", tns_source_alias),
            }]
            if brightest.get("time"):
                event["maxdate"] = [{
                    "value": row.get("discoverydate", "")[:10].replace("-", "/"),
                    "source": tns_source_alias,
                }]
        except Exception:
            pass
    elif disc_mag_val is not None and not event.get("maxappmag"):
        # Listing convenience only — kind marks it as discovery, never fitted peak.
        event["maxappmag"] = [{
            "value": f"{disc_mag_val:g}",
            "kind": "discovery",
            "source": disc_source_alias,
        }]

    # Spectra Enrichment: WISeREP first (calibrated + bibcode provenance), then TNS
    all_spectra: List[Dict[str, Any]] = []
    try:
        max_spec = int(os.environ.get("SNE_MAX_SPECTRA_PER_SOURCE", "50"))
    except ValueError:
        max_spec = 50

    if enrich_wiserep:
        wiserep_rows = search_wiserep_spectra(name, max_cache_age=3600)
        if wiserep_rows:
            wiserep_source_alias = str(source_counter)
            sources.append({
                "name": "WISeREP",
                "bibcode": "2012PASP..124..668Y",
                "reference": "Yaron & Gal-Yam (2012)",
                "secondary": True,
                "url": "https://www.wiserep.org",
                "alias": wiserep_source_alias,
            })
            source_counter += 1

            pub_bib_aliases: Dict[str, str] = {}

            def _resolve_bib(bib: str) -> str:
                nonlocal source_counter
                if bib in pub_bib_aliases:
                    return pub_bib_aliases[bib]
                for existing_s in sources:
                    if existing_s.get("bibcode") == bib and existing_s.get("alias"):
                        pub_bib_aliases[bib] = str(existing_s["alias"])
                        return pub_bib_aliases[bib]
                a = str(source_counter)
                sources.append({
                    "name": bib,
                    "bibcode": bib,
                    "url": f"https://ui.adsabs.harvard.edu/abs/{bib}",
                    "alias": a,
                })
                source_counter += 1
                pub_bib_aliases[bib] = a
                return a

            wiserep_specs = convert_wiserep_to_astrocats_spectra(
                wiserep_rows,
                source_alias=wiserep_source_alias,
                max_spectra=max_spec,
                source_resolver=_resolve_bib,
            )
            for s in wiserep_specs:
                merge_spectrum_into_list(s, all_spectra)

    if enrich_tns_spectra:
        tns_spec_rows = search_tns_spectra(name, max_cache_age=3600)
        if tns_spec_rows:
            tns_spectra = convert_tns_to_astrocats_spectra(
                tns_spec_rows, source_alias=tns_source_alias, max_spectra=max_spec
            )
            for s in tns_spectra:
                merge_spectrum_into_list(s, all_spectra)

    if all_spectra:
        def _spec_sort_key(sp: Dict[str, Any]) -> Tuple[int, float]:
            try:
                return (0, float(sp.get("time", "")))
            except (ValueError, TypeError):
                return (1, 0.0)

        if len(all_spectra) > 1:
            all_spectra.sort(key=_spec_sort_key)
        event["spectra"] = all_spectra

    return canonical_name, {canonical_name: event}
