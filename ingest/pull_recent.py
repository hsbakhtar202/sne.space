"""Pull classified supernovae from the public TNS search CSV and write catalog files."""
from __future__ import annotations

import csv
import html
import io
import json
import os
import re
import sys
import threading
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from ingest.coordinates import ra_dec_to_deg
from ingest.manager import (
    SUPERNOVAE_OUTPUT,
    atomic_write_json,
    get_target_repo_folder,
    mirror_event_to_runtime,
)
from ingest.tns import build_event_dict
from ingest import provider_quota

import time

ROOT = Path(__file__).resolve().parent.parent
# ``recent-events.json`` is mutable runtime data written on every ingest run and
# read by the homepage. It lives in the persistent runtime directory so a redeploy
# cannot reset it to its build-time snapshot. See serve/data_paths.py.
try:
    from serve.data_paths import runtime_write_path as _runtime_write_path
except ImportError:  # running as a script with ingest/ on sys.path
    import sys as _sys

    _sys.path.insert(0, str(ROOT))
    from serve.data_paths import runtime_write_path as _runtime_write_path

def _recent_events_path() -> Path:
    return _runtime_write_path("recent-events.json")


RECENT_PATH = _recent_events_path()


PAGE_SIZE = 100


def _atomic_write_text(path: Path, text: str) -> None:
    """Write text to ``path`` atomically so a crash cannot truncate a published file.

    ``RECENT_PATH`` and ``recent-catalog.min.json`` are read directly by the web
    server on every homepage request. A partial write during a deploy or OOM kill
    left the homepage serving a truncated JSON file. Write to a sibling temp file
    on the same filesystem and ``os.replace`` into position.
    """
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.tmp.{os.getpid()}.{threading.get_ident()}")
    try:
        tmp.write_text(text, encoding="utf-8")
        os.replace(tmp, path)
    except Exception:
        if tmp.exists():
            try:
                tmp.unlink()
            except Exception:
                pass
        raise


_LAST_PULL_DIAG: dict[str, object] = {
    "source": "none",
    "tns_error": None,
    "fallback_error": None,
    "rows_tns": 0,
    "rows_fallback": 0,
}


def get_last_pull_diagnostics() -> dict[str, object]:
    """Return a snapshot of the most recent pull_recent() fetch diagnostics."""
    return dict(_LAST_PULL_DIAG)


def _tns_search_base() -> str:
    """Allow E2E / staging to point TNS search at a fixture mock."""
    return (os.environ.get("SNE_TNS_SEARCH_BASE") or "https://www.wis-tns.org/search").rstrip("?")


def _fetch_page(url: str) -> list[dict[str, str]]:
    """Fetch one TNS search page, honouring 429 reset headers."""
    from ingest.tns_spectra import TNS_USER_AGENT

    # Rewrite production TNS host when a fixture base is configured.
    fixture_base = os.environ.get("SNE_TNS_SEARCH_BASE", "").strip()
    if fixture_base and "wis-tns.org/search" in url:
        q = url.split("?", 1)[1] if "?" in url else ""
        url = fixture_base + (("?" + q) if q else "")
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": TNS_USER_AGENT,
            "Accept": "text/csv,text/plain,application/xhtml+xml,*/*",
            "Accept-Language": "en-US,en;q=0.9",
            "Referer": "https://www.wis-tns.org/search",
        },
    )
    for attempt in range(4):
        try:
            provider_quota.acquire("tns")
            with urllib.request.urlopen(req, timeout=60) as resp:
                status = getattr(resp, "status", 200)
                ctype = resp.headers.get("Content-Type", "")
                text = resp.read().decode("utf-8", errors="replace")
            provider_quota.record_success("tns")
            reader = csv.DictReader(io.StringIO(text))
            fieldnames = list(reader.fieldnames or [])
            if "Name" not in fieldnames:
                snippet = re.sub(r"\s+", " ", text[:180]).strip()
                raise RuntimeError(
                    f"TNS returned non-CSV (status={status}, ct={ctype}, fields={fieldnames[:4]}): {snippet}"
                )
            return list(reader)
        except urllib.error.HTTPError as e:
            if e.code == 429:
                try:
                    reset_sec = float(e.headers.get("x-rate-limit-reset", e.headers.get("Retry-After", "20"))) + 1.0
                except (ValueError, TypeError):
                    reset_sec = 20.0 * (attempt + 1)
                provider_quota.record_429("tns", reset_sec)
                print(f"[TNS Search] Rate limit active. Sleeping {reset_sec:.1f}s for reset...", flush=True)
                time.sleep(reset_sec)
                continue
            body_snip = ""
            try:
                body_snip = re.sub(r"\s+", " ", e.read(160).decode("utf-8", errors="replace")).strip()
            except Exception:
                pass
            raise RuntimeError(f"HTTP {e.code} {e.reason}: {body_snip}" if body_snip else f"HTTP {e.code} {e.reason}") from e
    raise RuntimeError("TNS search exhausted 429 retries")


def _strip_html(raw: str) -> str:
    return html.unescape(re.sub(r"<[^>]+>", "", raw or "")).strip()


def _rochester_date_to_ut(raw_date: str) -> str:
    """Convert Rochester date ('2026/12/10.293' or '2026/12/10') to 'YYYY-MM-DD HH:MM:SS'."""
    s = (raw_date or "").strip().replace("-", "/")
    m = re.match(r"^(\d{4})/(\d{1,2})/(\d{1,2})(?:\.(\d+))?", s)
    if not m:
        return ""
    y, mo, d = int(m.group(1)), int(m.group(2)), int(m.group(3))
    frac = float("0." + m.group(4)) if m.group(4) else 0.0
    secs = int(round(frac * 86400)) % 86400
    hh, rem = divmod(secs, 3600)
    mm, ss = divmod(rem, 60)
    return f"{y:04d}-{mo:02d}-{d:02d} {hh:02d}:{mm:02d}:{ss:02d}"


def _infer_reporter_from_aliases(aka: str) -> str:
    s = (aka or "").upper()
    for prefix, label in (
        ("ATLAS", "ATLAS"),
        ("ZTF", "ZTF"),
        ("ASASSN", "ASAS-SN"),
        ("GOTO", "GOTO"),
        ("MASTER", "MASTER"),
        ("PS", "Pan-STARRS"),
        ("GAIA", "GaiaAlerts"),
        ("LSST", "LSST"),
        ("SAGUARO", "SAGUARO"),
        ("BLACKGEM", "BlackGEM"),
    ):
        if prefix in s:
            return label
    return "TNS"


def _normalize_rochester_name_and_type(raw_name: str, raw_type: str) -> tuple[str, str]:
    nm = raw_name.strip()
    t = raw_type.strip()
    if t.lower() in ("unk", "unknown", "n/a", "-", "?", ""):
        t_clean = ""
    else:
        t_clean = t
    if nm.upper().startswith(("AT", "SN")):
        prefix = nm[:2].upper()
        bare = nm[2:].strip()
    else:
        bare = nm
        prefix = "SN" if t_clean else "AT"
    if t_clean and prefix == "AT":
        prefix = "SN"
    # Match TNS Obj. Type conventions ('SN Ia', 'SN II', 'SLSN-I', 'TDE', ...)
    if t_clean:
        low = t_clean.lower()
        if not (low.startswith(("sn ", "slsn", "tde", "lrt", "ilrt", "kilonova", "frb", "agn", "cv"))):
            t_clean = f"SN {t_clean}"
    return f"{prefix} {bare}", t_clean


def _clean_rochester_mag(raw_mag: str) -> str:
    s = re.sub(r"[^0-9.]", "", (raw_mag or "").strip())
    if not s:
        return ""
    try:
        v = float(s)
        return f"{v:.3f}".rstrip("0").rstrip(".") if 0.0 < v < 35.0 else ""
    except ValueError:
        return ""


def _parse_rochester_snactive(html_text: str, cutoff_iso: str) -> dict[str, dict[str, str]]:
    """Parse active classified supernovae from Rochester Astronomy's snactive.html."""
    out: dict[str, dict[str, str]] = {}
    for tr in re.findall(r"<tr[^>]*>(.*?)</tr>", html_text, flags=re.IGNORECASE | re.DOTALL):
        if "novae.html" in tr.lower():
            continue
        tds = re.findall(r"<td[^>]*>(.*?)</td>", tr, flags=re.IGNORECASE | re.DOTALL)
        if len(tds) < 13:
            continue
        raw_name = _strip_html(tds[0])
        if not re.match(r"^(?:AT|SN)?\s*20\d{2}[a-z]{1,5}$", raw_name, flags=re.IGNORECASE):
            continue
        host = _strip_html(tds[1])
        if host.lower() in ("none", "n/a", "anon."):
            host = ""
        ra = _strip_html(tds[2])
        dec = _strip_html(tds[3])
        raw_type = _strip_html(tds[7])
        if raw_type.lower() in ("cv", "nova", "egn", "varstar", "lbv", "agn", "qso"):
            continue
        z = _strip_html(tds[8])
        if z.lower() in ("n/a", "none", "-", "?"):
            z = ""
        mag = _clean_rochester_mag(_strip_html(tds[9]) or _strip_html(tds[5]))
        disc_ut = _rochester_date_to_ut(_strip_html(tds[11]) or _strip_html(tds[10]))
        if not disc_ut or disc_ut[:10] < cutoff_iso:
            continue
        disc_by = _strip_html(tds[12])
        aka = _strip_html(tds[13]) if len(tds) > 13 else ""
        full_name, obj_type = _normalize_rochester_name_and_type(raw_name, raw_type)
        out[full_name] = {
            "Name": full_name,
            "RA": ra,
            "DEC": dec,
            "Obj. Type": obj_type,
            "Redshift": z,
            "Host Name": host,
            "Discovery Date (UT)": disc_ut,
            "Discovery Mag/Flux": mag,
            "Discovery Filter": "",
            "Sender": disc_by or _infer_reporter_from_aliases(aka),
            "Reporting Group/s": disc_by or _infer_reporter_from_aliases(aka),
            "Disc. Internal Name": aka,
            "Discovery Bibcode": "",
        }
    return out


def _parse_rochester_sndate(html_text: str, cutoff_iso: str, max_rows: int = 250) -> list[dict[str, str]]:
    """Parse newest-first discoveries from Rochester Astronomy's sndate.html."""
    rows: list[dict[str, str]] = []
    seen: set[str] = set()
    for tr in re.findall(r"<tr[^>]*>(.*?)</tr>", html_text, flags=re.IGNORECASE | re.DOTALL):
        if "novae.html" in tr.lower():
            continue
        tds = re.findall(r"<td[^>]*>(.*?)</td>", tr, flags=re.IGNORECASE | re.DOTALL)
        if len(tds) < 11:
            continue
        ra = _strip_html(tds[0])
        dec = _strip_html(tds[1])
        disc_ut = _rochester_date_to_ut(_strip_html(tds[2]))
        if not disc_ut:
            continue
        if disc_ut[:10] < cutoff_iso:
            break  # sndate.html is newest-first
        host = _strip_html(tds[6])
        if host.lower() in ("none", "n/a", "anon."):
            host = ""
        raw_type = _strip_html(tds[7])
        if raw_type.lower() in ("cv", "nova", "egn", "varstar", "lbv", "agn", "qso"):
            continue
        mag = _clean_rochester_mag(_strip_html(tds[8]) or _strip_html(tds[9]))
        raw_name = _strip_html(tds[10])
        if not re.match(r"^(?:AT|SN)?\s*20\d{2}[a-z]{1,5}$", raw_name, flags=re.IGNORECASE):
            continue
        aka = _strip_html(tds[11]) if len(tds) > 11 else ""
        full_name, obj_type = _normalize_rochester_name_and_type(raw_name, raw_type)
        if full_name in seen:
            continue
        seen.add(full_name)
        reporter = _infer_reporter_from_aliases(aka)
        rows.append({
            "Name": full_name,
            "RA": ra,
            "DEC": dec,
            "Obj. Type": obj_type,
            "Redshift": "",
            "Host Name": host,
            "Discovery Date (UT)": disc_ut,
            "Discovery Mag/Flux": mag,
            "Discovery Filter": "",
            "Sender": reporter,
            "Reporting Group/s": reporter,
            "Disc. Internal Name": aka,
            "Discovery Bibcode": "",
        })
        if len(rows) >= max_rows:
            break
    return rows


def _gap_days_since_last_recent(default_days: int = 7) -> int:
    """Days elapsed since the newest event currently in recent-events.json.

    When the site has been stale (e.g. 33 days behind), expanding the catch-up
    window automatically backfills every missing transient since the last
    published date instead of leaving a multi-week hole.
    """
    try:
        path = _recent_events_path()
        if not path.is_file():
            return default_days
        raw = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(raw, list) or not raw:
            return default_days
        newest_str = ""
        for card in raw:
            if isinstance(card, dict):
                d = str(card.get("date") or "").strip().replace("/", "-")[:10]
                if len(d) == 10 and d > newest_str:
                    newest_str = d
        if not newest_str:
            return default_days
        newest_dt = datetime.strptime(newest_str, "%Y-%m-%d").date()
        gap = (datetime.now(timezone.utc).date() - newest_dt).days
        return max(default_days, min(120, gap + 2))
    except Exception:
        return default_days


def fetch_rochester_fallback(days: int = 40, max_rows: int = 5000) -> list[dict[str, str]]:
    """Fallback public TNS mirror (Rochester Astronomy) when wis-tns.org blocks the host IP.

    Streams ``sndate.html`` (newest-first) until ``cutoff`` is passed (capped at
    6 MB) and reads ``snactive.html`` (~2.8 MB, classified SNe with redshifts
    and discoverers), returning every transient in the catch-up window as
    TNS-compatible row dicts.
    """
    from ingest.tns_spectra import TNS_USER_AGENT

    cutoff = (datetime.now(timezone.utc).date() - timedelta(days=days)).isoformat()
    cutoff_slash = cutoff.replace("-", "/")
    headers = {"User-Agent": TNS_USER_AGENT, "Accept": "text/html,*/*"}

    active_by_name: dict[str, dict[str, str]] = {}
    try:
        req_a = urllib.request.Request("https://www.rochesterastronomy.org/snimages/snactive.html", headers=headers)
        with urllib.request.urlopen(req_a, timeout=30) as r:
            active_html = r.read(4 * 1024 * 1024).decode("utf-8", errors="replace")
        active_by_name = _parse_rochester_snactive(active_html, cutoff)
    except Exception as exc:
        _LAST_PULL_DIAG["fallback_error"] = f"snactive: {exc}"
        print(f"[Rochester Fallback] snactive failed: {exc}", flush=True)

    date_rows: list[dict[str, str]] = []
    try:
        req_d = urllib.request.Request("https://www.rochesterastronomy.org/snimages/sndate.html", headers=headers)
        chunks: list[bytes] = []
        total_bytes = 0
        max_bytes = 6 * 1024 * 1024
        with urllib.request.urlopen(req_d, timeout=30) as r:
            while total_bytes < max_bytes:
                blk = r.read(512 * 1024)
                if not blk:
                    break
                chunks.append(blk)
                total_bytes += len(blk)
                # Stop streaming once we have passed the cutoff date (newest-first)
                tail_dates = re.findall(rb"<td>(20\d{2}/\d{2}/\d{2})\.\d+</td>", blk)
                if tail_dates and tail_dates[-1].decode("ascii", errors="ignore") < cutoff_slash:
                    break
        date_html = b"".join(chunks).decode("utf-8", errors="replace")
        date_rows = _parse_rochester_sndate(date_html, cutoff, max_rows=max_rows)
    except Exception as exc:
        prev = _LAST_PULL_DIAG.get("fallback_error")
        _LAST_PULL_DIAG["fallback_error"] = f"{prev}; sndate: {exc}" if prev else f"sndate: {exc}"
        print(f"[Rochester Fallback] sndate failed: {exc}", flush=True)

    # Merge: enrich date_rows with active metadata (redshift, discoverer, type)
    merged: dict[str, dict[str, str]] = {}
    for row in date_rows:
        bare = row["Name"].split(" ", 1)[-1]
        merged[bare] = row
    for row in active_by_name.values():
        bare = row["Name"].split(" ", 1)[-1]
        if bare in merged:
            dst = merged[bare]
            if row["Obj. Type"]:
                dst["Obj. Type"] = row["Obj. Type"]
                dst["Name"] = row["Name"]
            if row["Redshift"]:
                dst["Redshift"] = row["Redshift"]
            if row["Sender"] and row["Sender"] != "TNS":
                dst["Sender"] = row["Sender"]
                dst["Reporting Group/s"] = row["Sender"]
            if row["Host Name"] and not dst["Host Name"]:
                dst["Host Name"] = row["Host Name"]
            if row["Disc. Internal Name"] and not dst["Disc. Internal Name"]:
                dst["Disc. Internal Name"] = row["Disc. Internal Name"]
        else:
            merged[bare] = row

    all_rows = list(merged.values())
    all_rows.sort(key=lambda r: r.get("Discovery Date (UT)", ""), reverse=True)
    if len(all_rows) > max_rows:
        half = max(1, max_rows // 2)
        classified_rows = [r for r in all_rows if r.get("Obj. Type")]
        unclassified_rows = [r for r in all_rows if not r.get("Obj. Type")]
        out = unclassified_rows[:half] + classified_rows[: max_rows - min(half, len(unclassified_rows))]
        out.sort(key=lambda r: r.get("Discovery Date (UT)", ""), reverse=True)
    else:
        out = all_rows
    if out:
        _LAST_PULL_DIAG["fallback_error"] = None
    print(
        f"[Rochester Fallback] {len(out)} transients "
        f"(classified={sum(1 for r in out if r.get('Obj. Type'))}, "
        f"active={len(active_by_name)}, recent={len(date_rows)}, window={days}d)",
        flush=True,
    )
    return out


def fetch_classified(days: int = 40, max_pages: int = 40) -> list[dict[str, str]]:
    """Fetch every classified supernova in the trailing window.

    TNS returns results newest-first and caps a page at PAGE_SIZE rows. Reading
    only page 0 silently drops the oldest events in the window, and because the
    window slides forward each day those dropped events fall out of reach for
    good. Walk the pages until a short page is returned.
    """
    end = datetime.now(timezone.utc).date()
    start = end - timedelta(days=days)
    rows: list[dict[str, str]] = []
    seen: set[str] = set()
    for page in range(max_pages):
        query = urllib.parse.urlencode({
            "classified_sne": "1",
            "date_start[date]": start.isoformat(),
            "date_end[date]": end.isoformat(),
            "format": "csv",
            "num_page": str(PAGE_SIZE),
            "page": str(page),
        })
        try:
            batch = _fetch_page(f"{_tns_search_base()}?{query}")
        except Exception as exc:
            _LAST_PULL_DIAG["tns_error"] = f"classified page {page}: {exc}"
            print(f"[TNS Search] page {page} failed: {exc}", flush=True)
            break
        for row in batch:
            key = (row.get("Name") or "").strip()
            if key and key not in seen:
                seen.add(key)
                rows.append(row)
        if len(batch) < PAGE_SIZE:
            break
        time.sleep(1.0)
    print(f"[TNS Search] {len(rows)} classified rows for {start} -> {end}", flush=True)
    return rows


def fetch_recent_discoveries(days: int = 7, max_pages: int = 5) -> list[dict[str, str]]:
    """Fetch every recent TNS transient, classified or not.

    ``classified_sne=1`` only surfaces objects that already have a public
    classification report. Those reports land days after discovery, so a
    classified-only feed has a built-in multi-day blind spot: brand-new real
    transients exist on TNS but stay invisible here until someone classifies
    them. This lane keeps the discovery list current so tomorrow's events show
    up tomorrow.
    """
    end = datetime.now(timezone.utc).date()
    start = end - timedelta(days=days)
    rows: list[dict[str, str]] = []
    seen: set[str] = set()
    for page in range(max_pages):
        query = urllib.parse.urlencode({
            "date_start[date]": start.isoformat(),
            "date_end[date]": end.isoformat(),
            "format": "csv",
            "num_page": str(PAGE_SIZE),
            "page": str(page),
        })
        try:
            batch = _fetch_page(f"{_tns_search_base()}?{query}")
        except Exception as exc:
            if not _LAST_PULL_DIAG.get("tns_error"):
                _LAST_PULL_DIAG["tns_error"] = f"discovery page {page}: {exc}"
            print(f"[TNS Discovery] page {page} failed: {exc}", flush=True)
            break
        for row in batch:
            key = (row.get("Name") or "").strip()
            if key and key not in seen:
                seen.add(key)
                rows.append(row)
        if len(batch) < PAGE_SIZE:
            break
        time.sleep(1.0)
    print(f"[TNS Discovery] {len(rows)} transients for {start} -> {end}", flush=True)
    return rows


def _row(item: dict[str, str]) -> dict[str, str] | None:
    full = item.get("Name", "").strip()
    if not full or not item.get("RA") or not item.get("DEC") or not item.get("Discovery Date (UT)"):
        return None
    prefix, bare = full.split(" ", 1) if " " in full else ("SN", full)
    try:
        ra_deg, dec_deg = ra_dec_to_deg(item.get("RA", ""), item.get("DEC", ""))
    except Exception:
        return None
    return {
        "name_prefix": prefix,
        "name": bare,
        "ra": f"{ra_deg:.8f}",
        "declination": f"{dec_deg:.8f}",
        "type": item.get("Obj. Type", ""),
        "redshift": item.get("Redshift", ""),
        "reporters": item.get("Sender", "") or item.get("Reporting Group/s", ""),
        "reporting_group": item.get("Reporting Group/s", ""),
        "internal_names": item.get("Disc. Internal Name", ""),
        "Discovery_ADS_bibcode": item.get("Discovery Bibcode", ""),
        "discoverydate": item.get("Discovery Date (UT)", ""),
        "discoverymag": item.get("Discovery Mag/Flux", ""),
        "filter": item.get("Discovery Filter", ""),
        "host": (item.get("Host Name") or "").strip(),
    }


def _publish(written: list[dict]) -> None:
    """Replace the homepage recent list. Never publish an empty pull over a good file."""
    if not written:
        print("TNS pull returned no rows; leaving the existing recent list in place", flush=True)
        return
    written.sort(key=lambda r: r["sort"], reverse=True)
    cards = [{k: v for k, v in row.items() if k != "sort"} for row in written[:8]]
    _atomic_write_text(_recent_events_path(), json.dumps(cards, indent=2) + "\n")
    # Prefer catalog rows derived from on-disk event JSON so photolink includes
    # detections + limits and publish_revision is stamped. Fall back to the TNS
    # card only when no event file exists yet.
    from ingest.catalog_publish import event_to_catalog_item, load_event_file
    from ingest.manager import SUPERNOVAE_OUTPUT as _OUT

    catalog_rows = []
    for row in written:
        name = row["name"]
        entry = None
        hits = list(Path(_OUT).glob(f"sne-*/{name}.json")) if _OUT else []
        if hits:
            loaded = load_event_file(hits[0])
            if loaded:
                entry = event_to_catalog_item(loaded[0], loaded[1])
        if entry is None:
            day = row["date"].replace("-", "/")
            s_count = row.get("spectra_count", 0)
            p_count = int(row.get("photo_count") or 0)
            mag = row.get("maxappmag") or row.get("discoverymag") or ""
            mag = str(mag).strip()
            ctype = (row.get("type") or "").strip() or "unclassified"
            mag_entry = []
            if mag:
                kind = "brightest_observed" if p_count >= 2 else "discovery"
                mag_entry = [{"value": mag, "kind": kind}]
            host = (row.get("host") or "").strip()
            z = (row.get("redshift") or "").strip()
            entry = {
                "name": name,
                "alias": [{"value": name}],
                "discoverer": [{"value": row["discoverer"]}],
                "discoverdate": [{"value": day}],
                "maxdate": [{"value": day}],
                "maxappmag": mag_entry,
                "ra": [{"value": row.get("ra", "")}],
                "dec": [{"value": row.get("dec", "")}],
                "claimedtype": [{"value": ctype}],
                "photolink": f"{p_count},0",
                "spectralink": f"{s_count}" if s_count > 0 else "0",
            }
            if host:
                entry["host"] = [{"value": host}]
            if z:
                entry["redshift"] = [{"value": z}]
        catalog_rows.append(entry)
    # Explicit rather than derived from RECENT_PATH.parent so the intent is clear
    # and a future move of one file cannot silently desynchronise the pair.
    # Keep the homepage recent-catalog overlay compact (top 500 newest) while
    # upserting ALL rows (e.g. multi-week catch-up) into CatalogStore.
    catalog_path = _runtime_write_path("recent-catalog.min.json")
    _atomic_write_text(catalog_path, json.dumps(catalog_rows[:500], separators=(",", ":")))
    # Immediate CatalogStore upsert so /api/transients matches homepage SSR.
    # Enrichment later re-publishes with real photometry counts.
    try:
        from ingest.catalog_publish import publish_catalog_items

        pub = publish_catalog_items(catalog_rows)
        print(
            f"[Publish] recent-catalog upserted={pub.get('upserted')} "
            f"items={pub.get('items')} note={pub.get('note')}",
            flush=True,
        )
    except Exception as exc:  # noqa: BLE001
        print(f"[Publish] recent-catalog CatalogStore upsert failed: {exc}", flush=True)
    classified = sum(1 for r in written if r.get("type") and r["type"] != "unclassified")
    print(
        f"Published {len(written)} transients ({classified} classified); "
        f"newest {cards[0]['name']} {cards[0]['date']}",
        flush=True,
    )


def pull_recent(days: int = 40) -> int:
    """Download the newest classified TNS supernovae and refresh the homepage list.

    The homepage file is written from the TNS search rows first while holding
    ``provider_quota.recent_ingest_priority()`` so discovery always outranks
    background backfill. The priority lock is then released before inline
    multi-broker enrichment so ``DurableEnrichmentQueue`` workers (including
    user-triggered ``?enrich=1`` requests) are never starved for 15-30 minutes.
    """
    return _pull_recent_body(days)


def _auto_publish_paths(paths: list[Path]) -> None:
    """Publish ingested event files into overlay + SQLite; durable pending on failure."""
    if not paths:
        return
    try:
        from ingest.publication import publish_event_paths, recover_pending
        # Recover anything left pending from a prior crash first.
        recover_pending()
        result = publish_event_paths(paths)
        print(
            f"[Publish] auto-published {len(paths)} events "
            f"(upserted={result.get('upserted')} state={result.get('state')})",
            flush=True,
        )
    except Exception as exc:  # noqa: BLE001
        print(f"[Publish] automatic publication failed: {exc}", flush=True)


def _pull_recent_body(days: int = 40) -> int:
    _LAST_PULL_DIAG.update({
        "source": "none",
        "tns_error": None,
        "fallback_error": None,
        "rows_tns": 0,
        "rows_fallback": 0,
    })
    # Resume any interrupted publications before discovering new rows.
    try:
        from ingest.publication import recover_pending
        recovered = recover_pending()
        if recovered.get("recovered"):
            print(f"[Publish] recovered {recovered['recovered']} pending publications", flush=True)
    except Exception as exc:  # noqa: BLE001
        print(f"[Publish] recover_pending skipped: {exc}", flush=True)

    def _rows_to_written(raw_items: list[dict[str, str]]) -> tuple[list[dict], list[tuple[str, dict, dict]]]:
        w_out: list[dict] = []
        p_out: list[tuple[str, dict, dict]] = []
        for item in raw_items:
            row = _row(item)
            if row is None:
                continue
            cname_raw = f"{row.get('name_prefix', 'SN')}{row['name']}"
            w_out.append({
                "name": cname_raw,
                "date": row["discoverydate"][:10],
                "type": row.get("type") or "unclassified",
                "discoverer": (row.get("reporters") or "")[:48],
                "ra": item.get("RA", ""),
                "dec": item.get("DEC", ""),
                "discoverymag": (row.get("discoverymag") or "").strip(),
                "maxappmag": "",
                "spectra_count": 0,
                "photo_count": 0,
                "host": (row.get("host") or item.get("Host Name") or "").strip(),
                "redshift": (row.get("redshift") or item.get("Redshift") or "").strip(),
                "sort": row["discoverydate"],
            })
            p_out.append((cname_raw, row, item))
        return w_out, p_out

    # Hold discovery priority ONLY during the fast page-0 TNS discovery pull
    # and initial publish (~3 s) so background enrichment workers (and user
    # ?enrich=1 clicks) are never frozen for 10-15 min while deep TNS pages
    # wait out TNS 429 rate-limit windows.
    gap_days = _gap_days_since_last_recent(default_days=7)
    catchup_days = max(days, gap_days)
    disc_days = max(7, gap_days)
    max_pages = max(1, int(os.environ.get("SNE_TNS_MAX_PAGES", "10")))

    # Broker-first discovery: when no TNS Bot API key is configured and no local
    # test fixture base is set, avoid hammering wis-tns.org/search (which returns
    # HTTP 403 to cloud IPs) and instead pull from Lasair's crossmatch_tns SQL
    # mirror (1 single bulk query for up to 500 TNS rows) + Rochester mirror.
    fixture_base = (os.environ.get("SNE_TNS_SEARCH_BASE") or "").strip()
    has_tns_key = bool((os.environ.get("SNE_TNS_API_KEY") or os.environ.get("TNS_API_KEY") or "").strip())
    force_tns_scrape = (os.environ.get("SNE_FORCE_TNS_SCRAPE") or "").strip().lower() in ("1", "true", "yes")
    broker_first = (not fixture_base) and (not has_tns_key) and (not force_tns_scrape)

    fast_classified: list[dict[str, str]] = []
    fast_discoveries: list[dict[str, str]] = []
    fast_items: list[dict[str, str]] = []

    if broker_first:
        with provider_quota.recent_ingest_priority():
            lasair_rows: list[dict[str, str]] = []
            try:
                from ingest.broker_feeds import fetch_lasair_tns_recent
                lasair_rows = fetch_lasair_tns_recent(days=catchup_days, limit=500)
                if lasair_rows:
                    print(f"[Broker Recent] Lasair crossmatch_tns returned {len(lasair_rows)} rows (0 TNS calls)", flush=True)
            except Exception as exc:
                print(f"[Broker Recent] Lasair crossmatch_tns skipped: {exc}", flush=True)
            fast_items = list(lasair_rows)
            fast_written, _ = _rows_to_written(fast_items)
            if fast_written:
                _publish(fast_written)

        items = list(fast_items)
        known = {(i.get("Name") or "").strip() for i in items}
        disable_fb = (os.environ.get("SNE_DISABLE_ROCHESTER_FALLBACK") or "").strip().lower() in ("1", "true", "yes")
        rochester_rows: list[dict[str, str]] = []
        if not disable_fb:
            try:
                rochester_rows = fetch_rochester_fallback(days=catchup_days, max_rows=5000)
            except Exception as exc:
                _LAST_PULL_DIAG["fallback_error"] = str(exc)
        for r_item in rochester_rows:
            key = (r_item.get("Name") or "").strip()
            if key and key not in known:
                items.append(r_item)
                known.add(key)
        _LAST_PULL_DIAG["rows_fallback"] = len(rochester_rows)
        if fast_items and rochester_rows:
            _LAST_PULL_DIAG["source"] = "lasair_tns+rochester"
        elif fast_items:
            _LAST_PULL_DIAG["source"] = "lasair_tns"
        elif rochester_rows:
            _LAST_PULL_DIAG["source"] = "rochester_fallback"
    else:
        with provider_quota.recent_ingest_priority():
            fast_classified = fetch_classified(days=catchup_days, max_pages=1)
            try:
                fast_discoveries = fetch_recent_discoveries(days=disc_days, max_pages=1)
            except Exception as exc:
                print(f"[TNS Discovery] fast lane skipped: {exc}", flush=True)
                fast_discoveries = []

            fast_items = list(fast_classified)
            fast_known = {(i.get("Name") or "").strip() for i in fast_items}
            for d in fast_discoveries:
                key = (d.get("Name") or "").strip()
                if key and key not in fast_known:
                    fast_items.append(d)
                    fast_known.add(key)
            fast_written, _ = _rows_to_written(fast_items)
            if fast_written:
                _publish(fast_written)

        # Deep pagination & Rochester fallback run OUTSIDE the global priority lock
        # so DurableEnrichmentQueue workers keep draining concurrently.
        if fast_items:
            _LAST_PULL_DIAG["source"] = "tns"
            cls_pages = max(max_pages, min(40, catchup_days)) if max_pages > 1 else 1
            disc_pages = max(min(5, max_pages), min(30, disc_days * 2)) if max_pages > 1 else 1
            items = fetch_classified(days=catchup_days, max_pages=cls_pages) if max_pages > 1 else fast_classified

            # Second lane: recent discoveries regardless of classification, so objects
            # found in the last few days are not invisible while waiting for a report.
            try:
                discoveries = fetch_recent_discoveries(days=disc_days, max_pages=disc_pages) if max_pages > 1 else fast_discoveries
            except Exception as exc:
                print(f"[TNS Discovery] lane skipped: {exc}", flush=True)
                discoveries = fast_discoveries
            known = {(i.get("Name") or "").strip() for i in items}
            for d in discoveries:
                key = (d.get("Name") or "").strip()
                if key and key not in known:
                    items.append(d)
                    known.add(key)
            _LAST_PULL_DIAG["rows_tns"] = len(items)
            print(f"[TNS Recent] {len(items)} rows total ({len(discoveries)} discovery lane, window={catchup_days}d)", flush=True)
        else:
            items = []
            disable_fb = (os.environ.get("SNE_DISABLE_ROCHESTER_FALLBACK") or "").strip().lower() in ("1", "true", "yes")
            if not fixture_base and not disable_fb:
                print(
                    f"[TNS Recent] TNS returned 0 rows (err={_LAST_PULL_DIAG.get('tns_error')}); "
                    f"trying Rochester Astronomy TNS mirror fallback (window={catchup_days}d)...",
                    flush=True,
                )
                items = fetch_rochester_fallback(days=catchup_days, max_rows=5000)
                _LAST_PULL_DIAG["rows_fallback"] = len(items)
                if items:
                    _LAST_PULL_DIAG["source"] = "rochester_fallback"

    written, pending = _rows_to_written(items)
    _publish(written)
    if not written:
        return 0

    by_name = {row["name"]: row for row in written}

    # Load whatever is already on disk first. Enrichment is the expensive part and
    # TNS throttles hard, so only events that are genuinely missing or still have
    # no spectra get another attempt. Without this the loop re-enriches the whole
    # window every cycle and spends its entire budget waiting out 429s, which
    # leaves the newest events (the ones users actually open) unenriched.
    on_disk: dict[str, tuple[Path, dict]] = {}
    for cname_raw, row, item in pending:
        year = int(row["discoverydate"][:4]) if row["discoverydate"][:4].isdigit() else 2026
        dest = get_target_repo_folder(year)
        dest_file = dest / f"{cname_raw}.json"
        if dest_file.is_file():
            try:
                ex_data = json.loads(dest_file.read_text(encoding="utf-8"))
                if ex_data:
                    on_disk[cname_raw] = (dest_file, ex_data)
            except Exception:
                pass

    def _usable_photo_count(body: dict) -> int:
        ph = body.get("photometry") or []
        n = 0
        for pt in ph:
            if not isinstance(pt, dict):
                continue
            if pt.get("upperlimit") or str(pt.get("magnitude", "")).startswith(">"):
                continue
            if pt.get("magnitude") is None:
                continue
            n += 1
        return n

    def _card_fill_from_body(card: dict, body: dict) -> None:
        """Copy table-visible fields from an event body onto a recent-list card."""
        if not isinstance(body, dict) or not card:
            return
        card["spectra_count"] = len(body.get("spectra") or [])
        card["photo_count"] = _usable_photo_count(body)
        ct = body.get("claimedtype") or []
        if ct and isinstance(ct[0], dict) and ct[0].get("value"):
            card["type"] = ct[0]["value"]
        for key, dest in (("ra", "ra"), ("dec", "dec")):
            vals = body.get(key) or []
            if vals and isinstance(vals[0], dict) and vals[0].get("value"):
                card[dest] = vals[0]["value"]
        peak = body.get("maxappmag") or []
        if peak and isinstance(peak[0], dict) and peak[0].get("value"):
            card["maxappmag"] = str(peak[0]["value"])
        else:
            dm = body.get("discoverymag") or []
            if dm and isinstance(dm[0], dict) and dm[0].get("value"):
                card["maxappmag"] = str(dm[0]["value"])
        host = body.get("host") or []
        if host and isinstance(host[0], dict) and host[0].get("value"):
            card["host"] = str(host[0]["value"])
        z = body.get("redshift") or []
        if z and isinstance(z[0], dict) and z[0].get("value"):
            card["redshift"] = str(z[0]["value"])
        elif body.get("hostredshift"):
            hz = body["hostredshift"]
            if isinstance(hz, list) and hz and isinstance(hz[0], dict) and hz[0].get("value"):
                card["redshift"] = str(hz[0]["value"])

    def _needs_enrich(cname_raw: str) -> bool:
        """Re-enrich stubs: missing file, never attempted upstream, or stale (>6h) with sparse data."""
        hit = on_disk.get(cname_raw)
        if hit is None:
            return True
        _path, ex_data = hit
        key = next(iter(ex_data), cname_raw)
        body = ex_data.get(key, {}) if isinstance(ex_data, dict) else {}
        pi = body.get("photometry_ingest") if isinstance(body.get("photometry_ingest"), dict) else {}
        tns_st = (pi.get("tns") or {}).get("status") if isinstance(pi.get("tns"), dict) else None
        al_st = (pi.get("alerce") or {}).get("status") if isinstance(pi.get("alerce"), dict) else None
        fk_st = (pi.get("fink") or {}).get("status") if isinstance(pi.get("fink"), dict) else None
        attempted = (tns_st in ("ok", "empty")) and ((al_st in ("ok", "empty")) or (fk_st in ("ok", "empty")))
        if not attempted:
            return True
        if not body.get("ebv"):
            return True
        # Already queried upstream: do not re-fetch on every 15-min tick so the
        # inline budget advances through the rest of the recent window.
        try:
            if (time.time() - _path.stat().st_mtime) < 6 * 3600:
                return False
        except OSError:
            pass
        if _usable_photo_count(body) <= 1:
            return True
        if len(body.get("spectra") or []) == 0:
            return True
        return False

    # Newest first so fresh discoveries are enriched before anything else.
    # Include both the newest discoveries AND the newest classified supernovae in
    # the inline batch so both lanes get immediate photometry/spectra enrichment.
    pending.sort(key=lambda p: p[1]["discoverydate"], reverse=True)
    todo = [p for p in pending if _needs_enrich(p[0])]
    skipped = len(pending) - len(todo)
    max_inline = max(1, int(os.environ.get("SNE_PULL_RECENT_MAX_ENRICH", "30")))
    inline_todo: list[tuple[str, dict, dict]] = []
    inline_names: set[str] = set()
    half = max(1, max_inline // 2)
    for p in todo:
        if len(inline_todo) >= half:
            break
        inline_todo.append(p)
        inline_names.add(p[0])
    for p in todo:
        if len(inline_todo) >= max_inline:
            break
        if p[0] not in inline_names and (p[1].get("type") or "").strip():
            inline_todo.append(p)
            inline_names.add(p[0])
    for p in todo:
        if len(inline_todo) >= max_inline:
            break
        if p[0] not in inline_names:
            inline_todo.append(p)
            inline_names.add(p[0])
    deferred_todo = [p for p in todo if p[0] not in inline_names]
    print(
        f"[TNS Enrich] {len(todo)} need enrichment "
        f"(inline={len(inline_todo)}, deferred_queue={len(deferred_todo)}), {skipped} already enriched",
        flush=True,
    )

    published_paths: list[Path] = []
    # Materialise stub files for deferred items (purely local, 0 network calls) and
    # enqueue them in the durable queue so they are searchable immediately and
    # enriched asynchronously without holding recent_ingest_priority() for hours.
    try:
        from ingest.durable_enrich_queue import get_queue as _get_durable_q
        _dq = _get_durable_q()
    except Exception:
        _dq = None
    _no_net_phot = {"status": "unavailable", "rows": [], "n_detections": 0, "n_limits": 0}
    max_defer_enq = max(10, int(os.environ.get("SNE_PULL_RECENT_MAX_DEFER_ENQUEUE", "200")))
    enqueued_defer = 0
    for cname_raw, row, item in deferred_todo:
        year = int(row["discoverydate"][:4]) if row["discoverydate"][:4].isdigit() else 2026
        dest = get_target_repo_folder(year)
        dest.mkdir(parents=True, exist_ok=True)
        out_path = dest / f"{cname_raw}.json"
        if not out_path.is_file():
            try:
                cname, stub_ev = build_event_dict(
                    row,
                    enrich_alerce=False,
                    enrich_wiserep=False,
                    enrich_tns_spectra=False,
                    tns_photometry_result=_no_net_phot,
                )
                out_path = dest / f"{cname}.json"
                from ingest.event_file_lock import event_file_lock
                with event_file_lock(out_path):
                    atomic_write_json(out_path, stub_ev)
                published_paths.append(out_path)
            except Exception:
                pass
        if _dq is not None and enqueued_defer < max_defer_enq:
            try:
                _dq.enqueue(cname_raw, fetch_lightcurve=True, fetch_spectra=True, priority=False)
                enqueued_defer += 1
            except Exception:
                pass

    for cname_raw, row, item in inline_todo:
        year = int(row["discoverydate"][:4]) if row["discoverydate"][:4].isdigit() else 2026
        dest = get_target_repo_folder(year)
        dest.mkdir(parents=True, exist_ok=True)
        dest_file = dest / f"{cname_raw}.json"
        event = None
        cname = cname_raw
        try:
            # Always rebuild with full multi-broker enrichment for todo items
            # (ALeRCE ZTF, Fink Rubin/LSST + ZTF, TNS photometry, TNS + WISeREP
            # spectra, IRSA dust, SIMBAD/GLADE+ host galaxy & redshift).
            skip_spec = (os.environ.get("SNE_SKIP_TNS_SPECTRA") or "").strip() in {"1", "true", "yes"}
            skip_wiserep = (os.environ.get("SNE_SKIP_WISEREP") or "").strip() in {"1", "true", "yes"}
            cname, event = build_event_dict(
                row,
                enrich_alerce=True,
                enrich_wiserep=not skip_wiserep,
                enrich_tns_spectra=not skip_spec,
            )
            time.sleep(0.5)
            from ingest.event_file_lock import event_file_lock
            out_path = dest / f"{cname}.json"
            with event_file_lock(out_path):
                atomic_write_json(out_path, event)
                mirror_event_to_runtime(out_path, event)
            published_paths.append(out_path)
            # Durable: successful enrichment write must schedule publication.
            # mark_ingested registers pending so recover_pending() replays it even
            # if the process dies before _auto_publish_paths runs, and even after
            # the event ages out of the TNS recent window.
            try:
                from ingest.publication import mark_ingested
                mark_ingested(cname, out_path)
            except Exception as exc:  # noqa: BLE001
                print(f"[Publish] mark_ingested failed for {cname}: {exc}", flush=True)
            card = by_name.get(cname_raw)
            if card is not None and event is not None:
                _card_fill_from_body(card, event.get(cname, {}))
        except Exception as exc:
            print(f"TNS enrich failed for {cname_raw}: {exc}", flush=True)
            continue

    # Carry enrichment fields for events we skipped back onto the cards.
    for cname_raw, row, item in pending:
        hit = on_disk.get(cname_raw)
        card = by_name.get(cname_raw)
        if hit is None or card is None:
            continue
        _path, ex_data = hit
        key = next(iter(ex_data), cname_raw)
        _card_fill_from_body(card, ex_data.get(key, {}))

    _publish(written)
    # Publish newly enriched/written files plus any on-disk recent event whose
    # file fingerprint is not yet marked published in publication_state.json.
    # Skipping already-published unchanged files avoids re-upserting ~2,900
    # rows under an exclusive SQLite write lock every 15 minutes.
    try:
        from ingest.publication import load_state as _load_pub_state
        _pub_events = (_load_pub_state().get("events") or {})
    except Exception:
        _pub_events = {}
    for _cname, hit in on_disk.items():
        _hp = hit[0]
        _pe = _pub_events.get(_cname)
        if isinstance(_pe, dict) and _pe.get("publish_status") == "published":
            _fp = _pe.get("fingerprint") or {}
            try:
                _st = _hp.stat()
                if _fp.get("mtime_ns") == _st.st_mtime_ns and _fp.get("size") == _st.st_size:
                    continue
            except OSError:
                pass
        published_paths.append(_hp)
    # de-dupe while preserving order
    uniq_paths = list(dict.fromkeys(published_paths))
    _auto_publish_paths(uniq_paths)
    # Notify Bing / DuckDuckGo / Yandex via IndexNow for newly published/updated events
    if uniq_paths:
        try:
            from ingest.indexnow import submit_event_names_async
            submit_event_names_async([p.stem for p in uniq_paths], include_story=False)
        except Exception as exc:  # noqa: BLE001
            print(f"[IndexNow] notify skipped: {exc}", flush=True)
    print(f"Wrote {len(written)} events into {SUPERNOVAE_OUTPUT}", flush=True)
    return len(written)


def main() -> None:
    n = pull_recent()
    print(f"TNS recent pull complete: {n} events", flush=True)


if __name__ == "__main__":
    main()
