"""Tests for multi-source enrichment (Fink Rubin/LSST + ZTF, SIMBAD/GLADE+ host,
TNS header metadata, IRSA dust, and persistent runtime event mirroring).
"""
from __future__ import annotations

import json
import os
from pathlib import Path

from ingest import fink, host_resolver, manager, tns_photometry


def test_fink_lsst_id_extraction_and_ab_mag_conversion() -> None:
    assert fink.extract_lsst_dia_object_id(["2026aljm", "LSST-AP-DO-171281929198895229"]) == "171281929198895229"
    assert fink.extract_lsst_dia_object_id(["ZTF26acgafid", "AT2026amwh"]) is None

    rows = [
        {
            "r:midpointMjdTai": 61375.0522796461,
            "r:band": "i",
            "r:psfFlux": 1255.9462,
            "r:psfFluxErr": 139.76122,
            "r:diaSourceId": 171281929333112986,
            "f:xm_mangrove_HyperLEDA_name": "PGC 123456",
            "f:xm_mangrove_lum_dist": 182.4,
            "f:xm_legacydr8_zphot": 0.0412,
        }
    ]
    phot = fink.convert_fink_lsst_to_astrocats_photometry(rows, source_alias="2")
    assert len(phot) == 1
    p = phot[0]
    assert p["band"] == "i-LSST"
    assert p["telescope"] == "Rubin_LSSTCam"
    assert abs(float(p["magnitude"]) - 23.6526) < 0.001
    assert abs(float(p["e_magnitude"]) - 0.1208) < 0.001
    assert p["candid"] == "fink-lsst:171281929333112986"

    xm = fink.extract_fink_lsst_crossmatch(rows)
    assert xm["host"] == "PGC 123456"
    assert xm["lumdist"] == 182.4
    assert xm["zphot"] == 0.0412


def test_fink_ztf_conversion() -> None:
    rows = [
        {
            "i:jd": 2461353.0484259,
            "i:magpsf": 19.178116,
            "i:sigmapsf": 0.1763264,
            "i:fid": 2,
            "i:candid": 3598548424215015007,
        }
    ]
    phot = fink.convert_fink_ztf_to_astrocats_photometry(rows, source_alias="3")
    assert len(phot) == 1
    assert phot[0]["band"] == "r"
    assert abs(float(phot[0]["time"]) - 61352.54843) < 0.001
    assert abs(float(phot[0]["magnitude"]) - 19.1781) < 0.001


def test_tns_header_extracts_type_redshift_and_host() -> None:
    html = """
    <div class="field field-type"><span class="name">Type</span><div class="value"><b>SN Ia</b></div></div>
    <div class="field field-redshift"><span class="name">Redshift</span><div class="value"><b>0.0325</b></div></div>
    <div class="field field-hostname"><span class="name">Host Name</span><div class="value"><b>NGC 5457</b></div></div>
    <div class="field field-host_redshift"><span class="name">Host Redshift</span><div class="value"><b>0.0321</b></div></div>
    """
    hdr = tns_photometry.parse_tns_object_header(html)
    assert hdr["type"] == "SN Ia"
    assert hdr["redshift"] == "0.0325"
    assert hdr["hostname"] == "NGC 5457"
    assert hdr["host_redshift"] == "0.0321"

    ev: dict = {"name": "SN2026test", "photometry": []}
    tns_photometry.apply_tns_photometry_to_event(
        ev,
        "2026test",
        source_alias="1",
        fetch_result={"status": "empty", "rows": [], "n_detections": 0, "n_limits": 0, "header": hdr},
    )
    assert ev["claimedtype"][0]["value"] == "SN Ia"
    assert ev["redshift"][0]["value"] == "0.0325"
    assert ev["host"][0]["value"] == "NGC 5457"


def test_host_resolver_simbad_and_glade_parsing(monkeypatch, tmp_path: Path) -> None:
    monkeypatch.setattr(host_resolver, "CACHE_DIR", tmp_path / "host_cache")

    simbad_payload = json.dumps({
        "data": [
            ["* HD 1234", "*", 9.541, -42.497, None, 2.1],
            ["NAME NGC 1365", "Sy1", 9.542, -42.498, 0.00546, 4.8],
        ]
    })
    monkeypatch.setattr(host_resolver, "_http_get", lambda url, timeout=6.0: simbad_payload if "simbad" in url else None)
    res = host_resolver.resolve_host_for_coords(9.54106, -42.49759, use_cache=True)
    assert res is not None
    assert res["host"] == "NGC 1365"
    assert res["redshift"] == "0.00546"
    assert float(res["hostoffsetang"]) == 4.8


def test_mirror_event_to_runtime_persists_enriched_json(monkeypatch, tmp_path: Path) -> None:
    data_dir = tmp_path / "data" / "sne-2025-2029"
    data_dir.mkdir(parents=True)
    rt_dir = tmp_path / "runtime"
    rt_dir.mkdir(parents=True)
    monkeypatch.setenv("SNE_RUNTIME_DIR", str(rt_dir))

    ev_path = data_dir / "AT2026aljm.json"
    payload = {"AT2026aljm": {"name": "AT2026aljm", "photometry": [{"time": "61375.05", "magnitude": "23.65"}]}}
    manager.atomic_write_json(ev_path, payload)
    manager.mirror_event_to_runtime(ev_path, payload)

    mirrored = rt_dir / "events" / "sne-2025-2029" / "AT2026aljm.json"
    assert mirrored.is_file()
    assert json.loads(mirrored.read_text(encoding="utf-8")) == payload


def test_fink_tns_mirror_and_ztf_conesearch_and_crossmatch(monkeypatch, tmp_path: Path) -> None:
    monkeypatch.setattr(fink, "TNS_RESOLVER_CACHE_DIR", tmp_path / "tns_res")
    monkeypatch.setattr(fink, "ZTF_CONE_CACHE_DIR", tmp_path / "ztf_cone")

    def fake_get(url: str, timeout: int = 8):
        if "/resolver?" in url and "SN+2024ggi" in url:
            return [{
                "d:fullname": "SN 2024ggi",
                "d:type": "SN II",
                "d:redshift": "0.002435",
                "d:internalname": "ATLAS24fsk",
            }]
        if "/conesearch?" in url:
            return [{"i:objectId": "ZTF26acjlzou"}]
        return []

    monkeypatch.setattr(fink, "_http_get_json", fake_get)
    res = fink.resolve_tns_via_fink("SN2024ggi", use_cache=True)
    assert res is not None
    assert res["type"] == "SN II"
    assert res["redshift"] == "0.002435"
    assert res["internalname"] == "ATLAS24fsk"

    oid = fink.find_fink_ztf_object_by_coords(40.57, -13.83, use_cache=True)
    assert oid == "ZTF26acjlzou"

    xm = fink.extract_fink_ztf_crossmatch([{
        "d:mangrove_HyperLEDA_name": "NGC 1097",
        "d:mangrove_lum_dist": "16.8",
        "d:tns": "SN Ia",
    }])
    assert xm["host"] == "NGC 1097"
    assert xm["lumdist"] == 16.8
    assert xm["tns_type"] == "SN Ia"


def test_arxiv_literature_parser(monkeypatch, tmp_path: Path) -> None:
    from ingest import arxiv_lit

    monkeypatch.setattr(arxiv_lit, "CACHE_DIR", tmp_path / "arxiv")
    assert arxiv_lit.search_arxiv_papers("AT2026aljm") == []

    sample_xml = """<?xml version='1.0' encoding='UTF-8'?>
    <feed xmlns="http://www.w3.org/2005/Atom">
      <entry>
        <id>http://arxiv.org/abs/2503.01577v1</id>
        <published>2025-03-03T18:00:00Z</published>
        <title>SN 2024ggi: a nearby Type II supernova</title>
        <summary>Observations of SN 2024ggi in NGC 3621.</summary>
        <author><name>Jane Astronomer</name></author>
        <author><name>John Observer</name></author>
        <author><name>Pat Theorist</name></author>
      </entry>
    </feed>"""

    class _FakeResp:
        status = 200
        def __enter__(self): return self
        def __exit__(self, *a): return False
        def read(self): return sample_xml.encode("utf-8")

    monkeypatch.setattr(arxiv_lit.urllib.request, "urlopen", lambda req, timeout=6.0: _FakeResp())
    papers = arxiv_lit.search_arxiv_papers("SN2024ggi", use_cache=True)
    assert len(papers) == 1
    assert papers[0]["arxiv_id"] == "2503.01577"
    assert papers[0]["url"] == "https://arxiv.org/abs/2503.01577"
    assert "Astronomer et al. (2025)" in papers[0]["reference"]
