// Who is allowed to drive the control plane.
//
// WHY THIS EXISTS. PD10 deferred authentication against a named condition —
// "the first non-local realm" — on the reasoning that there was exactly one
// principal, so authenticating would be "distinguishing nothing from nothing".
// That was true of Docker on a laptop. It was never true of the browser: any
// page you have open can reach a loopback port, and with the wildcard CORS
// header the driver used to send, read the response too. The condition fired
// through a door nobody was watching — not a non-local realm, a non-local
// CLIENT.
//
// Deliberately dependency-free (no node:http, no SDK, no driver import) so it
// can be unit-tested against plain objects without standing a server up. Same
// arrangement as dirscan.mjs and turn-binding.mjs. server.py mirrors this
// logic in Python; the two must agree, and origin-guard.test.mjs is where the
// intended behaviour is written down.
//
// ── What this does and does not defend ──────────────────────────────────────
//
// It stops a WEB PAGE (principal 1) from driving the control plane. It does
// nothing against another unix user on the host (principal 2), who can use a
// client that simply omits Origin; that one is the transport's job — a Unix
// socket in a 0700 directory, see PODPROMPT_LISTEN. And it does nothing
// against the agent itself (principal 3), which runs as the same uid and would
// read any secret out of /proc. PD10's analysis of that case stands: a real
// boundary there needs uid separation.
//
// ── Why a missing Origin is allowed ─────────────────────────────────────────
//
// Per the Fetch spec a browser sets Origin on every request except a
// same-origin GET/HEAD. A hostile page is BY DEFINITION cross-origin to us, so
// anything it initiates carries its own Origin and gets rejected below. It
// cannot suppress the header — Origin is a forbidden header name, unsettable
// from JavaScript. So absence means one of:
//
//   - a same-origin GET (the viewer fetching its own page, /events, /config);
//   - a non-browser client (the driver posting to server.py, the OpenCode
//     plugin, curl).
//
// Rejecting those would break the product without stopping an attacker.
//
// ONE GAP, AND THE INVARIANT IT IMPOSES. Subresource loads — <img src>,
// <script src>, <link>, <iframe> — are GETs that carry no Origin, so a hostile
// page CAN cause a no-Origin GET here. It cannot read the response (opaque to
// it), so this is not a disclosure. It is only safe because our GET routes are
// reads. THAT IS A STANDING INVARIANT: a GET route must never have a side
// effect. Put the side effect on POST, where a cross-origin request is forced
// to carry an Origin and is rejected above. PODPROMPT_LISTEN=unix closes this
// gap too, but local tcp mode depends on the invariant holding.

// Loopback only. The viewer is reached at localhost (directly, or through an
// ssh -L forward, which looks identical to the browser — that sameness is why
// the remote deployment needs no special case here). Anything else is either a
// misconfiguration or a rebinding attempt.
export const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "::1"]);

// Strip the brackets Node's URL parser keeps on IPv6 hostnames ("[::1]") so a
// single set can hold both forms.
function normalizeHostname(value) {
  if (!value) return "";
  let s = String(value).trim().toLowerCase();
  if (s.startsWith("[") && s.endsWith("]")) s = s.slice(1, -1);
  return s;
}

// A Host header is "hostname" or "hostname:port", with IPv6 bracketed. It is
// NOT a URL, so it cannot be handed to the URL parser as-is.
export function splitHostHeader(value) {
  if (value == null) return null;
  const s = String(value).trim();
  if (!s) return null;

  if (s.startsWith("[")) {
    const end = s.indexOf("]");
    if (end === -1) return null;
    const rest = s.slice(end + 1);
    if (rest && !rest.startsWith(":")) return null;
    return { hostname: s.slice(1, end).toLowerCase(), port: rest.slice(1) };
  }

  const i = s.indexOf(":");
  if (i === -1) return { hostname: s.toLowerCase(), port: "" };
  // A second colon means an unbracketed IPv6 literal, which is not a legal
  // Host. Reject rather than guess at where the address stops.
  if (s.indexOf(":", i + 1) !== -1) return null;
  return { hostname: s.slice(0, i).toLowerCase(), port: s.slice(i + 1) };
}

// "null" is a real Origin value — sandboxed iframes and file:// documents send
// it — and it must not be mistaken for an absent header.
export function parseOrigin(value) {
  if (value == null) return null;
  const s = String(value).trim();
  if (!s || s === "null") return null;
  let u;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  return { hostname: normalizeHostname(u.hostname), port: u.port, origin: u.origin.toLowerCase() };
}

// PODPROMPT_ALLOWED_ORIGINS, comma-separated. An escape hatch for a reverse
// proxy or a named tunnel host; empty and unused by default.
export function parseExtraOrigins(raw) {
  if (!raw) return [];
  return String(raw)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export function createGuard({ ports = [], extraOrigins = [] } = {}) {
  const allowedPorts = new Set(
    ports.filter((p) => p !== null && p !== undefined && p !== "").map((p) => String(p)),
  );

  const extraOriginSet = new Set();
  const extraHostnames = new Set();
  for (const raw of extraOrigins) {
    const parsed = parseOrigin(raw);
    if (!parsed) continue;
    extraOriginSet.add(parsed.origin);
    extraHostnames.add(parsed.hostname);
  }

  // Absent is allowed; see the header comment. Present must be loopback AND on
  // one of our own two ports, so a different service on the same machine
  // cannot host a page that drives us.
  function originAllowed(value) {
    if (value == null || String(value).trim() === "") return true;
    const parsed = parseOrigin(value);
    if (!parsed) return false;
    if (extraOriginSet.has(parsed.origin)) return true;
    if (!LOOPBACK_HOSTNAMES.has(parsed.hostname)) return false;
    return allowedPorts.has(parsed.port);
  }

  // Anti-DNS-rebinding. The hostname is what matters: a rebound evil.com
  // resolves to 127.0.0.1 but the browser still sends "Host: evil.com".
  //
  // The PORT is deliberately not checked. Which port a request arrived on is
  // decided by the socket that accepted it, not by a header the client wrote,
  // so checking it would re-derive a fact we already hold — and would break
  // PODPROMPT_LISTEN=unix, where there is no port at all.
  function hostAllowed(value) {
    // HTTP/1.1 requires Host. Absence means a malformed or hand-rolled client.
    if (value == null || String(value).trim() === "") return false;
    const parsed = splitHostHeader(value);
    if (!parsed) return false;
    if (extraHostnames.has(parsed.hostname)) return true;
    return LOOPBACK_HOSTNAMES.has(parsed.hostname);
  }

  // The whole control plane has exactly one principal kind. It is returned as
  // an object rather than a boolean because cross-realm messaging will need to
  // name a second one, and a boolean would have to be widened at every call
  // site on that day. See design/auth.md §9.
  function authenticate(req) {
    const headers = (req && req.headers) || {};
    if (!hostAllowed(headers.host)) return null;
    if (!originAllowed(headers.origin)) return null;
    return { kind: "local" };
  }

  // Echo the caller's own origin rather than "*". A wildcard let any page read
  // our responses; echoing restricts that to origins originAllowed() just
  // approved. Vary: Origin is unconditional — the response body may be
  // identical but the headers are not, and a cache that missed that would
  // serve one origin's CORS grant to another.
  function corsHeadersFor(req) {
    const origin = (req && req.headers && req.headers.origin) || "";
    const headers = {
      "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      Vary: "Origin",
    };
    if (origin && originAllowed(origin)) headers["Access-Control-Allow-Origin"] = origin;
    return headers;
  }

  return { authenticate, originAllowed, hostAllowed, corsHeadersFor };
}
