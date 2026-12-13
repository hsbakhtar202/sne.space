import crypto from 'node:crypto';

export function sha256Hex(value) {
  const s = typeof value === 'string' ? value : JSON.stringify(value);
  return crypto.createHash('sha256').update(s, 'utf8').digest('hex');
}

export function mjdToIso(mjd) {
  const n = Number(mjd);
  if (!Number.isFinite(n)) return null;
  const ms = Math.round((n - 40587.0) * 86400000);
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export function jdToMjd(jd) {
  const n = Number(jd);
  return Number.isFinite(n) ? n - 2400000.5 : null;
}

export function isoToMjd(iso) {
  if (!iso) return null;
  const ms = Date.parse(String(iso));
  if (!Number.isFinite(ms)) return null;
  return ms / 86400000 + 40587.0;
}

/**
 * Parse AstroCats date strings like "2015/03/09", "2024-04-11 03:22:10", "1987/02/23.316" -> ISO UTC string or null.
 */
export function parseAstroDateToIso(raw) {
  if (!raw) return null;
  const s = String(raw).trim();
  if (!s) return null;

  // YYYY/MM/DD.frac or YYYY-MM-DD.frac
  const fracMatch = s.match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})\.(\d+)$/);
  if (fracMatch) {
    const [, y, mo, da, frac] = fracMatch;
    const baseMs = Date.UTC(Number(y), Number(mo) - 1, Number(da));
    const fracDay = Number(`0.${frac}`);
    const d = new Date(baseMs + Math.round(fracDay * 86400000));
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }

  // YYYY/MM/DD or YYYY-MM-DD [HH:MM:SS]
  const norm = s.replace(/\//g, '-').replace(' ', 'T');
  const withTz = /Z$|[+-]\d{2}:?\d{2}$/.test(norm)
    ? norm
    : (/^\d{4}-\d{1,2}-\d{1,2}$/.test(norm) ? `${norm}T00:00:00.000Z` : `${norm}Z`);
  const d = new Date(withTz);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/**
 * Strictly enforce tri-temporal timestamps without ever inventing published_at.
 */
export function normalizeTriTemporal({ observedMjd = null, observedAt = null, publishedAt = null, ingestedAt = null } = {}) {
  const obsMjd = Number.isFinite(Number(observedMjd))
    ? Number(observedMjd)
    : (observedAt ? isoToMjd(observedAt) : null);

  let obsIso = null;
  if (observedAt) {
    const parsed = parseAstroDateToIso(observedAt) || (Number.isFinite(Date.parse(String(observedAt))) ? new Date(observedAt).toISOString() : null);
    obsIso = parsed;
  } else if (obsMjd !== null) {
    obsIso = mjdToIso(obsMjd);
  }

  let pubIso = null;
  if (publishedAt !== null && publishedAt !== undefined && String(publishedAt).trim() !== '') {
    const d = new Date(parseAstroDateToIso(publishedAt) || publishedAt);
    if (!Number.isNaN(d.getTime())) pubIso = d.toISOString();
  }

  const ingIso = ingestedAt && !Number.isNaN(Date.parse(String(ingestedAt)))
    ? new Date(ingestedAt).toISOString()
    : new Date().toISOString();

  return {
    observed_mjd: obsMjd,
    observed_at: obsIso,
    published_at: pubIso,
    published_at_status: pubIso ? 'KNOWN' : 'UNKNOWN',
    ingested_at: ingIso,
  };
}

/**
 * Parse sexagesimal or decimal RA / Dec into degrees.
 */
export function parseRaDecToDeg(raRaw, decRaw) {
  if (raRaw === null || raRaw === undefined || decRaw === null || decRaw === undefined) return null;
  const raNum = Number(raRaw);
  const decNum = Number(decRaw);
  if (Number.isFinite(raNum) && Number.isFinite(decNum) && !String(raRaw).includes(':') && !String(decRaw).includes(':')) {
    return { ra_deg: raNum, dec_deg: decNum };
  }

  const raParts = String(raRaw).trim().split(':').map(Number);
  if (raParts.length < 2 || raParts.length > 3 || raParts.some(Number.isNaN)) return null;
  const raDeg = (raParts[0] + (raParts[1] || 0) / 60 + (raParts[2] || 0) / 3600) * 15;

  const decStr = String(decRaw).trim();
  const sign = decStr.startsWith('-') ? -1 : 1;
  const decParts = decStr.replace(/^[+-]/, '').split(':').map(Number);
  if (decParts.length < 2 || decParts.length > 3 || decParts.some(Number.isNaN)) return null;
  const decDeg = sign * (decParts[0] + (decParts[1] || 0) / 60 + (decParts[2] || 0) / 3600);
  return { ra_deg: raDeg, dec_deg: decDeg };
}

/**
 * Exact spherical angular separation in arcseconds (Haversine formula).
 */
export function angularSeparationArcsec(ra1Deg, dec1Deg, ra2Deg, dec2Deg) {
  const toRad = Math.PI / 180;
  const r1 = Number(ra1Deg) * toRad;
  const d1 = Number(dec1Deg) * toRad;
  const r2 = Number(ra2Deg) * toRad;
  const d2 = Number(dec2Deg) * toRad;
  const sinD = Math.sin((d2 - d1) / 2);
  const sinR = Math.sin((r2 - r1) / 2);
  const a = sinD * sinD + Math.cos(d1) * Math.cos(d2) * sinR * sinR;
  const c = 2 * Math.asin(Math.min(1, Math.sqrt(Math.max(0, a))));
  return (c / toRad) * 3600;
}

export function normalizeAlias(aliasValue) {
  return String(aliasValue || '')
    .trim()
    .replace(/\s+/g, '')
    .toUpperCase();
}

export function inferAliasNamespace(aliasValue) {
  const norm = normalizeAlias(aliasValue);
  if (!norm) return 'OTHER';
  if (/^(SN|AT)\d{4}[A-Z]{1,5}$/.test(norm)) return 'TNS';
  if (/^ZTF\d{2}[A-Z0-9]+$/.test(norm)) return 'ZTF';
  if (/^LSST[-_]?\d+$/.test(norm)) return 'LSST';
  if (/^ATLAS\d{2}[A-Z0-9]+$/.test(norm)) return 'ATLAS';
  if (/^ASASSN[-_]?\d{2}[A-Z0-9]+$/.test(norm)) return 'ASASSN';
  if (/^GAIA\d{2}[A-Z0-9]+$/.test(norm)) return 'GAIA';
  if (/^PS\d{2}[A-Z0-9]+$/.test(norm)) return 'PS1';
  if (/^GOTO\d{2}[A-Z0-9]+$/.test(norm)) return 'GOTO';
  if (/^MASTER/.test(norm)) return 'MASTER';
  if (/^OGLE/.test(norm)) return 'OGLE';
  if (/^(IPTF|PTF)/.test(norm)) return 'PTF';
  if (/^(CSS|CRTS|MLS|SSS)/.test(norm)) return 'CSS';
  if (/^DES\d/.test(norm)) return 'DES';
  if (/^YSE/.test(norm)) return 'YSE';
  if (/^\d{4}[A-Z]{1,5}$/.test(norm)) return 'TNS_BARE';
  return 'OTHER';
}
