#!/usr/bin/env python3
"""End-to-end test for the WebSocket transport: real sockets, real frames.

Run: python3 viewer/websocket_e2e_test.py

websocket_test.py covers the codec as pure functions. This covers everything
that only exists once there is a socket: the HTTP upgrade, the reader and
writer threads, subscription routing, history replay and ping/pong. Those are
where the concurrency bugs live, and none of them can be reached by calling a
function.

Self-contained — it starts its own server.py on an ephemeral port, plus a stub
driver that answers the one route seeding needs — so it depends on nothing
being already running and leaves nothing behind.
"""

import base64
import importlib.util
import json
import os
import socket
import subprocess
import sys
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).parent


def load_server_module():
    spec = importlib.util.spec_from_file_location("podprompt_server_e2e", HERE / "server.py")
    module = importlib.util.module_from_spec(spec)
    sys.modules["podprompt_server_e2e"] = module
    spec.loader.exec_module(module)
    return module


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class StubDriver(BaseHTTPRequestHandler):
    """Just enough driver for _ensure_seeded to succeed: an empty transcript.

    Without it, seeding retries and raises, and every subscribe in this file
    would be testing the failure path by accident.
    """

    def do_GET(self):
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(b"[]")

    def log_message(self, *a):
        pass


class WSClient:
    """A browser, roughly. Masks what it sends, because the server refuses
    anything else — which is itself one of the things worth testing."""

    def __init__(self, port: int, parser):
        self.parse = parser
        self.buf = b""
        self.sock = socket.create_connection(("127.0.0.1", port), timeout=10)
        self.key = base64.b64encode(os.urandom(16)).decode()
        self.sock.sendall((
            f"GET /ws HTTP/1.1\r\nHost: localhost:{port}\r\n"
            f"Origin: http://localhost:{port}\r\n"
            "Upgrade: websocket\r\nConnection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {self.key}\r\nSec-WebSocket-Version: 13\r\n\r\n"
        ).encode())
        head = b""
        while b"\r\n\r\n" not in head:
            head += self.sock.recv(4096)
        self.headers, self.buf = head.split(b"\r\n\r\n", 1)

    def send(self, obj):
        payload = json.dumps(obj).encode()
        mask = os.urandom(4)
        n = len(payload)
        head = bytes([0x81])
        head += bytes([0x80 | n]) if n < 126 else bytes([0x80 | 126]) + n.to_bytes(2, "big")
        self.sock.sendall(head + mask + bytes(b ^ mask[i & 3] for i, b in enumerate(payload)))

    def raw(self, data: bytes):
        self.sock.sendall(data)

    def recv(self, want=1, timeout=6.0, opcodes=(0x1,)):
        out, end = [], time.time() + timeout
        self.sock.settimeout(0.5)
        while len(out) < want and time.time() < end:
            while True:
                frame, self.buf = self.parse(self.buf)
                if frame is None:
                    break
                _, opcode, payload, _ = frame
                if opcode in opcodes:
                    out.append(json.loads(payload) if opcode == 0x1 else opcode)
            if len(out) >= want:
                break
            try:
                chunk = self.sock.recv(65536)
                if not chunk:
                    break
                self.buf += chunk
            except socket.timeout:
                pass
        return out

    def quiet_for(self, seconds=0.8, needle=b""):
        """True if nothing matching `needle` arrives. The absence of a
        message is the assertion in every isolation test here."""
        self.sock.settimeout(seconds)
        try:
            self.buf += self.sock.recv(65536)
        except socket.timeout:
            return True
        return needle not in self.buf

    def close(self):
        try:
            self.sock.close()
        except OSError:
            pass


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

    driver_port, viewer_port = free_port(), free_port()
    stub = ThreadingHTTPServer(("127.0.0.1", driver_port), StubDriver)
    stub.daemon_threads = True
    threading.Thread(target=stub.serve_forever, daemon=True).start()

    proc = subprocess.Popen(
        [sys.executable, str(HERE / "server.py"),
         "--port", str(viewer_port), "--driver-port", str(driver_port)],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    def post(path, body):
        req = urllib.request.Request(
            f"http://127.0.0.1:{viewer_port}{path}", method="POST",
            data=json.dumps(body).encode(),
            headers={"Content-Type": "application/json",
                     "Origin": f"http://localhost:{viewer_port}",
                     "Host": f"localhost:{viewer_port}"})
        return urllib.request.urlopen(req, timeout=5).read()

    try:
        for _ in range(100):                      # wait for the listener
            try:
                socket.create_connection(("127.0.0.1", viewer_port), timeout=0.2).close()
                break
            except OSError:
                time.sleep(0.05)

        # ── The upgrade ─────────────────────────────────────────────────
        tab = WSClient(viewer_port, S.ws_parse)
        check("the server switches protocols", b"101 Switching Protocols" in tab.headers,
              tab.headers[:80])
        check("it returns the derived accept key",
              S.ws_accept_key(tab.key).encode() in tab.headers)

        # A plain GET must not be mistaken for an upgrade.
        try:
            urllib.request.urlopen(urllib.request.Request(
                f"http://127.0.0.1:{viewer_port}/ws",
                headers={"Origin": f"http://localhost:{viewer_port}",
                         "Host": f"localhost:{viewer_port}"}), timeout=5)
            check("a non-upgrade GET to /ws is rejected", False)
        except urllib.error.HTTPError as e:
            check("a non-upgrade GET to /ws is rejected", e.code == 400, e.code)

        # ── The socket is the only live channel ─────────────────────────
        # Asserted against a RUNNING server rather than against the source,
        # because "the handler was deleted" and "the route is gone" are
        # different claims and only the second one matters.
        for gone in ("/events?session=x", "/events-meta"):
            try:
                urllib.request.urlopen(urllib.request.Request(
                    f"http://127.0.0.1:{viewer_port}{gone}",
                    headers={"Origin": f"http://localhost:{viewer_port}",
                             "Host": f"localhost:{viewer_port}"}), timeout=5)
                check(f"{gone} is gone", False, "still served")
            except urllib.error.HTTPError as e:
                check(f"{gone} is gone", e.code == 404, e.code)

        # ── Subscribe, and the ack that gates the client's own setup ────
        tab.send({"t": "subscribe", "session": "sess-A"})
        # Two frames now: the first history page (empty for a fresh
        # session, but sent anyway so the tab knows there is nothing to
        # page back to) and then the ack.
        got = tab.recv(2)
        check("subscribing is acknowledged", any(f["event"] == "subscribed" for f in got), got)
        check("and is preceded by a history page",
              any(f["event"] == "history-page" for f in got), got)

        # ── Fan-out and isolation ───────────────────────────────────────
        other = WSClient(viewer_port, S.ws_parse)
        other.send({"t": "subscribe", "session": "sess-B"})
        other.recv(1)

        post("/message", {"sessionId": "sess-A", "role": "assistant",
                          "text": "hello", "id": "m-1"})
        got = tab.recv(1)
        msgs = [f for f in got if f["event"] == "message"]
        check("a broadcast reaches its subscriber", bool(msgs), got)
        if msgs:
            check("the envelope names the session", msgs[0]["session"] == "sess-A")
            check("the payload arrives as an unparsed JSON string",
                  json.loads(msgs[0]["data"])["text"] == "hello")
        # The failure that would matter most: one session's transcript
        # reaching a tab that is watching a different one.
        check("a tab on another session receives nothing", other.quiet_for(0.8, b'"m-1"'))

        # ── Meta is global ──────────────────────────────────────────────
        post("/status", {"sessionId": "sess-A", "type": "turn_start"})
        # Generous: this connection still has its own subscribe frames
        # queued ahead of the meta ping.
        metas = [f for f in other.recv(4, 4.0) if f["ch"] == "meta"]
        check("meta reaches a tab subscribed to nothing relevant", bool(metas), metas)

        # ── Unsubscribe ─────────────────────────────────────────────────
        tab.send({"t": "unsubscribe", "session": "sess-A"})
        time.sleep(0.4)
        post("/message", {"sessionId": "sess-A", "role": "assistant",
                          "text": "after", "id": "m-2"})
        check("unsubscribing stops delivery", tab.quiet_for(0.8, b'"m-2"'))

        # ── Re-subscribe replays, so a reconnect is never blank ─────────
        tab.send({"t": "subscribe", "session": "sess-A"})
        # Deliberately generous: this connection still has the earlier
        # status and meta frames queued ahead of the replay, and asserting on
        # "the next frame" would be asserting on queue depth rather than on
        # the behaviour under test.
        got = tab.recv(6, 4.0)
        pages = [f for f in got if f["event"] == "history-page"]
        check("re-subscribing replays the transcript", bool(pages),
              [f["event"] for f in got])
        if pages:
            ids = [e["id"] for e in json.loads(pages[0]["data"])["entries"]]
            check("the replay holds both messages, in order", ids == ["m-1", "m-2"], ids)

        # ── History paging, over a real socket ──────────────────────────
        # The unit tests pin the cursor arithmetic; this pins that a browser
        # can actually walk a transcript backwards through the protocol.
        for i in range(12):
            post("/message", {"sessionId": "sess-page", "role": "assistant",
                              "text": f"row {i}", "id": f"p{i}"})
        pager = WSClient(viewer_port, S.ws_parse)
        pager.send({"t": "subscribe", "session": "sess-page", "limit": 5})
        pages = [f for f in pager.recv(2, 6.0) if f["event"] == "history-page"]
        check("subscribing with a limit returns one page", len(pages) == 1, pages)

        first = json.loads(pages[0]["data"])
        ids = [e["id"] for e in first["entries"]]
        check("the first page is the NEWEST rows", ids == ["p7", "p8", "p9", "p10", "p11"], ids)
        check("it reports more to come", first["hasMore"] is True)

        # Walk back to the beginning and assert full, non-overlapping cover.
        seen, cursor, rounds = list(ids), first, 0
        while cursor["hasMore"] and rounds < 10:
            rounds += 1
            pager.send({"t": "history-before", "session": "sess-page",
                        "beforeId": cursor["oldestId"], "limit": 5})
            got = [f for f in pager.recv(1, 6.0) if f["event"] == "history-page"]
            if not got:
                check("a history-before request is answered", False, rounds)
                break
            cursor = json.loads(got[0]["data"])
            seen = [e["id"] for e in cursor["entries"]] + seen
        check("paging back reaches the start", cursor["hasMore"] is False, cursor.get("hasMore"))
        check("and covers every row exactly once",
              seen == [f"p{i}" for i in range(12)], seen)

        # An id this log has never held must not strand the scroll.
        pager.send({"t": "history-before", "session": "sess-page",
                    "beforeId": "not-a-real-id", "limit": 5})
        got = [f for f in pager.recv(1, 6.0) if f["event"] == "history-page"]
        check("an unknown cursor is answered with the oldest page",
              bool(got) and [e["id"] for e in json.loads(got[0]["data"])["entries"]]
              == ["p7", "p8", "p9", "p10", "p11"],
              got and json.loads(got[0]["data"])["entries"])

        # Paging is scoped by subscription, exactly as live delivery is.
        stranger = WSClient(viewer_port, S.ws_parse)
        stranger.send({"t": "history-before", "session": "sess-page", "beforeId": "p5"})
        check("an unsubscribed tab cannot page a session",
              stranger.quiet_for(0.8, b"history-page"))
        stranger.close()
        pager.close()

        # ── Liveness ────────────────────────────────────────────────────
        tab.raw(bytes([0x89, 0x80]) + os.urandom(4))       # masked empty ping
        check("a ping is answered with a pong", tab.recv(1, 3.0, opcodes=(0xA,)) == [0xA])

        # ── Protocol enforcement ────────────────────────────────────────
        # An unmasked client frame is a protocol violation; the server must
        # drop the connection rather than process it.
        rogue = WSClient(viewer_port, S.ws_parse)
        rogue.raw(S.ws_frame(b'{"t":"subscribe","session":"sess-A"}', 0x1))
        time.sleep(0.5)
        rogue.sock.settimeout(2)
        try:
            closed = rogue.sock.recv(65536) == b""
        except socket.timeout:
            closed = False
        check("an unmasked client frame closes the connection", closed)

        tab.close()
        other.close()
        rogue.close()
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
        stub.shutdown()

    print(f"websocket end-to-end: {passed} passed, {len(failures)} failed")
    for f in failures:
        print(f"  FAIL {f}")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
