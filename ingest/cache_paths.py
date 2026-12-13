"""Shared persistent cache path resolver for all ingest providers.

In containers (EasyPanel / Docker), ``SNE_CACHE_DIR`` or ``SNE_RUNTIME_DIR/cache``
places all survey caches (WISeREP spectra, ATLAS pending task files, Gaia alerts
index, Swift SOUSA index, Lasair/Sherlock, ALeRCE, Fink, ASAS-SN, hosts, TNS,
arXiv) on the durable ``/data`` volume instead of the ephemeral ``/app`` layer.
In local development, this transparently resolves to ``<repo>/ingest/cache``.
"""
from __future__ import annotations

import os
from pathlib import Path

_REPO_ROOT = Path(__file__).resolve().parent.parent
_LOCAL_CACHE_ROOT = _REPO_ROOT / "ingest" / "cache"


def resolve_ingest_cache_root() -> Path:
    """Return the root directory for survey/provider disk caches."""
    try:
        from serve.data_paths import resolve_cache_dir
        return resolve_cache_dir()
    except Exception:
        pass

    env = (os.environ.get("SNE_CACHE_DIR") or "").strip()
    if env:
        return Path(env).expanduser()
    rt = (os.environ.get("SNE_RUNTIME_DIR") or "").strip()
    if rt:
        return Path(rt).expanduser() / "cache"
    if Path("/data/sne-runtime").is_dir():
        return Path("/data/sne-runtime/cache")
    return _LOCAL_CACHE_ROOT


def cache_dir(*parts: str) -> Path:
    """Return a subdirectory under the resolved persistent cache root."""
    return resolve_ingest_cache_root().joinpath(*parts)
