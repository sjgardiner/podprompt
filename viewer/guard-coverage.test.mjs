// Every route is behind the guard, structurally.
//
// Run: node viewer/guard-coverage.test.mjs
//
// THE ROT THIS GUARDS. The guard used to be `requireControl(req)`, called
// per route and returning `true`. Routes opted IN by remembering to call it,
// and the count at the point this was written was:
//
//     27 POST routes in driver.mjs
//      7 routed through requireControl()
//     20 not routed through it at all
//
// The 20 included /prompt, /permission-response, /auto-approve and /delegate
// — the entire dangerous surface. Nobody decided that; each route was simply
// written without the call, and nothing noticed. A scheme whose failure mode
// is "silently unauthenticated" will fail that way again.
//
// So the guard now runs ONCE, before routing, and these tests assert that
// shape rather than any route's behaviour: the check happens before the first
// route match, and the wildcard CORS header that made the original exposure
// readable is gone from both servers. Adding a route can no longer leave it
// unguarded, because routes are not where guarding happens any more.
//
// Source-level rather than live: standing the driver up needs the Agent SDK,
// an OpenCode binary and two ports, and what is being checked is a structural
// property of the file that a running server could only sample one route at a
// time.

import { readFileSync } from "node:fs";
import nodePath from "node:path";
import { fileURLToPath } from "node:url";

const here = nodePath.dirname(fileURLToPath(import.meta.url));
const driver = readFileSync(nodePath.join(here, "driver.mjs"), "utf8");
const server = readFileSync(nodePath.join(here, "server.py"), "utf8");
const plugin = readFileSync(nodePath.join(here, "opencode-plugin.ts"), "utf8");

let pass = 0, fail = 0;
const failures = [];
function check(name, cond, detail) {
  if (cond) { pass++; return; }
  fail++;
  failures.push(`${name}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ""}`);
}

// ── driver.mjs: the guard precedes all routing ──────────────────────────────
{
  const handlerAt = driver.indexOf("const server = createServer(");
  check("the request handler is found", handlerAt !== -1);

  const body = driver.slice(handlerAt);
  const guardAt = body.indexOf("guard.authenticate(req)");
  const rejectAt = body.indexOf('res.writeHead(403');
  const firstRouteAt = body.search(/req\.method === "(?:GET|POST)"/);

  check("the handler calls the guard", guardAt !== -1);
  check("the handler rejects with 403", rejectAt !== -1);
  check("a route match exists to compare against", firstRouteAt !== -1);

  check("the guard runs BEFORE the first route match",
    guardAt !== -1 && firstRouteAt !== -1 && guardAt < firstRouteAt,
    { guardAt, firstRouteAt });
  check("the rejection also precedes the first route match",
    rejectAt !== -1 && firstRouteAt !== -1 && rejectAt < firstRouteAt,
    { rejectAt, firstRouteAt });

  // The body must not be read before the verdict: a simple cross-origin POST
  // never preflights, so consuming its body before deciding would mean the
  // request had already been acted on in every way that matters.
  const readBodyAt = body.indexOf("await readBody(req)");
  check("no request body is read before the guard's verdict",
    readBodyAt === -1 || readBodyAt > rejectAt, { readBodyAt, rejectAt });

  // Informational, and the number that made the old scheme's failure visible.
  const routes = new Set(driver.match(/path === "\/[a-z0-9-]+"/g) || []);
  check("routes are still numerous enough for per-route opt-in to be a bad idea",
    routes.size >= 20, { routes: routes.size });
}

// ── /ws, where the guard stopped being defence in depth ─────────────────────
//
// CORS DOES NOT APPLY TO WEBSOCKETS. For every other route here the browser's
// same-origin policy is a second line behind the guard; for this one there is
// no second line at all. Any page on the internet may open a socket to this
// port, and the only thing that refuses it is the Origin check the handshake
// carries — so the structural property asserted above ("the guard runs before
// routing") is what keeps every transcript on this machine private, rather
// than merely tidy.
{
  const wsAt = server.indexOf('path == "/ws"');
  check("server.py routes /ws", wsAt !== -1);
  const getAt = server.indexOf("def do_GET(self):");
  check("/ws is matched inside do_GET, after its guard", wsAt > getAt, { wsAt, getAt });

  // The upgrade must be refused unless it really is one. A browser that
  // follows a link to /ws, or a curl probe, must not be handed a socket.
  const wsBlock = server.slice(wsAt, wsAt + 2000);
  check("a non-upgrade request to /ws is rejected",
    /"websocket" not in upgrade or not key or version != "13"/.test(wsBlock), wsBlock.slice(0, 120));

  // The handshake replies 101 by hand, so it bypasses send_response —
  // which is exactly why it must sit downstream of the guard rather than
  // being reachable some other way.
  check("the 101 is written only after the version check",
    wsBlock.indexOf("101 Switching Protocols") > wsBlock.indexOf('version != "13"'));
}

// ── The wildcard is gone ────────────────────────────────────────────────────
{
  check("driver.mjs sends no wildcard CORS header",
    !/Access-Control-Allow-Origin["'\s,]+\*/.test(driver));
  check("server.py sends no wildcard CORS header",
    !/Access-Control-Allow-Origin["'\s,]+\*/.test(server));
}

// ── server.py: both entry points guard first ────────────────────────────────
{
  for (const method of ["do_GET", "do_POST"]) {
    const at = server.indexOf(`def ${method}(self):`);
    check(`${method} exists`, at !== -1);
    if (at === -1) continue;
    // The guard must be the first statement, not merely present somewhere.
    const firstStatements = server.slice(at, at + 400);
    check(`${method} calls the guard before anything else`,
      /def \w+\(self\):\n(?:\s*"""[\s\S]*?"""\n)?\s*if not self\.guard\(\):\n\s*return\n/.test(firstStatements),
      firstStatements.split("\n").slice(0, 4));
  }

  check("the guard helper exists", server.includes("def guard(self):"));
  check("server.py echoes the caller's origin rather than wildcarding",
    server.includes('self.send_header("Access-Control-Allow-Origin", origin)'));
}

// ── The dead token is gone everywhere ───────────────────────────────────────
{
  // It was minted, injected and sent, and never verified — a credential in
  // appearance only. Its absence is asserted so it cannot drift back in as
  // "the auth we already have".
  const liveCode = (src) => src
    .split("\n")
    .filter((l) => !/^\s*(\/\/|#|\*)/.test(l))
    .join("\n");

  check("driver.mjs no longer mints or injects a token",
    !liveCode(driver).includes("PODPROMPT_TOKEN"));
  check("the plugin no longer sends X-PodPrompt-Token",
    !liveCode(plugin).includes("X-PodPrompt-Token"));
  check("the plugin no longer reads PODPROMPT_TOKEN",
    !liveCode(plugin).includes("PODPROMPT_TOKEN"));

  // The OpenCode server password is a different thing and must SURVIVE: it is
  // actually checked, by `opencode serve`, on every request the driver makes.
  check("the OpenCode server password is untouched",
    driver.includes("OPENCODE_SERVER_PASSWORD"));
}

console.log(`guard coverage: ${pass} passed, ${fail} failed`);
for (const f of failures) console.log(`  FAIL ${f}`);
process.exit(fail ? 1 : 0);
