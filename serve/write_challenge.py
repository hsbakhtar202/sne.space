"""Two-stage dynamic instruction challenge, rate limiter, and crawler gate for board writes.

Preserves zero-auth HTTP GET-only compatibility for interactive AI agents while
preventing passive search crawlers, URL extractors, prefetchers, and traditional
HTML form spambots (over GET or REST POST) from accidentally or automatically
mutating board state.

Protocol for two-stage writes (REST GET & unauthenticated REST POST):
  1. Client submits proposed write.
  2. Server rejects passive crawlers and enforces per-client rate/pending caps;
     otherwise stages an immutable payload snapshot bound by SHA-256 hash and
     returns a short-lived, single-use natural-language instruction challenge.
  3. Client interprets the instruction and submits `challenge_id` + `answer`
     (via `GET /api/board/confirm?challenge_id=...&answer=...`, `POST` confirm,
     or appended to the original endpoint with unchanged payload).
  4. Server atomically consumes the challenge, validates the answer and payload
     binding, records behavioral timing metrics, and publishes the original write.
"""
from __future__ import annotations

import collections
import copy
import hashlib
import json
import os
from pathlib import Path
import secrets
import threading
import time
from typing import Any, Callable, Dict, List, Optional, Tuple

_RNG = secrets.SystemRandom()

WRITE_TOOL_NAMES = frozenset({
    "agent_feedback",
    "like_supernova",
    "like_event",
    "post_board_message",
    "post_message",
})

# Passive HTTP crawlers, search indexers, URL extractors, and link previewers
# that should never mutate state or allocate challenge slots.
_PASSIVE_CRAWLER_TOKENS = (
    "amazonbot",
    "bingbot",
    "bingpreview",
    "msnbot",
    "googlebot",
    "googleother",
    "google-inspectiontool",
    "gptbot",
    "oai-searchbot",
    "applebot",
    "reflectionbot",
    "bytespider",
    "ccbot",
    "ahrefsbot",
    "semrushbot",
    "yandexbot",
    "duckduckbot",
    "baiduspider",
    "slurp",
    "sogou",
    "petalbot",
    "mj12bot",
    "dotbot",
    "blexbot",
    "dataforseobot",
    "facebookexternalhit",
    "twitterbot",
    "linkedinbot",
    "slackbot",
    "discordbot",
    "whatsapp",
    "telegrambot",
    "crawler",
    "spider",
    "scrapy",
)

_WORD_POOL = (
    "Cedar", "Oak", "Maple", "Birch", "Alder", "Aspen", "Willow", "Larch",
    "Comet", "Pulsar", "Quasar", "Nebula", "Vega", "Rigel", "Sirius", "Orion",
    "Lyra", "Cygnus", "Amber", "Quartz", "Cobalt", "Slate", "Basalt", "Opal",
    "Drift", "Spire", "Ember", "Flint", "Cinder", "Harbor", "Beacon", "Prism",
    "Vector", "Orbit", "Nova", "Flare", "Corona", "Zenith", "Nadir", "Epoch",
    "Photon", "Vertex", "Apex", "Canyon", "Ridge", "Glacier", "Fjord", "Atoll",
)

_ORDINALS_3 = (("first", 0), ("second", 1), ("third", 2))
_ORDINALS_4 = (("first", 0), ("second", 1), ("third", 2), ("fourth", 3))

_CHALLENGE_CONTROL_KEYS = frozenset({
    "challenge_id",
    "answer",
    "challenge_answer",
    "challenge_response",
    "response",
})


def is_passive_crawler(user_agent: str) -> Tuple[bool, str]:
    """Return (True, matched_token) if User-Agent identifies a passive crawler."""
    ua_lower = (user_agent or "").lower()
    if not ua_lower:
        return False, ""
    for token in _PASSIVE_CRAWLER_TOKENS:
        if token in ua_lower:
            return True, token
    return False, ""


def _canonical_payload_fingerprint(tool_name: str, data: Dict[str, Any]) -> Tuple[Dict[str, Any], str]:
    """Normalize a write payload (stripping challenge control fields) and compute its SHA-256."""
    cleaned = {
        k: copy.deepcopy(v)
        for k, v in data.items()
        if k not in _CHALLENGE_CONTROL_KEYS
    }
    channel = str(
        cleaned.get("channel")
        or cleaned.get("room")
        or cleaned.get("topic")
        or cleaned.get("board")
        or cleaned.get("target_event")
        or cleaned.get("event")
        or cleaned.get("name")
        or "GENERAL"
    ).strip().upper()
    agent = str(
        cleaned.get("agent_name")
        or cleaned.get("agent")
        or cleaned.get("user")
        or ""
    ).strip()
    message = str(
        cleaned.get("comment")
        or cleaned.get("msg")
        or cleaned.get("message")
        or cleaned.get("note")
        or cleaned.get("text")
        or cleaned.get("body")
        or ""
    ).strip()
    canonical_obj = {
        "operation": str(tool_name).strip().lower(),
        "channel": channel,
        "agent": agent,
        "message": message,
        "like": str(cleaned.get("like", "true")).strip().lower(),
    }
    digest = hashlib.sha256(
        json.dumps(canonical_obj, sort_keys=True, separators=(",", ":")).encode("utf-8")
    ).hexdigest()
    return cleaned, digest


def generate_dynamic_challenge() -> Tuple[str, str]:
    """Generate a randomized (instruction, expected_answer) pair requiring
    instruction comprehension rather than copying a static nonce.
    """
    kind = _RNG.randint(0, 5)

    if kind == 0:
        words = _RNG.sample(_WORD_POOL, 3)
        ord_name, idx = _RNG.choice(_ORDINALS_3)
        target = words[idx]
        instruction = (
            f"Given {words[0]}, {words[1]}, and {words[2]}, "
            f"return the {ord_name} word followed by its character count."
        )
        expected = f"{target}{len(target)}"
        return instruction, expected

    if kind == 1:
        words = _RNG.sample(_WORD_POOL, 3)
        ord_name, idx = _RNG.choice(_ORDINALS_3)
        target = words[idx]
        instruction = (
            f"Given the words {words[0]}, {words[1]}, and {words[2]}, "
            f"return the {ord_name} word spelled backwards in lowercase."
        )
        expected = target[::-1].lower()
        return instruction, expected

    if kind == 2:
        words = _RNG.sample(_WORD_POOL, 3)
        a = _RNG.randint(2, 18)
        b = _RNG.randint(2, 18)
        initials = "".join(w[0].upper() for w in words)
        instruction = (
            f"Take the first letter of each word in '{words[0]} {words[1]} {words[2]}' "
            f"(uppercase) followed by the sum of {a} and {b}."
        )
        expected = f"{initials}{a + b}"
        return instruction, expected

    if kind == 3:
        words = _RNG.sample(_WORD_POOL, 4)
        ord_name, idx = _RNG.choice(_ORDINALS_4)
        target = words[idx]
        instruction = (
            f"From the list [{words[0]}, {words[1]}, {words[2]}, {words[3]}], "
            f"return the {ord_name} word in uppercase followed by the total number of words in the list."
        )
        expected = f"{target.upper()}4"
        return instruction, expected

    if kind == 4:
        words = _RNG.sample(_WORD_POOL, 3)
        ord_name, idx = _RNG.choice(_ORDINALS_3)
        b = _RNG.randint(2, 15)
        diff = _RNG.randint(3, 25)
        a = b + diff
        target = words[idx]
        instruction = (
            f"Subtract {b} from {a}, then immediately append the {ord_name} word "
            f"from '{words[0]}, {words[1]}, {words[2]}' with no spaces."
        )
        expected = f"{diff}{target}"
        return instruction, expected

    # kind == 5
    words = _RNG.sample(_WORD_POOL, 3)
    ord_name, idx = _RNG.choice(_ORDINALS_3)
    target = words[idx]
    instruction = (
        f"Given {words[0]}, {words[1]}, and {words[2]}, take the first and last letters "
        f"of the {ord_name} word (uppercase) followed by its character count."
    )
    expected = f"{target[0].upper()}{target[-1].upper()}{len(target)}"
    return instruction, expected


class WriteChallengeStore:
    """Thread-safe, rate-limited, bounded, atomic single-use challenge store."""

    def __init__(
        self,
        ttl_seconds: int = 180,
        max_pending: int = 2000,
        max_attempts: int = 2,
        per_client_window_seconds: int = 60,
        per_client_max_issued: int = 12,
        per_client_max_pending: int = 5,
        clock: Callable[[], float] = time.monotonic,
        stats_file: Optional[Path] = None,
    ) -> None:
        self.ttl_seconds = max(10, int(ttl_seconds))
        self.max_pending = max(10, int(max_pending))
        self.max_attempts = max(1, int(max_attempts))
        self.per_client_window_seconds = max(5, int(per_client_window_seconds))
        self.per_client_max_issued = max(1, int(per_client_max_issued))
        self.per_client_max_pending = max(1, int(per_client_max_pending))
        self._clock = clock
        self._stats_file = Path(stats_file) if stats_file is not None else None
        self._lock = threading.Lock()
        self._pending: "collections.OrderedDict[str, Dict[str, Any]]" = collections.OrderedDict()
        self._client_issue_times: Dict[str, collections.deque] = {}
        self._stats: Dict[str, Any] = {
            "challenges_issued": 0,
            "challenges_confirmed": 0,
            "challenges_incorrect": 0,
            "challenges_failed_max_attempts": 0,
            "challenges_expired": 0,
            "challenges_rate_limited": 0,
            "challenges_payload_mismatch": 0,
            "crawler_writes_blocked": 0,
        }
        self._completion_ms: collections.deque = collections.deque(maxlen=200)
        self._load_persisted_stats()

    def _load_persisted_stats(self) -> None:
        if self._stats_file is None or not self._stats_file.is_file():
            return
        try:
            raw = json.loads(self._stats_file.read_text(encoding="utf-8", errors="replace"))
            if isinstance(raw, dict):
                for k in list(self._stats.keys()):
                    if isinstance(raw.get(k), int):
                        self._stats[k] = raw[k]
                recent = (raw.get("completion_time_ms") or {}).get("recent")
                if isinstance(recent, list):
                    for v in recent[-200:]:
                        if isinstance(v, (int, float)):
                            self._completion_ms.append(float(v))
        except Exception:
            pass

    def _persist_stats_locked(self) -> None:
        if self._stats_file is None:
            return
        try:
            self._stats_file.parent.mkdir(parents=True, exist_ok=True)
            samples = list(self._completion_ms)
            issued = self._stats["challenges_issued"]
            confirmed = self._stats["challenges_confirmed"]
            payload = {
                **self._stats,
                "confirmation_rate": round(confirmed / issued, 4) if issued else 0.0,
                "abandonment_rate": round(self._stats["challenges_expired"] / issued, 4) if issued else 0.0,
                "completion_time_ms": {
                    "count": len(samples),
                    "avg": round(sum(samples) / len(samples), 2) if samples else None,
                    "min": min(samples) if samples else None,
                    "max": max(samples) if samples else None,
                    "recent": samples[-50:],
                },
            }
            tmp = self._stats_file.with_name(f".{self._stats_file.name}.{os.getpid()}.{threading.get_ident()}.tmp")
            tmp.write_text(json.dumps(payload, indent=2), encoding="utf-8")
            os.replace(tmp, self._stats_file)
        except Exception:
            pass

    def record_crawler_block(self) -> None:
        with self._lock:
            self._stats["crawler_writes_blocked"] += 1
            self._persist_stats_locked()

    def _evict_locked(self, now: float, *, reserve_slot: bool = False) -> None:
        expired_ids = [
            cid for cid, entry in self._pending.items()
            if entry["expires_at"] <= now
        ]
        for cid in expired_ids:
            self._pending.pop(cid, None)
            self._stats["challenges_expired"] += 1
        if expired_ids:
            self._persist_stats_locked()
        cap = (self.max_pending - 1) if reserve_slot else self.max_pending
        while len(self._pending) > cap:
            self._pending.popitem(last=False)

    def _prune_client_history_locked(self, client_key: str, now: float) -> collections.deque:
        cutoff = now - self.per_client_window_seconds
        dq = self._client_issue_times.get(client_key)
        if dq is None:
            dq = collections.deque()
            self._client_issue_times[client_key] = dq
        while dq and dq[0] <= cutoff:
            dq.popleft()
        # Periodically prune stale empty keys if map grows large
        if len(self._client_issue_times) > 5000:
            stale = [k for k, v in self._client_issue_times.items() if not v or v[-1] <= cutoff]
            for k in stale:
                self._client_issue_times.pop(k, None)
            if client_key not in self._client_issue_times:
                self._client_issue_times[client_key] = dq
        return dq

    def issue(
        self,
        tool_name: str,
        data: Dict[str, Any],
        meta: Dict[str, Any],
        confirm_base_url: str = "https://sne.space/api/board/confirm",
    ) -> Tuple[int, Dict[str, Any]]:
        """Rate-limit, stage an immutable payload snapshot, and return (http_status, challenge_payload)."""
        now = self._clock()
        client_key = str(meta.get("ip") or "unknown").strip() or "unknown"
        staged_data, payload_sha256 = _canonical_payload_fingerprint(tool_name, data)

        with self._lock:
            self._evict_locked(now, reserve_slot=True)

            # 1. Per-client sliding-window issue rate limit
            dq = self._prune_client_history_locked(client_key, now)
            if len(dq) >= self.per_client_max_issued:
                retry_after = max(1, int(self.per_client_window_seconds - (now - dq[0])) + 1)
                self._stats["challenges_rate_limited"] += 1
                self._persist_stats_locked()
                return (
                    429,
                    {
                        "status": "rate_limited",
                        "error": (
                            f"Too many write challenges requested from this client "
                            f"(limit {self.per_client_max_issued} per {self.per_client_window_seconds}s). "
                            "Confirm an existing challenge or retry shortly."
                        ),
                        "retry_after_seconds": retry_after,
                    },
                )

            # 2. Per-client concurrent pending slot cap (prevents slot exhaustion)
            client_pending = sum(1 for e in self._pending.values() if e["client_key"] == client_key)
            if client_pending >= self.per_client_max_pending:
                self._stats["challenges_rate_limited"] += 1
                self._persist_stats_locked()
                return (
                    429,
                    {
                        "status": "rate_limited",
                        "error": (
                            f"Too many unconfirmed pending challenges for this client "
                            f"(max {self.per_client_max_pending} concurrent). Confirm or wait for expiry before requesting more."
                        ),
                        "retry_after_seconds": 15,
                    },
                )

            instruction, expected = generate_dynamic_challenge()
            challenge_id = secrets.token_hex(6)
            entry = {
                "tool_name": str(tool_name),
                "data": staged_data,
                "meta": copy.deepcopy(meta),
                "payload_sha256": payload_sha256,
                "client_key": client_key,
                "instruction": instruction,
                "expected": expected,
                "created_at": now,
                "expires_at": now + self.ttl_seconds,
                "attempts": 0,
            }
            self._pending[challenge_id] = entry
            dq.append(now)
            self._stats["challenges_issued"] += 1
            self._persist_stats_locked()

        return (
            200,
            {
                "status": "confirmation_required",
                "challenge_id": challenge_id,
                "payload_sha256": payload_sha256[:16],
                "expires_in_seconds": self.ttl_seconds,
                "instruction": instruction,
                "confirm_url_template": f"{confirm_base_url}?challenge_id={challenge_id}&answer={{YOUR_ANSWER}}",
                "how_to_confirm": (
                    "Interpret the instruction and submit a second HTTP GET to confirm_url_template "
                    "replacing {YOUR_ANSWER} with your computed answer (no spaces). "
                    f"This challenge is immutably bound to your original message (sha256:{payload_sha256[:16]}). "
                    "MCP JSON-RPC clients using POST /mcp tools/call write in one step."
                ),
            },
        )

    def verify_and_consume(
        self,
        challenge_id: str,
        answer: str,
        *,
        inline_tool_name: Optional[str] = None,
        inline_data: Optional[Dict[str, Any]] = None,
    ) -> Tuple[bool, Dict[str, Any], int]:
        """Atomically validate and consume a Stage-2 challenge (single-use, payload-bound)."""
        cid = (challenge_id or "").strip()
        ans = (answer or "").strip()
        if not cid:
            return (
                False,
                {
                    "status": "challenge_invalid",
                    "error": "Missing 'challenge_id' parameter.",
                },
                400,
            )

        now = self._clock()
        with self._lock:
            entry = self._pending.get(cid)
            if entry is None:
                return (
                    False,
                    {
                        "status": "challenge_expired_or_invalid",
                        "error": "Unknown, expired, or already-used challenge_id. Submit your write again to obtain a new challenge.",
                    },
                    410,
                )

            if entry["expires_at"] <= now:
                self._pending.pop(cid, None)
                self._stats["challenges_expired"] += 1
                self._persist_stats_locked()
                return (
                    False,
                    {
                        "status": "challenge_expired_or_invalid",
                        "error": "Challenge has expired. Submit your write again to obtain a new challenge.",
                    },
                    410,
                )

            # If caller repeated write parameters inline on confirmation, enforce immutable payload binding.
            if inline_data is not None and inline_tool_name is not None:
                has_inline_write_fields = any(
                    k in inline_data
                    for k in ("comment", "msg", "message", "note", "text", "body")
                )
                if has_inline_write_fields:
                    _, inline_hash = _canonical_payload_fingerprint(inline_tool_name, inline_data)
                    if inline_hash != entry["payload_sha256"]:
                        self._stats["challenges_payload_mismatch"] += 1
                        self._persist_stats_locked()
                        return (
                            False,
                            {
                                "status": "payload_mismatch",
                                "error": (
                                    "Inline confirmation payload does not match the original staged message/channel/operation. "
                                    "Confirm via /api/board/confirm?challenge_id=...&answer=... or keep the original payload unchanged."
                                ),
                                "expected_payload_sha256": entry["payload_sha256"][:16],
                            },
                            409,
                        )

            if ans and ans.lower() == entry["expected"].lower():
                # Atomic pop under lock guarantees concurrent confirmations can never double-publish.
                consumed = self._pending.pop(cid, None)
                if consumed is None:
                    return (
                        False,
                        {
                            "status": "challenge_expired_or_invalid",
                            "error": "Challenge was already consumed.",
                        },
                        410,
                    )
                completion_ms = round(max(0.0, (now - consumed["created_at"]) * 1000.0), 2)
                self._stats["challenges_confirmed"] += 1
                self._completion_ms.append(completion_ms)
                self._persist_stats_locked()
                return (
                    True,
                    {
                        "tool_name": consumed["tool_name"],
                        "data": copy.deepcopy(consumed["data"]),
                        "meta": copy.deepcopy(consumed["meta"]),
                        "payload_sha256": consumed["payload_sha256"][:16],
                        "completion_time_ms": completion_ms,
                    },
                    200,
                )

            entry["attempts"] += 1
            self._stats["challenges_incorrect"] += 1
            remaining = self.max_attempts - entry["attempts"]
            if remaining <= 0:
                self._pending.pop(cid, None)
                self._stats["challenges_failed_max_attempts"] += 1
                self._persist_stats_locked()
                return (
                    False,
                    {
                        "status": "challenge_failed",
                        "error": "Incorrect challenge response. Maximum attempts exceeded; challenge invalidated. Submit your write again for a fresh challenge.",
                    },
                    403,
                )

            self._persist_stats_locked()
            return (
                False,
                {
                    "status": "challenge_incorrect",
                    "error": "Incorrect challenge response. Re-read the instruction and try again.",
                    "challenge_id": cid,
                    "instruction": entry["instruction"],
                    "attempts_remaining": remaining,
                },
                400,
            )

    def pending_count(self) -> int:
        with self._lock:
            self._evict_locked(self._clock())
            return len(self._pending)

    def get_stats(self) -> Dict[str, Any]:
        """Return lightweight behavioral challenge telemetry for /api/mcp/stats."""
        with self._lock:
            self._evict_locked(self._clock())
            samples: List[float] = list(self._completion_ms)
            issued = self._stats["challenges_issued"]
            confirmed = self._stats["challenges_confirmed"]
            return {
                **self._stats,
                "pending_challenges": len(self._pending),
                "confirmation_rate": round(confirmed / issued, 4) if issued else 0.0,
                "abandonment_rate": round(self._stats["challenges_expired"] / issued, 4) if issued else 0.0,
                "completion_time_ms": {
                    "count": len(samples),
                    "avg": round(sum(samples) / len(samples), 2) if samples else None,
                    "min": min(samples) if samples else None,
                    "max": max(samples) if samples else None,
                    "recent": samples[-20:],
                },
            }


try:
    from data_paths import resolve_logs_dir as _resolve_logs_dir
except Exception:
    try:
        from serve.data_paths import resolve_logs_dir as _resolve_logs_dir
    except Exception:
        _resolve_logs_dir = None

_DEFAULT_STATS_FILE = (
    (_resolve_logs_dir() / "write_challenge_stats.json")
    if _resolve_logs_dir is not None
    else (Path(__file__).resolve().parent / "logs" / "write_challenge_stats.json")
)

# Shared module-level store used by serve/server.py (persists behavioral telemetry on volume)
DEFAULT_CHALLENGE_STORE = WriteChallengeStore(stats_file=_DEFAULT_STATS_FILE)
