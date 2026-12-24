"""Unit and integration tests for serve.research_engine."""
from __future__ import annotations

import unittest
from datetime import datetime, timezone

from serve.research_engine import (
    compare_light_curves,
    evaluate_hypothesis,
    find_anomalous_transients,
    find_similar_events,
    get_classification_evidence,
)


def _make_sample_events():
    today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    # 1. Normal Type Ia around z=0.01 (mu ~ 33.17), m_peak ~ 13.9 -> M_peak ~ -19.27
    sn_ia = {
        "name": "SN2026testIa",
        "discoverdate": [{"value": today}],
        "claimedtype": [{"value": "Ia", "source": "1"}],
        "redshift": [{"value": "0.01", "e_value": "0.0002"}],
        "ebv": [{"value": "0.02"}],
        "sources": [{"alias": "1", "name": "TNS Classification Report", "bibcode": "2026TNSCR.001....1A"}],
        "photometry": [
            {"time": "61000.0", "magnitude": "15.2", "e_magnitude": "0.05", "band": "r"},
            {"time": "61005.0", "magnitude": "14.3", "e_magnitude": "0.04", "band": "r"},
            {"time": "61010.0", "magnitude": "13.9", "e_magnitude": "0.03", "band": "r"},
            {"time": "61010.1", "magnitude": "13.85", "e_magnitude": "0.03", "band": "g"},
            {"time": "61018.0", "magnitude": "14.4", "e_magnitude": "0.04", "band": "r"},
            {"time": "61025.0", "magnitude": "15.05", "e_magnitude": "0.05", "band": "r"},
            {"time": "61035.0", "magnitude": "15.8", "e_magnitude": "0.06", "band": "r"},
        ],
        "spectra": [],
    }
    # 2. Superluminous + rebrightening CSM anomaly at z=0.05 (mu ~ 36.73), m_peak=15.0 -> M_peak ~ -21.7
    sn_anom = {
        "name": "SN2026anom",
        "discoverdate": [{"value": today}],
        "claimedtype": [{"value": "IIn", "source": "2"}],
        "redshift": [{"value": "0.05", "e_value": "0.001"}],
        "ebv": [{"value": "0.01"}],
        "sources": [{"alias": "2", "name": "ZTF / TNS", "bibcode": "2026TNSCR.002....1B"}],
        "photometry": [
            {"time": "61000.0", "magnitude": "16.5", "e_magnitude": "0.05", "band": "r"},
            {"time": "61002.0", "magnitude": "15.0", "e_magnitude": "0.03", "band": "r"},
            {"time": "61015.0", "magnitude": "15.7", "e_magnitude": "0.04", "band": "r"},
            {"time": "61025.0", "magnitude": "16.1", "e_magnitude": "0.05", "band": "r"},
            {"time": "61040.0", "magnitude": "15.2", "e_magnitude": "0.04", "band": "r"},
        ],
        "spectra": [],
    }
    # 3. Analog Ia at z=0.012
    sn_ia2 = {
        "name": "SN2011fe_sim",
        "discoverdate": [{"value": "2011-08-24"}],
        "claimedtype": [{"value": "Ia", "source": "3"}],
        "redshift": [{"value": "0.012", "e_value": "0.0001"}],
        "ebv": [{"value": "0.01"}],
        "sources": [{"alias": "3", "name": "PTF", "bibcode": "2011Natur.480..344N"}],
        "photometry": [
            {"time": "55800.0", "magnitude": "15.5", "e_magnitude": "0.04", "band": "r"},
            {"time": "55805.0", "magnitude": "14.6", "e_magnitude": "0.03", "band": "r"},
            {"time": "55810.0", "magnitude": "14.3", "e_magnitude": "0.03", "band": "r"},
            {"time": "55818.0", "magnitude": "14.8", "e_magnitude": "0.04", "band": "r"},
            {"time": "55825.0", "magnitude": "15.4", "e_magnitude": "0.05", "band": "r"},
            {"time": "55835.0", "magnitude": "16.1", "e_magnitude": "0.05", "band": "r"},
        ],
        "spectra": [],
    }
    return {
        "SN2026testIa": sn_ia,
        "SN2026anom": sn_anom,
        "SN2011fe_sim": sn_ia2,
    }


class _FakeCatalogStore:
    def __init__(self, events: dict):
        self._events = events

    def query(self, **kwargs):
        items = []
        tf = (kwargs.get("type_filter") or "").lower()
        for name, ev in self._events.items():
            ct = ev["claimedtype"][0]["value"]
            if tf and tf not in ct.lower():
                continue
            mags = [float(p["magnitude"]) for p in ev["photometry"]]
            z_arr = ev.get("redshift") or []
            z_val = float(z_arr[0]["value"]) if z_arr else None
            items.append({
                "name": name,
                "claimed_type": ct,
                "type": ct,
                "discover_date": ev["discoverdate"][0]["value"],
                "date": ev["discoverdate"][0]["value"],
                "z": z_val,
                "mag": min(mags),
                "phot_count": len(ev["photometry"]),
                "spec_count": len(ev.get("spectra") or []),
            })
        return {"items": items, "total": len(items)}


class ResearchEngineTests(unittest.TestCase):
    def setUp(self):
        self.events = _make_sample_events()
        self.store = _FakeCatalogStore(self.events)
        self.resolve = lambda q: (q if q in self.events else None, None)
        self.load = lambda n: self.events.get(n)

    def test_find_anomalous_transients(self):
        res = find_anomalous_transients(self.store, self.load, days=365, limit=10)
        self.assertGreaterEqual(res["anomalies_found"], 1)
        top = res["results"][0]
        self.assertEqual(top["name"], "SN2026anom")
        kinds = {f["kind"] for f in top["anomaly_flags"]}
        self.assertIn("superluminous_candidate", kinds)
        self.assertIn("late_time_rebrightening", kinds)
        self.assertIn("methodology", res)
        self.assertIn("uncertainty", res)

    def test_find_similar_events(self):
        # Add a candidate missing BOTH z and mag — must NOT receive similarity_score=1.0
        class _StoreWithMissing(_FakeCatalogStore):
            def query(self, **kwargs):
                res = super().query(**kwargs)
                res["items"].append({
                    "name": "SN_NO_DATA",
                    "claimed_type": "Ia",
                    "type": "Ia",
                    "discover_date": "2010-01-01",
                    "z": None,
                    "mag": None,
                    "phot_count": 0,
                    "spec_count": 0,
                })
                return res

        res = find_similar_events(
            "SN2026testIa", self.resolve, self.load, _StoreWithMissing(self.events), limit=5
        )
        self.assertNotIn("error", res)
        self.assertEqual(res["target"]["name"], "SN2026testIa")
        names = [e["name"] for e in res["similar_events"]]
        self.assertNotIn("SN_NO_DATA", names)
        self.assertGreaterEqual(res["skipped_insufficient_evidence"], 1)
        self.assertEqual(res["similar_events"][0]["name"], "SN2011fe_sim")
        self.assertLess(res["similar_events"][0]["similarity_score"], 1.0)
        self.assertEqual(res["similar_events"][0]["evidence_coverage"], 1.0)
        self.assertTrue(res["similar_events"][0]["photometry_available"])
        self.assertIn("compare_url", res["similar_events"][0])

    def test_get_classification_evidence(self):
        res = get_classification_evidence("SN2026testIa", self.resolve, self.load)
        self.assertEqual(res["primary_classification"], "Ia")
        self.assertIn(res["consistency_status"], ("verified_consistent", "partially_consistent"))
        self.assertIn("evidence_completeness", res)
        # No spectra and no ledger history -> must explicitly appear in missing_evidence & unavailable_domains
        self.assertIn("spectroscopy", res["evidence_completeness"]["unavailable_domains"])
        self.assertIn("ledger_history", res["evidence_completeness"]["unavailable_domains"])
        self.assertGreater(len(res["missing_evidence"]), 0)
        self.assertGreaterEqual(len(res["supporting_evidence"]), 2)
        self.assertEqual(len(res["contradicting_evidence"]), 0)
        self.assertIn("sources", res)

    def test_compare_light_curves_metadata_fallback(self):
        class _MetaStore(_FakeCatalogStore):
            def get_meta(self, raw_name):
                if raw_name == "SN2004dj":
                    return {
                        "name": "SN2004dj",
                        "claimedtype": [{"value": "II P"}],
                        "redshift": [{"value": "0.000456"}],
                        "maxappmag": [{"value": "10.69"}],
                        "ebv": [{"value": "0.0345"}],
                    }
                return None

        res = compare_light_curves(
            ["SN2026testIa", "SN2004dj"],
            self.resolve,
            self.load,
            catalog_store=_MetaStore(self.events),
        )
        self.assertNotIn("error", res)
        self.assertEqual(len(res["events"]), 2)
        self.assertEqual(res["events"][1]["photometry_status"], "metadata_only")
        self.assertGreater(len(res["warnings"]), 0)

    def test_compare_light_curves(self):
        res = compare_light_curves(["SN2026testIa", "SN2011fe_sim"], self.resolve, self.load, band="r")
        self.assertNotIn("error", res)
        self.assertEqual(res["band_selected"], "r")
        self.assertEqual(len(res["events"]), 2)
        self.assertEqual(len(res["pairwise_comparisons"]), 1)
        comp = res["pairwise_comparisons"][0]
        self.assertIsNotNone(comp["delta_M_peak_mag"])
        self.assertGreater(comp["overlapping_phase_bins"], 0)

    def test_evaluate_hypothesis_csm_and_ia(self):
        csm = evaluate_hypothesis("SN2026anom", "CSM interaction powering late rebrightening", self.resolve, self.load)
        self.assertEqual(csm["template_matched"], "csm_interaction")
        self.assertEqual(csm["verdict"], "supported")
        self.assertGreater(csm["confidence"], 0.7)

        ia = evaluate_hypothesis("SN2026testIa", "normal Type Ia standard candle", self.resolve, self.load)
        self.assertEqual(ia["template_matched"], "normal_type_ia")
        self.assertEqual(ia["verdict"], "supported")

        wrong = evaluate_hypothesis("SN2026testIa", "superluminous magnetar SLSN", self.resolve, self.load)
        self.assertEqual(wrong["template_matched"], "slsn_magnetar")
        self.assertIn(wrong["verdict"], ("contradicted", "weakly_contradicted"))

    def test_alias_dedup_cv_filter_cross_band_and_temporal_window(self):
        today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
        now_mjd = round(40587.0 + datetime.now(timezone.utc).timestamp() / 86400.0, 1)
        evs = {
            "AT2026aowd": {
                "name": "AT2026aowd",
                "alias": [{"value": "ZTF26abc123"}],
                "discoverdate": [{"value": today}],
                "claimedtype": [{"value": ""}],
                "photometry": [
                    {"time": str(now_mjd - 3), "magnitude": "16.0", "band": "r"},
                    {"time": str(now_mjd - 1), "magnitude": "17.0", "band": "r"},
                ],
            },
            "SN2026aowd": {
                "name": "SN2026aowd",
                "alias": [{"value": "ZTF26abc123"}],
                "discoverdate": [{"value": today}],
                "claimedtype": [{"value": "Ia"}],
                "photometry": [
                    {"time": str(now_mjd - 3), "magnitude": "16.0", "band": "r"},
                    {"time": str(now_mjd - 1), "magnitude": "17.0", "band": "r"},
                ],
            },
            "AT2026cv": {
                "name": "AT2026cv",
                "discoverdate": [{"value": today}],
                "claimedtype": [{"value": "CV"}],
                "photometry": [
                    {"time": str(now_mjd - 3), "magnitude": "15.0", "band": "r"},
                    {"time": str(now_mjd - 1), "magnitude": "17.0", "band": "r"},
                ],
            },
            "AT2026xband": {
                "name": "AT2026xband",
                "discoverdate": [{"value": today}],
                "claimedtype": [{"value": "Ia"}],
                "photometry": [
                    {"time": str(now_mjd - 3), "magnitude": "19.5", "band": "g"},
                    {"time": str(now_mjd - 2), "magnitude": "18.2", "band": "r"},
                    {"time": str(now_mjd - 1), "magnitude": "19.6", "band": "u"},
                ],
            },
            "AT2026hist": {
                "name": "AT2026hist",
                "discoverdate": [{"value": today}],
                "claimedtype": [{"value": ""}],
                "photometry": [
                    {"time": "58200.0", "magnitude": "19.0", "band": "r"},  # 2018 historical
                    {"time": str(now_mjd - 3), "magnitude": "17.5", "band": "r"},
                    {"time": str(now_mjd - 1), "magnitude": "18.2", "band": "r"},
                ],
            },
        }
        store = _FakeCatalogStore(evs)
        res = find_anomalous_transients(store, lambda n: evs.get(n), days=365, limit=10)
        names = [r["name"] for r in res["results"]]
        # Alias dedup: SN2026aowd kept, AT2026aowd skipped
        self.assertIn("SN2026aowd", names)
        self.assertNotIn("AT2026aowd", names)
        self.assertGreaterEqual(res["skipped_duplicate_aliases"], 1)
        # Non-SN CV skipped
        self.assertNotIn("AT2026cv", names)
        self.assertGreaterEqual(res["skipped_non_sn_contaminants"], 1)
        # Cross-band artifact NOT flagged as rapid rise/fade
        self.assertNotIn("AT2026xband", names)
        # Historical pre-discovery contamination flagged honestly
        hist_rec = next((r for r in res["results"] if r["name"] == "AT2026hist"), None)
        self.assertIsNotNone(hist_rec)
        self.assertIn("historical_variability_detected", {f["kind"] for f in hist_rec["anomaly_flags"]})

    def test_fbot_evidence_score_calibrated_and_cross_band_compare_warning(self):
        evs = {
            "AT_FADE_ONLY": {
                "name": "AT_FADE_ONLY",
                "claimedtype": [],
                "redshift": [{"value": "0.047"}],
                "photometry": [
                    {"time": "61000.0", "magnitude": "18.2", "band": "r"},
                    {"time": "61002.0", "magnitude": "19.1", "band": "r"},
                ],
                "spectra": [],
            },
            "AT_G_ONLY": {
                "name": "AT_G_ONLY",
                "claimedtype": [],
                "redshift": [{"value": "0.045"}],
                "photometry": [
                    {"time": "61000.0", "magnitude": "18.0", "band": "g"},
                    {"time": "61003.0", "magnitude": "18.8", "band": "g"},
                    {"time": "61006.0", "magnitude": "19.4", "band": "g"},
                ],
                "spectra": [],
            },
        }
        fbot = evaluate_hypothesis("AT_FADE_ONLY", "Fast blue optical transient FBOT", lambda q: (q, None), lambda n: evs.get(n))
        self.assertEqual(fbot["template_matched"], "fast_transient")
        # Only 1 of 3 criteria testable -> score must be strictly <= 0.35 (NOT 0.80!)
        self.assertLessEqual(fbot["evidence_score"], 0.35)
        self.assertIn("confidence_note", fbot)

        cmp_res = compare_light_curves(["AT_FADE_ONLY", "AT_G_ONLY"], lambda q: (q, None), lambda n: evs.get(n))
        self.assertTrue(cmp_res["pairwise_comparisons"][0]["band_mismatch"])
        self.assertTrue(any("Cross-band comparison warning" in w for w in cmp_res["warnings"]))


if __name__ == "__main__":
    unittest.main()
