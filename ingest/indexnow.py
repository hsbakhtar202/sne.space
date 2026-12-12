"""IndexNow client for instant URL submission to Bing, DuckDuckGo, Yandex, Seznam, Naver, and Yep.

Protocol spec: https://www.indexnow.org/documentation
- Key verification file must be served at ``https://<host>/<key>.txt`` containing ``<key>``.
- POST ``https://api.indexnow.org/indexnow`` with JSON body:
  ``{"host": ..., "key": ..., "keyLocation": ..., "urlList": [...]}`` (max 10,000 URLs/request).
"""
from __future__ import annotations

import argparse
import json
import logging
import os
import sqlite3
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Iterable, Sequence

logger = logging.getLogger(__name__)

DEFAULT_HOST = "sne.space"
DEFAULT_BASE_URL = "https://sne.space"
DEFAULT_INDEXNOW_KEY = "b7e4c9a2d1f68304a5c2e9f1b8d37640"
INDEXNOW_ENDPOINT = "https://api.indexnow.org/indexnow"
MAX_URLS_PER_BATCH = 10000
COOLDOWN_SECONDS = 6 * 3600  # Do not re-ping the same URL more than once every 6h

_RECENT_LOCK = threading.Lock()
_RECENT_SUBMITTED: dict[str, float] = {}


def get_indexnow_key() -> str:
    """Return the active IndexNow verification key (env override or stable default)."""
    raw = (os.environ.get("SNE_INDEXNOW_KEY") or "").strip()
    if raw and all(c.isalnum() or c == "-" for c in raw) and 8 <= len(raw) <= 128:
        return raw
    return DEFAULT_INDEXNOW_KEY


def indexnow_enabled() -> bool:
    """Return False only if explicitly disabled via SNE_INDEXNOW_ENABLED=0."""
    flag = (os.environ.get("SNE_INDEXNOW_ENABLED") or "1").strip().lower()
    return flag not in ("0", "false", "no", "off")


def build_event_urls(
    names: Iterable[str],
    *,
    include_story: bool = False,
    base_url: str = DEFAULT_BASE_URL,
) -> list[str]:
    """Convert canonical event names into clean, de-duplicated canonical sne.space URLs."""
    urls: list[str] = []
    seen: set[str] = set()
    base = base_url.rstrip("/")
    for raw in names:
        nm = str(raw or "").strip()
        if not nm or "<" in nm or ">" in nm or "\n" in nm or "\r" in nm:
            continue
        quoted = urllib.parse.quote(nm, safe="")
        cockpit = f"{base}/sne/{quoted}/"
        if cockpit not in seen:
            seen.add(cockpit)
            urls.append(cockpit)
        if include_story:
            story = f"{base}/sne/{quoted}/story"
            if story not in seen:
                seen.add(story)
                urls.append(story)
    return urls


def submit_urls(
    urls: Sequence[str],
    *,
    host: str = DEFAULT_HOST,
    base_url: str = DEFAULT_BASE_URL,
    endpoint: str = INDEXNOW_ENDPOINT,
    timeout: float = 15.0,
    respect_cooldown: bool = True,
) -> dict:
    """Submit a list of URLs to IndexNow in batches of up to 10,000.

    Returns a summary dict with ``submitted``, ``batches``, ``statuses``, and ``errors``.
    Never raises on network errors so callers on ingest loops stay safe.
    """
    if not indexnow_enabled():
        return {"enabled": False, "submitted": 0, "batches": 0, "statuses": [], "errors": []}

    now = time.time()
    clean_urls: list[str] = []
    seen: set[str] = set()
    with _RECENT_LOCK:
        # Prune old cooldown entries occasionally
        if len(_RECENT_SUBMITTED) > 25000:
            cutoff = now - COOLDOWN_SECONDS
            stale = [k for k, ts in _RECENT_SUBMITTED.items() if ts < cutoff]
            for k in stale:
                _RECENT_SUBMITTED.pop(k, None)
        for u in urls:
            s = str(u or "").strip()
            if not s or s in seen:
                continue
            if respect_cooldown and (now - _RECENT_SUBMITTED.get(s, 0.0)) < COOLDOWN_SECONDS:
                continue
            seen.add(s)
            clean_urls.append(s)

    if not clean_urls:
        return {"enabled": True, "submitted": 0, "batches": 0, "statuses": [], "errors": []}

    key = get_indexnow_key()
    key_location = f"{base_url.rstrip('/')}/{key}.txt"
    statuses: list[int] = []
    errors: list[str] = []
    submitted = 0

    for i in range(0, len(clean_urls), MAX_URLS_PER_BATCH):
        batch = clean_urls[i : i + MAX_URLS_PER_BATCH]
        payload = json.dumps(
            {
                "host": host,
                "key": key,
                "keyLocation": key_location,
                "urlList": batch,
            }
        ).encode("utf-8")
        req = urllib.request.Request(
            endpoint,
            data=payload,
            method="POST",
            headers={
                "Content-Type": "application/json; charset=utf-8",
                "User-Agent": "sne.space-indexnow/1.0 (+https://sne.space)",
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                code = int(getattr(resp, "status", 200))
                statuses.append(code)
                if 200 <= code < 300:
                    submitted += len(batch)
                    with _RECENT_LOCK:
                        ts = time.time()
                        for u in batch:
                            _RECENT_SUBMITTED[u] = ts
                else:
                    errors.append(f"HTTP {code}")
        except urllib.error.HTTPError as exc:
            statuses.append(int(exc.code))
            try:
                err_body = exc.read(300).decode("utf-8", errors="replace").strip()
            except Exception:
                err_body = str(exc)
            errors.append(f"HTTP {exc.code}: {err_body}")
            logger.warning("[IndexNow] batch submit HTTP %s: %s", exc.code, err_body)
        except Exception as exc:
            errors.append(str(exc))
            logger.warning("[IndexNow] batch submit failed: %s", exc)

    return {
        "enabled": True,
        "key_location": key_location,
        "submitted": submitted,
        "batches": len(statuses) or (1 if errors else 0),
        "statuses": statuses,
        "errors": errors,
    }


def submit_event_names_async(names: Sequence[str], *, include_story: bool = False) -> None:
    """Fire-and-forget daemon submission for newly published/updated events."""
    if not names or not indexnow_enabled():
        return
    urls = build_event_urls(names, include_story=include_story)
    if not urls:
        return

    def _run() -> None:
        res = submit_urls(urls, respect_cooldown=True)
        if res.get("submitted"):
            logger.info(
                "[IndexNow] pushed %d URLs (statuses=%s)",
                res["submitted"],
                res.get("statuses"),
            )

    threading.Thread(target=_run, name="indexnow-submit", daemon=True).start()


def collect_priority_urls(limit: int = 500, *, include_stories: bool = True) -> list[str]:
    """Collect core hub pages + freshest/richest events from CatalogStore for batch IndexNow push."""
    urls: list[str] = [
        f"{DEFAULT_BASE_URL}/",
        f"{DEFAULT_BASE_URL}/radar",
        f"{DEFAULT_BASE_URL}/docs",
        f"{DEFAULT_BASE_URL}/faq",
        f"{DEFAULT_BASE_URL}/about/",
    ]
    root = Path(__file__).resolve().parent.parent
    db_candidates: list[Path] = []
    try:
        from serve import data_paths as _dp
        db_candidates.append(_dp.resolve_output_dir() / ".index" / "catalog.db")
        db_candidates.append(_dp.resolve_runtime_dir() / "catalog.db")
    except Exception:
        pass
    db_candidates.append(root / "serve/www/astrocats/astrocats/supernovae/output/.index/catalog.db")
    db_candidates.append(root / "serve/www/assets/catalog.db")

    names: list[str] = []
    for db_path in db_candidates:
        if not db_path.is_file():
            continue
        try:
            conn = sqlite3.connect(str(db_path), timeout=5.0)
            conn.execute("PRAGMA query_only=ON")
            try:
                rows = conn.execute(
                    """
                    SELECT name, phot, spec, type
                    FROM events
                    ORDER BY
                      CASE WHEN sort_date >= '2026' THEN 3
                           WHEN spec > 0 AND phot >= 10 THEN 2
                           WHEN phot >= 10 OR (type != '' AND lower(type) NOT IN ('?', '—', 'unclassified', 'candidate')) THEN 1
                           ELSE 0 END DESC,
                      (CASE WHEN spec > 0 THEN 1 ELSE 0 END) DESC,
                      phot DESC,
                      sort_date DESC
                    LIMIT ?
                    """,
                    (max(1, int(limit)),),
                ).fetchall()
            finally:
                conn.close()
            if rows:
                for nm, phot, spec, ctype in rows:
                    if nm:
                        names.append(str(nm))
                break
        except Exception as exc:
            logger.warning("[IndexNow] failed reading %s: %s", db_path, exc)

    urls.extend(build_event_urls(names, include_story=include_stories))
    return urls


def main() -> None:
    ap = argparse.ArgumentParser(description="Submit sne.space URLs to IndexNow")
    ap.add_argument("--limit", type=int, default=500, help="Number of newest events to push")
    ap.add_argument("--no-stories", action="store_true", help="Only push cockpit URLs")
    ap.add_argument("--dry-run", action="store_true", help="Print count and sample URLs without posting")
    args = ap.parse_args()

    urls = collect_priority_urls(limit=args.limit, include_stories=not args.no_stories)
    if args.dry_run:
        print(f"Key: {get_indexnow_key()}")
        print(f"Would submit {len(urls)} URLs. Sample:", urls[:10])
        return
    res = submit_urls(urls, respect_cooldown=False)
    print(json.dumps(res, indent=2))


if __name__ == "__main__":
    main()
