import {
  inferAliasNamespace,
  isoToMjd,
  jdToMjd,
  mjdToIso,
  parseAstroDateToIso,
  parseRaDecToDeg,
} from '../utils/astroTime.js';
import { parseAstrocatsJson } from './astrocatsParser.js';

const UA = 'sne-rsm-observatory/2.0 (+https://sne.space)';
const ZTF_FID = { 1: 'g', 2: 'r', 3: 'i' };

function num(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export async function fetchFromSneSpace(eventName, { baseUrl = process.env.SNE_SPACE_BASE_URL || 'https://sne.space', timeoutMs = 15000 } = {}) {
  const clean = String(eventName || '').trim().replace(/\s+/g, '');
  const url = `${baseUrl.replace(/\/$/, '')}/${encodeURIComponent(clean)}.json`;
  const res = await fetch(url, {
    headers: { Accept: 'application/json', 'User-Agent': UA },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`sne.space fetch failed for ${clean}: HTTP ${res.status}`);
  const payload = await res.json();
  const parsed = parseAstrocatsJson(payload, { sourceCode: 'sne_space', fallbackName: clean });
  if (!parsed) throw new Error(`Could not parse sne.space event payload for ${clean}`);
  return parsed;
}

/**
 * Parse raw Fink ZTF alert packet rows (from /api/v1/objects) into a strictly layered,
 * schema-evolution-safe Observatory bundle:
 *   - i:* fields -> provenanceLayer: 'SURVEY_ORIGINAL'
 *   - d:* ML scores / v:* tags -> provenanceLayer: 'BROKER_DERIVED_ML'
 *   - d:mangrove_* -> provenanceLayer: 'EXTERNAL_CATALOG_JOIN'
 *   - d:tns (retroactively joined at query time!) -> provenanceLayer: 'EXTERNAL_CATALOG_JOIN', publishedAt: null (UNKNOWN!)
 *   - Any new/evolving/removed Fink columns are preserved untouched in `rawJson`.
 */
export function parseFinkAlertPackets(oid, rows) {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const sorted = [...rows].sort((a, b) => (Number(a['i:jd']) || 0) - (Number(b['i:jd']) || 0));
  const first = sorted[0];
  const raDeg = num(first['i:ra']);
  const decDeg = num(first['i:dec']);
  if (raDeg === null || decDeg === null) return null;

  const firstMjd = jdToMjd(first['i:jd']);
  const aliases = [{ value: oid, namespace: 'ZTF', evidence_type: 'DIRECT_IDENTIFIER' }];
  const photometry = [];
  const nonDetections = [];
  const classifications = [];
  const hostAssociations = [];
  const seenHosts = new Set();

  for (const r of sorted) {
    const candid = r['i:candid'] ? String(r['i:candid']) : null;
    const pid = r['i:pid'] ? String(r['i:pid']) : null;
    const mjd = jdToMjd(r['i:jd']);
    if (mjd === null) continue;
    const obsIso = mjdToIso(mjd);
    // Honest timestamp provenance: Fink REST /api/v1/objects exposes i:jd (observation time),
    // NOT an explicit Kafka emission timestamp -> tag as ALERT_PACKET_APPROXIMATION, never EXPLICIT!
    const alertPubIso = obsIso;
    const band = ZTF_FID[Number(r['i:fid'])] || 'unknown';
    const mag = num(r['i:magpsf']);
    const magErr = num(r['i:sigmapsf']);
    const limMag = num(r['i:diffmaglim']);
    const exposureKey = pid ? `ZTF:pid:${pid}` : `ZTF:${mjd.toFixed(5)}:${band}`;

    if (mag !== null) {
      photometry.push({
        sourceRecordId: candid,
        exposureKey,
        reductionId: `fink_ztf_psf_${r['i:fink_broker_version'] || 'v1'}`,
        survey: 'ZTF',
        telescope: 'Palomar-48',
        instrument: 'ZTF',
        band,
        magSystem: 'AB',
        mag,
        magErr,
        fluxUjy: null,
        fluxErrUjy: null,
        zeropoint: num(r['i:magzpsci']),
        isForcedPhot: false,
        sgscore1: num(r['i:sgscore1']),
        drb: num(r['i:drb']),
        sourceCitation: `Fink:${r['i:fink_broker_version'] || 'ztf'}`,
        observedMjd: mjd,
        observedAt: obsIso,
        publishedAt: alertPubIso,
        publishedAtSource: 'ALERT_PACKET_APPROXIMATION',
        provenanceLayer: 'SURVEY_ORIGINAL',
        rawJson: r,
      });
    } else if (limMag !== null) {
      nonDetections.push({
        sourceRecordId: candid,
        exposureKey,
        reductionId: `fink_ztf_lim_${r['i:fink_broker_version'] || 'v1'}`,
        survey: 'ZTF',
        telescope: 'Palomar-48',
        instrument: 'ZTF',
        band,
        magSystem: 'AB',
        limitMag: limMag,
        limitSigma: 5,
        isForcedPhot: false,
        sourceCitation: `Fink:${r['i:fink_broker_version'] || 'ztf'}`,
        observedMjd: mjd,
        observedAt: obsIso,
        publishedAt: alertPubIso,
        publishedAtSource: 'ALERT_PACKET_APPROXIMATION',
        provenanceLayer: 'SURVEY_ORIGINAL',
        rawJson: r,
      });
    }

    const brokerVer = r['i:fink_science_version'] ? String(r['i:fink_science_version']) : null;
    const brokerProbs = [
      { key: 'd:rf_snia_vs_nonia', cls: 'SN Ia', name: 'fink_rf_snia_vs_nonia' },
      { key: 'd:snn_sn_vs_all', cls: 'SN', name: 'fink_snn_sn_vs_all' },
      { key: 'd:snn_snia_vs_nonia', cls: 'SN Ia', name: 'fink_snn_snia_vs_nonia' },
      { key: 'd:slsn_score', cls: 'SLSN', name: 'fink_slsn_score' },
      { key: 'd:rf_kn_vs_nonkn', cls: 'KN', name: 'fink_rf_kn_vs_nonkn' },
    ];
    for (const bp of brokerProbs) {
      const pVal = num(r[bp.key]);
      if (pVal !== null && pVal > 0) {
        classifications.push({
          sourceRecordId: candid ? `${candid}:${bp.name}` : null,
          claimedClass: bp.cls,
          classificationKind: 'PHOTOMETRIC_BROKER',
          classifierName: bp.name,
          classifierVersion: brokerVer,
          probability: pVal,
          redshift: null,
          sourceCitation: `Fink alert ${candid || mjd}`,
          observedMjd: mjd,
          observedAt: obsIso,
          publishedAt: alertPubIso,
          publishedAtSource: 'ALERT_PACKET_APPROXIMATION',
          provenanceLayer: 'BROKER_DERIVED_ML',
          rawJson: { candid, jd: r['i:jd'], [bp.key]: pVal, v_classification: r['v:classification'] || null },
        });
      }
    }

    if (r['v:classification'] && String(r['v:classification']).trim()) {
      classifications.push({
        sourceRecordId: candid ? `${candid}:v_classification` : null,
        claimedClass: String(r['v:classification']).trim(),
        classificationKind: 'PHOTOMETRIC_BROKER',
        classifierName: 'fink_tag',
        classifierVersion: brokerVer,
        probability: null,
        redshift: null,
        sourceCitation: `Fink alert ${candid || mjd}`,
        observedMjd: mjd,
        observedAt: obsIso,
        publishedAt: alertPubIso,
        publishedAtSource: 'ALERT_PACKET_APPROXIMATION',
        provenanceLayer: 'BROKER_DERIVED_ML',
        rawJson: { candid, jd: r['i:jd'], classification: r['v:classification'] },
      });
    }

    const hostName = String(r['d:mangrove_HyperLEDA_name'] || r['d:mangrove_2MASS_name'] || '').trim();
    if (hostName && hostName !== 'None' && hostName !== 'nan' && !seenHosts.has(hostName)) {
      seenHosts.add(hostName);
      hostAssociations.push({
        sourceRecordId: candid ? `${candid}:mangrove` : null,
        hostName,
        hostRaDeg: null,
        hostDecDeg: null,
        angularSepArcsec: num(r['d:mangrove_ang_dist']) !== null ? num(r['d:mangrove_ang_dist']) * 60 : null,
        physicalSepKpc: null,
        hostRedshift: null,
        directDistMpc: num(r['d:mangrove_lum_dist']),
        sherlockClass: null,
        associationProbability: null,
        sourceCitation: 'Fink-Mangrove',
        observedAt: obsIso,
        publishedAt: alertPubIso,
        publishedAtSource: 'ALERT_PACKET_APPROXIMATION',
        provenanceLayer: 'EXTERNAL_CATALOG_JOIN',
        rawJson: {
          hyperleda: r['d:mangrove_HyperLEDA_name'],
          twomass: r['d:mangrove_2MASS_name'],
          ang_dist_arcmin: r['d:mangrove_ang_dist'],
          lum_dist_mpc: r['d:mangrove_lum_dist'],
        },
      });
    }
  }

  // Retroactively joined d:tns in Fink has NO verified TNS classification publication timestamp -> UNKNOWN!
  const latestTns = String(sorted[sorted.length - 1]['d:tns'] || '').trim();
  if (latestTns && !['None', 'nan', ''].includes(latestTns)) {
    classifications.push({
      sourceRecordId: `${oid}:fink_tns_join`,
      claimedClass: latestTns,
      classificationKind: 'TNS_REPORT',
      classifierName: 'fink_tns_crossmatch',
      classifierVersion: null,
      probability: null,
      redshift: null,
      sourceCitation: 'Fink d:tns crossmatch (publication timestamp unknown)',
      observedMjd: null,
      observedAt: null,
      publishedAt: null,
      publishedAtSource: 'UNKNOWN',
      provenanceLayer: 'EXTERNAL_CATALOG_JOIN',
      rawJson: { objectId: oid, d_tns: latestTns },
    });
  }

  return {
    sourceCode: 'fink_ztf',
    target: {
      displayName: oid,
      aliases,
      raDeg,
      decDeg,
      discoveryMjd: firstMjd,
      observedAt: firstMjd !== null ? mjdToIso(firstMjd) : null,
      publishedAt: firstMjd !== null ? mjdToIso(firstMjd) : null,
      publishedAtSource: 'ALERT_PACKET_APPROXIMATION',
      provenanceLayer: 'SURVEY_ORIGINAL',
      rawJson: { objectId: oid, n_alerts: sorted.length },
    },
    photometry,
    nonDetections,
    spectra: [],
    classifications,
    hostAssociations,
  };
}

export async function fetchFinkObjectHistory(ztfOid, { timeoutMs = 15000 } = {}) {
  const oid = String(ztfOid || '').trim();
  const res = await fetch('https://api.ztf.fink-portal.org/api/v1/objects', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': UA },
    body: JSON.stringify({ objectId: oid, 'output-format': 'json' }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`Fink /api/v1/objects failed for ${oid}: HTTP ${res.status}`);
  const rows = await res.json();
  return parseFinkAlertPackets(oid, rows);
}

export async function fetchFinkZtfWithHistory({
  classes = ['Early SN Ia candidate', 'SN candidate', 'Unknown'],
  nPerClass = 5,
  timeoutMs = 15000,
} = {}) {
  const oids = new Set();
  for (const cls of classes) {
    try {
      const res = await fetch('https://api.ztf.fink-portal.org/api/v1/latests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': UA },
        body: JSON.stringify({ class: cls, n: nPerClass, 'output-format': 'json' }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) continue;
      const rows = await res.json();
      if (!Array.isArray(rows)) continue;
      for (const r of rows) {
        const oid = String(r['i:objectId'] || '').trim();
        if (oid) oids.add(oid);
      }
    } catch {
      // continue across classes
    }
  }

  const bundles = [];
  for (const oid of oids) {
    try {
      const b = await fetchFinkObjectHistory(oid, { timeoutMs });
      if (b) bundles.push(b);
    } catch {
      // skip single object failure
    }
  }
  return bundles;
}

export async function fetchFinkLsstRecent({ tag = 'extragalactic_new_candidate', n = 15, timeoutMs = 15000 } = {}) {
  const res = await fetch('https://api.lsst.fink-portal.org/api/v1/tags', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': UA },
    body: JSON.stringify({ tag, n, 'output-format': 'json' }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) return [];
  const rows = await res.json();
  if (!Array.isArray(rows)) return [];

  const byId = new Map();
  for (const r of rows) {
    const diaId = String(r['r:diaObjectId'] || '').trim();
    const raDeg = num(r['r:ra']);
    const decDeg = num(r['r:dec']);
    const mjd = num(r['r:midpointMjdTai']);
    if (!diaId || raDeg === null || decDeg === null) continue;
    const key = `LSST-${diaId}`;
    if (!byId.has(key)) {
      byId.set(key, {
        sourceCode: 'fink_lsst',
        target: {
          displayName: key,
          aliases: [
            { value: key, namespace: 'LSST', evidence_type: 'DIRECT_IDENTIFIER' },
            { value: diaId, namespace: 'LSST', evidence_type: 'DIRECT_IDENTIFIER' },
          ],
          raDeg,
          decDeg,
          discoveryMjd: mjd,
          observedAt: mjd !== null ? mjdToIso(mjd) : null,
          publishedAt: mjd !== null ? mjdToIso(mjd) : null,
          publishedAtSource: 'ALERT_PACKET_APPROXIMATION',
          provenanceLayer: 'SURVEY_ORIGINAL',
          rawJson: { diaObjectId: diaId, tag },
        },
        photometry: [],
        nonDetections: [],
        spectra: [],
        classifications: [],
        hostAssociations: [],
      });
    }
    if (mjd !== null) {
      const fluxNjy = num(r['r:psfFlux']);
      const fluxErrNjy = num(r['r:psfFluxErr']);
      const mag = fluxNjy !== null && fluxNjy > 0 ? 31.4 - 2.5 * Math.log10(fluxNjy) : null;
      const magErr = mag !== null && fluxErrNjy !== null && fluxErrNjy > 0
        ? (2.5 / Math.LN10) * (fluxErrNjy / fluxNjy)
        : null;
      const obsIso = mjdToIso(mjd);
      byId.get(key).photometry.push({
        sourceRecordId: r['r:diaSourceId'] ? String(r['r:diaSourceId']) : null,
        exposureKey: r['r:visit'] ? `LSST:visit:${r['r:visit']}` : `LSST:${mjd.toFixed(5)}:${r['r:band'] || ''}`,
        reductionId: 'rubin_dia_psf',
        survey: 'Rubin-LSST',
        telescope: 'Simonyi-8.4m',
        instrument: 'LSSTCam',
        band: String(r['r:band'] || 'unknown'),
        magSystem: 'AB',
        mag,
        magErr,
        fluxUjy: fluxNjy !== null ? fluxNjy / 1000 : null,
        fluxErrUjy: fluxErrNjy !== null ? fluxErrNjy / 1000 : null,
        zeropoint: null,
        isForcedPhot: false,
        sgscore1: null,
        drb: null,
        sourceCitation: `Fink-LSST:${tag}`,
        observedMjd: mjd,
        observedAt: obsIso,
        publishedAt: obsIso,
        publishedAtSource: 'ALERT_PACKET_APPROXIMATION',
        provenanceLayer: 'SURVEY_ORIGINAL',
        rawJson: r,
      });
    }
  }
  return [...byId.values()];
}

export async function fetchAlerceObjectHistory(ztfOid, { objMeta = null, timeoutMs = 15000 } = {}) {
  const oid = String(ztfOid || '').trim();
  const [meta, lc, probs] = await Promise.all([
    objMeta
      ? Promise.resolve(objMeta)
      : fetch(`https://api.alerce.online/ztf/v1/objects/${encodeURIComponent(oid)}`, {
          headers: { Accept: 'application/json', 'User-Agent': UA },
          signal: AbortSignal.timeout(timeoutMs),
        }).then((r) => (r.ok ? r.json() : null)),
    fetch(`https://api.alerce.online/ztf/v1/objects/${encodeURIComponent(oid)}/lightcurve`, {
      headers: { Accept: 'application/json', 'User-Agent': UA },
      signal: AbortSignal.timeout(timeoutMs),
    }).then((r) => (r.ok ? r.json() : { detections: [], non_detections: [] })),
    fetch(`https://api.alerce.online/ztf/v1/objects/${encodeURIComponent(oid)}/probabilities`, {
      headers: { Accept: 'application/json', 'User-Agent': UA },
      signal: AbortSignal.timeout(timeoutMs),
    }).then((r) => (r.ok ? r.json() : [])).catch(() => []),
  ]);

  const raDeg = num(meta?.meanra) ?? num(lc?.detections?.[0]?.ra);
  const decDeg = num(meta?.meandec) ?? num(lc?.detections?.[0]?.dec);
  if (raDeg === null || decDeg === null) return null;

  const photometry = [];
  for (const d of Array.isArray(lc?.detections) ? lc.detections : []) {
    const mjd = num(d.mjd);
    const mag = num(d.magpsf);
    if (mjd === null || mag === null) continue;
    const obsIso = mjdToIso(mjd);
    const band = ZTF_FID[Number(d.fid)] || 'unknown';
    photometry.push({
      sourceRecordId: d.candid ? String(d.candid) : null,
      exposureKey: d.pid ? `ZTF:pid:${d.pid}` : `ZTF:${mjd.toFixed(5)}:${band}`,
      reductionId: 'alerce_ztf_psf',
      survey: 'ZTF',
      telescope: 'Palomar-48',
      instrument: 'ZTF',
      band,
      magSystem: 'AB',
      mag,
      magErr: num(d.sigmapsf),
      fluxUjy: null,
      fluxErrUjy: null,
      zeropoint: null,
      isForcedPhot: false,
      sgscore1: num(d.sgscore1),
      drb: num(d.drb),
      sourceCitation: 'ALeRCE-ZTF',
      observedMjd: mjd,
      observedAt: obsIso,
      publishedAt: obsIso,
      publishedAtSource: 'ALERT_PACKET_APPROXIMATION',
      provenanceLayer: 'SURVEY_ORIGINAL',
      rawJson: d,
    });
  }

  const nonDetections = [];
  for (const nd of Array.isArray(lc?.non_detections) ? lc.non_detections : []) {
    const mjd = num(nd.mjd);
    const lim = num(nd.diffmaglim);
    if (mjd === null || lim === null) continue;
    const obsIso = mjdToIso(mjd);
    const band = ZTF_FID[Number(nd.fid)] || 'unknown';
    nonDetections.push({
      sourceRecordId: null,
      exposureKey: `ZTF:${mjd.toFixed(5)}:${band}`,
      reductionId: 'alerce_ztf_nondet',
      survey: 'ZTF',
      telescope: 'Palomar-48',
      instrument: 'ZTF',
      band,
      magSystem: 'AB',
      limitMag: lim,
      limitSigma: 5,
      isForcedPhot: false,
      sourceCitation: 'ALeRCE-ZTF',
      observedMjd: mjd,
      observedAt: obsIso,
      publishedAt: null,
      publishedAtSource: 'UNKNOWN',
      provenanceLayer: 'SURVEY_ORIGINAL',
      rawJson: nd,
    });
  }

  const classifications = [];
  for (const p of Array.isArray(probs) ? probs : []) {
    if (!p || !p.class_name || !p.classifier_name) continue;
    if (Number(p.ranking) > 2) continue;
    classifications.push({
      sourceRecordId: `${oid}:${p.classifier_name}:${p.classifier_version || ''}:${p.class_name}`,
      claimedClass: String(p.class_name),
      classificationKind: 'PHOTOMETRIC_BROKER',
      classifierName: `alerce_${p.classifier_name}`,
      classifierVersion: p.classifier_version ? String(p.classifier_version) : null,
      probability: num(p.probability),
      redshift: null,
      sourceCitation: `ALeRCE ${p.classifier_name}`,
      observedMjd: null,
      observedAt: null,
      publishedAt: null,
      publishedAtSource: 'UNKNOWN',
      provenanceLayer: 'BROKER_DERIVED_ML',
      rawJson: p,
    });
  }

  const firstMjd = num(meta?.firstmjd) ?? (photometry.length ? Math.min(...photometry.map((p) => p.observedMjd)) : null);

  return {
    sourceCode: 'alerce_ztf',
    target: {
      displayName: oid,
      aliases: [{ value: oid, namespace: 'ZTF', evidence_type: 'DIRECT_IDENTIFIER' }],
      raDeg,
      decDeg,
      discoveryMjd: firstMjd,
      observedAt: firstMjd !== null ? mjdToIso(firstMjd) : null,
      publishedAt: firstMjd !== null ? mjdToIso(firstMjd) : null,
      publishedAtSource: 'ALERT_PACKET_APPROXIMATION',
      provenanceLayer: 'SURVEY_ORIGINAL',
      rawJson: meta || { oid },
    },
    photometry,
    nonDetections,
    spectra: [],
    classifications,
    hostAssociations: [],
  };
}

export async function fetchAlerceRecent({
  classes = ['SN', 'AGN', 'VS'],
  pageSizePerClass = 5,
  timeoutMs = 15000,
} = {}) {
  const seen = new Set();
  const items = [];
  for (const cls of classes) {
    const url = `https://api.alerce.online/ztf/v1/objects/?classifier=stamp_classifier&class_name=${encodeURIComponent(cls)}&page_size=${pageSizePerClass}&order_by=firstmjd&order_mode=DESC`;
    try {
      const res = await fetch(url, {
        headers: { Accept: 'application/json', 'User-Agent': UA },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) continue;
      const data = await res.json();
      for (const it of Array.isArray(data?.items) ? data.items : []) {
        if (it.oid && !seen.has(it.oid)) {
          seen.add(it.oid);
          items.push(it);
        }
      }
    } catch {
      // continue across classes
    }
  }

  const out = [];
  for (const it of items) {
    try {
      const b = await fetchAlerceObjectHistory(it.oid, { objMeta: it, timeoutMs });
      if (b) out.push(b);
    } catch {
      // skip single object error
    }
  }
  return out;
}

export async function fetchLasairHistoricalWindow({
  startDate,
  endDate = null,
  limit = 500,
  token = process.env.LASAIR_API_TOKEN || '',
  timeoutMs = 25000,
} = {}) {
  const cleanTok = String(token || '').trim();
  if (!cleanTok) return [];
  const cond = endDate
    ? `disc_date >= '${startDate}' AND disc_date < '${endDate}' ORDER BY disc_date ASC`
    : `disc_date >= '${startDate}' ORDER BY disc_date DESC`;

  const res = await fetch('https://lasair-ztf.lsst.ac.uk/api/query/', {
    method: 'POST',
    headers: {
      Authorization: `Token ${cleanTok}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'User-Agent': UA,
    },
    body: JSON.stringify({
      selected: 'tns_prefix, tns_name, type, ra, decl, z, host_name, disc_date, disc_mag, disc_mag_filter, disc_int_name',
      tables: 'crossmatch_tns',
      conditions: cond,
      limit,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`Lasair SQL query failed: HTTP ${res.status}`);
  const rows = await res.json();
  if (!Array.isArray(rows)) return [];

  const out = [];
  for (const r of rows) {
    if (!r || !r.tns_name) continue;
    const raDeg = num(r.ra);
    const decDeg = num(r.decl);
    if (raDeg === null || decDeg === null) continue;

    const prefix = String(r.tns_prefix || (r.type ? 'SN' : 'AT')).trim();
    const tnsKey = `${prefix}${String(r.tns_name).trim()}`.replace(/\s+/g, '');
    const discIso = parseAstroDateToIso(r.disc_date);
    const discMjd = discIso ? isoToMjd(discIso) : null;
    const discMag = num(r.disc_mag);

    const aliases = [{ value: tnsKey, namespace: 'TNS', evidence_type: 'DIRECT_IDENTIFIER' }];
    if (prefix === 'SN') {
      aliases.push({ value: `AT${String(r.tns_name).trim()}`, namespace: 'TNS', evidence_type: 'SOURCE_CROSSMATCH' });
    }
    if (r.disc_int_name && String(r.disc_int_name).trim()) {
      for (const part of String(r.disc_int_name).split(/[,;]/)) {
        const cleanPart = part.trim();
        if (cleanPart) {
          aliases.push({
            value: cleanPart,
            namespace: inferAliasNamespace(cleanPart),
            evidence_type: 'SOURCE_CROSSMATCH',
          });
        }
      }
    }

    const photometry = [];
    if (discMjd !== null && discMag !== null) {
      photometry.push({
        sourceRecordId: `lasair_tns_disc:${tnsKey}`,
        survey: 'Lasair-TNS',
        telescope: null,
        instrument: null,
        band: String(r.disc_mag_filter || 'unknown'),
        magSystem: null,
        mag: discMag,
        magErr: null,
        fluxUjy: null,
        fluxErrUjy: null,
        zeropoint: null,
        isForcedPhot: false,
        sgscore1: null,
        drb: null,
        sourceCitation: 'Lasair crossmatch_tns discovery',
        observedMjd: discMjd,
        observedAt: discIso,
        publishedAt: discIso,
        publishedAtSource: 'EXPLICIT_UPSTREAM_TIMESTAMP',
        provenanceLayer: 'EXTERNAL_CATALOG_JOIN',
        rawJson: r,
      });
    }

    const classifications = [];
    if (r.type && String(r.type).trim()) {
      classifications.push({
        sourceRecordId: `lasair_tns_type:${tnsKey}`,
        claimedClass: String(r.type).trim(),
        classificationKind: 'TNS_REPORT',
        classifierName: 'lasair_crossmatch_tns',
        classifierVersion: null,
        probability: null,
        redshift: num(r.z),
        sourceCitation: 'Lasair crossmatch_tns (classification report date not in table -> UNKNOWN)',
        observedMjd: null,
        observedAt: null,
        publishedAt: null,
        publishedAtSource: 'UNKNOWN',
        provenanceLayer: 'EXTERNAL_CATALOG_JOIN',
        rawJson: r,
      });
    }

    const hostAssociations = [];
    if (r.host_name && String(r.host_name).trim()) {
      hostAssociations.push({
        sourceRecordId: `lasair_tns_host:${tnsKey}`,
        hostName: String(r.host_name).trim(),
        hostRaDeg: null,
        hostDecDeg: null,
        angularSepArcsec: null,
        physicalSepKpc: null,
        hostRedshift: num(r.z),
        directDistMpc: null,
        sherlockClass: null,
        associationProbability: null,
        sourceCitation: 'Lasair crossmatch_tns',
        observedAt: discIso,
        publishedAt: null,
        publishedAtSource: 'UNKNOWN',
        provenanceLayer: 'EXTERNAL_CATALOG_JOIN',
        rawJson: r,
      });
    }

    out.push({
      sourceCode: 'lasair_sql',
      target: {
        displayName: tnsKey,
        aliases,
        raDeg,
        decDeg,
        discoveryMjd: discMjd,
        observedAt: discIso,
        publishedAt: discIso,
        publishedAtSource: 'EXPLICIT_UPSTREAM_TIMESTAMP',
        provenanceLayer: 'EXTERNAL_CATALOG_JOIN',
        rawJson: r,
      },
      photometry,
      nonDetections: [],
      spectra: [],
      classifications,
      hostAssociations,
    });
  }
  return out;
}

export function parseTnsPublicCsv(csvText, { limit = Infinity } = {}) {
  const lines = String(csvText || '').split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 2) return [];

  const splitCsvLine = (line) => {
    const out = [];
    let cur = '';
    let inQ = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        if (inQ && line[i + 1] === '"') { cur += '"'; i++; }
        else inQ = !inQ;
      } else if (ch === ',' && !inQ) {
        out.push(cur); cur = '';
      } else {
        cur += ch;
      }
    }
    out.push(cur);
    return out;
  };

  let headerIdx = 0;
  if (splitCsvLine(lines[0]).length < 5 && lines.length > 2) headerIdx = 1;
  const headers = splitCsvLine(lines[headerIdx]).map((h) => h.trim().replace(/^"|"$/g, ''));
  const bundles = [];

  for (let i = headerIdx + 1; i < lines.length && bundles.length < limit; i++) {
    const vals = splitCsvLine(lines[i]);
    if (vals.length < 5) continue;
    const row = {};
    for (let j = 0; j < headers.length; j++) row[headers[j]] = (vals[j] || '').trim();

    const coords = parseRaDecToDeg(row.ra || row.RA, row.declination || row.DEC);
    const bareName = row.name || row.Name;
    if (!bareName || !coords) continue;

    const prefix = row.name_prefix || (row.type ? 'SN' : 'AT');
    const fullName = bareName.startsWith('SN') || bareName.startsWith('AT')
      ? bareName.replace(/\s+/g, '')
      : `${prefix}${bareName}`.replace(/\s+/g, '');

    const discIso = parseAstroDateToIso(row.discoverydate || row['Discovery Date (UT)']);
    const discMjd = discIso ? isoToMjd(discIso) : null;
    const modIso = parseAstroDateToIso(row.time_received || row.lastmodified);

    const aliases = [{ value: fullName, namespace: 'TNS', evidence_type: 'DIRECT_IDENTIFIER' }];
    const internals = row.internal_names || row['Disc. Internal Name'] || '';
    for (const part of internals.split(/[,;]/)) {
      const p = part.trim();
      if (p) aliases.push({ value: p, namespace: inferAliasNamespace(p), evidence_type: 'SOURCE_CROSSMATCH' });
    }

    const photometry = [];
    const discMag = num(row.discoverymag || row['Discovery Mag/Flux']);
    if (discMjd !== null && discMag !== null) {
      photometry.push({
        sourceRecordId: `tns_disc:${fullName}`,
        survey: row.reporting_group || row['Reporting Group/s'] || 'TNS',
        telescope: null,
        instrument: null,
        band: row.filter || row['Discovery Filter'] || 'unknown',
        magSystem: null,
        mag: discMag,
        magErr: null,
        fluxUjy: null,
        fluxErrUjy: null,
        zeropoint: null,
        isForcedPhot: false,
        sgscore1: null,
        drb: null,
        sourceCitation: row.Discovery_ADS_bibcode || 'TNS',
        observedMjd: discMjd,
        observedAt: discIso,
        publishedAt: discIso,
        publishedAtSource: 'EXPLICIT_UPSTREAM_TIMESTAMP',
        provenanceLayer: 'SURVEY_ORIGINAL',
        rawJson: row,
      });
    }

    const classifications = [];
    const objType = (row.type || row['Obj. Type'] || '').trim();
    if (objType) {
      const clsDate = parseAstroDateToIso(row.classification_date) || null;
      classifications.push({
        sourceRecordId: `tns_class:${fullName}`,
        claimedClass: objType,
        classificationKind: 'TNS_REPORT',
        classifierName: row.classifying_group || 'TNS',
        classifierVersion: null,
        probability: null,
        redshift: num(row.redshift || row.Redshift),
        sourceCitation: row.Classification_ADS_bibcode || 'TNS',
        observedMjd: null,
        observedAt: null,
        publishedAt: clsDate,
        publishedAtSource: clsDate ? 'EXPLICIT_UPSTREAM_TIMESTAMP' : 'UNKNOWN',
        provenanceLayer: 'EXTERNAL_CATALOG_JOIN',
        rawJson: row,
      });
    }

    const hostAssociations = [];
    const hostName = (row.hostname || row['Host Name'] || '').trim();
    if (hostName) {
      hostAssociations.push({
        sourceRecordId: `tns_host:${fullName}`,
        hostName,
        hostRaDeg: null,
        hostDecDeg: null,
        angularSepArcsec: null,
        physicalSepKpc: null,
        hostRedshift: num(row.host_redshift || row.redshift || row.Redshift),
        directDistMpc: null,
        sherlockClass: null,
        associationProbability: null,
        sourceCitation: 'TNS',
        observedAt: discIso,
        publishedAt: modIso || discIso,
        publishedAtSource: (modIso || discIso) ? 'EXPLICIT_UPSTREAM_TIMESTAMP' : 'UNKNOWN',
        provenanceLayer: 'EXTERNAL_CATALOG_JOIN',
        rawJson: row,
      });
    }

    bundles.push({
      sourceCode: 'tns_archive',
      target: {
        displayName: fullName,
        aliases,
        raDeg: coords.ra_deg,
        decDeg: coords.dec_deg,
        discoveryMjd: discMjd,
        observedAt: discIso,
        publishedAt: discIso,
        publishedAtSource: discIso ? 'EXPLICIT_UPSTREAM_TIMESTAMP' : 'UNKNOWN',
        provenanceLayer: 'EXTERNAL_CATALOG_JOIN',
        rawJson: row,
      },
      photometry,
      nonDetections: [],
      spectra: [],
      classifications,
      hostAssociations,
    });
  }
  return bundles;
}
