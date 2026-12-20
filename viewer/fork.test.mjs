// Unit tests for fork_session — branching a session into copies that carry
// its history identically up to a chosen point.
//
// THE FAILURE THIS WHOLE FEATURE IS ONE MISTAKE AWAY FROM. A fork is only
// worth anything if the branches are genuinely identical at the split: the
// point of asking one question across ten of them is that the only thing
// differing is the sampling. Two bugs would quietly destroy that while
// leaving everything apparently working:
//
//   1. Copying a transcript that is still being written. A session mid-turn
//      ends in a tool_use with no tool_result, and a branch cut there cannot
//      be resumed at all — the API rejects the unanswered call. Self-forking
//      is ALWAYS mid-turn, because the fork_session call is itself a step of
//      the caller's own turn. forkBoundaryFor exists for exactly this, and
//      most of what follows tests it.
//
//   2. Treating a fork as a brand-new session. Its transcript exists on disk
//      before its first turn, which no other session PodPrompt creates can
//      say, so the create-vs-resume guess in claude-code's runTurn would get
//      it wrong every time — eight doomed subprocesses for a fan of eight.
//
// Everything is read out of the shipped files at run time, so there is no
// copy here to drift away from the real thing.
//
// Run: node viewer/fork.test.mjs

import {
  closeSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";

let pass = 0, fail = 0;
const failures = [];
function check(name, cond, detail) {
  if (cond) { pass++; return; }
  fail++;
  failures.push(`${name}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ""}`);
}

const src = readFileSync(new URL("./driver.mjs", import.meta.url), "utf8");
const html = readFileSync(new URL("./viewer.html", import.meta.url), "utf8");
const cc = readFileSync(new URL("./backends/claude-code.mjs", import.meta.url), "utf8");
const oc = readFileSync(new URL("./backends/opencode.mjs", import.meta.url), "utf8");
const ocPlugin = readFileSync(new URL("./opencode-plugin.ts", import.meta.url), "utf8");

// Keeps a leading `async`, unlike the copy in delegate.test.mjs — the one
// function here most worth testing is async, and dropping the keyword makes
// the extracted source a syntax error rather than a wrong answer.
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

// The opencode backend declares some helpers as arrow consts inside its
// factory, which bodyOf cannot see. Same idea, different shape.
function arrowConstOf(text, name) {
  const i = text.indexOf(`const ${name} = (`);
  if (i < 0) throw new Error(`no longer defines ${name}`);
  const open = text.indexOf("{", i);
  let depth = 0;
  for (let k = open; k < text.length; k++) {
    if (text[k] === "{") depth++;
    else if (text[k] === "}" && --depth === 0) return text.slice(i, k + 1);
  }
  throw new Error(`unbalanced braces reading ${name}`);
}

// ── forkBoundaryFor: where a branch is allowed to be cut ─────────────────
//
// Lifted out with its history source stubbed, so these are real assertions
// about the shipped logic rather than a restatement of it.
{
  const makeBoundary = (history) => new Function(
    "forkHistoryFor", "isForkBoundaryRow",
    `${bodyOf(src, "forkBoundaryFor")}; return forkBoundaryFor;`,
  )(async () => history, new Function(`${bodyOf(src, "isForkBoundaryRow")}; return isForkBoundaryRow;`)());

  // A settled conversation: two complete exchanges, each with the
  // thinking-then-text split a real claude-code transcript has.
  const settled = [
    { role: "user", id: "u1", text: "one" },
    { role: "thinking", id: "t1-thinking-0", text: "hmm" },
    { role: "assistant", id: "a1", text: "first" },
    { role: "user", id: "u2", text: "two" },
    { role: "assistant", id: "a2", text: "second" },
  ];

  // The same conversation with a third turn in flight: the user's prompt is
  // recorded and a tool call has been made, but nothing has answered it.
  // This is the shape that must never be copied whole.
  const live = [
    ...settled,
    { role: "user", id: "u3", text: "three" },
    { role: "tool", id: "call_abc", text: "fork_session(...)" },
  ];

  {
    const r = await makeBoundary(settled)("s", {});
    check("an idle source with no boundary copies everything", r.ok && r.id === null, r);
  }
  {
    const r = await makeBoundary([])("s", {});
    check("an empty source is refused", !r.ok && r.reason === "empty-source", r);
  }

  // THE CENTRAL ONE. Cutting a live transcript must land before the turn in
  // flight — on a2, the last thing that was actually finished — and never on
  // u3 (which would carry half a turn) or call_abc (not a message at all).
  {
    const r = await makeBoundary(live)("s", { excludeLiveTurn: true });
    check("a live source cuts before the turn in flight", r.ok && r.id === "a2", r);
  }
  {
    const r = await makeBoundary(live)("s", { excludeLiveTurn: true });
    check("a live source never cuts on an unanswered tool call", r.id !== "call_abc", r);
  }
  // A session on its very first turn has no completed exchange to branch
  // from, and a branch of nothing is just a new chat.
  {
    const r = await makeBoundary([
      { role: "user", id: "u1", text: "one" },
      { role: "tool", id: "call_x", text: "..." },
    ])("s", { excludeLiveTurn: true });
    check("a first turn in flight has nothing to branch", !r.ok && r.reason === "no-boundary", r);
  }

  // THE SECOND HAZARD, found by forking a real session rather than by
  // reading the code. An assistant message carrying both text and a
  // tool_use takes the tool_use with it when cut — and a tool_use with no
  // tool_result cannot be resumed at all. So an assistant row with a tool
  // row after it is NOT a boundary, however much it looks like one.
  {
    const withTools = [
      { role: "user", id: "u1", text: "do it" },
      { role: "assistant", id: "a1", text: "I'll look" },
      { role: "tool", id: "call_1", text: "Read(...)" },
      { role: "assistant", id: "a2", text: "done" },
      { role: "user", id: "u2", text: "thanks" },
      { role: "assistant", id: "a3", text: "welcome" },
    ];
    // Refused outright here rather than snapped, because a1 is the first
    // assistant row and nothing before it is a completed turn. Either
    // answer is safe; cutting AT a1 is the one that is not.
    const r = await makeBoundary(withTools)("s", { entryId: "a1" });
    check("an assistant row with a pending tool call is never the cut", r.id !== "a1", r);
    check("and a tool row is never the cut either", r.id !== "call_1", r);

    const r2 = await makeBoundary(withTools)("s", { entryId: "a2" });
    check("the turn's final assistant row IS a boundary", r2.ok && r2.id === "a2", r2);
    const r3 = await makeBoundary(withTools)("s", {});
    check("an idle source with tool use still copies everything", r3.ok && r3.id === null, r3);
  }

  // Boundaries by POSITION, which is how a model names one (read_session
  // shows it numbers). Positions count every row, including the ones the
  // viewer hides.
  {
    const r = await makeBoundary(settled)("s", { entryNumber: 3 });
    check("entry 3 resolves to the row at index 2", r.ok && r.id === "a1", r);
  }
  {
    // Entry 2 is a thinking row — the exact row a live fork landed on
    // before this rule existed, producing a branch whose transcript ended
    // mid-turn. There is no safe cut before it, so this is a refusal.
    const r = await makeBoundary(settled)("s", { entryNumber: 2 });
    check("a thinking row before any complete turn is refused",
      !r.ok && r.reason === "no-boundary", r);
  }
  {
    // A user row is not itself a boundary: cutting inclusively there leaves
    // the branch holding an unanswered prompt. Snapping back means "branch
    // from just before I said that", which is what forking from a message
    // means anyway.
    const r = await makeBoundary(settled)("s", { entryId: "u2" });
    check("a user row snaps back to the previous completed turn", r.ok && r.id === "a1", r);
  }
  {
    const r = await makeBoundary(settled)("s", { entryNumber: 99 });
    check("an out-of-range entry number is refused", !r.ok && r.reason === "bad-boundary", r);
  }
  {
    // A self-forking caller reads its own entry numbers out of read_session,
    // which shows it the live turn too. Asking for a boundary inside that
    // turn is an easy mistake and the nearest safe cut is what was meant.
    const r = await makeBoundary(live)("s", { entryNumber: 7, excludeLiveTurn: true });
    check("a boundary inside the live turn is clamped, not refused", r.ok && r.id === "a2", r);
  }

  // Boundaries by ID, which is how the browser names one — it holds a
  // bubble id, and that IS the transcript entry's id.
  {
    const r = await makeBoundary(settled)("s", { entryId: "a1" });
    check("a boundary by entry id resolves to that row", r.ok && r.id === "a1", r);
  }
  {
    const r = await makeBoundary(settled)("s", { entryId: "nope" });
    check("an unknown entry id is refused", !r.ok && r.reason === "bad-boundary", r);
  }

  // The claude-code backend has to translate whatever the driver picked
  // into a transcript uuid, because getSessionHistory labels an assistant
  // row with its LIVE BUBBLE id when this process streamed it — so the same
  // row is keyed differently depending on whether anyone was watching.
  {
    const paired = new Map([["uuid-real", { text: "bubble-7", thinking: ["bubble-6"] }]]);
    const toUuid = new Function(
      "uuidToBubbleId", `${arrowConstOf(cc, "transcriptUuidOfEntryId")}; return transcriptUuidOfEntryId;`,
    )(paired);
    check("a live bubble id maps back to its transcript uuid",
      toUuid("bubble-7") === "uuid-real");
    check("a paired thinking id maps back too", toUuid("bubble-6") === "uuid-real");
    check("an unstreamed row's id is already a uuid", toUuid("uuid-other") === "uuid-other");
    check("the derived thinking fallback is unwound",
      toUuid("uuid-xyz-thinking-2") === "uuid-xyz");
    check("null stays null", toUuid(null) === null);
  }
  {
    const r = await makeBoundary(live)("s", { entryId: "call_abc", excludeLiveTurn: true });
    check("an entry id inside the live turn is clamped too", r.ok && r.id === "a2", r);
  }
}

// ── noteFanout counts the whole fan ──────────────────────────────────────
//
// A fork of eight is eight sessions. Charged as one, `count: 8` would walk
// straight through a cap of 8 eight times over.
{
  const noteFanout = new Function(
    "FANOUT_CAP_PER_TURN", `${bodyOf(src, "noteFanout")}; return noteFanout;`,
  )(8);

  const state = {};
  check("a fan of 8 fits exactly", noteFanout(state, 8).ok);
  check("a ninth session does not", !noteFanout(state, 1).ok);

  // The single-argument behaviour every existing caller relies on is
  // unchanged.
  const s2 = {};
  for (let i = 0; i < 8; i++) check(`single spawn ${i + 1} allowed`, noteFanout(s2).ok);
  check("the ninth single spawn is capped", noteFanout(s2).reason === "fanout-cap");

  const s3 = {};
  check("a fan larger than the cap is refused outright", !noteFanout(s3, 9).ok);
}

// ── describeForkReceipt ──────────────────────────────────────────────────
//
// What the model reads back. A receipt a model cannot interpret gets
// retried, which for forking means paying for the whole fan twice.
{
  const describeForkReceipt = new Function(
    "describeReceipt", `${bodyOf(src, "describeForkReceipt")}; return describeForkReceipt;`,
  )(() => "FELL THROUGH");

  const ok = describeForkReceipt({
    ok: true, source: "@trunk", backend: "claude-code", prompted: false, awaited: false,
    branches: [{ handle: "@trunk-fork-1" }, { handle: "@trunk-fork-2" }], failed: 0,
  });
  check("success names every branch", ok.includes("@trunk-fork-1") && ok.includes("@trunk-fork-2"), ok);
  check("an unprompted fork says the branches are idle", /idle/i.test(ok), ok);

  const awaited = describeForkReceipt({
    ok: true, source: "@trunk", backend: "claude-code", prompted: true, awaited: true,
    forkPoint: "a1", failed: 0,
    branches: [{ handle: "@a", started: true, outcome: "completed", text: "yes" }],
  });
  check("an awaited fork returns the answer", awaited.includes("yes"), awaited);
  check("a split point is described as partial history", /up to the split/.test(awaited), awaited);

  // Every refusal this tool can produce must say something specific. The
  // generic fallback is a bug, not a default.
  for (const r of [
    { reason: "cannot-fork", backend: "opencode" },
    { reason: "count-range", max: 8 },
    { reason: "prompt-conflict" },
    { reason: "source-busy", session: "@other" },
    { reason: "empty-source" },
    { reason: "no-boundary" },
    { reason: "bad-boundary", entries: 12 },
    { reason: "fork-failed", error: "disk full" },
    { reason: "fork-budget", need: 8, remaining: 2 },
    { reason: "depth-cap", max: 6 },
    { reason: "fanout-cap", cap: 8 },
  ]) {
    const text = describeForkReceipt({ ok: false, ...r });
    check(`"${r.reason}" is explained`, text !== "FELL THROUGH" && text.length > 10, { r, text });
  }

  // Shared refusals still come from the one shared table, so the two tools
  // never explain the same thing two different ways.
  check("an unshared reason falls through to describeReceipt",
    describeForkReceipt({ ok: false, reason: "not-messageable" }) === "FELL THROUGH");
}

// ── The branches must not be mistaken for new sessions ───────────────────
{
  check("toolFork pre-seeds bootstrapped", /bootstrapped: true/.test(bodyOf(src, "toolFork")));
  check("getSessionState honours the bootstrapped pre-seed",
    /pre\.bootstrapped\) s\.bootstrapped = true/.test(src));
  check("the preSeeds map documents the field", /autoApprove\?, bootstrapped\? \}/.test(src));
}

// ── Lineage: a branch is a parent-edge child of kind "fork" ──────────────
//
// This is what buys the nesting, the cascade and the cwd/auto-approve
// inheritance without a line of fork-specific code in any of them. The two
// predicates must stay kind-blind for it to keep working.
{
  const body = bodyOf(src, "toolFork");
  check("branches register as parent-edge children", /parent: sourceId/.test(body));
  check("branches are kind 'fork'", /childKind: "fork"/.test(body));
  check("branches record where they were cut from", /forkedFrom: sourceId/.test(body));
  check("branches record the split point", /forkPoint: boundary\.id/.test(body));

  const reg = bodyOf(src, "registerChildSession");
  check("registerChildSession carries forkedFrom explicitly", /forkedFrom: prev\.forkedFrom/.test(reg));
  check("registerChildSession carries forkPoint explicitly", /forkPoint: prev\.forkPoint/.test(reg));

  // isTreeChild tests ONLY for "native-task"; anything else lands on the
  // tree side. If that ever became an allow-list, forks would vanish from
  // the session list with no error anywhere.
  check("isTreeChild still excludes only native-task",
    /childKind !== "native-task"/.test(bodyOf(src, "isTreeChild")));
  check("isRosterChild still matches only native-task",
    /childKind === "native-task"/.test(bodyOf(src, "isRosterChild")));

  // The driver has to tell the browser what kind each child is, or the
  // session list cannot say "branch" where it used to say "delegated".
  check("/sessions stamps childKind on every row", /s_\.childKind = parentId/.test(src));
  check("/sessions stamps forkPoint", /s_\.forkPoint = rel_\?\.forkPoint/.test(src));
}

// ── Metering ─────────────────────────────────────────────────────────────
{
  const body = bodyOf(src, "toolFork");
  check("the fan-out cap is charged for the whole fan", /noteFanout\(callerState, wantCount\)/.test(body));
  check("the budget is pre-checked before any charge", /remaining < wantCount/.test(body));
  check("an unprompted fork charges nothing", body.indexOf("metered && prompting") > 0);

  // A branch's own turn must not be charged again — toolFork already paid.
  check("'fork' is a send-side-metered turn source",
    /source === "peer" \|\| source === "delegate" \|\| source === "fork"/.test(src));

  // A human clicking Fork is the input the autonomy gate measures the
  // absence of, not an instance of it.
  check("the user's route is unmetered", /metered: false/.test(src));
  check("user-started branch turns are userDirected",
    /metered \? \{\} : \{ userDirected: true \}/.test(body));
}

// ── Cross-backend forking is refused by construction ─────────────────────
//
// There is no way to move a transcript between backends that preserves it,
// so the only honest options were an exact fork on one backend or a lossy
// replay pretending to be one. The tool must not even offer the choice.
{
  const body = bodyOf(src, "toolFork");
  check("the backend comes from the source, never an argument",
    /resolvedBackendId\(sourceId\)/.test(body));
  check("fork_session takes no backend argument", !/^\s*backend[,:]/m.test(
    body.slice(body.indexOf("{"), body.indexOf(")"))));
  check("a backend that cannot fork is refused", /reason: "cannot-fork"/.test(body));
  for (const [name, text] of [["claude-code", cc], ["opencode", ocPlugin]]) {
    const decl = text.slice(text.indexOf("fork_session"));
    const head = decl.slice(0, 1400);
    check(`${name}'s description says branches stay on one backend`,
      /cannot move between backends|same backend|source's backend/i.test(head), head.slice(0, 200));
  }
}

// ── An empty fork is a failed read, never an answer ──────────────────────
//
// Both backends return [] rather than throwing on an id they cannot place,
// deliberately: a brand-new session that has never been prompted is
// indistinguishable from a misrouted lookup from the backend's own point of
// view. A fork is the exception that can be judged — the SDK will not branch
// a session with no messages, so its transcript exists before its first turn
// and an empty read is always the lookup having gone to the wrong place.
//
// It matters because server.py SEALS a session on one empty 200 with a known
// backend, irreversibly for the life of the process. That is what left a
// 22,243-row branch blank through every reload until the viewer restarted.
{
  const route = src.slice(src.indexOf('path === "/session-history"'));
  const body = route.slice(0, route.indexOf("res.writeHead(200"));
  check("the route refuses an empty history for a fork",
    /history\.length === 0\s*\n?\s*&& sessionRelations\[sessionId\]\?\.childKind === "fork"/.test(body),
    body.slice(-900));
  check("and refuses it with 502, the same clean failure as a throw",
    /childKind === "fork"\)\s*\{[\s\S]{0,400}?res\.writeHead\(502/.test(body));
  check("the refusal is keyed off the durable relation, not the in-memory pre-seed",
    !/preSeeds\.get\(sessionId\)\?\.bootstrapped/.test(body));
  check("an ordinary session reading empty is still served as an empty history",
    /Array\.isArray\(history\) && history\.length === 0/.test(body)
    && !/history\.length === 0\)\s*\{\s*\n\s*res\.writeHead\(502/.test(body));
}

// ── Both backends implement the contract ─────────────────────────────────
{
  check("claude-code imports the SDK's forkSession", /forkSession as sdkForkSession/.test(cc));
  check("claude-code exposes forkSession", /async forkSession\(sessionId, \{/.test(cc));
  check("claude-code takes the SDK's id rather than minting one",
    /const \{ sessionId: forkId \} = await sdkForkSession/.test(cc));
  check("claude-code normalises the boundary before passing it on",
    /upToMessageId: transcriptUuidOfEntryId\(boundaryEntryId\)/.test(cc));

  // ── A BRANCH MUST BE READABLE BEFORE IT HAS EVER RUN A TURN ───────────
  //
  // This is the one property no other session kind has, and the one that
  // broke. Every history read resolves a project folder through
  // cwdForSession, whose middle term is an index built ONCE at construction
  // by discoverProjects() and never rescanned. Ordinary sessions never
  // notice: they have run a turn, so runTurn's state supplies a cwd that
  // arrives as fallbackCwd. A fork that nobody has prompted yet has no
  // state at all, so if its id is not in the index the lookup silently
  // yields cwdRoot — and a branch of a trunk living in a subdirectory reads
  // as EMPTY, with its transcript intact in the folder next door.
  {
    const makeIndex = () => ({ sessionIdToCwd: new Map([["trunk", "/workspace/analysis"]]) });
    const build = (knownProjects, cwdRoot) => new Function(
      "knownProjects", "cwdRoot",
      `${bodyOf(cc, "cwdForSession")}; return cwdForSession;`,
    )(knownProjects, cwdRoot);

    const idx = makeIndex();
    const cwdForSession = build(idx, "/workspace");

    check("a session the startup scan found resolves to its own project",
      cwdForSession("trunk", null) === "/workspace/analysis");
    check("an in-memory cwd outranks the index",
      cwdForSession("trunk", "/workspace/other") === "/workspace/other");
    // The hazard, pinned so it cannot be mistaken for correct behaviour.
    check("an id the scan never saw falls back to the root",
      cwdForSession("branch", null) === "/workspace");
    check("...which is the WRONG folder when the trunk is in a subdirectory",
      cwdForSession("branch", null) !== cwdForSession("trunk", null));

    // What forkSession now does at creation time closes exactly that gap.
    idx.sessionIdToCwd.set("branch", cwdForSession("trunk", null));
    check("a branch registered at fork time resolves with no turn and no state",
      cwdForSession("branch", null) === "/workspace/analysis");
    check("and lands in the same project as its trunk",
      cwdForSession("branch", null) === cwdForSession("trunk", null));
  }

  // ── Finding a project's cwd without reading the whole project ─────────
  //
  // firstRecordedCwd answers one question — which directory did this folder's
  // sessions run in — and its answer decides whether the folder is indexed at
  // all. A folder it reports nothing for is skipped by discoverProjects, so
  // every session in it loses its cwd, which is the same blank-transcript
  // failure from the other end.
  //
  // It used to answer by reading entire transcripts. On a real install that
  // was 235 MB of readFileSync, split into ~22,000 strings, at every driver
  // startup — to find a field that sat on line 3 of every file.
  {
    const dir = mkdtempSync(nodePath.join(tmpdir(), "podprompt-cwd-"));
    let fullReads = 0;
    const countingReadFileSync = (p, enc) => { fullReads++; return readFileSync(p, enc); };
    const build = (probeBytes) => new Function(
      "openSync", "readSync", "closeSync", "Buffer", "readFileSync", "nodePath",
      "CWD_PROBE_BYTES",
      `${bodyOf(cc, "cwdFromPrefix")}
       ${bodyOf(cc, "firstRecordedCwd")}
       return firstRecordedCwd;`,
    )(openSync, readSync, closeSync, Buffer, countingReadFileSync, nodePath, probeBytes);

    const rows = (...objs) => objs.map((o) => JSON.stringify(o)).join("\n") + "\n";
    const write = (name, text) => { writeFileSync(nodePath.join(dir, name), text); return name; };

    try {
      // The shape every real transcript has: the cwd is a few rows in, not on
      // the first line, and the file behind it is enormous.
      const realistic = write("a.jsonl",
        rows({ type: "user", message: { role: "user", content: "hi" } },
             { type: "attachment", rendered: [{ content: "x".repeat(400) }] },
             { type: "user", cwd: "/workspace/analysis", sessionId: "s1" })
        + rows(...Array.from({ length: 2000 },
                             (_, i) => ({ type: "assistant", pad: "y".repeat(500), i }))));
      fullReads = 0;
      check("the cwd is found where every real transcript keeps it",
        build(64 * 1024)(dir, [realistic]) === "/workspace/analysis");
      check("and the rest of the transcript is never read",
        fullReads === 0, fullReads);

      // The probe window must not hand back a fragment of a row it cut in
      // half. With a window this small the opening row is truncated, so the
      // prefix pass finds nothing and the exhaustive pass has to answer.
      fullReads = 0;
      check("a cwd past the probe window is still found",
        build(120)(dir, [realistic]) === "/workspace/analysis");
      check("...by falling back to the full read rather than reporting none",
        fullReads === 1, fullReads);

      // The fallback is the whole reason the window can be a guess: a folder
      // reported as having no cwd is dropped from the index entirely.
      const noCwd = write("b.jsonl", rows({ type: "user", message: { role: "user", content: "x" } }));
      check("a folder with genuinely no recorded cwd reports none",
        build(64 * 1024)(dir, [noCwd]) === null);

      // Files are tried in order, and an unreadable or cwd-less one must not
      // stop the search.
      check("a later file answers when the first cannot",
        build(64 * 1024)(dir, [noCwd, "missing.jsonl", realistic]) === "/workspace/analysis");
      check("a missing file alone is not an answer",
        build(64 * 1024)(dir, ["missing.jsonl"]) === null);

      // Truncation safety, pinned directly: a window landing mid-row must not
      // produce a cwd from half an object.
      const late = write("c.jsonl",
        rows({ type: "user", pad: "z".repeat(5000), cwd: "/workspace/late" }));
      const cut = build(200)(dir, [late]);
      check("a row cut in half never yields a partial cwd",
        cut === "/workspace/late", cut);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // The registration itself. Asserted on the shipped source because the
  // method is a property of the backend object, not a declaration bodyOf()
  // can lift out.
  {
    const fn = cc.slice(cc.indexOf("async forkSession(sessionId, {"));
    const body = fn.slice(0, fn.indexOf("\n    },"));
    check("claude-code resolves the fork's dir once, into a binding",
      /const dir = cwdForSession\(sessionId, fallbackCwd\)/.test(body), body.slice(0, 200));
    check("claude-code hands that same dir to the SDK",
      /sdkForkSession\(sessionId, \{\s*\n\s*dir,/.test(body), body.slice(0, 300));
    check("claude-code records where the branch lives, keyed by the NEW id",
      /knownProjects\.sessionIdToCwd\.set\(forkId, dir\)/.test(body), body.slice(-300));
    check("and records it only once the SDK has actually returned an id",
      body.indexOf("if (!forkId) throw") < body.indexOf("sessionIdToCwd.set(forkId"));
  }

  check("opencode exposes forkSession", /async forkSession\(sessionId, \{/.test(oc));

  // THE OFF-BY-ONE, found by forking a live opencode session rather than by
  // reading either API's wording. `before` is EXCLUSIVE of the message it
  // names; claude-code's upToMessageId is INCLUSIVE of it. Forking at an
  // assistant reply therefore produced a branch holding the question and
  // not the answer — three transcript rows became one, and the branch still
  // looked perfectly ordinary in the session list.
  {
    const exclusiveBoundaryAfter = new Function(
      "pageAll", "console",
      `${bodyOf(oc, "exclusiveBoundaryAfter")}; return exclusiveBoundaryAfter;`,
    )(
      async () => [
        // The server answers newest-first; the real function reverses it.
        { info: { id: "m3" } }, { info: { id: "m2" } }, { info: { id: "m1" } },
      ],
      { error() {} },
    );
    check("an inclusive boundary becomes the message after it",
      await exclusiveBoundaryAfter("ses_x", "m1") === "m2");
    check("the middle of a transcript shifts by one",
      await exclusiveBoundaryAfter("ses_x", "m2") === "m3");
    // "Keep everything up to and including the last message" IS a full copy.
    check("a boundary on the last message means a full copy",
      await exclusiveBoundaryAfter("ses_x", "m3") === null);
    check("no boundary stays no boundary",
      await exclusiveBoundaryAfter("ses_x", null) === null);
    // Too much history still resumes; a cut at an id the server does not
    // know might silently not cut at all.
    check("an unknown boundary falls back to a full copy",
      await exclusiveBoundaryAfter("ses_x", "nope") === null);
  }
  check("opencode posts to the fork endpoint", /\/fork`, \{/.test(oc));
  check("opencode mints a client id for the fork", /const clientId = `oc-\$\{randomUUID\(\)\}`/.test(oc));
  check("opencode pairs the ids before returning", /remember\(clientId, realForkId\)/.test(oc));
  check("the driver persists the opencode pairing",
    /noteRealSessionId\(forkId, created\.realSessionId\)/.test(bodyOf(src, "toolFork")));

  // blockId's inverse. An assistant row's id is composite; a user row's is
  // the server's message id already. Getting this wrong would send the
  // server a boundary it cannot find, on every assistant-anchored fork.
  const messageIdOfEntryId = new Function(
    `${arrowConstOf(oc, "messageIdOfEntryId")}; return messageIdOfEntryId;`,
  )();
  check("an assistant block id yields its message id",
    messageIdOfEntryId("text:msg_abc123:0") === "msg_abc123");
  check("a reasoning block id yields its message id",
    messageIdOfEntryId("reasoning:msg_abc123:2") === "msg_abc123");
  check("a user message id passes through", messageIdOfEntryId("msg_user1") === "msg_user1");
  check("null stays null", messageIdOfEntryId(null) === null);
  // Message ids are opaque. Splitting from the left would truncate one that
  // happened to contain a colon.
  check("a message id containing a colon survives",
    messageIdOfEntryId("text:msg:weird:id:3") === "msg:weird:id");
}

// ── Both tool shims offer the same tool ──────────────────────────────────
//
// The tools are declared twice, once per transport, and the pair has drifted
// before — see model.test.mjs, which exists because `model` was promised in
// the prose for weeks while neither schema had the field.
{
  const ccFork = cc.slice(cc.indexOf('"fork_session"'));
  const ocFork = ocPlugin.slice(ocPlugin.indexOf('name: "fork_session"'));
  check("claude-code declares fork_session", cc.includes('"fork_session"'));
  check("opencode declares fork_session", ocPlugin.includes('name: "fork_session"'));

  for (const [name, text] of [["claude-code", ccFork], ["opencode", ocFork]]) {
    const head = text.slice(0, 1600);
    // The schema sits after the description, and the description is long —
    // read as far as the handler, which is where the arguments stop being
    // declared and start being used.
    const schemaEnd = Math.max(text.indexOf("async execute("), text.indexOf("async (args"));
    const schema = text.slice(0, schemaEnd > 0 ? schemaEnd : 5000);
    for (const field of ["source", "count", "prompt", "prompts", "from", "title", "model"]) {
      check(`${name}'s schema declares ${field}`, new RegExp(`\\b${field}\\b`).test(schema), field);
    }
    // The sampling use case is the one a model will not invent on its own.
    check(`${name}'s description teaches the sampling use`, /count=10/.test(head), head.slice(0, 120));
    // And the rule that keeps a self-fork safe has to be stated where the
    // caller reads it, or it reads as an unexplained truncation.
    check(`${name}'s description explains the self-fork cut`,
      /before your current turn/i.test(head));
  }

  check("claude-code calls the bridge", /messaging\.fork\(sessionId, \{/.test(ccFork));
  check("claude-code renders with the shared describer",
    /messaging\.describeForkReceipt\(receipt\)/.test(ccFork));
  check("opencode posts to /fork", /driverFetch\("\/fork"/.test(ocFork));
  check("opencode gates on its own permission key",
    /"podprompt-fork"/.test(ocFork));
  check("the driver declares podprompt-fork as ask", /"podprompt-fork": "ask"/.test(src));

  // `from` is this route's word for WHO is calling. A tool argument of the
  // same name must never be able to collide with the caller's identity.
  check("opencode renames the boundary argument on the wire",
    /from_entry: args\.from/.test(ocFork));
  check("the /fork route reads the renamed argument", /from: body\.from_entry/.test(src));

  // The bridge, and the system prompt that is the only thing telling a model
  // any of this exists.
  check("the messaging bridge exposes fork", /fork: \(fromSessionId, args\) => toolFork/.test(src));
  check("the messaging bridge exposes the describer", /describeForkReceipt,/.test(src));
  check("the system prompt counts five tools", /"Five tools act on PodPrompt sessions:"/.test(src));
  check("the system prompt lists fork_session", /\$\{t\("fork_session"\)\}/.test(src));
}

// ── The two HTTP routes are kept apart on purpose ────────────────────────
//
// They differ in WHO is acting, which decides whether the budget applies.
// Folding them into one route with a flag would mean trusting a request body
// to claim "a human did this".
{
  check("/fork exists for the model", /path === "\/fork"\)/.test(src));
  check("/fork-session exists for the user", /path === "\/fork-session"\)/.test(src));
  check("/fork requires a caller", /'\{"error":"from is required"\}'/.test(src));
  check("/fork-session requires a subject", /'\{"error":"sessionId is required"\}'/.test(src));
  const userRoute = src.slice(src.indexOf('path === "/fork-session")'));
  check("only the user's route is unmetered", /metered: false/.test(userRoute.slice(0, 1200)));
}

// ── Teardown no longer leaks ─────────────────────────────────────────────
//
// Survivable while sessions were made one at a time by hand; forking makes
// them disposable and plural, so a sampling run that creates eight and
// discards seven leaves seven of everything behind.
{
  const body = bodyOf(src, "forgetSessionRelations");
  check("forgetting a session drops its pre-seeds", /preSeeds\.delete\(id\)/.test(body));
  check("forgetting a session prunes its model pick", /forgetModelPicks\(ids\)/.test(body));
  check("forgetModelPicks exists", /function forgetModelPicks\(ids\)/.test(src));
}

// ── Viewer ───────────────────────────────────────────────────────────────
{
  const familyKindNoun = new Function(
    `${bodyOf(html, "familyKindNoun")}; return familyKindNoun;`,
  )();
  check("a fan of branches is called branches",
    familyKindNoun([{ childKind: "fork" }, { childKind: "fork" }], true) === "branches");
  check("one branch is a branch", familyKindNoun([{ childKind: "fork" }], false) === "branch");
  check("delegated children keep their old wording",
    familyKindNoun([{ childKind: "delegated" }], true) === "delegated sessions");
  // A row from before childKind existed must not be called a branch.
  check("an unlabelled child is treated as delegated",
    familyKindNoun([{}], true) === "delegated sessions");
  check("a mixed family gets the neutral word",
    familyKindNoun([{ childKind: "fork" }, { childKind: "delegated" }], true) === "nested sessions");

  const firstReplyAfterSplit = new Function(
    `${bodyOf(html, "firstReplyAfterSplit")}; return firstReplyAfterSplit;`,
  )();
  const branch = [
    { role: "user", id: "u1", text: "one" },
    { role: "assistant", id: "a1", text: "shared" },
    { role: "user", id: "u2", text: "the question" },
    { role: "assistant", id: "a2", text: "THE SAMPLE" },
    { role: "assistant", id: "a3", text: "later" },
  ];
  check("the sample is the first reply after the split",
    firstReplyAfterSplit(branch, "a1") === "THE SAMPLE");
  check("a full copy falls back to the first reply at all",
    firstReplyAfterSplit(branch, null) === "shared");
  check("an unfindable split point still shows something",
    firstReplyAfterSplit(branch, "gone") === "shared");
  check("a branch with no reply yet returns empty",
    firstReplyAfterSplit([{ role: "user", id: "u1", text: "q" }], null) === "");
  check("an empty history returns empty", firstReplyAfterSplit([], null) === "");

  // The affordances themselves. These are greps because the DOM they build
  // needs a browser, but their ABSENCE is the whole feature missing.
  check("the session row offers Fork", /forkBtn\.textContent = 'Fork'/.test(html));
  check("a bubble offers fork", /class="msg-fork-btn"/.test(html));
  check("the bubble sends its id, not a position",
    /openForkPicker\(forkBtn, \{ sessionId: currentSessionId \}, currentSessionTitle\(\), id\)/.test(html));
  check("the user's fork posts to /fork-session", /\/fork-session`, \{/.test(html));
  check("a new fan is expanded so it can be seen",
    /setFamilyCollapsed\(sessionId, false\)/.test(html));
  check("branches are marked in the list", /session-fork-mark/.test(html));
  check("the trunk gets a split marker", /function refreshForkMarkers\(\)/.test(html));
  check("the split marker is redrawn on a sessions refresh",
    /refreshForkMarkers\(\);/.test(html.slice(html.indexOf("lastSessionsResult = data"))));
  check("compare is offered only for two or more branches",
    /\(tree\.forkCount \|\| 0\) >= 2/.test(html));
  check("compare reads each branch's own transcript",
    /\/session-history\?sessionId=/.test(html.slice(html.indexOf("function openCompareBranches"))));
}

if (failures.length) {
  console.error("FAILURES:");
  for (const f of failures) console.error(`  ✗ ${f}`);
}
console.log(`fork_session: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
