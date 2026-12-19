"""Observation- and assertion-level tri-temporal event ledger for sne.space.

Records every supernova update as immutable, append-only JSONL records on the
persistent logs volume (``$SNE_RUNTIME_DIR/logs/event_changes.jsonl``), with
crash-recoverable two-phase publication (``pending`` -> atomic event JSON
replace -> ``commit``) and reconciliation.

Distinguishes three change types:
  - ``new_observation``: new photometry or spectrum (new ``exposure_id`` + ``observation_id``)
  - ``revised_observation``: new reduction/version of an existing exposure (same ``exposure_id``,
    different ``reduction_id`` / ``observation_id``) — preserves both prior and new records
  - ``revised_interpretation``: new or competing assertion on ``claimedtype``, ``redshift``,
    ``ra``, ``dec``, ``host``, ``discoverdate``, ``discoverer``, or ``alias``

Every record carries three timestamps (unknown timestamps remain ``None`` / JSON ``null``):
  - ``observed_at``: ISO-8601 UTC observation epoch (derived from MJD when available)
  - ``published_at``: ISO-8601 UTC source publication timestamp (only when explicitly known)
  - ``ingested_at``: ISO-8601 UTC timestamp when sne.space recorded the change
"""
from __future__ import annotations

import copy
import datetime
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import threading
import time
from typing import Any, Dict, List, Optional, Sequence, Tuple

_LOCK = threading.Lock()
_BUILDER_PROC_LOCK = threading.Lock()
_BUILDER_PROCS: Dict[str, subprocess.Popen] = {}
_TAIL_SEQ_REV: Dict[str, Tuple[int, int, int, int]] = {}
_MJD_EPOCH = datetime.datetime(1858, 11, 17, 0, 0, 0, tzinfo=datetime.timezone.utc)

ASSERTION_FIELDS = (
    "claimedtype",
    "redshift",
    "ra",
    "dec",
    "host",
    "discoverdate",
    "discoverer",
    "alias",
)

# Thresholds for automatic scientific discrepancy flagging
REDSHIFT_CONFLICT_DELTA = 0.002
PHOTOMETRY_DISCREPANCY_MAG = 0.15


def _resolve_logs_dir() -> Path:
    try:
        from serve.data_paths import resolve_logs_dir
        return resolve_logs_dir()
    except Exception:
        try:
            from data_paths import resolve_logs_dir
            return resolve_logs_dir()
        except Exception:
            return Path(__file__).resolve().parent.parent / "serve" / "logs"


def ledger_path(base_dir: Optional[Path] = None) -> Path:
    root = Path(base_dir) if base_dir is not None else _resolve_logs_dir()
    root.mkdir(parents=True, exist_ok=True)
    return root / "event_changes.jsonl"


def _utc_now_iso() -> str:
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")


def mjd_to_iso_utc(raw_time: Any, u_time: Optional[str] = None) -> Optional[str]:
    """Convert MJD (or JD) numeric timestamp to ISO-8601 UTC; return None if unknown/invalid."""
    if raw_time is None or raw_time == "":
        return None
    try:
        val = float(raw_time)
    except (TypeError, ValueError):
        return None
    if val <= 0:
        return None
    unit = (u_time or "MJD").strip().upper()
    if unit == "JD" or val > 2400000.0:
        mjd = val - 2400000.5
    else:
        mjd = val
    # Guard against obviously invalid MJD values (before 1859 or after year 2200)
    if mjd < 100.0 or mjd > 130000.0:
        return None
    dt = _MJD_EPOCH + datetime.timedelta(days=mjd)
    return dt.strftime("%Y-%m-%dT%H:%M:%SZ")


def _extract_explicit_published_at(rec: Dict[str, Any]) -> Optional[str]:
    """Return explicit publication timestamp if present on record; NEVER fabricate one."""
    for key in ("published_at", "pub_date", "publication_date", "date_published", "tns_publish_date"):
        val = rec.get(key)
        if isinstance(val, str) and val.strip():
            return val.strip()
    return None


def _short_hash(parts: Sequence[Any], prefix: str) -> str:
    raw = "|".join("" if p is None else str(p).strip() for p in parts)
    return f"{prefix}_{hashlib.sha256(raw.encode('utf-8')).hexdigest()[:16]}"


def compute_photometry_ids(event_name: str, point: Dict[str, Any]) -> Tuple[str, str, str]:
    """Compute stable (exposure_id, reduction_id, observation_id) for a photometry point.

    Time and band alone are insufficient: two reductions of the same exposure share
    ``exposure_id`` while differing in ``reduction_id`` and ``observation_id``.
    """
    ev = str(event_name).strip().upper()
    try:
        t_bucket = f"{float(point.get('time')):.4f}"
    except (TypeError, ValueError):
        t_bucket = str(point.get("time", "")).strip()
    band = str(point.get("band") or "").strip()
    telescope = str(point.get("telescope") or point.get("survey") or "").strip().lower()
    instrument = str(point.get("instrument") or "").strip().lower()
    exposure_key = str(point.get("exposure_key") or "").strip()

    if exposure_key:
        exposure_id = _short_hash((ev, "phot", exposure_key), "exp")
    else:
        exposure_id = _short_hash((ev, "phot", telescope, instrument, band, t_bucket), "exp")

    source_ref = str(point.get("source") or "").strip()
    pipeline = str(point.get("reduction_id") or point.get("pipeline") or point.get("system") or "").strip().lower()
    mag = str(point.get("magnitude") if point.get("magnitude") is not None else "").strip()
    err = str(point.get("e_magnitude") if point.get("e_magnitude") is not None else "").strip()
    ul = "1" if point.get("upperlimit") else "0"
    reduction_id = _short_hash((source_ref, pipeline, mag, err, ul), "red")
    observation_id = _short_hash((exposure_id, reduction_id), "obs")
    return exposure_id, reduction_id, observation_id


def compute_spectrum_ids(event_name: str, spec: Dict[str, Any]) -> Tuple[str, str, str]:
    """Compute stable (exposure_id, reduction_id, observation_id) for a spectrum."""
    ev = str(event_name).strip().upper()
    try:
        t_bucket = f"{float(spec.get('time')):.3f}"
    except (TypeError, ValueError):
        t_bucket = str(spec.get("time", "")).strip()
    telescope = str(spec.get("telescope") or "").strip().lower()
    instrument = str(spec.get("instrument") or "").strip().lower()
    exposure_id = _short_hash((ev, "spec", telescope, instrument, t_bucket), "exp")

    filename = str(spec.get("filename") or "").strip()
    source_ref = str(spec.get("source") or "").strip()
    n_pts = len(spec.get("data") or []) if isinstance(spec.get("data"), list) else 0
    reduction_id = _short_hash((filename, source_ref, n_pts), "red")
    observation_id = _short_hash((exposure_id, reduction_id), "spec")
    return exposure_id, reduction_id, observation_id


def stamp_observation_metadata(event_name: str, event_obj: Dict[str, Any], ingested_at: Optional[str] = None) -> None:
    """Ensure photometry and spectra entries carry stable IDs and tri-temporal timestamps."""
    now_iso = ingested_at or _utc_now_iso()
    for p in event_obj.get("photometry") or []:
        if not isinstance(p, dict):
            continue
        exp_id, red_id, obs_id = compute_photometry_ids(event_name, p)
        p.setdefault("exposure_id", exp_id)
        p.setdefault("reduction_id", red_id)
        p.setdefault("observation_id", obs_id)
        if "observed_at" not in p:
            p["observed_at"] = mjd_to_iso_utc(p.get("time"), p.get("u_time"))
        if "published_at" not in p:
            p["published_at"] = _extract_explicit_published_at(p)
        if "ingested_at" not in p:
            p["ingested_at"] = now_iso

    for s in event_obj.get("spectra") or []:
        if not isinstance(s, dict):
            continue
        exp_id, red_id, obs_id = compute_spectrum_ids(event_name, s)
        s.setdefault("exposure_id", exp_id)
        s.setdefault("reduction_id", red_id)
        s.setdefault("observation_id", obs_id)
        if "observed_at" not in s:
            s["observed_at"] = mjd_to_iso_utc(s.get("time"), s.get("u_time"))
        if "published_at" not in s:
            s["published_at"] = _extract_explicit_published_at(s)
        if "ingested_at" not in s:
            s["ingested_at"] = now_iso


def _compact_phot_value(p: Dict[str, Any]) -> Dict[str, Any]:
    out = {
        "observation_id": p.get("observation_id"),
        "exposure_id": p.get("exposure_id"),
        "reduction_id": p.get("reduction_id"),
        "time": p.get("time"),
        "band": p.get("band"),
        "magnitude": p.get("magnitude"),
        "e_magnitude": p.get("e_magnitude"),
        "upperlimit": bool(p.get("upperlimit", False)),
        "telescope": p.get("telescope"),
        "instrument": p.get("instrument"),
        "source": p.get("source"),
    }
    return {k: v for k, v in out.items() if v is not None}


def _compact_spec_value(s: Dict[str, Any]) -> Dict[str, Any]:
    data = s.get("data")
    out = {
        "observation_id": s.get("observation_id"),
        "exposure_id": s.get("exposure_id"),
        "reduction_id": s.get("reduction_id"),
        "time": s.get("time"),
        "filename": s.get("filename"),
        "telescope": s.get("telescope"),
        "instrument": s.get("instrument"),
        "source": s.get("source"),
        "points": len(data) if isinstance(data, list) else 0,
    }
    return {k: v for k, v in out.items() if v is not None}


def _normalize_assertions(raw: Any) -> List[Dict[str, Any]]:
    if not isinstance(raw, list):
        return []
    out = []
    for item in raw:
        if isinstance(item, dict) and item.get("value") is not None:
            val = str(item.get("value")).strip()
            if val:
                out.append({
                    "value": val,
                    "source": str(item.get("source") or "").strip(),
                    "published_at": _extract_explicit_published_at(item),
                })
        elif isinstance(item, str) and item.strip():
            out.append({"value": item.strip(), "source": "", "published_at": None})
    return out


def _detect_assertion_conflict(field: str, existing_list: List[Dict[str, Any]], new_item: Dict[str, Any]) -> Tuple[bool, Optional[str]]:
    if not existing_list:
        return False, None
    new_val = new_item["value"].strip()
    if field == "claimedtype":
        existing_types = {
            a["value"].strip()
            for a in existing_list
            if a["value"].strip().lower() not in ("", "unclassified", "unknown", "candidate", "other")
        }
        if existing_types and new_val.lower() not in ("", "unclassified", "unknown", "candidate", "other"):
            if all(t.lower() != new_val.lower() for t in existing_types):
                return True, "classification_conflict"
    elif field == "redshift":
        try:
            nz = float(new_val)
            for a in existing_list:
                try:
                    ez = float(a["value"])
                    if abs(nz - ez) > REDSHIFT_CONFLICT_DELTA:
                        return True, "redshift_conflict"
                except ValueError:
                    continue
        except ValueError:
            pass
    return False, None


def _detect_phot_discrepancy(prev_phot: Dict[str, Any], new_phot: Dict[str, Any]) -> Tuple[bool, Optional[str]]:
    if prev_phot.get("upperlimit") or new_phot.get("upperlimit"):
        return False, None
    try:
        pm = float(prev_phot.get("magnitude"))
        nm = float(new_phot.get("magnitude"))
        if abs(pm - nm) > PHOTOMETRY_DISCREPANCY_MAG:
            return True, "photometry_reduction_discrepancy"
    except (TypeError, ValueError):
        pass
    return False, None


def diff_event_observations_and_assertions(
    event_name: str,
    previous_obj: Optional[Dict[str, Any]],
    new_obj: Dict[str, Any],
    *,
    ingested_at: Optional[str] = None,
) -> List[Dict[str, Any]]:
    """Compute observation-level and assertion-level change records between two event versions."""
    now_iso = ingested_at or _utc_now_iso()
    prev = previous_obj if isinstance(previous_obj, dict) else {}
    changes: List[Dict[str, Any]] = []

    # 1. Photometry: new_observation vs revised_observation (same exposure_id, different observation_id)
    prev_phot_by_obs: Dict[str, Dict[str, Any]] = {}
    prev_phot_by_exp: Dict[str, List[Dict[str, Any]]] = {}
    for p in prev.get("photometry") or []:
        if not isinstance(p, dict):
            continue
        exp_id, red_id, obs_id = compute_photometry_ids(event_name, p)
        p_norm = {**p, "exposure_id": p.get("exposure_id") or exp_id, "reduction_id": p.get("reduction_id") or red_id, "observation_id": p.get("observation_id") or obs_id}
        prev_phot_by_obs[p_norm["observation_id"]] = p_norm
        prev_phot_by_exp.setdefault(p_norm["exposure_id"], []).append(p_norm)

    seen_new_obs: set[str] = set()
    for p in new_obj.get("photometry") or []:
        if not isinstance(p, dict):
            continue
        exp_id, red_id, obs_id = compute_photometry_ids(event_name, p)
        p_norm = {**p, "exposure_id": p.get("exposure_id") or exp_id, "reduction_id": p.get("reduction_id") or red_id, "observation_id": p.get("observation_id") or obs_id}
        oid = p_norm["observation_id"]
        if oid in prev_phot_by_obs or oid in seen_new_obs:
            continue
        seen_new_obs.add(oid)
        eid = p_norm["exposure_id"]
        prior_same_exp = prev_phot_by_exp.get(eid) or []
        if prior_same_exp:
            prev_latest = prior_same_exp[-1]
            conflict, conflict_kind = _detect_phot_discrepancy(prev_latest, p_norm)
            changes.append({
                "change_type": "revised_observation",
                "entity_kind": "photometry",
                "field": "photometry",
                "event": event_name,
                "observation_id": oid,
                "exposure_id": eid,
                "reduction_id": p_norm["reduction_id"],
                "previous_value": _compact_phot_value(prev_latest),
                "new_value": _compact_phot_value(p_norm),
                "source": str(p_norm.get("source") or ""),
                "observed_at": p_norm.get("observed_at") or mjd_to_iso_utc(p_norm.get("time"), p_norm.get("u_time")),
                "published_at": p_norm.get("published_at") or _extract_explicit_published_at(p_norm),
                "ingested_at": now_iso,
                "conflict": conflict,
                "conflict_kind": conflict_kind,
            })
        else:
            changes.append({
                "change_type": "new_observation",
                "entity_kind": "photometry",
                "field": "photometry",
                "event": event_name,
                "observation_id": oid,
                "exposure_id": eid,
                "reduction_id": p_norm["reduction_id"],
                "previous_value": None,
                "new_value": _compact_phot_value(p_norm),
                "source": str(p_norm.get("source") or ""),
                "observed_at": p_norm.get("observed_at") or mjd_to_iso_utc(p_norm.get("time"), p_norm.get("u_time")),
                "published_at": p_norm.get("published_at") or _extract_explicit_published_at(p_norm),
                "ingested_at": now_iso,
                "conflict": False,
                "conflict_kind": None,
            })

    # 2. Spectra: new_observation vs revised_observation
    prev_spec_by_obs: Dict[str, Dict[str, Any]] = {}
    prev_spec_by_exp: Dict[str, List[Dict[str, Any]]] = {}
    for s in prev.get("spectra") or []:
        if not isinstance(s, dict):
            continue
        exp_id, red_id, obs_id = compute_spectrum_ids(event_name, s)
        s_norm = {**s, "exposure_id": s.get("exposure_id") or exp_id, "reduction_id": s.get("reduction_id") or red_id, "observation_id": s.get("observation_id") or obs_id}
        prev_spec_by_obs[s_norm["observation_id"]] = s_norm
        prev_spec_by_exp.setdefault(s_norm["exposure_id"], []).append(s_norm)

    seen_new_spec: set[str] = set()
    for s in new_obj.get("spectra") or []:
        if not isinstance(s, dict):
            continue
        exp_id, red_id, obs_id = compute_spectrum_ids(event_name, s)
        s_norm = {**s, "exposure_id": s.get("exposure_id") or exp_id, "reduction_id": s.get("reduction_id") or red_id, "observation_id": s.get("observation_id") or obs_id}
        oid = s_norm["observation_id"]
        if oid in prev_spec_by_obs or oid in seen_new_spec:
            continue
        seen_new_spec.add(oid)
        eid = s_norm["exposure_id"]
        prior_same_exp = prev_spec_by_exp.get(eid) or []
        if prior_same_exp:
            changes.append({
                "change_type": "revised_observation",
                "entity_kind": "spectrum",
                "field": "spectra",
                "event": event_name,
                "observation_id": oid,
                "exposure_id": eid,
                "reduction_id": s_norm["reduction_id"],
                "previous_value": _compact_spec_value(prior_same_exp[-1]),
                "new_value": _compact_spec_value(s_norm),
                "source": str(s_norm.get("source") or ""),
                "observed_at": s_norm.get("observed_at") or mjd_to_iso_utc(s_norm.get("time"), s_norm.get("u_time")),
                "published_at": s_norm.get("published_at") or _extract_explicit_published_at(s_norm),
                "ingested_at": now_iso,
                "conflict": False,
                "conflict_kind": None,
            })
        else:
            changes.append({
                "change_type": "new_observation",
                "entity_kind": "spectrum",
                "field": "spectra",
                "event": event_name,
                "observation_id": oid,
                "exposure_id": eid,
                "reduction_id": s_norm["reduction_id"],
                "previous_value": None,
                "new_value": _compact_spec_value(s_norm),
                "source": str(s_norm.get("source") or ""),
                "observed_at": s_norm.get("observed_at") or mjd_to_iso_utc(s_norm.get("time"), s_norm.get("u_time")),
                "published_at": s_norm.get("published_at") or _extract_explicit_published_at(s_norm),
                "ingested_at": now_iso,
                "conflict": False,
                "conflict_kind": None,
            })

    # 3. Assertions (claimedtype, redshift, ra, dec, host, discoverdate, discoverer, alias)
    for field in ASSERTION_FIELDS:
        prev_list = _normalize_assertions(prev.get(field))
        new_list = _normalize_assertions(new_obj.get(field))
        prev_keys = {(a["value"].lower(), a["source"]) for a in prev_list}
        for item in new_list:
            key = (item["value"].lower(), item["source"])
            if key in prev_keys:
                continue
            prev_keys.add(key)
            conflict, conflict_kind = _detect_assertion_conflict(field, prev_list, item)
            prev_val = [
                {"value": a["value"], "source": a["source"]}
                for a in prev_list
            ] if prev_list else None
            assertion_id = _short_hash((event_name.upper(), field, item["value"], item["source"]), "asr")
            changes.append({
                "change_type": "revised_interpretation",
                "entity_kind": "assertion",
                "field": field,
                "event": event_name,
                "observation_id": assertion_id,
                "exposure_id": None,
                "reduction_id": None,
                "previous_value": prev_val,
                "new_value": {"value": item["value"], "source": item["source"]},
                "source": item["source"],
                "observed_at": None,
                "published_at": item.get("published_at"),
                "ingested_at": now_iso,
                "conflict": conflict,
                "conflict_kind": conflict_kind,
            })
            prev_list.append(item)

    return changes


def _canonical_event_sha256(event_envelope: Dict[str, Any]) -> str:
    """Stable SHA-256 of an event envelope excluding internal ledger commit stamps."""
    cleaned = copy.deepcopy(event_envelope)
    for v in cleaned.values():
        if isinstance(v, dict):
            v.pop("_ledger_revision", None)
            v.pop("_event_sha256", None)
    return hashlib.sha256(
        json.dumps(cleaned, sort_keys=True, separators=(",", ":")).encode("utf-8")
    ).hexdigest()


def index_path(base_dir: Optional[Path] = None) -> Path:
    return ledger_path(base_dir).with_suffix(".sqlite3")


_INDEX_SCHEMA_VERSION = "2"
_SYNC_FLUSH_BATCH = 5000
_SYNC_COMMIT_LINES = 25000
_SUBPROCESS_COMMIT_LINES = 10000
_BULK_BACKFILL_BYTES = 5_000_000


def _allow_inline_bulk() -> bool:
    """Whether bulk SQLite backfill (>= 5 MB) may run inline in this process.

    ``serve/server.py`` sets ``SNE_LEDGER_INLINE_BULK=0`` so a multi-million-line
    backfill NEVER runs inside the HTTP server's Python GIL; instead it is
    offloaded to an isolated ``nice 19`` subprocess writing to a ``.building``
    file and atomically swapped on completion.
    """
    val = (os.environ.get("SNE_LEDGER_INLINE_BULK") or "1").strip().lower()
    return val not in ("0", "false", "no", "off")


def _index_needs_bulk_backfill(lp: Path) -> bool:
    """O(1) check for whether ``lp`` requires a bulk (>= 5 MB) SQLite backfill."""
    if not lp.is_file():
        return False
    try:
        st = os.stat(lp)
    except OSError:
        return False
    cur_inode = int(st.st_ino)
    cur_size = int(st.st_size)
    if cur_size < _BULK_BACKFILL_BYTES:
        return False

    db_path = lp.with_suffix(".sqlite3")
    if not db_path.is_file():
        return True
    conn: Optional[sqlite3.Connection] = None
    try:
        conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=0.5)
        meta = {k: v for k, v in conn.execute("SELECT key, value FROM meta")}
    except Exception:
        return True
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass

    stored_ver = meta.get("schema_version", "")
    try:
        stored_inode = int(meta.get("jsonl_inode", "0") or 0)
        stored_offset = int(meta.get("jsonl_offset", "0") or 0)
    except ValueError:
        return True
    if stored_ver != _INDEX_SCHEMA_VERSION or stored_inode != cur_inode or cur_size < stored_offset:
        return True
    return (cur_size - stored_offset) >= _BULK_BACKFILL_BYTES


def _should_defer_bulk_backfill(lp: Path) -> bool:
    return (not _allow_inline_bulk()) and _index_needs_bulk_backfill(lp)


def _launch_index_builder(lp: Path) -> bool:
    """Ensure a single low-priority background subprocess is building the SQLite index."""
    key = str(lp.resolve())
    with _BUILDER_PROC_LOCK:
        existing = _BUILDER_PROCS.get(key)
        if existing is not None and existing.poll() is None:
            return True
        repo_root = str(Path(__file__).resolve().parent.parent)
        env = dict(os.environ)
        env["SNE_LEDGER_INLINE_BULK"] = "1"
        env["PYTHONUNBUFFERED"] = "1"
        try:
            proc = subprocess.Popen(
                [sys.executable, "-m", "ingest.event_ledger", "--build-index", key],
                cwd=repo_root,
                env=env,
                stdout=subprocess.DEVNULL,
                stderr=None,
            )
            _BUILDER_PROCS[key] = proc
            return True
        except Exception as exc:
            print(f"[event_ledger] failed to launch index builder subprocess: {exc}", flush=True)
            return False


def warm_ledger_index_async(base_dir: Optional[Path] = None) -> Dict[str, Any]:
    """Startup hook: never block or hog the HTTP server's GIL on a bulk backfill."""
    lp = ledger_path(base_dir)
    if not lp.is_file():
        return {"status": "empty", "indexing": False}
    if _should_defer_bulk_backfill(lp):
        launched = _launch_index_builder(lp)
        return {"status": "indexing", "indexing": True, "subprocess_launched": launched}
    rec = reconcile_ledger(base_dir=base_dir)
    return {"status": "ready", "indexing": False, **rec}


def _tail_scan_seq_and_rev(lp: Path) -> Tuple[int, int]:
    """O(1) tail scan of ``event_changes.jsonl`` for (max_seq, max_rev) while index builds.

    Caller holds ``_LOCK``. Never reads the whole file and never triggers a SQLite backfill.
    """
    if not lp.is_file():
        return 0, 0
    st = os.stat(lp)
    cur_inode = int(st.st_ino)
    cur_size = int(st.st_size)
    key = str(lp)
    cached = _TAIL_SEQ_REV.get(key)
    if cached is not None and cached[0] == cur_inode and cached[1] == cur_size:
        return cached[2], cached[3]

    max_seq = 0
    max_rev = 0
    window = 262_144  # 256 KB tail is plenty for normal appends
    with open(lp, "rb") as f:
        while True:
            start = max(0, cur_size - window)
            f.seek(start)
            if start > 0:
                f.readline()  # discard partial first line
            for raw in f:
                line = raw.decode("utf-8", errors="replace").strip()
                if not line:
                    continue
                try:
                    rec = json.loads(line)
                except Exception:
                    continue
                if not isinstance(rec, dict):
                    continue
                seq = rec.get("seq")
                if isinstance(seq, int) and seq > max_seq:
                    max_seq = seq
                rev = rec.get("ledger_revision")
                if isinstance(rev, int) and rev > max_rev:
                    max_rev = rev
            if max_seq > 0 or max_rev > 0 or start == 0:
                break
            window *= 4

    _TAIL_SEQ_REV[key] = (cur_inode, cur_size, max_seq, max_rev)
    return max_seq, max_rev


def _update_tail_seq_rev_cache(lp: Path, max_seq: int, max_rev: int) -> None:
    try:
        st = os.stat(lp)
        _TAIL_SEQ_REV[str(lp)] = (int(st.st_ino), int(st.st_size), max_seq, max_rev)
    except OSError:
        pass


def _indexing_response(extra: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "status": "indexing",
        "indexing": True,
        "message": "Event ledger SQLite index is warming in a background process; retry shortly.",
        "retry_after_seconds": 10,
        **extra,
    }


def _unlink_sqlite_files(db_path: Path) -> None:
    for suffix in ("", "-wal", "-shm"):
        p = Path(str(db_path) + suffix)
        try:
            if p.exists():
                p.unlink()
        except OSError:
            pass


def _create_secondary_indexes(conn: sqlite3.Connection) -> None:
    conn.executescript(
        """
        CREATE INDEX IF NOT EXISTS idx_changes_event_seq
            ON changes(event_upper, seq);
        CREATE INDEX IF NOT EXISTS idx_changes_reclass
            ON changes(seq)
            WHERE field = 'claimedtype' AND change_type = 'revised_interpretation';
        CREATE INDEX IF NOT EXISTS idx_changes_conflict
            ON changes(seq)
            WHERE conflict = 1;
        CREATE INDEX IF NOT EXISTS idx_pending_changes_rev
            ON pending_changes(ledger_revision);
        """
    )


def _drop_secondary_indexes(conn: sqlite3.Connection) -> None:
    conn.executescript(
        """
        DROP INDEX IF EXISTS idx_changes_event_seq;
        DROP INDEX IF EXISTS idx_changes_reclass;
        DROP INDEX IF EXISTS idx_changes_conflict;
        DROP INDEX IF EXISTS idx_changes_type_seq;
        DROP INDEX IF EXISTS idx_changes_ingested_seq;
        """
    )


def _open_index_db(db_path: Path, *, create_indexes: bool = True) -> sqlite3.Connection:
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(db_path), timeout=30.0)
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA synchronous=NORMAL")
    conn.execute("PRAGMA cache_size=-4000")
    conn.execute("PRAGMA temp_store=FILE")
    conn.execute("PRAGMA wal_autocheckpoint=1000")
    conn.executescript(
        """
        CREATE TABLE IF NOT EXISTS meta (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS changes (
            seq INTEGER PRIMARY KEY,
            ledger_revision INTEGER NOT NULL,
            event_upper TEXT NOT NULL,
            change_type TEXT NOT NULL,
            field TEXT NOT NULL,
            ingested_at TEXT NOT NULL,
            conflict INTEGER NOT NULL,
            conflict_kind TEXT,
            has_previous INTEGER NOT NULL,
            line_offset INTEGER NOT NULL,
            line_len INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS pending_revs (
            ledger_revision INTEGER PRIMARY KEY,
            event TEXT NOT NULL,
            event_path TEXT NOT NULL,
            event_sha256 TEXT NOT NULL,
            count INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS pending_changes (
            seq INTEGER PRIMARY KEY,
            ledger_revision INTEGER NOT NULL,
            event_upper TEXT NOT NULL,
            change_type TEXT NOT NULL,
            field TEXT NOT NULL,
            ingested_at TEXT NOT NULL,
            conflict INTEGER NOT NULL,
            conflict_kind TEXT,
            has_previous INTEGER NOT NULL,
            line_offset INTEGER NOT NULL,
            line_len INTEGER NOT NULL
        );
        """
    )
    if create_indexes:
        _create_secondary_indexes(conn)
    return conn


def _get_meta(conn: sqlite3.Connection) -> Dict[str, str]:
    return {k: v for k, v in conn.execute("SELECT key, value FROM meta")}


def _set_meta(conn: sqlite3.Connection, mapping: Dict[str, Any]) -> None:
    conn.executemany(
        "INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)",
        [(k, str(v)) for k, v in mapping.items()],
    )


def _rec_to_change_row(
    rec: Dict[str, Any], line_offset: int, line_len: int
) -> Optional[Tuple[Any, ...]]:
    seq = rec.get("seq")
    rev = rec.get("ledger_revision")
    if not isinstance(seq, int) or not isinstance(rev, int):
        return None
    ck = rec.get("conflict_kind")
    return (
        seq,
        rev,
        str(rec.get("event") or "").strip().upper(),
        str(rec.get("change_type") or "").strip().lower(),
        str(rec.get("field") or "").strip(),
        str(rec.get("ingested_at") or ""),
        1 if rec.get("conflict") is True else 0,
        str(ck).strip().lower() if ck else None,
        1 if bool(rec.get("previous_value")) else 0,
        line_offset,
        line_len,
    )


def _read_clean_records_at_offsets(
    lp: Path, offset_lens: Sequence[Tuple[int, int]]
) -> List[Dict[str, Any]]:
    """Hydrate only the requested rows directly from canonical ``event_changes.jsonl``."""
    if not offset_lens or not lp.is_file():
        return []
    out: List[Dict[str, Any]] = []
    with open(lp, "rb") as f:
        for line_offset, line_len in offset_lens:
            f.seek(int(line_offset))
            raw = f.read(int(line_len))
            try:
                rec = json.loads(raw.decode("utf-8", errors="replace"))
            except Exception:
                continue
            if isinstance(rec, dict):
                rec.pop("record_type", None)
                rec.pop("status", None)
                rec.pop("event_path", None)
                out.append(rec)
    return out


def _sync_index_locked(
    lp: Path,
    *,
    db_path_override: Optional[Path] = None,
    commit_lines: int = _SYNC_COMMIT_LINES,
    bulk_pause_s: float = 0.002,
) -> Tuple[sqlite3.Connection, int, int]:
    """Incrementally sync lean offset SQLite index from canonical ``event_changes.jsonl``.

    Stores only lightweight metadata + ``(line_offset, line_len)`` byte pointers into
    ``event_changes.jsonl`` (never duplicates JSON payloads, never modifies JSONL).
    Caps SQLite cache at 4 MB and builds secondary indexes after bulk backfill.
    Caller must hold ``_LOCK`` (or own ``db_path_override`` exclusively in a subprocess).
    """
    db_path = db_path_override or lp.with_suffix(".sqlite3")
    for attempt in range(2):
        conn: Optional[sqlite3.Connection] = None
        try:
            conn = _open_index_db(db_path, create_indexes=False)
            meta = _get_meta(conn)

            if not lp.is_file():
                if meta.get("jsonl_offset", "0") != "0" or meta.get("schema_version") != _INDEX_SCHEMA_VERSION:
                    conn.close()
                    _unlink_sqlite_files(db_path)
                    conn = _open_index_db(db_path, create_indexes=True)
                    _set_meta(conn, {
                        "schema_version": _INDEX_SCHEMA_VERSION,
                        "jsonl_inode": "0",
                        "jsonl_offset": "0",
                        "max_seq": "0",
                        "max_rev": "0",
                    })
                    conn.commit()
                else:
                    _create_secondary_indexes(conn)
                return conn, 0, 0

            st = os.stat(lp)
            cur_inode = int(st.st_ino)
            cur_size = int(st.st_size)

            stored_ver = meta.get("schema_version", "")
            stored_inode = int(meta.get("jsonl_inode", "0") or 0)
            stored_offset = int(meta.get("jsonl_offset", "0") or 0)
            max_seq = int(meta.get("max_seq", "0") or 0)
            max_rev = int(meta.get("max_rev", "0") or 0)

            need_rebuild = (
                stored_ver != _INDEX_SCHEMA_VERSION
                or stored_inode != cur_inode
                or cur_size < stored_offset
            )
            if need_rebuild:
                # Recreate DB file from scratch so v1->v2 schema upgrade drops old space cleanly
                conn.close()
                _unlink_sqlite_files(db_path)
                conn = _open_index_db(db_path, create_indexes=False)
                stored_offset = 0
                max_seq = 0
                max_rev = 0
                _set_meta(conn, {
                    "schema_version": _INDEX_SCHEMA_VERSION,
                    "jsonl_inode": cur_inode,
                    "jsonl_offset": 0,
                    "max_seq": 0,
                    "max_rev": 0,
                })
                conn.commit()

            if cur_size == stored_offset:
                _create_secondary_indexes(conn)
                return conn, max_seq, max_rev

            is_bulk = (cur_size - stored_offset) >= _BULK_BACKFILL_BYTES
            if is_bulk:
                _drop_secondary_indexes(conn)
            else:
                _create_secondary_indexes(conn)

            flushed_pending_revs: set[int] = {
                int(r[0]) for r in conn.execute("SELECT ledger_revision FROM pending_revs")
            }
            in_flight_rows: Dict[int, List[Tuple[Any, ...]]] = {}
            in_flight_meta: Dict[int, Dict[str, Any]] = {}
            in_flight_count = 0

            def _flush_in_flight_to_pending() -> None:
                nonlocal in_flight_count
                if not in_flight_rows:
                    return
                all_rows: List[Tuple[Any, ...]] = []
                for rev_id, rows in in_flight_rows.items():
                    all_rows.extend(rows)
                    flushed_pending_revs.add(rev_id)
                if all_rows:
                    conn.executemany(
                        """
                        INSERT OR REPLACE INTO pending_changes (
                            seq, ledger_revision, event_upper, change_type, field,
                            ingested_at, conflict, conflict_kind, has_previous,
                            line_offset, line_len
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        all_rows,
                    )
                for rev_id, info in in_flight_meta.items():
                    conn.execute(
                        """
                        INSERT INTO pending_revs (ledger_revision, event, event_path, event_sha256, count)
                        VALUES (?, ?, ?, ?, ?)
                        ON CONFLICT(ledger_revision) DO UPDATE SET
                            count = pending_revs.count + excluded.count
                        """,
                        (rev_id, info["event"], info["event_path"], info["event_sha256"], info["count"]),
                    )
                in_flight_rows.clear()
                in_flight_meta.clear()
                in_flight_count = 0

            lines_since_commit = 0
            offset = stored_offset
            with open(lp, "rb") as f:
                if stored_offset > 0:
                    f.seek(stored_offset)
                while True:
                    line_offset = f.tell()
                    raw = f.readline()
                    if not raw:
                        break
                    # Guard against trailing partial line from an interrupted write
                    if not raw.endswith(b"\n"):
                        try:
                            json.loads(raw.decode("utf-8", errors="replace"))
                        except Exception:
                            break
                    line_len = len(raw)
                    offset = line_offset + line_len
                    line = raw.decode("utf-8", errors="replace").strip()
                    if not line:
                        continue
                    try:
                        rec = json.loads(line)
                    except Exception:
                        continue
                    if not isinstance(rec, dict):
                        continue

                    seq = rec.get("seq")
                    if isinstance(seq, int) and seq > max_seq:
                        max_seq = seq
                    rev = rec.get("ledger_revision")
                    if isinstance(rev, int) and rev > max_rev:
                        max_rev = rev

                    rtype = rec.get("record_type")
                    if rtype == "change" and isinstance(rev, int):
                        row = _rec_to_change_row(rec, line_offset, line_len)
                        if row is not None:
                            in_flight_rows.setdefault(rev, []).append(row)
                            info = in_flight_meta.setdefault(
                                rev,
                                {
                                    "event": str(rec.get("event") or ""),
                                    "event_path": str(rec.get("event_path") or ""),
                                    "event_sha256": str(rec.get("event_sha256") or ""),
                                    "count": 0,
                                },
                            )
                            info["count"] += 1
                            in_flight_count += 1
                            if in_flight_count >= _SYNC_FLUSH_BATCH:
                                _flush_in_flight_to_pending()
                    elif rtype == "commit" and isinstance(rev, int):
                        direct_rows = in_flight_rows.pop(rev, None)
                        in_flight_meta.pop(rev, None)
                        if direct_rows:
                            in_flight_count -= len(direct_rows)
                            conn.executemany(
                                """
                                INSERT OR REPLACE INTO changes (
                                    seq, ledger_revision, event_upper, change_type, field,
                                    ingested_at, conflict, conflict_kind, has_previous,
                                    line_offset, line_len
                                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                                """,
                                direct_rows,
                            )
                        if rev in flushed_pending_revs:
                            conn.execute(
                                """
                                INSERT OR REPLACE INTO changes (
                                    seq, ledger_revision, event_upper, change_type, field,
                                    ingested_at, conflict, conflict_kind, has_previous,
                                    line_offset, line_len
                                )
                                SELECT
                                    seq, ledger_revision, event_upper, change_type, field,
                                    ingested_at, conflict, conflict_kind, has_previous,
                                    line_offset, line_len
                                FROM pending_changes
                                WHERE ledger_revision = ?
                                """,
                                (rev,),
                            )
                            conn.execute("DELETE FROM pending_changes WHERE ledger_revision = ?", (rev,))
                            conn.execute("DELETE FROM pending_revs WHERE ledger_revision = ?", (rev,))
                            flushed_pending_revs.discard(rev)
                    elif rtype == "rolled_back" and isinstance(rev, int):
                        dropped = in_flight_rows.pop(rev, None)
                        in_flight_meta.pop(rev, None)
                        if dropped:
                            in_flight_count -= len(dropped)
                        if rev in flushed_pending_revs:
                            conn.execute("DELETE FROM pending_changes WHERE ledger_revision = ?", (rev,))
                            conn.execute("DELETE FROM pending_revs WHERE ledger_revision = ?", (rev,))
                            flushed_pending_revs.discard(rev)

                    lines_since_commit += 1
                    if lines_since_commit >= commit_lines:
                        _flush_in_flight_to_pending()
                        _set_meta(conn, {
                            "schema_version": _INDEX_SCHEMA_VERSION,
                            "jsonl_inode": cur_inode,
                            "jsonl_offset": offset,
                            "max_seq": max_seq,
                            "max_rev": max_rev,
                        })
                        conn.commit()
                        if is_bulk:
                            conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
                            if bulk_pause_s > 0:
                                time.sleep(bulk_pause_s)
                        lines_since_commit = 0

            _flush_in_flight_to_pending()
            _set_meta(conn, {
                "schema_version": _INDEX_SCHEMA_VERSION,
                "jsonl_inode": cur_inode,
                "jsonl_offset": offset,
                "max_seq": max_seq,
                "max_rev": max_rev,
            })
            conn.commit()
            if is_bulk:
                _create_secondary_indexes(conn)
                conn.commit()
                conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
            return conn, max_seq, max_rev
        except sqlite3.DatabaseError:
            if conn is not None:
                try:
                    conn.close()
                except Exception:
                    pass
            if attempt == 0:
                _unlink_sqlite_files(db_path)
                continue
            raise
    raise RuntimeError("Failed to initialize event ledger SQLite index")


def _scan_seq_and_rev(lp: Path) -> Tuple[int, int]:
    """Return highest seq and ledger_revision using incremental SQLite index."""
    conn, max_seq, max_rev = _sync_index_locked(lp)
    conn.close()
    return max_seq, max_rev


def _append_jsonl_lines(lp: Path, records: Sequence[Dict[str, Any]]) -> None:
    lp.parent.mkdir(parents=True, exist_ok=True)
    with open(lp, "a", encoding="utf-8") as f:
        for rec in records:
            f.write(json.dumps(rec, separators=(",", ":")) + "\n")
        f.flush()
        os.fsync(f.fileno())


def commit_event_with_ledger(
    file_path: Path,
    event_envelope: Dict[str, Any],
    *,
    previous_envelope: Optional[Dict[str, Any]] = None,
    skip_if_unchanged: bool = True,
    base_dir: Optional[Path] = None,
    _fail_after_intent_for_test: bool = False,
) -> Dict[str, Any]:
    """Crash-recoverable 2-phase publication:
      1. Append ``pending`` observation/assertion records to ``event_changes.jsonl`` (fsynced).
      2. Atomically replace ``file_path`` with stamped ``_ledger_revision`` + ``_event_sha256``.
      3. Append ``commit`` marker for ``ledger_revision`` (fsynced).

    If a crash occurs between steps 1 and 3, ``reconcile_ledger()`` inspects
    ``file_path`` and either commits or rolls back the pending revision.
    """
    if not isinstance(event_envelope, dict) or len(event_envelope) != 1:
        raise ValueError("event_envelope must be a single-key {event_name: event_obj} dict")

    event_name = next(iter(event_envelope.keys()))
    new_obj = event_envelope[event_name]
    if not isinstance(new_obj, dict):
        raise ValueError("event_obj must be a dict")

    # Load previous event JSON from disk if not passed
    prev_env = previous_envelope
    if prev_env is None and file_path.is_file():
        try:
            loaded = json.loads(file_path.read_text(encoding="utf-8", errors="replace"))
            if isinstance(loaded, dict):
                prev_env = loaded
        except Exception:
            prev_env = None

    prev_obj: Optional[Dict[str, Any]] = None
    if isinstance(prev_env, dict):
        if event_name in prev_env and isinstance(prev_env[event_name], dict):
            prev_obj = prev_env[event_name]
        elif len(prev_env) == 1:
            only_val = next(iter(prev_env.values()))
            if isinstance(only_val, dict):
                prev_obj = only_val

    ingested_at = _utc_now_iso()
    stamped_env = copy.deepcopy(event_envelope)
    stamped_obj = stamped_env[event_name]
    stamp_observation_metadata(event_name, stamped_obj, ingested_at=ingested_at)

    changes = diff_event_observations_and_assertions(
        event_name, prev_obj, stamped_obj, ingested_at=ingested_at
    )
    event_sha = _canonical_event_sha256(stamped_env)

    if skip_if_unchanged and not changes and file_path.is_file():
        try:
            if prev_env is not None and _canonical_event_sha256(prev_env) == event_sha:
                return {"written": False, "ledger_revision": None, "changes_recorded": 0}
        except Exception:
            pass

    lp = ledger_path(base_dir)
    with _LOCK:
        defer_index = _should_defer_bulk_backfill(lp)
        if defer_index:
            _launch_index_builder(lp)
            max_seq, max_rev = _tail_scan_seq_and_rev(lp)
        else:
            max_seq, max_rev = _scan_seq_and_rev(lp)
        rev = max_rev + 1
        stamped_obj["_ledger_revision"] = rev
        stamped_obj["_event_sha256"] = event_sha

        pending_records: List[Dict[str, Any]] = []
        seq = max_seq
        for ch in changes:
            seq += 1
            pending_records.append({
                "record_type": "change",
                "status": "pending",
                "seq": seq,
                "ledger_revision": rev,
                "event_path": str(file_path),
                "event_sha256": event_sha,
                **ch,
            })

        # Step 1: Write durable intent records before mutating the event JSON
        if pending_records:
            _append_jsonl_lines(lp, pending_records)

        if _fail_after_intent_for_test:
            raise RuntimeError("Simulated crash after ledger intent write before atomic JSON replace")

        # Step 2: Atomic event JSON replace
        file_path.parent.mkdir(parents=True, exist_ok=True)
        payload = json.dumps(stamped_env, indent=2)
        tmp_path = file_path.with_name(f".{file_path.name}.tmp.{os.getpid()}.{threading.get_ident()}")
        try:
            tmp_path.write_text(payload, encoding="utf-8")
            os.replace(tmp_path, file_path)
        except Exception:
            if tmp_path.exists():
                try:
                    tmp_path.unlink()
                except Exception:
                    pass
            # Roll back intent so readers never see ghost history
            if pending_records:
                _append_jsonl_lines(lp, [{
                    "record_type": "rolled_back",
                    "ledger_revision": rev,
                    "event": event_name,
                    "event_sha256": event_sha,
                    "reason": "event_json_write_failed",
                    "reconciled_at": _utc_now_iso(),
                }])
                _update_tail_seq_rev_cache(lp, seq, rev)
                if not defer_index:
                    conn, _, _ = _sync_index_locked(lp)
                    conn.close()
            raise

        # Step 3: Append durable commit marker & incrementally advance SQLite index
        if pending_records:
            _append_jsonl_lines(lp, [{
                "record_type": "commit",
                "ledger_revision": rev,
                "event": event_name,
                "event_sha256": event_sha,
                "changes_count": len(pending_records),
                "committed_at": _utc_now_iso(),
            }])
            _update_tail_seq_rev_cache(lp, seq, rev)
            if not defer_index:
                conn, _, _ = _sync_index_locked(lp)
                conn.close()

    return {
        "written": True,
        "ledger_revision": rev if pending_records else None,
        "changes_recorded": len(pending_records),
        "latest_seq": seq,
    }


def _reconcile_locked(lp: Path) -> Tuple[sqlite3.Connection, Dict[str, int]]:
    """Sync index and reconcile any dangling pending revisions. Caller holds ``_LOCK``."""
    conn, _, _ = _sync_index_locked(lp)
    dangling_rows = conn.execute(
        "SELECT ledger_revision, event, event_path, event_sha256, count "
        "FROM pending_revs ORDER BY ledger_revision ASC"
    ).fetchall()
    if not dangling_rows:
        return conn, {"committed": 0, "rolled_back": 0}

    to_append: List[Dict[str, Any]] = []
    committed = 0
    rolled_back = 0
    for rev, event_name, event_path, event_sha256, count in dangling_rows:
        ep = Path(event_path) if event_path else None
        on_disk_matches = False
        if ep and ep.is_file():
            try:
                disk_doc = json.loads(ep.read_text(encoding="utf-8", errors="replace"))
                ev_obj = next(iter(disk_doc.values())) if isinstance(disk_doc, dict) and disk_doc else {}
                if isinstance(ev_obj, dict):
                    disk_rev = ev_obj.get("_ledger_revision")
                    disk_sha = ev_obj.get("_event_sha256")
                    if (isinstance(disk_rev, int) and disk_rev >= rev) or (
                        disk_sha and disk_sha == event_sha256
                    ):
                        on_disk_matches = True
            except Exception:
                on_disk_matches = False

        if on_disk_matches:
            to_append.append({
                "record_type": "commit",
                "ledger_revision": rev,
                "event": event_name,
                "event_sha256": event_sha256,
                "changes_count": count,
                "committed_at": _utc_now_iso(),
                "reconciled": True,
            })
            committed += 1
        else:
            to_append.append({
                "record_type": "rolled_back",
                "ledger_revision": rev,
                "event": event_name,
                "event_sha256": event_sha256,
                "reason": "crash_before_event_json_replace",
                "reconciled_at": _utc_now_iso(),
            })
            rolled_back += 1

    if to_append:
        conn.close()
        _append_jsonl_lines(lp, to_append)
        conn, _, _ = _sync_index_locked(lp)
    return conn, {"committed": committed, "rolled_back": rolled_back}


def reconcile_ledger(base_dir: Optional[Path] = None) -> Dict[str, Any]:
    """Reconcile any dangling ``pending`` ledger revisions after a crash.

    For every revision that has ``pending`` change records without a matching
    ``commit`` or ``rolled_back`` marker:
      - If the target event JSON on disk has ``_ledger_revision >= rev`` or
        matching ``_event_sha256``, the atomic JSON write succeeded -> emit ``commit``.
      - Otherwise, the crash happened before the JSON replace -> emit ``rolled_back``.
    """
    lp = ledger_path(base_dir)
    if not lp.is_file():
        return {"committed": 0, "rolled_back": 0}
    if _should_defer_bulk_backfill(lp):
        _launch_index_builder(lp)
        return {"committed": 0, "rolled_back": 0, "indexing": True}

    with _LOCK:
        conn, res = _reconcile_locked(lp)
        conn.close()
        return res


def _latest_committed_seq(conn: sqlite3.Connection) -> int:
    row = conn.execute("SELECT COALESCE(MAX(seq), 0) FROM changes").fetchone()
    return int(row[0]) if row and row[0] is not None else 0


# ---------------------------------------------------------------------------
# Read-Only Agent Query API (5 core tools) — O(log N) indexed SQLite queries
# ---------------------------------------------------------------------------

def get_recent_changes(
    limit: int = 50,
    change_type: Optional[str] = None,
    event: Optional[str] = None,
    base_dir: Optional[Path] = None,
) -> Dict[str, Any]:
    """Return the most recent committed observation/assertion changes."""
    lp = ledger_path(base_dir)
    ct = (change_type or "").strip().lower()
    ev = (event or "").strip().upper()
    capped = max(1, min(int(limit or 50), 250))

    if not lp.is_file():
        return {
            "status": "success",
            "latest_cursor": 0,
            "total_matching": 0,
            "returned_count": 0,
            "changes": [],
        }
    if _should_defer_bulk_backfill(lp):
        _launch_index_builder(lp)
        return _indexing_response({
            "latest_cursor": 0,
            "total_matching": 0,
            "returned_count": 0,
            "changes": [],
        })

    with _LOCK:
        conn, _ = _reconcile_locked(lp)
        try:
            latest_cursor = _latest_committed_seq(conn)
            clauses: List[str] = []
            params: List[Any] = []
            if ct:
                clauses.append("change_type = ?")
                params.append(ct)
            if ev:
                clauses.append("event_upper = ?")
                params.append(ev)
            where = ("WHERE " + " AND ".join(clauses)) if clauses else ""
            total_matching = int(conn.execute(f"SELECT COUNT(*) FROM changes {where}", params).fetchone()[0])
            rows = conn.execute(
                f"SELECT line_offset, line_len FROM changes {where} ORDER BY seq DESC LIMIT ?",
                [*params, capped],
            ).fetchall()
        finally:
            conn.close()

    recent = _read_clean_records_at_offsets(lp, rows)
    return {
        "status": "success",
        "latest_cursor": latest_cursor,
        "total_matching": total_matching,
        "returned_count": len(recent),
        "changes": recent,
    }


def get_event_history(
    name: str,
    limit: int = 100,
    change_type: Optional[str] = None,
    base_dir: Optional[Path] = None,
) -> Dict[str, Any]:
    """Return chronological observation and interpretation evolution for one supernova."""
    target = (name or "").strip().upper()
    if not target:
        return {"error": "Missing required 'name' parameter."}
    lp = ledger_path(base_dir)
    ct = (change_type or "").strip().lower()
    capped = max(1, min(int(limit or 100), 500))

    if not lp.is_file():
        return {
            "status": "success",
            "event": target,
            "total_changes": 0,
            "returned_count": 0,
            "history": [],
        }
    if _should_defer_bulk_backfill(lp):
        _launch_index_builder(lp)
        return _indexing_response({
            "event": target,
            "total_changes": 0,
            "returned_count": 0,
            "history": [],
        })

    with _LOCK:
        conn, _ = _reconcile_locked(lp)
        try:
            clauses = ["event_upper = ?"]
            params: List[Any] = [target]
            if ct:
                clauses.append("change_type = ?")
                params.append(ct)
            where = "WHERE " + " AND ".join(clauses)
            total_changes = int(conn.execute(f"SELECT COUNT(*) FROM changes {where}", params).fetchone()[0])
            rows = conn.execute(
                f"SELECT line_offset, line_len FROM ("
                f"  SELECT seq, line_offset, line_len FROM changes {where} ORDER BY seq DESC LIMIT ?"
                f") ORDER BY seq ASC",
                [*params, capped],
            ).fetchall()
        finally:
            conn.close()

    page = _read_clean_records_at_offsets(lp, rows)
    return {
        "status": "success",
        "event": target,
        "total_changes": total_changes,
        "returned_count": len(page),
        "history": page,
    }


def _parse_cursor_filter(cursor: Any) -> Tuple[Optional[int], Optional[str]]:
    """Parse cursor as integer sequence number OR ISO-8601 UTC timestamp string."""
    if cursor is None:
        return 0, None
    if isinstance(cursor, int):
        return max(0, cursor), None
    raw = str(cursor).strip()
    if not raw:
        return 0, None
    try:
        return max(0, int(raw)), None
    except ValueError:
        # Treat as ISO-8601 timestamp string (lexicographically comparable in UTC)
        return None, raw


def get_reclassifications(
    limit: int = 50,
    since_cursor: Any = 0,
    since: Any = None,
    include_initial: bool = False,
    base_dir: Optional[Path] = None,
) -> Dict[str, Any]:
    """Return committed spectral/type reclassification events (claimedtype changes).

    By default returns true reclassifications where a prior classification existed
    (``previous_value`` is non-empty, e.g. ``II`` -> ``IIn``). Set
    ``include_initial=True`` to also include initial first-time classifications.
    """
    lp = ledger_path(base_dir)
    raw_cursor = since if since not in (None, "") else since_cursor
    seq_c, ts_c = _parse_cursor_filter(raw_cursor)
    capped = max(1, min(int(limit or 50), 250))

    if not lp.is_file():
        return {
            "status": "success",
            "latest_cursor": 0,
            "since_cursor": seq_c if seq_c is not None else ts_c,
            "total_reclassifications": 0,
            "returned_count": 0,
            "reclassifications": [],
        }
    if _should_defer_bulk_backfill(lp):
        _launch_index_builder(lp)
        return _indexing_response({
            "latest_cursor": 0,
            "since_cursor": seq_c if seq_c is not None else ts_c,
            "total_reclassifications": 0,
            "returned_count": 0,
            "reclassifications": [],
        })

    with _LOCK:
        conn, _ = _reconcile_locked(lp)
        try:
            latest_cursor = _latest_committed_seq(conn)
            clauses = ["change_type = 'revised_interpretation'", "field = 'claimedtype'"]
            params: List[Any] = []
            if seq_c is not None:
                clauses.append("seq > ?")
                params.append(seq_c)
            elif ts_c is not None:
                clauses.append("ingested_at > ?")
                params.append(ts_c)
            if not include_initial:
                clauses.append("has_previous = 1")
            where = "WHERE " + " AND ".join(clauses)
            total_reclass = int(conn.execute(f"SELECT COUNT(*) FROM changes {where}", params).fetchone()[0])
            rows = conn.execute(
                f"SELECT line_offset, line_len FROM changes {where} ORDER BY seq DESC LIMIT ?",
                [*params, capped],
            ).fetchall()
        finally:
            conn.close()

    recent = _read_clean_records_at_offsets(lp, rows)
    return {
        "status": "success",
        "latest_cursor": latest_cursor,
        "since_cursor": seq_c if seq_c is not None else ts_c,
        "total_reclassifications": total_reclass,
        "returned_count": len(recent),
        "reclassifications": recent,
    }


def get_changes_since(
    cursor: Any = 0,
    limit: int = 100,
    change_type: Optional[str] = None,
    event: Optional[str] = None,
    base_dir: Optional[Path] = None,
) -> Dict[str, Any]:
    """Incrementally synchronize committed changes after ``cursor`` (seq int or ISO-8601 UTC)."""
    lp = ledger_path(base_dir)
    seq_c, ts_c = _parse_cursor_filter(cursor)
    ct = (change_type or "").strip().lower()
    ev = (event or "").strip().upper()
    capped = max(1, min(int(limit or 100), 500))

    if not lp.is_file():
        return {
            "status": "success",
            "cursor": seq_c if seq_c is not None else ts_c,
            "next_cursor": seq_c if seq_c is not None else 0,
            "latest_cursor": 0,
            "has_more": False,
            "returned_count": 0,
            "changes": [],
        }
    if _should_defer_bulk_backfill(lp):
        _launch_index_builder(lp)
        return _indexing_response({
            "cursor": seq_c if seq_c is not None else ts_c,
            "next_cursor": seq_c if seq_c is not None else 0,
            "latest_cursor": 0,
            "has_more": False,
            "returned_count": 0,
            "changes": [],
        })

    with _LOCK:
        conn, _ = _reconcile_locked(lp)
        try:
            latest_cursor = _latest_committed_seq(conn)
            clauses: List[str] = []
            params: List[Any] = []
            if seq_c is not None:
                clauses.append("seq > ?")
                params.append(seq_c)
            elif ts_c is not None:
                clauses.append("ingested_at > ?")
                params.append(ts_c)
            if ct:
                clauses.append("change_type = ?")
                params.append(ct)
            if ev:
                clauses.append("event_upper = ?")
                params.append(ev)
            where = ("WHERE " + " AND ".join(clauses)) if clauses else ""
            rows = conn.execute(
                f"SELECT line_offset, line_len FROM changes {where} ORDER BY seq ASC LIMIT ?",
                [*params, capped + 1],
            ).fetchall()
        finally:
            conn.close()

    has_more = len(rows) > capped
    page = _read_clean_records_at_offsets(lp, rows[:capped])
    next_cursor = page[-1]["seq"] if page else (seq_c if seq_c is not None else latest_cursor)
    return {
        "status": "success",
        "cursor": seq_c if seq_c is not None else ts_c,
        "next_cursor": next_cursor,
        "latest_cursor": latest_cursor,
        "has_more": has_more,
        "returned_count": len(page),
        "changes": page,
    }


def get_conflicting_observations(
    limit: int = 50,
    event: Optional[str] = None,
    conflict_kind: Optional[str] = None,
    base_dir: Optional[Path] = None,
) -> Dict[str, Any]:
    """Return committed records flagged with competing assertions or observation discrepancies."""
    lp = ledger_path(base_dir)
    ev = (event or "").strip().upper()
    ck = (conflict_kind or "").strip().lower()
    capped = max(1, min(int(limit or 50), 250))

    if not lp.is_file():
        return {
            "status": "success",
            "latest_cursor": 0,
            "total_conflicts": 0,
            "returned_count": 0,
            "conflicts": [],
        }
    if _should_defer_bulk_backfill(lp):
        _launch_index_builder(lp)
        return _indexing_response({
            "latest_cursor": 0,
            "total_conflicts": 0,
            "returned_count": 0,
            "conflicts": [],
        })

    with _LOCK:
        conn, _ = _reconcile_locked(lp)
        try:
            latest_cursor = _latest_committed_seq(conn)
            clauses = ["conflict = 1"]
            params: List[Any] = []
            if ev:
                clauses.append("event_upper = ?")
                params.append(ev)
            if ck:
                clauses.append("conflict_kind = ?")
                params.append(ck)
            where = "WHERE " + " AND ".join(clauses)
            total_conflicts = int(conn.execute(f"SELECT COUNT(*) FROM changes {where}", params).fetchone()[0])
            rows = conn.execute(
                f"SELECT line_offset, line_len FROM changes {where} ORDER BY seq DESC LIMIT ?",
                [*params, capped],
            ).fetchall()
        finally:
            conn.close()

    recent = _read_clean_records_at_offsets(lp, rows)
    return {
        "status": "success",
        "latest_cursor": latest_cursor,
        "total_conflicts": total_conflicts,
        "returned_count": len(recent),
        "conflicts": recent,
    }


def build_index_cli(lp: Path) -> None:
    """Isolated low-priority subprocess builder for ``event_changes.sqlite3``.

    Reads ``event_changes.jsonl`` read-only, writes resumably to
    ``event_changes.sqlite3.building`` (never touching the live server's Python
    GIL or ``_LOCK``), compacts WAL into a single file, and atomically swaps it
    into ``event_changes.sqlite3``.
    """
    try:
        os.nice(19)
    except Exception:
        pass
    if not lp.is_file():
        return
    t0 = time.monotonic()
    db_path = lp.with_suffix(".sqlite3")
    building_path = lp.with_suffix(".sqlite3.building")
    print(
        f"[event_ledger] background builder starting for {lp} ({lp.stat().st_size / (1024 * 1024):.1f} MB)",
        file=sys.stderr,
        flush=True,
    )
    conn, max_seq, max_rev = _sync_index_locked(
        lp,
        db_path_override=building_path,
        commit_lines=_SUBPROCESS_COMMIT_LINES,
        bulk_pause_s=0.015,
    )
    try:
        total_rows = int(conn.execute("SELECT COUNT(*) FROM changes").fetchone()[0])
        conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        conn.execute("PRAGMA journal_mode=DELETE")
        conn.commit()
    finally:
        conn.close()
    for suffix in ("-wal", "-shm"):
        for p in (Path(str(building_path) + suffix), Path(str(db_path) + suffix)):
            try:
                if p.exists():
                    p.unlink()
            except OSError:
                pass
    os.replace(building_path, db_path)
    dt = time.monotonic() - t0
    sz_mb = db_path.stat().st_size / (1024 * 1024) if db_path.is_file() else 0.0
    print(
        f"[event_ledger] background index ready: {total_rows} rows (max_seq={max_seq}, max_rev={max_rev}) "
        f"in {dt:.1f}s ({sz_mb:.1f} MB)",
        file=sys.stderr,
        flush=True,
    )


if __name__ == "__main__":
    if len(sys.argv) >= 3 and sys.argv[1] == "--build-index":
        build_index_cli(Path(sys.argv[2]))
    else:
        build_index_cli(ledger_path())
