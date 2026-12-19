// Unit tests for the viewer's live channel — the browser half of the socket.
//
// THE FAILURE THIS GUARDS. Handlers attach to a bus that outlives every
// connection, and the socket is replaced on every reconnect. Bind them per
// connect instead and nothing breaks until the first dropped connection,
// after which every message is applied twice — a duplicate bubble, a doubled
// token stream, and no error anywhere.
//
// The second is the connection ceiling itself. One socket per tab is the
// whole point; a second long-lived connection creeping back in would
// reintroduce the six-per-origin limit silently, without failing anything
// else here. Hence the "nothing but the socket" block.
//
// Run: node viewer/websocket.test.mjs

import { readFileSync } from "node:fs";

let pass = 0, fail = 0;
const failures = [];
function check(name, cond, detail) {
  if (cond) { pass++; return; }
  fail++;
  failures.push(`${name}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ""}`);
}

const html = readFileSync(new URL("./viewer.html", import.meta.url), "utf8");
const py = readFileSync(new URL("./server.py", import.meta.url), "utf8");

function bodyOf(text, name) {
  let i = text.indexOf(`function ${name}(`);
  if (i < 0) throw new Error(`no longer defines ${name}()`);
  if (text.slice(i - 6, i) === "async ") i -= 6;
  let parens = 0, open = -1;
  for (let k = text.indexOf("(", i); k < text.length; k++) {
    if (text[k] === "(") parens++;
    else if (text[k] === ")" && --parens === 0) { open = text.indexOf("{", k); break; }
  }
  let depth = 0;
  for (let k = open; k < text.length; k++) {
    if (text[k] === "{") depth++;
    else if (text[k] === "}" && --depth === 0) return text.slice(i, k + 1);
  }
  throw new Error(`unbalanced braces reading ${name}()`);
}

// ── Subscription switching ───────────────────────────────────────────────
// Switching sessions must be an unsubscribe + subscribe on a socket that
// stays up. Tearing the connection down and rebuilding it would make the
// commonest action in the app its most expensive one.
{
  const run = (currentSessionId, wsSubscribedTo, readyState = 1) => {
    const sent = [];
    const ws = { readyState, send: (s) => sent.push(JSON.parse(s)) };
    new Function(
      "ws", "currentSessionId", "wsSubscribedTo", "WebSocket", "backendForCurrentSession",
      `${bodyOf(html, "wsSubscribeCurrent")}; return wsSubscribeCurrent;`,
    )(ws, currentSessionId, wsSubscribedTo, { OPEN: 1 }, () => "claude-code")();
    return sent;
  };

  let sent = run("sess-A", null);
  check("a first subscription sends exactly one frame", sent.length === 1, sent);
  check("it subscribes to the current session",
    sent[0].t === "subscribe" && sent[0].session === "sess-A", sent[0]);
  // The server needs it to resolve a session it has not seen before.
  check("it carries the backend", sent[0].backend === "claude-code");

  sent = run("sess-B", "sess-A");
  check("switching unsubscribes first", sent[0].t === "unsubscribe" && sent[0].session === "sess-A", sent[0]);
  check("then subscribes to the new session",
    sent[1].t === "subscribe" && sent[1].session === "sess-B", sent[1]);
  check("and sends nothing else", sent.length === 2, sent);

  // Re-subscribing to what we already watch would make the server replay
  // the whole transcript again for no reason.
  check("re-subscribing to the same session is a no-op", run("sess-A", "sess-A").length === 0);
  // A socket that is still connecting must not be written to.
  check("nothing is sent before the socket is open", run("sess-A", null, 0).length === 0);
}

// ── Handler binding ──────────────────────────────────────────────────────
{
  const body = bodyOf(html, "bindStreamHandlers");
  check("binding is guarded against running twice",
    /if \(streamHandlersBound\) return;/.test(body));
  check("the guard is set before any listener is attached",
    body.indexOf("streamHandlersBound = true") < body.indexOf("streamBus.addEventListener"));
  for (const type of ["message", "history", "history-batch", "status"]) {
    check(`the ${type} handler is on the bus`,
      body.includes(`streamBus.addEventListener('${type}'`));
  }
  // Nothing may attach to a socket directly: a handler bound to one would
  // stop firing the first time that socket was replaced.
  check("no handler is attached to a connection",
    !/\b(es|ws)\.addEventListener\('(message|history|history-batch|status)'/.test(body));
}

// ── Connect and reconnect ───────────────────────────────────────────────
{
  const body = bodyOf(html, "connectWs");
  check("an already-open socket is reused rather than replaced",
    /readyState === WebSocket\.OPEN \|\| ws\.readyState === WebSocket\.CONNECTING/.test(body));
  check("a reused socket still re-points its subscription",
    /wsSubscribeCurrent\(\);/.test(body));
  check("a fresh socket forgets what it was subscribed to",
    /wsSubscribedTo = null;/.test(body));

  // EVERY close retries. There is no terminal failure to detect: a server
  // that is not answering now — restarting, redeploying, not up yet — is one
  // that may answer in a moment, and a client that gave up would have to be
  // reloaded by hand to notice it came back.
  check("every close schedules a reconnect",
    /wsReconnectTimer = setTimeout\(connectWs, wsBackoffMs\)/.test(body));
  check("nothing gives up permanently",
    !/wsEverOpened|wsUnavailable|fall ?back/i.test(body), body.slice(0, 160));
  check("reconnect backoff grows", /wsBackoffMs \* 2/.test(body));
  check("and is capped", /WS_BACKOFF_MAX_MS/.test(body));
  check("a successful open resets the backoff", /wsBackoffMs = 1000/.test(body));

  check("connect() binds handlers before opening anything",
    /bindStreamHandlers\(\);/.test(bodyOf(html, "connect")));

  // 'subscribed' is what the per-session setup waits on: it arrives after
  // the subscription is live, so it cannot fire for a session being left.
  check("the subscribed ack gates the per-session setup",
    /frame\.event === 'subscribed'/.test(body) && /resyncTurnStatus\(\)/.test(body));
  check("meta frames are routed to the shared handler",
    /frame\.ch === 'meta'/.test(body) && /onMetaChange\(frame\.data\)/.test(body));
  // A frame for a session this tab has navigated away from can still be in
  // flight when the unsubscribe is sent.
  check("frames for an old session are dropped",
    /frame\.session !== currentSessionId/.test(body));
}

// ── Nothing but the socket ──────────────────────────────────────────────
// One transport, one connection per tab. A second long-lived connection
// creeping back — a second socket, or an EventSource someone reaches for out
// of habit — would quietly reintroduce the six-per-origin ceiling this exists
// to escape, and would do it without failing any other test here.
{
  check("the viewer opens no EventSource at all", !/new EventSource/.test(html));
  check("no transport branch survives",
    !/transportMode|connectSse|wsUnavailable/.test(html));
  check("the server serves no /events route", !/path == "\/events/.test(py));
  check("and keeps no per-session subscriber lists", !/meta_clients|"clients": \[\]/.test(py));
  // WebSocket is the only thing the viewer opens a long-lived connection on.
  const sockets = html.match(/new WebSocket\(/g) || [];
  check("exactly one place opens a socket", sockets.length === 1, sockets.length);
  check("both channels ride it",
    /ch === 'meta'/.test(html) && /ch: *"session"|"ch": channel/.test(html + py));
}

// ── Client and server must agree on the envelope ─────────────────────────
// Two files, one wire format. Nothing else forces them to match.
{
  check("the server sends ch/event/session/data",
    /"ch": channel, "event": event, "session": session, "data": data/.test(py));
  check("the client reads the same four fields",
    /frame\.ch/.test(html) && /frame\.event/.test(html)
    && /frame\.session/.test(html) && /frame\.data/.test(html));
  check("the client subscribes with the verb the server handles",
    /kind == "subscribe"/.test(py) && /t: 'subscribe'/.test(html));
  check("and unsubscribes with the verb the server handles",
    /kind == "unsubscribe"/.test(py) && /t: 'unsubscribe'/.test(html));
  check("the server's ack is the event the client waits for",
    /"subscribed"/.test(py) && /'subscribed'/.test(html));
}

// ── No transport setting ────────────────────────────────────────────────
// A setting with one correct answer is a trap, not a feature: the only
// alternative it could offer is the ceiling the socket exists to avoid.
{
  check("no transport picker in the settings panel", !/id="transport-select"/.test(html));
  check("no stored transport preference", !/transport: 'websocket'|transport: 'sse'/.test(html));
  check("no Connection settings group", !/settings-group-title">Connection/.test(html));
}

if (failures.length) {
  console.error("FAILURES:");
  for (const f of failures) console.error(`  ✗ ${f}`);
}
console.log(`websocket transport (client): ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
