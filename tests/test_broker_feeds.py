"""Tests for broker-first discovery (Lasair SQL, Fink ZTF/LSST, ALeRCE) & TNS 403 cooldown."""
from __future__ import annotations

import io
import json
import urllib.error

from ingest import broker_feeds, pull_recent, tns_photometry, tns_spectra


class _FakeResp:
    def __init__(self, payload: object, status: int = 200):
        self._bytes = json.dumps(payload).encode("utf-8")
        self.status = status

    def read(self) -> bytes:
        return self._bytes

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


def test_lasair_tns_row_maps_cleanly_to_pull_recent_row():
    raw = {
        "tns_prefix": "SN",
        "tns_name": "2026xyz",
        "type": "SN Ia",
        "ra": 180.12345,
        "decl": -12.54321,
        "z": 0.023,
        "host_name": "NGC 4321",
        "disc_date": "2026-12-12 08:15:00",
        "disc_mag": 17.42,
        "disc_mag_filter": "r-ZTF",
        "disc_int_name": "ZTF26acxyz",
        "sender": "ALeRCE",
        "source_group": "ZTF",
    }
    item = broker_feeds.lasair_tns_row_to_pull_item(raw)
    assert item is not None
    assert item["Name"] == "SN 2026xyz"
    row = pull_recent._row(item)
    assert row is not None
    assert row["name_prefix"] == "SN"
    assert row["name"] == "2026xyz"
    assert row["type"] == "SN Ia"
    assert row["host"] == "NGC 4321"
    assert row["internal_names"] == "ZTF26acxyz"
    assert row["discoverydate"] == "2026-12-12 08:15:00"


def test_fetch_lasair_tns_recent_uses_single_sql_query(monkeypatch):
    monkeypatch.setenv("LASAIR_API_TOKEN", "test-tok-123")
    calls = []

    def fake_urlopen(req, timeout=20):
        calls.append((req.full_url, req.get_header("Authorization"), json.loads(req.data.decode())))
        return _FakeResp([
            {
                "tns_prefix": "AT",
                "tns_name": "2026aaa",
                "type": None,
                "ra": 150.1,
                "decl": 2.3,
                "disc_date": "2026-12-13 01:00:00",
                "disc_mag": 18.5,
                "disc_mag_filter": "g-ZTF",
            },
            {
                "tns_prefix": "AT",
                "tns_name": "2026aaa",
                "type": None,
                "ra": 150.1,
                "decl": 2.3,
                "disc_date": "2026-12-13 01:00:00",
            },
        ])

    monkeypatch.setattr(broker_feeds.urllib.request, "urlopen", fake_urlopen)
    rows = broker_feeds.fetch_lasair_tns_recent(days=7, limit=100)
    assert len(calls) == 1
    assert calls[0][1] == "Token test-tok-123"
    assert calls[0][2]["tables"] == "crossmatch_tns"
    assert len(rows) == 1
    assert rows[0]["Name"] == "AT 2026aaa"


def test_fetch_fink_and_alerce_recent_candidates(monkeypatch):
    def fake_urlopen(req, timeout=15):
        url = req.full_url
        if "ztf.fink-portal.org" in url:
            return _FakeResp([
                {
                    "i:objectId": "ZTF26acjnxjo",
                    "d:tns": "SN Ia",
                    "i:ra": 120.5,
                    "i:dec": 15.2,
                    "i:jd": 2461387.5,
                    "i:magpsf": 17.8,
                    "i:sigmapsf": 0.05,
                    "i:fid": 1,
                    "i:sgscore1": 0.02,
                    "d:rf_snia_vs_nonia": 0.91,
                }
            ])
        if "lsst.fink-portal.org" in url:
            return _FakeResp([
                {
                    "r:diaObjectId": 171303964648669194,
                    "r:ra": 53.1,
                    "r:dec": -27.8,
                    "r:midpointMjdTai": 61383.33,
                    "r:band": "r",
                    "r:psfFlux": 12500.0,
                    "r:psfFluxErr": 420.0,
                }
            ])
        if "api.alerce.online" in url:
            return _FakeResp({
                "items": [
                    {
                        "oid": "ZTF26aclwnvh",
                        "meanra": 135.2,
                        "meandec": -5.1,
                        "firstmjd": 61387.42,
                        "lastmjd": 61387.42,
                        "ndet": 2,
                        "probability": 0.78,
                        "class": "SN",
                    }
                ]
            })
        raise AssertionError(f"Unexpected URL: {url}")

    monkeypatch.setattr(broker_feeds.urllib.request, "urlopen", fake_urlopen)
    fink_rows = broker_feeds.fetch_fink_recent_transients(classes=["Early SN Ia candidate"], n_per_class=5, include_lsst=True)
    assert any(r["oid"] == "ZTF26acjnxjo" and r["tns_class"] == "SN Ia" for r in fink_rows)
    assert any(r["oid"] == "LSST-171303964648669194" and r["survey"] == "Rubin-LSST" for r in fink_rows)

    alerce_rows = broker_feeds.fetch_alerce_recent_sn_candidates(page_size=5)
    assert len(alerce_rows) == 1
    assert alerce_rows[0]["oid"] == "ZTF26aclwnvh"
    assert alerce_rows[0]["probability"] == 0.78


def test_tns_html_403_trips_circuit_breaker_and_marker_is_valid_json(tmp_path, monkeypatch):
    monkeypatch.setattr(tns_photometry, "CACHE_DIR", tmp_path / "tns_phot")
    monkeypatch.setattr(tns_photometry, "_TNS_HTML_FORBIDDEN_UNTIL", 0.0)
    monkeypatch.delenv("SNE_TNS_OBJECT_BASE", raising=False)
    monkeypatch.delenv("TNS_API_KEY", raising=False)
    monkeypatch.delenv("SNE_TNS_API_KEY", raising=False)

    ua = tns_photometry._build_tns_marker_ua("12345", "sne_space_bot")
    assert ua.startswith("tns_marker{")
    parsed = json.loads(ua[len("tns_marker"):])
    assert parsed == {"type": "bot", "tns_id": 12345, "name": "sne_space_bot"}

    http_calls = []

    def fake_urlopen(req, timeout=15):
        http_calls.append(req.full_url)
        raise urllib.error.HTTPError(req.full_url, 403, "Forbidden", {}, io.BytesIO(b"403"))

    monkeypatch.setattr(tns_photometry.urllib.request, "urlopen", fake_urlopen)
    r1 = tns_photometry.fetch_tns_photometry("2026aaa", use_cache=False)
    assert r1["status"] == tns_photometry.STATUS_UNAVAILABLE
    assert len(http_calls) == 1

    # Second call immediately short-circuits without touching wis-tns.org again!
    r2 = tns_photometry.fetch_tns_photometry("2026bbb", use_cache=False)
    assert r2["status"] == tns_photometry.STATUS_UNAVAILABLE
    assert "cooldown" in (r2.get("error") or "")
    assert len(http_calls) == 1
