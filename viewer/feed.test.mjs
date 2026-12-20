// Unit tests for the feed's bulk-insertion path.
//
// THE BUG THIS GUARDS, measured rather than suspected. insertFeedItem called
// refreshJumpLatest() after every insert, and refreshJumpLatest reads
// feed.scrollHeight — which forces the browser to lay the feed out
// synchronously, right then. History replays insert one bubble at a time, so
// the largest real session here (6,875 rows, claude-code with full history)
// performed 6,875 forced layouts over a feed that grew with each one.
// Quadratic, on the main thread, with nothing painted until it finished.
//
// So these tests COUNT LAYOUT READS against a stub feed rather than asserting
// on the source text. A grep would pass the moment the call moved; only a
// count can tell you it stopped happening per-item.
//
// Run: node viewer/feed.test.mjs

import { readFileSync } from "node:fs";

let pass = 0, fail = 0;
const failures = [];
function check(name, cond, detail) {
  if (cond) { pass++; return; }
  fail++;
  failures.push(`${name}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ""}`);
}

const html = readFileSync(new URL("./viewer.html", import.meta.url), "utf8");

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

// A feed that reports how often anything forced layout. scrollHeight and
// clientHeight are the two reads that do it; both are counted so moving from
// one to the other cannot sneak past.
function makeHarness() {
  const stats = { layoutReads: 0, children: [] };
  const feed = {
    get scrollHeight() { stats.layoutReads++; return 5000; },
    get clientHeight() { stats.layoutReads++; return 800; },
    get firstChild() { return stats.children[0] || null; },
    get children() { return stats.children; },
    // Faithful to the real DOM: inserting a node that is already in the
    // tree MOVES it. A stub that merely adds would show the chrome bars
    // duplicating on every settle and blame the code for it.
    insertBefore(node, ref) {
      const had = stats.children.indexOf(node);
      if (had >= 0) stats.children.splice(had, 1);
      const at = ref ? stats.children.indexOf(ref) : stats.children.length;
      stats.children.splice(at < 0 ? stats.children.length : at, 0, node);
      return node;
    },
    appendChild(node) {
      const had = stats.children.indexOf(node);
      if (had >= 0) stats.children.splice(had, 1);
      stats.children.push(node);
      return node;
    },
  };
  // The jump bar is itself a feed item (settleFeedChrome re-asserts it at
  // the top), so it shows up in children and is filtered out of the
  // assertions below rather than pretended away.
  const jumpLatest = { id: "__jump", classList: { toggle() {} } };

  // The four functions are mutually recursive by name, so they are evaluated
  // together in one scope rather than extracted individually.
  const src = [
    bodyOf(html, "withFeedBatch"),
    bodyOf(html, "settleFeedChrome"),
    bodyOf(html, "insertFeedItem"),
    bodyOf(html, "refreshJumpLatest"),
  ].join("\n");
  // The top-of-history marker is a feed item too, and settleFeedChrome
  // places it directly after the jump bar.
  const historyTop = { id: "__top", classList: { toggle() {} } };
  const api = new Function(
    "feed", "jumpLatest", "historyTop", "JUMP_LATEST_MIN_SCREENS",
    `let feedBatchDepth = 0;\n${src}\nreturn { withFeedBatch, insertFeedItem, settleFeedChrome };`,
  )(feed, jumpLatest, historyTop, 1.2);
  stats.ids = () => stats.children.filter((c) => (c.id !== "__jump" && c.id !== "__top")).map((c) => c.id);
  stats.count = () => stats.children.filter((c) => (c.id !== "__jump" && c.id !== "__top")).length;
  return { api, stats };
}

// ── A single live message still settles immediately ──────────────────────
// The common case must not regress: one arriving bubble should update the
// jump bar now, not at some later flush that may never come.
{
  const { api, stats } = makeHarness();
  api.insertFeedItem({ id: "a" }, false);
  check("one insert outside a batch settles the chrome", stats.layoutReads > 0);
  check("and does so once, not repeatedly", stats.layoutReads <= 2, stats.layoutReads);
}

// ── THE FIX: a batch costs a constant number of layouts ──────────────────
{
  for (const n of [10, 500, 5000]) {
    const { api, stats } = makeHarness();
    api.withFeedBatch(() => {
      for (let i = 0; i < n; i++) api.insertFeedItem({ id: `m${i}` }, true);
    });
    // Two reads per settle (scrollHeight and clientHeight in one comparison),
    // once for the whole batch.
    check(`${n} inserts force a constant number of layouts`,
      stats.layoutReads <= 2, { n, reads: stats.layoutReads });
    check(`${n} inserts all land in the feed`, stats.count() === n, stats.count());
  }

  // The property stated as a property: layout cost must not scale with the
  // batch. Before the fix this ratio was 1:1.
  const small = makeHarness(); const large = makeHarness();
  small.api.withFeedBatch(() => { for (let i = 0; i < 10; i++) small.api.insertFeedItem({}, true); });
  large.api.withFeedBatch(() => { for (let i = 0; i < 4000; i++) large.api.insertFeedItem({}, true); });
  check("a 400x larger batch costs no more layouts",
    large.stats.layoutReads === small.stats.layoutReads,
    { small: small.stats.layoutReads, large: large.stats.layoutReads });
}

// ── Ordering is unchanged ────────────────────────────────────────────────
// Deferring the chrome must not change where bubbles land. A history batch
// is applied newest-first with insertTop, which is what puts it in
// chronological order; getting this wrong would reverse the transcript.
{
  const { api, stats } = makeHarness();
  const batch = ["oldest", "middle", "newest"];
  api.withFeedBatch(() => {
    for (let i = batch.length - 1; i >= 0; i--) api.insertFeedItem({ id: batch[i] }, true);
  });
  check("a front-inserted batch ends up in chronological order",
    stats.ids().join(",") === "oldest,middle,newest", stats.ids());
}
{
  const { api, stats } = makeHarness();
  api.insertFeedItem({ id: "first" }, false);
  api.insertFeedItem({ id: "second" }, false);
  check("appends still append", stats.ids().join(",") === "first,second", stats.ids());
  // The two boundary markers are the ends of the transcript and must not
  // swap: jump-to-latest first, then the top-of-history marker.
  check("the feed chrome is re-asserted in order",
    stats.children.slice(0, 2).map((c) => c.id).join(",") === "__jump,__top",
    stats.children.map((c) => c.id));
}

// ── Settling is idempotent ───────────────────────────────────────────────
// Caught by this harness rather than by reading the code: re-asserting each
// chrome bar independently puts whichever is fixed SECOND on top, so the
// pair swap places on every settle. With one settle per batch that is an
// invisible flicker; the fix is to check the arrangement as a whole.
{
  const { api, stats } = makeHarness();
  api.withFeedBatch(() => {
    for (let i = 0; i < 5; i++) api.insertFeedItem({ id: `m${i}` }, true);
  });
  const after = stats.children.map((c) => c.id).join(",");
  for (let i = 0; i < 5; i++) api.settleFeedChrome();
  check("settling repeatedly changes nothing",
    stats.children.map((c) => c.id).join(",") === after,
    { before: after, after: stats.children.map((c) => c.id).join(",") });
  check("and the two markers stay in order",
    stats.children.slice(0, 2).map((c) => c.id).join(",") === "__jump,__top",
    stats.children.map((c) => c.id));
}

// ── Reentrancy ───────────────────────────────────────────────────────────
// A batch may contain something that batches again; the inner one must not
// flush early, or the outer batch pays for a layout it was avoiding.
{
  const { api, stats } = makeHarness();
  api.withFeedBatch(() => {
    api.insertFeedItem({}, true);
    api.withFeedBatch(() => {
      for (let i = 0; i < 50; i++) api.insertFeedItem({}, true);
    });
    check("the inner batch does not flush", stats.layoutReads === 0, stats.layoutReads);
    api.insertFeedItem({}, true);
  });
  check("only the outermost batch settles", stats.layoutReads <= 2, stats.layoutReads);
}

// A throw inside a batch must still settle, or the jump bar is left stale
// and — worse — the depth counter never returns to zero, silently disabling
// the chrome for the rest of the page's life.
{
  const { api, stats } = makeHarness();
  try {
    api.withFeedBatch(() => { api.insertFeedItem({}, true); throw new Error("boom"); });
  } catch { /* expected */ }
  check("a batch that throws still settles", stats.layoutReads > 0);
  api.insertFeedItem({}, false);
  check("and the depth counter is not left stuck", stats.layoutReads > 2, stats.layoutReads);
}

// ── The caller that matters ──────────────────────────────────────────────
{
  const body = bodyOf(html, "pumpHistoryQueue");
  check("the history replay runs inside a batch",
    /withFeedBatch\(\(\) => \{[\s\S]{0,300}applyHistoryEntry/.test(body), body.slice(0, 200));
  const at = html.indexOf("streamBus.addEventListener('history-page'");
  check("every page goes through it",
    /applyHistoryPage\(Array\.isArray\(page\.entries\)/.test(html.slice(at, at + 2600)));
}

// ── Which page is allowed to prepend ─────────────────────────────────────
//
// THE BUG THIS GUARDS. Front-insertion is only correct while every arriving
// page is older than everything already on screen. A scroll-back sequence
// keeps that true by construction — each request asks for what precedes the
// last page. A background seed does not: it lands when the server's fetch
// happens to finish. Let one in while a scroll-back is outstanding and the
// seed prepends the transcript's oldest rows, the reply then prepends NEWER
// rows above them, and the feed reads out of order with nothing to show for
// it — no error, no gap, just a conversation that no longer makes sense.
//
// Behavioural rather than a grep, because the whole fix is one condition and
// a grep would pass the moment it stopped being reached.
{
  const at = html.indexOf("streamBus.addEventListener('history-page'");
  if (at < 0) throw new Error("no longer handles history-page");
  const open = html.indexOf("{", html.indexOf("e => ", at));
  let depth = 0, close = -1;
  for (let k = open; k < html.length; k++) {
    if (html[k] === "{") depth++;
    else if (html[k] === "}" && --depth === 0) { close = k; break; }
  }
  const handlerBody = html.slice(open, close + 1);

  const makeHandler = (init) => {
    const st = { applied: [], topRefreshes: 0 };
    const api = new Function(
      "applyHistoryPage", "updateHistoryTop", "st", "init",
      `let historyHasMore = init.hasMore;
       let historyOldestId = init.oldestId;
       let historyPageInFlight = init.inFlight;
       const onPage = (e) => ${handlerBody};
       return { onPage, state: () => ({ hasMore: historyHasMore,
                                        oldestId: historyOldestId,
                                        inFlight: historyPageInFlight }) };`,
    )(
      (entries) => { st.applied.push(...entries.map((x) => x.id)); },
      () => { st.topRefreshes++; },
      st, init,
    );
    return { ...api, st, send: (page) => api.onPage({ data: JSON.stringify(page) }) };
  };

  const seedPage = { kind: "seed", entries: [{ id: "old1" }], hasMore: true, oldestId: "old1" };
  const replyPage = { kind: "page", entries: [{ id: "mid1" }], hasMore: true, oldestId: "mid1" };

  // THE RACE ITSELF.
  {
    const h = makeHandler({ hasMore: true, oldestId: "cursor", inFlight: true });
    h.send(seedPage);
    check("a seed page is dropped while a scroll-back is outstanding",
      h.st.applied.length === 0, h.st.applied);
    const s = h.state();
    check("the outstanding request keeps its in-flight flag", s.inFlight === true, s);
    check("and keeps its cursor, so the reply still lands in order",
      s.oldestId === "cursor", s);
    // The reply it was waiting for still arrives and is applied normally.
    h.send(replyPage);
    check("the reply is applied once it arrives", h.st.applied.join() === "mid1", h.st.applied);
    check("and the cursor advances to it", h.state().oldestId === "mid1");
    check("and the request is no longer in flight", h.state().inFlight === false);
  }

  // The ordinary case must be untouched: a seed with nothing outstanding is
  // exactly how a late-seeded session gets its history at all.
  {
    const h = makeHandler({ hasMore: false, oldestId: null, inFlight: false });
    h.send(seedPage);
    check("a seed page with nothing outstanding is applied",
      h.st.applied.join() === "old1", h.st.applied);
    check("and sets the cursor", h.state().oldestId === "old1");
    check("and carries hasMore through", h.state().hasMore === true);
  }

  // Only a seed is ever dropped. A reply arriving while in flight IS the
  // thing we are waiting for.
  {
    const h = makeHandler({ hasMore: true, oldestId: "cursor", inFlight: true });
    h.send(replyPage);
    check("a requested page is never dropped", h.st.applied.join() === "mid1", h.st.applied);
  }

  // Defensive: an untagged page (an older server, a payload that lost the
  // field) must behave as it always did rather than being silently discarded.
  {
    const h = makeHandler({ hasMore: true, oldestId: "cursor", inFlight: true });
    h.send({ entries: [{ id: "u1" }], hasMore: false, oldestId: "u1" });
    check("an untagged page is treated as a reply, not dropped",
      h.st.applied.join() === "u1", h.st.applied);
  }

  // An empty seed page is still a seed: dropping it must not clear the flag.
  {
    const h = makeHandler({ hasMore: true, oldestId: "cursor", inFlight: true });
    h.send({ kind: "seed", entries: [], hasMore: false, oldestId: null });
    check("an empty seed page cannot clear the in-flight flag either",
      h.state().inFlight === true && h.state().hasMore === true, h.state());
  }
}

// ── Chunked apply ────────────────────────────────────────────────────────
// A page is applied across animation frames so the tab paints and stays
// responsive while it fills, instead of locking up for the whole apply. The
// total work is unchanged; only the freeze goes away.
{
  function makeApplyHarness() {
    const st = { applied: [], frames: [], feedOrder: [], scrollBottoms: 0, scrollTop: 0 };
    const feed = {
      get scrollHeight() { return 100 + st.feedOrder.length * 10; },
      get scrollTop() { return st.scrollTop; },
      set scrollTop(v) { st.scrollTop = v; },
    };
    const api = new Function(
      "feed", "feedOrder", "applyHistoryEntry", "withFeedBatch", "scrollBottom",
      "requestAnimationFrame", "cancelAnimationFrame", "HISTORY_CHUNK", "st",
      `const historyQueue = []; let historyApplyHandle = null;
       ${bodyOf(html, "applyHistoryPage")}
       ${bodyOf(html, "cancelHistoryApply")}
       ${bodyOf(html, "pumpHistoryQueue")}
       return { applyHistoryPage, cancelHistoryApply,
                pending: () => historyQueue.length,
                busy: () => historyApplyHandle !== null };`,
    )(
      feed, st.feedOrder,
      (e) => { st.applied.push(e.id); st.feedOrder.unshift(e.id); },
      (fn) => fn(),
      () => { st.scrollBottoms++; },
      (cb) => { st.frames.push(cb); return st.frames.length; },
      (id) => { st.frames[id - 1] = null; },
      5, st,
    );
    // Drive the fake compositor.
    st.flush = (max = 200) => {
      let n = 0;
      while (n++ < max) {
        const due = st.frames.splice(0);
        const live = due.filter(Boolean);
        if (!live.length) break;
        for (const cb of live) cb();
      }
      return n;
    };
    return { api, st };
  }

  // Ten entries at five per slice: the first runs immediately, the rest
  // across frames.
  {
    const { api, st } = makeApplyHarness();
    const page = Array.from({ length: 10 }, (_, i) => ({ id: `e${i}` }));
    api.applyHistoryPage(page);
    check("the first slice runs without waiting for a frame",
      st.applied.length === 5, st.applied.length);
    check("and the rest is scheduled", st.frames.length === 1);
    st.flush();
    check("every entry is eventually applied", st.applied.length === 10, st.applied.length);
    // Newest-first application, each front-inserted, is what puts the feed
    // in chronological order.
    check("entries are applied newest-first",
      st.applied.join(",") === "e9,e8,e7,e6,e5,e4,e3,e2,e1,e0", st.applied.join(","));
    check("so the feed ends up chronological",
      st.feedOrder.join(",") === "e0,e1,e2,e3,e4,e5,e6,e7,e8,e9", st.feedOrder.join(","));
    check("nothing is left pending", api.pending() === 0 && !api.busy());
  }

  // A first page lands at the newest message; later pages anchor instead,
  // or the line being read walks off-screen.
  {
    const { api, st } = makeApplyHarness();
    api.applyHistoryPage(Array.from({ length: 10 }, (_, i) => ({ id: `a${i}` })));
    st.flush();
    check("the first page scrolls to the newest message", st.scrollBottoms > 0);
    const bottoms = st.scrollBottoms;
    st.scrollTop = 0;
    api.applyHistoryPage(Array.from({ length: 10 }, (_, i) => ({ id: `b${i}` })));
    st.flush();
    check("a later page does not jump to the bottom", st.scrollBottoms === bottoms);
    check("it anchors the viewport instead", st.scrollTop > 0, st.scrollTop);
  }

  // THE ORDERING HAZARD. Two pages applied alternately would comb their
  // rows together; they must be applied strictly one after the other.
  {
    const { api, st } = makeApplyHarness();
    api.applyHistoryPage(Array.from({ length: 8 }, (_, i) => ({ id: `new${i}` })));
    api.applyHistoryPage(Array.from({ length: 8 }, (_, i) => ({ id: `old${i}` })));
    check("a second page queues behind the first", api.pending() === 2, api.pending());
    st.flush();
    check("pages are not interleaved",
      st.applied.slice(0, 8).every((id) => id.startsWith("new"))
      && st.applied.slice(8).every((id) => id.startsWith("old")),
      st.applied.join(","));
    check("and all of both arrive", st.applied.length === 16, st.applied.length);
  }

  // Switching session mid-apply must not keep painting the old transcript
  // into the new one's feed.
  {
    const { api, st } = makeApplyHarness();
    api.applyHistoryPage(Array.from({ length: 20 }, (_, i) => ({ id: `x${i}` })));
    const partial = st.applied.length;
    api.cancelHistoryApply();
    st.flush();
    check("cancelling stops the apply", st.applied.length === partial, st.applied.length);
    check("and empties the queue", api.pending() === 0 && !api.busy());
  }

  // An empty page is common — it is what a cold session gets on subscribe —
  // and must not schedule anything.
  {
    const { api, st } = makeApplyHarness();
    api.applyHistoryPage([]);
    check("an empty page schedules no work",
      st.frames.length === 0 && api.pending() === 0 && !api.busy());
  }
}

if (failures.length) {
  console.error("FAILURES:");
  for (const f of failures) console.error(`  ✗ ${f}`);
}
console.log(`feed bulk insertion: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
