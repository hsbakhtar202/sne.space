"""arXiv Atom API client for public supernova literature citations.

Free, public, no API key required. Queries ``export.arxiv.org/api/query`` for
astrophysics papers (``astro-ph``) mentioning a classified supernova designation
and caches results locally under ``ingest/cache/arxiv/``.
"""
from __future__ import annotations

import json
import logging
import os
import re
import time
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Dict, List, Optional

logger = logging.getLogger(__name__)

from ingest.cache_paths import cache_dir as _cache_dir

CACHE_DIR = _cache_dir("arxiv")
_DEFAULT_TTL_S = 14 * 86400
_ATOM_NS = {"a": "http://www.w3.org/2005/Atom"}


def search_arxiv_papers(
    object_name: str,
    max_results: int = 3,
    timeout: float = 6.0,
    use_cache: bool = True,
    max_cache_age: Optional[int] = _DEFAULT_TTL_S,
) -> List[Dict[str, str]]:
    """Return up to ``max_results`` astro-ph arXiv papers explicitly mentioning ``object_name``."""
    raw = str(object_name or "").strip()
    if not raw or not raw.upper().startswith("SN"):
        # Only search arXiv for classified supernovae to avoid spurious matches on bare AT codes.
        return []
    bare = raw[2:].strip()
    if len(bare) < 5 or not bare[:4].isdigit():
        return []

    cache_file = CACHE_DIR / f"{raw}.json"
    if use_cache and cache_file.is_file():
        try:
            fresh = True
            if max_cache_age is not None:
                fresh = (time.time() - cache_file.stat().st_mtime) <= max_cache_age
            if fresh:
                cached = json.loads(cache_file.read_text(encoding="utf-8"))
                if isinstance(cached, list):
                    return cached
        except Exception:
            pass

    query = f'cat:astro-ph* AND (all:"SN {bare}" OR all:"SN{bare}")'
    url = "https://export.arxiv.org/api/query?" + urllib.parse.urlencode({
        "search_query": query,
        "max_results": str(max_results),
        "sortBy": "submittedDate",
        "sortOrder": "descending",
    })
    req = urllib.request.Request(
        url,
        headers={"User-Agent": "sne.space/literature-enrich (https://sne.space)"},
    )
    papers: List[Dict[str, str]] = []
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            if resp.status != 200:
                return []
            xml_txt = resp.read().decode("utf-8", errors="replace")
        root = ET.fromstring(xml_txt)
        for entry in root.findall("a:entry", _ATOM_NS):
            link_id = (entry.findtext("a:id", "", _ATOM_NS) or "").strip()
            title = re.sub(r"\s+", " ", (entry.findtext("a:title", "", _ATOM_NS) or "")).strip()
            summary = re.sub(r"\s+", " ", (entry.findtext("a:summary", "", _ATOM_NS) or "")).strip()
            # Guard against fuzzy matches: require the exact bare code in title or abstract.
            if bare.lower() not in (title + " " + summary).lower():
                continue
            m_id = re.search(r"(\d{4}\.\d{4,5})(?:v\d+)?$", link_id)
            arxiv_id = m_id.group(1) if m_id else ""
            if not arxiv_id:
                continue
            authors = [
                (au.findtext("a:name", "", _ATOM_NS) or "").strip()
                for au in entry.findall("a:author", _ATOM_NS)
            ]
            authors = [a for a in authors if a]
            year = (entry.findtext("a:published", "", _ATOM_NS) or "")[:4]
            if len(authors) > 2:
                ref = f"{authors[0].split()[-1]} et al. ({year})"
            elif len(authors) == 2:
                ref = f"{authors[0].split()[-1]} & {authors[1].split()[-1]} ({year})"
            elif authors:
                ref = f"{authors[0].split()[-1]} ({year})"
            else:
                ref = f"arXiv:{arxiv_id}"
            papers.append({
                "arxiv_id": arxiv_id,
                "name": f"arXiv:{arxiv_id}",
                "reference": f"{ref} — {title[:90]}",
                "url": f"https://arxiv.org/abs/{arxiv_id}",
            })
        if use_cache:
            CACHE_DIR.mkdir(parents=True, exist_ok=True)
            tmp = cache_file.with_name(f".{cache_file.name}.tmp.{os.getpid()}")
            tmp.write_text(json.dumps(papers), encoding="utf-8")
            os.replace(tmp, cache_file)
    except Exception as exc:
        logger.debug("arXiv lookup failed for %s: %s", raw, exc)
    return papers
