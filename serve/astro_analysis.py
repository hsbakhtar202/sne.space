"""Pure-stdlib astrophysical analysis engine for sne.space.

Provides quantitative supernova science directly from catalog JSON records with
zero third-party runtime dependencies (runs inside the stdlib-only container):

1. ``summarize_spectra_catalog`` — lightweight per-epoch spectral metadata catalog
2. ``fit_bazin_lightcurve`` — parametric Bazin et al. (2009) supernova light-curve
   fit yielding analytic peak epoch ``t_max``, ``m_peak``, ``M_peak``, rest-frame
   ``delta_m15``, ``tau_rise``, ``tau_fall``, and reduced chi-squared
3. ``compute_bolometric_sed`` — Milky-Way extinction-corrected multi-band Planck
   blackbody SED fitting across UVOT/optical/NIR bands yielding ``T_eff(t)``,
   ``R_ph(t)``, ``L_bol(t)``, and integrated radiated energy ``E_rad``
4. ``measure_spectral_lines`` — automated rest-frame absorption-minimum ejecta
   velocity ``v_ej`` (km/s) and pseudo-equivalent width ``pEW`` (Angstrom)
   measurement for canonical SN diagnostic lines (Si II, H-alpha, H-beta, He I,
   Fe II, Ca II, O I)
"""
from __future__ import annotations

import math
import statistics
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple

# Physical constants (CGS)
C_CGS = 2.99792458e10          # cm / s
C_KMS = 299792.458             # km / s
H_PLANCK = 6.62607015e-27      # erg s
K_BOLTZ = 1.380649e-16         # erg / K
SIGMA_SB = 5.670374419e-5      # erg / (cm^2 s K^4)
MPC_TO_CM = 3.08567758149e24   # cm / Mpc
AU_TO_CM = 1.495978707e13      # cm / AU
DAY_TO_S = 86400.0

# ---------------------------------------------------------------------------
# Filter table: (lambda_eff_Angstrom, F_lambda_0_AB_erg_s_cm2_A, R_lambda = A_band/E(B-V), vega_to_ab_offset)
# AB F_lambda_0 = c * 10^(-48.6/2.5) / lambda^2  [converted to per-Angstrom]
# R_lambda values from Schlafly & Finkbeiner (2011) (R_V = 3.1) & Brown et al. (2010) for UVOT.
# ---------------------------------------------------------------------------
def _ab_flam0(lam_a: float) -> float:
    """Zero-point flux density F_lambda (erg/s/cm^2/A) for m_AB = 0 at wavelength lam_a [A]."""
    # F_nu(0) = 3.631e-20 erg/s/cm^2/Hz; F_lambda [per A] = F_nu * c_A / lam_A^2
    c_a = 2.99792458e18  # Angstrom / s
    return 3.631e-20 * c_a / (lam_a * lam_a)


# Mapping: canonical band key -> (lambda_eff_A, R_lambda, default_vega_to_ab)
FILTER_TABLE: Dict[str, Tuple[float, float, float]] = {
    # Swift UVOT (Vega system by default; offsets from Breeveld et al. 2011)
    "UVW2": (2030.0, 8.20, 1.73),
    "UVM2": (2231.0, 9.25, 1.69),
    "UVW1": (2634.0, 6.60, 1.51),
    # Johnson-Cousins (Vega by default)
    "U":    (3656.0, 4.33, 0.79),
    "B":    (4380.0, 3.63, -0.09),
    "V":    (5450.0, 2.74, 0.02),
    "R":    (6410.0, 2.17, 0.21),
    "I":    (7980.0, 1.51, 0.45),
    # SDSS / Pan-STARRS / ZTF / LSST (AB by default)
    "u":    (3551.0, 4.24, 0.0),
    "g":    (4770.0, 3.30, 0.0),
    "r":    (6231.0, 2.29, 0.0),
    "i":    (7625.0, 1.70, 0.0),
    "z":    (9134.0, 1.26, 0.0),
    "y":    (9633.0, 1.09, 0.0),
    # ATLAS / Gaia (AB by default; Gaia G Vega->AB ≈ +0.10)
    "c":    (5330.0, 2.86, 0.0),
    "o":    (6790.0, 2.02, 0.0),
    "G":    (6218.0, 2.50, 0.10),
    # NIR 2MASS (Vega by default)
    "J":    (12350.0, 0.72, 0.91),
    "H":    (16620.0, 0.46, 1.39),
    "K":    (21590.0, 0.31, 1.85),
}

_BAND_ALIASES = {
    "cyan": "c",
    "orange": "o",
    "ztf-g": "g",
    "ztf-r": "r",
    "ztf-i": "i",
    "g-ztf": "g",
    "r-ztf": "r",
    "i-ztf": "i",
    "ps1-g": "g",
    "ps1-r": "r",
    "ps1-i": "i",
    "ps1-z": "z",
    "u'": "u",
    "g'": "g",
    "r'": "r",
    "i'": "i",
    "z'": "z",
    "uvw2": "UVW2",
    "uvm2": "UVM2",
    "uvw1": "UVW1",
    "w2": "UVW2",
    "m2": "UVM2",
    "w1": "UVW1",
    "ks": "K",
}

_OPTICAL_BAND_PREFERENCE = ["r", "g", "V", "o", "c", "B", "R", "i", "G", "I", "z", "u", "U"]


def _normalize_band(band: str) -> Optional[str]:
    b = str(band or "").strip()
    if not b:
        return None
    if b in FILTER_TABLE:
        return b
    low = b.lower()
    if low in _BAND_ALIASES:
        return _BAND_ALIASES[low]
    if low in FILTER_TABLE:
        return low
    if b.upper() in FILTER_TABLE:
        return b.upper()
    return None


def _extract_first_float(event_data: Dict[str, Any], key: str) -> Optional[float]:
    val = event_data.get(key)
    if isinstance(val, list) and val:
        v0 = val[0]
        raw = v0.get("value") if isinstance(v0, dict) else v0
    elif isinstance(val, dict):
        raw = val.get("value")
    else:
        raw = val
    if raw is None:
        return None
    try:
        f = float(str(raw).strip())
        return f if math.isfinite(f) else None
    except (ValueError, TypeError):
        return None


def _luminosity_distance_mpc(event_data: Dict[str, Any]) -> Optional[float]:
    dl = _extract_first_float(event_data, "lumdist")
    if dl is not None and dl > 0:
        return dl
    z = _extract_first_float(event_data, "redshift")
    if z is not None and z > 0:
        # Flat Lambda-CDM (H0=70, Om=0.3, Ol=0.7) Simpson integration
        h0 = 70.0
        om = 0.3
        ol = 0.7
        n = 100
        dz = z / n
        total = 0.0
        for i in range(n + 1):
            zi = i * dz
            ez = math.sqrt(om * (1.0 + zi) ** 3 + ol)
            w = 1.0 if (i == 0 or i == n) else (4.0 if i % 2 == 1 else 2.0)
            total += w / ez
        dc = (C_KMS / h0) * (dz / 3.0) * total
        return dc * (1.0 + z)
    return None


# ---------------------------------------------------------------------------
# 1. Lightweight Spectra Catalog Summary (list_spectra)
# ---------------------------------------------------------------------------

def summarize_spectra_catalog(name: str, event_data: Dict[str, Any]) -> Dict[str, Any]:
    """Return compact per-epoch metadata for every spectrum on an event."""
    spectra = event_data.get("spectra") or []
    sources_by_alias: Dict[str, Dict[str, Any]] = {}
    for s in event_data.get("sources") or []:
        if isinstance(s, dict) and s.get("alias"):
            sources_by_alias[str(s["alias"])] = s

    epochs: List[Dict[str, Any]] = []
    for idx, spec in enumerate(spectra):
        if not isinstance(spec, dict):
            continue
        data = spec.get("data") or []
        w_min: Optional[float] = None
        w_max: Optional[float] = None
        has_err = False
        n_pts = 0
        for row in data:
            if not isinstance(row, list) or len(row) < 2:
                continue
            try:
                w = float(row[0])
                float(row[1])
            except (ValueError, TypeError):
                continue
            if not math.isfinite(w):
                continue
            n_pts += 1
            if w_min is None or w < w_min:
                w_min = w
            if w_max is None or w > w_max:
                w_max = w
            if len(row) >= 3 and row[2] not in (None, "", "0", "0.0"):
                has_err = True

        src_str = str(spec.get("source") or "")
        bibcodes: List[str] = []
        for tok in src_str.split(","):
            srec = sources_by_alias.get(tok.strip())
            if srec and srec.get("bibcode"):
                bibcodes.append(str(srec["bibcode"]))

        item: Dict[str, Any] = {
            "epoch_index": idx,
            "time_mjd": spec.get("time"),
            "telescope": spec.get("telescope"),
            "instrument": spec.get("instrument"),
            "u_wavelengths": spec.get("u_wavelengths", "Angstrom"),
            "u_fluxes": spec.get("u_fluxes", "Uncalibrated"),
            "has_flux_errors": has_err,
            "num_data_points": n_pts,
            "wavelength_range_angstrom": (
                [round(w_min, 1), round(w_max, 1)] if (w_min is not None and w_max is not None) else None
            ),
            "source": src_str or None,
        }
        if bibcodes:
            item["bibcodes"] = bibcodes
        for opt_key in (
            "observer", "reducer", "survey", "wl_medium",
            "spec_quality", "exptime", "airmass", "slit",
            "publish", "filename",
        ):
            if spec.get(opt_key):
                item[opt_key] = spec[opt_key]
        epochs.append(item)

    return {
        "name": name,
        "total_spectra": len(epochs),
        "calibrated_count": sum(1 for e in epochs if str(e.get("u_fluxes", "")).lower() != "uncalibrated"),
        "epochs": epochs,
    }


# ---------------------------------------------------------------------------
# Pure-Python Nelder-Mead Simplex Optimizer
# ---------------------------------------------------------------------------

def _nelder_mead(
    fn: Callable[[List[float]], float],
    x0: List[float],
    step: List[float],
    max_iter: int = 450,
    tol: float = 1e-7,
) -> Tuple[List[float], float]:
    """Derivative-free Nelder-Mead simplex minimization in pure stdlib Python."""
    n = len(x0)
    simplex: List[List[float]] = [list(x0)]
    for i in range(n):
        pt = list(x0)
        pt[i] += step[i] if step[i] != 0 else 0.1
        simplex.append(pt)
    fvals = [fn(p) for p in simplex]

    alpha, gamma, rho, sigma = 1.0, 2.0, 0.5, 0.5
    for _ in range(max_iter):
        order = sorted(range(n + 1), key=lambda k: fvals[k])
        simplex = [simplex[k] for k in order]
        fvals = [fvals[k] for k in order]

        if fvals[-1] - fvals[0] < tol:
            break

        centroid = [sum(simplex[k][j] for k in range(n)) / n for j in range(n)]
        xr = [centroid[j] + alpha * (centroid[j] - simplex[-1][j]) for j in range(n)]
        fr = fn(xr)

        if fvals[0] <= fr < fvals[-2]:
            simplex[-1], fvals[-1] = xr, fr
        elif fr < fvals[0]:
            xe = [centroid[j] + gamma * (xr[j] - centroid[j]) for j in range(n)]
            fe = fn(xe)
            if fe < fr:
                simplex[-1], fvals[-1] = xe, fe
            else:
                simplex[-1], fvals[-1] = xr, fr
        else:
            xc = [centroid[j] + rho * (simplex[-1][j] - centroid[j]) for j in range(n)]
            fc = fn(xc)
            if fc < fvals[-1]:
                simplex[-1], fvals[-1] = xc, fc
            else:
                best = simplex[0]
                for k in range(1, n + 1):
                    simplex[k] = [best[j] + sigma * (simplex[k][j] - best[j]) for j in range(n)]
                    fvals[k] = fn(simplex[k])

    return simplex[0], fvals[0]


# ---------------------------------------------------------------------------
# 2. Parametric Bazin Light-Curve Fit (fit_lightcurve)
# ---------------------------------------------------------------------------

def _bazin_flux(t: float, a: float, b: float, t0: float, tau_rise: float, tau_fall: float) -> float:
    x_fall = max(-60.0, min(60.0, -(t - t0) / tau_fall))
    x_rise = max(-60.0, min(60.0, -(t - t0) / tau_rise))
    return a * math.exp(x_fall) / (1.0 + math.exp(x_rise)) + b


def fit_bazin_lightcurve(
    name: str,
    event_data: Dict[str, Any],
    band: Optional[str] = None,
) -> Dict[str, Any]:
    """Fit Bazin et al. (2009) parametric light curve to a supernova band."""
    phot = event_data.get("photometry") or []
    by_band: Dict[str, List[Tuple[float, float, float]]] = {}

    for p in phot:
        if not isinstance(p, dict):
            continue
        if p.get("upperlimit") or p.get("kind") == "non_detection":
            continue
        raw_mag = str(p.get("magnitude", "")).strip()
        if not raw_mag or raw_mag.startswith(">"):
            continue
        b_raw = str(p.get("band") or "").strip()
        if not b_raw:
            continue
        try:
            t = float(p.get("time"))
            m = float(raw_mag)
        except (TypeError, ValueError):
            continue
        if not (math.isfinite(t) and math.isfinite(m) and 0.0 < m < 35.0):
            continue
        try:
            em = float(p.get("e_magnitude")) if p.get("e_magnitude") is not None else 0.08
            if not math.isfinite(em) or em <= 0:
                em = 0.08
        except (TypeError, ValueError):
            em = 0.08
        em = max(0.02, min(1.0, em))
        by_band.setdefault(b_raw, []).append((t, m, em))

    if not by_band:
        return {"name": name, "error": "No photometric detections available for light-curve fitting."}

    selected_band: Optional[str] = None
    if band:
        req = band.strip()
        if req in by_band:
            selected_band = req
        else:
            for k in by_band:
                if k.lower() == req.lower():
                    selected_band = k
                    break
        if selected_band is None:
            return {
                "name": name,
                "error": f"Band '{band}' not found. Available bands: {sorted(by_band.keys())}",
            }
    else:
        def _band_rank(b: str) -> Tuple[int, float, int]:
            pts = by_band[b]
            span = (max(x[0] for x in pts) - min(x[0] for x in pts)) if pts else 0.0
            pref = -_OPTICAL_BAND_PREFERENCE.index(b) if b in _OPTICAL_BAND_PREFERENCE else -99
            return (len(pts), span, pref)

        selected_band = max(by_band.keys(), key=_band_rank)

    pts = sorted(by_band[selected_band], key=lambda x: x[0])
    # Restrict to the primary outburst window around the brightest detection (±120 d)
    brightest = min(pts, key=lambda x: x[1])
    t_ref = brightest[0]
    m_ref = brightest[1]
    pts = [p for p in pts if (t_ref - 80.0) <= p[0] <= (t_ref + 180.0)]

    if len(pts) < 5:
        return {
            "name": name,
            "band": selected_band,
            "n_points": len(pts),
            "available_bands": {k: len(v) for k, v in by_band.items()},
            "error": f"Need at least 5 detections in band '{selected_band}' around peak for Bazin fit (found {len(pts)}).",
        }

    t_span = pts[-1][0] - pts[0][0]
    if t_span < 3.0:
        return {
            "name": name,
            "band": selected_band,
            "n_points": len(pts),
            "error": f"Time baseline too short ({t_span:.2f} d) for parametric Bazin fit.",
        }

    # Convert to relative flux space (f = 1.0 at m_ref) with t shifted by t_ref
    obs: List[Tuple[float, float, float]] = []
    for t, m, em in pts:
        dt = t - t_ref
        f = 10.0 ** (-0.4 * (m - m_ref))
        ef = max(0.03 * f, (math.log(10.0) / 2.5) * f * em)
        obs.append((dt, f, ef))

    # Parameters: [log_a, b, dt0, log_tau_rise, log_tau_diff]
    # where tau_fall = tau_rise + exp(log_tau_diff) guarantees tau_fall > tau_rise > 0!
    def _loss(params: List[float]) -> float:
        log_a, b, dt0, log_tr, log_td = params
        if log_a < -4.0 or log_a > 6.0 or log_tr < -1.2 or log_tr > 4.2 or log_td < -1.2 or log_td > 5.5:
            return 1e18
        if abs(dt0) > 60.0 or b < -0.15 or b > 0.5:
            return 1e18
        a = math.exp(log_a)
        tr = math.exp(log_tr)
        tf = tr + math.exp(log_td)
        if tf / tr < 1.08:
            return 1e18
        chi2 = 0.0
        for dt, f, ef in obs:
            pred = _bazin_flux(dt, a, b, dt0, tr, tf)
            r = (pred - f) / ef
            chi2 += r * r
        # Mild regularization against degenerate huge baseline B
        chi2 += 2.0 * (b / 0.1) ** 2
        return chi2

    # Multi-start grid over rise/fall timescales (SN Ia fast vs Type II slow plateau)
    starts = [
        [math.log(2.0), 0.0, -3.0, math.log(4.0), math.log(18.0)],
        [math.log(2.0), 0.0, -6.0, math.log(7.0), math.log(35.0)],
        [math.log(2.5), 0.0, -1.5, math.log(2.5), math.log(65.0)],
    ]
    best_p = starts[0]
    best_chi2 = 1e18
    for x0 in starts:
        p_opt, val = _nelder_mead(_loss, x0, [0.4, 0.03, 3.0, 0.4, 0.5], max_iter=450)
        if val < best_chi2:
            best_chi2 = val
            best_p = p_opt

    log_a, b_opt, dt0, log_tr, log_td = best_p
    a_opt = math.exp(log_a)
    tau_rise = math.exp(log_tr)
    tau_fall = tau_rise + math.exp(log_td)

    # Analytic Bazin peak time: dt_max = dt0 + tau_rise * ln(tau_fall/tau_rise - 1)
    ratio = tau_fall / tau_rise
    dt_max = dt0 + tau_rise * math.log(max(1e-6, ratio - 1.0))
    t_max_mjd = t_ref + dt_max
    f_peak = _bazin_flux(dt_max, a_opt, b_opt, dt0, tau_rise, tau_fall)
    if f_peak <= 0:
        return {"name": name, "band": selected_band, "error": "Bazin fit produced non-positive peak flux."}

    m_peak = m_ref - 2.5 * math.log10(f_peak)

    z = _extract_first_float(event_data, "redshift") or 0.0
    dt_15 = 15.0 * (1.0 + max(0.0, z))
    f_15 = _bazin_flux(dt_max + dt_15, a_opt, b_opt, dt0, tau_rise, tau_fall)
    delta_m15 = (-2.5 * math.log10(f_15 / f_peak)) if f_15 > 0 else None

    # Compute RMS residuals in magnitude space
    sq_err_mag = []
    for dt, f, _ in obs:
        pred = _bazin_flux(dt, a_opt, b_opt, dt0, tau_rise, tau_fall)
        if pred > 0 and f > 0:
            sq_err_mag.append((-2.5 * math.log10(pred / f)) ** 2)
    rms_mag = math.sqrt(sum(sq_err_mag) / len(sq_err_mag)) if sq_err_mag else None

    dof = max(1, len(obs) - 5)
    chi2_red = best_chi2 / dof

    dl_mpc = _luminosity_distance_mpc(event_data)
    dist_mod = (5.0 * math.log10(dl_mpc * 1e5)) if (dl_mpc and dl_mpc > 0) else None
    ebv = _extract_first_float(event_data, "ebv") or 0.0
    norm_b = _normalize_band(selected_band)
    a_band = (FILTER_TABLE[norm_b][1] * ebv) if (norm_b and norm_b in FILTER_TABLE) else 0.0
    m_peak_abs = (m_peak - dist_mod - a_band) if dist_mod is not None else None

    # Generate 40 smooth curve sample points across the observed span
    t_lo = pts[0][0]
    t_hi = pts[-1][0]
    curve: List[List[float]] = []
    for i in range(40):
        ti = t_lo + (t_hi - t_lo) * (i / 39.0)
        fi = _bazin_flux(ti - t_ref, a_opt, b_opt, dt0, tau_rise, tau_fall)
        if fi > 1e-6:
            mi = m_ref - 2.5 * math.log10(fi)
            if 0.0 < mi < 35.0:
                curve.append([round(ti, 4), round(mi, 4)])

    res: Dict[str, Any] = {
        "name": name,
        "model": "Bazin (2009)",
        "band": selected_band,
        "n_points": len(obs),
        "available_bands": {k: len(v) for k, v in by_band.items()},
        "t_max_mjd": round(t_max_mjd, 4),
        "m_peak_app": round(m_peak, 4),
        "tau_rise_days": round(tau_rise, 3),
        "tau_fall_days": round(tau_fall, 3),
        "t_0_mjd": round(t_ref + dt0, 4),
        "delta_m15_mag": round(delta_m15, 4) if delta_m15 is not None else None,
        "chi2_red": round(chi2_red, 3),
        "rms_mag": round(rms_mag, 4) if rms_mag is not None else None,
        "fit_curve_mjd_mag": curve,
    }
    if m_peak_abs is not None:
        res["m_peak_abs_dered"] = round(m_peak_abs, 4)
        res["distance_modulus"] = round(dist_mod, 4)
        res["a_band_mw"] = round(a_band, 4)
    return res


# ---------------------------------------------------------------------------
# 3. Multi-Band Blackbody SED & Pseudo-Bolometric Light Curve
# ---------------------------------------------------------------------------

def _planck_blam_cgs_per_angstrom(lam_a: float, temp_k: float) -> float:
    """Planck function B_lambda(T) in erg / (s cm^2 sr Angstrom)."""
    lam_cm = lam_a * 1e-8
    x = (H_PLANCK * C_CGS) / (lam_cm * K_BOLTZ * temp_k)
    if x > 700.0:
        return 0.0
    # Convert per-cm to per-Angstrom (* 1e-8)
    return (2.0 * H_PLANCK * C_CGS * C_CGS / (lam_cm ** 5)) / math.expm1(x) * 1e-8


def _fit_blackbody_epoch(
    sed_points: List[Tuple[float, float, float]],
) -> Tuple[float, float, float, float]:
    """Fit Planck blackbody F_lam = omega * pi * B_lam(T) to (lam_rest_A, flam, e_flam).

    Uses exact analytic optimal solid angle ``omega*(T)`` at every temperature T
    combined with coarse-grid + golden-section refinement over T in [2500, 50000] K.
    Returns ``(T_best_K, T_err_K, omega_best, chi2_red)``.
    """
    def _eval_t(temp_k: float) -> Tuple[float, float]:
        num = 0.0
        den = 0.0
        bvals = []
        for lam_a, f, ef in sed_points:
            b = math.pi * _planck_blam_cgs_per_angstrom(lam_a, temp_k)
            w = 1.0 / (ef * ef)
            bvals.append((b, f, ef))
            num += w * f * b
            den += w * b * b
        if den <= 0 or num <= 0:
            return 1e30, 0.0
        omega = num / den
        chi2 = 0.0
        for b, f, ef in bvals:
            r = (omega * b - f) / ef
            chi2 += r * r
        return chi2, omega

    # Log-spaced coarse grid guarantees global minimum
    grid_t = [2500.0 * (50000.0 / 2500.0) ** (i / 60.0) for i in range(61)]
    best_i = 0
    best_chi2 = 1e30
    for i, tk in enumerate(grid_t):
        c2, _ = _eval_t(tk)
        if c2 < best_chi2:
            best_chi2 = c2
            best_i = i

    lo = grid_t[max(0, best_i - 2)]
    hi = grid_t[min(len(grid_t) - 1, best_i + 2)]
    phi = (math.sqrt(5.0) - 1.0) / 2.0
    for _ in range(35):
        m1 = hi - phi * (hi - lo)
        m2 = lo + phi * (hi - lo)
        if _eval_t(m1)[0] < _eval_t(m2)[0]:
            hi = m2
        else:
            lo = m1
    t_best = 0.5 * (lo + hi)
    chi2_best, omega_best = _eval_t(t_best)

    # Estimate 1-sigma T uncertainty via finite-difference curvature d^2(chi2)/dT^2
    dt = max(50.0, 0.02 * t_best)
    c_lo, _ = _eval_t(max(2000.0, t_best - dt))
    c_hi, _ = _eval_t(min(60000.0, t_best + dt))
    curv = (c_lo - 2.0 * chi2_best + c_hi) / (dt * dt)
    t_err = math.sqrt(2.0 / curv) if curv > 1e-12 else 0.15 * t_best
    t_err = min(t_err, 0.5 * t_best)

    dof = max(1, len(sed_points) - 2)
    return t_best, t_err, omega_best, chi2_best / dof


def compute_bolometric_sed(
    name: str,
    event_data: Dict[str, Any],
    *,
    bin_days: float = 1.5,
    max_epochs: int = 40,
) -> Dict[str, Any]:
    """Compute multi-band blackbody SED & pseudo-bolometric light curve."""
    phot = event_data.get("photometry") or []
    z = _extract_first_float(event_data, "redshift") or 0.0
    ebv = _extract_first_float(event_data, "ebv") or 0.0
    dl_mpc = _luminosity_distance_mpc(event_data)
    dl_cm = (dl_mpc * MPC_TO_CM) if (dl_mpc and dl_mpc > 0) else None

    dets: List[Tuple[float, str, float, float, str]] = []
    for p in phot:
        if not isinstance(p, dict):
            continue
        if p.get("upperlimit") or p.get("kind") == "non_detection":
            continue
        raw_mag = str(p.get("magnitude", "")).strip()
        if not raw_mag or raw_mag.startswith(">"):
            continue
        b = _normalize_band(str(p.get("band") or ""))
        if not b or b not in FILTER_TABLE:
            continue
        try:
            t = float(p.get("time"))
            m = float(raw_mag)
        except (TypeError, ValueError):
            continue
        if not (math.isfinite(t) and math.isfinite(m) and 0.0 < m < 35.0):
            continue
        try:
            em = float(p.get("e_magnitude")) if p.get("e_magnitude") is not None else 0.08
            if not math.isfinite(em) or em <= 0:
                em = 0.08
        except (TypeError, ValueError):
            em = 0.08
        sys_str = str(p.get("system") or "").strip().lower()
        dets.append((t, b, m, max(0.03, min(0.5, em)), sys_str))

    if len(dets) < 3:
        return {
            "name": name,
            "epochs": [],
            "error": "Insufficient multi-band detections for blackbody SED fitting (need >= 3 bands).",
        }

    dets.sort(key=lambda x: x[0])

    # Cluster into multi-band nights within bin_days
    clusters: List[List[Tuple[float, str, float, float, str]]] = []
    cur: List[Tuple[float, str, float, float, str]] = [dets[0]]
    for d in dets[1:]:
        if d[0] - cur[0][0] <= bin_days:
            cur.append(d)
        else:
            clusters.append(cur)
            cur = [d]
    clusters.append(cur)

    epochs_out: List[Dict[str, Any]] = []
    for cl in clusters:
        # Collapse duplicate observations per band within the night via inverse-variance mean
        per_band: Dict[str, List[Tuple[float, float, str]]] = {}
        for _, b, m, em, sys_s in cl:
            per_band.setdefault(b, []).append((m, em, sys_s))
        if len(per_band) < 3:
            continue

        lam_list = [FILTER_TABLE[b][0] for b in per_band]
        if (max(lam_list) - min(lam_list)) < 1200.0:
            continue

        mean_mjd = statistics.mean(d[0] for d in cl)
        sed_pts: List[Tuple[float, float, float]] = []
        used_bands: List[str] = []

        for b, vals in sorted(per_band.items(), key=lambda kv: FILTER_TABLE[kv[0]][0]):
            w_sum = sum(1.0 / (e * e) for _, e, _ in vals)
            m_avg = sum(m / (e * e) for m, e, _ in vals) / w_sum
            e_avg = max(0.03, math.sqrt(1.0 / w_sum))
            lam_obs, r_lam, default_vega_ab = FILTER_TABLE[b]
            sys_s = vals[0][2]
            if sys_s == "ab":
                m_ab = m_avg
            elif sys_s == "vega":
                m_ab = m_avg + default_vega_ab
            else:
                m_ab = m_avg + default_vega_ab

            # Milky Way extinction correction (observed frame)
            m_dered = m_ab - r_lam * ebv
            flam_obs = _ab_flam0(lam_obs) * (10.0 ** (-0.4 * m_dered))
            # Transform to rest frame: lam_rest = lam_obs/(1+z), F_lam_rest = F_lam_obs * (1+z)
            lam_rest = lam_obs / (1.0 + max(0.0, z))
            flam_rest = flam_obs * (1.0 + max(0.0, z))
            # Include 5% systematic floor for cross-survey zero-point calibration
            eflam_rest = flam_rest * math.hypot((math.log(10.0) / 2.5) * e_avg, 0.05)
            sed_pts.append((lam_rest, flam_rest, eflam_rest))
            used_bands.append(b)

        t_k, t_err, omega, chi2_red = _fit_blackbody_epoch(sed_pts)
        # Observed bolometric flux F_bol = omega * sigma_SB * T^4
        f_bol = omega * SIGMA_SB * (t_k ** 4)
        ep: Dict[str, Any] = {
            "mjd": round(mean_mjd, 4),
            "bands": used_bands,
            "n_bands": len(used_bands),
            "temp_k": round(t_k, 1),
            "temp_err_k": round(t_err, 1),
            "f_bol_erg_s_cm2": float(f"{f_bol:.4e}"),
            "chi2_red": round(chi2_red, 3),
        }
        if dl_cm is not None:
            # omega = (R_ph / d_L)^2  (in rest frame after (1+z) flux correction)
            r_cm = dl_cm * math.sqrt(max(0.0, omega))
            l_bol = 4.0 * math.pi * (r_cm ** 2) * SIGMA_SB * (t_k ** 4)
            ep["radius_cm"] = float(f"{r_cm:.4e}")
            ep["radius_au"] = round(r_cm / AU_TO_CM, 2)
            ep["l_bol_erg_s"] = float(f"{l_bol:.4e}")
            if l_bol > 0:
                ep["log10_l_bol"] = round(math.log10(l_bol), 4)
        epochs_out.append(ep)

    if not epochs_out:
        return {
            "name": name,
            "epochs": [],
            "error": "No epochs found with >= 3 distinct bands spanning >= 1200 Angstrom.",
        }

    # Subsample evenly if there are more than max_epochs nights
    if len(epochs_out) > max_epochs:
        idxs = [round(i * (len(epochs_out) - 1) / (max_epochs - 1)) for i in range(max_epochs)]
        seen = set()
        epochs_out = [epochs_out[i] for i in idxs if not (i in seen or seen.add(i))]

    summary: Dict[str, Any] = {
        "name": name,
        "redshift_used": z,
        "ebv_mw_used": ebv,
        "lumdist_mpc": round(dl_mpc, 3) if dl_mpc else None,
        "n_epochs": len(epochs_out),
        "epochs": epochs_out,
    }

    if dl_cm is not None:
        peak_ep = max(epochs_out, key=lambda e: e.get("l_bol_erg_s", 0.0))
        summary["peak_mjd"] = peak_ep["mjd"]
        summary["peak_l_bol_erg_s"] = peak_ep["l_bol_erg_s"]
        summary["peak_log10_l_bol"] = peak_ep.get("log10_l_bol")
        summary["peak_temp_k"] = peak_ep["temp_k"]
        if len(epochs_out) >= 2:
            e_rad = 0.0
            for a, b in zip(epochs_out, epochs_out[1:]):
                dt_rest_s = ((b["mjd"] - a["mjd"]) / (1.0 + max(0.0, z))) * DAY_TO_S
                if dt_rest_s > 0:
                    e_rad += 0.5 * (a["l_bol_erg_s"] + b["l_bol_erg_s"]) * dt_rest_s
            summary["radiated_energy_erg"] = float(f"{e_rad:.4e}")

    return summary


# ---------------------------------------------------------------------------
# 4. Automated Spectral Line & Ejecta Velocity Measurement
# ---------------------------------------------------------------------------

# (label, rest_wavelength_A, v_min_kms, v_max_kms, blue_cont_offset_A, red_cont_offset_A)
DIAGNOSTIC_LINES: List[Tuple[str, float, float, float, Tuple[float, float], Tuple[float, float]]] = [
    ("Ca II H&K", 3945.2, 4000.0, 25000.0, (-420.0, -280.0), (50.0, 180.0)),
    ("H-beta",    4861.3, 2000.0, 20000.0, (-420.0, -280.0), (40.0, 170.0)),
    ("Fe II 5169", 5169.0, 2000.0, 18000.0, (-380.0, -240.0), (40.0, 150.0)),
    ("He I 5876", 5875.6, 2000.0, 18000.0, (-420.0, -260.0), (40.0, 160.0)),
    ("Si II 6355", 6355.0, 3000.0, 22000.0, (-520.0, -340.0), (40.0, 180.0)),
    ("H-alpha",   6562.8, 2000.0, 22000.0, (-560.0, -360.0), (60.0, 240.0)),
    ("O I 7774",  7774.0, 2000.0, 18000.0, (-500.0, -320.0), (60.0, 200.0)),
    ("Ca II NIR", 8579.0, 4000.0, 25000.0, (-750.0, -520.0), (80.0, 260.0)),
]


def _boxcar_smooth(ys: Sequence[float], half_w: int) -> List[float]:
    n = len(ys)
    if half_w <= 0 or n < 3:
        return list(ys)
    out = [0.0] * n
    for i in range(n):
        lo = max(0, i - half_w)
        hi = min(n, i + half_w + 1)
        out[i] = sum(ys[lo:hi]) / (hi - lo)
    return out


def measure_spectral_lines(
    name: str,
    event_data: Dict[str, Any],
    epoch_index: int = 0,
) -> Dict[str, Any]:
    """Measure rest-frame absorption-minimum ejecta velocities & pEWs on a spectrum."""
    spectra = event_data.get("spectra") or []
    if not spectra:
        return {"name": name, "error": "No spectra available for this supernova."}
    if epoch_index < 0 or epoch_index >= len(spectra):
        return {
            "name": name,
            "error": f"Invalid epoch_index {epoch_index}. Available range: 0..{len(spectra) - 1}.",
        }

    spec = spectra[epoch_index]
    z = _extract_first_float(event_data, "redshift") or 0.0
    raw_pts: List[Tuple[float, float]] = []
    for row in spec.get("data") or []:
        if not isinstance(row, list) or len(row) < 2:
            continue
        try:
            w = float(row[0]) / (1.0 + max(0.0, z))
            f = float(row[1])
        except (ValueError, TypeError):
            continue
        if math.isfinite(w) and math.isfinite(f):
            raw_pts.append((w, f))

    if len(raw_pts) < 20:
        return {"name": name, "epoch_index": epoch_index, "error": "Spectrum has too few valid data points."}

    raw_pts.sort(key=lambda p: p[0])
    ws = [p[0] for p in raw_pts]
    fs = [p[1] for p in raw_pts]

    # Estimate median dispersion (A/pixel) and smooth lightly (~18 Angstrom boxcar)
    diffs = [ws[i + 1] - ws[i] for i in range(len(ws) - 1) if ws[i + 1] > ws[i]]
    med_dw = statistics.median(diffs) if diffs else 2.0
    half_w = max(1, min(12, int(round(9.0 / max(0.5, med_dw)))))
    fs_sm = _boxcar_smooth(fs, half_w)

    w_lo, w_hi = ws[0], ws[-1]
    measurements: List[Dict[str, Any]] = []

    for label, lam0, v_min, v_max, blue_off, red_off in DIAGNOSTIC_LINES:
        # Relativistic Doppler blueshift bounds: lam_obs = lam0 * sqrt((1 - beta)/(1 + beta))
        b_min = v_min / C_KMS
        b_max = v_max / C_KMS
        win_lo = lam0 * math.sqrt((1.0 - b_max) / (1.0 + b_max))
        win_hi = lam0 * math.sqrt((1.0 - b_min) / (1.0 + b_min))

        if win_lo < w_lo + 20.0 or win_hi > w_hi - 20.0:
            continue

        blue_pts = [
            (ws[i], fs_sm[i])
            for i in range(len(ws))
            if (lam0 + blue_off[0]) <= ws[i] <= (lam0 + blue_off[1]) and fs_sm[i] > 0
        ]
        red_pts = [
            (ws[i], fs_sm[i])
            for i in range(len(ws))
            if (lam0 + red_off[0]) <= ws[i] <= (lam0 + red_off[1]) and fs_sm[i] > 0
        ]
        if not blue_pts or not red_pts:
            continue

        # Local pseudo-continuum anchors: 85th-percentile peak in blue & red shoulders
        blue_pts.sort(key=lambda p: p[1])
        red_pts.sort(key=lambda p: p[1])
        w_b, f_b = blue_pts[min(len(blue_pts) - 1, int(0.85 * len(blue_pts)))]
        w_r, f_r = red_pts[min(len(red_pts) - 1, int(0.85 * len(red_pts)))]
        if w_r <= w_b or f_b <= 0 or f_r <= 0:
            continue

        def _cont(w: float) -> float:
            return f_b + (f_r - f_b) * ((w - w_b) / (w_r - w_b))

        # Search for deepest normalized absorption trough inside [win_lo, win_hi]
        win_idxs = [i for i in range(len(ws)) if win_lo <= ws[i] <= win_hi]
        if len(win_idxs) < 3:
            continue

        best_idx = None
        min_norm = 1e9
        for i in win_idxs:
            fc = _cont(ws[i])
            if fc <= 0:
                continue
            nf = fs_sm[i] / fc
            if nf < min_norm:
                min_norm = nf
                best_idx = i

        if best_idx is None:
            continue
        depth = 1.0 - min_norm
        if depth < 0.04:
            continue

        # Reject edge-clamped minima (no genuine local trough)
        if best_idx == win_idxs[0] or best_idx == win_idxs[-1]:
            continue

        # 3-point parabolic refinement around best_idx
        lam_min = ws[best_idx]
        if 0 < best_idx < len(ws) - 1:
            x1, x2, x3 = ws[best_idx - 1], ws[best_idx], ws[best_idx + 1]
            y1 = fs_sm[best_idx - 1] / _cont(x1)
            y2 = fs_sm[best_idx] / _cont(x2)
            y3 = fs_sm[best_idx + 1] / _cont(x3)
            denom = (x1 - x2) * (x1 - x3) * (x2 - x3)
            if abs(denom) > 1e-12:
                a_q = (x3 * (y2 - y1) + x2 * (y1 - y3) + x1 * (y3 - y2)) / denom
                b_q = (x3 * x3 * (y1 - y2) + x2 * x2 * (y3 - y1) + x1 * x1 * (y2 - y3)) / denom
                if a_q > 0:
                    xv = -b_q / (2.0 * a_q)
                    if x1 <= xv <= x3:
                        lam_min = xv

        # Relativistic Doppler blueshift velocity
        ratio = lam0 / lam_min
        v_ej = C_KMS * (ratio * ratio - 1.0) / (ratio * ratio + 1.0)
        if not (v_min <= v_ej <= v_max):
            continue

        # Pseudo-equivalent width across [w_b, w_r] where flux < continuum
        pew = 0.0
        for i in range(len(ws) - 1):
            if ws[i] < w_b or ws[i + 1] > w_r:
                continue
            fc1 = _cont(ws[i])
            fc2 = _cont(ws[i + 1])
            if fc1 <= 0 or fc2 <= 0:
                continue
            d1 = max(0.0, 1.0 - fs_sm[i] / fc1)
            d2 = max(0.0, 1.0 - fs_sm[i + 1] / fc2)
            pew += 0.5 * (d1 + d2) * (ws[i + 1] - ws[i])

        if pew < 3.0:
            continue

        measurements.append({
            "line": label,
            "rest_wavelength_a": lam0,
            "absorption_min_a": round(lam_min, 2),
            "velocity_kms": round(v_ej, 1),
            "pew_angstrom": round(pew, 1),
            "absorption_depth": round(depth, 3),
        })

    return {
        "name": name,
        "epoch_index": epoch_index,
        "total_spectra": len(spectra),
        "time_mjd": spec.get("time"),
        "telescope": spec.get("telescope"),
        "instrument": spec.get("instrument"),
        "redshift_used": z,
        "rest_wavelength_range_a": [round(w_lo, 1), round(w_hi, 1)],
        "detected_lines": measurements,
    }
