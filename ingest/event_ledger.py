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
import threading
from typing import Any, Dict, List, Optional, Sequence, Tuple

_LOCK = threading.Lock()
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


def _scan_seq_and_rev(lp: Path) -> Tuple[int, int]:
    """Scan ledger to determine highest seq and ledger_revision (crash-safe)."""
    max_seq = 0
    max_rev = 0
    if not lp.is_file():
        return 0, 0
    try:
        with open(lp, "r", encoding="utf-8", errors="replace") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    rec = json.loads(line)
                except Exception:
                    continue
                seq = rec.get("seq")
                if isinstance(seq, int) and seq > max_seq:
                    max_seq = seq
                rev = rec.get("ledger_revision")
                if isinstance(rev, int) and rev > max_rev:
                    max_rev = rev
    except OSError:
        pass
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
            raise

        # Step 3: Append durable commit marker
        if pending_records:
            _append_jsonl_lines(lp, [{
                "record_type": "commit",
                "ledger_revision": rev,
                "event": event_name,
                "event_sha256": event_sha,
                "changes_count": len(pending_records),
                "committed_at": _utc_now_iso(),
            }])

    return {
        "written": True,
        "ledger_revision": rev if pending_records else None,
        "changes_recorded": len(pending_records),
        "latest_seq": seq,
    }


def reconcile_ledger(base_dir: Optional[Path] = None) -> Dict[str, int]:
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

    with _LOCK:
        pending_revs: Dict[int, Dict[str, Any]] = {}
        finalized_revs: set[int] = set()
        with open(lp, "r", encoding="utf-8", errors="replace") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    rec = json.loads(line)
                except Exception:
                    continue
                rtype = rec.get("record_type")
                rev = rec.get("ledger_revision")
                if not isinstance(rev, int):
                    continue
                if rtype in ("commit", "rolled_back"):
                    finalized_revs.add(rev)
                elif rtype == "change":
                    pending_revs.setdefault(rev, {
                        "event": rec.get("event", ""),
                        "event_path": rec.get("event_path", ""),
                        "event_sha256": rec.get("event_sha256", ""),
                        "count": 0,
                    })
                    pending_revs[rev]["count"] += 1

        dangling = [rev for rev in sorted(pending_revs.keys()) if rev not in finalized_revs]
        if not dangling:
            return {"committed": 0, "rolled_back": 0}

        to_append: List[Dict[str, Any]] = []
        committed = 0
        rolled_back = 0
        for rev in dangling:
            info = pending_revs[rev]
            ep = Path(info["event_path"]) if info["event_path"] else None
            on_disk_matches = False
            if ep and ep.is_file():
                try:
                    disk_doc = json.loads(ep.read_text(encoding="utf-8", errors="replace"))
                    ev_obj = next(iter(disk_doc.values())) if isinstance(disk_doc, dict) and disk_doc else {}
                    if isinstance(ev_obj, dict):
                        disk_rev = ev_obj.get("_ledger_revision")
                        disk_sha = ev_obj.get("_event_sha256")
                        if (isinstance(disk_rev, int) and disk_rev >= rev) or (
                            disk_sha and disk_sha == info["event_sha256"]
                        ):
                            on_disk_matches = True
                except Exception:
                    on_disk_matches = False

            if on_disk_matches:
                to_append.append({
                    "record_type": "commit",
                    "ledger_revision": rev,
                    "event": info["event"],
                    "event_sha256": info["event_sha256"],
                    "changes_count": info["count"],
                    "committed_at": _utc_now_iso(),
                    "reconciled": True,
                })
                committed += 1
            else:
                to_append.append({
                    "record_type": "rolled_back",
                    "ledger_revision": rev,
                    "event": info["event"],
                    "event_sha256": info["event_sha256"],
                    "reason": "crash_before_event_json_replace",
                    "reconciled_at": _utc_now_iso(),
                })
                rolled_back += 1

        if to_append:
            _append_jsonl_lines(lp, to_append)
        return {"committed": committed, "rolled_back": rolled_back}


def _load_committed_changes(base_dir: Optional[Path] = None) -> List[Dict[str, Any]]:
    """Load only committed change records (reconciling any dangling revisions first)."""
    reconcile_ledger(base_dir=base_dir)
    lp = ledger_path(base_dir)
    if not lp.is_file():
        return []

    raw_changes: List[Dict[str, Any]] = []
    committed_revs: set[int] = set()
    with open(lp, "r", encoding="utf-8", errors="replace") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                rec = json.loads(line)
            except Exception:
                continue
            rtype = rec.get("record_type")
            rev = rec.get("ledger_revision")
            if rtype == "commit" and isinstance(rev, int):
                committed_revs.add(rev)
            elif rtype == "change":
                raw_changes.append(rec)

    out: List[Dict[str, Any]] = []
    for rec in raw_changes:
        if rec.get("ledger_revision") in committed_revs:
            clean = {k: v for k, v in rec.items() if k not in ("record_type", "status", "event_path")}
            out.append(clean)
    out.sort(key=lambda r: int(r.get("seq", 0)))
    return out


# ---------------------------------------------------------------------------
# Read-Only Agent Query API (5 core tools)
# ---------------------------------------------------------------------------

def get_recent_changes(
    limit: int = 50,
    change_type: Optional[str] = None,
    event: Optional[str] = None,
    base_dir: Optional[Path] = None,
) -> Dict[str, Any]:
    """Return the most recent committed observation/assertion changes."""
    rows = _load_committed_changes(base_dir=base_dir)
    latest_cursor = rows[-1]["seq"] if rows else 0

    ct = (change_type or "").strip().lower()
    ev = (event or "").strip().upper()
    filtered = [
        r for r in rows
        if (not ct or str(r.get("change_type", "")).lower() == ct)
        and (not ev or str(r.get("event", "")).upper() == ev)
    ]
    capped = max(1, min(int(limit or 50), 250))
    recent = list(reversed(filtered[-capped:]))
    return {
        "status": "success",
        "latest_cursor": latest_cursor,
        "total_matching": len(filtered),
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
    rows = _load_committed_changes(base_dir=base_dir)
    ct = (change_type or "").strip().lower()
    matches = [
        r for r in rows
        if str(r.get("event", "")).upper() == target
        and (not ct or str(r.get("change_type", "")).lower() == ct)
    ]
    capped = max(1, min(int(limit or 100), 500))
    page = matches[-capped:]
    return {
        "status": "success",
        "event": target,
        "total_changes": len(matches),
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


def _row_after_cursor(row: Dict[str, Any], seq_cursor: Optional[int], ts_cursor: Optional[str]) -> bool:
    if seq_cursor is not None:
        return int(row.get("seq", 0)) > seq_cursor
    if ts_cursor is not None:
        return str(row.get("ingested_at") or "") > ts_cursor
    return True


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
    rows = _load_committed_changes(base_dir=base_dir)
    latest_cursor = rows[-1]["seq"] if rows else 0
    raw_cursor = since if since not in (None, "") else since_cursor
    seq_c, ts_c = _parse_cursor_filter(raw_cursor)
    reclasses = [
        r for r in rows
        if _row_after_cursor(r, seq_c, ts_c)
        and r.get("change_type") == "revised_interpretation"
        and r.get("field") == "claimedtype"
        and (include_initial or bool(r.get("previous_value")))
    ]
    capped = max(1, min(int(limit or 50), 250))
    recent = list(reversed(reclasses[-capped:]))
    return {
        "status": "success",
        "latest_cursor": latest_cursor,
        "since_cursor": seq_c if seq_c is not None else ts_c,
        "total_reclassifications": len(reclasses),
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
    rows = _load_committed_changes(base_dir=base_dir)
    latest_cursor = rows[-1]["seq"] if rows else 0
    seq_c, ts_c = _parse_cursor_filter(cursor)
    ct = (change_type or "").strip().lower()
    ev = (event or "").strip().upper()

    matching = [
        r for r in rows
        if _row_after_cursor(r, seq_c, ts_c)
        and (not ct or str(r.get("change_type", "")).lower() == ct)
        and (not ev or str(r.get("event", "")).upper() == ev)
    ]
    capped = max(1, min(int(limit or 100), 500))
    page = matching[:capped]
    next_cursor = page[-1]["seq"] if page else (seq_c if seq_c is not None else latest_cursor)
    return {
        "status": "success",
        "cursor": seq_c if seq_c is not None else ts_c,
        "next_cursor": next_cursor,
        "latest_cursor": latest_cursor,
        "has_more": len(matching) > len(page),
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
    rows = _load_committed_changes(base_dir=base_dir)
    latest_cursor = rows[-1]["seq"] if rows else 0
    ev = (event or "").strip().upper()
    ck = (conflict_kind or "").strip().lower()

    conflicts = [
        r for r in rows
        if r.get("conflict") is True
        and (not ev or str(r.get("event", "")).upper() == ev)
        and (not ck or str(r.get("conflict_kind") or "").lower() == ck)
    ]
    capped = max(1, min(int(limit or 50), 250))
    recent = list(reversed(conflicts[-capped:]))
    return {
        "status": "success",
        "latest_cursor": latest_cursor,
        "total_conflicts": len(conflicts),
        "returned_count": len(recent),
        "conflicts": recent,
    }
