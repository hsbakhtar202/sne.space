"""Resumable all-sky photometry & calibrated spectra backfill across the catalog.

Extends the original ALeRCE-only backfill (``ingest/backfill_photometry.py``) to
upgrade existing catalog JSON files with our full multi-wavelength & all-sky
enrichment stack:
  - ASAS-SN Sky Patrol V3 (all-sky ``g/V``, visit-stacked, southern hemisphere)
  - ESA Gaia Photometric Science Alerts (all-sky ``G``-band)
  - ATLAS Forced Photometry (all-sky ``c/o``, when ``ATLAS_API_TOKEN`` is set)
  - Swift UVOT / SOUSA (UV + optical ``UVW2, UVM2, UVW1, U, B, V``)
  - Pan-STARRS1 / YSE DR1 (2019–2022 ``g, r, i, z``)
  - Calibrated WISeREP + TNS spectra (full timeline up to 50 epochs, ``u_fluxes``,
    ``e_flux``, ADS bibcode provenance, chronological sorting)

Candidates are priority-ranked so classified supernovae, southern-hemisphere
events (Dec < -30 deg, outside ZTF), bright events, and events missing modern
``photometry_ingest`` / calibrated ``u_fluxes`` are upgraded first.

Usage:
  python3 -m ingest.backfill_all_sky --years 2023,2024,2025,2026 --limit 100 --dry-run
  python3 -m ingest.backfill_all_sky --years 2020,2021,2022,2023,2024,2025,2026 --classified-only --resume
  python3 -m ingest.backfill_all_sky --southern-only --limit 250 --resume
"""
from __future__ import annotations

import argparse
import json
import logging
import os
import re
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Tuple

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from ingest.coordinates import ra_dec_to_deg  # noqa: E402
from ingest.gaia_alerts import find_gaia_alert_from_index  # noqa: E402
from ingest.manager import SUPERNOVAE_OUTPUT, enrich_event  # noqa: E402
from ingest import provider_quota  # noqa: E402

logging.basicConfig(
    level=logging.INFO,
    format="[%(asctime)s] %(levelname)s %(message)s",
    datefmt="%H:%M:%S",
)
log = logging.getLogger("backfill_all_sky")

try:
    from serve.data_paths import runtime_write_path
except Exception:  # noqa: BLE001
    def runtime_write_path(name: str) -> Path:  # type: ignore
        p = ROOT / "serve" / "cache" / name
        p.parent.mkdir(parents=True, exist_ok=True)
        return p

CHECKPOINT_PATH = runtime_write_path("backfill_all_sky_checkpoint.json")
STATS_PATH = runtime_write_path("backfill_all_sky_stats.json")

_YEAR_RE = re.compile(r"(19\d{2}|20\d{2})")


def _first_val(meta: Dict[str, Any], key: str) -> Optional[str]:
    v = meta.get(key)
    if isinstance(v, list) and v:
        first = v[0]
        return str(first.get("value")) if isinstance(first, dict) else str(first)
    if isinstance(v, str):
        return v
    return None


def _event_year(name: str, meta: Dict[str, Any]) -> Optional[int]:
    dd = _first_val(meta, "discoverdate")
    if dd:
        m = _YEAR_RE.search(dd)
        if m:
            return int(m.group(1))
    m2 = _YEAR_RE.search(name)
    if m2:
        return int(m2.group(1))
    return None


def _event_dec_deg(meta: Dict[str, Any]) -> Optional[float]:
    ra_s = _first_val(meta, "ra")
    dec_s = _first_val(meta, "dec")
    if not ra_s or not dec_s:
        return None
    coords = ra_dec_to_deg(ra_s, dec_s)
    return coords[1] if coords else None


def needs_all_sky_upgrade(meta: Dict[str, Any]) -> bool:
    """Return True if an event has not yet received the upgraded all-sky / spectra pass."""
    ingest_map = meta.get("photometry_ingest")
    if not isinstance(ingest_map, dict):
        return True
    if "asassn" not in ingest_map or "swift_uvot" not in ingest_map:
        return True
    spectra = meta.get("spectra") or []
    if spectra and not any(isinstance(s, dict) and s.get("u_fluxes") for s in spectra):
        return True
    return False


def score_candidate(name: str, meta: Dict[str, Any]) -> Tuple[int, int, str]:
    """Compute priority sort key (higher score = backfill first)."""
    score = 0
    ctype = (_first_val(meta, "claimedtype") or "").strip()
    is_classified = bool(ctype and ctype.lower() not in {"candidate", "other", "unclassified", "unknown", "-"})
    if is_classified:
        score += 40

    dec = _event_dec_deg(meta)
    if dec is not None and dec < -30.0:
        score += 30  # Outside ZTF northern footprint

    mag_s = _first_val(meta, "maxappmag") or _first_val(meta, "discoverymag")
    if mag_s:
        try:
            mv = float(mag_s)
            if mv <= 15.0:
                score += 35
            elif mv <= 17.5:
                score += 20
            elif mv <= 19.0:
                score += 10
        except ValueError:
            pass

    phot = meta.get("photometry") or []
    if len(phot) <= 2:
        score += 25

    specs = meta.get("spectra") or []
    if specs and not any(isinstance(s, dict) and s.get("u_fluxes") for s in specs):
        score += 20  # Legacy spectra waiting for calibrated unit/bibcode upgrade

    yr = _event_year(name, meta) or 0
    if yr >= 2024:
        score += 15
    elif yr >= 2020:
        score += 8

    return (score, yr, name)


def iter_event_files(root: Path) -> Iterable[Path]:
    if not root.is_dir():
        return
    for sub in sorted(root.iterdir()):
        if sub.is_dir() and sub.name.startswith("sne-"):
            for fp in sorted(sub.glob("*.json")):
                yield fp
        elif sub.is_file() and sub.suffix == ".json":
            yield sub


def collect_candidates(
    root: Path,
    *,
    years: Optional[set[int]] = None,
    southern_only: bool = False,
    classified_only: bool = False,
    already_done: Optional[set[str]] = None,
    force: bool = False,
) -> List[Tuple[Tuple[int, int, str], str, Path]]:
    """Scan ``root`` and return priority-sorted ``(score_tuple, event_name, path)``."""
    done = already_done or set()
    candidates: List[Tuple[Tuple[int, int, str], str, Path]] = []

    for fp in iter_event_files(root):
        stem = fp.stem
        if not force and stem in done:
            continue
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

        if not force and cname in done:
            continue
        if not force and not needs_all_sky_upgrade(meta):
            continue

        if years is not None:
            yr = _event_year(cname, meta)
            if yr not in years:
                continue

        if classified_only:
            ctype = (_first_val(meta, "claimedtype") or "").strip().lower()
            if not ctype or ctype in {"candidate", "other", "unclassified", "unknown", "-"}:
                continue

        if southern_only:
            dec = _event_dec_deg(meta)
            if dec is None or dec >= -30.0:
                continue

        candidates.append((score_candidate(cname, meta), cname, fp))

    candidates.sort(key=lambda item: item[0], reverse=True)
    return candidates


def _load_checkpoint(path: Path) -> set[str]:
    if not path.is_file():
        return set()
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(data, dict) and isinstance(data.get("completed"), list):
            return set(str(x) for x in data["completed"])
    except Exception:
        pass
    return set()


def _save_checkpoint(path: Path, completed: set[str], stats: Dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "updated_at": datetime.now(timezone.utc).isoformat(),
        "completed_count": len(completed),
        "completed": sorted(completed),
        "stats": stats,
    }
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    tmp.replace(path)


def run_backfill(
    *,
    root: Path = SUPERNOVAE_OUTPUT,
    years: Optional[set[int]] = None,
    southern_only: bool = False,
    classified_only: bool = False,
    limit: Optional[int] = None,
    delay: float = 0.4,
    dry_run: bool = False,
    resume: bool = True,
    force: bool = False,
    fetch_spectra: bool = True,
    refresh_gaia_index: bool = False,
    checkpoint_path: Path = CHECKPOINT_PATH,
) -> Dict[str, Any]:
    """Execute the resumable all-sky + calibrated spectra backfill."""
    if refresh_gaia_index and not dry_run:
        try:
            find_gaia_alert_from_index("__refresh__", allow_download=True)
            log.info("Refreshed Gaia Science Alerts CSV index")
        except Exception as exc:
            log.warning("Gaia index refresh failed: %s", exc)

    completed = _load_checkpoint(checkpoint_path) if (resume and not force) else set()
    candidates = collect_candidates(
        root,
        years=years,
        southern_only=southern_only,
        classified_only=classified_only,
        already_done=completed,
        force=force,
    )
    if limit is not None and limit > 0:
        candidates = candidates[:limit]

    stats: Dict[str, Any] = {
        "started_at": datetime.now(timezone.utc).isoformat(),
        "total_candidates": len(candidates),
        "processed": 0,
        "upgraded": 0,
        "errors": 0,
        "photometry_points_added": 0,
        "spectra_added": 0,
        "dry_run": dry_run,
    }

    log.info(
        "All-sky backfill selected %d candidates (years=%s, southern_only=%s, classified_only=%s, dry_run=%s)",
        len(candidates),
        sorted(years) if years else "all",
        southern_only,
        classified_only,
        dry_run,
    )

    if dry_run:
        stats["sample"] = [
            {"name": cname, "score": sc[0], "year": sc[1]}
            for sc, cname, _ in candidates[:25]
        ]
        return stats

    for idx_i, (sc, cname, fp) in enumerate(candidates, 1):
        # Yield cleanly if pull_recent holds priority quota
        try:
            if hasattr(provider_quota, "is_priority_active") and provider_quota.is_priority_active():
                time.sleep(2.0)
        except Exception:
            pass

        before_phot = 0
        before_spec = 0
        try:
            raw_before = json.loads(fp.read_text(encoding="utf-8", errors="replace"))
            ev_b = next(iter(raw_before.values())) if isinstance(raw_before, dict) and raw_before else {}
            before_phot = len(ev_b.get("photometry") or [])
            before_spec = len(ev_b.get("spectra") or [])
        except Exception:
            pass

        try:
            enrich_event(
                cname,
                fetch_lightcurve=True,
                fetch_spectra=fetch_spectra,
                force=True,
            )
            after_phot = before_phot
            after_spec = before_spec
            try:
                raw_after = json.loads(fp.read_text(encoding="utf-8", errors="replace"))
                ev_a = next(iter(raw_after.values())) if isinstance(raw_after, dict) and raw_after else {}
                after_phot = len(ev_a.get("photometry") or [])
                after_spec = len(ev_a.get("spectra") or [])
            except Exception:
                pass

            d_phot = max(0, after_phot - before_phot)
            d_spec = max(0, after_spec - before_spec)
            stats["photometry_points_added"] += d_phot
            stats["spectra_added"] += d_spec
            stats["upgraded"] += 1
            completed.add(cname)

            try:
                from ingest.publication import mark_ingested
                mark_ingested(cname, fp)
            except Exception:
                pass

            log.info(
                "[%d/%d] %s (score=%d): phot %d->%d (+%d), spec %d->%d (+%d)",
                idx_i, len(candidates), cname, sc[0],
                before_phot, after_phot, d_phot, before_spec, after_spec, d_spec,
            )
        except Exception as exc:
            stats["errors"] += 1
            log.warning("[%d/%d] %s failed: %s", idx_i, len(candidates), cname, exc)

        stats["processed"] += 1
        if stats["processed"] % 10 == 0 or idx_i == len(candidates):
            _save_checkpoint(checkpoint_path, completed, stats)
        if delay > 0 and idx_i < len(candidates):
            time.sleep(delay)

    stats["finished_at"] = datetime.now(timezone.utc).isoformat()
    try:
        STATS_PATH.write_text(json.dumps(stats, indent=2), encoding="utf-8")
    except Exception:
        pass
    return stats


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Backfill all-sky photometry & calibrated spectra.")
    parser.add_argument("--years", type=str, default="", help="Comma-separated years, e.g. 2023,2024,2025,2026")
    parser.add_argument("--southern-only", action="store_true", help="Only process events with Dec < -30 deg")
    parser.add_argument("--classified-only", action="store_true", help="Only process spectroscopically classified SNe")
    parser.add_argument("--limit", type=int, default=0, help="Max number of events to process (0 = unlimited)")
    parser.add_argument("--delay", type=float, default=0.4, help="Polite sleep between events in seconds")
    parser.add_argument("--dry-run", action="store_true", help="Scan and rank candidates without modifying files")
    parser.add_argument("--resume", action="store_true", default=True, help="Skip events already in checkpoint")
    parser.add_argument("--no-resume", dest="resume", action="store_false", help="Ignore existing checkpoint")
    parser.add_argument("--force", action="store_true", help="Re-enrich even if already upgraded")
    parser.add_argument("--no-spectra", action="store_true", help="Skip spectra fetch")
    parser.add_argument("--refresh-gaia-index", action="store_true", help="Refresh Gaia Science Alerts CSV index first")
    args = parser.parse_args(argv)

    years: Optional[set[int]] = None
    if args.years.strip():
        years = {int(y.strip()) for y in args.years.split(",") if y.strip().isdigit()}

    res = run_backfill(
        years=years,
        southern_only=args.southern_only,
        classified_only=args.classified_only,
        limit=(args.limit if args.limit > 0 else None),
        delay=args.delay,
        dry_run=args.dry_run,
        resume=args.resume,
        force=args.force,
        fetch_spectra=not args.no_spectra,
        refresh_gaia_index=args.refresh_gaia_index,
    )
    print(json.dumps(res, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
