"""Scientific research & reasoning engine for sne.space.

Elevates the sne.space API from record retrieval to quantitative astronomical
research. Every operation computes physical quantities directly from primary
catalog observations, cosmology/extinction models (``serve.astro_engine``),
parametric light-curve/SED/spectral fits (``serve.astro_analysis``), and the
tri-temporal event change ledger (``ingest.event_ledger``).

Every response includes:
- ``methodology``: exact physical equations, reference bounds, and scoring rules
- ``uncertainty``: propagated/empirical uncertainties and data-completeness notes
- ``sources``: primary-source citations (bibcodes, surveys, TNS/broker aliases)
- ``underlying_observations``: verifiable summary of the measurements used

Operations:
1. ``find_anomalous_transients`` — detect physically unusual recent events
2. ``find_similar_events`` — find historical physical analogs by M_peak, z, class, shape
3. ``get_classification_evidence`` — audit supporting vs contradicting evidence for a type
4. ``compare_light_curves`` — rest-frame phase-aligned light-curve & Bazin parameter comparison
5. ``evaluate_hypothesis`` — test a scientific hypothesis against multi-messenger evidence
"""
from __future__ import annotations

import math
import re
import statistics
import threading
import time
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Dict, Iterable, List, Optional, Sequence, Tuple

from serve.astro_analysis import (
    FILTER_TABLE,
    _normalize_band,
    compute_bolometric_sed,
    fit_bazin_lightcurve,
    measure_spectral_lines,
)
from serve.astro_engine import calc_cosmology

# ---------------------------------------------------------------------------
# Canonical astrophysical reference envelopes (literature benchmarks)
# Sources: Li et al. (2011, LOSS), Richardson et al. (2014), De Cia et al. (2018),
# Phillips (1993), Arcavi et al. (2016), Ho et al. (2023, FBOTs).
# ---------------------------------------------------------------------------
CLASS_REFERENCE_ENVELOPES: Dict[str, Dict[str, Any]] = {
    "Ia": {
        "m_abs_range": (-19.8, -18.5),
        "m_abs_typical": -19.2,
        "dm15_range": (0.8, 1.7),
        "tau_rise_range": (4.0, 14.0),
        "diagnostic_lines": ["Si II 6355", "Si II 5972", "Ca II H&K"],
        "forbidden_lines": ["H-alpha"],
        "citation": "Phillips (1993); Richardson et al. (2014, AJ 147, 118)",
    },
    "II": {
        "m_abs_range": (-18.8, -15.0),
        "m_abs_typical": -17.0,
        "dm15_range": (0.0, 1.2),
        "tau_rise_range": (1.0, 15.0),
        "diagnostic_lines": ["H-alpha", "H-beta", "Fe II 5169"],
        "forbidden_lines": [],
        "citation": "Anderson et al. (2014, ApJ 786, 67); Richardson et al. (2014)",
    },
    "IIn": {
        "m_abs_range": (-20.8, -17.0),
        "m_abs_typical": -18.8,
        "dm15_range": (0.0, 0.9),
        "tau_rise_range": (3.0, 35.0),
        "diagnostic_lines": ["H-alpha", "H-beta"],
        "forbidden_lines": [],
        "citation": "Taddia et al. (2013); Nyholm et al. (2020, A&A 637, A73)",
    },
    "Ib/c": {
        "m_abs_range": (-19.2, -16.5),
        "m_abs_typical": -17.8,
        "dm15_range": (0.6, 2.2),
        "tau_rise_range": (3.0, 16.0),
        "diagnostic_lines": ["He I 5876", "O I 7774", "Fe II 5169"],
        "forbidden_lines": ["H-alpha"],
        "citation": "Drout et al. (2011, ApJ 741, 97); Lyman et al. (2016)",
    },
    "SLSN": {
        "m_abs_range": (-23.0, -20.5),
        "m_abs_typical": -21.5,
        "dm15_range": (0.0, 0.8),
        "tau_rise_range": (12.0, 60.0),
        "diagnostic_lines": ["O II", "Fe II 5169", "H-alpha"],
        "forbidden_lines": [],
        "citation": "Gal-Yam (2019, ARA&A 57, 305); De Cia et al. (2018)",
    },
    "TDE": {
        "m_abs_range": (-21.5, -18.0),
        "m_abs_typical": -19.8,
        "dm15_range": (0.05, 0.9),
        "tau_rise_range": (5.0, 45.0),
        "diagnostic_lines": ["He II 4686", "H-alpha"],
        "forbidden_lines": [],
        "citation": "van Velzen et al. (2021, ApJ 908, 4); Hammerstein et al. (2023)",
    },
}


# ---------------------------------------------------------------------------
# Internal helpers: safe extraction from Open Supernova Catalog JSON records
# ---------------------------------------------------------------------------

def _first_val(ev_data: dict, key: str) -> Optional[str]:
    arr = ev_data.get(key)
    if isinstance(arr, list) and arr:
        v = arr[0]
        if isinstance(v, dict):
            val = v.get("value")
            return str(val).strip() if val is not None and str(val).strip() != "" else None
        return str(v).strip() if str(v).strip() != "" else None
    if isinstance(arr, (str, int, float)):
        s = str(arr).strip()
        return s or None
    return None


def _first_float(ev_data: dict, key: str) -> Tuple[Optional[float], Optional[float]]:
    """Return (value, error) for the first numeric entry of key."""
    arr = ev_data.get(key)
    if isinstance(arr, list):
        for item in arr:
            if not isinstance(item, dict):
                continue
            try:
                val = float(item.get("value"))
            except (TypeError, ValueError):
                continue
            err = None
            for ek in ("e_value", "error", "e_lower_value", "e_upper_value"):
                if item.get(ek) is not None:
                    try:
                        err = float(item[ek])
                        break
                    except (TypeError, ValueError):
                        pass
            return val, err
    return None, None


_NON_SN_CONTAMINANT_RE = re.compile(
    r"\b(cv|cataclysmic|varstar|variable|agn|qso|quasar|blazar|nova|lbv|star|galaxy|asteroid|mover)\b",
    re.IGNORECASE,
)


def _iau_root_key(name: str) -> str:
    """Normalize AT2026aowd / SN2026aowd / SN 2026aowd -> '2026AOWD' for alias deduplication."""
    s = re.sub(r"\s+", "", (name or "").strip().upper())
    return re.sub(r"^(SN|AT)", "", s)


def _parse_date_to_mjd(date_str: Optional[str]) -> Optional[float]:
    """Convert YYYY-MM-DD or YYYY/MM/DD to approximate MJD."""
    if not date_str:
        return None
    s = str(date_str).strip().replace("/", "-")
    m = re.match(r"^(\d{4})-(\d{1,2})-(\d{1,2})", s)
    if not m:
        return None
    try:
        dt = datetime(int(m.group(1)), int(m.group(2)), int(m.group(3)), tzinfo=timezone.utc)
        # Unix epoch 1970-01-01 = MJD 40587.0
        return round(40587.0 + dt.timestamp() / 86400.0, 2)
    except Exception:
        return None


def _is_non_sn_contaminant(claimed_type: str) -> bool:
    return bool(claimed_type and _NON_SN_CONTAMINANT_RE.search(claimed_type))


def _canonical_class_family(claimed_type: str) -> str:
    t = (claimed_type or "").strip()
    if not t:
        return "Unclassified"
    tl = t.lower()
    if "slsn" in tl:
        return "SLSN"
    if "tde" in tl or "tidal" in tl:
        return "TDE"
    if "iin" in tl:
        return "IIn"
    if re.search(r"\bia\b|^ia|ia-|ia\s", tl):
        return "Ia"
    if re.search(r"\bib|\bic|ib/c|iib", tl):
        return "Ib/c"
    if re.search(r"\bii\b|^ii|ii-|iip|iil", tl):
        return "II"
    return t


def _extract_sources(ev_data: dict, limit: int = 12) -> List[Dict[str, Any]]:
    out: List[Dict[str, Any]] = []
    for s in (ev_data.get("sources") or [])[:limit]:
        if not isinstance(s, dict):
            continue
        entry: Dict[str, Any] = {}
        for k in ("alias", "name", "bibcode", "url", "secondary"):
            if s.get(k) not in (None, ""):
                entry[k] = s[k]
        if entry:
            out.append(entry)
    return out


def _source_map(ev_data: dict) -> Dict[str, Dict[str, Any]]:
    m: Dict[str, Dict[str, Any]] = {}
    for s in (ev_data.get("sources") or []):
        if isinstance(s, dict) and s.get("alias"):
            m[str(s["alias"])] = s
    return m


def _extract_detections(ev_data: dict) -> List[Dict[str, Any]]:
    """Return sorted list of confirmed photometric detections with numeric MJD & mag."""
    pts: List[Dict[str, Any]] = []
    for p in (ev_data.get("photometry") or []):
        if not isinstance(p, dict):
            continue
        if p.get("upperlimit") in (True, "true", "True", 1, "1"):
            continue
        try:
            t_raw = p.get("time")
            m_raw = p.get("magnitude")
            if t_raw is None or m_raw is None:
                continue
            t = float(t_raw)
            m = float(m_raw)
            if not (math.isfinite(t) and math.isfinite(m)):
                continue
            # Convert JD to MJD if needed
            if t > 2400000.0:
                t -= 2400000.5
        except (TypeError, ValueError):
            continue
        err = None
        for ek in ("e_magnitude", "e_lower_magnitude", "e_upper_magnitude"):
            if p.get(ek) is not None:
                try:
                    e = float(p[ek])
                    if math.isfinite(e) and e >= 0:
                        err = e
                        break
                except (TypeError, ValueError):
                    pass
        band = _normalize_band(str(p.get("band") or "")) or str(p.get("band") or "").strip() or "unknown"
        pts.append({
            "mjd": round(t, 4),
            "mag": round(m, 4),
            "e_mag": round(err, 4) if err is not None else None,
            "band": band,
            "telescope": p.get("telescope") or p.get("instrument") or "",
            "source": str(p.get("source") or ""),
        })
    pts.sort(key=lambda x: x["mjd"])
    return pts


def _compute_distance_modulus(z: Optional[float], z_err: Optional[float] = None) -> Tuple[Optional[float], Optional[float], Optional[float]]:
    """Return (mu, mu_err, d_L_Mpc) from spectroscopic redshift z via Flat Lambda-CDM."""
    if z is None or z <= 0:
        return None, None, None
    cosmo = calc_cosmology(z)
    if not cosmo:
        return None, None, None
    mu = cosmo.get("dist_mod")
    dl = cosmo.get("dl_mpc")
    # Uncertainty: peculiar velocity floor (~300 km/s -> dz ~ 0.001) + measurement z_err
    dz_pec = 0.001
    dz_tot = math.hypot(dz_pec, z_err or 0.0)
    mu_err = round(min(2.5, (5.0 / math.log(10.0)) * (dz_tot / max(z, 1e-4))), 3)
    return (round(float(mu), 3) if mu is not None else None), mu_err, (round(float(dl), 3) if dl is not None else None)


def _photometric_summary(ev_data: dict, z: Optional[float], z_err: Optional[float] = None) -> Dict[str, Any]:
    """Compute empirical peak, strictly single-band rise/fade/rebrightening, color, and M_peak."""
    all_pts = _extract_detections(ev_data)
    mu, mu_err, dl_mpc = _compute_distance_modulus(z, z_err)
    ebv, ebv_err = _first_float(ev_data, "ebv")
    av = round(3.1 * ebv, 3) if ebv is not None else None

    disc_mjd = _parse_date_to_mjd(_first_val(ev_data, "discoverdate"))
    hist_pts = [p for p in all_pts if (disc_mjd is not None and p["mjd"] < disc_mjd - 180.0)]
    historical_variability = len(hist_pts) > 0
    # Restrict active transient calculations to [discover_mjd - 60d, +inf) when historical contamination exists
    if historical_variability and disc_mjd is not None:
        active_pts = [p for p in all_pts if p["mjd"] >= disc_mjd - 60.0]
        pts = active_pts if active_pts else all_pts
    else:
        pts = all_pts

    if not pts:
        # Fallback to catalog maxappmag if photometry array is empty
        m_cat, m_cat_err = _first_float(ev_data, "maxappmag")
        m_abs = round(m_cat - mu - (av or 0.0), 3) if (m_cat is not None and mu is not None) else None
        return {
            "detection_count": 0,
            "total_detection_count": len(all_pts),
            "historical_variability_detected": historical_variability,
            "historical_pre_discovery_count": len(hist_pts),
            "m_peak": m_cat,
            "m_peak_err": m_cat_err,
            "peak_mjd": None,
            "peak_band": None,
            "rate_band": None,
            "M_peak": m_abs,
            "M_peak_err": round(math.hypot(m_cat_err or 0.15, mu_err or 0.2), 3) if m_abs is not None else None,
            "distance_modulus": mu,
            "distance_modulus_err": mu_err,
            "d_L_Mpc": dl_mpc,
            "mw_ebv": ebv,
            "mw_Av": av,
            "span_days": 0.0,
            "rise_rate_mag_per_day": None,
            "fade_rate_mag_per_day": None,
            "rebrightening_mag": 0.0,
            "bands": [],
            "peak_color_g_minus_r": None,
        }

    peak = min(pts, key=lambda p: p["mag"])
    m_peak = peak["mag"]
    m_peak_err = peak["e_mag"]
    t_peak = peak["mjd"]
    peak_band = peak["band"]
    r_lam = FILTER_TABLE.get(peak_band, (5450.0, 2.74, 0.0))[1]
    a_band = (r_lam * ebv) if ebv is not None else 0.0
    m_abs = round(m_peak - mu - a_band, 3) if mu is not None else None
    m_abs_err = round(math.hypot(m_peak_err or 0.1, mu_err or 0.2), 3) if m_abs is not None else None

    span_days = round(pts[-1]["mjd"] - pts[0]["mjd"], 2)
    z_factor = (1.0 + z) if (z is not None and z > 0) else 1.0

    # STRICTLY single-band rise/fade/rebrightening — NEVER mix optical filters!
    by_band: Dict[str, List[dict]] = {}
    for p in pts:
        if p["band"] != "unknown":
            by_band.setdefault(p["band"], []).append(p)
    rate_band = None
    use_pts: List[dict] = []
    if peak_band in by_band and len(by_band[peak_band]) >= 2:
        rate_band = peak_band
        use_pts = by_band[peak_band]
    elif by_band:
        best_b = max(by_band.keys(), key=lambda b: len(by_band[b]))
        if len(by_band[best_b]) >= 2:
            rate_band = best_b
            use_pts = by_band[best_b]

    rise_rate = None
    fade_rate = None
    rebrightening_mag = 0.0
    if use_pts:
        b_peak = min(use_pts, key=lambda p: p["mag"])
        bt_peak = b_peak["mjd"]
        bm_peak = b_peak["mag"]
        pre = [p for p in use_pts if p["mjd"] < bt_peak - 0.5]
        post = [p for p in use_pts if p["mjd"] > bt_peak + 1.0]

        if pre:
            first_pre = pre[0]
            dt = (bt_peak - first_pre["mjd"]) / z_factor
            if dt >= 0.5:
                rise_rate = round((first_pre["mag"] - bm_peak) / dt, 4)

        if post:
            target_post = min(post, key=lambda p: abs(((p["mjd"] - bt_peak) / z_factor) - 20.0))
            dt = (target_post["mjd"] - bt_peak) / z_factor
            if dt >= 1.0:
                fade_rate = round((target_post["mag"] - bm_peak) / dt, 4)

        if len(use_pts) >= 3:
            max_faint_after_peak = bm_peak
            for p in post:
                if p["mag"] > max_faint_after_peak:
                    max_faint_after_peak = p["mag"]
                elif (max_faint_after_peak - bm_peak) >= 0.4:
                    drop_back = max_faint_after_peak - p["mag"]
                    if drop_back > rebrightening_mag:
                        rebrightening_mag = round(drop_back, 3)

    # Near-peak (g - r) color if available within +/- 3 days of peak
    g_near = [p["mag"] for p in pts if p["band"] == "g" and abs(p["mjd"] - t_peak) <= 3.0]
    r_near = [p["mag"] for p in pts if p["band"] == "r" and abs(p["mjd"] - t_peak) <= 3.0]
    color_gr = round(statistics.median(g_near) - statistics.median(r_near), 3) if (g_near and r_near) else None

    band_counts: Dict[str, int] = {}
    for p in pts:
        band_counts[p["band"]] = band_counts.get(p["band"], 0) + 1

    return {
        "detection_count": len(pts),
        "total_detection_count": len(all_pts),
        "historical_variability_detected": historical_variability,
        "historical_pre_discovery_count": len(hist_pts),
        "m_peak": m_peak,
        "m_peak_err": m_peak_err,
        "peak_mjd": t_peak,
        "peak_band": peak_band,
        "rate_band": rate_band,
        "M_peak": m_abs,
        "M_peak_err": m_abs_err,
        "distance_modulus": mu,
        "distance_modulus_err": mu_err,
        "d_L_Mpc": dl_mpc,
        "mw_ebv": ebv,
        "mw_Av": av,
        "span_days": span_days,
        "rise_rate_mag_per_day": rise_rate,
        "fade_rate_mag_per_day": fade_rate,
        "rebrightening_mag": rebrightening_mag,
        "bands": sorted(band_counts.keys(), key=lambda b: -band_counts[b]),
        "band_counts": band_counts,
        "peak_color_g_minus_r": color_gr,
        "first_mjd": pts[0]["mjd"],
        "last_mjd": pts[-1]["mjd"],
    }


def _safe_ledger_history(event_name: str, limit: int = 50) -> List[Dict[str, Any]]:
    try:
        from ingest.event_ledger import get_event_history
        res = get_event_history(event_name, limit=limit)
        if isinstance(res, dict):
            return list(res.get("history") or res.get("changes") or res.get("records") or [])
    except Exception:
        pass
    return []


def _safe_ledger_conflicts(event_name: Optional[str] = None, limit: int = 50) -> List[Dict[str, Any]]:
    try:
        from ingest.event_ledger import get_conflicting_observations
        res = get_conflicting_observations(limit=limit, event=event_name)
        if isinstance(res, dict):
            return list(res.get("conflicts") or res.get("changes") or [])
    except Exception:
        pass
    return []


# ---------------------------------------------------------------------------
# 1. find_anomalous_transients
# ---------------------------------------------------------------------------

def find_anomalous_transients(
    catalog_store: Any,
    load_event_data: Callable[[str], Optional[dict]],
    *,
    days: int = 90,
    limit: int = 20,
    min_phot: int = 2,
    scan_limit: int = 120,
) -> Dict[str, Any]:
    """Identify recent transients exhibiting physically unexpected behavior."""
    days = max(1, min(3650, int(days)))
    limit = max(1, min(50, int(limit)))
    min_phot = max(0, int(min_phot))
    scan_limit = max(limit, min(250, int(scan_limit)))

    cutoff_dt = datetime.now(timezone.utc) - timedelta(days=days)
    cutoff_str = cutoff_dt.strftime("%Y-%m-%d")

    candidates: List[dict] = []
    if catalog_store is not None:
        try:
            q = catalog_store.query(
                sort="discoverdate",
                order="desc",
                page=1,
                limit=scan_limit,
            )
            for row in (q.get("items") or []):
                d_str = str(row.get("discover_date") or row.get("date") or "").replace("/", "-")
                if d_str and d_str[:10] < cutoff_str:
                    continue
                phot_n = int(row.get("phot_count") or row.get("phot") or 0)
                if phot_n < min_phot and not row.get("mag"):
                    continue
                candidates.append(row)
        except Exception:
            candidates = []

    # Index recent ledger conflicts by event name for O(1) lookup
    conflict_map: Dict[str, List[dict]] = {}
    for c in _safe_ledger_conflicts(limit=100):
        ev_n = str(c.get("event") or "").strip()
        if ev_n:
            conflict_map.setdefault(ev_n, []).append(c)

    anomalies: List[Dict[str, Any]] = []
    scanned = 0
    skipped_duplicates = 0
    skipped_non_sn = 0
    seen_roots: set[str] = set()
    seen_aliases: set[str] = set()

    # Prefer SN-prefixed records over AT-prefixed records when both exist for the same object
    candidates.sort(key=lambda r: (0 if str(r.get("name") or "").upper().startswith("SN") else 1))

    for row in candidates[:scan_limit]:
        name = str(row.get("name") or "").strip()
        if not name:
            continue
        root = _iau_root_key(name)
        if root and root in seen_roots:
            skipped_duplicates += 1
            continue
        ev_data = load_event_data(name)
        if not ev_data:
            continue

        # Check shared survey aliases (e.g. ZTF/ATLAS/Gaia IDs) to prevent duplicate scoring
        ev_aliases = set()
        for a in (ev_data.get("alias") or []):
            av = a.get("value") if isinstance(a, dict) else a
            if av:
                norm_a = re.sub(r"\s+", "", str(av).strip().upper())
                if len(norm_a) >= 5:
                    ev_aliases.add(norm_a)
                    ev_aliases.add(_iau_root_key(norm_a))
        if ev_aliases & seen_aliases:
            skipped_duplicates += 1
            continue
        if root:
            seen_roots.add(root)
        seen_aliases.update(ev_aliases)

        claimed_type = _first_val(ev_data, "claimedtype") or str(row.get("claimed_type") or row.get("type") or "")
        if _is_non_sn_contaminant(claimed_type):
            skipped_non_sn += 1
            continue

        scanned += 1
        family = _canonical_class_family(claimed_type)
        z, z_err = _first_float(ev_data, "redshift")
        if z is None and row.get("z") is not None:
            try:
                z = float(row["z"])
            except (TypeError, ValueError):
                z = None

        ps = _photometric_summary(ev_data, z, z_err)
        flags: List[Dict[str, Any]] = []
        score = 0.0

        m_abs = ps["M_peak"]
        m_peak = ps["m_peak"]
        env = CLASS_REFERENCE_ENVELOPES.get(family)

        # Anomaly 1: Extreme luminosity (SLSN/TDE regime or class outlier)
        if m_abs is not None:
            if m_abs <= -21.0:
                flags.append({
                    "kind": "superluminous_candidate",
                    "severity": "high",
                    "detail": f"Extinction-corrected M_peak={m_abs:.2f} ± {ps['M_peak_err']:.2f} exceeds the -21.0 SLSN/TDE luminosity threshold.",
                })
                score += 3.0
            elif env is not None:
                lo, hi = env["m_abs_range"]
                if m_abs < lo - 0.3:
                    flags.append({
                        "kind": "overluminous_for_class",
                        "severity": "high",
                        "detail": f"M_peak={m_abs:.2f} is brighter than canonical {family} envelope [{lo}, {hi}] ({env['citation']}).",
                    })
                    score += 2.2
                elif m_abs > hi + 0.5:
                    flags.append({
                        "kind": "underluminous_or_reddened",
                        "severity": "medium",
                        "detail": f"M_peak={m_abs:.2f} is fainter than canonical {family} envelope [{lo}, {hi}] — possible subluminous subtype or heavy host dust.",
                    })
                    score += 1.6

        # Anomaly 2: Rapid photometric evolution (FBOT / shock cooling / fast transient)
        if ps["rise_rate_mag_per_day"] is not None and ps["rise_rate_mag_per_day"] >= 0.45:
            flags.append({
                "kind": "rapid_rise",
                "severity": "high",
                "detail": f"Rapid brightening at {ps['rise_rate_mag_per_day']:.2f} mag/day (rest-frame) — shock breakout / FBOT / young CSM interaction signature.",
            })
            score += 2.0

        if ps["fade_rate_mag_per_day"] is not None:
            if ps["fade_rate_mag_per_day"] >= 0.15:
                flags.append({
                    "kind": "rapid_fade",
                    "severity": "high",
                    "detail": f"Fast decline at {ps['fade_rate_mag_per_day']:.2f} mag/day — consistent with FBOT, kilonova, or ultra-stripped envelope transient.",
                })
                score += 2.2
            elif ps["fade_rate_mag_per_day"] <= 0.01 and ps["span_days"] >= 35.0:
                flags.append({
                    "kind": "prolonged_plateau_or_csm",
                    "severity": "medium",
                    "detail": f"Slow decline ({ps['fade_rate_mag_per_day']:.3f} mag/day over {ps['span_days']:.1f} d) — sustained CSM interaction, SLSN, or long II-P plateau.",
                })
                score += 1.5

        # Anomaly 3: Late-time rebrightening (single-band, active window only)
        if ps["rebrightening_mag"] >= 0.5:
            flags.append({
                "kind": "late_time_rebrightening",
                "severity": "high",
                "detail": f"Secondary single-band ({ps['rate_band']}) brightening of {ps['rebrightening_mag']:.2f} mag detected after post-peak decline — strong indicator of episodic CSM shell interaction or light echo.",
            })
            score += 2.8

        # Caveat: Historical pre-discovery variability (>180d before discovery -> likely CV/AGN/variable star)
        if ps.get("historical_variability_detected"):
            flags.append({
                "kind": "historical_variability_detected",
                "severity": "warning",
                "detail": f"{ps['historical_pre_discovery_count']} detection(s) precede discovery date by >180 days — likely recurring variable (CV, AGN, or LBV) rather than a new supernova; rates restricted to active window.",
            })

        # Anomaly 4: Multi-source classification conflict in tri-temporal ledger
        ev_conflicts = conflict_map.get(name) or []
        if ev_conflicts:
            flags.append({
                "kind": "multi_source_conflict",
                "severity": "high",
                "detail": f"{len(ev_conflicts)} conflicting multi-source observation(s) recorded in the event change ledger.",
            })
            score += 2.5

        # Anomaly 5: Bright unclassified transient (high-value follow-up target)
        if family == "Unclassified" and m_peak is not None and m_peak <= 18.0:
            flags.append({
                "kind": "bright_unclassified_transient",
                "severity": "medium",
                "detail": f"Bright transient (m_peak={m_peak:.2f} in {ps['peak_band'] or 'optical'}) with no spectroscopic classification yet.",
            })
            score += 1.4 + max(0.0, (18.0 - m_peak) * 0.4)

        if not flags:
            continue

        follow_up = []
        if family == "Unclassified":
            follow_up.append("Obtain classification spectrum (4000-8000 A) to determine subtype and redshift.")
        if any(f["kind"] in ("late_time_rebrightening", "prolonged_plateau_or_csm") for f in flags):
            follow_up.append("Acquire medium-resolution H-alpha spectroscopy and Swift UVOT/X-ray follow-up to test CSM interaction.")
        if any(f["kind"] in ("rapid_rise", "rapid_fade") for f in flags):
            follow_up.append("Trigger high-cadence (<12h) multi-band photometry (g, r, i) to constrain shock-cooling or ejecta mass.")
        if any(f["kind"] == "underluminous_or_reddened" for f in flags):
            follow_up.append("Measure Na I D absorption and (g-r)/(B-V) color to separate host dust extinction from intrinsic subluminosity.")
        if not follow_up:
            follow_up.append("Inspect full classification evidence and compare light curve against historical analogs.")

        anomalies.append({
            "name": name,
            "claimed_type": claimed_type or "Unclassified",
            "class_family": family,
            "discover_date": _first_val(ev_data, "discoverdate") or row.get("discover_date") or row.get("date"),
            "anomaly_score": round(score, 2),
            "anomaly_flags": flags,
            "physical_metrics": {
                "m_peak": m_peak,
                "m_peak_err": ps["m_peak_err"],
                "peak_band": ps["peak_band"],
                "M_peak": m_abs,
                "M_peak_err": ps["M_peak_err"],
                "redshift": z,
                "d_L_Mpc": ps["d_L_Mpc"],
                "rise_rate_mag_per_day": ps["rise_rate_mag_per_day"],
                "fade_rate_mag_per_day": ps["fade_rate_mag_per_day"],
                "rebrightening_mag": ps["rebrightening_mag"],
                "phot_count": ps["detection_count"],
                "spec_count": len(ev_data.get("spectra") or []),
            },
            "suggested_follow_up": follow_up,
            "sources": _extract_sources(ev_data, limit=5),
            "next_endpoints": {
                "dossier": f"/api/event?name={name}",
                "classification_evidence": f"/api/research/classification-evidence?name={name}",
                "similar_events": f"/api/research/similar?name={name}",
            },
        })

    anomalies.sort(key=lambda x: (-x["anomaly_score"], x["name"]))
    top = anomalies[:limit]

    return {
        "query": {"days": days, "limit": limit, "min_phot": min_phot, "cutoff_utc": cutoff_str},
        "scanned_candidates": scanned,
        "skipped_duplicate_aliases": skipped_duplicates,
        "skipped_non_sn_contaminants": skipped_non_sn,
        "anomalies_found": len(anomalies),
        "returned": len(top),
        "results": top,
        "methodology": {
            "description": (
                "Screens recent catalog transients against canonical literature absolute-magnitude envelopes "
                "(Flat Lambda-CDM H0=70, Om=0.3, Ol=0.7; Schlafly & Finkbeiner 2011 MW extinction), "
                "rest-frame photometric rise/fade rates, post-peak rebrightening (>=0.5 mag), "
                "tri-temporal ledger multi-source conflicts, and bright unclassified targets (m_peak <= 18.0)."
            ),
            "thresholds": {
                "superluminous_M_peak": -21.0,
                "rapid_rise_mag_per_day": 0.45,
                "rapid_fade_mag_per_day": 0.15,
                "rebrightening_mag": 0.5,
                "bright_unclassified_mag": 18.0,
            },
        },
        "uncertainty": {
            "notes": (
                "M_peak uncertainties propagate photometric error and a 300 km/s peculiar-velocity floor "
                "(dz=0.001). Host-galaxy extinction is NOT subtracted unless explicitly provided, so "
                "'underluminous_or_reddened' flags may reflect host dust rather than intrinsic faintness."
            ),
        },
    }


# ---------------------------------------------------------------------------
# 2. find_similar_events (with 5-min thread-safe candidate pool RAM cache)
# ---------------------------------------------------------------------------

_SIMILAR_POOL_CACHE: Dict[Tuple[int, str, bool], Tuple[float, List[dict]]] = {}
_LOCAL_PHOT_CACHE: Dict[str, Tuple[float, bool]] = {}
_SIMILAR_POOL_LOCK = threading.Lock()
_SIMILAR_POOL_TTL_SEC = 300.0


def _get_similar_candidate_pool(catalog_store: Any, target_family: str, cross_class: bool, limit: int) -> List[dict]:
    if catalog_store is None:
        return []
    fam_key = "" if (cross_class or target_family in ("Unclassified", "")) else target_family
    cache_key = (id(catalog_store), fam_key, bool(cross_class))
    now = time.monotonic()
    with _SIMILAR_POOL_LOCK:
        cached = _SIMILAR_POOL_CACHE.get(cache_key)
        if cached and (now - cached[0]) < _SIMILAR_POOL_TTL_SEC:
            return cached[1]

    pool: List[dict] = []
    try:
        q_kwargs: Dict[str, Any] = {
            "sort": "phot",
            "order": "desc",
            "page": 1,
            "limit": 250,
        }
        if fam_key:
            q_kwargs["type_filter"] = fam_key
        q = catalog_store.query(**q_kwargs)
        pool = list(q.get("items") or [])
        q_recent = catalog_store.query(
            sort="discoverdate",
            order="desc",
            page=1,
            limit=250,
            type_filter=fam_key,
        )
        seen = {r.get("name") for r in pool}
        for r in (q_recent.get("items") or []):
            if r.get("name") not in seen:
                pool.append(r)
                seen.add(r.get("name"))
        if len(pool) < limit * 2 and fam_key:
            q2 = catalog_store.query(sort="phot", order="desc", page=1, limit=250)
            for r in (q2.get("items") or []):
                if r.get("name") not in seen:
                    pool.append(r)
                    seen.add(r.get("name"))
    except Exception:
        pool = []

    if pool:
        with _SIMILAR_POOL_LOCK:
            if len(_SIMILAR_POOL_CACHE) > 64:
                _SIMILAR_POOL_CACHE.clear()
            _SIMILAR_POOL_CACHE[cache_key] = (now, pool)
    return pool


def find_similar_events(
    name: str,
    resolve_event: Callable[[str], Tuple[Optional[str], Optional[str]]],
    load_event_data: Callable[[str], Optional[dict]],
    catalog_store: Any,
    *,
    limit: int = 10,
    cross_class: bool = False,
    has_event_file: Optional[Callable[[str], bool]] = None,
) -> Dict[str, Any]:
    """Find historical events with comparable physical characteristics (M_peak, z, class, shape)."""
    limit = max(1, min(30, int(limit)))
    resolved, _ = resolve_event(name)
    canon = resolved or name.strip()
    ev_data = load_event_data(canon)
    if not ev_data:
        return {"error": f"Supernova '{name}' not found."}

    target_type = _first_val(ev_data, "claimedtype") or ""
    target_family = _canonical_class_family(target_type)
    z_t, z_t_err = _first_float(ev_data, "redshift")
    ps_t = _photometric_summary(ev_data, z_t, z_t_err)

    bazin_t = None
    if ps_t["detection_count"] >= 5:
        try:
            bf = fit_bazin_lightcurve(canon, ev_data)
            if isinstance(bf, dict) and not bf.get("error"):
                bazin_t = bf
        except Exception:
            bazin_t = None

    m_abs_t = (bazin_t.get("M_peak") if bazin_t and bazin_t.get("M_peak") is not None else ps_t["M_peak"])
    dm15_t = bazin_t.get("delta_m15") if bazin_t else None

    target_quant_dims: List[str] = []
    if m_abs_t is not None:
        target_quant_dims.append("M_peak")
    if z_t is not None and z_t > 0:
        target_quant_dims.append("log10_z")

    # Query catalog_store for well-observed comparison pool (cached 5 min in RAM per class family)
    pool = _get_similar_candidate_pool(catalog_store, target_family, cross_class, limit)

    def _has_local_phot(cand_n: str) -> bool:
        now_t = time.monotonic()
        with _SIMILAR_POOL_LOCK:
            hit = _LOCAL_PHOT_CACHE.get(cand_n)
            if hit and (now_t - hit[0]) < _SIMILAR_POOL_TTL_SEC:
                return hit[1]
        if has_event_file is not None:
            try:
                val = bool(has_event_file(cand_n))
            except Exception:
                val = False
        else:
            val = load_event_data(cand_n) is not None
        with _SIMILAR_POOL_LOCK:
            if len(_LOCAL_PHOT_CACHE) > 2000:
                _LOCAL_PHOT_CACHE.clear()
            _LOCAL_PHOT_CACHE[cand_n] = (now_t, val)
        return val

    scored: List[Dict[str, Any]] = []
    skipped_missing_evidence = 0
    for row in pool:
        cand_name = str(row.get("name") or "").strip()
        if not cand_name or cand_name.lower() == canon.lower():
            continue
        c_type = str(row.get("claimed_type") or row.get("type") or "")
        c_family = _canonical_class_family(c_type)
        try:
            c_z = float(row["z"]) if row.get("z") not in (None, "") else None
        except (TypeError, ValueError):
            c_z = None
        try:
            c_mag = float(row["mag"]) if row.get("mag") not in (None, "") else None
        except (TypeError, ValueError):
            c_mag = None

        c_mu, _, _ = _compute_distance_modulus(c_z)
        c_m_abs = round(c_mag - c_mu, 3) if (c_mag is not None and c_mu is not None) else None

        # Track matched vs missing quantitative dimensions — missing evidence NEVER counts as 0 distance
        dist_sq = 0.0
        matched_dims: List[str] = []
        missing_dims: List[str] = []

        delta_m_abs = None
        if m_abs_t is not None:
            if c_m_abs is not None:
                delta_m_abs = round(c_m_abs - m_abs_t, 3)
                dist_sq += (delta_m_abs / 0.6) ** 2
                matched_dims.append("M_peak")
            else:
                missing_dims.append("M_peak")

        delta_log_z = None
        if z_t is not None and z_t > 0:
            if c_z is not None and c_z > 0:
                delta_log_z = round(math.log10(c_z) - math.log10(z_t), 3)
                dist_sq += (delta_log_z / 0.8) ** 2
                matched_dims.append("log10_z")
            else:
                missing_dims.append("log10_z")

        # Require at least one quantitative physical measurement when target has quantitative measurements
        if target_quant_dims and not matched_dims:
            skipped_missing_evidence += 1
            continue

        same_family = (c_family == target_family)
        quant_count = len(matched_dims)
        total_dims = quant_count + 1
        if not same_family:
            dist_sq += 2.25  # +1.5 sigma penalty for cross-class
        matched_dims.append("class_family")

        phys_dist = math.sqrt(dist_sq / total_dims)
        evidence_coverage = round(quant_count / len(target_quant_dims), 3) if target_quant_dims else 0.5
        sim_score = round((1.0 / (1.0 + phys_dist)) * evidence_coverage, 4)

        scored.append({
            "name": cand_name,
            "claimed_type": c_type or "Unclassified",
            "class_family": c_family,
            "same_class_family": same_family,
            "similarity_score": sim_score,
            "physical_distance": round(phys_dist, 3),
            "evidence_coverage": evidence_coverage,
            "matched_dimensions": matched_dims,
            "missing_dimensions": missing_dims,
            "photometry_available": False,
            "discover_date": row.get("discover_date") or row.get("date"),
            "redshift": c_z,
            "m_peak": c_mag,
            "M_peak_approx": c_m_abs,
            "delta_M_peak": delta_m_abs,
            "delta_log10_z": delta_log_z,
            "phot_count": int(row.get("phot_count") or row.get("phot") or 0),
            "spec_count": int(row.get("spec_count") or row.get("spec") or 0),
        })

    # Sort first, then check local photometry availability ONLY on the top candidates (avoids 500x disk stats)
    scored.sort(key=lambda x: (-x["similarity_score"], -x["phot_count"]))
    shortlist = scored[: max(limit * 2, 20)]
    for item in shortlist:
        local_phot = _has_local_phot(item["name"])
        item["photometry_available"] = local_phot
        if local_phot:
            item["compare_url"] = f"/api/research/compare?events={canon},{item['name']}"
    top = shortlist[:limit]

    # Enrich top 5 locally-available analogs with exact Bazin delta_m15 comparison when target has a Bazin fit
    if dm15_t is not None:
        for item in top[:5]:
            if not item.get("photometry_available"):
                continue
            c_data = load_event_data(item["name"])
            if not c_data:
                continue
            try:
                bf = fit_bazin_lightcurve(item["name"], c_data)
                if isinstance(bf, dict) and not bf.get("error") and bf.get("delta_m15") is not None:
                    item["delta_m15"] = bf["delta_m15"]
                    item["delta_dm15"] = round(bf["delta_m15"] - dm15_t, 3)
            except Exception:
                pass

    return {
        "target": {
            "name": canon,
            "claimed_type": target_type or "Unclassified",
            "class_family": target_family,
            "redshift": z_t,
            "m_peak": ps_t["m_peak"],
            "M_peak": m_abs_t,
            "M_peak_err": ps_t["M_peak_err"],
            "delta_m15": dm15_t,
            "phot_count": ps_t["detection_count"],
            "spec_count": len(ev_data.get("spectra") or []),
        },
        "pool_evaluated": len(pool),
        "skipped_insufficient_evidence": skipped_missing_evidence,
        "similar_events": top,
        "methodology": {
            "description": (
                "Standardized physical-space nearest-neighbor search over well-observed catalog events "
                "using extinction-corrected peak absolute magnitude (sigma_M=0.6 mag), log10(z) "
                "(sigma_logz=0.8 dex), and spectroscopic class family, weighted by quantitative evidence_coverage "
                "so missing measurements never inflate similarity. compare_url is emitted only for events with "
                "locally available photometry."
            ),
            "similarity_formula": "similarity_score = (1 / (1 + sqrt(mean(standardized_deltas^2)))) * evidence_coverage",
        },
        "uncertainty": {
            "target_M_peak_err": ps_t["M_peak_err"],
            "notes": (
                "Candidates missing both M_peak and redshift are excluded when the target has quantitative measurements. "
                "Candidate M_peak_approx uses catalog peak apparent mag and Flat Lambda-CDM distance modulus "
                "without per-candidate host dust correction."
            ),
        },
        "sources": _extract_sources(ev_data, limit=8),
        "underlying_observations": {
            "target_phot_detections": ps_t["detection_count"],
            "target_bands": ps_t["bands"],
            "target_bazin_used": bazin_t is not None,
        },
    }


# ---------------------------------------------------------------------------
# 3. get_classification_evidence
# ---------------------------------------------------------------------------

def get_classification_evidence(
    name: str,
    resolve_event: Callable[[str], Tuple[Optional[str], Optional[str]]],
    load_event_data: Callable[[str], Optional[dict]],
) -> Dict[str, Any]:
    """Audit why an object is classified as it is, and what contradicts that classification."""
    resolved, _ = resolve_event(name)
    canon = resolved or name.strip()
    ev_data = load_event_data(canon)
    if not ev_data:
        return {"error": f"Supernova '{name}' not found."}

    src_map = _source_map(ev_data)
    claimed_entries: List[Dict[str, Any]] = []
    distinct_types: List[str] = []
    for ct in (ev_data.get("claimedtype") or []):
        if not isinstance(ct, dict):
            continue
        val = str(ct.get("value") or "").strip()
        if not val:
            continue
        if val not in distinct_types:
            distinct_types.append(val)
        aliases = [a.strip() for a in str(ct.get("source") or "").split(",") if a.strip()]
        cited = [src_map[a] for a in aliases if a in src_map]
        claimed_entries.append({
            "type": val,
            "source_aliases": aliases,
            "citations": [{"name": c.get("name"), "bibcode": c.get("bibcode"), "url": c.get("url")} for c in cited],
        })

    primary_type = distinct_types[0] if distinct_types else "Unclassified"
    family = _canonical_class_family(primary_type)
    env = CLASS_REFERENCE_ENVELOPES.get(family)

    z, z_err = _first_float(ev_data, "redshift")
    ps = _photometric_summary(ev_data, z, z_err)

    bazin = None
    if ps["detection_count"] >= 5:
        try:
            bf = fit_bazin_lightcurve(canon, ev_data)
            if isinstance(bf, dict) and not bf.get("error"):
                bazin = bf
        except Exception:
            bazin = None

    spec_lines = None
    spec_count = len(ev_data.get("spectra") or [])
    if spec_count > 0:
        try:
            sl = measure_spectral_lines(canon, ev_data, epoch_index=0)
            if isinstance(sl, dict) and not sl.get("error"):
                spec_lines = sl
        except Exception:
            spec_lines = None

    ledger_history = _safe_ledger_history(canon, limit=50)
    ledger_conflicts = _safe_ledger_conflicts(canon, limit=25)
    reclassifications = [h for h in ledger_history if h.get("change_type") == "reclassified"]

    supporting: List[Dict[str, Any]] = []
    contradicting: List[Dict[str, Any]] = []
    missing: List[str] = []
    recommended: List[str] = []
    verified_domains: List[str] = []
    contradicted_domains: List[str] = []
    unavailable_domains: List[str] = []

    # 1. Source consensus vs disagreement across claimedtype entries
    if claimed_entries:
        supporting.append({
            "domain": "catalog_provenance",
            "finding": f"Primary classification '{primary_type}' reported across {len(claimed_entries)} catalog assertion(s).",
            "evidence": claimed_entries[:5],
        })
        verified_domains.append("catalog_provenance")
    else:
        missing.append("No spectroscopic or photometric classification assertions recorded.")
        recommended.append("Obtain a classification spectrum covering 4000-8000 A.")
        unavailable_domains.append("catalog_provenance")

    distinct_families = {_canonical_class_family(t) for t in distinct_types}
    if len(distinct_families) > 1:
        contradicting.append({
            "domain": "classification_disagreement",
            "finding": f"Multiple incompatible class families claimed in catalog records: {sorted(distinct_families)} (raw: {distinct_types}).",
        })
        contradicted_domains.append("catalog_provenance")

    if ledger_conflicts:
        contradicting.append({
            "domain": "ledger_conflict",
            "finding": f"{len(ledger_conflicts)} active multi-source conflict(s) recorded in the tri-temporal ledger.",
            "records": ledger_conflicts[:5],
        })
        contradicted_domains.append("ledger_history")
    elif ledger_history:
        verified_domains.append("ledger_history")
    else:
        missing.append("No tri-temporal change-ledger history records exist yet for this event (ingested prior to ledger tracking or unchanged since baseline).")
        unavailable_domains.append("ledger_history")

    # 2. Luminosity check against canonical class envelope
    m_abs = (bazin.get("M_peak") if bazin and bazin.get("M_peak") is not None else ps["M_peak"])
    if env and m_abs is not None:
        lo, hi = env["m_abs_range"]
        if lo <= m_abs <= hi:
            supporting.append({
                "domain": "luminosity",
                "finding": f"M_peak={m_abs:.2f} ± {ps['M_peak_err']:.2f} lies within canonical {family} envelope [{lo}, {hi}] ({env['citation']}).",
            })
            verified_domains.append("luminosity")
        else:
            contradicting.append({
                "domain": "luminosity",
                "finding": f"M_peak={m_abs:.2f} ± {ps['M_peak_err']:.2f} falls OUTSIDE canonical {family} envelope [{lo}, {hi}] ({env['citation']}).",
            })
            contradicted_domains.append("luminosity")
    else:
        missing.append("Peak absolute magnitude M_peak unavailable or class family has no canonical luminosity envelope (missing spectroscopic redshift z or peak photometry).")
        recommended.append("Measure host-galaxy or transient spectroscopic redshift z.")
        unavailable_domains.append("luminosity")

    # 3. Light-curve decline rate check (Bazin delta_m15)
    if env and bazin and bazin.get("delta_m15") is not None:
        dm15 = float(bazin["delta_m15"])
        d_lo, d_hi = env["dm15_range"]
        if d_lo <= dm15 <= d_hi:
            supporting.append({
                "domain": "light_curve_shape",
                "finding": f"Rest-frame Bazin delta_m15={dm15:.2f} mag matches canonical {family} range [{d_lo}, {d_hi}].",
            })
            verified_domains.append("light_curve_shape")
        else:
            contradicting.append({
                "domain": "light_curve_shape",
                "finding": f"Rest-frame Bazin delta_m15={dm15:.2f} mag deviates from canonical {family} range [{d_lo}, {d_hi}].",
            })
            contradicted_domains.append("light_curve_shape")
    else:
        if ps["detection_count"] < 5:
            missing.append(f"Insufficient photometry ({ps['detection_count']} detections) for parametric Bazin light-curve decline-rate (delta_m15) check.")
        else:
            missing.append(f"Parametric Bazin decline rate (delta_m15) could not be fitted from the {ps['detection_count']} available detections (phase coverage or plateau shape did not yield a converged single-peak decline rate).")
        recommended.append("Collect multi-epoch optical photometry spanning rise through +20 d post-peak for parametric decline-rate verification.")
        unavailable_domains.append("light_curve_shape")

    # 4. Spectroscopic diagnostic line check
    if spec_lines and isinstance(spec_lines.get("lines"), list):
        detected = [ln for ln in spec_lines["lines"] if ln.get("detected")]
        det_names = [str(ln.get("line") or ln.get("name") or "") for ln in detected]
        if env:
            matched_diag = [d for d in env["diagnostic_lines"] if any(d.lower() in n.lower() for n in det_names)]
            matched_forb = [f for f in env["forbidden_lines"] if any(f.lower() in n.lower() for n in det_names)]
            if matched_diag:
                supporting.append({
                    "domain": "spectroscopy",
                    "finding": f"Diagnostic {family} spectral line(s) measured in spectrum: {matched_diag}.",
                    "lines": [ln for ln in detected if any(d.lower() in str(ln.get("line") or ln.get("name") or "").lower() for d in matched_diag)],
                })
                verified_domains.append("spectroscopy")
            if matched_forb:
                contradicting.append({
                    "domain": "spectroscopy",
                    "finding": f"Unexpected absorption/feature for {family} detected near {matched_forb} — verify host contamination or misclassification.",
                })
                contradicted_domains.append("spectroscopy")
            if not matched_diag and not matched_forb:
                missing.append(f"{spec_count} spectrum/spectra present, but automated diagnostic line measurement did not detect canonical {family} lines ({env['diagnostic_lines']}) in epoch 0.")
                unavailable_domains.append("spectroscopy")
        else:
            unavailable_domains.append("spectroscopy")
    else:
        if spec_count == 0:
            missing.append("No public spectra stored in catalog for automated line-velocity verification.")
            recommended.append("Ingest or acquire optical spectrum (WISeREP / TNS) to verify diagnostic ejecta lines.")
        else:
            missing.append(f"{spec_count} spectrum/spectra present in catalog, but automated rest-frame line measurement could not extract diagnostic features from epoch 0.")
        unavailable_domains.append("spectroscopy")

    total_core_domains = 5
    evaluated_domains = len(set(verified_domains) | set(contradicted_domains))
    completeness_ratio = round(evaluated_domains / total_core_domains, 2)

    if contradicting and supporting:
        consistency = "contested"
    elif contradicting and not supporting:
        consistency = "inconsistent"
    elif not supporting:
        consistency = "unverified"
    elif completeness_ratio >= 0.8:
        consistency = "verified_consistent"
    else:
        consistency = "partially_consistent"

    return {
        "event": canon,
        "primary_classification": primary_type,
        "class_family": family,
        "consistency_status": consistency,
        "evidence_completeness": {
            "verified_domains": sorted(set(verified_domains)),
            "contradicted_domains": sorted(set(contradicted_domains)),
            "unavailable_domains": sorted(set(unavailable_domains)),
            "evaluated_count": evaluated_domains,
            "total_core_domains": total_core_domains,
            "completeness_ratio": completeness_ratio,
        },
        "supporting_evidence": supporting,
        "contradicting_evidence": contradicting,
        "missing_evidence": missing,
        "recommended_observations": recommended,
        "classification_assertions": claimed_entries,
        "reclassification_history": reclassifications[:10],
        "methodology": {
            "description": (
                "Audits catalog classification provenance, tri-temporal ledger conflicts/reclassifications, "
                "extinction-corrected peak absolute magnitude M_peak, rest-frame Bazin delta_m15, and "
                "automated rest-frame spectral line measurements against literature class envelopes."
            ),
            "reference_envelope": env,
        },
        "uncertainty": {
            "M_peak_err": ps["M_peak_err"],
            "bazin_reduced_chi2": bazin.get("reduced_chi2") if bazin else None,
            "notes": "Spectral line checks use automated absorption-minimum finding on epoch 0 and may be affected by host-galaxy emission or tellurics.",
        },
        "sources": _extract_sources(ev_data, limit=12),
        "underlying_observations": {
            "phot_detections": ps["detection_count"],
            "spectra_count": spec_count,
            "redshift": z,
            "M_peak": m_abs,
            "bazin_delta_m15": bazin.get("delta_m15") if bazin else None,
            "ledger_records_checked": len(ledger_history),
        },
    }


# ---------------------------------------------------------------------------
# 4. compare_light_curves
# ---------------------------------------------------------------------------

_PHASE_GRID = [-15.0, -10.0, -5.0, 0.0, 5.0, 10.0, 15.0, 20.0, 30.0, 45.0, 60.0, 90.0]


def _interpolate_phase_grid(pts: List[dict], t_max: float, z: float, mu: Optional[float], a_band: float) -> Dict[str, Optional[float]]:
    """Linearly interpolate rest-frame light curve onto _PHASE_GRID (within +/- 4d tolerance)."""
    z_fac = 1.0 + max(0.0, z)
    phased = sorted([((p["mjd"] - t_max) / z_fac, p["mag"]) for p in pts], key=lambda x: x[0])
    out: Dict[str, Optional[float]] = {}
    if not phased:
        return out
    for target_ph in _PHASE_GRID:
        # Find nearest bracketing points or single point within 2.5 days
        below = [x for x in phased if x[0] <= target_ph]
        above = [x for x in phased if x[0] >= target_ph]
        val = None
        if below and above:
            p0 = below[-1]
            p1 = above[0]
            if p1[0] == p0[0]:
                val = p0[1]
            elif (p1[0] - p0[0]) <= 12.0:
                frac = (target_ph - p0[0]) / (p1[0] - p0[0])
                val = p0[1] + frac * (p1[1] - p0[1])
        else:
            nearest = min(phased, key=lambda x: abs(x[0] - target_ph))
            if abs(nearest[0] - target_ph) <= 2.0:
                val = nearest[1]
        if val is not None:
            m_val = (val - mu - a_band) if mu is not None else val
            out[f"{target_ph:+.0f}d"] = round(m_val, 3)
    return out


def compare_light_curves(
    event_names: Sequence[str],
    resolve_event: Callable[[str], Tuple[Optional[str], Optional[str]]],
    load_event_data: Callable[[str], Optional[dict]],
    *,
    band: Optional[str] = None,
    catalog_store: Any = None,
) -> Dict[str, Any]:
    """Compare 2-5 supernovae on a common rest-frame phase grid with Bazin parameters."""
    cleaned = [str(n).strip() for n in event_names if str(n).strip()][:5]
    if len(cleaned) < 2:
        return {"error": "Provide at least 2 event names (e.g. events=SN2023ixf,SN2024ggi)."}

    req_band = _normalize_band(band) if band else None
    loaded: List[Tuple[str, dict, List[dict], str]] = []
    missing_names: List[str] = []
    warnings: List[str] = []
    for raw in cleaned:
        res_name, _ = resolve_event(raw)
        canon = res_name or raw
        ev_data = load_event_data(canon)
        if ev_data:
            loaded.append((canon, ev_data, _extract_detections(ev_data), "full_photometry"))
            continue
        # Graceful fallback to catalog_store metadata if historical JSON is not cached locally yet
        meta = None
        if catalog_store is not None and hasattr(catalog_store, "get_meta"):
            try:
                meta = catalog_store.get_meta(canon)
            except Exception:
                meta = None
        if meta:
            loaded.append((canon, meta, [], "metadata_only"))
            warnings.append(
                f"{canon} exists in the catalog index, but its full photometry JSON is not cached locally yet; "
                "peak luminosity comparison uses catalog metadata while phase-aligned light-curve points are unavailable."
            )
        else:
            missing_names.append(raw)

    if len(loaded) < 2:
        return {"error": f"Need at least 2 valid events to compare; missing: {missing_names}"}

    # Choose best common optical band if none specified
    chosen_band = req_band
    if not chosen_band:
        band_presence: Dict[str, int] = {}
        band_total: Dict[str, int] = {}
        for _, _, pts, _ in loaded:
            per_ev: Dict[str, int] = {}
            for p in pts:
                per_ev[p["band"]] = per_ev.get(p["band"], 0) + 1
            for b, cnt in per_ev.items():
                if b in FILTER_TABLE:
                    band_presence[b] = band_presence.get(b, 0) + 1
                    band_total[b] = band_total.get(b, 0) + cnt
        if band_presence:
            chosen_band = max(band_presence.keys(), key=lambda b: (band_presence[b], band_total[b]))

    profiles: List[Dict[str, Any]] = []
    all_sources: Dict[str, List[dict]] = {}
    for canon, ev_data, pts, phot_status in loaded:
        z, z_err = _first_float(ev_data, "redshift")
        ps = _photometric_summary(ev_data, z, z_err)
        band_pts = [p for p in pts if p["band"] == chosen_band] if chosen_band else pts
        used_band = chosen_band if len(band_pts) >= 3 else (ps["peak_band"] or chosen_band)
        if len(band_pts) < 3 and used_band:
            band_pts = [p for p in pts if p["band"] == used_band]

        bazin = None
        if len(band_pts) >= 5:
            try:
                bf = fit_bazin_lightcurve(canon, ev_data, band=used_band)
                if isinstance(bf, dict) and not bf.get("error"):
                    bazin = bf
            except Exception:
                bazin = None

        t_max = (bazin.get("t_max") if bazin and bazin.get("t_max") is not None else ps["peak_mjd"])
        mu = ps["distance_modulus"]
        ebv = ps["mw_ebv"] or 0.0
        r_lam = FILTER_TABLE.get(used_band or "r", (6231.0, 2.29, 0.0))[1]
        a_band = r_lam * ebv

        grid = _interpolate_phase_grid(band_pts, t_max, z or 0.0, mu, a_band) if (t_max is not None and band_pts) else {}
        profiles.append({
            "name": canon,
            "claimed_type": _first_val(ev_data, "claimedtype") or "Unclassified",
            "photometry_status": phot_status,
            "redshift": z,
            "band_used": used_band,
            "points_in_band": len(band_pts),
            "t_max_mjd": t_max,
            "m_peak": bazin.get("m_peak") if bazin else ps["m_peak"],
            "M_peak": bazin.get("M_peak") if (bazin and bazin.get("M_peak") is not None) else ps["M_peak"],
            "M_peak_err": ps["M_peak_err"],
            "delta_m15": bazin.get("delta_m15") if bazin else None,
            "tau_rise_days": bazin.get("tau_rise") if bazin else None,
            "tau_fall_days": bazin.get("tau_fall") if bazin else None,
            "reduced_chi2": bazin.get("reduced_chi2") if bazin else None,
            "phase_scale": "absolute_M" if mu is not None else "apparent_m",
            "rest_frame_phase_grid": grid,
        })
        all_sources[canon] = _extract_sources(ev_data, limit=5)

    # Pairwise comparisons against the first (reference) event
    ref = profiles[0]
    comparisons: List[Dict[str, Any]] = []
    for other in profiles[1:]:
        d_m = round(other["M_peak"] - ref["M_peak"], 3) if (other["M_peak"] is not None and ref["M_peak"] is not None) else None
        d_dm15 = round(other["delta_m15"] - ref["delta_m15"], 3) if (other["delta_m15"] is not None and ref["delta_m15"] is not None) else None
        d_trise = round(other["tau_rise_days"] - ref["tau_rise_days"], 2) if (other["tau_rise_days"] is not None and ref["tau_rise_days"] is not None) else None
        d_tfall = round(other["tau_fall_days"] - ref["tau_fall_days"], 2) if (other["tau_fall_days"] is not None and ref["tau_fall_days"] is not None) else None

        overlap_diffs = []
        if ref["phase_scale"] == other["phase_scale"]:
            for ph_k, v_ref in ref["rest_frame_phase_grid"].items():
                v_oth = other["rest_frame_phase_grid"].get(ph_k)
                if v_ref is not None and v_oth is not None:
                    overlap_diffs.append(v_oth - v_ref)
        rms_diff = round(math.sqrt(sum(d * d for d in overlap_diffs) / len(overlap_diffs)), 3) if overlap_diffs else None

        band_mismatch = bool(
            ref.get("band_used") and other.get("band_used") and ref["band_used"] != other["band_used"]
        )
        if band_mismatch:
            warnings.append(
                f"Cross-band comparison warning: {ref['name']} uses '{ref['band_used']}' while "
                f"{other['name']} uses '{other['band_used']}'. Magnitude deltas and RMS include intrinsic color differences."
            )

        summary_bits = []
        if band_mismatch:
            summary_bits.append(f"CROSS-BAND WARNING ({ref['band_used']} vs {other['band_used']})")
        if d_m is not None:
            brighter = "brighter" if d_m < 0 else "fainter"
            summary_bits.append(f"{other['name']} is {abs(d_m):.2f} mag {brighter} at peak than {ref['name']}")
        if d_dm15 is not None:
            faster = "faster" if d_dm15 > 0 else "slower"
            summary_bits.append(f"declines {abs(d_dm15):.2f} mag {faster} in the first 15 rest-frame days")
        if rms_diff is not None:
            summary_bits.append(f"RMS separation across {len(overlap_diffs)} overlapping phases = {rms_diff:.2f} mag")

        comparisons.append({
            "reference": ref["name"],
            "compared": other["name"],
            "reference_band": ref.get("band_used"),
            "compared_band": other.get("band_used"),
            "band_mismatch": band_mismatch,
            "delta_M_peak_mag": d_m,
            "delta_dm15_mag": d_dm15,
            "delta_tau_rise_days": d_trise,
            "delta_tau_fall_days": d_tfall,
            "overlapping_phase_bins": len(overlap_diffs),
            "rms_phase_diff_mag": rms_diff,
            "interpretation": "; ".join(summary_bits) if summary_bits else "Insufficient overlapping photometry for quantitative comparison.",
        })

    return {
        "band_selected": chosen_band,
        "events": profiles,
        "pairwise_comparisons": comparisons,
        "missing_events": missing_names,
        "warnings": warnings,
        "methodology": {
            "description": (
                "Aligns photometry to rest-frame phase = (MJD - t_max)/(1 + z), subtracts Flat Lambda-CDM "
                "distance modulus and Schlafly & Finkbeiner (2011) MW band extinction, fits Bazin et al. (2009) "
                "analytic light-curve profiles, and computes pairwise parameter deltas and overlapping-phase RMS."
            ),
            "phase_grid_days": _PHASE_GRID,
        },
        "uncertainty": {
            "per_event_M_peak_err": {p["name"]: p["M_peak_err"] for p in profiles},
            "per_event_bazin_chi2": {p["name"]: p["reduced_chi2"] for p in profiles},
            "notes": "Linear phase interpolation is restricted to brackets <= 12 rest-frame days; K-corrections and host extinction are not applied.",
        },
        "sources": all_sources,
        "underlying_observations": {
            p["name"]: {"band": p["band_used"], "points": p["points_in_band"], "t_max_mjd": p["t_max_mjd"]}
            for p in profiles
        },
    }


# ---------------------------------------------------------------------------
# 5. evaluate_hypothesis
# ---------------------------------------------------------------------------

def _classify_hypothesis_template(hypothesis: str) -> str:
    h = (hypothesis or "").lower()
    if any(k in h for k in ("csm", "circumstellar", "iin", "flash", "interaction", "shell", "rebrighten")):
        return "csm_interaction"
    if any(k in h for k in ("slsn", "superluminous", "magnetar", "pair-instability", "pisn")):
        return "slsn_magnetar"
    if any(k in h for k in ("fbot", "fast", "kilonova", "rapid", "ultra-stripped", "cow")):
        return "fast_transient"
    if any(k in h for k in ("dust", "extinction", "redden", "obscur")):
        return "heavy_host_dust"
    if any(k in h for k in ("tde", "tidal disruption", "nuclear")):
        return "tde"
    if any(k in h for k in ("ii-p", "iip", "plateau", "red supergiant", "rsg")):
        return "type_iip_plateau"
    if any(k in h for k in ("type ia", "normal ia", "standard candle", "thermonuclear", "chandrasekhar")):
        return "normal_type_ia"
    return "general_audit"


def evaluate_hypothesis(
    name: str,
    hypothesis: str,
    resolve_event: Callable[[str], Tuple[Optional[str], Optional[str]]],
    load_event_data: Callable[[str], Optional[dict]],
) -> Dict[str, Any]:
    """Evaluate whether observational evidence supports or contradicts a scientific hypothesis."""
    if not (hypothesis or "").strip():
        return {"error": "Missing required parameter 'hypothesis'."}

    resolved, _ = resolve_event(name)
    canon = resolved or name.strip()
    ev_data = load_event_data(canon)
    if not ev_data:
        return {"error": f"Supernova '{name}' not found."}

    template = _classify_hypothesis_template(hypothesis)
    claimed_type = _first_val(ev_data, "claimedtype") or "Unclassified"
    family = _canonical_class_family(claimed_type)
    z, z_err = _first_float(ev_data, "redshift")
    ps = _photometric_summary(ev_data, z, z_err)

    bazin = None
    if ps["detection_count"] >= 5:
        try:
            bf = fit_bazin_lightcurve(canon, ev_data)
            if isinstance(bf, dict) and not bf.get("error"):
                bazin = bf
        except Exception:
            bazin = None

    sed = None
    if ps["detection_count"] >= 6 and len(ps["bands"]) >= 2:
        try:
            sd = compute_bolometric_sed(canon, ev_data)
            if isinstance(sd, dict) and not sd.get("error"):
                sed = sd
        except Exception:
            sed = None

    spec_lines = None
    if len(ev_data.get("spectra") or []) > 0:
        try:
            sl = measure_spectral_lines(canon, ev_data, epoch_index=0)
            if isinstance(sl, dict) and not sl.get("error"):
                spec_lines = sl
        except Exception:
            spec_lines = None

    m_abs = (bazin.get("M_peak") if bazin and bazin.get("M_peak") is not None else ps["M_peak"])
    dm15 = bazin.get("delta_m15") if bazin else None
    tau_rise = bazin.get("tau_rise") if bazin else None
    detected_lines = [
        str(ln.get("line") or ln.get("name") or "")
        for ln in ((spec_lines or {}).get("lines") or [])
        if ln.get("detected")
    ]
    t_eff_peak = None
    if sed and isinstance(sed.get("epochs"), list) and sed["epochs"]:
        temps = [e.get("T_eff_K") for e in sed["epochs"] if e.get("T_eff_K") is not None]
        if temps:
            t_eff_peak = round(max(temps), 1)

    tests: List[Dict[str, Any]] = []
    missing_obs: List[str] = []

    def add_test(criterion: str, measured: Any, expected: str, status: str, uncertainty: Any = None) -> None:
        tests.append({
            "criterion": criterion,
            "measured_value": measured,
            "expected_if_true": expected,
            "status": status,  # "supports" | "contradicts" | "untested"
            "uncertainty": uncertainty,
        })

    if template == "csm_interaction":
        if family == "IIn" or "csm" in claimed_type.lower():
            add_test("Spectroscopic class", claimed_type, "IIn / CSM-interacting subtype", "supports")
        elif family != "Unclassified":
            add_test("Spectroscopic class", claimed_type, "IIn / CSM-interacting subtype", "contradicts")
        else:
            add_test("Spectroscopic class", "Unclassified", "IIn / narrow H-alpha", "untested")
            missing_obs.append("Medium-resolution optical spectrum around H-alpha (6563 A) to test for narrow CSM lines.")

        if ps["rebrightening_mag"] >= 0.4:
            add_test("Post-peak rebrightening", f"{ps['rebrightening_mag']:.2f} mag", ">= 0.4 mag", "supports")
        elif ps["fade_rate_mag_per_day"] is not None:
            st = "supports" if ps["fade_rate_mag_per_day"] <= 0.025 else "contradicts"
            add_test("Slow decline / CSM power", f"{ps['fade_rate_mag_per_day']:.3f} mag/d", "<= 0.025 mag/d", st)
        else:
            add_test("Late-time photometric evolution", None, "Slow decline or rebrightening", "untested")
            missing_obs.append("Late-time optical photometry (+30 to +120 d) to detect CSM-powered flattening or rebrightening.")

        if m_abs is not None:
            st = "supports" if m_abs <= -18.5 else "contradicts"
            add_test("Peak luminosity", m_abs, "M_peak <= -18.5", st, ps["M_peak_err"])
        else:
            add_test("Peak luminosity", None, "M_peak <= -18.5", "untested")

        if detected_lines:
            has_ha = any("h-alpha" in d.lower() for d in detected_lines)
            add_test("H-alpha feature", detected_lines, "H-alpha present", "supports" if has_ha else "contradicts")
        else:
            missing_obs.append("Early/mid-phase spectrum to check H-alpha and flash-ionization lines (He II 4686, N III).")

    elif template == "normal_type_ia":
        add_test("Spectroscopic class", claimed_type, "Type Ia", "supports" if family == "Ia" else ("untested" if family == "Unclassified" else "contradicts"))
        if m_abs is not None:
            add_test("Peak absolute magnitude", m_abs, "[-19.8, -18.5]", "supports" if (-19.8 <= m_abs <= -18.5) else "contradicts", ps["M_peak_err"])
        else:
            add_test("Peak absolute magnitude", None, "[-19.8, -18.5]", "untested")
            missing_obs.append("Spectroscopic redshift z to compute absolute magnitude M_peak.")
        if dm15 is not None:
            add_test("Rest-frame delta_m15", dm15, "[0.8, 1.7] mag", "supports" if (0.8 <= dm15 <= 1.7) else "contradicts", bazin.get("reduced_chi2") if bazin else None)
        else:
            add_test("Rest-frame delta_m15", None, "[0.8, 1.7] mag", "untested")
            missing_obs.append("Multi-epoch photometry around peak (+0 to +20 d) for Bazin delta_m15 fit.")
        if detected_lines:
            has_si = any("si ii" in d.lower() for d in detected_lines)
            add_test("Si II 6355 absorption", detected_lines, "Si II present, H-alpha absent", "supports" if has_si else "contradicts")
        else:
            missing_obs.append("Near-peak optical spectrum to verify Si II 6355 A absorption.")

    elif template == "slsn_magnetar":
        if m_abs is not None:
            add_test("Superluminous peak", m_abs, "M_peak <= -20.5", "supports" if m_abs <= -20.5 else "contradicts", ps["M_peak_err"])
        else:
            add_test("Superluminous peak", None, "M_peak <= -20.5", "untested")
            missing_obs.append("Spectroscopic redshift z to verify superluminous M_peak <= -20.5.")
        if tau_rise is not None:
            add_test("Broad rise timescale", tau_rise, "tau_rise >= 12 d", "supports" if tau_rise >= 12.0 else "contradicts")
        else:
            add_test("Broad rise timescale", None, "tau_rise >= 12 d", "untested")
        if t_eff_peak is not None:
            add_test("Hot blackbody SED", f"{t_eff_peak} K", "T_eff >= 10000 K", "supports" if t_eff_peak >= 10000.0 else "contradicts")
        else:
            missing_obs.append("Multi-band UV/optical photometry (g, r, u/UVOT) to measure blackbody T_eff.")

    elif template == "fast_transient":
        if ps["rise_rate_mag_per_day"] is not None:
            add_test("Rapid rise rate (same-band)", ps["rise_rate_mag_per_day"], ">= 0.45 mag/d", "supports" if ps["rise_rate_mag_per_day"] >= 0.45 else "contradicts")
        else:
            add_test("Rapid rise rate (same-band)", None, ">= 0.45 mag/d", "untested")
            missing_obs.append("Pre-peak same-band high-cadence photometry to constrain rise timescale.")
        if ps["fade_rate_mag_per_day"] is not None:
            add_test("Rapid decline rate (same-band)", ps["fade_rate_mag_per_day"], ">= 0.15 mag/d", "supports" if ps["fade_rate_mag_per_day"] >= 0.15 else "contradicts")
        elif dm15 is not None:
            add_test("Fast delta_m15", dm15, ">= 2.0 mag", "supports" if dm15 >= 2.0 else "contradicts")
        else:
            add_test("Rapid decline rate (same-band)", None, ">= 0.15 mag/d", "untested")
        if ps["peak_color_g_minus_r"] is not None:
            add_test("Blue near-peak color (g-r)", ps["peak_color_g_minus_r"], "(g-r) <= 0.1 mag", "supports" if ps["peak_color_g_minus_r"] <= 0.1 else "contradicts")
        elif t_eff_peak is not None:
            add_test("Hot blackbody temperature", f"{t_eff_peak} K", "T_eff >= 12000 K", "supports" if t_eff_peak >= 12000.0 else "contradicts")
        else:
            add_test("Blue color / hot SED", None, "(g-r) <= 0.1 mag or T_eff >= 12000 K", "untested")
            missing_obs.append("Simultaneous multi-band (g, r, u/UV) photometry near peak to verify blue color / hot blackbody required for FBOT.")

    elif template == "heavy_host_dust":
        env = CLASS_REFERENCE_ENVELOPES.get(family)
        if m_abs is not None and env:
            faint = m_abs > env["m_abs_range"][1] + 0.3
            add_test("Faint M_peak vs class", m_abs, f"> {env['m_abs_range'][1] + 0.3:.2f}", "supports" if faint else "contradicts", ps["M_peak_err"])
        else:
            add_test("Faint M_peak vs class", m_abs, "Fainter than canonical class", "untested")
        if ps["peak_color_g_minus_r"] is not None:
            add_test("Red near-peak (g-r) color", ps["peak_color_g_minus_r"], "(g-r) >= 0.4 mag", "supports" if ps["peak_color_g_minus_r"] >= 0.4 else "contradicts")
        else:
            add_test("Red near-peak (g-r) color", None, "(g-r) >= 0.4 mag", "untested")
            missing_obs.append("Simultaneous g and r (or B and V) photometry near peak plus high-res Na I D spectroscopy.")

    elif template == "type_iip_plateau":
        add_test("Spectroscopic class", claimed_type, "Type II / II-P", "supports" if family == "II" else ("untested" if family == "Unclassified" else "contradicts"))
        if ps["fade_rate_mag_per_day"] is not None:
            add_test("Plateau decline rate", ps["fade_rate_mag_per_day"], "<= 0.03 mag/d", "supports" if ps["fade_rate_mag_per_day"] <= 0.03 else "contradicts")
        else:
            add_test("Plateau decline rate", None, "<= 0.03 mag/d", "untested")
        if m_abs is not None:
            add_test("Peak luminosity", m_abs, "[-18.8, -15.0]", "supports" if (-18.8 <= m_abs <= -15.0) else "contradicts", ps["M_peak_err"])
        if detected_lines:
            has_ha = any("h-alpha" in d.lower() for d in detected_lines)
            add_test("H-alpha P-Cygni feature", detected_lines, "H-alpha present", "supports" if has_ha else "contradicts")

    elif template == "tde":
        add_test("Spectroscopic class", claimed_type, "TDE", "supports" if family == "TDE" else ("untested" if family == "Unclassified" else "contradicts"))
        if t_eff_peak is not None:
            add_test("Hot UV/blue blackbody", f"{t_eff_peak} K", "T_eff >= 15000 K", "supports" if t_eff_peak >= 15000.0 else "contradicts")
        else:
            add_test("Hot UV/blue blackbody", None, "T_eff >= 15000 K", "untested")
            missing_obs.append("Swift UVOT UV photometry and astrometric host-nucleus offset (< 0.5 arcsec) measurement.")
        if m_abs is not None:
            add_test("Peak luminosity", m_abs, "[-21.5, -18.0]", "supports" if (-21.5 <= m_abs <= -18.0) else "contradicts", ps["M_peak_err"])

    else:
        # General quantitative audit for custom hypotheses
        add_test("Catalog classification", claimed_type, "Context for custom hypothesis", "untested")
        add_test("Peak absolute magnitude M_peak", m_abs, "Measured baseline", "untested", ps["M_peak_err"])
        add_test("Bazin delta_m15", dm15, "Measured baseline", "untested")
        add_test("Detected spectral lines", detected_lines or None, "Measured baseline", "untested")
        missing_obs.append("Custom hypothesis has no built-in template; use the quantitative measurements above or rephrase using physical terms (CSM, Ia, SLSN, FBOT, II-P, dust, TDE).")

    n_sup = sum(1 for t in tests if t["status"] == "supports")
    n_con = sum(1 for t in tests if t["status"] == "contradicts")
    n_tot = n_sup + n_con
    n_all = max(1, len(tests))
    tested_ratio = round(n_tot / n_all, 2)

    if n_tot == 0:
        verdict = "inconclusive"
        evidence_score = 0.0
    elif n_con == 0 and n_sup >= 2 and tested_ratio >= 0.5:
        verdict = "supported"
        evidence_score = round(min(0.9, (0.45 + 0.15 * n_sup) * tested_ratio), 2)
    elif n_sup == 0 and n_con >= 2 and tested_ratio >= 0.5:
        verdict = "contradicted"
        evidence_score = round(min(0.9, (0.45 + 0.15 * n_con) * tested_ratio), 2)
    elif n_sup > n_con:
        verdict = "partially_supported"
        evidence_score = round(min(0.75, (0.35 + 0.40 * (n_sup / n_tot)) * tested_ratio), 2)
    elif n_con > n_sup:
        verdict = "contradicted" if n_con >= 2 else "weakly_contradicted"
        evidence_score = round(min(0.75, (0.35 + 0.40 * (n_con / n_tot)) * tested_ratio), 2)
    else:
        verdict = "inconclusive"
        evidence_score = round(0.35 * tested_ratio, 2)

    return {
        "event": canon,
        "hypothesis": hypothesis,
        "template_matched": template,
        "verdict": verdict,
        "evidence_score": evidence_score,
        "confidence": evidence_score,
        "confidence_note": "Heuristic evidence-coverage score scaled by fraction of criteria actually testable; NOT a calibrated Bayesian posterior probability.",
        "criteria_tested_ratio": tested_ratio,
        "tests_evaluated": tests,
        "supporting_count": n_sup,
        "contradicting_count": n_con,
        "missing_observations_needed": missing_obs,
        "methodology": {
            "description": (
                "Maps natural-language astrophysical hypotheses to falsifiable observational criteria "
                "evaluated directly against event photometry, Flat Lambda-CDM absolute magnitude, "
                "Bazin light-curve parameters, multi-band blackbody SED temperature, and rest-frame spectral lines."
            ),
            "supported_templates": [
                "csm_interaction", "normal_type_ia", "slsn_magnetar",
                "fast_transient", "type_iip_plateau", "heavy_host_dust", "tde",
            ],
        },
        "uncertainty": {
            "M_peak_err": ps["M_peak_err"],
            "bazin_reduced_chi2": bazin.get("reduced_chi2") if bazin else None,
            "data_completeness": {
                "phot_detections": ps["detection_count"],
                "bands": ps["bands"],
                "spectra_count": len(ev_data.get("spectra") or []),
                "has_redshift": z is not None,
            },
        },
        "sources": _extract_sources(ev_data, limit=10),
        "underlying_observations": {
            "claimed_type": claimed_type,
            "redshift": z,
            "m_peak": ps["m_peak"],
            "M_peak": m_abs,
            "delta_m15": dm15,
            "tau_rise": tau_rise,
            "rise_rate_mag_per_day": ps["rise_rate_mag_per_day"],
            "fade_rate_mag_per_day": ps["fade_rate_mag_per_day"],
            "rebrightening_mag": ps["rebrightening_mag"],
            "peak_color_g_minus_r": ps["peak_color_g_minus_r"],
            "sed_T_eff_peak_K": t_eff_peak,
            "detected_spectral_lines": detected_lines,
        },
    }
