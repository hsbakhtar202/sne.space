"""Shared spectrum parsing, unit normalization, calibration, and epoch selection utilities.

Supports ASCII / DAT / TXT / FLM / ECSV spectra and simple 1D FITS Primary-HDU
spectra with zero external dependencies beyond Python's standard library.
"""
from __future__ import annotations

import math
import re
import struct
from statistics import median
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple

_JUNK_META_VALUES = {
    "",
    "none",
    "null",
    "n/a",
    "na",
    "unknown",
    "---",
    "--",
    "-",
    "—",
}

_NON_OBJECT_SPEC_TYPES = {
    "host",
    "host-galaxy",
    "host galaxy",
    "galaxy",
    "sky",
    "synthetic",
    "model",
    "standard",
    "std",
    "std-star",
    "calibration",
    "telluric",
    "arc",
    "flat",
}


def clean_meta_str(val: Any) -> str:
    """Clean a metadata string and strip WISeREP/TNS placeholder or validation-error junk."""
    if val is None:
        return ""
    s = str(val).strip()
    low = s.lower()
    if low in _JUNK_META_VALUES:
        return ""
    if "[data validation error" in low:
        return ""
    return s


def is_non_object_spectrum(spec_type: Any) -> bool:
    """Return True if a spectrum is a Host galaxy, Sky, Synthetic, or Calibration spectrum."""
    s = clean_meta_str(spec_type).lower()
    if not s:
        return False
    if s in _NON_OBJECT_SPEC_TYPES:
        return True
    return s.startswith(("host", "synth", "calib", "std", "telluric", "sky"))


def normalize_wavelength_unit(wl_units: Any) -> Tuple[str, float]:
    """Map a wavelength unit string to ``(canonical_unit, scale_to_canonical)``.

    Standard SI wavelength units (Angstrom, Nanometre, Micrometre) are converted
    to canonical AstroCats ``"Angstrom"``. Unknown units are preserved verbatim
    with scale ``1.0`` rather than being mislabeled.
    """
    raw = clean_meta_str(wl_units)
    if not raw:
        return ("Angstrom", 1.0)
    low = raw.lower().replace(" ", "")
    if low in {"angstrom", "angstroms", "ang", "a", "aa", "å", "angstroem"}:
        return ("Angstrom", 1.0)
    if low in {"nanometre", "nanometer", "nanometres", "nanometers", "nm"}:
        return ("Angstrom", 10.0)
    if low in {"micrometre", "micrometer", "micrometres", "micrometers", "um", "µm", "micron", "microns"}:
        return ("Angstrom", 10000.0)
    return (raw, 1.0)


def normalize_flux_unit(spec_units: Any, flux_calibrated_by: Any = "") -> str:
    """Map WISeREP/TNS/FITS flux unit strings to canonical AstroCats ``u_fluxes``."""
    raw = clean_meta_str(spec_units)
    calib_by = clean_meta_str(flux_calibrated_by).lower()

    if not raw:
        if calib_by in {"std-star", "photometry", "std", "standard"}:
            return "erg/s/cm^2/Angstrom"
        return "Uncalibrated"

    low = raw.lower().strip()
    compact = re.sub(r"[\s*·]+", "", low)

    if any(tok in low for tok in ("uncalib", "arbitrar", "count", "relative", "normaliz", "adu", "electron", "dn")):
        return "Uncalibrated"
    if low in {"e-", "e-/s", "cts", "cts/s", "rel", "arb"}:
        return "Uncalibrated"

    if "erg" in low and ("ang" in low or "/a" in compact or "a(-1)" in compact or "a^-1" in compact or "aa" in low):
        return "erg/s/cm^2/Angstrom"
    if low in {"flam", "f_lam", "f_lambda", "flambda", "cgs"}:
        return "erg/s/cm^2/Angstrom"
    if "erg" in low and "hz" in low:
        return "erg/s/cm^2/Hz"
    if low in {"fnu", "f_nu"}:
        return "erg/s/cm^2/Hz"
    if compact in {"mjy", "millijy", "millijansky"}:
        return "mJy"
    if compact in {"jy", "jansky"}:
        return "Jy"
    if compact in {"ujy", "µjy", "microjy", "microjansky"}:
        return "uJy"
    if "w" in low and "m" in low and ("um" in low or "micron" in low):
        return raw

    return raw


def parse_flux_coefficient(coeff: Any) -> float:
    """Parse WISeREP ``Flux Unit Coefficient`` (e.g. ``'1e-17'``, ``'10^-16'``, ``'1'``)."""
    s = clean_meta_str(coeff)
    if not s:
        return 1.0
    s_norm = s.replace(" ", "").replace("10^", "1e").replace("10**", "1e")
    try:
        val = float(s_norm)
        if math.isfinite(val) and val > 0:
            return val
    except ValueError:
        pass
    return 1.0


def infer_tns_flux_unit(
    explicit_unit: Any = "",
    flux_calib_flag: Any = "",
    header_hints: Optional[Dict[str, str]] = None,
    median_abs_flux: Optional[float] = None,
) -> str:
    """Determine honest ``u_fluxes`` for a TNS spectrum without fabricating calibration."""
    hints = header_hints or {}
    if clean_meta_str(explicit_unit):
        return normalize_flux_unit(explicit_unit, flux_calib_flag)

    bunit = clean_meta_str(hints.get("bunit"))
    if bunit:
        return normalize_flux_unit(bunit, flux_calib_flag)

    calib = clean_meta_str(flux_calib_flag).lower()
    if calib in {"no", "false", "0", "none", "uncalibrated", "not calibrated"}:
        return "Uncalibrated"
    if calib in {"yes", "true", "1", "std-star", "photometry", "calibrated"}:
        return "erg/s/cm^2/Angstrom"

    # When TNS HTML omits explicit calibration metadata, physical CGS optical/NIR
    # supernova fluxes sit firmly in 1e-22 .. 1e-8 erg/s/cm^2/Angstrom, whereas
    # raw counts / normalized / arbitrary spectra sit near ~0.1 .. 1e6.
    if median_abs_flux is not None and 1e-22 <= median_abs_flux <= 1e-8:
        return "erg/s/cm^2/Angstrom"

    return "Uncalibrated"


def _extract_header_hints(header_lines: Sequence[str]) -> Dict[str, str]:
    """Extract column semantics and instrument/unit hints from ASCII/ECSV headers."""
    hints: Dict[str, str] = {}
    ecsv_col_names: List[str] = []

    for raw in header_lines:
        line = raw.lstrip("#%@; ").strip()
        if not line:
            continue
        low = line.lower()

        # Astropy ECSV column metadata: "- {name: flux, unit: ..., datatype: float64}"
        m_ecsv = re.match(r"-\s*\{[^}]*\bname\s*:\s*([A-Za-z0-9_.\-]+)", line)
        if m_ecsv:
            ecsv_col_names.append(m_ecsv.group(1).lower())
            m_ecsv_u = re.search(r"\bunit\s*:\s*['\"]?([^,'\"\}]+)", line)
            if m_ecsv_u and len(ecsv_col_names) == 2 and "bunit" not in hints:
                hints["bunit"] = m_ecsv_u.group(1).strip()
            if m_ecsv_u and len(ecsv_col_names) == 1 and "wl_unit" not in hints:
                hints["wl_unit"] = m_ecsv_u.group(1).strip()
            continue

        # Explicit column list headers: "COLUMNS: wavelength flux fluxerr" or "Wavelength Flux Error"
        if low.startswith("columns"):
            col_part = re.sub(r"^columns\s*[:=]\s*", "", low)
            cols = [c for c in re.split(r"[\s,]+", col_part) if c]
            if len(cols) >= 3:
                hints["col3_name"] = cols[2]
            continue

        tokens = [t.strip("()[]") for t in re.split(r"[\s,]+", low) if t]
        if (
            len(tokens) >= 3
            and tokens[0] in {"wave", "wavelength", "lambda", "wl", "lam", "angstrom"}
            and tokens[1] in {"flux", "f_lambda", "flam", "fl", "f_nu", "fnu", "counts", "intensity"}
        ):
            hints["col3_name"] = tokens[2]
            continue

        # Key-value FITS-like or YAML-like comment metadata
        m_kv = re.match(r"^([A-Za-z0-9_\-\s/]+?)\s*[:=]\s*(.+?)(?:\s*/\s*.*)?$", line)
        if m_kv:
            k = m_kv.group(1).strip().lower()
            v = m_kv.group(2).strip().strip("'\"")
            if k in {"bunit", "flux_unit", "fluxunit", "units", "spec_units"} and v and "bunit" not in hints:
                hints["bunit"] = v
            elif k in {"wavelengths", "wl_medium", "medium"} and v:
                if "vac" in v.lower():
                    hints["wl_medium"] = "Vacuum"
                elif "air" in v.lower():
                    hints["wl_medium"] = "Air"
            elif k in {"observer", "observers"} and v and "observer" not in hints:
                hints["observer"] = v
            elif k in {"reducer", "reduced by"} and v and "reducer" not in hints:
                hints["reducer"] = v
            elif k in {"airmass"} and v and "airmass" not in hints:
                hints["airmass"] = v
            elif k in {"exptime", "exp_time", "exp-time", "exposure"} and v and "exptime" not in hints:
                hints["exptime"] = v

        # Prose headers like "# Reduced by C. Lidman"
        m_red = re.match(r"^reduced\s+by\s+(.+)$", line, re.I)
        if m_red and "reducer" not in hints:
            hints["reducer"] = m_red.group(1).strip()

    if len(ecsv_col_names) >= 3 and "col3_name" not in hints:
        hints["col3_name"] = ecsv_col_names[2]

    return hints


def _bin_spectrum_rows(
    rows: List[Tuple[float, float, Optional[float]]],
    max_points: int,
    err_kind: Optional[str],
) -> List[Tuple[float, float, Optional[float]]]:
    """Flux-conserving block-average downsampling with proper error propagation."""
    n = len(rows)
    if max_points <= 0 or n <= max_points:
        return rows

    step = math.ceil(n / max_points)
    binned: List[Tuple[float, float, Optional[float]]] = []
    for i in range(0, n, step):
        chunk = rows[i : i + step]
        k = len(chunk)
        wl_mean = sum(p[0] for p in chunk) / k
        fl_mean = sum(p[1] for p in chunk) / k
        err_val: Optional[float] = None
        if err_kind is not None:
            errs = [p[2] for p in chunk if p[2] is not None and math.isfinite(p[2])]
            if errs:
                if err_kind == "variance":
                    err_val = sum(errs) / (len(errs) * len(errs))
                else:
                    err_val = math.sqrt(sum(e * e for e in errs)) / len(errs)
        binned.append((wl_mean, fl_mean, err_val))
    return binned


def _format_spectrum_rows(
    rows: List[Tuple[float, float, Optional[float]]],
    include_errors: bool,
    wl_unit: str = "Angstrom",
) -> List[List[str]]:
    wl_fmt = "{:.2f}" if wl_unit == "Angstrom" else "{:.5f}"
    out: List[List[str]] = []
    for wl, fl, err in rows:
        if include_errors and err is not None:
            out.append([wl_fmt.format(wl), f"{fl:.5e}", f"{err:.5e}"])
        else:
            out.append([wl_fmt.format(wl), f"{fl:.5e}"])
    return out


def _classify_col3_and_scale(
    raw_rows: List[Tuple[float, float, Optional[float]]],
    col3_name: str,
    wl_scale: float,
    flux_coeff: float,
) -> Tuple[List[Tuple[float, float, Optional[float]]], bool, Optional[str], Optional[float]]:
    """Determine whether column 3 is 1-sigma flux error, variance, inverse variance, or dummy,
    and apply wavelength and flux unit scaling consistently.
    """
    nonzero_abs_flux = [abs(r[1]) for r in raw_rows if r[1] != 0.0 and math.isfinite(r[1])]
    med_abs_flux_raw = median(nonzero_abs_flux) if nonzero_abs_flux else None

    col3_vals = [r[2] for r in raw_rows if r[2] is not None and math.isfinite(r[2])]
    pos_col3 = [v for v in col3_vals if v > 0.0]

    has_errors = bool(col3_vals) and len(pos_col3) >= max(1, int(0.1 * len(raw_rows)))
    err_kind: Optional[str] = None
    is_ivar = False

    if has_errors:
        c3 = col3_name.lower()
        if any(tok in c3 for tok in ("ivar", "invvar", "inv_var", "weight")):
            is_ivar = True
            err_kind = "sigma"
        elif any(tok in c3 for tok in ("var",)):
            err_kind = "variance"
        else:
            # Quantitative check for variance stored under a generic "fluxerr" header
            # (e.g. Fritz-reconstructed P60/SEDM spectra with flux ~ 1e-16 and col3 ~ 1e-32).
            med_c3 = median(pos_col3)
            if (
                med_abs_flux_raw is not None
                and 0.0 < med_abs_flux_raw < 1e-8
                and med_c3 > 0.0
                and abs(math.log10(med_c3) - 2.0 * math.log10(med_abs_flux_raw)) <= 3.0
                and med_c3 < med_abs_flux_raw * 1e-4
            ):
                err_kind = "variance"
            else:
                err_kind = "sigma"

    scaled: List[Tuple[float, float, Optional[float]]] = []
    for wl, fl, c3_val in raw_rows:
        wl_s = wl * wl_scale
        fl_s = fl * flux_coeff
        err_s: Optional[float] = None
        if has_errors and c3_val is not None and math.isfinite(c3_val):
            if is_ivar:
                if c3_val > 0.0:
                    err_s = (1.0 / math.sqrt(c3_val)) * flux_coeff
                else:
                    err_s = 0.0
            elif err_kind == "variance":
                err_s = c3_val * (flux_coeff * flux_coeff)
            else:
                err_s = abs(c3_val) * flux_coeff
        scaled.append((wl_s, fl_s, err_s))

    # Ensure monotonic wavelength order
    if len(scaled) > 1 and any(scaled[i][0] > scaled[i + 1][0] for i in range(len(scaled) - 1)):
        scaled.sort(key=lambda r: r[0])

    med_abs_flux_scaled = (med_abs_flux_raw * flux_coeff) if med_abs_flux_raw is not None else None
    return scaled, has_errors, err_kind, med_abs_flux_scaled


def parse_ascii_spectrum(
    text: str,
    wl_scale: float = 1.0,
    wl_unit: str = "Angstrom",
    flux_coeff: float = 1.0,
    max_points: int = 5000,
) -> Optional[Dict[str, Any]]:
    """Parse an ASCII/DAT/TXT/FLM/ECSV 1D spectrum into scaled data + header metadata."""
    if not text:
        return None

    header_lines: List[str] = []
    raw_rows: List[Tuple[float, float, Optional[float]]] = []

    for line in text.splitlines():
        s = line.strip()
        if not s:
            continue
        if s[0] in "#%@;":
            header_lines.append(s)
            continue
        parts = [p for p in re.split(r"[\s,]+", s) if p]
        if len(parts) < 2:
            if not raw_rows:
                header_lines.append(s)
            continue
        try:
            wl = float(parts[0])
            fl = float(parts[1])
        except ValueError:
            if not raw_rows:
                header_lines.append(s)
            continue
        if not (math.isfinite(wl) and math.isfinite(fl)):
            continue
        err_v: Optional[float] = None
        if len(parts) >= 3:
            try:
                ev = float(parts[2])
                if math.isfinite(ev):
                    err_v = ev
            except ValueError:
                pass
        raw_rows.append((wl, fl, err_v))

    if not raw_rows:
        return None

    hints = _extract_header_hints(header_lines)
    # If caller kept default wl_scale=1.0 but ECSV header declares nm/micron, honour it
    if wl_scale == 1.0 and hints.get("wl_unit"):
        wl_unit, wl_scale = normalize_wavelength_unit(hints["wl_unit"])

    scaled, has_errors, err_kind, med_abs_flux = _classify_col3_and_scale(
        raw_rows,
        col3_name=hints.get("col3_name", ""),
        wl_scale=wl_scale,
        flux_coeff=flux_coeff,
    )
    binned = _bin_spectrum_rows(scaled, max_points=max_points, err_kind=err_kind if has_errors else None)
    formatted = _format_spectrum_rows(binned, include_errors=has_errors, wl_unit=wl_unit)

    return {
        "data": formatted,
        "has_errors": has_errors,
        "err_kind": err_kind,
        "header_hints": hints,
        "median_abs_flux": med_abs_flux,
        "u_wavelengths": wl_unit,
    }


def _parse_fits_header_cards(raw_bytes: bytes) -> Tuple[Dict[str, str], int]:
    """Parse Primary HDU FITS header cards (80-byte records in 2880-byte blocks)."""
    headers: Dict[str, str] = {}
    offset = 0
    total_len = len(raw_bytes)
    found_end = False

    while offset + 2880 <= total_len:
        block = raw_bytes[offset : offset + 2880]
        offset += 2880
        for i in range(0, 2880, 80):
            card = block[i : i + 80].decode("ascii", errors="ignore")
            key = card[:8].strip()
            if key == "END":
                found_end = True
                break
            if card[8:10] != "= ":
                continue
            val_part = card[10:]
            if val_part.lstrip().startswith("'"):
                m = re.match(r"\s*'([^']*)'", val_part)
                val = m.group(1).strip() if m else val_part.strip()
            else:
                val = val_part.split("/", 1)[0].strip()
            if key:
                headers[key] = val
        if found_end:
            break

    return headers, offset if found_end else 0


def parse_1d_fits_spectrum(
    raw_bytes: bytes,
    wl_scale: float = 1.0,
    wl_unit: str = "Angstrom",
    flux_coeff: float = 1.0,
    max_points: int = 5000,
) -> Optional[Dict[str, Any]]:
    """Parse a standard 1D (or single-aperture multispec) FITS Primary-HDU spectrum."""
    if not raw_bytes or len(raw_bytes) < 2880 or not raw_bytes.startswith(b"SIMPLE"):
        return None

    headers, data_offset = _parse_fits_header_cards(raw_bytes)
    if not data_offset or headers.get("SIMPLE", "").upper() != "T":
        return None

    try:
        bitpix = int(headers.get("BITPIX", "0"))
        naxis = int(headers.get("NAXIS", "0"))
        naxis1 = int(headers.get("NAXIS1", "0"))
    except ValueError:
        return None

    if naxis < 1 or naxis1 < 2:
        return None
    # Guard against 2D images disguised as spectra (allow 1D or small multispec stacks)
    if naxis >= 2:
        try:
            naxis2 = int(headers.get("NAXIS2", "1"))
        except ValueError:
            return None
        if naxis2 > 10:
            return None

    fmt_map = {-32: "f", -64: "d", 16: "h", 32: "i"}
    if bitpix not in fmt_map:
        return None
    elem_size = abs(bitpix) // 8
    byte_count = naxis1 * elem_size
    if data_offset + byte_count > len(raw_bytes):
        return None

    try:
        crval1 = float(headers.get("CRVAL1", "nan"))
        cdelt1 = float(headers.get("CDELT1", headers.get("CD1_1", "nan")))
        crpix1 = float(headers.get("CRPIX1", "1.0"))
        bscale = float(headers.get("BSCALE", "1.0"))
        bzero = float(headers.get("BZERO", "0.0"))
        dc_flag = int(float(headers.get("DC-FLAG", "0")))
    except ValueError:
        return None

    if not (math.isfinite(crval1) and math.isfinite(cdelt1) and cdelt1 != 0.0):
        return None

    vals = struct.unpack(f">{naxis1}{fmt_map[bitpix]}", raw_bytes[data_offset : data_offset + byte_count])

    hints: Dict[str, str] = {}
    if headers.get("BUNIT"):
        hints["bunit"] = headers["BUNIT"]
    if headers.get("CUNIT1"):
        hints["wl_unit"] = headers["CUNIT1"]
        if wl_scale == 1.0:
            wl_unit, wl_scale = normalize_wavelength_unit(headers["CUNIT1"])
    if headers.get("OBSERVER"):
        hints["observer"] = headers["OBSERVER"]
    if headers.get("AIRMASS"):
        hints["airmass"] = headers["AIRMASS"]
    if headers.get("EXPTIME"):
        hints["exptime"] = headers["EXPTIME"]

    raw_rows: List[Tuple[float, float, Optional[float]]] = []
    for i, v in enumerate(vals):
        fl = v * bscale + bzero
        if not math.isfinite(fl):
            continue
        coord = crval1 + ((i + 1) - crpix1) * cdelt1
        wl = (10.0 ** coord) if dc_flag == 1 else coord
        if not math.isfinite(wl) or wl <= 0:
            continue
        raw_rows.append((wl, fl, None))

    if not raw_rows:
        return None

    scaled, has_errors, err_kind, med_abs_flux = _classify_col3_and_scale(
        raw_rows,
        col3_name="",
        wl_scale=wl_scale,
        flux_coeff=flux_coeff,
    )
    binned = _bin_spectrum_rows(scaled, max_points=max_points, err_kind=None)
    formatted = _format_spectrum_rows(binned, include_errors=False, wl_unit=wl_unit)

    return {
        "data": formatted,
        "has_errors": False,
        "err_kind": None,
        "header_hints": hints,
        "median_abs_flux": med_abs_flux,
        "u_wavelengths": wl_unit,
    }


def spectrum_quality_score(spec: Dict[str, Any]) -> Tuple[int, int, int, int, int, int]:
    """Return a comparable quality tuple so published/calibrated/metadata-rich spectra win."""
    has_publish = 1 if clean_meta_str(spec.get("publish")) else 0
    is_calibrated = 1 if clean_meta_str(spec.get("u_fluxes")).lower() not in {"", "uncalibrated"} else 0
    has_calib_by = 1 if clean_meta_str(spec.get("flux_calibrated_by")) else 0
    q_map = {"high": 3, "medium": 2, "low": 1}
    qual = q_map.get(clean_meta_str(spec.get("spec_quality")).lower(), 0)
    has_err = 1 if clean_meta_str(spec.get("u_errors")) else 0
    rich_fields = sum(
        1
        for k in (
            "observer",
            "reducer",
            "airmass",
            "exptime",
            "slit",
            "grism",
            "grating",
            "wl_medium",
            "extinction_corrected",
            "fits_url",
        )
        if clean_meta_str(spec.get(k))
    )
    return (has_publish, is_calibrated, has_calib_by, qual, has_err, rich_fields)


def select_representative_rows(
    rows: Sequence[Dict[str, Any]],
    get_mjd: Callable[[Dict[str, Any]], Optional[float]],
    get_score: Callable[[Dict[str, Any]], Tuple[int, ...]],
    max_spectra: Optional[int],
) -> List[Dict[str, Any]]:
    """Select up to ``max_spectra`` rows spanning the full MJD timeline.

    When ``len(rows) <= max_spectra`` (or ``max_spectra`` is None/<=0), all rows
    are returned sorted chronologically (highest quality first on identical epochs).
    Otherwise, earliest + latest + evenly spaced phase bins across the full timeline
    are chosen, preferring published / flux-calibrated / high-quality spectra in each bin.
    """
    indexed = [(idx, r, get_mjd(r), get_score(r)) for idx, r in enumerate(rows)]
    indexed.sort(key=lambda t: (t[2] is None, t[2] if t[2] is not None else 0.0, tuple(-x for x in t[3]), t[0]))

    if max_spectra is None or max_spectra <= 0 or len(indexed) <= max_spectra:
        return [t[1] for t in indexed]

    if max_spectra == 1:
        best = max(indexed, key=lambda t: (t[3], -t[0]))
        return [best[1]]

    dated = [t for t in indexed if t[2] is not None]
    undated = [t for t in indexed if t[2] is None]

    if len(dated) <= max_spectra:
        chosen = list(dated)
        if undated and len(chosen) < max_spectra:
            undated_best = sorted(undated, key=lambda t: (t[3], -t[0]), reverse=True)
            chosen.extend(undated_best[: max_spectra - len(chosen)])
        return [t[1] for t in chosen]

    t_min = dated[0][2]
    t_max = dated[-1][2]
    assert t_min is not None and t_max is not None

    if t_max <= t_min + 1e-6:
        best = sorted(dated, key=lambda t: (t[3], -t[0]), reverse=True)[:max_spectra]
        return [t[1] for t in best]

    # Always keep the highest-quality earliest and latest epochs
    chosen_ids = set()
    chosen_items = []

    earliest_pool = [t for t in dated if (t[2] - t_min) <= 0.1]
    earliest = max(earliest_pool, key=lambda t: (t[3], -t[0]))
    chosen_ids.add(earliest[0])
    chosen_items.append(earliest)

    latest_pool = [t for t in dated if (t_max - t[2]) <= 0.1 and t[0] not in chosen_ids]
    if latest_pool:
        latest = max(latest_pool, key=lambda t: (t[3], -t[0]))
        chosen_ids.add(latest[0])
        chosen_items.append(latest)

    remaining_slots = max_spectra - len(chosen_items)
    if remaining_slots > 0:
        span = t_max - t_min
        bins: List[List[Tuple[int, Dict[str, Any], Optional[float], Tuple[int, ...]]]] = [
            [] for _ in range(remaining_slots)
        ]
        for t in dated:
            if t[0] in chosen_ids:
                continue
            b_idx = int(((t[2] - t_min) / span) * remaining_slots)
            b_idx = max(0, min(remaining_slots - 1, b_idx))
            bins[b_idx].append(t)

        for bucket in bins:
            if bucket:
                best = max(bucket, key=lambda t: (t[3], -t[0]))
                chosen_ids.add(best[0])
                chosen_items.append(best)

    # Backfill if some phase bins had no observations
    if len(chosen_items) < max_spectra:
        leftovers = [t for t in dated if t[0] not in chosen_ids]
        leftovers.sort(key=lambda t: (t[3], -t[0]), reverse=True)
        for t in leftovers[: max_spectra - len(chosen_items)]:
            chosen_ids.add(t[0])
            chosen_items.append(t)

    chosen_items.sort(key=lambda t: (t[2] is None, t[2] if t[2] is not None else 0.0, t[0]))
    return [t[1] for t in chosen_items]


def _merge_source_aliases(a: str, b: str) -> str:
    parts: List[str] = []
    for raw in (a, b):
        for tok in str(raw or "").split(","):
            t = tok.strip()
            if t and t not in parts:
                parts.append(t)
    return ",".join(parts)


def find_duplicate_spectrum_index(
    cand: Dict[str, Any],
    existing_list: Sequence[Dict[str, Any]],
) -> Optional[int]:
    """Return index of a matching spectrum in ``existing_list``, or ``None``."""
    cand_fn = clean_meta_str(cand.get("filename"))
    cand_time = str(cand.get("time", "") or "").strip()
    cand_tel = clean_meta_str(cand.get("telescope")).lower()
    cand_inst = clean_meta_str(cand.get("instrument")).lower()

    cand_mjd: Optional[float] = None
    if cand_time:
        try:
            cand_mjd = float(cand_time)
        except ValueError:
            pass

    for idx, ex in enumerate(existing_list):
        ex_fn = clean_meta_str(ex.get("filename"))
        if cand_fn and ex_fn and cand_fn == ex_fn:
            return idx

        ex_time = str(ex.get("time", "") or "").strip()
        ex_tel = clean_meta_str(ex.get("telescope")).lower()
        ex_inst = clean_meta_str(ex.get("instrument")).lower()

        match_inst = (cand_inst and cand_inst == ex_inst) or (cand_tel and cand_tel == ex_tel)
        if not match_inst:
            continue

        if cand_mjd is not None:
            try:
                ex_mjd = float(ex_time)
                if abs(cand_mjd - ex_mjd) < 0.05:  # within ~1.2 hours
                    return idx
            except ValueError:
                pass
        elif cand_time and ex_time:
            c_d = cand_time.split()[0].replace("-", "/")
            e_d = ex_time.split()[0].replace("-", "/")
            if c_d == e_d:
                return idx

    return None


def merge_spectrum_into_list(
    cand: Dict[str, Any],
    existing_list: List[Dict[str, Any]],
) -> str:
    """Insert ``cand`` or upgrade/enrich a duplicate in ``existing_list``.

    Returns one of ``"added"``, ``"upgraded"``, or ``"duplicate"``.
    """
    dup_idx = find_duplicate_spectrum_index(cand, existing_list)
    if dup_idx is None:
        existing_list.append(cand)
        return "added"

    ex = existing_list[dup_idx]
    if spectrum_quality_score(cand) > spectrum_quality_score(ex):
        upgraded = dict(cand)
        # Preserve any non-empty metadata keys from the older record that aren't in cand
        for k, v in ex.items():
            if k not in upgraded and v not in (None, "", []):
                upgraded[k] = v
        merged_src = _merge_source_aliases(ex.get("source", ""), cand.get("source", ""))
        if merged_src:
            upgraded["source"] = merged_src
        existing_list[dup_idx] = upgraded
        return "upgraded"

    # Backfill missing metadata onto the existing higher/equal-quality record
    for k, v in cand.items():
        if k == "data":
            continue
        if k not in ex and v not in (None, "", []):
            ex[k] = v
    merged_src = _merge_source_aliases(ex.get("source", ""), cand.get("source", ""))
    if merged_src:
        ex["source"] = merged_src
    return "duplicate"
