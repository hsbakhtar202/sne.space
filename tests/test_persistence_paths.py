"""Tests for unified /data persistence, persistent ingest caches, and boot sentinels."""
from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

from serve import data_paths

REPO_ROOT = Path(__file__).resolve().parent.parent


def test_resolve_cache_dir_precedence(tmp_path, monkeypatch):
    explicit = tmp_path / "custom_cache"
    runtime = tmp_path / "runtime"
    monkeypatch.setenv("SNE_CACHE_DIR", str(explicit))
    monkeypatch.setenv("SNE_RUNTIME_DIR", str(runtime))
    assert data_paths.resolve_cache_dir() == explicit
    assert explicit.is_dir()

    monkeypatch.delenv("SNE_CACHE_DIR", raising=False)
    assert data_paths.resolve_cache_dir() == runtime / "cache"
    assert (runtime / "cache").is_dir()


def test_all_ingest_and_astro_caches_honor_sne_cache_dir(tmp_path):
    cache_root = tmp_path / "durable_cache"
    runtime_root = tmp_path / "durable_runtime"
    env = os.environ.copy()
    env["SNE_CACHE_DIR"] = str(cache_root)
    env["SNE_RUNTIME_DIR"] = str(runtime_root)

    probe = """
import json
from ingest import (
    alerce, arxiv_lit, asassn, atlas, fink, gaia_alerts,
    host_resolver, panstarrs_yse, swift_uvot, tns_photometry,
    tns_spectra, wiserep,
)
from serve import astro_engine

paths = {
    "alerce": str(alerce.CACHE_DIR),
    "alerce_cones": str(alerce.CONE_CACHE_DIR),
    "arxiv": str(arxiv_lit.CACHE_DIR),
    "asassn_resolve": str(asassn.RESOLVE_CACHE_DIR),
    "asassn_lc": str(asassn.LC_CACHE_DIR),
    "atlas": str(atlas.CACHE_DIR),
    "fink": str(fink.CACHE_DIR),
    "fink_lsst": str(fink.LSST_CACHE_DIR),
    "gaia": str(gaia_alerts.CACHE_DIR),
    "gaia_index": str(gaia_alerts.INDEX_CACHE_PATH),
    "hosts": str(host_resolver.CACHE_DIR),
    "yse": str(panstarrs_yse.CACHE_DIR),
    "lasair": str(panstarrs_yse.LASAIR_CACHE_DIR),
    "swift": str(swift_uvot.CACHE_DIR),
    "tns_phot": str(tns_photometry.CACHE_DIR),
    "tns_meta": str(tns_spectra.CACHE_META_DIR),
    "tns_spec": str(tns_spectra.CACHE_SPEC_DIR),
    "wiserep_meta": str(wiserep.CACHE_META_DIR),
    "wiserep_spec": str(wiserep.CACHE_SPEC_DIR),
    "astro_cache": str(astro_engine.CACHE_DIR),
    "dust_cache": str(astro_engine.DUST_CACHE_FILE),
}
print(json.dumps(paths))
"""
    proc = subprocess.run(
        [sys.executable, "-c", probe],
        cwd=str(REPO_ROOT),
        env=env,
        capture_output=True,
        text=True,
        check=True,
    )
    resolved = json.loads(proc.stdout)
    root_resolved = str(cache_root.resolve())
    for key, val in resolved.items():
        assert str(Path(val).resolve()).startswith(root_resolved), (
            f"{key} resolved to {val!r}, outside SNE_CACHE_DIR={root_resolved!r}"
        )


def test_persistence_sentinel_tracks_restarts_and_diagnostics(tmp_path, monkeypatch):
    data_dir = tmp_path / "data"
    runtime_dir = tmp_path / "runtime"
    cache_dir = runtime_dir / "cache"
    monkeypatch.setenv("SNE_DATA_DIR", str(data_dir))
    monkeypatch.setenv("SNE_RUNTIME_DIR", str(runtime_dir))
    monkeypatch.setenv("SNE_CACHE_DIR", str(cache_dir))

    boot1 = data_paths.record_persistence_sentinel(runtime_dir, "rev-aaa")
    assert boot1["boot_count"] == 1
    assert boot1["revisions_seen"] == ["rev-aaa"]
    vol_id = boot1["volume_id"]

    boot2 = data_paths.record_persistence_sentinel(runtime_dir, "rev-bbb")
    assert boot2["boot_count"] == 2
    assert boot2["volume_id"] == vol_id
    assert boot2["revisions_seen"] == ["rev-aaa", "rev-bbb"]

    data_paths.record_persistence_sentinel(data_dir, "rev-bbb")
    diag = data_paths.persistence_diagnostics("rev-bbb")
    assert diag["data_dir"] == str(data_dir)
    assert diag["runtime_dir"] == str(runtime_dir)
    assert diag["cache_dir"] == str(cache_dir)
    assert diag["runtime_boot_count"] == 2
    assert diag["data_boot_count"] == 1
    assert diag["runtime_volume_id"] == vol_id


def test_dockerfile_has_no_shadowing_volume_and_unifies_under_data():
    text = (REPO_ROOT / "Dockerfile").read_text(encoding="utf-8")
    for line in text.splitlines():
        stripped = line.strip()
        assert not stripped.startswith("VOLUME "), (
            "Dockerfile must not declare subpath VOLUME directives that shadow a /data mount"
        )
    assert "SNE_DATA_DIR=/data/astrocats/astrocats/supernovae/output" in text
    assert "SNE_RUNTIME_DIR=/data/sne-runtime" in text
    assert "SNE_CACHE_DIR=/data/sne-runtime/cache" in text
