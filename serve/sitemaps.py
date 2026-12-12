"""Sitemap Generator and Sharding Engine for sne.space.

Respects Google's 50,000 URLs per sitemap hard limit by sharding 110,000+ supernovae
into chronological epochs, plus a dedicated story/magazine sitemap index.
"""
from __future__ import annotations

import datetime
import gzip
import json
import logging
import sqlite3
import threading
import time
import urllib.parse
from pathlib import Path
from typing import Dict, List, Optional
from xml.sax.saxutils import escape as xml_escape

logger = logging.getLogger(__name__)

BASE_URL = "https://sne.space"
ROOT_DIR = Path(__file__).resolve().parent.parent
CATALOG_PATH = ROOT_DIR / "serve/www/astrocats/astrocats/supernovae/output/catalog.min.json"

try:
    import data_paths as _data_paths
except Exception:
    try:
        from serve import data_paths as _data_paths
    except Exception:
        _data_paths = None

# In-memory byte cache for generated sitemaps
_CACHE: Dict[str, bytes] = {}
_CACHE_LOCK = threading.Lock()
_CACHE_KEY: Optional[tuple] = None
_CACHE_BUILT_AT: float = 0.0
_CACHE_MIN_REFRESH_SECONDS: float = 900.0


def _publish_rev_token() -> str:
    candidates: list[Path] = []
    if _data_paths is not None:
        try:
            candidates.append(_data_paths.runtime_asset_path("publish_revision_seq.txt"))
        except Exception:
            pass
    candidates.append(ROOT_DIR / "serve/www/assets/publish_revision_seq.txt")
    for p in candidates:
        try:
            if p.is_file():
                return p.read_text(encoding="utf-8", errors="replace").strip()
        except OSError:
            continue
    return ""


def _read_events_from_catalog_db() -> List[Dict]:
    """Read live event rows directly from the published SQLite CatalogStore."""
    db_candidates: list[Path] = []
    if _data_paths is not None:
        try:
            db_candidates.append(_data_paths.resolve_output_dir() / ".index" / "catalog.db")
        except Exception:
            pass
        try:
            db_candidates.append(_data_paths.resolve_runtime_dir() / "catalog.db")
        except Exception:
            pass
    db_candidates.append(ROOT_DIR / "serve/www/assets/catalog.db")

    seen: set[Path] = set()
    for db_path in db_candidates:
        try:
            resolved = db_path.resolve()
        except OSError:
            resolved = db_path
        if resolved in seen or not db_path.is_file():
            continue
        seen.add(resolved)
        try:
            conn = sqlite3.connect(str(db_path), timeout=5.0)
            conn.execute("PRAGMA query_only=ON")
            try:
                rows = conn.execute("SELECT name, date, phot, type FROM events").fetchall()
            finally:
                conn.close()
            if rows:
                return [
                    {
                        "name": str(r[0]),
                        "discoverdate": str(r[1] or ""),
                        "photometry": int(r[2] or 0),
                        "claimedtype": [{"value": str(r[3])}] if r[3] else [],
                    }
                    for r in rows
                    if r[0]
                ]
        except Exception as exc:
            logger.warning("Failed reading catalog.db for sitemaps (%s): %s", db_path, exc)
    return []


def _load_json_or_gz(path: Path) -> List[Dict]:
    try:
        if path.suffix == ".gz":
            with gzip.open(path, "rt", encoding="utf-8") as fh:
                data = json.load(fh)
        else:
            data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, list) else []
    except Exception as exc:
        logger.warning("Failed reading %s for sitemaps: %s", path, exc)
        return []


def _get_catalog_events() -> List[Dict]:
    """Load lightweight event summaries from live CatalogStore or catalog.min.json(.gz)."""
    # 1. Preferred: live SQLite CatalogStore (always reflects latest TNS/Rochester ingests)
    db_events = _read_events_from_catalog_db()
    if db_events:
        return db_events

    # 2. Fallback: catalog.min.json or catalog.min.json.gz under SNE_DATA_DIR / baked tree
    roots: list[Path] = []
    if _data_paths is not None:
        try:
            roots.append(_data_paths.resolve_output_dir())
        except Exception:
            pass
    roots.append(CATALOG_PATH.parent)
    roots.append(ROOT_DIR / "vendor/astrocats/astrocats/supernovae/output")

    events: List[Dict] = []
    for root in roots:
        for fname in ("catalog.min.json", "catalog.min.json.gz"):
            cand = root / fname
            if cand.is_file():
                events = _load_json_or_gz(cand)
                if events:
                    break
        if events:
            break

    # Merge recent-catalog.min.json when falling back to base archive
    recent_candidates: list[Path] = []
    if _data_paths is not None:
        try:
            recent_candidates.append(_data_paths.runtime_asset_path("recent-catalog.min.json"))
        except Exception:
            pass
    recent_candidates.append(ROOT_DIR / "serve/www/assets/recent-catalog.min.json")

    by_name: dict[str, Dict] = {}
    for ev in events:
        nm = ev.get("name")
        if isinstance(nm, list) and nm:
            nm = nm[0].get("value") if isinstance(nm[0], dict) else str(nm[0])
        if nm:
            by_name[str(nm)] = ev
    for rec_path in recent_candidates:
        if rec_path.is_file():
            for ev in _load_json_or_gz(rec_path):
                nm = ev.get("name")
                if isinstance(nm, list) and nm:
                    nm = nm[0].get("value") if isinstance(nm[0], dict) else str(nm[0])
                if nm:
                    by_name[str(nm)] = ev
            break

    return list(by_name.values()) if by_name else events


def _extract_year(event: Dict) -> int:
    """Extract discovery year from event dict."""
    d = event.get("discoverdate", [{}])
    val = ""
    if isinstance(d, list) and d:
        val = d[0].get("value", "") if isinstance(d[0], dict) else str(d[0])
    elif isinstance(d, str):
        val = d
    if val:
        try:
            return int(val.replace("-", "/").split("/")[0].split(".")[0])
        except (ValueError, IndexError):
            pass
    # Fallback: extract year from name if standard IAU pattern SNYYYY... or ATYYYY...
    name = event.get("name", "")
    if isinstance(name, list) and name:
        name = name[0].get("value", "") if isinstance(name[0], dict) else str(name[0])
    if name.startswith(("SN", "AT")) and len(name) >= 6 and name[2:6].isdigit():
        return int(name[2:6])
    return 0


def _extract_iso_date(event: Dict) -> str:
    """Extract YYYY-MM-DD discovery date if valid, else empty string."""
    d = event.get("discoverdate", "")
    val = ""
    if isinstance(d, list) and d:
        val = d[0].get("value", "") if isinstance(d[0], dict) else str(d[0])
    elif isinstance(d, str):
        val = d
    val = val.strip().replace("/", "-")
    parts = val.split("-")
    if len(parts) >= 3 and len(parts[0]) == 4 and parts[0].isdigit() and parts[1].isdigit() and parts[2][:2].isdigit():
        return f"{parts[0]}-{parts[1].zfill(2)}-{parts[2][:2].zfill(2)}"
    return ""


def build_sitemaps() -> Dict[str, bytes]:
    """Generate all sitemap shards and the sitemap index."""
    today_str = datetime.date.today().isoformat()
    events = _get_catalog_events()

    # Buckets (all safely under Google's 50,000 URL / 50MB per-sitemap hard limits):
    # 1. historical_1: < 2015 (~28k)
    # 2. historical_2: 2015-2019 (~28k)
    # 3. modern_1: 2020-2021 (~39k)
    # 4. modern_2: 2022-2024 (~13k)
    # 5. current: 2025-2029+ (~3k, sorted newest-first with <lastmod> + core pages)
    # 6. stories: high-value consumer dossiers (sorted richest & newest first, capped at 45k)

    MAX_URLS_PER_SHARD = 45000

    buckets: Dict[str, List[str]] = {
        "historical_1": [],
        "historical_2": [],
        "modern_1": [],
        "modern_2": [],
    }
    current_items: List[tuple[str, str]] = []  # (iso_date, safe_name)
    story_candidates: List[tuple[int, int, str]] = []  # (score, year, safe_name)

    for ev in events:
        name = ev.get("name")
        if isinstance(name, list) and name:
            name = name[0].get("value") if isinstance(name[0], dict) else str(name[0])
        if not name:
            continue
        raw_name = str(name).strip()
        # Skip malformed legacy HTML anchor names (e.g. '<a id="ASASSN-15og">...</a>')
        if not raw_name or "<" in raw_name or ">" in raw_name or "\n" in raw_name or "\r" in raw_name:
            continue

        safe_name = urllib.parse.quote(raw_name, safe="")
        year = _extract_year(ev)
        iso_date = _extract_iso_date(ev)

        if year < 2015:
            if len(buckets["historical_1"]) < MAX_URLS_PER_SHARD:
                buckets["historical_1"].append(safe_name)
        elif year <= 2019:
            if len(buckets["historical_2"]) < MAX_URLS_PER_SHARD:
                buckets["historical_2"].append(safe_name)
        elif year <= 2021:
            if len(buckets["modern_1"]) < MAX_URLS_PER_SHARD:
                buckets["modern_1"].append(safe_name)
        elif year <= 2024:
            if len(buckets["modern_2"]) < MAX_URLS_PER_SHARD:
                buckets["modern_2"].append(safe_name)
        else:
            current_items.append((iso_date or f"{year}-01-01", safe_name))

        # High-interest transients get Story Mode indexing
        photo_count = 0
        p = ev.get("photometry")
        if isinstance(p, list):
            photo_count = len(p)
        elif isinstance(p, int):
            photo_count = p

        claimed = ev.get("claimedtype", [{}])
        c_type = claimed[0].get("value", "") if isinstance(claimed, list) and claimed else ""
        has_type = bool(c_type and c_type not in ("?", "—", "unclassified", "Candidate"))

        if year >= 2020 or photo_count >= 10 or has_type:
            richness = (1000 if has_type else 0) + min(photo_count, 500)
            story_candidates.append((year, richness, safe_name))

    # Sort current newest-first so crawlers hit the freshest discoveries first
    current_items.sort(key=lambda t: (t[0], t[1]), reverse=True)
    current_items = current_items[: MAX_URLS_PER_SHARD - 10]

    # Sort stories newest & richest first so Googlebot crawls top dossiers first
    story_candidates.sort(key=lambda t: (t[0], t[1]), reverse=True)
    buckets["stories"] = [s[2] for s in story_candidates[:MAX_URLS_PER_SHARD]]

    results: Dict[str, bytes] = {}

    if current_items:
        xml_lines = [
            '<?xml version="1.0" encoding="UTF-8"?>',
            '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
        ]
        for core_path, core_prio in (("/", "1.0"), ("/radar", "0.95"), ("/board", "0.85"), ("/docs", "0.8"), ("/faq", "0.8")):
            xml_lines.append(
                f"  <url><loc>{xml_escape(BASE_URL + core_path)}</loc>"
                f"<lastmod>{today_str}</lastmod><changefreq>daily</changefreq>"
                f"<priority>{core_prio}</priority></url>"
            )
        for iso_d, n in current_items:
            loc = xml_escape(f"{BASE_URL}/sne/{n}/")
            lastmod_tag = f"<lastmod>{iso_d}</lastmod>" if iso_d else ""
            xml_lines.append(
                f"  <url><loc>{loc}</loc>{lastmod_tag}<changefreq>daily</changefreq><priority>0.9</priority></url>"
            )
        xml_lines.append("</urlset>")
        results["sitemap_current.xml"] = "\n".join(xml_lines).encode("utf-8")

    # Build remaining urlsets (never emit an empty <urlset> with 0 <url> tags,
    # which Google Search Console rejects as "Missing XML tag: url")
    for shard_name, names in buckets.items():
        if not names:
            continue
        xml_lines = [
            '<?xml version="1.0" encoding="UTF-8"?>',
            '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
        ]
        is_story = shard_name == "stories"
        freq = "monthly"
        prio = "0.8" if is_story else "0.6"

        for n in names:
            loc = xml_escape(f"{BASE_URL}/sne/{n}/story" if is_story else f"{BASE_URL}/sne/{n}/")
            xml_lines.append(
                f"  <url><loc>{loc}</loc><changefreq>{freq}</changefreq><priority>{prio}</priority></url>"
            )
        xml_lines.append("</urlset>")
        results[f"sitemap_{shard_name}.xml"] = "\n".join(xml_lines).encode("utf-8")

    # Build root sitemapindex (only reference populated shards)
    shard_order = [
        "sitemap_current.xml",
        "sitemap_stories.xml",
        "sitemap_modern_2.xml",
        "sitemap_modern_1.xml",
        "sitemap_historical_2.xml",
        "sitemap_historical_1.xml",
    ]
    populated_shards = [s for s in shard_order if s in results]
    if populated_shards:
        index_lines = [
            '<?xml version="1.0" encoding="UTF-8"?>',
            '<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
        ]
        for s in populated_shards:
            index_lines.append(
                f"  <sitemap><loc>{BASE_URL}/{s}</loc><lastmod>{today_str}</lastmod></sitemap>"
            )
        index_lines.append("</sitemapindex>")
        results["sitemap.xml"] = "\n".join(index_lines).encode("utf-8")

    return results


def invalidate_sitemap_cache() -> None:
    """Clear cached sitemap XML bytes."""
    global _CACHE, _CACHE_KEY, _CACHE_BUILT_AT
    with _CACHE_LOCK:
        _CACHE = {}
        _CACHE_KEY = None
        _CACHE_BUILT_AT = 0.0


def get_sitemap(filename: str) -> Optional[bytes]:
    """Retrieve sitemap bytes from memory cache, refreshing daily or on publish revision changes
    (rate-limited by _CACHE_MIN_REFRESH_SECONDS so active ingest loops never thrash CPU)."""
    global _CACHE, _CACHE_KEY, _CACHE_BUILT_AT
    today = datetime.date.today()
    cache_key = (today, _publish_rev_token())
    clean_name = filename.lstrip("/")
    now = time.time()
    with _CACHE_LOCK:
        day_changed = _CACHE_KEY is None or _CACHE_KEY[0] != today
        rev_changed = _CACHE_KEY != cache_key and (now - _CACHE_BUILT_AT) >= _CACHE_MIN_REFRESH_SECONDS
        if not _CACHE or day_changed or rev_changed:
            built = build_sitemaps()
            # Never serve or cache an empty 0-URL sitemap while DB is still initializing
            has_urls = any(
                b"<loc>" in v for k, v in built.items() if k != "sitemap.xml"
            )
            if has_urls:
                _CACHE = built
                _CACHE_KEY = cache_key
                _CACHE_BUILT_AT = now
        return _CACHE.get(clean_name)
