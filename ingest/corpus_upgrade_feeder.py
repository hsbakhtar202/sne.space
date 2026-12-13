"""Continuous, self-throttling 24/7 corpus-wide enrichment feeder.

Gradually upgrades every supernova JSON on disk with the full modern ingest
stack (ASAS-SN V3, Swift UVOT/SOUSA, Gaia Science Alerts, ATLAS Forced
Photometry, Pan-STARRS1/YSE DR1, Lasair ZTF forced photometry + all-sky
Sherlock host/direct-distance classifier, and calibrated WISeREP/TNS spectra).

Design properties:
- **Newest epochs first** (``sne-2025-2029`` -> ``sne-2020-2024`` -> ``sne-2015-2019``
  -> older archives) and **priority-ranked within each epoch** (classified SNe,
  southern sky Dec < -30 deg, bright events, sparse light curves first).
- **Queue-depth watermark**: only enqueues when ``EnrichQueue`` has spare
  capacity (``queued < watermark``), using ``priority=False`` so live user
  ``?enrich=1`` clicks and fresh TNS discoveries always jump ahead.
- **Crash-safe & restart-resumable**: persists attempted event timestamps and
  progress stats to ``SNE_RUNTIME_DIR/corpus_upgrade_state.json`` with a 7-day
  re-check cooldown so empty upstream records never spin-loop.
- **Memory-bounded**: scans one epoch folder at a time without loading the full
  99k corpus into memory.
"""
from __future__ import annotations

import json
import logging
import os
import re
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from ingest.atlas import get_atlas_api_token
from ingest.backfill_all_sky import score_candidate
from ingest.panstarrs_yse import get_lasair_api_token

logger = logging.getLogger(__name__)

_EPOCH_YEAR_RE = re.compile(r"sne-(\d{4})-(\d{4})")
_COOLDOWN_SECONDS = 7.0 * 86400.0  # Do not re-attempt an upgraded/empty event for 7 days

_LAST_STATUS: Dict[str, Any] = {
    "enabled": True,
    "state": "idle",
    "current_epoch": None,
    "total_enqueued": 0,
    "total_scanned_last_pass": 0,
    "remaining_in_epoch": 0,
    "last_batch_enqueued": 0,
    "last_run_at": None,
    "last_error": None,
}


def get_feeder_status() -> Dict[str, Any]:
    """Return a JSON-serializable snapshot of automatic corpus-upgrade progress."""
    return dict(_LAST_STATUS)


def _state_file_path() -> Path:
    try:
        from serve.data_paths import runtime_write_path
        return runtime_write_path("corpus_upgrade_state.json")
    except Exception:
        p = Path(__file__).resolve().parent.parent / "serve" / "cache" / "corpus_upgrade_state.json"
        p.parent.mkdir(parents=True, exist_ok=True)
        return p


def _load_state(path: Path) -> Dict[str, Any]:
    if not path.is_file():
        return {"attempted": {}, "total_enqueued": 0}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(data, dict):
            data.setdefault("attempted", {})
            data.setdefault("total_enqueued", 0)
            return data
    except Exception:
        pass
    return {"attempted": {}, "total_enqueued": 0}


def _save_state(path: Path, state: Dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(state, separators=(",", ":")), encoding="utf-8")
    tmp.replace(path)


def event_needs_modern_enrichment(
    meta: Dict[str, Any],
    *,
    has_atlas_token: Optional[bool] = None,
    has_lasair_token: Optional[bool] = None,
) -> bool:
    """Return True if an event JSON has not yet received the full modern ingest pass."""
    ingest_map = meta.get("photometry_ingest")
    if not isinstance(ingest_map, dict):
        return True
    if "asassn" not in ingest_map or "swift_uvot" not in ingest_map:
        return True

    atlas_on = bool(get_atlas_api_token()) if has_atlas_token is None else bool(has_atlas_token)
    if atlas_on:
        atlas_st = (ingest_map.get("atlas") or {}).get("status") if isinstance(ingest_map.get("atlas"), dict) else None
        if atlas_st in (None, "unconfigured"):
            return True

    lasair_on = bool(get_lasair_api_token()) if has_lasair_token is None else bool(has_lasair_token)
    if lasair_on:
        lasair_st = (ingest_map.get("lasair") or {}).get("status") if isinstance(ingest_map.get("lasair"), dict) else None
        if lasair_st in (None, "unconfigured"):
            return True

    spectra = meta.get("spectra") or []
    if spectra and not any(isinstance(s, dict) and s.get("u_fluxes") for s in spectra):
        return True

    return False


def ordered_epoch_dirs(root: Path) -> List[Path]:
    """Return epoch subdirectories sorted newest-first (``sne-2025-2029`` -> ``sne-pre-1990``)."""
    if not root.is_dir():
        return []
    dirs = [d for d in root.iterdir() if d.is_dir() and d.name.startswith("sne-")]

    def _epoch_key(d: Path) -> Tuple[int, str]:
        m = _EPOCH_YEAR_RE.match(d.name)
        if m:
            return (int(m.group(2)), d.name)
        if "pre" in d.name:
            return (1989, d.name)
        return (0, d.name)

    dirs.sort(key=_epoch_key, reverse=True)
    return dirs


def feed_next_batch(
    *,
    queue,
    root: Optional[Path] = None,
    batch_size: int = 15,
    queue_watermark: int = 25,
    max_files_per_scan: int = 1500,
    state_path: Optional[Path] = None,
    cooldown_seconds: float = _COOLDOWN_SECONDS,
    now: Optional[float] = None,
) -> Dict[str, Any]:
    """Scan epoch folders newest-first and enqueue up to ``batch_size`` upgrades.

    Never overloads ``queue``: if ``queued >= queue_watermark`` it skips cleanly.
    """
    now_ts = time.time() if now is None else float(now)
    if root is None:
        try:
            from serve.data_paths import resolve_output_dir
            root = resolve_output_dir()
        except Exception:
            from ingest.manager import SUPERNOVAE_OUTPUT
            root = SUPERNOVAE_OUTPUT

    st_path = state_path or _state_file_path()
    state = _load_state(st_path)
    attempted: Dict[str, float] = state.get("attempted") or {}

    # Check queue watermark first so we never pile onto busy workers
    try:
        qstats = queue.stats() if hasattr(queue, "stats") else {}
        queued_now = int(qstats.get("queued", 0))
    except Exception:
        queued_now = 0

    if queued_now >= queue_watermark:
        _LAST_STATUS.update({
            "state": "throttled_queue_busy",
            "last_batch_enqueued": 0,
            "last_run_at": datetime.now(timezone.utc).isoformat(),
            "total_enqueued": int(state.get("total_enqueued", 0)),
        })
        return {"skipped": "queue_busy", "queued": queued_now, "enqueued": 0}

    has_atlas = bool(get_atlas_api_token())
    has_lasair = bool(get_lasair_api_token())

    ranked: List[Tuple[Tuple[int, int, str], str]] = []
    scanned = 0
    active_epoch: Optional[str] = None
    remaining_eligible = 0

    for epoch_dir in ordered_epoch_dirs(root):
        active_epoch = epoch_dir.name
        epoch_hits: List[Tuple[Tuple[int, int, str], str]] = []
        for fp in sorted(epoch_dir.glob("*.json")):
            stem = fp.stem
            prev_ts = attempted.get(stem)
            if prev_ts is not None and (now_ts - float(prev_ts)) < cooldown_seconds:
                continue
            scanned += 1
            try:
                raw = json.loads(fp.read_text(encoding="utf-8", errors="replace"))
            except Exception:
                continue
            if not isinstance(raw, dict) or not raw:
                continue
            cname = next(iter(raw.keys()))
            meta = raw[cname]
            if not isinstance(meta, dict):
                continue
            prev_c = attempted.get(cname)
            if prev_c is not None and (now_ts - float(prev_c)) < cooldown_seconds:
                continue
            if not event_needs_modern_enrichment(
                meta, has_atlas_token=has_atlas, has_lasair_token=has_lasair
            ):
                # Record as up-to-date so we don't re-parse this JSON on every tick
                attempted[cname] = now_ts
                continue
            epoch_hits.append((score_candidate(cname, meta), cname))
            if scanned >= max_files_per_scan:
                break

        if epoch_hits:
            epoch_hits.sort(key=lambda item: item[0], reverse=True)
            remaining_eligible = len(epoch_hits)
            ranked = epoch_hits[:batch_size]
            break
        if scanned >= max_files_per_scan:
            break

    enqueued_names: List[str] = []
    for _score, cname in ranked:
        try:
            accepted = queue.enqueue(cname, fetch_lightcurve=True, fetch_spectra=True, priority=False)
        except TypeError:
            accepted = queue.enqueue(cname)
        attempted[cname] = now_ts
        if accepted:
            enqueued_names.append(cname)

    # Prune very old expired cooldown entries to keep state file compact
    if len(attempted) > 120_000:
        cutoff = now_ts - cooldown_seconds
        attempted = {k: v for k, v in attempted.items() if float(v) >= cutoff}

    state["attempted"] = attempted
    state["total_enqueued"] = int(state.get("total_enqueued", 0)) + len(enqueued_names)
    state["current_epoch"] = active_epoch
    state["updated_at"] = datetime.now(timezone.utc).isoformat()
    try:
        _save_state(st_path, state)
    except Exception as exc:
        logger.debug("Failed to persist corpus_upgrade_state: %s", exc)

    _LAST_STATUS.update({
        "state": "active" if enqueued_names else "caught_up",
        "current_epoch": active_epoch,
        "total_enqueued": state["total_enqueued"],
        "total_scanned_last_pass": scanned,
        "remaining_in_epoch": max(0, remaining_eligible - len(enqueued_names)),
        "last_batch_enqueued": len(enqueued_names),
        "last_run_at": state["updated_at"],
        "last_error": None,
    })
    return {
        "epoch": active_epoch,
        "scanned": scanned,
        "enqueued": len(enqueued_names),
        "names": enqueued_names,
        "total_enqueued": state["total_enqueued"],
    }
