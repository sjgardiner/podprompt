// Unit tests for the viewer's stream transport — the browser half of the
// WebSocket migration.
//
// THE FAILURE THIS GUARDS. The per-event handlers used to be attached to an
// EventSource that was thrown away and rebuilt on every reconnect, so
// re-attaching them each time was harmless. They now attach to a bus that
// outlives every connection. Bind them per-connect and nothing breaks until
// the first dropped connection, after which every message is applied twice —
// a duplicate bubble, a doubled token stream, and no error anywhere.
//
// The second thing worth pinning is the fallback. A viewer deployed ahead of
// its server.py will ask for a WebSocket that nobody answers; if that does
// not land on SSE by itself, the tab is simply dead, which is exactly the
// symptom this whole migration exists to remove.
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

// ── Transport selection ──────────────────────────────────────────────────
{
  const make = (settings, wsUnavailable) => new Function(
    "settings", "wsUnavailable", `${bodyOf(html, "transportMode")}; return transportMode;`,
  )(settings, wsUnavailable);

  check("websocket is the default", make({ transport: "websocket" }, false)() === "websocket");
  check("the user can choose sse", make({ transport: "sse" }, false)() === "sse");
  // The page's own experience outranks the preference: a tab that cannot
  // connect is worse than a tab on the older transport.
  check("a failed upgrade overrides the preference",
    make({ transport: "websocket" }, true)() === "sse");
  check("an unset preference still yields websocket", make({}, false)() === "websocket");
}

// ── Subscription switching ───────────────────────────────────────────────
// Switching sessions must become an unsubscribe + subscribe on a socket that
// stays up. If it reconnected instead, the migration would have bought
// nothing over SSE for the commonest action in the app.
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
  check("it carries the backend, as the SSE url did", sent[0].backend === "claude-code");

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
  // If any handler were still attached to the EventSource directly it would
  // simply never fire on the WebSocket transport — a silently half-migrated
  // viewer, which is worse than one that does not work at all.
  check("no handler is left attached to the EventSource",
    !/\bes\.addEventListener\('(message|history|history-batch|status)'/.test(body));

  // Both transports must feed the same bus, or the two paths diverge.
  const sse = bodyOf(html, "connectSse");
  check("sse re-dispatches every event type onto the bus",
    /\['message', 'history', 'history-batch', 'status'\]/.test(sse)
    && /emitStream\(type, e\.data\)/.test(sse), sse.slice(-200));
  check("emitStream uses MessageEvent so handlers keep reading e.data",
    /new MessageEvent\(event, \{ data \}\)/.test(bodyOf(html, "emitStream")));
}

// ── Connect, fallback and reconnect ──────────────────────────────────────
{
  const body = bodyOf(html, "connectWs");
  check("an already-open socket is reused rather than replaced",
    /readyState === WebSocket\.OPEN \|\| ws\.readyState === WebSocket\.CONNECTING/.test(body));
  check("a reused socket still re-points its subscription",
    /wsSubscribeCurrent\(\);/.test(body));
  check("a fresh socket forgets what it was subscribed to",
    /wsSubscribedTo = null;/.test(body));
  // THE ONE THAT MATTERS: never opened once => this server cannot do it.
  check("a socket that never opened falls back to SSE",
    /if \(!wsEverOpened\)/.test(body) && /wsUnavailable = true/.test(body)
    && /connectSse\(\)/.test(body));
  check("a socket that did open reconnects instead of falling back",
    /wsReconnectTimer = setTimeout\(connectWs, wsBackoffMs\)/.test(body));
  check("reconnect backoff grows", /wsBackoffMs \* 2/.test(body));
  check("and is capped", /WS_BACKOFF_MAX_MS/.test(body));
  // The constructor itself throws on a malformed URL or a blocked scheme.
  check("a constructor failure also falls back", /} catch \{\s*wsUnavailable = true/.test(body));

  check("connect() binds handlers before opening anything",
    /bindStreamHandlers\(\);/.test(bodyOf(html, "connect")));
  check("connect() routes on the transport",
    /transportMode\(\) === 'websocket'/.test(bodyOf(html, "connect")));

  // 'subscribed' is the WebSocket's 'open': it arrives after history has
  // been replayed, so what it gates cannot run against an empty feed.
  check("the subscribed ack gates the per-session setup",
    /frame\.event === 'subscribed'/.test(body) && /resyncTurnStatus\(\)/.test(body));
  check("meta frames are routed to the shared handler",
    /frame\.ch === 'meta'/.test(body) && /onMetaChange\(frame\.data\)/.test(body));
  // A frame for a session this tab has navigated away from can still be in
  // flight when the unsubscribe is sent.
  check("frames for an old session are dropped",
    /frame\.session !== currentSessionId/.test(body));
}

// ── The second connection must not be opened on WebSocket ────────────────
// Halving the per-tab cost is the entire point; opening /events-meta anyway
// would leave the tab on two connections and quietly undo the migration.
{
  const body = bodyOf(html, "startMetaSubscription");
  check("the meta EventSource is skipped on websocket",
    /transportMode\(\) === 'websocket'\) return;/.test(body));
  check("the skip happens before the connection is made",
    body.indexOf("transportMode()") < body.indexOf("new EventSource"));
  check("both transports share one meta handler",
    /onMetaChange\(e\.data\)/.test(html) && /function onMetaChange\(data\)/.test(html));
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

// ── Settings ─────────────────────────────────────────────────────────────
{
  check("websocket is the shipped default", /transport: 'websocket',/.test(html));
  check("the transport is selectable in the UI", /id="transport-select"/.test(html));
  check("the picker offers both transports",
    /<option value="websocket"/.test(html) && /<option value="sse"/.test(html));
  // Changing transport while a turn streams would tear down the connection
  // mid-message; saying "reload" is the only version that cannot half-apply.
  check("changing it asks for a reload rather than reconnecting live",
    /Reload to apply\./.test(html));
  check("the note reports the ACTUAL transport, not the preference",
    /wsUnavailable && settings\.transport === 'websocket'/.test(bodyOf(html, "refreshTransportNote")));
}

if (failures.length) {
  console.error("FAILURES:");
  for (const f of failures) console.error(`  ✗ ${f}`);
}
console.log(`websocket transport (client): ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
