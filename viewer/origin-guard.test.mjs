// Unit tests for the control-plane guard.
//
// Run: node viewer/origin-guard.test.mjs
//
// THE BUG THIS GUARDS. driver.mjs used to send
// `Access-Control-Allow-Origin: *` and route every request through a
// requireControl() that was `return true`. Any page you had open could POST
// /prompt and read the response. The `Allow-Headers: Content-Type` restriction
// did not help: a cross-origin POST with `Content-Type: text/plain` is a
// SIMPLE request that never preflights, and readBody() JSON.parses the body
// without consulting the content type. That exact request is the first case
// below, and it is the one that must never regress.
//
// server.py mirrors this logic in Python. The decision table lives in
// origin-guard-cases.json and is run by BOTH this file and
// origin_guard_test.py — two implementations of one rule drift unless
// something forces them together. Add a case there, not here; what stays here
// is everything table-driven cases cannot express (CORS header shape, parser
// internals, the principal object).

import { readFileSync } from "node:fs";
import nodePath from "node:path";
import { fileURLToPath } from "node:url";

import { createGuard, parseExtraOrigins, parseOrigin, splitHostHeader } from "./origin-guard.mjs";

let pass = 0, fail = 0;
const failures = [];
function check(name, cond, detail) {
  if (cond) { pass++; return; }
  fail++;
  failures.push(`${name}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ""}`);
}

// The real deployment: viewer on 7843, driver on 7844.
const guard = createGuard({ ports: [7843, 7844] });

const req = (host, origin) => ({
  headers: {
    ...(host === undefined || host === null ? {} : { host }),
    ...(origin === undefined || origin === null ? {} : { origin }),
  },
});

// ── The shared decision table ───────────────────────────────────────────────
{
  const here = nodePath.dirname(fileURLToPath(import.meta.url));
  const spec = JSON.parse(readFileSync(nodePath.join(here, "origin-guard-cases.json"), "utf8"));

  const tableGuard = createGuard({ ports: spec.ports, extraOrigins: spec.extraOrigins });
  for (const [host, origin, expected, why] of spec.cases) {
    const got = tableGuard.authenticate(req(host, origin)) !== null;
    check(`[table] ${why}`, got === expected, { host, origin, expected, got });
  }

  const extra = spec.extraOriginCases;
  const extraGuard = createGuard({ ports: spec.ports, extraOrigins: extra.extraOrigins });
  for (const [host, origin, expected, why] of extra.cases) {
    const got = extraGuard.authenticate(req(host, origin)) !== null;
    check(`[table/extra] ${why}`, got === expected, { host, origin, expected, got });
  }
}

// ── The attack the whole module exists for ──────────────────────────────────
{
  // A hostile page's simple POST. No preflight happens, so the check must be
  // on the actual request — rejecting at preflight time would be no defence.
  check("a cross-origin page is rejected",
    guard.authenticate(req("localhost:7844", "https://evil.com")) === null);
  check("...and gets no CORS grant, so it could not read a reply either",
    guard.corsHeadersFor(req("localhost:7844", "https://evil.com"))["Access-Control-Allow-Origin"] === undefined);

  // The rejection must happen BEFORE any side effect. That ordering lives in
  // driver.mjs's handler; here we only assert the verdict it keys off.
  check("http evil origin is rejected too",
    guard.authenticate(req("localhost:7844", "http://evil.com")) === null);
}

// ── The viewer itself must keep working ─────────────────────────────────────
{
  check("the viewer page's own origin is accepted",
    guard.authenticate(req("localhost:7844", "http://localhost:7843")) !== null);
  check("...and is echoed back, not wildcarded",
    guard.corsHeadersFor(req("localhost:7844", "http://localhost:7843"))["Access-Control-Allow-Origin"]
      === "http://localhost:7843");
  check("...with Vary: Origin, so no cache serves one origin's grant to another",
    guard.corsHeadersFor(req("localhost:7844", "http://localhost:7843")).Vary === "Origin");

  check("127.0.0.1 is accepted as well as localhost",
    guard.authenticate(req("127.0.0.1:7844", "http://127.0.0.1:7843")) !== null);
  check("the driver's own port is a valid origin (page served from either)",
    guard.authenticate(req("localhost:7844", "http://localhost:7844")) !== null);
  check("IPv6 loopback is accepted",
    guard.authenticate(req("[::1]:7844", "http://[::1]:7843")) !== null);

  check("the principal is the single 'local' kind",
    guard.authenticate(req("localhost:7844", "http://localhost:7843")).kind === "local");
}

// ── A loopback page on somebody ELSE's port is still not us ─────────────────
{
  check("another local service's page cannot drive the control plane",
    guard.authenticate(req("localhost:7844", "http://localhost:3000")) === null);
  check("...nor can one on port 80",
    guard.authenticate(req("localhost:7844", "http://localhost")) === null);
}

// ── Absent Origin: allowed, and why ─────────────────────────────────────────
{
  // The driver posting to server.py, the OpenCode plugin, a same-origin GET.
  // A hostile page cannot produce this: it is cross-origin by definition, and
  // Origin is a forbidden header name it cannot suppress.
  check("a client that sends no Origin is allowed (transport is that boundary)",
    guard.authenticate(req("127.0.0.1:7843")) !== null);
  check("an empty Origin is treated as absent, not as a value",
    guard.authenticate(req("127.0.0.1:7843", "")) !== null);
  check("...and absent earns no CORS grant, since nothing asked for one",
    guard.corsHeadersFor(req("127.0.0.1:7843"))["Access-Control-Allow-Origin"] === undefined);

  // "null" is a REAL Origin value, sent by sandboxed iframes and file://
  // documents. Mistaking it for an absent header would admit exactly the
  // contexts least entitled to be here.
  check("the literal Origin 'null' is rejected, not read as absent",
    guard.authenticate(req("localhost:7844", "null")) === null);
}

// ── DNS rebinding ───────────────────────────────────────────────────────────
{
  // evil.com resolves to 127.0.0.1, but the browser still writes the name it
  // asked for into Host.
  check("a rebound hostname is rejected on Host alone",
    guard.authenticate(req("evil.com:7844")) === null);
  check("...even when the Origin is one we would otherwise allow",
    guard.authenticate(req("evil.com:7844", "http://localhost:7843")) === null);
  check("a missing Host is rejected (HTTP/1.1 requires it)",
    guard.authenticate(req(undefined, "http://localhost:7843")) === null);
}

// ── Host parsing ────────────────────────────────────────────────────────────
{
  check("host without a port parses", splitHostHeader("localhost").hostname === "localhost");
  check("host with a port parses", splitHostHeader("localhost:7844").port === "7844");
  check("bracketed IPv6 parses", splitHostHeader("[::1]:7844").hostname === "::1");
  check("bracketed IPv6 without a port parses", splitHostHeader("[::1]").hostname === "::1");
  check("unbracketed IPv6 is rejected rather than guessed at",
    splitHostHeader("::1:7844") === null);
  check("an unterminated bracket is rejected", splitHostHeader("[::1:7844") === null);
  check("hostnames are compared case-insensitively",
    guard.authenticate(req("LOCALHOST:7844", "http://LOCALHOST:7843")) !== null);
}

// ── Origin parsing ──────────────────────────────────────────────────────────
{
  check("a non-http scheme is rejected", parseOrigin("file:///etc/passwd") === null);
  check("a chrome-extension origin is rejected", parseOrigin("chrome-extension://abc") === null);
  check("garbage is rejected", parseOrigin("not a url") === null);
  check("https loopback parses", parseOrigin("https://localhost:7843").port === "7843");
}

// ── The PODPROMPT_ALLOWED_ORIGINS escape hatch ──────────────────────────────
{
  const proxied = createGuard({
    ports: [7843, 7844],
    extraOrigins: parseExtraOrigins("https://pods.example.org, http://tunnel.local:8080"),
  });
  check("a configured extra origin is accepted",
    proxied.authenticate({ headers: { host: "pods.example.org", origin: "https://pods.example.org" } }) !== null);
  check("...and its hostname is accepted in Host as well",
    proxied.hostAllowed("pods.example.org") === true);
  check("a second configured origin with a port is accepted",
    proxied.authenticate({ headers: { host: "tunnel.local:8080", origin: "http://tunnel.local:8080" } }) !== null);
  check("an unconfigured origin is still rejected",
    proxied.authenticate({ headers: { host: "pods.example.org", origin: "https://other.example.org" } }) === null);
  check("the default guard has no extra origins",
    guard.authenticate(req("pods.example.org", "https://pods.example.org")) === null);

  check("empty config parses to nothing", parseExtraOrigins("").length === 0);
  check("undefined config parses to nothing", parseExtraOrigins(undefined).length === 0);
  check("blank entries are dropped", parseExtraOrigins("a, ,b").length === 2);
}

console.log(`control-plane guard: ${pass} passed, ${fail} failed`);
for (const f of failures) console.log(`  FAIL ${f}`);
process.exit(fail ? 1 : 0);
