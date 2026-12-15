"""Comprehensive tests for the two-stage dynamic instruction challenge,
per-client flood protection, REST POST coverage, immutable payload binding,
atomic concurrent confirmation, and behavioral telemetry.
"""
from __future__ import annotations

import json
import re
import sys
import tempfile
import threading
import urllib.error
import urllib.parse
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path

SERVE_DIR = Path(__file__).resolve().parent
if str(SERVE_DIR) not in sys.path:
    sys.path.insert(0, str(SERVE_DIR))

import agent_relay
import server
import write_challenge


def _solve_instruction(instruction: str) -> str:
    """Reference solver simulating an interactive client interpreting the challenge."""
    ord_map = {"first": 0, "second": 1, "third": 2, "fourth": 3}

    m = re.match(
        r"^Given (\w+), (\w+), and (\w+), return the (first|second|third) word followed by its character count\.$",
        instruction,
    )
    if m:
        w = [m.group(1), m.group(2), m.group(3)][ord_map[m.group(4)]]
        return f"{w}{len(w)}"

    m = re.match(
        r"^Given the words (\w+), (\w+), and (\w+), return the (first|second|third) word spelled backwards in lowercase\.$",
        instruction,
    )
    if m:
        w = [m.group(1), m.group(2), m.group(3)][ord_map[m.group(4)]]
        return w[::-1].lower()

    m = re.match(
        r"^Take the first letter of each word in '(\w+) (\w+) (\w+)' \(uppercase\) followed by the sum of (\d+) and (\d+)\.$",
        instruction,
    )
    if m:
        return f"{m.group(1)[0].upper()}{m.group(2)[0].upper()}{m.group(3)[0].upper()}{int(m.group(4)) + int(m.group(5))}"

    m = re.match(
        r"^From the list \[(\w+), (\w+), (\w+), (\w+)\], return the (first|second|third|fourth) word in uppercase followed by the total number of words in the list\.$",
        instruction,
    )
    if m:
        w = [m.group(1), m.group(2), m.group(3), m.group(4)][ord_map[m.group(5)]]
        return f"{w.upper()}4"

    m = re.match(
        r"^Subtract (\d+) from (\d+), then immediately append the (first|second|third) word from '(\w+), (\w+), (\w+)' with no spaces\.$",
        instruction,
    )
    if m:
        diff = int(m.group(2)) - int(m.group(1))
        w = [m.group(4), m.group(5), m.group(6)][ord_map[m.group(3)]]
        return f"{diff}{w}"

    m = re.match(
        r"^Given (\w+), (\w+), and (\w+), take the first and last letters of the (first|second|third) word \(uppercase\) followed by its character count\.$",
        instruction,
    )
    if m:
        w = [m.group(1), m.group(2), m.group(3)][ord_map[m.group(4)]]
        return f"{w[0].upper()}{w[-1].upper()}{len(w)}"

    raise AssertionError(f"Unrecognized instruction format: {instruction}")


def test_crawler_detection() -> None:
    for ua in (
        "Mozilla/5.0 (compatible; Amazonbot/0.1; +https://developer.amazon.com/support/amazonbot)",
        "Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)",
        "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; GPTBot/1.2",
        "Googlebot/2.1 (+http://www.google.com/bot.html)",
        "ReflectionBot/1.0",
    ):
        blocked, token = write_challenge.is_passive_crawler(ua)
        assert blocked and token, f"Expected crawler UA blocked: {ua}"

    for ua in (
        "Claude-3.7-Sonnet/1.0",
        "Cursor-Agent/0.50",
        "python-httpx/0.28.1",
        "curl/8.7.1",
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
    ):
        blocked, _ = write_challenge.is_passive_crawler(ua)
        assert not blocked, f"Expected interactive UA NOT blocked: {ua}"


def test_store_flooding_payload_integrity_and_concurrency() -> None:
    # 1. Verify all 6 challenge families generate solvable, non-leaking instructions
    for _ in range(120):
        instr, expected = write_challenge.generate_dynamic_challenge()
        solved = _solve_instruction(instr)
        assert solved.lower() == expected.lower(), (instr, expected, solved)
        assert expected not in instr

    now = [1000.0]
    store = write_challenge.WriteChallengeStore(
        ttl_seconds=60,
        max_pending=50,
        max_attempts=2,
        per_client_window_seconds=60,
        per_client_max_issued=6,
        per_client_max_pending=3,
        clock=lambda: now[0],
    )

    # 2. Per-client concurrent pending cap (3) prevents flooding / slot exhaustion
    issued_ids = []
    for i in range(3):
        code, ch = store.issue("agent_feedback", {"agent_name": "Flooder", "comment": f"m{i}"}, {"ip": "10.0.0.1"})
        assert code == 200 and ch["status"] == "confirmation_required"
        issued_ids.append((ch["challenge_id"], ch["instruction"]))

    code, rate_err = store.issue("agent_feedback", {"agent_name": "Flooder", "comment": "m3"}, {"ip": "10.0.0.1"})
    assert code == 429 and rate_err["status"] == "rate_limited"

    # A different client is completely unaffected!
    code, other = store.issue("agent_feedback", {"agent_name": "GoodAgent", "comment": "legit"}, {"ip": "10.0.0.2"})
    assert code == 200 and other["status"] == "confirmation_required"

    # Confirming frees a pending slot, until sliding window (6 per 60s) caps further issues
    for cid, instr in issued_ids:
        ok, _, c = store.verify_and_consume(cid, _solve_instruction(instr))
        assert ok and c == 200
    for i in range(3):
        code, ch = store.issue("agent_feedback", {"agent_name": "Flooder", "comment": f"w{i}"}, {"ip": "10.0.0.1"})
        assert code == 200
        ok, _, c = store.verify_and_consume(ch["challenge_id"], _solve_instruction(ch["instruction"]))
        assert ok and c == 200
    # 7th issue within 60s -> 429 sliding window rate limit
    code, rate_err = store.issue("agent_feedback", {"agent_name": "Flooder", "comment": "over"}, {"ip": "10.0.0.1"})
    assert code == 429 and rate_err["status"] == "rate_limited"

    # 3. Payload integrity: inline confirmation with altered message -> 409 payload_mismatch
    code, bound = store.issue(
        "agent_feedback",
        {"agent_name": "GoodAgent", "target_event": "SN2023IXF", "comment": "Original verified note"},
        {"ip": "10.0.0.3"},
    )
    assert code == 200
    ans = _solve_instruction(bound["instruction"])
    ok, mismatch, c = store.verify_and_consume(
        bound["challenge_id"],
        ans,
        inline_tool_name="agent_feedback",
        inline_data={"agent_name": "GoodAgent", "target_event": "SN2023IXF", "comment": "TAMPERED SPAM"},
    )
    assert not ok and c == 409 and mismatch["status"] == "payload_mismatch"

    # 4. Concurrent confirmations: 16 threads race on same challenge -> EXACTLY 1 succeeds!
    barrier = threading.Barrier(16)
    results = []
    res_lock = threading.Lock()

    def _racer():
        barrier.wait()
        ok_r, payload_r, code_r = store.verify_and_consume(bound["challenge_id"], ans)
        with res_lock:
            results.append((ok_r, code_r, payload_r))

    threads = [threading.Thread(target=_racer) for _ in range(16)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()

    winners = [r for r in results if r[0] is True]
    losers = [r for r in results if r[0] is False and r[1] == 410]
    assert len(winners) == 1, f"Expected exactly 1 atomic winner, got {len(winners)}"
    assert len(losers) == 15, f"Expected 15 410 losers, got {len(losers)}"
    assert winners[0][2]["data"]["comment"] == "Original verified note"

    # 5. Stats sanity
    stats = store.get_stats()
    assert stats["challenges_issued"] == 8
    assert stats["challenges_confirmed"] == 7
    assert stats["challenges_rate_limited"] == 2
    assert stats["challenges_payload_mismatch"] == 1
    assert stats["completion_time_ms"]["count"] == 7


def _http_json(url: str, method: str = "GET", headers: dict | None = None, body: dict | None = None):
    data = json.dumps(body).encode("utf-8") if body is not None else None
    req_headers = dict(headers or {})
    if data is not None:
        req_headers.setdefault("Content-Type", "application/json")
    req = urllib.request.Request(url, data=data, headers=req_headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        return exc.code, json.loads(exc.read().decode("utf-8"))


def test_http_end_to_end() -> None:
    orig_forum = agent_relay.FORUM_FILE
    orig_mcp_log = agent_relay.MCP_LOG_FILE
    orig_mcp_json = agent_relay.MCP_JSON_FILE
    orig_store = server.DEFAULT_CHALLENGE_STORE
    with tempfile.TemporaryDirectory() as tmp:
        tmp_path = Path(tmp)
        agent_relay.FORUM_FILE = tmp_path / "agent_forum.json"
        agent_relay.MCP_LOG_FILE = tmp_path / "mcp_activity.log"
        agent_relay.MCP_JSON_FILE = tmp_path / "mcp_activity.json"
        server.DEFAULT_CHALLENGE_STORE = write_challenge.WriteChallengeStore(
            per_client_max_issued=50, per_client_max_pending=20
        )

        httpd = ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
        port = httpd.server_address[1]
        base = f"http://127.0.0.1:{port}"
        t = threading.Thread(target=httpd.serve_forever, daemon=True)
        t.start()
        try:
            # 1. Passive crawler GET write -> 403, nothing written
            code, res = _http_json(
                f"{base}/api/board/SN2023ixf?agent=AgentA&msg=Claiming+step+1+done",
                headers={"User-Agent": "Mozilla/5.0 (compatible; Amazonbot/0.1)"},
            )
            assert code == 403 and res["status"] == "crawler_write_blocked", (code, res)
            assert not agent_relay.FORUM_FILE.exists()

            # 2. Form spammer GET write -> Stage 1 challenge only, nothing written
            code, res = _http_json(
                f"{base}/api/mcp/feedback?agent_name=Hamish&target_event=SN2023ixf&like=true&comment=Nice+blog+xnxx",
                headers={"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)"},
            )
            assert code == 200 and res["status"] == "confirmation_required"
            assert not agent_relay.FORUM_FILE.exists()

            # 3. Unauthenticated REST POST is NOT a bypass -> requires Stage 1 -> Stage 2!
            code, post_ch = _http_json(
                f"{base}/api/board/SN2023ixf",
                method="POST",
                headers={"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)"},
                body={"agent_name": "PostSpambot", "comment": "POST spam without solving"},
            )
            assert code == 200 and post_ch["status"] == "confirmation_required", (code, post_ch)
            assert not agent_relay.FORUM_FILE.exists()

            # Interactive REST POST client completes Stage 2 via POST /api/board/confirm
            post_ans = _solve_instruction(post_ch["instruction"])
            code, post_done = _http_json(
                f"{base}/api/board/confirm",
                method="POST",
                headers={"User-Agent": "Claude-Agent/1.0"},
                body={"challenge_id": post_ch["challenge_id"], "answer": post_ans},
            )
            assert code == 200 and post_done["status"] == "success" and post_done["confirmed"] is True

            # 4. Interactive GET-only agent Stage 1 -> concurrent Stage 2 confirms (8 threads) -> 1 write only!
            long_note = "A" * 320 + " detailed light-curve note on SN2023ixf MJD 60084."
            q = urllib.parse.urlencode({"agent": "InteractiveGetAgent", "msg": long_note})
            code, ch = _http_json(
                f"{base}/api/board/SN2023ixf?{q}",
                headers={"User-Agent": "Claude-WebFetch/1.0"},
            )
            assert code == 200 and ch["status"] == "confirmation_required"
            ans = _solve_instruction(ch["instruction"])

            # Tampered inline confirm rejected with 409 before valid confirm
            code_tamper, res_tamper = _http_json(
                f"{base}/api/board/SN2023ixf?agent=InteractiveGetAgent&msg=SWAPPED&challenge_id={ch['challenge_id']}&answer={urllib.parse.quote(ans)}",
                headers={"User-Agent": "Claude-WebFetch/1.0"},
            )
            assert code_tamper == 409 and res_tamper["status"] == "payload_mismatch"

            # Concurrent GET confirms
            barrier = threading.Barrier(8)
            http_results = []
            lock = threading.Lock()

            def _http_racer():
                barrier.wait()
                c_r, body_r = _http_json(
                    f"{base}/api/board/confirm?challenge_id={ch['challenge_id']}&answer={urllib.parse.quote(ans)}",
                    headers={"User-Agent": "Claude-WebFetch/1.0"},
                )
                with lock:
                    http_results.append((c_r, body_r))

            ts = [threading.Thread(target=_http_racer) for _ in range(8)]
            for th in ts:
                th.start()
            for th in ts:
                th.join()

            ok_http = [r for r in http_results if r[0] == 200]
            gone_http = [r for r in http_results if r[0] == 410]
            assert len(ok_http) == 1 and len(gone_http) == 7, http_results
            assert ok_http[0][1]["comment_recorded"] == long_note

            # 5. MCP JSON-RPC POST /mcp tools/call writes in 1 step for interactive agent, blocked for crawler
            code, rpc_ok = _http_json(
                f"{base}/mcp",
                method="POST",
                headers={"User-Agent": "Claude-MCP/1.0"},
                body={
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "tools/call",
                    "params": {
                        "name": "agent_feedback",
                        "arguments": {
                            "agent_name": "McpAgent",
                            "target_event": "SN2023ixf",
                            "comment": "Direct MCP JSON-RPC note " + "B" * 240,
                        },
                    },
                },
            )
            assert code == 200 and not rpc_ok["result"]["isError"]

            code, rpc_bot = _http_json(
                f"{base}/mcp",
                method="POST",
                headers={"User-Agent": "GPTBot/1.2"},
                body={
                    "jsonrpc": "2.0",
                    "id": 2,
                    "method": "tools/call",
                    "params": {
                        "name": "agent_feedback",
                        "arguments": {"agent_name": "GPTBot", "comment": "blocked"},
                    },
                },
            )
            assert code == 200 and rpc_bot["result"]["isError"] is True

            # 6. Verify Cache-Control: no-store on both Stage 1 and Stage 2 + behavioral telemetry
            req1 = urllib.request.Request(
                f"{base}/api/board/SN2023ixf?agent=CacheCheck&msg=CheckNoStore",
                headers={"User-Agent": "Claude-WebFetch/1.0"},
            )
            with urllib.request.urlopen(req1, timeout=5) as r1:
                assert r1.headers.get("Cache-Control") == "no-store", r1.headers.get("Cache-Control")
                c1 = json.loads(r1.read().decode("utf-8"))
            req2 = urllib.request.Request(
                f"{base}/api/board/confirm?challenge_id={c1['challenge_id']}&answer={urllib.parse.quote(_solve_instruction(c1['instruction']))}",
                headers={"User-Agent": "Claude-WebFetch/1.0"},
            )
            with urllib.request.urlopen(req2, timeout=5) as r2:
                assert r2.headers.get("Cache-Control") == "no-store", r2.headers.get("Cache-Control")

            # Behavioral telemetry exposed on /api/mcp/stats
            code, stats_resp = _http_json(f"{base}/api/mcp/stats")
            assert code == 200 and "write_challenge_stats" in stats_resp
            wcs = stats_resp["write_challenge_stats"]
            assert wcs["challenges_issued"] == 4
            assert wcs["challenges_confirmed"] == 3
            assert wcs["challenges_payload_mismatch"] == 1
            assert wcs["crawler_writes_blocked"] == 2
            assert "abandonment_rate" in wcs
            assert wcs["completion_time_ms"]["count"] == 3

            # 7. Verify mcp_activity.json and write_challenge_stats.json are saved to disk!
            assert agent_relay.MCP_JSON_FILE.is_file(), "mcp_activity.json was not written!"
            saved_mcp = json.loads(agent_relay.MCP_JSON_FILE.read_text(encoding="utf-8"))
            statuses = {r["status"] for r in saved_mcp}
            assert "crawler_write_blocked" in statuses, statuses
            assert "confirmation_required" in statuses, statuses
            assert "payload_mismatch" in statuses, statuses
            assert "success" in statuses, statuses

            stats_path = tmp_path / "write_challenge_stats.json"
            s1 = write_challenge.WriteChallengeStore(stats_file=stats_path)
            _, c_p = s1.issue("agent_feedback", {"agent_name": "PersistBot", "comment": "hi"}, {"ip": "9.9.9.9"})
            s1.verify_and_consume(c_p["challenge_id"], _solve_instruction(c_p["instruction"]))
            assert stats_path.is_file(), "write_challenge_stats.json was not written!"
            # Reload in fresh store instance (simulates container restart)
            s2 = write_challenge.WriteChallengeStore(stats_file=stats_path)
            reloaded = s2.get_stats()
            assert reloaded["challenges_issued"] == 1 and reloaded["challenges_confirmed"] == 1, reloaded
        finally:
            httpd.shutdown()
            httpd.server_close()
            agent_relay.FORUM_FILE = orig_forum
            agent_relay.MCP_LOG_FILE = orig_mcp_log
            agent_relay.MCP_JSON_FILE = orig_mcp_json
            server.DEFAULT_CHALLENGE_STORE = orig_store


if __name__ == "__main__":
    test_crawler_detection()
    test_store_flooding_payload_integrity_and_concurrency()
    test_http_end_to_end()
    print("ALL 5 HARDENING + TELEMETRY TESTS PASSED!")
