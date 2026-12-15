"""Catalog Ingest Manager orchestrating file placement, merging, and rebuilding."""
import datetime
import json
import logging
import os
import subprocess
import threading
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Set, Tuple

from ingest.alerce import (
    convert_alerce_to_astrocats_photometry,
    photometry_dedupe_key,
    find_ztf_object_by_coords,
    get_alerce_lightcurve,
)
from ingest.astronomy import compute_cosmology, compute_peak_magnitudes, fetch_irsa_dust
from ingest.coordinates import ra_dec_to_deg
from ingest.arxiv_lit import search_arxiv_papers
from ingest.asassn import (
    convert_asassn_to_astrocats_photometry,
    extract_asassn_metadata,
    get_asassn_transient_lightcurve,
    resolve_asassn_transient,
)
from ingest.atlas import (
    fetch_atlas_forced_photometry,
    get_atlas_api_token,
    parse_atlas_forced_photometry,
)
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
from ingest.tns import build_event_dict, stream_tns_rows
from ingest.tns_spectra import convert_tns_to_astrocats_spectra, is_duplicate_spectrum, search_tns_spectra
from ingest.wiserep import convert_wiserep_to_astrocats_spectra, search_wiserep_spectra

logger = logging.getLogger(__name__)

# Log missing TNS ZIP once per process — every EnrichQueue miss used to reprint it.
_TNS_ZIP_WARNED = False

_OUTPUT_CANDIDATES = [
    Path("serve/www/astrocats/astrocats/supernovae/output"),
    Path(__file__).resolve().parent.parent / "serve/www/astrocats/astrocats/supernovae/output",
    Path("vendor/astrocats/astrocats/supernovae/output"),
]


def _resolve_output_dir() -> Path:
    """Resolve the writable corpus directory, honouring the durable volume.

    This used to hardcode the in-image path. In a container that path is the
    *ephemeral* layer while the named volume is mounted at ``/data/...``, so every
    ingested event was written outside the volume and vanished on redeploy even
    though the volume was mounted correctly. ``serve/data_paths.py`` already
    resolves SNE_DATA_DIR first; delegate to it so ingest and the web server can
    never disagree about where data lives.
    """
    try:
        import sys as _sys

        _root = Path(__file__).resolve().parent.parent
        if str(_root) not in _sys.path:
            _sys.path.insert(0, str(_root))
        from serve.data_paths import OUTPUT_DIR as _durable_dir

        if _durable_dir and _durable_dir.is_dir():
            return _durable_dir
    except Exception as exc:  # noqa: BLE001
        logger.warning("data_paths unavailable, using legacy output path: %s", exc)
    return next((p for p in _OUTPUT_CANDIDATES if p.is_dir()), _OUTPUT_CANDIDATES[0])


SUPERNOVAE_OUTPUT = _resolve_output_dir()

_enrich_locks: Dict[str, threading.Lock] = {}
_enrich_meta_lock = threading.Lock()


def get_object_lock(name: str) -> threading.Lock:
    """Retrieve or create an in-process mutex lock for a specific supernova.

    Cross-process RMW also requires ``ingest.event_file_lock.event_file_lock``
    around the reload→merge→write window (used by enrich_event / backfill / sync).
    """
    with _enrich_meta_lock:
        if name not in _enrich_locks:
            _enrich_locks[name] = threading.Lock()
        return _enrich_locks[name]


def _is_event_envelope(data: Any) -> bool:
    if not isinstance(data, dict) or len(data) != 1:
        return False
    val = next(iter(data.values()))
    return isinstance(val, dict) and (
        "name" in val or "photometry" in val or "spectra" in val or "sources" in val or "claimedtype" in val
    )


def atomic_write_json(
    file_path: Path,
    data: Any,
    skip_if_unchanged: bool = True,
    record_ledger: bool = True,
) -> bool:
    """Write JSON data to disk atomically using temporary file and os.replace.

    When writing a canonical AstroCats event envelope (``record_ledger=True``),
    routes through ``ingest.event_ledger.commit_event_with_ledger`` so observation-
    and assertion-level diffs are recorded in the crash-recoverable append-only
    ledger (``$SNE_RUNTIME_DIR/logs/event_changes.jsonl``) alongside the atomic
    event JSON replacement.

    Returns ``True`` when the file was written, ``False`` when an identical file
    already existed.
    """
    if record_ledger and file_path.suffix == ".json" and _is_event_envelope(data):
        try:
            from ingest.event_ledger import commit_event_with_ledger
            res = commit_event_with_ledger(
                file_path,
                data,
                skip_if_unchanged=skip_if_unchanged,
            )
            return bool(res.get("written"))
        except Exception as exc:
            logger.warning("Ledger-backed write fallback for %s: %s", file_path, exc)

    file_path.parent.mkdir(parents=True, exist_ok=True)
    payload = json.dumps(data, indent=2)
    if skip_if_unchanged:
        try:
            if file_path.is_file() and file_path.read_text(encoding="utf-8") == payload:
                return False
        except OSError:
            pass  # Unreadable existing file: fall through and rewrite it.
    # Temporary file in same directory guarantees same filesystem for atomic rename
    tmp_path = file_path.with_name(f".{file_path.name}.tmp.{os.getpid()}.{threading.get_ident()}")
    try:
        tmp_path.write_text(payload, encoding="utf-8")
        os.replace(tmp_path, file_path)
        return True
    except Exception:
        if tmp_path.exists():
            try:
                tmp_path.unlink()
            except Exception:
                pass
        raise


def mirror_event_to_runtime(file_path: Path, event_data: Any) -> None:
    """Persist a copy of an enriched event JSON onto ``SNE_RUNTIME_DIR/events/``.

    In containers where only ``/data/sne-runtime`` is mounted as a durable
    volume, per-event files under ``SNE_DATA_DIR`` reset to the baked image on
    redeploy. Mirroring written event JSONs into ``$SNE_RUNTIME_DIR/events/<epoch>/``
    lets ``docker-entrypoint.sh`` restore them before the server boots so
    enriched photometry, spectra, dust, and host metadata survive redeploys.
    """
    try:
        rt_env = (os.environ.get("SNE_RUNTIME_DIR") or "").strip()
        if not rt_env:
            return
        rt_dir = Path(rt_env).expanduser()
        if not rt_dir.is_dir():
            return
        epoch_dir = file_path.parent.name
        if not epoch_dir.startswith("sne-"):
            epoch_dir = "sne-2025-2029"
        mirror_path = rt_dir / "events" / epoch_dir / file_path.name
        if mirror_path.resolve() == file_path.resolve():
            return
        atomic_write_json(mirror_path, event_data, record_ledger=False)
    except Exception:
        pass


def parse_event_discovery_date(event_obj: Dict[str, Any]) -> Optional[datetime.date]:
    """Extract and parse discovery date from event dict."""
    disc = event_obj.get("discoverdate", [])
    if isinstance(disc, list) and disc:
        val = disc[0].get("value") if isinstance(disc[0], dict) else disc[0]
    elif isinstance(disc, str):
        val = disc
    else:
        return None

    if not val:
        return None

    val_clean = str(val).split()[0].replace("-", "/").split(".")[0]
    parts = val_clean.split("/")
    if len(parts) >= 3 and parts[0].isdigit() and parts[1].isdigit() and parts[2].isdigit():
        try:
            return datetime.date(int(parts[0]), int(parts[1]), int(parts[2]))
        except ValueError:
            return None
    return None


def is_event_stale(event_data: Dict[str, Any], file_path: Optional[Path]) -> Tuple[bool, int]:
    """
    Determine if an event needs enrichment or re-enrichment.
    Returns (is_stale, ttl_seconds).
    
    TTL Rules for Astronomical Cadence:
    - Never enriched (missing ebv/lumdist or has <= 1 photo point and 0 spectra): Always stale (TTL = 0).
    - Active Phase (discovered <= 60 days ago): Rapid light curve changes; TTL = 24 hours (86,400s).
    - Plateau / Nebular Phase (discovered 61-180 days ago): Moderate evolution; TTL = 7 days (604,800s).
    - Historical (> 180 days ago): Static archive; TTL = infinite (is_stale = False).
    """
    if not file_path or not file_path.is_file():
        return True, 0

    key = list(event_data.keys())[0] if event_data else ""
    event = event_data.get(key, {})

    has_cosmology = bool(event.get("lumdist") and event.get("ebv"))
    photo_count = len(event.get("photometry", []))
    spec_count = len(event.get("spectra", []))
    if not has_cosmology or (photo_count <= 1 and spec_count == 0):
        return True, 0

    # Modern all-sky + multi-wavelength pipeline check: historical events that
    # predate ASAS-SN V3 / Swift UVOT / Lasair / ATLAS / calibrated spectra stay
    # eligible for ONE automatic upgrade pass, then return to static archive TTL.
    ingest_map = event.get("photometry_ingest")
    if not isinstance(ingest_map, dict) or "asassn" not in ingest_map or "swift_uvot" not in ingest_map:
        return True, 0
    if get_atlas_api_token():
        ast = (ingest_map.get("atlas") or {}).get("status") if isinstance(ingest_map.get("atlas"), dict) else None
        if ast in (None, "unconfigured"):
            return True, 0
    if get_lasair_api_token():
        lst = (ingest_map.get("lasair") or {}).get("status") if isinstance(ingest_map.get("lasair"), dict) else None
        if lst in (None, "unconfigured"):
            return True, 0
    specs = event.get("spectra") or []
    if specs and not any(isinstance(s, dict) and s.get("u_fluxes") for s in specs):
        return True, 0

    disc_date = parse_event_discovery_date(event)
    if not disc_date:
        return False, 86400 * 365

    age_days = (datetime.date.today() - disc_date).days
    if age_days < 0:
        age_days = 0

    if age_days <= 60:
        ttl = 86400  # 24 hours for active supernovae
    elif age_days <= 180:
        ttl = 86400 * 7  # 7 days for medium phase
    else:
        return False, 86400 * 365  # Historical, static

    file_age = time.time() - file_path.stat().st_mtime
    return file_age >= ttl, ttl


def is_file_stale(file_path: Path) -> bool:
    """Helper to check if a file on disk is stale without loading everything manually."""
    if not file_path.is_file():
        return True
    try:
        data = json.loads(file_path.read_text(encoding="utf-8"))
        stale, _ = is_event_stale(data, file_path)
        return stale
    except Exception:
        return True


def get_target_repo_folder(year: int) -> Path:
    """Determine destination repo folder based on discovery year."""
    if year <= 1989:
        return SUPERNOVAE_OUTPUT / "sne-pre-1990"
    elif year <= 1999:
        return SUPERNOVAE_OUTPUT / "sne-1990-1999"
    elif year <= 2004:
        return SUPERNOVAE_OUTPUT / "sne-2000-2004"
    elif year <= 2009:
        return SUPERNOVAE_OUTPUT / "sne-2005-2009"
    elif year <= 2014:
        return SUPERNOVAE_OUTPUT / "sne-2010-2014"
    elif year <= 2019:
        return SUPERNOVAE_OUTPUT / "sne-2015-2019"
    elif year <= 2024:
        return SUPERNOVAE_OUTPUT / "sne-2020-2024"
    else:
        return SUPERNOVAE_OUTPUT / "sne-2025-2029"


def find_existing_event_file(name: str) -> Optional[Path]:
    """Search for an existing JSON file for an event across all repos."""
    clean = name.strip()
    cands = [clean, clean.replace("SN", "AT"), clean.replace("AT", "SN")]
    for cand in cands:
        fn = f"{cand}.json"
        for folder in SUPERNOVAE_OUTPUT.glob("sne-*"):
            p = folder / fn
            if p.is_file():
                return p
    return None


def merge_event_data(existing: Dict[str, Any], incoming: Dict[str, Any]) -> Dict[str, Any]:
    """Merge incoming event metadata into an existing event dictionary."""
    ex_name = list(existing.keys())[0]
    inc_name = list(incoming.keys())[0]
    ex_obj = existing[ex_name]
    inc_obj = incoming[inc_name]

    # Merge sources with deduplication
    ex_sources = ex_obj.setdefault("sources", [])
    inc_sources = inc_obj.get("sources", [])
    source_alias_map = {}

    for isrc in inc_sources:
        match_alias = None
        for esrc in ex_sources:
            if esrc.get("bibcode") and esrc.get("bibcode") == isrc.get("bibcode"):
                match_alias = esrc.get("alias")
                break
            if esrc.get("name") and esrc.get("name") == isrc.get("name"):
                match_alias = esrc.get("alias")
                break
        if match_alias is not None:
            source_alias_map[isrc.get("alias")] = match_alias
        else:
            new_alias = str(len(ex_sources) + 1)
            source_alias_map[isrc.get("alias")] = new_alias
            isrc_copy = dict(isrc)
            isrc_copy["alias"] = new_alias
            ex_sources.append(isrc_copy)

    # Merge aliases
    ex_aliases = {a.get("value") for a in ex_obj.get("alias", []) if isinstance(a, dict)}
    for a in inc_obj.get("alias", []):
        val = a.get("value")
        if val and val not in ex_aliases:
            src = source_alias_map.get(a.get("source"), "1")
            ex_obj.setdefault("alias", []).append({"value": val, "source": src})
            ex_aliases.add(val)

    # Preserve competing assertions across primary metadata quantities (never silently drop revisions)
    for key in ("ra", "dec", "claimedtype", "redshift", "discoverdate", "discoverer", "host"):
        if key not in inc_obj:
            continue
        inc_list = inc_obj.get(key) or []
        if not isinstance(inc_list, list):
            continue
        ex_list = ex_obj.setdefault(key, [])
        existing_pairs = {
            (str(item.get("value", "")).strip().lower(), str(item.get("source", "")).strip())
            for item in ex_list
            if isinstance(item, dict) and item.get("value") is not None
        }
        for item in inc_list:
            if not isinstance(item, dict) or item.get("value") is None:
                continue
            item_copy = dict(item)
            remapped_src = str(source_alias_map.get(item.get("source"), "1"))
            item_copy["source"] = remapped_src
            pair = (str(item_copy.get("value", "")).strip().lower(), remapped_src)
            if pair[0] and pair not in existing_pairs:
                ex_list.append(item_copy)
                existing_pairs.add(pair)

    # Merge photometry using stable observation_id so revised reductions of the same exposure
    # (same exposure_id, different reduction_id / observation_id) are preserved alongside prior ones.
    from ingest.event_ledger import compute_photometry_ids, compute_spectrum_ids, stamp_observation_metadata

    if "photometry" in inc_obj:
        ex_photo = ex_obj.setdefault("photometry", [])
        existing_obs_ids = set()
        for p in ex_photo:
            if isinstance(p, dict):
                _, _, oid = compute_photometry_ids(ex_name, p)
                existing_obs_ids.add(p.get("observation_id") or oid)

        for p in inc_obj["photometry"]:
            if not isinstance(p, dict):
                continue
            p_copy = dict(p)
            p_copy["source"] = source_alias_map.get(p.get("source"), "1")
            exp_id, red_id, oid = compute_photometry_ids(ex_name, p_copy)
            p_copy["exposure_id"] = exp_id
            p_copy["reduction_id"] = red_id
            p_copy["observation_id"] = oid
            if oid not in existing_obs_ids:
                ex_photo.append(p_copy)
                existing_obs_ids.add(oid)

        ex_photo.sort(key=lambda x: float(x.get("time", 0) or 0))

    # Merge spectra using stable observation_id (preserves revised reductions too)
    if "spectra" in inc_obj:
        ex_spectra = ex_obj.setdefault("spectra", [])
        existing_spec_ids = set()
        for s in ex_spectra:
            if isinstance(s, dict):
                _, _, oid = compute_spectrum_ids(ex_name, s)
                existing_spec_ids.add(s.get("observation_id") or oid)
        for s in inc_obj["spectra"]:
            if not isinstance(s, dict):
                continue
            s_copy = dict(s)
            s_copy["source"] = source_alias_map.get(s.get("source"), "1")
            exp_id, red_id, oid = compute_spectrum_ids(ex_name, s_copy)
            s_copy["exposure_id"] = exp_id
            s_copy["reduction_id"] = red_id
            s_copy["observation_id"] = oid
            if oid not in existing_spec_ids:
                ex_spectra.append(s_copy)
                existing_spec_ids.add(oid)

    stamp_observation_metadata(ex_name, ex_obj)
    return existing


def ingest_tns_batch(
    target_years: Set[str] = {"2022", "2023", "2024", "2025", "2026"},
    classified_only: bool = True,
    overwrite: bool = False,
    enrich_brokers: bool = False,
    limit: Optional[int] = None
) -> Tuple[int, int, int]:
    """Ingest TNS records into the catalog.
    
    Returns (created_count, merged_count, skipped_count).
    """
    SUPERNOVAE_OUTPUT.mkdir(parents=True, exist_ok=True)
    # Ensure sne-2025-2029 folder exists
    (SUPERNOVAE_OUTPUT / "sne-2025-2029").mkdir(parents=True, exist_ok=True)

    created_count = 0
    merged_count = 0
    skipped_count = 0

    rows_gen = stream_tns_rows(
        target_years=target_years,
        classified_only=classified_only
    )

    t0 = time.time()
    for row in rows_gen:
        if limit is not None and (created_count + merged_count) >= limit:
            break

        prefix = row.get("name_prefix", "SN").strip() or "SN"
        name = row.get("name", "").strip()
        cname = f"{prefix}{name}"

        # Determine year
        disc_date = row.get("discoverydate", "").strip()
        year = 2025
        if disc_date[:4].isdigit():
            year = int(disc_date[:4])

        dest_folder = get_target_repo_folder(year)
        dest_folder.mkdir(parents=True, exist_ok=True)
        dest_file = dest_folder / f"{cname}.json"

        existing_path = find_existing_event_file(cname)

        if existing_path and not overwrite and not enrich_brokers:
            skipped_count += 1
            continue

        cname, event_dict = build_event_dict(
            row,
            enrich_alerce=enrich_brokers,
            enrich_wiserep=enrich_brokers,
            enrich_tns_spectra=enrich_brokers,
        )

        if existing_path and existing_path.is_file():
            try:
                ex_data = json.loads(existing_path.read_text(encoding="utf-8"))
                merged = merge_event_data(ex_data, event_dict)
                atomic_write_json(existing_path, merged)
                merged_count += 1
            except Exception as e:
                logger.error(f"Error merging {cname}: {e}")
                atomic_write_json(dest_file, event_dict)
                created_count += 1
        else:
            atomic_write_json(dest_file, event_dict)
            created_count += 1

        total = created_count + merged_count
        if total > 0 and total % 1000 == 0:
            elapsed = time.time() - t0
            rate = total / max(elapsed, 0.001)
            print(f"[Ingest] Processed {total} events ({rate:.1f} events/sec)...")

    elapsed = time.time() - t0
    print(f"[Ingest Complete] Created: {created_count}, Merged: {merged_count}, Skipped: {skipped_count} in {elapsed:.1f}s")
    return created_count, merged_count, skipped_count


def _get_or_add_source(
    event: Dict[str, Any],
    name: str,
    bibcode: Optional[str] = None,
    reference: Optional[str] = None,
    url: Optional[str] = None,
    secondary: bool = False
) -> str:
    """Find existing source alias or add a new source entry."""
    sources = event.setdefault("sources", [])
    for s in sources:
        if bibcode and s.get("bibcode") == bibcode:
            return s.get("alias", "1")
        if name and s.get("name") == name:
            return s.get("alias", "1")
    new_alias = str(len(sources) + 1)
    new_src: Dict[str, Any] = {"name": name, "alias": new_alias}
    if bibcode:
        new_src["bibcode"] = bibcode
    if reference:
        new_src["reference"] = reference
    if url:
        new_src["url"] = url
    if secondary:
        new_src["secondary"] = True
    sources.append(new_src)
    return new_alias


def enrich_event(
    object_name: str,
    fetch_lightcurve: bool = True,
    fetch_spectra: bool = True,
    force: bool = False,
) -> bool:
    """Enrich a single event with ALeRCE light curves and WISeREP spectra, thread-safe with TTL caching."""
    clean_name = object_name.strip()
    if clean_name.startswith("sn") or clean_name.startswith("at"):
        clean_name = clean_name[:2].upper() + clean_name[2:]

    # Mutex lock per supernova to prevent concurrent API stampedes or write races
    obj_lock = get_object_lock(clean_name)
    with obj_lock:
        file_path = find_existing_event_file(clean_name)
        event_data = None

        if file_path and file_path.is_file():
            try:
                event_data = json.loads(file_path.read_text(encoding="utf-8"))
                # Fast exit if another thread already refreshed this event while we waited
                if not force:
                    stale, _ = is_event_stale(event_data, file_path)
                    if not stale:
                        return True
            except Exception as e:
                logger.warning(f"Error loading {file_path}: {e}")

        if not event_data:
            # Prefer the public-objects ZIP; when the object is newer than the ZIP
            # (or the archive is absent), bootstrap from the TNS object page so
            # photometry is not silently discarded.
            bare_name = clean_name[2:] if clean_name.startswith(("SN", "AT")) else clean_name
            rows: List[Dict[str, str]] = []
            try:
                rows = list(stream_tns_rows(target_names={bare_name}, classified_only=False))
            except FileNotFoundError as exc:
                global _TNS_ZIP_WARNED
                if not _TNS_ZIP_WARNED:
                    _TNS_ZIP_WARNED = True
                    logger.warning("TNS public catalog unavailable: %s", exc)
                    print(f"Warning: {exc}", flush=True)
            if rows:
                cname, event_data = build_event_dict(
                    rows[0], enrich_alerce=False, enrich_wiserep=False, enrich_tns_spectra=False
                )
                disc_date = rows[0].get("discoverydate", "")
                year = int(disc_date[:4]) if disc_date[:4].isdigit() else 2026
            else:
                # Prefer Lasair's crossmatch_tns mirror before scraping wis-tns.org HTML
                # so cloud IPs don't hammer TNS when no TNS bot key is configured.
                lasair_row = None
                try:
                    from ingest.broker_feeds import fetch_lasair_tns_object
                    from ingest.pull_recent import _row as _pull_row

                    lasair_raw = fetch_lasair_tns_object(bare_name)
                    if lasair_raw:
                        lasair_row = _pull_row(lasair_raw)
                except Exception:
                    lasair_row = None

                if lasair_row is not None:
                    cname, event_data = build_event_dict(
                        lasair_row, enrich_alerce=False, enrich_wiserep=False, enrich_tns_spectra=False
                    )
                    disc_date = lasair_row.get("discoverydate", "")
                    year = int(disc_date[:4]) if disc_date[:4].isdigit() else 2026
                else:
                    from ingest.tns_photometry import fetch_tns_photometry
                    from ingest.coordinates import ra_dec_to_deg

                    cov = fetch_tns_photometry(bare_name, use_cache=False)
                    if cov.get("status") not in ("ok", "empty"):
                        print(
                            f"Error: Could not find '{object_name}' in TNS ZIP, Lasair, or TNS object page "
                            f"(status={cov.get('status')} err={cov.get('error')}).",
                            flush=True,
                        )
                        return False
                    header = cov.get("header") or {}
                    prefix = "AT" if clean_name.startswith("AT") else (
                        "SN" if clean_name.startswith("SN") else "AT"
                    )
                    ra_sex = header.get("ra_sexagesimal", "")
                    dec_sex = header.get("dec_sexagesimal", "")
                    ra_deg = dec_deg = None
                    if ra_sex and dec_sex:
                        try:
                            ra_deg, dec_deg = ra_dec_to_deg(ra_sex, dec_sex)
                        except Exception:
                            ra_deg = dec_deg = None
                    sparse = {
                        "name_prefix": prefix,
                        "name": bare_name,
                        "ra": f"{ra_deg:.8f}" if ra_deg is not None else "",
                        "declination": f"{dec_deg:.8f}" if dec_deg is not None else "",
                        "type": "",
                        "redshift": "",
                        "reporters": "",
                        "reporting_group": "",
                        "internal_names": header.get("internal_names") or cov.get("ztf_oid") or "",
                        "Discovery_ADS_bibcode": "",
                        "discoverydate": header.get("discoverydate") or "",
                        "discoverymag": header.get("discoverymag") or "",
                        "filter": header.get("filter") or "",
                    }
                    cname, event_data = build_event_dict(
                        sparse,
                        enrich_alerce=False,
                        enrich_wiserep=False,
                        enrich_tns_spectra=False,
                        tns_photometry_result=cov,
                    )
                    disc_date = sparse.get("discoverydate") or ""
                    year = int(disc_date[:4]) if disc_date[:4].isdigit() else 2026
            dest_folder = get_target_repo_folder(year)
            dest_folder.mkdir(parents=True, exist_ok=True)
            file_path = dest_folder / f"{cname}.json"

        key = list(event_data.keys())[0]
        event = event_data[key]
        aliases = [a.get("value") for a in event.get("alias", []) if isinstance(a, dict)]

        # Determine TTL for upstream broker requests
        stale, ttl = is_event_stale(event_data, file_path)
        broker_cache_age = 0 if force else (ttl if ttl > 0 else 86400)

        # Public Fink TNS mirror fallback: works without TNS API keys or
        # datacenter-IP 403 blocks. Populates missing classification type,
        # redshift, and internal survey IDs (ZTF/LSST/ATLAS/GOTO) BEFORE
        # broker photometry runs so newly resolved IDs unlock light curves.
        if (not event.get("claimedtype") or not event.get("redshift") or not any(
            str(a).startswith(("ZTF", "LSST")) for a in aliases if a
        )):
            try:
                fink_tns = resolve_tns_via_fink(clean_name, max_cache_age=broker_cache_age)
                if fink_tns:
                    fink_tns_src = _get_or_add_source(
                        event,
                        name="Fink TNS Mirror",
                        url="https://fink-portal.org",
                        secondary=True,
                    )
                    if fink_tns.get("type") and not event.get("claimedtype"):
                        event["claimedtype"] = [{"value": fink_tns["type"], "source": fink_tns_src}]
                    if fink_tns.get("redshift") and not event.get("redshift"):
                        event["redshift"] = [{"value": fink_tns["redshift"], "source": fink_tns_src}]
                    if fink_tns.get("internalname"):
                        for tok in str(fink_tns["internalname"]).replace(",", " ").split():
                            tok = tok.strip()
                            if tok and tok not in aliases:
                                aliases.append(tok)
                                event.setdefault("alias", []).append({"value": tok, "source": fink_tns_src})
            except Exception as exc:
                logger.debug("Fink TNS mirror lookup failed for %s: %s", clean_name, exc)

        # Fetch ALeRCE lightcurve
        if fetch_lightcurve:
            ztf_oid = None
            for a in aliases:
                if a.startswith("ZTF") and len(a) >= 12:
                    ztf_oid = a
                    break

            if not ztf_oid:
                # Attempt coordinate-based cone match in ALeRCE for any transient observed by ZTF
                ra_entry = event.get("ra", [{}])[0].get("value")
                dec_entry = event.get("dec", [{}])[0].get("value")
                if ra_entry and dec_entry:
                    from ingest.coordinates import ra_dec_to_deg
                    coords_deg = ra_dec_to_deg(ra_entry, dec_entry)
                    if coords_deg:
                        r_deg, d_deg = coords_deg
                        if d_deg >= -32.0:
                            matched_oid = find_ztf_object_by_coords(r_deg, d_deg)
                            if matched_oid:
                                ztf_oid = matched_oid
                                if not any(a.get("value") == ztf_oid for a in event.get("alias", [])):
                                    event.setdefault("alias", []).append({"value": ztf_oid, "source": "ALeRCE Cone Match"})

            if ztf_oid:
                print(f"Querying ALeRCE for ZTF ID {ztf_oid}...")
                lc = get_alerce_lightcurve(ztf_oid, max_cache_age=broker_cache_age)
                if lc:
                    # Add ALeRCE source
                    src_alias = _get_or_add_source(
                        event,
                        name="ALeRCE / ZTF",
                        url=f"https://alerce.online/object/{ztf_oid}",
                        secondary=True,
                    )
                    photo = convert_alerce_to_astrocats_photometry(lc, source_alias=src_alias)
                    print(f"Retrieved {len(photo)} photometry points from ALeRCE "
                          f"(detections+limits; kinds preserved).")
                    existing_keys = {
                        photometry_dedupe_key(p)
                        for p in event.get("photometry", [])
                        if isinstance(p, dict)
                    }
                    for p in photo:
                        pkey = photometry_dedupe_key(p)
                        if pkey not in existing_keys:
                            event.setdefault("photometry", []).append(p)
                            existing_keys.add(pkey)
                    event["photometry"].sort(key=lambda x: float(x.get("time", 0)))
                    event.setdefault("photometry_ingest", {})["alerce"] = {
                        "status": "ok",
                        "n_points": len(photo),
                    }
                else:
                    event.setdefault("photometry_ingest", {})["alerce"] = {
                        "status": "empty",
                        "oid": ztf_oid,
                    }
            else:
                event.setdefault("photometry_ingest", {})["alerce"] = {"status": "empty"}

            # Fetch Fink broker lightcurve (Rubin/LSST + ZTF complement)
            try:
                ra_entry = event.get("ra", [{}])[0].get("value")
                dec_entry = event.get("dec", [{}])[0].get("value")
                coords_deg = ra_dec_to_deg(ra_entry, dec_entry) if (ra_entry and dec_entry) else None
                fink_added = 0
                fink_sources_used: List[str] = []

                lsst_oid = extract_lsst_dia_object_id(aliases)
                if not lsst_oid and coords_deg is not None and coords_deg[1] <= 25.0:
                    lsst_oid = find_fink_lsst_object_by_coords(
                        coords_deg[0], coords_deg[1], max_cache_age=broker_cache_age
                    )
                    if lsst_oid:
                        lsst_alias = f"LSST-AP-DO-{lsst_oid}"
                        if not any(lsst_oid in str(a.get("value", "")) for a in event.get("alias", []) if isinstance(a, dict)):
                            event.setdefault("alias", []).append({"value": lsst_alias, "source": "Fink LSST Cone Match"})

                if lsst_oid:
                    lsst_rows = get_fink_lsst_sources(lsst_oid, max_cache_age=broker_cache_age)
                    if lsst_rows:
                        fink_lsst_src = _get_or_add_source(
                            event,
                            name="Fink / Rubin LSST",
                            url=f"https://lsst.fink-portal.org/{lsst_oid}",
                            secondary=True,
                        )
                        lsst_photo = convert_fink_lsst_to_astrocats_photometry(lsst_rows, source_alias=fink_lsst_src)
                        existing_keys = {
                            photometry_dedupe_key(p)
                            for p in event.get("photometry", [])
                            if isinstance(p, dict)
                        }
                        for p in lsst_photo:
                            pkey = photometry_dedupe_key(p)
                            if pkey not in existing_keys:
                                event.setdefault("photometry", []).append(p)
                                existing_keys.add(pkey)
                                fink_added += 1
                        if lsst_photo:
                            event["photometry"].sort(key=lambda x: float(x.get("time", 0)))
                            fink_sources_used.append(f"lsst:{lsst_oid}")
                        xm = extract_fink_lsst_crossmatch(lsst_rows)
                        if xm.get("host") and not event.get("host"):
                            event["host"] = [{"value": xm["host"], "derived": True, "source": fink_lsst_src}]
                        if xm.get("lumdist") and not event.get("lumdist"):
                            event["lumdist"] = [{
                                "value": str(xm["lumdist"]),
                                "derived": True,
                                "u_value": "Mpc",
                                "source": fink_lsst_src,
                            }]

                if not ztf_oid and coords_deg is not None and coords_deg[1] >= -32.0:
                    fink_ztf_oid = find_fink_ztf_object_by_coords(
                        coords_deg[0], coords_deg[1], max_cache_age=broker_cache_age
                    )
                    if fink_ztf_oid:
                        ztf_oid = fink_ztf_oid
                        if not any(a.get("value") == ztf_oid for a in event.get("alias", []) if isinstance(a, dict)):
                            event.setdefault("alias", []).append({"value": ztf_oid, "source": "Fink ZTF Cone Match"})

                if ztf_oid:
                    fink_ztf_rows = get_fink_ztf_lightcurve(ztf_oid, max_cache_age=broker_cache_age)
                    if fink_ztf_rows:
                        fink_ztf_src = _get_or_add_source(
                            event,
                            name="Fink / ZTF",
                            url=f"https://fink-portal.org/{ztf_oid}",
                            secondary=True,
                        )
                        fink_ztf_photo = convert_fink_ztf_to_astrocats_photometry(fink_ztf_rows, source_alias=fink_ztf_src)
                        existing_keys = {
                            photometry_dedupe_key(p)
                            for p in event.get("photometry", [])
                            if isinstance(p, dict)
                        }
                        for p in fink_ztf_photo:
                            pkey = photometry_dedupe_key(p)
                            if pkey not in existing_keys:
                                event.setdefault("photometry", []).append(p)
                                existing_keys.add(pkey)
                                fink_added += 1
                        if fink_ztf_photo:
                            event["photometry"].sort(key=lambda x: float(x.get("time", 0)))
                            fink_sources_used.append(f"ztf:{ztf_oid}")
                        zxm = extract_fink_ztf_crossmatch(fink_ztf_rows)
                        if zxm.get("host") and not event.get("host"):
                            event["host"] = [{"value": zxm["host"], "derived": True, "source": fink_ztf_src}]
                        if zxm.get("lumdist") and not event.get("lumdist"):
                            event["lumdist"] = [{
                                "value": str(zxm["lumdist"]),
                                "derived": True,
                                "u_value": "Mpc",
                                "source": fink_ztf_src,
                            }]
                        if zxm.get("tns_type") and not event.get("claimedtype"):
                            event["claimedtype"] = [{"value": zxm["tns_type"], "source": fink_ztf_src}]

                event.setdefault("photometry_ingest", {})["fink"] = {
                    "status": "ok" if fink_sources_used else "empty",
                    "n_added": fink_added,
                    "objects": fink_sources_used,
                }
            except Exception as exc:
                logger.warning("Fink broker enrich failed for %s: %s", clean_name, exc)
                event.setdefault("photometry_ingest", {})["fink"] = {
                    "status": "error",
                    "error": str(exc),
                }

            # Helper: discovery MJD for scoping all-sky survey windows (ASAS-SN, ATLAS)
            disc_mjd_val: Optional[float] = None
            try:
                disc_raw = str((event.get("discoverdate") or [{}])[0].get("value", "") or "").strip()
                if disc_raw:
                    from ingest.coordinates import parse_iso_datetime
                    parsed_d = parse_iso_datetime(disc_raw.replace("/", "-"))
                    if parsed_d:
                        disc_mjd_val = float(parsed_d[1])
            except Exception:
                disc_mjd_val = None

            # Fetch ASAS-SN Sky Patrol V3 difference-image photometry (all-sky g/V, zero auth)
            try:
                ra_entry = event.get("ra", [{}])[0].get("value")
                dec_entry = event.get("dec", [{}])[0].get("value")
                coords_deg = ra_dec_to_deg(ra_entry, dec_entry) if (ra_entry and dec_entry) else None
                asassn_cand = resolve_asassn_transient(
                    clean_name,
                    aliases=aliases,
                    ra_deg=coords_deg[0] if coords_deg else None,
                    dec_deg=coords_deg[1] if coords_deg else None,
                    max_cache_age=broker_cache_age,
                )
                asassn_added = 0
                if asassn_cand and asassn_cand.get("transient_id") is not None:
                    tid = int(asassn_cand["transient_id"])
                    asassn_lc = get_asassn_transient_lightcurve(tid, max_cache_age=broker_cache_age)
                    if asassn_lc:
                        asassn_src = _get_or_add_source(
                            event,
                            name="ASAS-SN Sky Patrol",
                            bibcode="2017PASP..129j4502K",
                            reference="Kochanek et al. (2017)",
                            url=f"https://asassn-v3.ifa.hawaii.edu/transients/{tid}",
                            secondary=True,
                        )
                        asassn_photo = convert_asassn_to_astrocats_photometry(
                            asassn_lc,
                            source_alias=asassn_src,
                            disc_mjd=disc_mjd_val,
                        )
                        existing_keys = {
                            photometry_dedupe_key(p)
                            for p in event.get("photometry", [])
                            if isinstance(p, dict)
                        }
                        for p in asassn_photo:
                            pkey = photometry_dedupe_key(p)
                            if pkey not in existing_keys:
                                event.setdefault("photometry", []).append(p)
                                existing_keys.add(pkey)
                                asassn_added += 1
                        if asassn_added:
                            event["photometry"].sort(key=lambda x: float(x.get("time", 0)))
                        ameta = extract_asassn_metadata(asassn_lc)
                        if ameta.get("discovery_name") and ameta["discovery_name"] not in aliases:
                            aliases.append(ameta["discovery_name"])
                            event.setdefault("alias", []).append({
                                "value": ameta["discovery_name"],
                                "source": asassn_src,
                            })
                        if ameta.get("claimedtype") and not event.get("claimedtype"):
                            event["claimedtype"] = [{"value": ameta["claimedtype"], "source": asassn_src}]
                        if ameta.get("redshift") and not event.get("redshift"):
                            event["redshift"] = [{"value": ameta["redshift"], "source": asassn_src}]
                        event.setdefault("photometry_ingest", {})["asassn"] = {
                            "status": "ok" if asassn_photo else "empty",
                            "transient_id": tid,
                            "n_added": asassn_added,
                            "n_points": len(asassn_photo),
                        }
                    else:
                        event.setdefault("photometry_ingest", {})["asassn"] = {
                            "status": "empty",
                            "transient_id": tid,
                        }
                else:
                    event.setdefault("photometry_ingest", {})["asassn"] = {"status": "empty"}
            except Exception as exc:
                logger.warning("ASAS-SN V3 enrich failed for %s: %s", clean_name, exc)
                event.setdefault("photometry_ingest", {})["asassn"] = {
                    "status": "error",
                    "error": str(exc),
                }

            # Fetch ESA Gaia Photometric Science Alerts (all-sky G-band space photometry)
            try:
                gaia_id = extract_gaia_alert_id(aliases)
                if not gaia_id:
                    ra_entry = event.get("ra", [{}])[0].get("value")
                    dec_entry = event.get("dec", [{}])[0].get("value")
                    coords_deg = ra_dec_to_deg(ra_entry, dec_entry) if (ra_entry and dec_entry) else None
                    allow_idx_dl = os.environ.get("SNE_GAIA_INDEX_DOWNLOAD", "0") == "1"
                    gaia_id = find_gaia_alert_from_index(
                        clean_name,
                        ra_deg=coords_deg[0] if coords_deg else None,
                        dec_deg=coords_deg[1] if coords_deg else None,
                        allow_download=allow_idx_dl,
                    )
                    if gaia_id and gaia_id not in aliases:
                        aliases.append(gaia_id)
                        event.setdefault("alias", []).append({"value": gaia_id, "source": "Gaia Science Alerts"})

                if gaia_id:
                    gaia_csv = get_gaia_alert_lightcurve(gaia_id, max_cache_age=broker_cache_age)
                    if gaia_csv:
                        gaia_src = _get_or_add_source(
                            event,
                            name="Gaia Photometric Science Alerts",
                            bibcode="2021A&A...652A..76H",
                            reference="Hodgkin et al. (2021)",
                            url=f"https://gsaweb.ast.cam.ac.uk/alerts/alert/{gaia_id}/",
                            secondary=True,
                        )
                        gaia_photo = parse_gaia_lightcurve_csv(gaia_csv, source_alias=gaia_src, gaia_id=gaia_id)
                        existing_keys = {
                            photometry_dedupe_key(p)
                            for p in event.get("photometry", [])
                            if isinstance(p, dict)
                        }
                        gaia_added = 0
                        for p in gaia_photo:
                            pkey = photometry_dedupe_key(p)
                            if pkey not in existing_keys:
                                event.setdefault("photometry", []).append(p)
                                existing_keys.add(pkey)
                                gaia_added += 1
                        if gaia_added:
                            event["photometry"].sort(key=lambda x: float(x.get("time", 0)))
                        event.setdefault("photometry_ingest", {})["gaia"] = {
                            "status": "ok" if gaia_photo else "empty",
                            "gaia_id": gaia_id,
                            "n_added": gaia_added,
                            "n_points": len(gaia_photo),
                        }
                    else:
                        event.setdefault("photometry_ingest", {})["gaia"] = {
                            "status": "empty",
                            "gaia_id": gaia_id,
                        }
                else:
                    event.setdefault("photometry_ingest", {})["gaia"] = {"status": "empty"}
            except Exception as exc:
                logger.warning("Gaia Alerts enrich failed for %s: %s", clean_name, exc)
                event.setdefault("photometry_ingest", {})["gaia"] = {
                    "status": "error",
                    "error": str(exc),
                }

            # Fetch ATLAS Forced Photometry (all-sky c/o bands when ATLAS_API_TOKEN or cache present)
            try:
                ra_entry = event.get("ra", [{}])[0].get("value")
                dec_entry = event.get("dec", [{}])[0].get("value")
                coords_deg = ra_dec_to_deg(ra_entry, dec_entry) if (ra_entry and dec_entry) else None
                if coords_deg is not None:
                    atlas_mjd_min = (disc_mjd_val - 30.0) if disc_mjd_val is not None else None
                    atlas_mjd_max = (disc_mjd_val + 365.0) if disc_mjd_val is not None else None
                    atlas_txt = fetch_atlas_forced_photometry(
                        clean_name,
                        ra_deg=coords_deg[0],
                        dec_deg=coords_deg[1],
                        mjd_min=atlas_mjd_min,
                        mjd_max=atlas_mjd_max,
                        max_cache_age=broker_cache_age,
                    )
                    if atlas_txt:
                        atlas_src = _get_or_add_source(
                            event,
                            name="ATLAS Forced Photometry",
                            bibcode="2018PASP..130f4505T",
                            reference="Tonry et al. (2018)",
                            url="https://fallingstar-data.com/forcedphot/",
                            secondary=True,
                        )
                        atlas_photo = parse_atlas_forced_photometry(atlas_txt, source_alias=atlas_src)
                        existing_keys = {
                            photometry_dedupe_key(p)
                            for p in event.get("photometry", [])
                            if isinstance(p, dict)
                        }
                        atlas_added = 0
                        for p in atlas_photo:
                            pkey = photometry_dedupe_key(p)
                            if pkey not in existing_keys:
                                event.setdefault("photometry", []).append(p)
                                existing_keys.add(pkey)
                                atlas_added += 1
                        if atlas_added:
                            event["photometry"].sort(key=lambda x: float(x.get("time", 0)))
                        event.setdefault("photometry_ingest", {})["atlas"] = {
                            "status": "ok" if atlas_photo else "empty",
                            "n_added": atlas_added,
                            "n_points": len(atlas_photo),
                        }
                    else:
                        event.setdefault("photometry_ingest", {})["atlas"] = {
                            "status": "empty" if get_atlas_api_token() else "unconfigured",
                        }
                else:
                    event.setdefault("photometry_ingest", {})["atlas"] = {"status": "empty"}
            except Exception as exc:
                logger.warning("ATLAS forced photometry enrich failed for %s: %s", clean_name, exc)
                event.setdefault("photometry_ingest", {})["atlas"] = {
                    "status": "error",
                    "error": str(exc),
                }

            # Fetch Swift UVOT / SOUSA UV-optical photometry (UVW2, UVM2, UVW1, U, B, V)
            try:
                swift_aliases = [
                    str(a.get("value", "")).strip()
                    for a in event.get("alias", [])
                    if isinstance(a, dict) and a.get("value")
                ]
                swift_src = _get_or_add_source(
                    event,
                    name="Swift UVOT (SOUSA)",
                    bibcode=SOUSA_BIBCODE,
                    reference=SOUSA_REFERENCE,
                    url=SOUSA_HOMEPAGE,
                    secondary=True,
                )
                swift_fname, swift_photo = get_swift_uvot_photometry(
                    clean_name,
                    aliases=swift_aliases,
                    source_alias=swift_src,
                )
                if swift_photo:
                    existing_keys = {
                        photometry_dedupe_key(p)
                        for p in event.get("photometry", [])
                        if isinstance(p, dict)
                    }
                    swift_added = 0
                    for p in swift_photo:
                        pkey = photometry_dedupe_key(p)
                        if pkey not in existing_keys:
                            event.setdefault("photometry", []).append(p)
                            existing_keys.add(pkey)
                            swift_added += 1
                    if swift_added:
                        event["photometry"].sort(key=lambda x: float(x.get("time", 0)))
                    event.setdefault("photometry_ingest", {})["swift_uvot"] = {
                        "status": "ok",
                        "file": swift_fname,
                        "n_added": swift_added,
                        "n_points": len(swift_photo),
                    }
                else:
                    # Drop unused Swift source if we just added it and found no file
                    if event.get("sources") and event["sources"][-1].get("alias") == swift_src:
                        if not any(
                            str(p.get("source", "")) == swift_src
                            for p in event.get("photometry", [])
                            if isinstance(p, dict)
                        ):
                            event["sources"].pop()
                    event.setdefault("photometry_ingest", {})["swift_uvot"] = {"status": "empty"}
            except Exception as exc:
                logger.warning("Swift UVOT SOUSA enrich failed for %s: %s", clean_name, exc)
                event.setdefault("photometry_ingest", {})["swift_uvot"] = {
                    "status": "error",
                    "error": str(exc),
                }

            # Fetch Pan-STARRS1 / YSE DR1 optical photometry (g, r, i, z)
            try:
                yse_aliases = [
                    str(a.get("value", "")).strip()
                    for a in event.get("alias", [])
                    if isinstance(a, dict) and a.get("value")
                ]
                yse_src = _get_or_add_source(
                    event,
                    name="YSE DR1 / Pan-STARRS1",
                    bibcode=YSE_DR1_BIBCODE,
                    reference=YSE_DR1_REFERENCE,
                    url=YSE_DR1_HOMEPAGE,
                    secondary=True,
                )
                yse_meta, yse_photo = get_yse_dr1_photometry(
                    clean_name,
                    aliases=yse_aliases,
                    source_alias=yse_src,
                )
                if yse_photo:
                    existing_keys = {
                        photometry_dedupe_key(p)
                        for p in event.get("photometry", [])
                        if isinstance(p, dict)
                    }
                    yse_added = 0
                    for p in yse_photo:
                        pkey = photometry_dedupe_key(p)
                        if pkey not in existing_keys:
                            event.setdefault("photometry", []).append(p)
                            existing_keys.add(pkey)
                            yse_added += 1
                    if yse_added:
                        event["photometry"].sort(key=lambda x: float(x.get("time", 0)))
                    if yse_meta.get("host") and not event.get("host"):
                        event["host"] = [{"value": yse_meta["host"], "source": yse_src}]
                    if yse_meta.get("redshift") and not event.get("redshift"):
                        event["redshift"] = [{"value": yse_meta["redshift"], "source": yse_src}]
                    event.setdefault("photometry_ingest", {})["yse_ps1"] = {
                        "status": "ok",
                        "n_added": yse_added,
                        "n_points": len(yse_photo),
                    }
                else:
                    if event.get("sources") and event["sources"][-1].get("alias") == yse_src:
                        if not any(
                            str(p.get("source", "")) == yse_src
                            for p in event.get("photometry", [])
                            if isinstance(p, dict)
                        ):
                            event["sources"].pop()
                    event.setdefault("photometry_ingest", {})["yse_ps1"] = {"status": "empty"}
            except Exception as exc:
                logger.warning("YSE DR1 enrich failed for %s: %s", clean_name, exc)
                event.setdefault("photometry_ingest", {})["yse_ps1"] = {
                    "status": "error",
                    "error": str(exc),
                }

            # Optional Lasair ZTF/LSST broker photometry (when LASAIR_API_TOKEN is set)
            try:
                if get_lasair_api_token() and coords_deg is not None:
                    lasair_src = _get_or_add_source(
                        event,
                        name="Lasair ZTF/LSST",
                        bibcode=LASAIR_BIBCODE,
                        reference=LASAIR_REFERENCE,
                        url="https://lasair-ztf.lsst.ac.uk",
                        secondary=True,
                    )
                    lasair_oid, lasair_photo = fetch_lasair_photometry(
                        clean_name,
                        ra_deg=coords_deg[0],
                        dec_deg=coords_deg[1],
                        source_alias=lasair_src,
                    )
                    if lasair_photo:
                        existing_keys = {
                            photometry_dedupe_key(p)
                            for p in event.get("photometry", [])
                            if isinstance(p, dict)
                        }
                        lasair_added = 0
                        for p in lasair_photo:
                            pkey = photometry_dedupe_key(p)
                            if pkey not in existing_keys:
                                event.setdefault("photometry", []).append(p)
                                existing_keys.add(pkey)
                                lasair_added += 1
                        if lasair_added:
                            event["photometry"].sort(key=lambda x: float(x.get("time", 0)))
                        event.setdefault("photometry_ingest", {})["lasair"] = {
                            "status": "ok",
                            "object_id": lasair_oid,
                            "n_added": lasair_added,
                            "n_points": len(lasair_photo),
                        }
                    else:
                        if event.get("sources") and event["sources"][-1].get("alias") == lasair_src:
                            event["sources"].pop()
                        event.setdefault("photometry_ingest", {})["lasair"] = {"status": "empty"}

                    # All-sky Sherlock contextual host & direct NED-D distance classifier
                    sherlock = fetch_lasair_sherlock(
                        clean_name,
                        ra_deg=coords_deg[0],
                        dec_deg=coords_deg[1],
                    )
                    if sherlock:
                        sh_src = _get_or_add_source(
                            event,
                            name="Lasair / Sherlock",
                            bibcode=LASAIR_BIBCODE,
                            reference=LASAIR_REFERENCE,
                            url="https://lasair-ztf.lsst.ac.uk",
                            secondary=True,
                        )
                        event["sherlock"] = sherlock
                        if sherlock.get("host") and not event.get("host"):
                            event["host"] = [{"value": str(sherlock["host"]), "derived": True, "source": sh_src}]
                        if sherlock.get("separation_arcsec") is not None and not event.get("hostoffsetang"):
                            event["hostoffsetang"] = [{
                                "value": f"{float(sherlock['separation_arcsec']):.2f}",
                                "u_value": "arcsec",
                                "derived": True,
                                "source": sh_src,
                            }]
                        if sherlock.get("z") and float(sherlock["z"]) > 0 and not event.get("redshift"):
                            event["redshift"] = [{
                                "value": f"{float(sherlock['z']):.6g}",
                                "kind": "host",
                                "derived": True,
                                "source": sh_src,
                            }]
                        # Direct Cepheid/TRGB/NED-D distance beats Hubble-flow for nearby galaxies!
                        dd_mpc = sherlock.get("direct_distance_mpc")
                        if dd_mpc is not None and float(dd_mpc) > 0:
                            existing_ld = event.get("lumdist") or []
                            has_direct = any(
                                isinstance(x, dict) and x.get("kind") == "direct_distance"
                                for x in existing_ld
                            )
                            if not has_direct:
                                event["lumdist"] = [{
                                    "value": f"{float(dd_mpc):.2f}",
                                    "u_value": "Mpc",
                                    "kind": "direct_distance",
                                    "source": sh_src,
                                }] + [x for x in existing_ld if isinstance(x, dict)]
                else:
                    event.setdefault("photometry_ingest", {})["lasair"] = {"status": "unconfigured"}
            except Exception as exc:
                logger.warning("Lasair enrich failed for %s: %s", clean_name, exc)
                event.setdefault("photometry_ingest", {})["lasair"] = {
                    "status": "error",
                    "error": str(exc),
                }

        # TNS photometry fallback / complement — ALeRCE absence is not evidence
        # that no observations exist (fresh ZTF alerts often miss ALeRCE).
        prior_tns = (event.get("photometry_ingest") or {}).get("tns") or {}
        if prior_tns.get("status") == "ok" and not force:
            print(
                f"[TNS Photometry] {clean_name}: already ok "
                f"det={prior_tns.get('n_detections')} lim={prior_tns.get('n_limits')}",
                flush=True,
            )
        else:
            try:
                from ingest.tns_photometry import apply_tns_photometry_to_event
                tns_id = clean_name[2:] if clean_name.startswith(("SN", "AT")) else clean_name
                tns_src = _get_or_add_source(
                    event,
                    name="Transient Name Server",
                    url=f"https://www.wis-tns.org/object/{tns_id}",
                    secondary=True,
                )
                cov = apply_tns_photometry_to_event(event, tns_id, source_alias=tns_src)
                print(
                    f"[TNS Photometry] {clean_name}: status={cov.get('status')} "
                    f"det={cov.get('n_detections')} lim={cov.get('n_limits')} "
                    f"via={cov.get('source')}",
                    flush=True,
                )
            except Exception as exc:
                logger.warning("TNS photometry enrich failed for %s: %s", clean_name, exc)
                event.setdefault("photometry_ingest", {})["tns"] = {
                    "status": "error",
                    "error": str(exc),
                }

        # Fetch WISeREP and TNS spectra (WISeREP first because it carries
        # richer calibration, extinction, wavelength-medium, and bibcode provenance;
        # merge_spectrum_into_list also upgrades lower-metadata duplicates in-place).
        if fetch_spectra:
            tns_id = clean_name[2:] if clean_name.startswith(("SN", "AT")) else clean_name
            current_spectra = event.setdefault("spectra", [])
            try:
                max_spec = int(os.environ.get("SNE_MAX_SPECTRA_PER_SOURCE", "50"))
            except ValueError:
                max_spec = 50

            # 1. Query WISeREP (published + calibrated + multi-epoch spectra)
            try:
                print(f"Querying WISeREP for {tns_id} spectra...")
                wrows = search_wiserep_spectra(tns_id, max_cache_age=broker_cache_age)
                if wrows:
                    src_alias = _get_or_add_source(
                        event,
                        name="WISeREP",
                        bibcode="2012PASP..124..668Y",
                        reference="Yaron & Gal-Yam (2012)",
                        url="https://www.wiserep.org",
                        secondary=True,
                    )

                    def _resolve_publish_bibcode(bib: str) -> Optional[str]:
                        return _get_or_add_source(
                            event,
                            name=bib,
                            bibcode=bib,
                            url=f"https://ui.adsabs.harvard.edu/abs/{bib}",
                            secondary=False,
                        )

                    specs = convert_wiserep_to_astrocats_spectra(
                        wrows,
                        source_alias=src_alias,
                        max_spectra=max_spec,
                        source_resolver=_resolve_publish_bibcode,
                    )
                    print(f"Retrieved {len(specs)} spectra from WISeREP.")
                    for s in specs:
                        merge_spectrum_into_list(s, current_spectra)
            except Exception as e:
                logger.warning(f"WISeREP spectra query failed for {tns_id}: {e}")

            # 2. Query TNS directly for fresh classification spectra not yet mirrored on WISeREP
            try:
                print(f"Querying TNS for {tns_id} classification spectra...")
                trows = search_tns_spectra(tns_id, max_cache_age=broker_cache_age)
                if trows:
                    tns_alias = _get_or_add_source(
                        event,
                        name="Transient Name Server",
                        url=f"https://www.wis-tns.org/object/{tns_id}",
                        secondary=True,
                    )
                    tspecs = convert_tns_to_astrocats_spectra(
                        trows,
                        source_alias=tns_alias,
                        max_spectra=max_spec,
                    )
                    print(f"Retrieved {len(tspecs)} spectra from TNS.")
                    for s in tspecs:
                        merge_spectrum_into_list(s, current_spectra)
            except Exception as e:
                logger.warning(f"TNS spectra query failed for {tns_id}: {e}")

            # Keep spectra sorted chronologically by MJD when parseable
            def _spec_sort_key(sp: Dict[str, Any]) -> Tuple[int, float]:
                try:
                    return (0, float(sp.get("time", "")))
                except (ValueError, TypeError):
                    return (1, 0.0)

            if len(current_spectra) > 1:
                current_spectra.sort(key=_spec_sort_key)

        # Resolve Host Galaxy & Host Redshift (SIMBAD TAP + VizieR GLADE+) before cosmology
        # so newly discovered host redshifts immediately unlock luminosity distance & peak M_abs.
        if "ra" in event and "dec" in event and event["ra"] and event["dec"]:
            ra_str = str(event["ra"][0].get("value", "") or "").strip()
            dec_str = str(event["dec"][0].get("value", "") or "").strip()
            coords_for_astro = ra_dec_to_deg(ra_str, dec_str) if (ra_str and dec_str) else None
        else:
            coords_for_astro = None

        if coords_for_astro and (not event.get("host") or not event.get("redshift")):
            try:
                host_rec = resolve_host_for_coords(coords_for_astro[0], coords_for_astro[1])
                if host_rec and host_rec.get("host"):
                    host_src = _get_or_add_source(
                        event,
                        name=host_rec.get("source_name") or "SIMBAD / GLADE+",
                        url=host_rec.get("source_url"),
                        secondary=True,
                    )
                    if not event.get("host"):
                        event["host"] = [{"value": host_rec["host"], "derived": True, "source": host_src}]
                    if host_rec.get("hostra") and not event.get("hostra"):
                        event["hostra"] = [{"value": host_rec["hostra"], "derived": True, "source": host_src}]
                    if host_rec.get("hostdec") and not event.get("hostdec"):
                        event["hostdec"] = [{"value": host_rec["hostdec"], "derived": True, "source": host_src}]
                    if host_rec.get("hostoffsetang") and not event.get("hostoffsetang"):
                        event["hostoffsetang"] = [{
                            "value": host_rec["hostoffsetang"],
                            "u_value": "arcsec",
                            "derived": True,
                            "source": host_src,
                        }]
                    if host_rec.get("redshift") and not event.get("redshift"):
                        event["redshift"] = [{
                            "value": str(host_rec["redshift"]),
                            "kind": "host",
                            "derived": True,
                            "source": host_src,
                        }]
            except Exception as exc:
                logger.debug("Host resolution failed for %s: %s", clean_name, exc)

        # Calculate Cosmological Distances & Recession Velocity
        dl_val = None
        z_val = None
        if "redshift" in event and event["redshift"]:
            try:
                z_val = float(event["redshift"][0].get("value", 0))
                if z_val > 0:
                    cosmo = compute_cosmology(z_val)
                    if cosmo:
                        planck_src = _get_or_add_source(
                            event,
                            name="Planck 2015",
                            bibcode="2016A&A...594A..13P",
                            reference="Planck Collaboration (2016)",
                            secondary=True,
                        )
                        dl_val = cosmo["lumdist"]
                        event["lumdist"] = [{
                            "value": str(cosmo["lumdist"]),
                            "derived": True,
                            "u_value": "Mpc",
                            "source": planck_src,
                        }]
                        event["comovingdist"] = [{
                            "value": str(cosmo["comovingdist"]),
                            "derived": True,
                            "u_value": "Mpc",
                            "source": planck_src,
                        }]
                        event["velocity"] = [{
                            "value": str(cosmo["velocity"]),
                            "derived": True,
                            "u_value": "km/s",
                            "source": planck_src,
                        }]
            except (ValueError, TypeError):
                pass

        # Query NASA/IPAC IRSA for Galactic Line-of-Sight Dust Extinction E(B-V)
        if coords_for_astro:
            try:
                ra_deg, dec_deg = coords_for_astro
                ebv_val, ebv_err = fetch_irsa_dust(ra_deg, dec_deg)
                if ebv_val:
                    sandf_src = _get_or_add_source(
                        event,
                        name="Schlafly & Finkbeiner (2011)",
                        bibcode="2011ApJ...737..103S",
                        reference="Schlafly & Finkbeiner (2011)",
                        secondary=True,
                    )
                    ebv_entry: Dict[str, Any] = {
                        "value": ebv_val,
                        "derived": True,
                        "source": sandf_src,
                    }
                    if ebv_err:
                        ebv_entry["e_value"] = ebv_err
                    event["ebv"] = [ebv_entry]
            except Exception:
                pass

        # Public arXiv astro-ph literature citations for classified supernovae
        if clean_name.upper().startswith("SN"):
            try:
                for paper in search_arxiv_papers(clean_name):
                    _get_or_add_source(
                        event,
                        name=paper["name"],
                        reference=paper["reference"],
                        url=paper["url"],
                        secondary=True,
                    )
            except Exception:
                pass

        # Peak Apparent and Absolute Magnitudes — only when ≥2 detections
        # establish a light-curve peak. A single discovery point stays in
        # discoverymag / brightest_observed_mag, never as fitted peak.
        if "photometry" in event and event["photometry"]:
            peaks = compute_peak_magnitudes(event["photometry"], dl_mpc=dl_val, z=z_val)
            if peaks:
                src = peaks.get("max_source") or peaks.get("brightest_observed_source") or "1"
                bright = peaks.get("brightest_observed_mag")
                if bright is not None:
                    event["brightest_observed_mag"] = [{
                        "value": str(bright),
                        "kind": "brightest_observed",
                        "band": peaks.get("brightest_observed_band") or "",
                        "source": src,
                    }]
                if peaks.get("peak_established"):
                    for k in (
                        "maxappmag", "maxdate", "maxband",
                        "maxabsmag", "maxvisualappmag", "maxvisualdate",
                        "maxvisualband", "maxvisualabsmag",
                    ):
                        if k not in peaks:
                            continue
                        event[k] = [{
                            "value": str(peaks[k]),
                            "kind": "fitted_peak" if k.endswith("mag") else "peak_epoch",
                            "derived": True,
                            "source": src,
                        }]
                else:
                    # Strip fabricated peaks; keep discovery-tagged scalars.
                    for k in (
                        "maxappmag", "maxdate", "maxband",
                        "maxabsmag", "maxvisualappmag", "maxvisualdate",
                        "maxvisualband", "maxvisualabsmag",
                    ):
                        entries = event.get(k)
                        if not isinstance(entries, list):
                            event.pop(k, None)
                            continue
                        kept = []
                        for e in entries:
                            if not isinstance(e, dict):
                                continue
                            kind = e.get("kind") or ""
                            if kind in ("discovery", "listing"):
                                kept.append(e)
                            elif e.get("derived") or kind in ("fitted_peak", "peak_epoch"):
                                continue
                            else:
                                e = dict(e)
                                e["kind"] = "discovery"
                                kept.append(e)
                        if kept:
                            event[k] = kept
                        else:
                            event.pop(k, None)

        from ingest.event_file_lock import event_file_lock
        with event_file_lock(file_path):
            # Re-read under lock so concurrent backfill/sync cannot be clobbered.
            try:
                latest = json.loads(file_path.read_text(encoding="utf-8"))
                if isinstance(latest, dict) and latest:
                    # Prefer our enriched body but keep any photometry keys added
                    # by a concurrent writer that we do not already have.
                    # photometry_dedupe_key is imported at module scope — do NOT
                    # re-import it here; a local import makes the name unbound for
                    # the whole function and crashes EnrichQueue after ALeRCE returns.
                    our_name = next(iter(event_data))
                    if our_name in latest and isinstance(latest[our_name], dict):
                        theirs = latest[our_name]
                        ours = event_data[our_name]
                        their_ph = [p for p in (theirs.get("photometry") or []) if isinstance(p, dict)]
                        our_ph = [p for p in (ours.get("photometry") or []) if isinstance(p, dict)]
                        keys = {photometry_dedupe_key(p) for p in our_ph}
                        for p in their_ph:
                            k = photometry_dedupe_key(p)
                            if k not in keys:
                                our_ph.append(p)
                                keys.add(k)
                        ours["photometry"] = our_ph
            except Exception:
                pass
            atomic_write_json(file_path, event_data)
            mirror_event_to_runtime(file_path, event_data)
            flat_json = SUPERNOVAE_OUTPUT / "json" / file_path.name
            if flat_json.parent.is_dir():
                try:
                    atomic_write_json(flat_json, event_data, record_ledger=False)
                except Exception:
                    pass
        print(f"Updated {file_path.name} with enriched broker data.")
        # Homepage /api/transients reads CatalogStore + published-updates overlay.
        # Without a publish here, enriched maxappmag/photometry stay invisible in
        # the table even though the event page shows them.
        try:
            from ingest.publication import publish_event_paths
            pub = publish_event_paths([file_path])
            if pub.get("state") == "failed":
                logger.warning(
                    "catalog publish after enrich failed for %s: %s",
                    file_path.name,
                    pub.get("error"),
                )
        except Exception as exc:  # noqa: BLE001
            logger.warning("catalog publish after enrich raised for %s: %s", file_path.name, exc)
        return True


def run_webcat_rebuild() -> int:
    """Run astrocats webcat to regenerate aggregates."""
    print("[Rebuild] Running webcat aggregate regeneration...")
    cmd = [
        "uv", "run", "python", "-m", "astrocats.scripts.webcat",
        "-c", "sne", "--no-write-html", "--no-collect-hosts"
    ]
    proc = subprocess.run(cmd, cwd=str(REPO_BASE))
    return proc.returncode
