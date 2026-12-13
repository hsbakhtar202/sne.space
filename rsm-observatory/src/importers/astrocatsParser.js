import {
  inferAliasNamespace,
  mjdToIso,
  parseAstroDateToIso,
  parseRaDecToDeg,
} from '../utils/astroTime.js';

function firstValue(arr) {
  if (!Array.isArray(arr) || arr.length === 0) return null;
  const v = arr[0];
  return typeof v === 'object' && v !== null ? v.value : v;
}

function buildSourceLookup(sources) {
  const map = new Map();
  for (const s of Array.isArray(sources) ? sources : []) {
    if (!s || typeof s !== 'object') continue;
    const key = String(s.alias || '').trim();
    if (!key) continue;
    map.set(key, s.bibcode || s.reference || s.name || s.url || key);
  }
  return map;
}

function resolveCitation(sourceField, sourceMap) {
  if (!sourceField) return null;
  const parts = String(sourceField)
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
  if (parts.length === 0) return null;
  return parts.map((p) => sourceMap.get(p) || p).join('; ');
}

function parseNum(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * Parse a single AstroCats / sne.space JSON document into a complete, tri-temporal
 * Observatory bundle (TransientTarget, TargetAlias, PhotometricObservation,
 * NonDetection, SpectroscopicObservation, Classification, HostAssociation).
 *
 * Strictly preserves unknown publication timestamps as `publishedAt: null`
 * rather than inventing them.
 */
export function parseAstrocatsJson(payload, { sourceCode = 'astrocats', fallbackName = null } = {}) {
  if (!payload || typeof payload !== 'object') return null;
  const key = (fallbackName && payload[fallbackName]) ? fallbackName : Object.keys(payload)[0];
  const ev = payload[key];
  if (!ev || typeof ev !== 'object') return null;

  const displayName = String(ev.name || key || fallbackName || '').trim();
  const coords = parseRaDecToDeg(firstValue(ev.ra), firstValue(ev.dec));
  if (!displayName || !coords) return null;

  const sourceMap = buildSourceLookup(ev.sources);

  // Aliases (source-backed catalog identifiers)
  const aliases = [];
  for (const a of Array.isArray(ev.alias) ? ev.alias : []) {
    const val = typeof a === 'object' && a !== null ? String(a.value || '').trim() : String(a || '').trim();
    if (!val) continue;
    aliases.push({
      value: val,
      namespace: inferAliasNamespace(val),
      evidence_type: 'CATALOG_ALIAS',
    });
  }
  if (!aliases.some((a) => a.value === displayName)) {
    aliases.unshift({ value: displayName, namespace: inferAliasNamespace(displayName), evidence_type: 'DIRECT_IDENTIFIER' });
  }

  // Photometry split cleanly into PhotometricObservation (detections) vs NonDetection (upper limits)
  const photometry = [];
  const nonDetections = [];
  for (const p of Array.isArray(ev.photometry) ? ev.photometry : []) {
    if (!p || typeof p !== 'object') continue;
    const mjd = parseNum(p.time);
    if (mjd === null) continue;
    const isLimit = Boolean(p.upperlimit) || String(p.magnitude || '').trim().startsWith('>');
    const magRaw = String(p.magnitude ?? '').trim().replace(/^>/, '');
    const mag = parseNum(magRaw);
    const magErr = parseNum(p.e_magnitude);
    const fluxUjy = parseNum(p.flux);
    const fluxErrUjy = parseNum(p.e_flux);

    const telescope = p.telescope ? String(p.telescope) : null;
    const instrument = p.instrument ? String(p.instrument) : null;
    const survey = telescope || instrument || sourceCode;
    const band = String(p.band || 'unknown');
    const citation = resolveCitation(p.source, sourceMap);
    // AstroCats photometry rows rarely carry a verified individual publication timestamp -> UNKNOWN
    const explicitPub = p.published_at || null;
    const pubSource = explicitPub ? 'EXPLICIT_UPSTREAM_TIMESTAMP' : 'UNKNOWN';
    const exposureKey = `${survey}:${mjd.toFixed(5)}:${band}`;

    if (isLimit) {
      if (mag === null) continue;
      nonDetections.push({
        sourceRecordId: p.candid ? String(p.candid) : null,
        exposureKey,
        reductionId: citation || null,
        survey,
        telescope,
        instrument,
        band,
        magSystem: p.system ? String(p.system) : null,
        limitMag: mag,
        limitSigma: parseNum(p.upperlimitsigma),
        isForcedPhot: Boolean(p.forced || (telescope && telescope.toLowerCase().includes('atlas'))),
        sourceCitation: citation,
        observedMjd: mjd,
        observedAt: mjdToIso(mjd),
        publishedAt: explicitPub,
        publishedAtSource: pubSource,
        provenanceLayer: 'CATALOG_ARCHIVE',
        rawJson: p,
      });
    } else {
      if (mag === null && fluxUjy === null) continue;
      photometry.push({
        sourceRecordId: p.candid ? String(p.candid) : null,
        exposureKey,
        reductionId: citation || null,
        survey,
        telescope,
        instrument,
        band,
        magSystem: p.system ? String(p.system) : null,
        mag,
        magErr,
        fluxUjy,
        fluxErrUjy,
        zeropoint: parseNum(p.zeropoint),
        isForcedPhot: Boolean(p.forced || (telescope && telescope.toLowerCase().includes('atlas'))),
        sgscore1: parseNum(p.sgscore1),
        drb: parseNum(p.drb),
        sourceCitation: citation,
        observedMjd: mjd,
        observedAt: mjdToIso(mjd),
        publishedAt: explicitPub,
        publishedAtSource: pubSource,
        provenanceLayer: 'CATALOG_ARCHIVE',
        rawJson: p,
      });
    }
  }

  // Spectra -> SpectroscopicObservation (full wavelength/flux array preserved)
  const spectra = [];
  for (const sp of Array.isArray(ev.spectra) ? ev.spectra : []) {
    if (!sp || typeof sp !== 'object') continue;
    const mjd = parseNum(sp.time);
    const dataArr = Array.isArray(sp.data) ? sp.data : [];
    let wMin = null;
    let wMax = null;
    for (const pt of dataArr) {
      const w = Array.isArray(pt) ? parseNum(pt[0]) : null;
      if (w === null) continue;
      if (wMin === null || w < wMin) wMin = w;
      if (wMax === null || w > wMax) wMax = w;
    }
    // Keep raw metadata compact without duplicating massive data array inside raw_json
    const metaRaw = { ...sp };
    delete metaRaw.data;

    spectra.push({
      sourceRecordId: sp.filename ? String(sp.filename) : null,
      survey: sp.survey ? String(sp.survey) : null,
      telescope: sp.telescope ? String(sp.telescope) : null,
      instrument: sp.instrument ? String(sp.instrument) : null,
      filename: sp.filename ? String(sp.filename) : null,
      observer: sp.observer ? String(sp.observer) : null,
      reducer: sp.reducer ? String(sp.reducer) : null,
      wavelengthMin: wMin,
      wavelengthMax: wMax,
      wavelengthUnit: sp.u_wavelengths ? String(sp.u_wavelengths) : null,
      fluxUnit: sp.u_fluxes ? String(sp.u_fluxes) : null,
      nPoints: dataArr.length,
      redshift: parseNum(sp.redshift),
      dataJson: dataArr,
      sourceCitation: resolveCitation(sp.source, sourceMap),
      observedMjd: mjd,
      observedAt: mjd !== null ? mjdToIso(mjd) : null,
      publishedAt: sp.published_at || null,
      rawJson: metaRaw,
    });
  }

  // Historical Classifications (preserve EVERY claimedtype entry and source attribution — NEVER overwrite!)
  const classifications = [];
  const zFirst = parseNum(firstValue(ev.redshift));
  for (const ct of Array.isArray(ev.claimedtype) ? ev.claimedtype : []) {
    const val = typeof ct === 'object' && ct !== null ? String(ct.value || '').trim() : String(ct || '').trim();
    if (!val || ['unclassified', 'none', 'null', 'candidate', '?'].includes(val.toLowerCase())) continue;
    const citation = typeof ct === 'object' && ct !== null ? resolveCitation(ct.source, sourceMap) : null;
    classifications.push({
      claimedClass: val,
      classificationKind: 'CATALOG_CLAIM',
      classifierName: sourceCode,
      classifierVersion: null,
      probability: null,
      redshift: zFirst,
      sourceCitation: citation,
      observedMjd: null,
      observedAt: null,
      publishedAt: (typeof ct === 'object' && ct?.published_at) ? ct.published_at : null,
      rawJson: typeof ct === 'object' && ct !== null ? ct : { value: val },
    });
  }

  // Host Associations (both AstroCats host[] fields and Sherlock if present)
  const hostAssociations = [];
  const hostCoords = parseRaDecToDeg(firstValue(ev.hostra), firstValue(ev.hostdec));
  const angSep = parseNum(firstValue(ev.hostoffsetang));
  const physSep = parseNum(firstValue(ev.hostoffsetdist));
  const lumDist = parseNum(firstValue(ev.lumdist));

  for (const h of Array.isArray(ev.host) ? ev.host : []) {
    const hName = typeof h === 'object' && h !== null ? String(h.value || '').trim() : String(h || '').trim();
    if (!hName) continue;
    hostAssociations.push({
      hostName: hName,
      hostRaDeg: hostCoords ? hostCoords.ra_deg : null,
      hostDecDeg: hostCoords ? hostCoords.dec_deg : null,
      angularSepArcsec: angSep,
      physicalSepKpc: physSep,
      hostRedshift: zFirst,
      directDistMpc: lumDist,
      sherlockClass: null,
      associationProbability: null,
      sourceCitation: typeof h === 'object' && h !== null ? resolveCitation(h.source, sourceMap) : null,
      observedAt: null,
      publishedAt: null,
      rawJson: typeof h === 'object' && h !== null ? h : { value: hName },
    });
  }

  if (ev.sherlock && typeof ev.sherlock === 'object' && (ev.sherlock.host || ev.sherlock.classification)) {
    hostAssociations.push({
      hostName: ev.sherlock.host ? String(ev.sherlock.host) : null,
      hostRaDeg: parseNum(ev.sherlock.ra),
      hostDecDeg: parseNum(ev.sherlock.dec),
      angularSepArcsec: parseNum(ev.sherlock.separation_arcsec),
      physicalSepKpc: parseNum(ev.sherlock.physical_separation_kpc),
      hostRedshift: parseNum(ev.sherlock.z),
      directDistMpc: parseNum(ev.sherlock.direct_distance_mpc),
      sherlockClass: ev.sherlock.classification ? String(ev.sherlock.classification) : null,
      associationProbability: null,
      sourceCitation: 'Lasair-Sherlock',
      observedAt: null,
      publishedAt: null,
      rawJson: ev.sherlock,
    });
  }

  const discDateIso = parseAstroDateToIso(firstValue(ev.discoverdate));
  const allMjds = [
    ...photometry.map((p) => p.observedMjd),
    ...nonDetections.map((n) => n.observedMjd),
  ].filter(Number.isFinite);
  const discoveryMjd = allMjds.length ? Math.min(...allMjds) : null;

  return {
    sourceCode,
    target: {
      displayName,
      aliases,
      raDeg: coords.ra_deg,
      decDeg: coords.dec_deg,
      discoveryMjd,
      observedAt: discDateIso,
      publishedAt: null, // AstroCats file does not verify exact alias publication timestamp -> UNKNOWN
      rawJson: { name: displayName, discoverdate: ev.discoverdate || null, schema: ev.schema || null },
    },
    photometry,
    nonDetections,
    spectra,
    classifications,
    hostAssociations,
  };
}
