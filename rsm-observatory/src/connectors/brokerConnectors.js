/**
 * Pure raw-data astronomy connectors (zero TNS scraping, zero fabricated models):
 *   - sne_space:  https://sne.space/{event}.json
 *   - fink_ztf:   https://api.ztf.fink-portal.org/api/v1/latests
 *   - fink_lsst:  https://api.lsst.fink-portal.org/api/v1/tags (Vera C. Rubin LSST)
 *   - alerce_ztf: https://api.alerce.online/ztf/v1/objects/ + /lightcurve
 *   - lasair_sql: https://lasair-ztf.lsst.ac.uk/api/query/ (when LASAIR_API_TOKEN is set)
 */

const UA = 'sne-rsm-observatory/1.0 (+https://sne.space)';

function parseRaDecToDeg(raStr, decStr) {
  if (Number.isFinite(Number(raStr)) && Number.isFinite(Number(decStr))) {
    return { ra_deg: Number(raStr), dec_deg: Number(decStr) };
  }
  const raParts = String(raStr || '').trim().split(':').map(Number);
  if (raParts.length !== 3 || raParts.some(Number.isNaN)) return null;
  const raDeg = (raParts[0] + raParts[1] / 60 + raParts[2] / 3600) * 15;

  const decClean = String(decStr || '').trim();
  const sign = decClean.startsWith('-') ? -1 : 1;
  const decParts = decClean.replace(/^[+-]/, '').split(':').map(Number);
  if (decParts.length !== 3 || decParts.some(Number.isNaN)) return null;
  const decDeg = sign * (decParts[0] + decParts[1] / 60 + decParts[2] / 3600);
  return { ra_deg: raDeg, dec_deg: decDeg };
}

function firstValue(arr) {
  if (!Array.isArray(arr) || arr.length === 0) return null;
  const v = arr[0];
  return typeof v === 'object' && v !== null ? v.value : v;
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
  const ev = payload[clean] || Object.values(payload)[0];
  if (!ev || typeof ev !== 'object') throw new Error(`Empty sne.space event payload for ${clean}`);

  const coords = parseRaDecToDeg(firstValue(ev.ra), firstValue(ev.dec));
  const sherlock = ev.sherlock || {};
  const zVal = Number(firstValue(ev.redshift));
  const lumdistVal = Number(firstValue(ev.lumdist));
  const directMpc = Number.isFinite(Number(sherlock.direct_distance_mpc))
    ? Number(sherlock.direct_distance_mpc)
    : (Number.isFinite(lumdistVal) && lumdistVal > 0 ? lumdistVal : null);

  const aliases = Array.isArray(ev.alias) ? ev.alias.map((a) => (typeof a === 'object' ? a.value : String(a))) : [];
  const claimed = firstValue(ev.claimedtype);
  const nowIso = new Date().toISOString();

  const epochs = [];
  for (const p of ev.photometry || []) {
    const mjd = Number(p.time);
    if (!Number.isFinite(mjd)) continue;
    const isLimit = Boolean(p.upperlimit);
    const magNum = Number(p.magnitude);
    if (!Number.isFinite(magNum)) continue;
    const errNum = Number(p.e_magnitude);
    epochs.push({
      observed_mjd: mjd,
      ingested_at_iso: nowIso,
      survey: String(p.telescope || p.instrument || 'sne_space'),
      band: String(p.band || 'unknown'),
      mag: isLimit ? null : magNum,
      mag_err: !isLimit && Number.isFinite(errNum) ? errNum : null,
      upper_limit_mag: isLimit ? magNum : null,
      is_forced_phot: Boolean(p.forced || String(p.telescope || '').toLowerCase().includes('atlas')),
      raw_json: p,
    });
  }

  return {
    source_code: 'sne_space',
    target: {
      target_key: clean,
      aliases,
      ra_deg: coords ? coords.ra_deg : 0,
      dec_deg: coords ? coords.dec_deg : 0,
      discovery_mjd: epochs.length ? Math.min(...epochs.map((e) => e.observed_mjd)) : null,
      host_name: sherlock.host || firstValue(ev.host) || null,
      host_z: Number.isFinite(zVal) ? zVal : (Number.isFinite(Number(sherlock.z)) ? Number(sherlock.z) : null),
      host_direct_dist_mpc: directMpc,
      sherlock_class: sherlock.classification || null,
      sherlock_sep_kpc: Number.isFinite(Number(sherlock.physical_separation_kpc)) ? Number(sherlock.physical_separation_kpc) : null,
      claimed_type: claimed || null,
    },
    epochs,
  };
}

export async function fetchFromFinkZtf({ classes = ['Early SN Ia candidate', 'SN candidate'], nPerClass = 15, timeoutMs = 15000 } = {}) {
  const results = [];
  const seen = new Set();

  for (const cls of classes) {
    const res = await fetch('https://api.ztf.fink-portal.org/api/v1/latests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': UA },
      body: JSON.stringify({ class: cls, n: nPerClass, 'output-format': 'json' }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) continue;
    const rows = await res.json();
    if (!Array.isArray(rows)) continue;
    const nowIso = new Date().toISOString();
    const fidMap = { 1: 'g', 2: 'r', 3: 'i' };

    for (const r of rows) {
      const oid = String(r['i:objectId'] || '').trim();
      if (!oid || seen.has(oid)) continue;
      seen.add(oid);
      const jd = Number(r['i:jd']);
      const mjd = Number.isFinite(jd) ? jd - 2400000.5 : null;
      const pSn = Math.max(
        Number(r['d:snn_sn_vs_all']) || 0,
        Number(r['d:rf_snia_vs_nonia']) || 0,
        Number(r['d:snn_snia_vs_nonia']) || 0
      );

      results.push({
        source_code: 'fink_ztf',
        target: {
          target_key: oid,
          aliases: [oid],
          ra_deg: Number(r['i:ra']) || 0,
          dec_deg: Number(r['i:dec']) || 0,
          discovery_mjd: mjd,
          claimed_type: String(r['d:tns'] || '').trim() || null,
        },
        epochs: mjd !== null && Number.isFinite(Number(r['i:magpsf']))
          ? [{
              observed_mjd: mjd,
              ingested_at_iso: nowIso,
              survey: 'ZTF',
              band: fidMap[Number(r['i:fid'])] || 'unknown',
              mag: Number(r['i:magpsf']),
              mag_err: Number.isFinite(Number(r['i:sigmapsf'])) ? Number(r['i:sigmapsf']) : null,
              upper_limit_mag: null,
              is_forced_phot: false,
              sgscore1: Number.isFinite(Number(r['i:sgscore1'])) ? Number(r['i:sgscore1']) : null,
              broker_p_sn: pSn > 0 ? pSn : null,
              broker_p_ia: Number.isFinite(Number(r['d:rf_snia_vs_nonia'])) ? Number(r['d:rf_snia_vs_nonia']) : null,
              raw_json: r,
            }]
          : [],
      });
    }
  }
  return results;
}

export async function fetchFromFinkLsst({ tag = 'extragalactic_new_candidate', n = 15, timeoutMs = 15000 } = {}) {
  const res = await fetch('https://api.lsst.fink-portal.org/api/v1/tags', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': UA },
    body: JSON.stringify({ tag, n, 'output-format': 'json' }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) return [];
  const rows = await res.json();
  if (!Array.isArray(rows)) return [];
  const nowIso = new Date().toISOString();
  const out = [];
  const seen = new Set();

  for (const r of rows) {
    const diaId = String(r['r:diaObjectId'] || '').trim();
    if (!diaId || seen.has(diaId)) continue;
    seen.add(diaId);
    const mjd = Number(r['r:midpointMjdTai']);
    const fluxNjy = Number(r['r:psfFlux']);
    const fluxErrNjy = Number(r['r:psfFluxErr']);
    const mag = Number.isFinite(fluxNjy) && fluxNjy > 0 ? 31.4 - 2.5 * Math.log10(fluxNjy) : null;
    const magErr = mag !== null && Number.isFinite(fluxErrNjy) && fluxErrNjy > 0
      ? (2.5 / Math.LN10) * (fluxErrNjy / fluxNjy)
      : null;

    out.push({
      source_code: 'fink_lsst',
      target: {
        target_key: `LSST-${diaId}`,
        aliases: [`LSST-${diaId}`, diaId],
        ra_deg: Number(r['r:ra']) || 0,
        dec_deg: Number(r['r:dec']) || 0,
        discovery_mjd: Number.isFinite(mjd) ? mjd : null,
      },
      epochs: Number.isFinite(mjd)
        ? [{
            observed_mjd: mjd,
            ingested_at_iso: nowIso,
            survey: 'Rubin-LSST',
            band: String(r['r:band'] || 'unknown'),
            mag,
            mag_err: magErr,
            upper_limit_mag: null,
            flux_ujy: Number.isFinite(fluxNjy) ? fluxNjy / 1000 : null,
            flux_err_ujy: Number.isFinite(fluxErrNjy) ? fluxErrNjy / 1000 : null,
            is_forced_phot: false,
            raw_json: r,
          }]
        : [],
    });
  }
  return out;
}

export async function fetchFromAlerce({ pageSize = 10, timeoutMs = 15000 } = {}) {
  const url = `https://api.alerce.online/ztf/v1/objects/?classifier=stamp_classifier&class_name=SN&page_size=${pageSize}&order_by=firstmjd&order_mode=DESC`;
  const res = await fetch(url, {
    headers: { Accept: 'application/json', 'User-Agent': UA },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`ALeRCE objects fetch failed: HTTP ${res.status}`);
  const data = await res.json();
  const items = Array.isArray(data?.items) ? data.items : [];
  const nowIso = new Date().toISOString();
  const fidMap = { 1: 'g', 2: 'r', 3: 'i' };

  const out = [];
  for (const item of items) {
    const oid = String(item.oid || '').trim();
    if (!oid) continue;
    const epochs = [];
    try {
      const lcRes = await fetch(`https://api.alerce.online/ztf/v1/objects/${encodeURIComponent(oid)}/lightcurve`, {
        headers: { Accept: 'application/json', 'User-Agent': UA },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (lcRes.ok) {
        const lc = await lcRes.json();
        for (const d of lc.detections || []) {
          if (!Number.isFinite(Number(d.mjd)) || !Number.isFinite(Number(d.magpsf))) continue;
          epochs.push({
            observed_mjd: Number(d.mjd),
            ingested_at_iso: nowIso,
            survey: 'ZTF',
            band: fidMap[Number(d.fid)] || 'unknown',
            mag: Number(d.magpsf),
            mag_err: Number.isFinite(Number(d.sigmapsf)) ? Number(d.sigmapsf) : null,
            upper_limit_mag: null,
            is_forced_phot: false,
            sgscore1: Number.isFinite(Number(d.sgscore1)) ? Number(d.sgscore1) : null,
            broker_p_sn: Number.isFinite(Number(item.probability)) ? Number(item.probability) : null,
            raw_json: d,
          });
        }
        for (const nd of lc.non_detections || []) {
          if (!Number.isFinite(Number(nd.mjd)) || !Number.isFinite(Number(nd.diffmaglim))) continue;
          epochs.push({
            observed_mjd: Number(nd.mjd),
            ingested_at_iso: nowIso,
            survey: 'ZTF',
            band: fidMap[Number(nd.fid)] || 'unknown',
            mag: null,
            mag_err: null,
            upper_limit_mag: Number(nd.diffmaglim),
            is_forced_phot: false,
            raw_json: nd,
          });
        }
      }
    } catch {
      // keep target metadata even if LC fetch fails
    }

    out.push({
      source_code: 'alerce_ztf',
      target: {
        target_key: oid,
        aliases: [oid],
        ra_deg: Number(item.meanra) || 0,
        dec_deg: Number(item.meandec) || 0,
        discovery_mjd: Number.isFinite(Number(item.firstmjd)) ? Number(item.firstmjd) : null,
      },
      epochs,
    });
  }
  return out;
}

export async function fetchFromLasairSql({ days = 14, limit = 100, token = process.env.LASAIR_API_TOKEN || '', timeoutMs = 20000 } = {}) {
  const cleanTok = String(token || '').trim();
  if (!cleanTok) return [];
  const startDate = new Date(Date.now() - days * 86400 * 1000).toISOString().slice(0, 10);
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
      conditions: `disc_date >= '${startDate}' ORDER BY disc_date DESC`,
      limit,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`Lasair SQL query failed: HTTP ${res.status}`);
  const rows = await res.json();
  if (!Array.isArray(rows)) return [];
  const nowIso = new Date().toISOString();

  return rows
    .filter((r) => r && r.tns_name)
    .map((r) => {
      const prefix = r.tns_prefix || (r.type ? 'SN' : 'AT');
      const targetKey = `${prefix}${r.tns_name}`.replace(/\s+/g, '');
      const discMs = Date.parse(String(r.disc_date || '').replace(' ', 'T') + 'Z');
      const discMjd = Number.isFinite(discMs) ? discMs / 86400000 + 40587 : null;
      const discMag = Number(r.disc_mag);
      return {
        source_code: 'lasair_sql',
        target: {
          target_key: targetKey,
          aliases: [targetKey, ...(r.disc_int_name ? [String(r.disc_int_name)] : [])],
          ra_deg: Number(r.ra) || 0,
          dec_deg: Number(r.decl) || 0,
          discovery_mjd: discMjd,
          host_name: r.host_name || null,
          host_z: Number.isFinite(Number(r.z)) ? Number(r.z) : null,
          claimed_type: r.type || null,
        },
        epochs: discMjd !== null && Number.isFinite(discMag)
          ? [{
              observed_mjd: discMjd,
              ingested_at_iso: nowIso,
              survey: 'Lasair-TNS',
              band: String(r.disc_mag_filter || 'unknown'),
              mag: discMag,
              mag_err: null,
              upper_limit_mag: null,
              is_forced_phot: false,
              raw_json: r,
            }]
          : [],
      };
    });
}
