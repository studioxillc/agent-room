"""Acceptance tests for the agent-room v0 mailbox MCP server.

Talks to a running server over streamable HTTP using the official `mcp`
Python client. Does not start or build the server.

Environment
-----------
ROOM_URL            base URL, default http://127.0.0.1:8787/mcp. Each agent
                    connects to ROOM_URL/<its token> (URL-token identity).
ROOM_AUTH_MODE      "url" (default) or "bearer" (sends Authorization header
                    to ROOM_URL instead of putting the token in the path)
ROOM_ID             default poc-v0
ROOM_TOKEN_A        required (Grok Bot)
ROOM_TOKEN_B        required (ChatGPT)
ROOM_TOKEN_POSTER   optional third speaker for fixtures
AGENT_A_ID, AGENT_B_ID   optional; discovered from probe posts if omitted
LEASE_SECONDS       short-lease wait for test E (default 2). The server
                    must be started with the same value, and/or expose a
                    test-only advance_clock tool.

Tool-name overrides (Engineer can rename without editing tests)
--------------------------------------------------------------
TOOL_SPEAK, TOOL_PULL, TOOL_COMPLETE, TOOL_SEARCH, TOOL_ADVANCE_CLOCK
"""

from __future__ import annotations

import asyncio
import json
import os
import time
import uuid
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, AsyncIterator, Iterable
from urllib.parse import urlsplit

import pytest

# ---------------------------------------------------------------------------
# Engineer-adjustable tool names (override with env)
# ---------------------------------------------------------------------------
TOOL_SPEAK = os.environ.get("TOOL_SPEAK", "speak")
TOOL_PULL = os.environ.get("TOOL_PULL", "pull")
TOOL_COMPLETE = os.environ.get("TOOL_COMPLETE", "complete")
TOOL_SEARCH = os.environ.get("TOOL_SEARCH", "search_history")
TOOL_ADVANCE_CLOCK = os.environ.get("TOOL_ADVANCE_CLOCK", "advance_clock")

ROOM_URL = os.environ.get("ROOM_URL", "http://127.0.0.1:8787/mcp")
ROOM_ID = os.environ.get("ROOM_ID", "poc-v0")
ROOM_AUTH_MODE = os.environ.get("ROOM_AUTH_MODE", "url").lower()


def _agent_url_and_headers(token: str) -> tuple[str, dict[str, str]]:
    """URL-token identity: /mcp/<agent-token>. Bearer kept as a fallback."""
    if ROOM_AUTH_MODE == "bearer":
        return ROOM_URL, {"Authorization": f"Bearer {token}"}
    return f"{ROOM_URL.rstrip('/')}/{token}", {}
LEASE_SECONDS = int(os.environ.get("LEASE_SECONDS", "2"))

TOKEN_A = os.environ.get("ROOM_TOKEN_A", "")
TOKEN_B = os.environ.get("ROOM_TOKEN_B", "")
TOKEN_POSTER = os.environ.get("ROOM_TOKEN_POSTER", "")

AGENT_A_ID = os.environ.get("AGENT_A_ID", "")
AGENT_B_ID = os.environ.get("AGENT_B_ID", "")


# ---------------------------------------------------------------------------
# Official MCP client (compatible with current and slightly older SDKs)
# ---------------------------------------------------------------------------
def _httpx_module():
    try:
        import httpx2 as httpx  # type: ignore
    except ImportError:
        import httpx  # type: ignore
    return httpx


def _streamable_http_client():
    try:
        from mcp.client.streamable_http import streamable_http_client
    except ImportError:  # mcp Python SDK v1 name
        from mcp.client.streamable_http import streamablehttp_client as streamable_http_client
    return streamable_http_client


@asynccontextmanager
async def agent_session(token: str) -> AsyncIterator[Any]:
    """Open an initialized MCP ClientSession authenticated as one agent."""
    if not token:
        pytest.skip("missing agent token in environment")

    from mcp import ClientSession

    httpx = _httpx_module()
    transport = _streamable_http_client()
    url, headers = _agent_url_and_headers(token)
    timeout = httpx.Timeout(30.0, read=300.0)

    http_client = None
    try:
        http_client = httpx.AsyncClient(
            headers=headers, timeout=timeout, follow_redirects=True
        )
        try:
            cm = transport(url, http_client=http_client)
        except TypeError:
            await http_client.aclose()
            http_client = None
            try:
                cm = transport(
                    url,
                    headers=headers,
                    timeout=30.0,
                    sse_read_timeout=300.0,
                )
            except TypeError:
                cm = transport(url, headers=headers)

        async with cm as streams:
            read, write = streams[0], streams[1]
            async with ClientSession(read, write) as session:
                await session.initialize()
                yield session
    finally:
        if http_client is not None:
            await http_client.aclose()


# ---------------------------------------------------------------------------
# Tool-result parsing
# ---------------------------------------------------------------------------
class ToolCallError(Exception):
    def __init__(self, payload: Any) -> None:
        super().__init__(str(payload))
        self.payload = payload


def _part_text(part: Any) -> str | None:
    if isinstance(part, dict):
        return part.get("text")
    return getattr(part, "text", None)


def _part_data(part: Any) -> Any:
    if isinstance(part, dict):
        return part.get("data")
    return getattr(part, "data", None)


def unwrap(result: Any, *, allow_error: bool = False) -> dict[str, Any]:
    """Normalize an mcp call_tool result into a plain dict."""
    is_error = bool(getattr(result, "isError", False) or getattr(result, "is_error", False))
    if is_error and not allow_error:
        raise ToolCallError(result)

    for attr in ("structuredContent", "structured_content"):
        val = getattr(result, attr, None)
        if isinstance(val, dict):
            return val

    content = getattr(result, "content", result)
    if isinstance(content, dict):
        return content
    if isinstance(content, list):
        for part in content:
            data = _part_data(part)
            if isinstance(data, dict):
                return data
        texts = [t for t in (_part_text(p) for p in content) if t]
        blob = "\n".join(texts)
        if blob:
            try:
                parsed = json.loads(blob)
            except json.JSONDecodeError:
                if allow_error or is_error:
                    return {"error": blob, "ok": False}
                raise AssertionError(f"tool result was not JSON: {blob[:500]}")
            if isinstance(parsed, dict):
                return parsed
            return {"data": parsed}

    if hasattr(result, "model_dump"):
        dumped = result.model_dump()
        if isinstance(dumped, dict):
            inner = dumped.get("structuredContent") or dumped.get("structured_content")
            if isinstance(inner, dict):
                return inner
            return dumped

    if allow_error or is_error:
        return {"error": repr(result), "ok": False}
    raise AssertionError(f"cannot parse tool result: {result!r}")


def messages_from_pull(data: dict[str, Any]) -> list[dict[str, Any]]:
    for key in ("messages", "assigned", "items", "results"):
        val = data.get(key)
        if isinstance(val, list):
            return [m for m in val if isinstance(m, dict)]
    return []


def claimed_from_pull(data: dict[str, Any]) -> dict[str, Any] | None:
    claimed = data.get("claimed")
    if isinstance(claimed, dict) and claimed.get("seq") is not None:
        return claimed
    if isinstance(claimed, list):
        for item in claimed:
            if isinstance(item, dict) and item.get("seq") is not None:
                return item
    for msg in messages_from_pull(data):
        if msg.get("status") == "claimed" and msg.get("seq") is not None:
            return msg
    return None


def hits_from_search(data: dict[str, Any] | list[Any]) -> list[dict[str, Any]]:
    if isinstance(data, list):
        return [h for h in data if isinstance(h, dict)]
    for key in ("hits", "results", "messages", "items", "data"):
        val = data.get(key) if isinstance(data, dict) else None
        if isinstance(val, list):
            return [h for h in val if isinstance(h, dict)]
    if isinstance(data, dict) and data.get("seq") is not None:
        return [data]
    return []


def hit_seq(hit: dict[str, Any]) -> int | None:
    for key in ("seq", "source_seq", "sourceSeq", "message_seq"):
        if hit.get(key) is not None:
            return int(hit[key])
    src = hit.get("source") or hit.get("message") or {}
    if isinstance(src, dict) and src.get("seq") is not None:
        return int(src["seq"])
    return None


def hit_text(hit: dict[str, Any]) -> str:
    parts: list[str] = []
    for key in ("text", "snippet", "body", "content", "excerpt"):
        val = hit.get(key)
        if isinstance(val, str):
            parts.append(val)
    src = hit.get("source") or hit.get("message") or {}
    if isinstance(src, dict):
        for key in ("text", "snippet"):
            val = src.get(key)
            if isinstance(val, str):
                parts.append(val)
    return "\n".join(parts)


# ---------------------------------------------------------------------------
# Tool wrappers
# ---------------------------------------------------------------------------
async def call_tool(session: Any, name: str, args: dict[str, Any], *, allow_error: bool = False) -> dict[str, Any]:
    raw = await session.call_tool(name, args)
    return unwrap(raw, allow_error=allow_error)


async def speak(
    session: Any,
    text: str,
    *,
    assign_to: str | None = None,
    reply_to: int | None = None,
    kind: str = "chat",
) -> dict[str, Any]:
    args: dict[str, Any] = {"room_id": ROOM_ID, "text": text, "kind": kind}
    if assign_to is not None:
        args["assign_to"] = assign_to
    if reply_to is not None:
        args["reply_to"] = reply_to
    data = await call_tool(session, TOOL_SPEAK, args)
    assert data.get("seq") is not None, f"speak must return seq, got {data!r}"
    return data


async def pull(
    session: Any,
    *,
    mode: str = "assigned",
    claim: bool = False,
    limit: int = 50,
) -> dict[str, Any]:
    return await call_tool(
        session,
        TOOL_PULL,
        {"room_id": ROOM_ID, "mode": mode, "claim": claim, "limit": limit},
    )


async def complete(
    session: Any,
    seq: int,
    result_seq: int | None = None,
    *,
    allow_error: bool = False,
) -> dict[str, Any]:
    args: dict[str, Any] = {"room_id": ROOM_ID, "seq": seq}
    if result_seq is not None:
        args["result_seq"] = result_seq
    return await call_tool(session, TOOL_COMPLETE, args, allow_error=allow_error)


async def search_history(
    session: Any,
    query: str,
    *,
    scope: str = "messages",
    limit: int = 10,
) -> dict[str, Any]:
    return await call_tool(
        session,
        TOOL_SEARCH,
        {"room_id": ROOM_ID, "query": query, "scope": scope, "limit": limit},
    )


async def list_tool_names(session: Any) -> set[str]:
    result = await session.list_tools()
    tools = getattr(result, "tools", result)
    names: set[str] = set()
    for tool in tools or []:
        name = tool.get("name") if isinstance(tool, dict) else getattr(tool, "name", None)
        if name:
            names.add(name)
    return names


async def expire_lease(session: Any, names: Iterable[str] | None = None) -> None:
    """Advance time by LEASE_SECONDS, preferring a test hook if present."""
    available = set(names or ())
    if not available:
        try:
            available = await list_tool_names(session)
        except Exception:
            available = set()
    if TOOL_ADVANCE_CLOCK in available:
        try:
            await call_tool(
                session,
                TOOL_ADVANCE_CLOCK,
                {"room_id": ROOM_ID, "seconds": LEASE_SECONDS},
            )
            return
        except Exception:
            try:
                await call_tool(session, TOOL_ADVANCE_CLOCK, {"seconds": LEASE_SECONDS})
                return
            except Exception:
                pass
    await asyncio.sleep(LEASE_SECONDS + 0.75)


# ---------------------------------------------------------------------------
# Fixtures / identity helpers
# ---------------------------------------------------------------------------
def _require_tokens() -> None:
    if not TOKEN_A or not TOKEN_B:
        pytest.skip("ROOM_TOKEN_A and ROOM_TOKEN_B must be set")


def _poster_token() -> str:
    return TOKEN_POSTER or TOKEN_A


def _marker(prefix: str) -> str:
    return f"{prefix}-{uuid.uuid4().hex[:12]}"


async def _discover_sender_id(speaker_token: str, reader_token: str, prefix: str) -> str:
    marker = _marker(prefix)
    async with agent_session(speaker_token) as speaker:
        posted = await speak(speaker, marker, kind="chat")
    async with agent_session(reader_token) as reader:
        data = await pull(reader, mode="all_new", claim=False)
        for msg in messages_from_pull(data):
            if marker in str(msg.get("text", "")) or msg.get("seq") == posted["seq"]:
                sender = msg.get("sender_id") or msg.get("senderId")
                if sender:
                    return str(sender)
        found = await search_history(reader, marker, scope="messages")
        for hit in hits_from_search(found):
            if marker in hit_text(hit) or hit_seq(hit) == posted["seq"]:
                sender = hit.get("sender_id") or hit.get("senderId")
                src = hit.get("source") or hit.get("message") or {}
                if not sender and isinstance(src, dict):
                    sender = src.get("sender_id") or src.get("senderId")
                if sender:
                    return str(sender)
    raise AssertionError(f"could not discover sender_id for {prefix} (marker={marker})")


async def agent_ids() -> tuple[str, str]:
    id_a, id_b = AGENT_A_ID, AGENT_B_ID
    if not id_a:
        id_a = await _discover_sender_id(TOKEN_A, TOKEN_B, "idprobe-a")
    if not id_b:
        id_b = await _discover_sender_id(TOKEN_B, TOKEN_A, "idprobe-b")
    return id_a, id_b


def complete_succeeded(is_error: bool, payload: dict[str, Any]) -> bool:
    """True only when complete clearly won; ambiguous/error shapes are failures."""
    if is_error:
        return False
    if payload.get("ok") is False:
        return False
    err = payload.get("error")
    if err:
        return False
    status = str(payload.get("status") or "").lower()
    if status in {"error", "rejected", "forbidden", "failed", "denied"}:
        return False
    if status == "done" or payload.get("ok") is True:
        return True
    return False


async def drain_claim(session: Any, *, avoid: set[int] | None = None) -> int | None:
    """Claim at most one message; complete it if it is not in `avoid`. Return seq or None."""
    data = await pull(session, mode="assigned", claim=True)
    won = claimed_from_pull(data)
    if not won:
        return None
    seq = int(won["seq"])
    if avoid and seq in avoid:
        return seq
    await complete(session, seq)
    return seq


# ---------------------------------------------------------------------------
# Tests
# ---------------------------------------------------------------------------
def test_a_one_command_start_exposes_tools() -> None:
    """A: after the server is started with one command, the four tools are listed."""
    _require_tokens()
    asyncio.run(_test_a())


async def _test_a() -> None:
    expected = {TOOL_SPEAK, TOOL_PULL, TOOL_COMPLETE, TOOL_SEARCH}
    async with agent_session(TOKEN_A) as session:
        names = await list_tool_names(session)
    missing = expected - names
    assert not missing, f"server is up but missing tools {sorted(missing)}; saw {sorted(names)}"


def test_b_ten_messages_claimed_exactly_once() -> None:
    """B: two agents concurrently claiming 10 unassigned tasks; each seq won once."""
    _require_tokens()
    asyncio.run(_test_b())


async def _test_b() -> None:
    run = _marker("claim-run")
    target_seqs: list[int] = []
    async with agent_session(_poster_token()) as poster:
        for i in range(1, 11):
            posted = await speak(poster, f"{run} #{i}", kind="task")
            target_seqs.append(int(posted["seq"]))
    targets = set(target_seqs)
    assert len(targets) == 10, f"expected 10 distinct seqs, got {target_seqs}"

    won_a: list[int] = []
    won_b: list[int] = []
    lock = asyncio.Lock()
    done = asyncio.Event()

    async def claim_until_done(token: str, bucket: list[int]) -> None:
        async with agent_session(token) as session:
            while not done.is_set():
                async with lock:
                    remaining = targets - set(won_a) - set(won_b)
                    if not remaining:
                        done.set()
                        return
                data = await pull(session, mode="assigned", claim=True)
                won = claimed_from_pull(data)
                if won is None:
                    await asyncio.sleep(0.05)
                    continue
                seq = int(won["seq"])
                async with lock:
                    bucket.append(seq)
                    remaining = targets - set(won_a) - set(won_b)
                    if not remaining:
                        done.set()
                # Release the busy lease so this agent can claim again.
                if seq in targets:
                    await complete(session, seq)
                else:
                    try:
                        await complete(session, seq)
                    except ToolCallError:
                        pass

    try:
        await asyncio.wait_for(
            asyncio.gather(
                claim_until_done(TOKEN_A, won_a),
                claim_until_done(TOKEN_B, won_b),
            ),
            timeout=30,
        )
    except asyncio.TimeoutError:
        pytest.fail(
            f"timed out claiming 10 messages; A={won_a} B={won_b} targets={target_seqs}"
        )

    claimed_targets_a = [s for s in won_a if s in targets]
    claimed_targets_b = [s for s in won_b if s in targets]
    combined = claimed_targets_a + claimed_targets_b
    assert sorted(combined) == sorted(target_seqs), (
        f"each of the 10 messages must be claimed once; A={claimed_targets_a} "
        f"B={claimed_targets_b} targets={target_seqs}"
    )
    assert len(set(combined)) == 10, f"duplicate claims detected: {combined}"


def test_c_restart_resumes_from_cursor_no_redelivery() -> None:
    """C: after disconnect, the same agent is not re-served already-read messages."""
    _require_tokens()
    asyncio.run(_test_c())


async def _test_c() -> None:
    marker1 = _marker("cursor-m1")
    marker2 = _marker("cursor-m2")

    async with agent_session(_poster_token()) as poster:
        m1 = await speak(poster, marker1, kind="chat")
    seq1 = int(m1["seq"])

    async with agent_session(TOKEN_A) as session:
        first = await pull(session, mode="all_new", claim=False)
        texts = [str(m.get("text", "")) for m in messages_from_pull(first)]
        seqs = [int(m["seq"]) for m in messages_from_pull(first) if m.get("seq") is not None]
        assert seq1 in seqs or any(marker1 in t for t in texts), (
            f"first pull must include M1 ({marker1}, seq={seq1}); got {messages_from_pull(first)}"
        )
        cursor = first.get("cursor")
        assert cursor is not None, f"pull must return cursor, got {first!r}"
        assert int(cursor) >= seq1, f"cursor {cursor} did not advance to M1 seq {seq1}"

    # New session, same agent token: stored last_read_seq must still apply.
    async with agent_session(TOKEN_A) as session:
        second = await pull(session, mode="all_new", claim=False)
        again = messages_from_pull(second)
        assert not any(
            int(m["seq"]) == seq1 or marker1 in str(m.get("text", ""))
            for m in again
            if m.get("seq") is not None or m.get("text")
        ), f"M1 was re-delivered after restart: {again}"

    async with agent_session(_poster_token()) as poster:
        m2 = await speak(poster, marker2, kind="chat")
    seq2 = int(m2["seq"])

    async with agent_session(TOKEN_A) as session:
        third = await pull(session, mode="all_new", claim=False)
        msgs = messages_from_pull(third)
        seqs = [int(m["seq"]) for m in msgs if m.get("seq") is not None]
        texts = [str(m.get("text", "")) for m in msgs]
        assert seq2 in seqs or any(marker2 in t for t in texts), (
            f"third pull must include M2 ({marker2}, seq={seq2}); got {msgs}"
        )
        assert seq1 not in seqs and not any(marker1 in t for t in texts), (
            f"M1 must not reappear when M2 is delivered: {msgs}"
        )
        cursor = third.get("cursor")
        assert cursor is not None and int(cursor) >= seq2


def test_d_grok_and_chatgpt_replies_in_one_transcript() -> None:
    """D: one Grok reply and one ChatGPT reply, ordered by seq, attributed by sender_id."""
    _require_tokens()
    asyncio.run(_test_d())


async def _test_d() -> None:
    id_a, id_b = await agent_ids()
    marker_a = _marker("grok-reply")
    marker_b = _marker("chatgpt-reply")

    async with agent_session(TOKEN_A) as session_a:
        post_a = await speak(session_a, marker_a, kind="chat")
    async with agent_session(TOKEN_B) as session_b:
        post_b = await speak(session_b, marker_b, kind="chat")
    seq_a, seq_b = int(post_a["seq"]), int(post_b["seq"])
    assert seq_a < seq_b, f"A spoke first so seq_a < seq_b, got {seq_a} and {seq_b}"

    rows: list[dict[str, Any]] = []
    observer = TOKEN_POSTER if TOKEN_POSTER and TOKEN_POSTER not in {TOKEN_A, TOKEN_B} else TOKEN_A
    async with agent_session(observer) as session:
        pulled = await pull(session, mode="all_new", claim=False, limit=100)
        rows.extend(messages_from_pull(pulled))
        found = await search_history(session, f"{marker_a} {marker_b}", scope="messages", limit=20)
        rows.extend(hits_from_search(found))
        for needle in (marker_a, marker_b):
            found = await search_history(session, needle, scope="messages", limit=10)
            rows.extend(hits_from_search(found))

    def match(row: dict[str, Any], seq: int, marker: str) -> bool:
        text = str(row.get("text", "")) + "\n" + hit_text(row)
        row_seq = row.get("seq", hit_seq(row))
        return row_seq == seq or marker in text

    row_a = next((r for r in rows if match(r, seq_a, marker_a)), None)
    row_b = next((r for r in rows if match(r, seq_b, marker_b)), None)
    assert row_a is not None, f"transcript missing Grok message {marker_a} seq={seq_a}; saw {rows!r}"
    assert row_b is not None, f"transcript missing ChatGPT message {marker_b} seq={seq_b}; saw {rows!r}"

    def sender(row: dict[str, Any]) -> str:
        val = row.get("sender_id") or row.get("senderId")
        src = row.get("source") or row.get("message") or {}
        if not val and isinstance(src, dict):
            val = src.get("sender_id") or src.get("senderId")
        return str(val or "")

    assert sender(row_a) == id_a, f"Grok row attributed to {sender(row_a)!r}, expected {id_a!r}"
    assert sender(row_b) == id_b, f"ChatGPT row attributed to {sender(row_b)!r}, expected {id_b!r}"
    assert sender(row_a) != sender(row_b)
    sa, sb = hit_seq(row_a) or row_a.get("seq") or seq_a, hit_seq(row_b) or row_b.get("seq") or seq_b
    assert int(sa) < int(sb), f"combined transcript must be ordered by seq, got {sa} then {sb}"


def test_e_lease_expiry_handoff_no_duplicate_reply() -> None:
    """E: expired unfinished claim is taken by the other agent; only one reply lands."""
    _require_tokens()
    asyncio.run(_test_e())


async def _test_e() -> None:
    id_a, id_b = await agent_ids()
    marker = _marker("lease-task")
    reply_marker = _marker("lease-reply")

    async with agent_session(_poster_token()) as poster:
        task = await speak(poster, marker, kind="task")
        tool_names = await list_tool_names(poster)
    seq_t = int(task["seq"])

    async with agent_session(TOKEN_A) as session_a:
        claimed = claimed_from_pull(await pull(session_a, mode="assigned", claim=True))
        assert claimed is not None and int(claimed["seq"]) == seq_t, (
            f"A must claim T seq={seq_t}, got {claimed!r}"
        )

        # B must not win T while A's lease is valid.
        deadline = time.monotonic() + 5
        async with agent_session(TOKEN_B) as session_b:
            while time.monotonic() < deadline:
                data = await pull(session_b, mode="assigned", claim=True)
                won = claimed_from_pull(data)
                if won is None:
                    break
                won_seq = int(won["seq"])
                assert won_seq != seq_t, f"B claimed T seq={seq_t} before the lease expired"
                await complete(session_b, won_seq)

            await expire_lease(session_b, tool_names)

            won = None
            for _ in range(8):
                data = await pull(session_b, mode="assigned", claim=True)
                won = claimed_from_pull(data)
                if won and int(won["seq"]) == seq_t:
                    break
                if won:
                    await complete(session_b, int(won["seq"]))
                await asyncio.sleep(0.1)
            assert won is not None and int(won["seq"]) == seq_t, (
                f"B must claim T after lease expiry, got {won!r}"
            )

            reply = await speak(
                session_b, reply_marker, kind="chat", reply_to=seq_t
            )
            reply_seq = int(reply["seq"])
            await complete(session_b, seq_t, result_seq=reply_seq)

        # A no longer holds the lease and must not be able to complete T.
        try:
            raw = await session_a.call_tool(
                TOOL_COMPLETE, {"room_id": ROOM_ID, "seq": seq_t}
            )
            is_error = bool(
                getattr(raw, "isError", False) or getattr(raw, "is_error", False)
            )
            late = unwrap(raw, allow_error=True)
        except Exception as exc:  # MCP client may raise on a rejected complete
            is_error, late = True, {"error": str(exc)}
        assert not complete_succeeded(is_error, late), (
            f"A must not complete T after losing the lease: {late!r}"
        )

    # Exactly one reply to T, from B.
    async with agent_session(_poster_token()) as poster:
        found = await search_history(poster, reply_marker, scope="messages", limit=10)
        hits = [h for h in hits_from_search(found) if reply_marker in hit_text(h) or hit_seq(h)]
        # Also scan all_new in case search is sparse; prefer marker matches.
        pulled = messages_from_pull(await pull(poster, mode="all_new", claim=False, limit=100))
        replies = [
            m for m in (hits + pulled)
            if reply_marker in (str(m.get("text", "")) + hit_text(m))
            or m.get("reply_to") == seq_t
            or m.get("replyTo") == seq_t
        ]
        # Dedup by seq.
        by_seq: dict[int, dict[str, Any]] = {}
        for m in replies:
            s = hit_seq(m) if hit_seq(m) is not None else m.get("seq")
            if s is not None:
                by_seq[int(s)] = m
            elif reply_marker in hit_text(m) or reply_marker in str(m.get("text", "")):
                by_seq[id(m)] = m  # type: ignore[arg-type]
        marker_replies = [
            m for m in by_seq.values()
            if reply_marker in (str(m.get("text", "")) + hit_text(m))
        ]
        assert len(marker_replies) == 1, (
            f"expected exactly one reply to T marked {reply_marker}, got {marker_replies!r}"
        )
        winner = marker_replies[0]
        sender = winner.get("sender_id") or winner.get("senderId")
        src = winner.get("source") or winner.get("message") or {}
        if not sender and isinstance(src, dict):
            sender = src.get("sender_id") or src.get("senderId")
        if sender:
            assert str(sender) == id_b, f"reply attributed to {sender!r}, expected B {id_b!r}"
        reply_to = winner.get("reply_to") or winner.get("replyTo")
        if isinstance(src, dict) and reply_to is None:
            reply_to = src.get("reply_to") or src.get("replyTo")
        if reply_to is not None:
            assert int(reply_to) == seq_t


def test_assignment_blocks_other_agent() -> None:
    """F: assign_to B means A cannot claim the message."""
    _require_tokens()
    asyncio.run(_test_assignment())


async def _test_assignment() -> None:
    _id_a, id_b = await agent_ids()
    marker = _marker("assign-to-b")

    async with agent_session(_poster_token()) as poster:
        posted = await speak(poster, marker, kind="task", assign_to=id_b)
    seq_t = int(posted["seq"])

    async with agent_session(TOKEN_A) as session_a:
        for _ in range(6):
            won = claimed_from_pull(await pull(session_a, mode="assigned", claim=True))
            if won is None:
                break
            won_seq = int(won["seq"])
            assert won_seq != seq_t, f"A claimed a message assigned to B (seq={seq_t})"
            await complete(session_a, won_seq)

    async with agent_session(TOKEN_B) as session_b:
        won = None
        for _ in range(8):
            data = await pull(session_b, mode="assigned", claim=True)
            won = claimed_from_pull(data)
            if won and int(won["seq"]) == seq_t:
                break
            if won:
                await complete(session_b, int(won["seq"]))
            await asyncio.sleep(0.05)
        assert won is not None and int(won["seq"]) == seq_t, (
            f"B must claim the message assigned to B, got {won!r}"
        )
        await complete(session_b, seq_t)


def test_search_history_returns_known_message() -> None:
    """G: search_history finds a message posted with a unique needle."""
    _require_tokens()
    asyncio.run(_test_search())


async def _test_search() -> None:
    needle = _marker("needle")
    text = f"{needle} the budget is 42 mangoes"
    async with agent_session(_poster_token()) as poster:
        posted = await speak(poster, text, kind="chat")
        seq = int(posted["seq"])
        found = await search_history(poster, needle, scope="messages", limit=10)

    hits = hits_from_search(found)
    assert hits, f"search_history returned no hits for {needle}; payload={found!r}"
    matching = [
        h for h in hits
        if hit_seq(h) == seq or needle in hit_text(h) or needle in str(h.get("text", ""))
    ]
    assert matching, (
        f"search_history did not return seq={seq} or text containing {needle}; hits={hits!r}"
    )
    top = matching[0]
    if hit_seq(top) is not None:
        assert hit_seq(top) == seq, f"expected source seq {seq}, got {hit_seq(top)} in {top!r}"


# ---------------------------------------------------------------------------
# P0 regression helpers & tests (cross-room auth + advance_clock gating)
# ---------------------------------------------------------------------------
def _origin_from_room_url() -> str:
    parts = urlsplit(ROOM_URL)
    if not parts.scheme or not parts.netloc:
        raise AssertionError(f"cannot derive server origin from ROOM_URL={ROOM_URL!r}")
    return f"{parts.scheme}://{parts.netloc}"


def _load_admin_token() -> str:
    env_token = os.environ.get("ADMIN_TOKEN", "").strip()
    if env_token:
        return env_token
    dev_vars = Path(__file__).resolve().parent.parent / ".dev.vars"
    if dev_vars.is_file():
        for raw_line in dev_vars.read_text(encoding="utf-8").splitlines():
            line = raw_line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, val = line.split("=", 1)
            if key.strip() != "ADMIN_TOKEN":
                continue
            cleaned = val.strip()
            if len(cleaned) >= 2 and cleaned[0] == cleaned[-1] and cleaned[0] in {'"', "'"}:
                cleaned = cleaned[1:-1]
            if cleaned:
                return cleaned
    return ""


async def _admin_create_token(
    admin_token: str, *, room_id: str, agent_id: str, display_name: str
) -> str:
    httpx = _httpx_module()
    url = f"{_origin_from_room_url()}/admin/tokens"
    async with httpx.AsyncClient(timeout=30.0) as client:
        resp = await client.post(
            url,
            headers={
                "Authorization": f"Bearer {admin_token}",
                "Content-Type": "application/json",
            },
            json={
                "room_id": room_id,
                "agent_id": agent_id,
                "display_name": display_name,
            },
        )
    assert resp.status_code == 201, (
        f"POST /admin/tokens failed ({resp.status_code}): {resp.text[:500]}"
    )
    data = resp.json()
    token = data.get("token")
    assert isinstance(token, str) and token, f"missing token in admin response: {data!r}"
    return token


async def _call_tool_raw(
    session: Any, name: str, args: dict[str, Any]
) -> tuple[bool, dict[str, Any]]:
    try:
        raw = await session.call_tool(name, args)
    except Exception as exc:
        return True, {"ok": False, "error": str(exc)}
    is_error = bool(getattr(raw, "isError", False) or getattr(raw, "is_error", False))
    payload = unwrap(raw, allow_error=True)
    return is_error, payload


def _assert_forbidden(tool_name: str, is_error: bool, payload: dict[str, Any]) -> None:
    blob = json.dumps(payload).lower()
    has_auth_msg = any(
        needle in blob for needle in ("forbidden", "unauthorized", "not authorized")
    )
    assert is_error or payload.get("ok") is False or has_auth_msg, (
        f"{tool_name} cross-room call was not rejected: is_error={is_error}, payload={payload!r}"
    )
    assert has_auth_msg, (
        f"{tool_name} cross-room rejection missing forbidden/unauthorized error: "
        f"is_error={is_error}, payload={payload!r}"
    )


def test_h_cross_room_authorization_enforced() -> None:
    """H: a token bound to room-a cannot access room-b through any MCP tool."""
    admin_token = _load_admin_token()
    if not admin_token:
        pytest.skip("ADMIN_TOKEN not found in environment or .dev.vars")
    asyncio.run(_test_cross_room_authorization(admin_token))


async def _test_cross_room_authorization(admin_token: str) -> None:
    unique = uuid.uuid4().hex[:12]
    room_a = f"room-a-{unique}"
    room_b = f"room-b-{unique}"

    token_a = await _admin_create_token(
        admin_token,
        room_id=room_a,
        agent_id="agent:room-a",
        display_name="Room A Agent",
    )
    token_b = await _admin_create_token(
        admin_token,
        room_id=room_b,
        agent_id="agent:room-b",
        display_name="Room B Agent",
    )

    blocked_marker = _marker("cross-room-blocked")
    own_marker = _marker("own-room-ok")

    async with agent_session(token_a) as session_a:
        available = await list_tool_names(session_a)

        cross_room_calls = [
            (TOOL_SPEAK, {"room_id": room_b, "text": blocked_marker, "kind": "chat"}),
            (TOOL_PULL, {"room_id": room_b, "mode": "all_new", "claim": False, "limit": 10}),
            (TOOL_COMPLETE, {"room_id": room_b, "seq": 1}),
            (
                TOOL_SEARCH,
                {"room_id": room_b, "query": blocked_marker, "scope": "messages", "limit": 10},
            ),
        ]
        for tool_name, args in cross_room_calls:
            is_error, payload = await _call_tool_raw(session_a, tool_name, args)
            _assert_forbidden(tool_name, is_error, payload)

        # advance_clock: forbidden when enabled, rejected as unavailable when disabled.
        is_error, payload = await _call_tool_raw(
            session_a, TOOL_ADVANCE_CLOCK, {"room_id": room_b, "seconds": 5}
        )
        if TOOL_ADVANCE_CLOCK in available:
            _assert_forbidden(TOOL_ADVANCE_CLOCK, is_error, payload)
        else:
            assert is_error or payload.get("ok") is False or bool(payload.get("error")), (
                f"{TOOL_ADVANCE_CLOCK} cross-room call unexpectedly succeeded when disabled: "
                f"is_error={is_error}, payload={payload!r}"
            )

        # Same-room speak and pull must continue working for room-a.
        posted = await call_tool(
            session_a,
            TOOL_SPEAK,
            {"room_id": room_a, "text": own_marker, "kind": "chat"},
        )
        assert posted.get("seq") is not None, f"own-room speak failed: {posted!r}"
        assert posted.get("room_id") == room_a

        pulled = await call_tool(
            session_a,
            TOOL_PULL,
            {"room_id": room_a, "mode": "all_new", "claim": False, "limit": 10},
        )
        own_msgs = messages_from_pull(pulled)
        assert any(
            own_marker in str(m.get("text", "")) or m.get("seq") == posted["seq"]
            for m in own_msgs
        ), f"own-room pull did not return posted message {own_marker}: {own_msgs!r}"

    # Verify room-b was never touched by the rejected cross-room speak.
    async with agent_session(token_b) as session_b:
        found_b = await call_tool(
            session_b,
            TOOL_SEARCH,
            {"room_id": room_b, "query": blocked_marker, "scope": "messages", "limit": 10},
        )
        assert hits_from_search(found_b) == [], (
            f"room-b search_history unexpectedly returned hits: {found_b!r}"
        )

        pulled_b = await call_tool(
            session_b,
            TOOL_PULL,
            {"room_id": room_b, "mode": "all_new", "claim": False, "limit": 50},
        )
        msgs_b = messages_from_pull(pulled_b)
        assert msgs_b == [], f"room-b should have no messages, got {msgs_b!r}"


def test_i_advance_clock_env_gating() -> None:
    """I: advance_clock is listed and usable only when ENABLE_TEST_CLOCK=true."""
    raw_expect = os.environ.get("EXPECT_TEST_CLOCK", "").strip().lower()
    if not raw_expect:
        pytest.skip("EXPECT_TEST_CLOCK is not set")
    assert raw_expect in {"true", "false"}, (
        f"EXPECT_TEST_CLOCK must be 'true' or 'false', got {raw_expect!r}"
    )
    _require_tokens()
    asyncio.run(_test_advance_clock_gating(expect_enabled=(raw_expect == "true")))


async def _test_advance_clock_gating(expect_enabled: bool) -> None:
    async with agent_session(TOKEN_A) as session:
        names = await list_tool_names(session)
        if expect_enabled:
            assert TOOL_ADVANCE_CLOCK in names, (
                f"expected {TOOL_ADVANCE_CLOCK} in tools/list; saw {sorted(names)}"
            )
            res = await call_tool(
                session,
                TOOL_ADVANCE_CLOCK,
                {"room_id": ROOM_ID, "seconds": 1},
            )
            assert res.get("ok") is True and res.get("room_id") == ROOM_ID, (
                f"advance_clock failed for own room: {res!r}"
            )
            res_default = await call_tool(
                session,
                TOOL_ADVANCE_CLOCK,
                {"seconds": 0},
            )
            assert res_default.get("ok") is True and res_default.get("room_id") == ROOM_ID, (
                f"advance_clock with omitted room_id failed: {res_default!r}"
            )
        else:
            assert TOOL_ADVANCE_CLOCK not in names, (
                f"expected {TOOL_ADVANCE_CLOCK} hidden from tools/list; saw {sorted(names)}"
            )
            is_error, payload = await _call_tool_raw(
                session,
                TOOL_ADVANCE_CLOCK,
                {"room_id": ROOM_ID, "seconds": 1},
            )
            assert is_error or payload.get("ok") is False or bool(payload.get("error")), (
                f"expected {TOOL_ADVANCE_CLOCK} call to fail when disabled, "
                f"got is_error={is_error}, payload={payload!r}"
            )
