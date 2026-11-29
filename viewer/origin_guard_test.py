#!/usr/bin/env python3
"""Unit tests for server.py's control-plane guard.

Run: python3 viewer/origin_guard_test.py

This is the Python half of a cross-language parity check. The decision table
lives in origin-guard-cases.json and is run by both this file and
origin-guard.test.mjs, so the two guards cannot quietly diverge — which they
would, being one rule written twice, if only prose asked them not to.

Add a case to the JSON, not to either test.
"""

import importlib.util
import json
import sys
from pathlib import Path

HERE = Path(__file__).parent


def load_server_module():
    """Import server.py without running main().

    It is a script, not a package, and importing it for its pure functions is
    the whole point here — everything with a side effect sits behind
    `if __name__ == "__main__"`.
    """
    spec = importlib.util.spec_from_file_location("podprompt_server", HERE / "server.py")
    module = importlib.util.module_from_spec(spec)
    sys.modules["podprompt_server"] = module
    spec.loader.exec_module(module)
    return module


def main():
    server = load_server_module()
    spec = json.loads((HERE / "origin-guard-cases.json").read_text())

    passed = 0
    failures = []

    def run_table(ports, extra_origins, cases, label):
        nonlocal passed
        # main() populates these at startup; do the same thing by hand.
        server.ALLOWED_PORTS.clear()
        server.EXTRA_ORIGINS.clear()
        server.EXTRA_HOSTNAMES.clear()
        server.ALLOWED_PORTS.update(str(p) for p in ports)
        for raw in extra_origins:
            parsed = server._parse_origin(raw)
            if parsed is None:
                continue
            hostname, _port, origin = parsed
            server.EXTRA_ORIGINS.add(origin)
            server.EXTRA_HOSTNAMES.add(hostname)

        for host, origin, expected, why in cases:
            headers = {}
            if host is not None:
                headers["Host"] = host
            if origin is not None:
                headers["Origin"] = origin
            got = server.authenticate(headers) is not None
            if got == expected:
                passed += 1
            else:
                failures.append(
                    f"[{label}] {why} — host={host!r} origin={origin!r} "
                    f"expected={expected} got={got}"
                )

    run_table(spec["ports"], spec["extraOrigins"], spec["cases"], "table")

    extra = spec["extraOriginCases"]
    run_table(spec["ports"], extra["extraOrigins"], extra["cases"], "table/extra")

    # The principal's shape is part of the mirror too: driver.mjs and this file
    # must agree on what an authenticated caller looks like, not merely on who
    # gets in.
    server.ALLOWED_PORTS.clear()
    server.ALLOWED_PORTS.update({"7843", "7844"})
    principal = server.authenticate({"Host": "localhost:7843", "Origin": "http://localhost:7843"})
    if principal == {"kind": "local"}:
        passed += 1
    else:
        failures.append(f"principal shape — expected {{'kind': 'local'}}, got {principal!r}")

    print(f"control-plane guard (python mirror): {passed} passed, {len(failures)} failed")
    for f in failures:
        print(f"  FAIL {f}")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
