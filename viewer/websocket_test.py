#!/usr/bin/env python3
"""Unit tests for server.py's WebSocket framing and fan-out.

Run: python3 viewer/websocket_test.py

WHY THIS FILE IS WORTH ITS LENGTH. Framing is this server's job, and
hand-rolled framing fails in a particular way: not with an exception, but with
a peer that silently stops making sense, because a single byte of misalignment
desynchronises the stream for good. None of that is visible from the
application layer, and none of it reproduces reliably by hand.

So the codec is pure — no socket, no handler, no state — and everything that
can be checked without a network is checked here: the length-form boundaries
(125/126/65535/65536), masking, fragmentation, frames split across reads, and
the refusals that must happen on the header alone rather than by buffering
whatever a caller claims is coming.
"""

import importlib.util
import json
import sys
from pathlib import Path
from queue import Queue

HERE = Path(__file__).parent


def load_server_module():
    """Import server.py without running main(). Same idiom as
    origin_guard_test.py — everything with a side effect sits behind
    `if __name__ == "__main__"`."""
    spec = importlib.util.spec_from_file_location("podprompt_server_ws", HERE / "server.py")
    module = importlib.util.module_from_spec(spec)
    sys.modules["podprompt_server_ws"] = module
    spec.loader.exec_module(module)
    return module


def main():
    S = load_server_module()
    passed = 0
    failures = []

    def check(name, cond, detail=None):
        nonlocal passed
        if cond:
            passed += 1
        else:
            failures.append(name if detail is None else f"{name} — {detail!r}")

    # ── The handshake ───────────────────────────────────────────────────
    # RFC 6455 §1.3's own worked example. If this one vector is right the
    # arithmetic is right; if it is wrong no browser will ever connect.
    check("the RFC's example accept key",
          S.ws_accept_key("dGhlIHNhbXBsZSBub25jZQ==") == "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=",
          S.ws_accept_key("dGhlIHNhbXBsZSBub25jZQ=="))

    # ── Encoding: the three length forms ────────────────────────────────
    # The boundaries are where codecs break, so each is pinned from both
    # sides rather than sampled in the middle.
    f = S.ws_frame(b"hi")
    check("a short frame is FIN+text", f[0] == 0x81, hex(f[0]))
    check("a short frame has an inline length", f[1] == 2, f[1])
    check("a short frame is not masked", not (f[1] & 0x80))

    check("125 bytes still uses the inline length", S.ws_frame(b"x" * 125)[1] == 125)
    check("126 bytes switches to the 16-bit length", S.ws_frame(b"x" * 126)[1] == 126)
    check("the 16-bit length is big-endian",
          S.ws_frame(b"x" * 300)[2:4] == (300).to_bytes(2, "big"))
    check("65535 bytes still uses the 16-bit length", S.ws_frame(b"x" * 65535)[1] == 126)
    check("65536 bytes switches to the 64-bit length", S.ws_frame(b"x" * 65536)[1] == 127)
    check("the 64-bit length is big-endian",
          S.ws_frame(b"x" * 65536)[2:10] == (65536).to_bytes(8, "big"))

    check("an opcode rides in the low nibble", S.ws_frame(b"", 0x9)[0] == 0x89)
    check("a close frame is FIN+8", S.ws_frame(b"", 0x8)[0] == 0x88)

    # ── Decoding ────────────────────────────────────────────────────────
    def client_frame(payload: bytes, opcode=0x1, fin=True, mask=b"\x01\x02\x03\x04"):
        """What a browser actually sends: always masked (RFC 6455 §5.1)."""
        n = len(payload)
        head = bytes([(0x80 if fin else 0) | opcode])
        if n < 126:
            head += bytes([0x80 | n])
        elif n < (1 << 16):
            head += bytes([0x80 | 126]) + n.to_bytes(2, "big")
        else:
            head += bytes([0x80 | 127]) + n.to_bytes(8, "big")
        masked = bytes(b ^ mask[i & 3] for i, b in enumerate(payload))
        return head + mask + masked

    frame, rest = S.ws_parse(client_frame(b"hello"))
    check("a masked frame decodes", frame is not None and frame[2] == b"hello", frame)
    check("decoding consumes exactly one frame", rest == b"", rest)
    check("the mask flag survives decoding", frame[3] is True)
    check("fin survives decoding", frame[0] is True)

    # Unmasking is XOR with a repeating 4-byte key; a payload shorter than
    # the key, and one that straddles it, are the two interesting lengths.
    for payload in [b"", b"a", b"abc", b"abcd", b"abcde", b"x" * 1000]:
        frame, _ = S.ws_parse(client_frame(payload))
        check(f"unmasking round-trips {len(payload)} bytes", frame[2] == payload, frame[2][:20])

    # Both long forms must survive the round trip too, since the mask key
    # sits at a different offset in each.
    for size in [126, 300, 65535, 65536]:
        payload = bytes(i & 0xFF for i in range(size))
        frame, rest = S.ws_parse(client_frame(payload))
        check(f"a {size}-byte masked frame round-trips", frame[2] == payload, size)
        check(f"a {size}-byte frame is fully consumed", rest == b"")

    # ── Partial reads: the bug that only happens under load ─────────────
    # A frame arrives in whatever chunks TCP feels like. Every prefix must
    # be answered with "not yet" and must not consume anything.
    whole = client_frame(b"a reasonably long payload to split")
    for cut in range(1, len(whole)):
        frame, rest = S.ws_parse(whole[:cut])
        if frame is not None or rest != whole[:cut]:
            check(f"a {cut}-byte prefix waits for more", False, (frame, cut))
            break
    else:
        check("every prefix of a frame waits for more", True)
    frame, rest = S.ws_parse(whole)
    check("the complete frame then decodes", frame[2] == b"a reasonably long payload to split")

    # Two frames in one read must come out one at a time, in order.
    buf = client_frame(b"one") + client_frame(b"two")
    first, buf = S.ws_parse(buf)
    second, buf = S.ws_parse(buf)
    check("the first of two batched frames", first[2] == b"one", first)
    check("the second of two batched frames", second[2] == b"two", second)
    check("nothing is left over", buf == b"")

    # ── Refusals ────────────────────────────────────────────────────────
    # An oversized length must be rejected from the HEADER. Buffering first
    # and checking after is how a 2^63 length becomes an OOM.
    huge = bytes([0x81, 0xFF]) + (1 << 62).to_bytes(8, "big") + b"\x00\x00\x00\x00"
    try:
        S.ws_parse(huge)
        check("an absurd length is refused without buffering", False)
    except S.WSProtocolError:
        check("an absurd length is refused without buffering", True)

    try:
        S.ws_parse(bytes([0xC1, 0x80, 0, 0, 0, 0]))  # RSV1 set
        check("reserved bits are refused", False)
    except S.WSProtocolError:
        check("reserved bits are refused", True)

    # Exactly at the cap is allowed; one byte over is not. Off-by-one here
    # would either reject legitimate traffic or admit unbounded traffic.
    at_cap = bytes([0x81, 127]) + S.WS_MAX_MESSAGE.to_bytes(8, "big")
    frame, _ = S.ws_parse(at_cap)
    check("a frame exactly at the cap is accepted (pending its bytes)", frame is None)
    over = bytes([0x81, 127]) + (S.WS_MAX_MESSAGE + 1).to_bytes(8, "big")
    try:
        S.ws_parse(over)
        check("one byte over the cap is refused", False)
    except S.WSProtocolError:
        check("one byte over the cap is refused", True)

    # An unmasked client frame decodes, but the flag it reports is what the
    # read loop refuses on — so the flag must be trustworthy.
    frame, _ = S.ws_parse(S.ws_frame(b"unmasked"))
    check("an unmasked frame is reported as unmasked", frame[3] is False)

    # ── Fragmentation ───────────────────────────────────────────────────
    parts = [client_frame(b"frag-", 0x1, fin=False), client_frame(b"ment", 0x0, fin=True)]
    buf = b"".join(parts)
    a, buf = S.ws_parse(buf)
    b, buf = S.ws_parse(buf)
    check("the first fragment is text and not final", a[1] == 0x1 and a[0] is False, a[:2])
    check("the second is a continuation and final", b[1] == 0x0 and b[0] is True, b[:2])
    check("reassembly yields the message", a[2] + b[2] == b"frag-ment")

    # ── The wire envelope ───────────────────────────────────────────────
    # The payload stays a JSON *string* inside the envelope. Routing a
    # frame therefore never requires parsing what it carries, and each
    # handler in the browser parses only its own — so this shape is
    # load-bearing rather than cosmetic.
    conn = S.WSConn()
    conn.send_event("session", "message", '{"id":"m1"}', "sess-1")
    opcode, payload = conn.q.get_nowait()
    env = json.loads(payload)
    check("an event frame is text", opcode == 0x1)
    check("the envelope names its channel", env["ch"] == "session")
    check("the envelope names its event", env["event"] == "message")
    check("the envelope names its session", env["session"] == "sess-1")
    check("the payload stays an unparsed JSON string",
          env["data"] == '{"id":"m1"}', env["data"])

    meta = S.WSConn()
    meta.send_event("meta", "change", '{"kind":"turn_end"}')
    env = json.loads(meta.q.get_nowait()[1])
    check("a meta frame carries no session", env["session"] is None)

    # ── History paging ──────────────────────────────────────────────────
    # A transcript is delivered newest-page-first and walked backwards. The
    # whole feature is the cursor arithmetic, and an off-by-one here either
    # drops a message silently or repeats one forever.
    log = [{"id": f"m{i}"} for i in range(10)]

    first = S.history_page(log, log, 3)
    check("the first page is the NEWEST rows",
          [e["id"] for e in first["entries"]] == ["m7", "m8", "m9"], first["entries"])
    check("it reports more to come", first["hasMore"] is True)
    check("and names its oldest row as the cursor", first["oldestId"] == "m7")

    # Walk the whole transcript back, exactly as the browser does, and assert
    # it is covered once with no gaps and no repeats.
    seen, cursor, pages = [], first, 0
    while True:
        seen = [e["id"] for e in cursor["entries"]] + seen
        pages += 1
        if not cursor["hasMore"]:
            break
        cut = next(i for i, e in enumerate(log) if e["id"] == cursor["oldestId"])
        cursor = S.history_page(log, log[:cut], 3)
        if pages > 20:
            break
    check("paging back covers the transcript exactly once",
          seen == [e["id"] for e in log], seen)
    check("and takes the expected number of pages", pages == 4, pages)

    # The end of the road has to be reported, or the client keeps asking.
    last = S.history_page(log, log[:1], 3)
    check("the final page says there is no more", last["hasMore"] is False)
    check("a page larger than the log is the whole log",
          len(S.history_page(log, log, 100)["entries"]) == 10)
    check("the whole log in one page reports no more",
          S.history_page(log, log, 100)["hasMore"] is False)

    empty = S.history_page([], [], 3)
    check("an empty session pages to nothing",
          empty["entries"] == [] and empty["hasMore"] is False and empty["oldestId"] is None)

    # hasMore is judged against the LOG, not the slice. Judging it against
    # the slice would report "no more" the moment a page happened to exhaust
    # whatever subset was being offered — which is every page of a seed.
    tail_only = S.history_page(log, log[7:], 3)
    check("a page offered a slice still sees the log behind it",
          tail_only["hasMore"] is True, tail_only)

    check("an absent limit falls back to the default",
          S._page_limit(None) == S.HISTORY_PAGE_DEFAULT)
    check("a limit is floored at one", S._page_limit(0) == 1)
    check("a limit is capped", S._page_limit(10 ** 9) == S.HISTORY_PAGE_MAX)
    check("a numeric string is accepted", S._page_limit("50") == 50)
    check("nonsense falls back to the default",
          S._page_limit("banana") == S.HISTORY_PAGE_DEFAULT)

    # ── Backpressure ────────────────────────────────────────────────────
    # A tab that stops reading must cost this process a bounded amount of
    # memory and then be dropped, not grow without limit.
    slow = S.WSConn()
    slow.q = Queue(maxsize=2)
    check("the first send fits", slow.send(0x1, b"a"))
    check("the second send fits", slow.send(0x1, b"b"))
    check("the overflowing send is refused", not slow.send(0x1, b"c"))
    check("and the connection is marked dead", slow.alive is False)
    check("a dead connection refuses further sends", not slow.send(0x1, b"d"))

    # ── Fan-out ─────────────────────────────────────────────────────────
    # A session event must reach subscribers and nobody else. Leaking one
    # session's transcript to a tab watching another is the failure that
    # matters here, so it is asserted rather than assumed.
    S.ws_clients.clear()
    watcher, bystander = S.WSConn(), S.WSConn()
    watcher.subs.add("sess-A")
    bystander.subs.add("sess-B")
    S.ws_clients.extend([watcher, bystander])

    S.ws_broadcast_session("sess-A", "message", '{"id":"x"}')
    check("a subscriber receives the event", watcher.q.qsize() == 1)
    check("a tab watching another session does not", bystander.q.qsize() == 0)

    S.ws_broadcast_meta('{"kind":"turn_start"}')
    check("meta reaches every connection regardless of subscription",
          watcher.q.qsize() == 2 and bystander.q.qsize() == 1)

    # A connection that has died is reaped by the next broadcast rather than
    # lingering in the registry forever.
    bystander.alive = False
    S.ws_broadcast_meta('{"kind":"turn_end"}')
    check("a dead connection is dropped from the registry",
          bystander not in S.ws_clients and watcher in S.ws_clients)
    S.ws_clients.clear()

    print(f"websocket transport: {passed} passed, {len(failures)} failed")
    for f in failures:
        print(f"  FAIL {f}")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
