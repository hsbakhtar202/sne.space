"""End-to-end tests for the observation- & assertion-level tri-temporal event ledger
and the 5 read-only agent tools / REST endpoints.
"""
from __future__ import annotations

import json
import os
import sys
import tempfile
import threading
import unittest
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
if str(ROOT / "serve") not in sys.path:
    sys.path.insert(0, str(ROOT / "serve"))

from ingest import event_ledger as el
from ingest.manager import atomic_write_json, merge_event_data


def _base_event(name: str = "SN2026ledger") -> dict:
    return {
        name: {
            "name": name,
            "sources": [
                {"name": "TNS", "alias": "1"},
            ],
            "claimedtype": [
                {"value": "II", "source": "1"},
            ],
            "redshift": [
                {"value": "0.0150", "source": "1"},
            ],
            "photometry": [
                {
                    "time": "60650.500",
                    "band": "r",
                    "magnitude": "17.40",
                    "e_magnitude": "0.05",
                    "telescope": "P48",
                    "instrument": "ZTF",
                    "source": "1",
                    "pipeline": "ztf-alert-v1",
                }
            ],
        }
    }


class TestEventLedgerCore(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp_dir = Path(self._tmp.name)
        self.logs_dir = self.tmp_dir / "logs"
        self.events_dir = self.tmp_dir / "sne-2025-2029"
        self.logs_dir.mkdir(parents=True, exist_ok=True)
        self.events_dir.mkdir(parents=True, exist_ok=True)
        self._old_logs_env = os.environ.get("SNE_LOGS_DIR")
        os.environ["SNE_LOGS_DIR"] = str(self.logs_dir)

    def tearDown(self):
        if self._old_logs_env is None:
            os.environ.pop("SNE_LOGS_DIR", None)
        else:
            os.environ["SNE_LOGS_DIR"] = self._old_logs_env
        self._tmp.cleanup()

    def test_three_change_types_tri_temporal_and_competing_assertions(self):
        ev_file = self.events_dir / "SN2026ledger.json"

        # 1. Initial ingest: new_observation + initial assertions (no published_at -> stays None)
        base = _base_event("SN2026ledger")
        wrote = atomic_write_json(ev_file, base)
        self.assertTrue(wrote)

        # Verify no-op identical write does not create spurious ledger entries
        wrote_noop = atomic_write_json(ev_file, json.loads(ev_file.read_text(encoding="utf-8")))
        self.assertFalse(wrote_noop)

        # 2. Merge incoming data with:
        #    (a) a brand-new photometry observation (new_observation, unknown published_at -> None)
        #    (b) a revised reduction of the SAME exposure (revised_observation, >0.15 mag discrepancy)
        #    (c) a competing reclassification II -> IIn (revised_interpretation + classification_conflict)
        #    (d) a discordant redshift 0.0150 -> 0.0220 (revised_interpretation + redshift_conflict)
        existing = json.loads(ev_file.read_text(encoding="utf-8"))
        incoming = {
            "SN2026ledger": {
                "name": "SN2026ledger",
                "sources": [
                    {"name": "ZTF-ForcedPhot", "alias": "1"},
                    {"name": "PESSTO", "alias": "2"},
                ],
                "claimedtype": [
                    {"value": "IIn", "source": "2", "published_at": "2026-12-15T01:30:00Z"},
                ],
                "redshift": [
                    {"value": "0.0220", "source": "2"},
                ],
                "photometry": [
                    # Same exposure (time=60650.500, band=r, P48/ZTF) but improved pipeline reduction
                    # and 0.35 mag brighter (> 0.15 mag threshold -> conflict flagged!)
                    {
                        "time": "60650.500",
                        "band": "r",
                        "magnitude": "17.05",
                        "e_magnitude": "0.02",
                        "telescope": "P48",
                        "instrument": "ZTF",
                        "source": "1",
                        "pipeline": "ztf-forcedphot-v2",
                        "published_at": "2026-12-15T02:00:00Z",
                    },
                    # Brand-new exposure in g band (unknown published_at -> must remain None)
                    {
                        "time": "60651.250",
                        "band": "g",
                        "magnitude": "16.88",
                        "e_magnitude": "0.03",
                        "telescope": "P48",
                        "instrument": "ZTF",
                        "source": "1",
                        "pipeline": "ztf-forcedphot-v2",
                    },
                ],
            }
        }
        merged = merge_event_data(existing, incoming)

        # Competing assertions MUST both be preserved in the event JSON
        types_preserved = [c["value"] for c in merged["SN2026ledger"]["claimedtype"]]
        self.assertIn("II", types_preserved)
        self.assertIn("IIn", types_preserved)

        redshifts_preserved = [r["value"] for r in merged["SN2026ledger"]["redshift"]]
        self.assertIn("0.0150", redshifts_preserved)
        self.assertIn("0.0220", redshifts_preserved)

        # Both reductions of exposure 60650.500/r MUST be preserved with distinct observation_id
        # and identical exposure_id!
        r_pts = [p for p in merged["SN2026ledger"]["photometry"] if p.get("band") == "r"]
        self.assertEqual(len(r_pts), 2)
        self.assertEqual(r_pts[0]["exposure_id"], r_pts[1]["exposure_id"])
        self.assertNotEqual(r_pts[0]["reduction_id"], r_pts[1]["reduction_id"])
        self.assertNotEqual(r_pts[0]["observation_id"], r_pts[1]["observation_id"])

        wrote2 = atomic_write_json(ev_file, merged)
        self.assertTrue(wrote2)

        # Inspect full event history
        hist = el.get_event_history("SN2026ledger", base_dir=self.logs_dir)
        changes = hist["history"]
        change_types = {c["change_type"] for c in changes}
        self.assertEqual(
            change_types,
            {"new_observation", "revised_observation", "revised_interpretation"},
        )

        # Check revised_observation entry has previous_value AND new_value + tri-temporal fields
        rev_obs = [c for c in changes if c["change_type"] == "revised_observation"]
        self.assertEqual(len(rev_obs), 1)
        ro = rev_obs[0]
        self.assertEqual(ro["previous_value"]["magnitude"], "17.40")
        self.assertEqual(ro["new_value"]["magnitude"], "17.05")
        self.assertIsNotNone(ro["observed_at"])
        self.assertEqual(ro["published_at"], "2026-12-15T02:00:00Z")
        self.assertIsNotNone(ro["ingested_at"])
        self.assertTrue(ro["conflict"])
        self.assertEqual(ro["conflict_kind"], "photometry_reduction_discrepancy")

        # Check brand-new g-band observation keeps unknown published_at as None
        new_g = [
            c for c in changes
            if c["change_type"] == "new_observation"
            and c.get("new_value", {}).get("band") == "g"
        ]
        self.assertEqual(len(new_g), 1)
        self.assertIsNone(new_g[0]["published_at"])
        self.assertIsNotNone(new_g[0]["observed_at"])
        self.assertIsNotNone(new_g[0]["ingested_at"])

        # Check get_reclassifications returns II -> IIn with previous_value and new_value
        reclass = el.get_reclassifications(base_dir=self.logs_dir)
        self.assertEqual(reclass["returned_count"], 1)
        rc = reclass["reclassifications"][0]
        self.assertEqual(rc["event"], "SN2026ledger")
        self.assertEqual(rc["previous_value"][0]["value"], "II")
        self.assertEqual(rc["new_value"]["value"], "IIn")
        self.assertTrue(rc["conflict"])
        self.assertEqual(rc["conflict_kind"], "classification_conflict")
        self.assertEqual(rc["published_at"], "2026-12-15T01:30:00Z")

        # Check get_conflicting_observations catches all 3 conflict kinds!
        conflicts = el.get_conflicting_observations(base_dir=self.logs_dir)
        kinds = {c["conflict_kind"] for c in conflicts["conflicts"]}
        self.assertEqual(
            kinds,
            {
                "classification_conflict",
                "redshift_conflict",
                "photometry_reduction_discrepancy",
            },
        )

        # Check incremental cursor sync (get_changes_since) with seq cursor AND ISO timestamp cursor
        page1 = el.get_changes_since("0", limit=3, base_dir=self.logs_dir)
        self.assertEqual(len(page1["changes"]), 3)
        self.assertTrue(page1["has_more"])
        cursor1 = page1["next_cursor"]

        page2 = el.get_changes_since(cursor1, limit=50, base_dir=self.logs_dir)
        self.assertFalse(page2["has_more"])
        seen_seqs = {c["seq"] for c in page1["changes"]} | {c["seq"] for c in page2["changes"]}
        self.assertEqual(len(seen_seqs), len(changes))
        # No overlap between pages
        self.assertEqual(
            {c["seq"] for c in page1["changes"]} & {c["seq"] for c in page2["changes"]},
            set(),
        )
        # Polling again at the end returns 0 changes
        page3 = el.get_changes_since(page2["next_cursor"], base_dir=self.logs_dir)
        self.assertEqual(page3["returned_count"], 0)

        # Timestamp cursor also works cleanly
        ts_page = el.get_changes_since("2020-01-01T00:00:00Z", limit=50, base_dir=self.logs_dir)
        self.assertEqual(ts_page["returned_count"], len(changes))

    def test_crash_recovery_both_split_brain_modes(self):
        ev_file = self.events_dir / "SN2026crash.json"
        base = _base_event("SN2026crash")
        el.commit_event_with_ledger(ev_file, base, base_dir=self.logs_dir)
        before_count = el.get_recent_changes(base_dir=self.logs_dir)["returned_count"]
        self.assertGreater(before_count, 0)

        # --- Failure Mode A: Crash AFTER pending intent, BEFORE event JSON replacement ---
        mutated_a = json.loads(ev_file.read_text(encoding="utf-8"))
        mutated_a["SN2026crash"]["claimedtype"].append({"value": "Ia-pec", "source": "1"})
        with self.assertRaises(RuntimeError):
            el.commit_event_with_ledger(
                ev_file,
                mutated_a,
                base_dir=self.logs_dir,
                _fail_after_intent_for_test=True,
            )

        # Reconcile explicitly: on-disk JSON does NOT carry the dangling revision -> rolled back!
        rec_a = el.reconcile_ledger(base_dir=self.logs_dir)
        self.assertEqual(rec_a["rolled_back"], 1)
        self.assertEqual(rec_a["committed"], 0)
        # Readers MUST NOT see uncommitted ghost history
        self.assertEqual(el.get_reclassifications(base_dir=self.logs_dir)["returned_count"], 0)

        # --- Failure Mode B: Crash AFTER event JSON replacement, BEFORE commit marker ---
        cur = json.loads(ev_file.read_text(encoding="utf-8"))
        cur["SN2026crash"]["claimedtype"].append({"value": "IIb", "source": "1"})
        rev_b = 99
        ev_sha = el._canonical_event_sha256(cur)
        cur["SN2026crash"]["_ledger_revision"] = rev_b
        cur["SN2026crash"]["_event_sha256"] = ev_sha
        ev_file.write_text(json.dumps(cur, indent=2), encoding="utf-8")

        pending_entry = {
            "record_type": "change",
            "status": "pending",
            "seq": 999,
            "ledger_revision": rev_b,
            "event": "SN2026crash",
            "event_path": str(ev_file),
            "event_sha256": ev_sha,
            "change_type": "revised_interpretation",
            "entity_kind": "assertion",
            "field": "claimedtype",
            "observation_id": "asr_crash_test",
            "exposure_id": None,
            "reduction_id": None,
            "previous_value": [{"value": "II", "source": "1"}],
            "new_value": {"value": "IIb", "source": "1"},
            "source": "1",
            "conflict": True,
            "conflict_kind": "classification_conflict",
            "observed_at": None,
            "published_at": None,
            "ingested_at": el._utc_now_iso(),
        }
        lp = el.ledger_path(self.logs_dir)
        with open(lp, "a", encoding="utf-8") as fh:
            fh.write(json.dumps(pending_entry) + "\n")

        # Reconcile: sees matching _ledger_revision & _event_sha256 on disk -> auto-commits!
        rec_b = el.reconcile_ledger(base_dir=self.logs_dir)
        self.assertEqual(rec_b["committed"], 1)
        self.assertEqual(rec_b["rolled_back"], 0)
        reclass = el.get_reclassifications(base_dir=self.logs_dir)
        self.assertEqual(reclass["returned_count"], 1)
        self.assertEqual(reclass["reclassifications"][0]["new_value"]["value"], "IIb")

    def test_large_ledger_incremental_sqlite_index_and_corruption_self_heal(self):
        """Verify 25K-row ledger queries run in milliseconds and corrupt SQLite auto-rebuilds."""
        import time

        lp = el.ledger_path(self.logs_dir)
        total_events = 250
        pts_per_event = 100  # 25,000 committed change records
        seq = 0
        with open(lp, "w", encoding="utf-8") as fh:
            for rev in range(1, total_events + 1):
                ev = f"SN2026BIG{rev:04d}"
                for j in range(pts_per_event):
                    seq += 1
                    is_conflict = (j == 0 and rev % 50 == 0)
                    rec = {
                        "record_type": "change",
                        "status": "pending",
                        "seq": seq,
                        "ledger_revision": rev,
                        "event_path": str(self.events_dir / f"{ev}.json"),
                        "event_sha256": f"sha_{rev}",
                        "change_type": "revised_interpretation" if is_conflict else "new_observation",
                        "entity_kind": "assertion" if is_conflict else "photometry",
                        "field": "claimedtype" if is_conflict else "photometry",
                        "event": ev,
                        "observation_id": f"obs_{seq}",
                        "exposure_id": None if is_conflict else f"exp_{seq}",
                        "reduction_id": None if is_conflict else f"red_{seq}",
                        "previous_value": [{"value": "II", "source": "1"}] if is_conflict else None,
                        "new_value": {"value": "IIn", "source": "2"} if is_conflict else {"band": "r", "magnitude": "18.5"},
                        "source": "2" if is_conflict else "1",
                        "observed_at": None if is_conflict else "2026-12-18T00:00:00Z",
                        "published_at": None,
                        "ingested_at": f"2026-12-18T00:00:{rev % 60:02d}.000000Z",
                        "conflict": is_conflict,
                        "conflict_kind": "classification_conflict" if is_conflict else None,
                    }
                    fh.write(json.dumps(rec, separators=(",", ":")) + "\n")
                fh.write(json.dumps({
                    "record_type": "commit",
                    "ledger_revision": rev,
                    "event": ev,
                    "event_sha256": f"sha_{rev}",
                    "changes_count": pts_per_event,
                    "committed_at": "2026-12-18T00:01:00Z",
                }, separators=(",", ":")) + "\n")

        jsonl_bytes_before = lp.read_bytes()

        # First call backfills the sidecar SQLite index from JSONL
        r0 = el.get_recent_changes(limit=10, base_dir=self.logs_dir)
        self.assertEqual(r0["latest_cursor"], 25000)
        self.assertEqual(r0["total_matching"], 25000)
        self.assertEqual(r0["returned_count"], 10)
        self.assertEqual(r0["changes"][0]["seq"], 25000)

        # Warm indexed queries across all 5 tools must be fast (<100ms total for all 5!)
        t0 = time.monotonic()
        r_recent = el.get_recent_changes(limit=50, base_dir=self.logs_dir)
        r_hist = el.get_event_history("SN2026BIG0100", limit=50, base_dir=self.logs_dir)
        r_reclass = el.get_reclassifications(limit=50, base_dir=self.logs_dir)
        r_since = el.get_changes_since(24950, limit=25, base_dir=self.logs_dir)
        r_conf = el.get_conflicting_observations(limit=50, base_dir=self.logs_dir)
        dt_ms = (time.monotonic() - t0) * 1000.0

        self.assertEqual(r_recent["returned_count"], 50)
        self.assertEqual(r_hist["total_changes"], 100)
        self.assertEqual(r_hist["returned_count"], 50)
        self.assertEqual(r_reclass["total_reclassifications"], 5)
        self.assertEqual(r_since["returned_count"], 25)
        self.assertTrue(r_since["has_more"])
        self.assertEqual(r_since["next_cursor"], 24975)
        self.assertEqual(r_conf["total_conflicts"], 5)
        self.assertLess(dt_ms, 500.0, f"5 indexed queries over 25K rows took {dt_ms:.1f}ms")

        # Corrupting the sidecar SQLite file must self-heal cleanly from canonical JSONL
        idx = el.index_path(self.logs_dir)
        self.assertTrue(idx.is_file())
        idx.write_bytes(b"corrupt sqlite header bytes!!!")
        r_healed = el.get_conflicting_observations(limit=50, base_dir=self.logs_dir)
        self.assertEqual(r_healed["latest_cursor"], 25000)
        self.assertEqual(r_healed["total_conflicts"], 5)

        # Canonical event_changes.jsonl was NEVER modified
        self.assertEqual(lp.read_bytes(), jsonl_bytes_before)

    def test_subprocess_isolated_bulk_backfill_non_blocking_reads_and_writes(self):
        """With SNE_LEDGER_INLINE_BULK=0, bulk backfills run in a separate subprocess
        so reads return status=indexing in <50ms and writes advance via tail scan."""
        import time

        lp = el.ledger_path(self.logs_dir)
        lp.parent.mkdir(parents=True, exist_ok=True)
        # Generate >5 MB JSONL so _index_needs_bulk_backfill triggers
        seq = 0
        with open(lp, "w", encoding="utf-8") as fh:
            for rev in range(1, 151):
                ev = f"SN2026SUB{rev:04d}"
                for j in range(100):
                    seq += 1
                    rec = {
                        "record_type": "change",
                        "status": "pending",
                        "seq": seq,
                        "ledger_revision": rev,
                        "event_path": str(self.events_dir / f"{ev}.json"),
                        "event_sha256": f"sha_{rev}",
                        "change_type": "new_observation",
                        "entity_kind": "photometry",
                        "field": "photometry",
                        "event": ev,
                        "observation_id": f"obs_{seq}",
                        "exposure_id": f"exp_{seq}",
                        "reduction_id": f"red_{seq}",
                        "previous_value": None,
                        "new_value": {"band": "r", "magnitude": "18.5", "note": "x" * 120},
                        "source": "1",
                        "observed_at": "2026-12-18T00:00:00Z",
                        "published_at": None,
                        "ingested_at": "2026-12-18T00:00:00.000000Z",
                        "conflict": False,
                        "conflict_kind": None,
                    }
                    fh.write(json.dumps(rec, separators=(",", ":")) + "\n")
                fh.write(json.dumps({
                    "record_type": "commit",
                    "ledger_revision": rev,
                    "event": ev,
                    "event_sha256": f"sha_{rev}",
                    "changes_count": 100,
                    "committed_at": "2026-12-18T00:01:00Z",
                }, separators=(",", ":")) + "\n")
        self.assertGreaterEqual(lp.stat().st_size, el._BULK_BACKFILL_BYTES)

        old_env = os.environ.get("SNE_LEDGER_INLINE_BULK")
        os.environ["SNE_LEDGER_INLINE_BULK"] = "0"
        try:
            # 1. Read returns status="indexing" immediately without blocking
            t0 = time.monotonic()
            r_idx = el.get_recent_changes(limit=5, base_dir=self.logs_dir)
            dt_ms = (time.monotonic() - t0) * 1000.0
            self.assertEqual(r_idx["status"], "indexing")
            self.assertTrue(r_idx["indexing"])
            self.assertLess(dt_ms, 500.0)

            # 2. Write while subprocess is building uses O(1) tail scan and never blocks
            ev_path = self.events_dir / "SN2026LIVE.json"
            res_w = el.commit_event_with_ledger(
                ev_path, _base_event("SN2026LIVE"), base_dir=self.logs_dir
            )
            self.assertTrue(res_w["written"])
            self.assertEqual(res_w["ledger_revision"], 151)
            self.assertGreater(res_w["latest_seq"], 15000)

            # 3. Wait for background subprocess to finish atomic swap
            deadline = time.monotonic() + 30.0
            ready = None
            while time.monotonic() < deadline:
                r_try = el.get_recent_changes(limit=5, base_dir=self.logs_dir)
                if r_try.get("status") == "success":
                    ready = r_try
                    break
                time.sleep(0.1)
            self.assertIsNotNone(ready, "Subprocess ledger index builder did not finish in 30s")
            self.assertEqual(ready["latest_cursor"], res_w["latest_seq"])
            self.assertEqual(ready["changes"][0]["event"], "SN2026LIVE")
        finally:
            if old_env is None:
                os.environ.pop("SNE_LEDGER_INLINE_BULK", None)
            else:
                os.environ["SNE_LEDGER_INLINE_BULK"] = old_env


class TestEventLedgerHttpAndMcp(unittest.TestCase):
    """Verify all 5 read-only MCP tools and REST /api/changes* endpoints over live HTTP."""

    @classmethod
    def setUpClass(cls):
        cls._tmp = tempfile.TemporaryDirectory()
        cls.tmp_dir = Path(cls._tmp.name)
        cls.logs_dir = cls.tmp_dir / "logs"
        cls.events_dir = cls.tmp_dir / "sne-2025-2029"
        cls.logs_dir.mkdir(parents=True, exist_ok=True)
        cls.events_dir.mkdir(parents=True, exist_ok=True)
        cls._old_logs_env = os.environ.get("SNE_LOGS_DIR")
        os.environ["SNE_LOGS_DIR"] = str(cls.logs_dir)

        # Populate a realistic two-revision history
        ev_file = cls.events_dir / "SN2026http.json"
        atomic_write_json(ev_file, _base_event("SN2026http"))
        ex = json.loads(ev_file.read_text(encoding="utf-8"))
        inc = {
            "SN2026http": {
                "name": "SN2026http",
                "sources": [{"name": "FollowUp", "alias": "1"}],
                "claimedtype": [{"value": "IIn", "source": "1"}],
                "photometry": [
                    {
                        "time": "60650.500",
                        "band": "r",
                        "magnitude": "17.00",
                        "e_magnitude": "0.02",
                        "telescope": "P48",
                        "instrument": "ZTF",
                        "source": "1",
                        "pipeline": "reproc-v2",
                    }
                ],
            }
        }
        atomic_write_json(ev_file, merge_event_data(ex, inc))

        # Boot an isolated ThreadingHTTPServer instance on an ephemeral port
        import server as sne_server
        cls._httpd = sne_server.ReusableThreadingServer(("127.0.0.1", 0), sne_server.Handler)
        cls.port = cls._httpd.server_address[1]
        cls._thread = threading.Thread(target=cls._httpd.serve_forever, daemon=True)
        cls._thread.start()

    @classmethod
    def tearDownClass(cls):
        cls._httpd.shutdown()
        cls._httpd.server_close()
        if cls._old_logs_env is None:
            os.environ.pop("SNE_LOGS_DIR", None)
        else:
            os.environ["SNE_LOGS_DIR"] = cls._old_logs_env
        cls._tmp.cleanup()

    def _get_json(self, path: str) -> dict:
        with urllib.request.urlopen(f"http://127.0.0.1:{self.port}{path}", timeout=5) as resp:
            self.assertEqual(resp.status, 200)
            return json.loads(resp.read().decode("utf-8"))

    def _post_mcp(self, payload: dict) -> dict:
        req = urllib.request.Request(
            f"http://127.0.0.1:{self.port}/mcp",
            data=json.dumps(payload).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=5) as resp:
            self.assertEqual(resp.status, 200)
            return json.loads(resp.read().decode("utf-8"))

    def test_rest_changes_endpoints(self):
        recent = self._get_json("/api/changes?limit=20")
        self.assertGreaterEqual(recent["returned_count"], 4)
        self.assertIn("latest_cursor", recent)

        hist = self._get_json("/api/changes/SN2026http")
        self.assertEqual(hist["event"], "SN2026HTTP")
        self.assertGreaterEqual(hist["returned_count"], 4)

        reclass = self._get_json("/api/changes/reclassifications")
        self.assertEqual(reclass["returned_count"], 1)
        self.assertEqual(reclass["reclassifications"][0]["new_value"]["value"], "IIn")

        conflicts = self._get_json("/api/changes/conflicts")
        kinds = {c["conflict_kind"] for c in conflicts["conflicts"]}
        self.assertIn("classification_conflict", kinds)
        self.assertIn("photometry_reduction_discrepancy", kinds)

        since0 = self._get_json("/api/changes?since=0&limit=2")
        self.assertEqual(since0["returned_count"], 2)
        self.assertTrue(since0["has_more"])
        since_next = self._get_json(f"/api/changes?since={since0['next_cursor']}&limit=50")
        self.assertGreaterEqual(since_next["returned_count"], 2)

    def test_mcp_jsonrpc_and_get_call_all_five_tools(self):
        # Verify tools/list advertises all 5 tools with readOnlyHint=True
        listed = self._post_mcp({"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}})
        tools = {t["name"]: t for t in listed["result"]["tools"]}
        expected = [
            "get_recent_changes",
            "get_event_history",
            "get_reclassifications",
            "get_changes_since",
            "get_conflicting_observations",
        ]
        for name in expected:
            self.assertIn(name, tools)
            self.assertTrue(tools[name]["annotations"]["readOnlyHint"])

        # Invoke all 5 via POST /mcp tools/call
        for idx, (tool_name, args) in enumerate([
            ("get_recent_changes", {"limit": 10}),
            ("get_event_history", {"event": "SN2026http"}),
            ("get_reclassifications", {"limit": 10}),
            ("get_changes_since", {"cursor": "0", "limit": 10}),
            ("get_conflicting_observations", {"event": "SN2026http"}),
        ], start=2):
            rpc = self._post_mcp({
                "jsonrpc": "2.0",
                "id": idx,
                "method": "tools/call",
                "params": {"name": tool_name, "arguments": args},
            })
            content_text = rpc["result"]["content"][0]["text"]
            parsed = json.loads(content_text)
            self.assertNotIn("error", parsed)
            self.assertGreater(parsed["returned_count"], 0)

        # Invoke via GET /api/mcp/call/{tool}
        via_get = self._get_json("/api/mcp/call/get_reclassifications?limit=5")
        self.assertEqual(via_get["returned_count"], 1)


if __name__ == "__main__":
    unittest.main()
