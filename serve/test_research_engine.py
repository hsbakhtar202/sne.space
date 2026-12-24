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
            items.append({
                "name": name,
                "claimed_type": ct,
                "type": ct,
                "discover_date": ev["discoverdate"][0]["value"],
                "date": ev["discoverdate"][0]["value"],
                "z": float(ev["redshift"][0]["value"]),
                "mag": min(mags),
                "phot_count": len(ev["photometry"]),
                "spec_count": len(ev["spectra"]),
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
        self.assertEqual(wrong["verdict"], "contradicted")


if __name__ == "__main__":
    unittest.main()
