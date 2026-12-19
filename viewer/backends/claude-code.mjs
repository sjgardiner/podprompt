// Claude Code backend for the viewer driver.
//
// Everything here is specific to the Claude Agent SDK: spawn-per-turn
// query(), the create-vs-resume bootstrap dance, includePartialMessages
// stream-block bookkeeping, the LCS diff renderer, and Claude's own
// ~/.claude/projects/*.jsonl-based session/project discovery.
//
// Exposes the shared Backend contract (see backends/README in driver.mjs's
// header comment for the full interface list): runTurn, listSessions,
// getSessionHistory, archiveSession, unarchiveSession, deleteSession,
// renameSession, abort, listProjects, resolveValidCwd,
// cwdForSession, getKnownCommands. Every method that needs to reach the
// browser goes through the `broadcast`/`broadcastStatus`/`requestApproval`
// hooks passed in at construction — this module never talks to server.py or
// the shared pendingApprovals map directly, so it stays swappable with any
// other backend that honors the same hooks.

import { randomUUID } from "node:crypto";
import {
  appendFileSync, existsSync, readdirSync, readFileSync, realpathSync, statSync,
} from "node:fs";
import nodePath from "node:path";
import os from "node:os";
import {
  query, listSessions, getSessionMessages, getSubagentMessages,
  tagSession, renameSession, deleteSession, forkSession as sdkForkSession,
  createSdkMcpServer, tool,
} from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
// Both pure and dependency-free so they can be unit-tested without the SDK.
// turn-binding decides which `result` ends our turn — read its header first,
// it explains the failure this whole arrangement exists to prevent.
// permission-channel is the alarm for that failure happening anyway.
import { resultBelongsToTurn, safetyNetAction, outstandingWork } from "../turn-binding.mjs";
import { countPermissionChannelFailures } from "../permission-channel.mjs";
// dirscan owns the workspace-root boundary for BOTH backends — see its header
// for the three ways the two hand-rolled copies used to disagree.
import { resolveUnderRoot } from "../dirscan.mjs";

// How long a turn keeps listening after a result that is not its own before
// giving up. Generous on purpose: in every observed case the next message
// arrived within 6ms, and this only runs when something is already wrong.
// (The opencode backend's own inactivity window is 10 minutes; the two are
// not the same number and do not need to be — this one only ever watches the
// silence after a specific anomaly, while that one watches a whole turn.)
const FOREIGN_RESULT_GRACE_MS = 5 * 60 * 1000;
// How often that grace is re-evaluated. Matches the opencode backend's
// inactivity poll. The net must TICK rather than fire once, so that a
// condition which makes it stand down (a permission card awaiting a human)
// cannot retire it permanently.
const SAFETY_NET_POLL_MS = 30 * 1000;

// Why this exists: Claude Code ships its own always-present SendMessage and
// ListAgents, which address the HARNESS's agent sessions rather than
// PodPrompt's. Two tools that both plausibly mean "message another agent" is
// a coin flip, and live runs showed the model losing it twice — it reported
// "No agent named worker is reachable" while our tool sat unexamined behind
// tool search.
//
// Naming alone did not fix that. This does, because it names our tools
// explicitly, which is enough for the model to go and find them.
// TerminalReason values that mean the turn did NOT do what it was asked.
// §15/KD1: these are what a bare `continue` in the result handler was
// throwing away.
//
// Deliberately EXCLUDES the abort family (aborted_streaming, aborted_tools)
// and the deliberate-stop family (stop_hook_prevented, hook_stopped): those
// are somebody's decision, and resuming a turn that was stopped on purpose
// is the worst thing the supervisor could do. Also excludes max_turns,
// background_requested, tool_deferred and completed — ordinary endings.
//
// INCLUDES prompt_too_long and image_error, which will fail again on retry
// and therefore cost three wasted attempts before the strike cap stops them.
// That is accepted: the alternative is them staying invisible, which is the
// exact bug this set exists to fix, and three bounded retries is a much
// smaller cost than an agent that silently looks finished.
const BAD_TERMINAL_REASONS = new Set([
  "blocking_limit", "rapid_refill_breaker", "budget_exhausted",
  "api_error", "model_error", "turn_setup_failed",
  "malformed_tool_use_exhausted", "structured_output_retry_exhausted",
  "prompt_too_long", "image_error",
]);

// Result subtypes that already imply a terminal reason the result message
// may not spell out, so classifyFailure sees the same evidence either way.
const SUBTYPE_TERMINAL_REASON = {
  error_max_budget_usd: "budget_exhausted",
  error_max_structured_output_retries: "structured_output_retry_exhausted",
};

// Human-readable, because this string is shown to the user AND fed back to
// the agent in the resume prompt. `result` carries the CLI's own error text
// when there is one; the codes are a fallback so the message is never empty.
function describeResultFailure(msg) {
  const parts = [];
  if (typeof msg.result === "string" && msg.result.trim()) parts.push(msg.result.trim());
  if (msg.terminal_reason && msg.terminal_reason !== "completed") parts.push(`terminal_reason=${msg.terminal_reason}`);
  if (msg.api_error_status) parts.push(`HTTP ${msg.api_error_status}`);
  if (msg.subtype && msg.subtype !== "success") parts.push(msg.subtype);
  return parts.join(" · ") || "the turn ended with an error flag but no detail";
}

export function createClaudeCodeBackend({ cwdRoot, broadcast, broadcastStatus, requestApproval, registerChild, autoApproveForSession, updateSubAgent, messaging, broadcastUserPrompt, noteRateLimitInfo }) {
  // Best-effort transcript-uuid -> live bubble-id pairing, kept for this
  // process's lifetime only. Filled by runTurn's consume() loop (which
  // drains the stream tracker's announced ids per completed assistant
  // message, keyed by msg.uuid — the transcript entry's own uuid, per the
  // confirmed property below) and read by convertSessionMessages() when it
  // rebuilds history ids, so a history event re-seeded from the transcript
  // reuses the SAME bubble id a live turn already minted and server.py's
  // exact-triple dedup can suppress the duplicate instead of rendering it
  // twice. Strictly non-authoritative by design: the pairing is
  // probabilistic (the live stream announces bubble ids before the uuid that
  // completes them exists — the desync documented on makeStreamTracker), so
  // any wrong or missing entry degrades to the fallback ids (entry.uuid /
  // uuid-thinking-k) that already exist today. It can only improve dedup,
  // never cause content to be merged or dropped, and it's in-memory by
  // construction because the transcript/live-log overlap it exists to fix
  // can only occur within one server process life.
  const uuidToBubbleId = new Map(); // uuid -> { text: id|null, thinking: [id,...] }

  // The inverse of that pairing, for forkSession's boundary.
  //
  // THE TRAP THIS CLOSES. getSessionHistory labels an assistant row
  // `knownIds?.text || entry.uuid` — so for a session this process streamed
  // live, the id the driver (and therefore the browser) is holding is a
  // BUBBLE id, not the transcript uuid the SDK's upToMessageId needs. The
  // same row is keyed differently depending on whether anyone watched it
  // happen, which is the kind of difference that works in every test and
  // fails for the user.
  //
  // Normalising here rather than in the driver is the division this file
  // already keeps with the opencode backend: the driver speaks in transcript
  // rows, each backend knows what its own rows are made of.
  const transcriptUuidOfEntryId = (entryId) => {
    if (!entryId) return null;
    const id = String(entryId);
    for (const [uuid, ids] of uuidToBubbleId) {
      if (ids?.text === id) return uuid;
      if (Array.isArray(ids?.thinking) && ids.thinking.includes(id)) return uuid;
    }
    // The derived fallback getSessionHistory uses when the pairer missed a
    // thinking block. Defensive: the driver only ever picks assistant rows
    // as boundaries, so this should be unreachable.
    const derived = /^(.*)-thinking-\d+$/.exec(id);
    if (derived) return derived[1];
    // Already a transcript uuid — the un-streamed case, and the common one
    // for any session this process did not run itself.
    return id;
  };

  // Same config directory Claude Code's own session storage uses (and the
  // same real ~/.claude podprompt bind-mounts — shared with any native,
  // non-Docker `claude` install on this host, not a container-only copy) —
  // stable across container relaunches regardless of what /workspace
  // currently points at, which is exactly why the cross-project bookkeeping
  // below lives here rather than anywhere under /workspace itself.
  const CLAUDE_CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR || nodePath.join(os.homedir(), ".claude");
  const PROJECTS_DIR = nodePath.join(CLAUDE_CONFIG_DIR, "projects");

  // Tools whose whole purpose is to delegate to a sub-agent. Their bubbles
  // get the 'agent' role rather than 'tool'.
  const SUBAGENT_TOOL_NAMES = new Set(["Task", "Agent"]);

  // readdirSync that yields [] instead of throwing for a path that does not
  // exist — the sub-agent lookups below probe several speculative paths.
  function safeReaddir(dir) {
    try { return readdirSync(dir); } catch { return []; }
  }

  // ── Sub-agent permission attribution ───────────────────────────────────
  // The PermissionRequest hook runs ALONGSIDE canUseTool and never decides.
  // That is not caution, it is what this CLI actually supports — verified
  // live, and the negative result is worth recording because the type
  // definitions imply otherwise:
  //
  //   canUseTool + hook -> both fire, ~2ms apart, exactly one card. The hook
  //                        carries agent_id/agent_type; canUseTool does not.
  //   hook alone        -> NEITHER fires. Withholding canUseTool does not
  //                        promote the hook to decider; it removes the client
  //                        from the permission path entirely and the CLI
  //                        falls back to its own internal rules. Observed
  //                        directly: auto-approve off, no card shown, and
  //                        commands ran anyway.
  //
  // So the hook is an attribution side-channel, never an authority.
  // PODPROMPT_PERM_HOOK=off disables it; cards then fall back to the parent
  // session unattributed, exactly as before this existed.
  const PERM_HOOK_ON = (process.env.PODPROMPT_PERM_HOOK || "on").toLowerCase() !== "off";
  const PERM_PROBE_LOG = process.env.PODPROMPT_PERM_PROBE_LOG || "/tmp/podprompt-perm-probe.log";

  // The driver's own stdout goes to the container's console, which is awkward
  // to read after the fact — the probe writes to a file instead so a
  // verification run can be inspected directly.
  function permProbe(event, detail) {
    const line = `${new Date().toISOString()} ${event} ${JSON.stringify(detail)}\n`;
    try { appendFileSync(PERM_PROBE_LOG, line); } catch { /* probe must never break a turn */ }
    console.log(`[perm-probe] ${event}`, JSON.stringify(detail));
  }
  if (PERM_HOOK_ON && process.env.PODPROMPT_PERM_PROBE_LOG) {
    permProbe("mode", { attribution: true, pid: process.pid });
  }

  // Sub-agent id maps, at factory scope rather than per-turn: canUseTool
  // closes over this scope, so declaring them inside runTurn would make them
  // invisible there — a ReferenceError that no syntax check catches. The keys
  // are globally unique ids, so sharing them across turns cannot collide.
  const childIdForToolUse = new Map(); // tool_use_id -> podprompt child session id
  const childIdForTask = new Map();    // task_id      -> podprompt child session id
  const childIdForAgent = new Map();   // agent_id     -> podprompt child session id

  // A sub-agent's identity, learned from the hook and consumed by the
  // canUseTool call it accompanies. Keyed on tool name + exact serialized
  // input, which is sound rather than a guess: the two fire ~2ms apart in a
  // fixed order for the SAME call, so at most one ask with a given key is in
  // flight. Entries are short-lived and swept, so a hook whose canUseTool
  // never arrives cannot accumulate.
  const agentHints = new Map(); // key -> { agentId, agentType, at, waiters: [] }
  const AGENT_HINT_TTL_MS = 5000;

  function hintKey(toolName, toolInput) {
    let serialized;
    try { serialized = JSON.stringify(toolInput); } catch { serialized = String(toolInput); }
    return `${toolName} ${serialized}`;
  }

  function recordAgentHint(toolName, toolInput, agentId, agentType) {
    const key = hintKey(toolName, toolInput);
    const now = Date.now();
    for (const [k, v] of agentHints) if (now - v.at > AGENT_HINT_TTL_MS) agentHints.delete(k);
    const prev = agentHints.get(key);
    const entry = { agentId, agentType, at: now, waiters: prev?.waiters || [] };
    agentHints.set(key, entry);
    for (const resolve of entry.waiters.splice(0)) resolve(entry);
  }

  // canUseTool fires FIRST (~2ms ahead of the hook), so it waits briefly for
  // the hint rather than reading it. Only when a sub-agent could plausibly be
  // asking — with no live children this returns immediately and the common
  // case pays nothing.
  function awaitAgentHint(toolName, toolInput, liveChildren) {
    if (!PERM_HOOK_ON || liveChildren === 0) return Promise.resolve(null);
    const key = hintKey(toolName, toolInput);
    const existing = agentHints.get(key);
    if (existing && Date.now() - existing.at <= AGENT_HINT_TTL_MS) return Promise.resolve(existing);
    return new Promise((resolve) => {
      const entry = agentHints.get(key)
        || { agentId: null, agentType: null, at: Date.now(), waiters: [] };
      entry.waiters.push(resolve);
      agentHints.set(key, entry);
      // Bounded: a main-thread ask never gets a hint, and must not be held
      // up waiting for one that is not coming.
      setTimeout(() => {
        const i = entry.waiters.indexOf(resolve);
        if (i >= 0) entry.waiters.splice(i, 1);
        resolve(null);
      }, 250);
    });
  }

  // ── Multi-project discovery ─────────────────────────────────────────────
  // A launch of --viewer is pinned to one root cwd (cwdRoot, normally just
  // /workspace), but the root can itself contain multiple real sub-projects —
  // e.g. a working area with several repos checked out side by side — and
  // Claude Code's own session storage already handles that fine on its own:
  // sessions live under ~/.claude/projects/<cwd>/, keyed purely by whatever
  // cwd was active when they were created, independent of anything this
  // driver does. "Which projects exist" is really just "which cwds has
  // Claude Code ever recorded, that currently resolve to somewhere under our
  // root" — and each session transcript's first line already carries its own
  // `cwd` field directly (confirmed by hand against real transcripts), which
  // is far more robust to read than trying to reverse Claude Code's
  // cwd-to-folder-name slugification would be (not reliably invertible — a
  // real path containing a literal hyphen is ambiguous once slugified).
  function safeRealpath(p) {
    try {
      return realpathSync(p);
    } catch {
      return null;
    }
  }

  function isUnderRoot(candidate, root) {
    return candidate === root || candidate.startsWith(root + nodePath.sep);
  }

  // Peeks at session files in a project folder until one line yields a
  // `cwd` — every session in one folder should agree (the folder itself is
  // keyed by cwd), so the first hit is enough. Verified by hand that the
  // *first line* of a transcript isn't reliably the one carrying `cwd` —
  // some files lead with a couple of queue-operation bookkeeping entries
  // first — so this scans every line of a file, not just its first, before
  // moving on to the next file.
  function firstRecordedCwd(folderPath, files) {
    for (const file of files) {
      try {
        const fh = readFileSync(nodePath.join(folderPath, file), "utf8");
        for (const line of fh.split("\n")) {
          if (!line) continue;
          let entry;
          try {
            entry = JSON.parse(line);
          } catch {
            continue;
          }
          if (entry.cwd) return entry.cwd;
        }
      } catch {
        continue;
      }
    }
    return null;
  }

  // One pass over ~/.claude/projects/*, producing: `reachable` (cwd ->
  // project folder name) for every cwd that currently exists under the root,
  // always including the root itself; `unreachable` (cwd -> folder name) for
  // every recorded cwd that looks like ours (starts with the root) but
  // doesn't currently resolve — most commonly because the host directory
  // backing /workspace changed since those sessions were created. That case
  // is deliberately not auto-detected/fixed (see the design discussion — too
  // fuzzy to chase reliably), just surfaced. `sessionIdToCwd` is a direct
  // index built from the same pass so looking up one session's project never
  // needs to guess or re-scan.
  function discoverProjects(rootCwd) {
    const rootReal = safeRealpath(rootCwd) || rootCwd;
    const reachable = new Map([[rootCwd, null]]);
    const unreachable = new Map();
    const sessionIdToCwd = new Map();

    let projectFolders = [];
    try {
      projectFolders = readdirSync(PROJECTS_DIR, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name);
    } catch {
      // No projects directory yet (e.g. a brand-new install) — nothing to discover.
    }

    for (const folder of projectFolders) {
      const folderPath = nodePath.join(PROJECTS_DIR, folder);
      let files = [];
      try {
        files = readdirSync(folderPath).filter((f) => f.endsWith(".jsonl"));
      } catch {
        continue;
      }
      if (files.length === 0) continue;

      const recordedCwd = firstRecordedCwd(folderPath, files);
      if (!recordedCwd || !isUnderRoot(recordedCwd, rootCwd)) continue; // not ours, or not under our root

      for (const file of files) {
        sessionIdToCwd.set(file.slice(0, -".jsonl".length), recordedCwd);
      }
      if (recordedCwd === rootCwd) continue; // already have the root itself

      const real = safeRealpath(recordedCwd);
      if (real && isUnderRoot(real, rootReal)) {
        reachable.set(recordedCwd, folder);
      } else {
        unreachable.set(recordedCwd, folder);
      }
    }

    return { reachable, unreachable, sessionIdToCwd };
  }

  let knownProjects = discoverProjects(cwdRoot);

  function projectLabelFor(cwd) {
    if (cwd === cwdRoot) return "(root)";
    return nodePath.relative(cwdRoot, cwd) || "(root)";
  }

  // Validates a browser-supplied cwd for a brand-new session: must resolve to
  // a real, existing directory that is the root or a strict subdirectory of
  // it — the same boundary the SDK itself enforces for its own
  // --add-dir/additionalDirectories option (a related but distinct concept:
  // that widens one session's tool-access scope, this decides which
  // project's session storage a session belongs to).
  //
  // The boundary itself now lives in dirscan.mjs, shared with the opencode
  // backend, because the two hand-rolled copies each let something different
  // through — this one accepted a FILE (existsSync with no isDirectory check)
  // and returned the candidate verbatim, so a relative path was resolved
  // against the driver process's cwd rather than cwdRoot and then stored
  // unnormalized. Returns the normalized absolute path (not the realpath —
  // the session keeps using the path the user actually asked for) or null.
  function resolveValidCwd(candidate) {
    const resolved = resolveUnderRoot(candidate, cwdRoot);
    if (!resolved) return null;
    if (!knownProjects.reachable.has(resolved)) {
      // Registered immediately rather than waiting for the next scan —
      // anything this backend creates itself is already known the moment it
      // happens; discovery/rescan only exists for finding pre-existing
      // sessions this process didn't create.
      knownProjects.reachable.set(resolved, null);
    }
    return resolved;
  }

  // Best-known cwd for a session id we may never have run a turn for
  // ourselves this process — the caller's own in-memory state (if any) wins;
  // this is only consulted as a fallback via `fallbackCwd`.
  function cwdForSession(sessionId, fallbackCwd) {
    return fallbackCwd || knownProjects.sessionIdToCwd.get(sessionId) || cwdRoot;
  }

  // Per-turn host-path bookkeeping (which host directory was backing
  // /workspace the last time a turn ran for a session) now lives in
  // driver.mjs — stampSessionHost() there is called generically from the
  // shared runTurn() wrapper for every backend, not per-backend, and the
  // hostMismatch check it feeds is used by /sessions regardless of which
  // backend a session belongs to. See driver.mjs's own comment above
  // SESSION_HOSTS_FILE for the full explanation (including why this used to
  // live here, Claude-Code-only, and why that no longer made sense once
  // OpenCode needed the same "here's where to relaunch from" hint).

  // Lightweight, SDK-independent session summary for the unreachable bucket
  // (listSessions()/getSessionMessages() need a `dir` that actually resolves,
  // which is exactly what these sessions don't have) — reads just enough of
  // the raw transcript to produce a title and a timestamp.
  function lightweightSessionSummary(filePath) {
    let firstPrompt = null;
    try {
      const content = readFileSync(filePath, "utf8");
      for (const line of content.split("\n")) {
        if (!line) continue;
        let entry;
        try {
          entry = JSON.parse(line);
        } catch {
          continue;
        }
        if (entry.type === "user" && isRealUserPrompt(entry.message?.content)) {
          const text = extractTextFromContent(entry.message?.content);
          if (text && text.trim()) {
            firstPrompt = text.trim().slice(0, 200);
            break;
          }
        }
      }
    } catch {
      // ignore — leave firstPrompt null
    }
    let lastModified = null;
    try {
      lastModified = statSync(filePath).mtimeMs;
    } catch {
      // ignore — leave lastModified null
    }
    return { firstPrompt, lastModified };
  }

  // ── Available commands, refreshed from every turn's system/init message ──
  // Shared across all sessions deliberately — this reflects what commands/
  // skills/agents this codebase and CLAUDE.md make available, which doesn't
  // vary per session, so there's no reason to track it per session id. (The
  // SDK's supportedCommands() is a method on a live Query object, not a
  // standalone function — there's no way to fetch this before a first turn
  // runs anywhere without keeping an idle Query warm, which we don't do here.)
  let knownCommands = { slash_commands: [], terminal_slash_commands: [], skills: [] };

  // ── Available models, refreshed opportunistically from the start of every
  // turn (see the `system`/`init` handling in consume() below) ────────────
  // Same shape of problem as knownCommands above: Query.supportedModels() is
  // a live control-request method, not a standalone function, so there's no
  // way to populate this before any turn has ever run. Shared across sessions
  // for the same reason knownCommands is — the model lineup doesn't vary per
  // session, only which one a given session has selected (state.model).
  let knownModels = [];
  // Single-flight warm-up promise for knownModels. Unlike the old setup (the
  // only writer was supportedModels().then(...) inside a real turn's system/
  // init handling), this fills the cache up front via a throwaway Query that
  // never yields a real user prompt — reading initializationResult().models
  // directly. No real turn ever runs, so it works at driver.mjs startup (the
  // startup loop's unawaited backend.listModels() call above triggers this)
  // before any session has sent a prompt. Verified empirically: resolves in
  // ~270ms, then interrupt() tears the subprocess down cleanly with no orphan
  // process and no phantom transcript (settling only via the control channel
  // means Claude Code never persists a transcript for a turn that never ran).
  let modelsWarmPromise = null;
  function ensureModelsWarmed() {
    if (knownModels.length > 0) return Promise.resolve();
    if (modelsWarmPromise) return modelsWarmPromise;
    modelsWarmPromise = (async () => {
      const neverPrompt = (async function* () {
        await new Promise(() => {});
      })();
      const q = query({
        prompt: neverPrompt,
        options: { cwd: cwdRoot, permissionMode: "default" },
      });
      try {
        const init = await q.initializationResult();
        knownModels = init?.models || [];
      } finally {
        try {
          await q.interrupt();
        } catch (e) {
          console.error("[claude-code] model warm-up interrupt failed:", e.message);
        }
        // interrupt() ends the TURN; close() ends the PROCESS. This probe's
        // prompt generator never completes by design, so nothing else will
        // ever end its child — which is why two of them were once found
        // resident before any prompt had been sent.
        //
        // (An earlier note here blamed a 600s `runEndCeilingMs` timer in the
        // SDK. No such symbol exists in the installed version; today the SDK
        // closes the child's stdin once the prompt generator finishes and the
        // first result arrives. For a generator that never finishes, that
        // moment never comes — same conclusion, correct reason.)
        try { q.close(); } catch { /* already closed */ }
      }
    })().catch((e) => {
      // Don't permanently poison the cache on one bad attempt: reset the
      // single-flight promise so the next call retries from scratch instead
      // of leaving knownModels [] forever.
      modelsWarmPromise = null;
      console.error("[claude-code] model list warm-up failed:", e.message);
    });
    return modelsWarmPromise;
  }
  // ── Account-wide plan usage (subscription 5-hour/7-day rate-limit windows)
  // For future sessions investigating the plan-usage bar (this exact
  // question has come up more than once — the control-request API for it is
  // genuinely hard to find in docs, so don't rediscover this from scratch):
  // the never-yielding-prompt trick above is NOT specific to models.
  // Empirically verified (throwaway script, 2026-09-06 — see the
  // project-docker-viewer memory file for the full investigation) that the
  // SDK's usage control-request resolves the same way on a never-run Query
  // built exactly like the one above — no `resume` option needed at all,
  // since the payload (`subscription_type`/`rate_limits`) is account-scoped,
  // not session-scoped. Round trip was ~1.6s (heavier than the ~270ms models
  // case, presumably a real network hop to Anthropic's usage endpoint rather
  // than CLI-local state, but still cheap enough to poll on a timer),
  // `interrupt()` afterward was clean, no orphan process, no phantom
  // transcript — same cleanliness as the models warm-up.
  //
  // One fetch answers for every session sharing this account, so — like
  // knownModels above — this cache lives at backend-module scope, not
  // per-session. But *when* to poll and *who* to tell is driver.mjs's job,
  // not this file's: only driver.mjs knows every session id currently live
  // (this backend instance is shared across all of them and has no
  // visibility into the `sessions` Map). So this file only exposes
  // refreshAccountUsage()/getCachedAccountUsage() (see the returned object
  // at the bottom of this file); driver.mjs calls refreshAccountUsage() on a
  // timer and opportunistically after every turn, then fans the result out
  // via broadcastStatus() to every session id it knows about.
  //
  // Wrapped in a plainly-named function rather than calling the SDK method
  // inline: `usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET` is
  // the SDK's own (still officially unstable) name for it, but we've now
  // verified it thoroughly enough to build on — leaving that name scattered
  // across call sites would make every future reader assume this feature is
  // shakier than it's actually proven to be. If a future SDK release renames
  // or stabilizes the method, this is the one place to update.
  async function fetchSubscriptionUsage(q) {
    return q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true });
  }

  let planUsageCache = null; // last successful {subscription_type, rate_limits}, or null (never fetched yet, or this account has no plan/quota — e.g. API-key/Bedrock/Vertex)
  let planUsagePromise = null; // single-flight in-flight fetch, same pattern as modelsWarmPromise
  let loggedPlanUsageUnavailable = false;

  function getCachedAccountUsage() {
    return planUsageCache;
  }

  // Single-flight: a timer tick and a just-finished turn landing at the same
  // moment collapse into one real fetch instead of two. Always resolves to
  // the best-known payload — a transient failure returns the last good
  // cache (if any) rather than null, so one bad poll never blanks out an
  // already-working bar; only a genuinely never-fetched-yet cache is null.
  function refreshPlanUsage() {
    if (planUsagePromise) return planUsagePromise;
    planUsagePromise = (async () => {
      const neverPrompt = (async function* () {
        await new Promise(() => {});
      })();
      const q = query({
        prompt: neverPrompt,
        options: { cwd: cwdRoot, permissionMode: "default" },
      });
      try {
        const usage = await fetchSubscriptionUsage(q);
        if (usage?.rate_limits_available) {
          planUsageCache = { subscription_type: usage.subscription_type, rate_limits: usage.rate_limits };
        }
      } finally {
        try {
          await q.interrupt();
        } catch (e) {
          console.error("[claude-code] plan-usage poll interrupt failed:", e.message);
        }
        // Same as the model warm-up above: this probe's generator never
        // completes, so interrupt() alone leaves the child running.
        try { q.close(); } catch { /* already closed */ }
      }
      return planUsageCache;
    })().catch((e) => {
      // Not a one-shot breaker: keep retrying on every future call (timer
      // tick or post-turn trigger) regardless of this failure, same
      // philosophy as the old per-turn code this replaces. Just rate-limit
      // the console spam.
      if (!loggedPlanUsageUnavailable) {
        loggedPlanUsageUnavailable = true;
        console.error(
          `[claude-code] plan-usage poll failed (will keep retrying, logging this class of failure once): ${e.message}`
        );
      }
      return planUsageCache;
    }).finally(() => {
      planUsagePromise = null; // let the next tick/trigger retry, success or failure
    });
    return planUsagePromise;
  }

  // ── Per-session "which model did this session actually use" ─────────────
  // listModels(sessionId) derives the picker's pre-selected value from the
  // session's own transcript (the last assistant entry's resolved
  // `message.model`), reverse-mapped to a picker alias via knownModels'
  // `resolvedModel` field, rather than falling back to a global default.
  // Claude Code genuinely restores a session's last-used model on resume, but
  // that restoration is only observable live through the system/init message
  // — which doesn't arrive until a real turn runs in resume mode — so the
  // on-disk transcript is the only cheap, turn-free source. Values are cached
  // per session and dropped whenever that session completes a turn, since
  // only a real turn can change the answer. (getSessionMessages() on even a
  // multi-MB transcript resolves in ~70ms here — the 9MB session in this
  // environment included — so a fresh look on a cache miss is not meaningfully
  // expensive; the cache just avoids re-reading it on every /models poll.)
  const derivedModelCache = new Map(); // sessionId -> resolved model id (string) | null

  // Last assistant entry backward until one carries a usable string
  // `message.model`. Subagent/internal entries can interleave, and some
  // entries carry a non-string placeholder, so scan rather than assume the
  // final entry.
  function lastAssistantModel(rawMessages) {
    for (let i = (rawMessages || []).length - 1; i >= 0; i--) {
      const entry = rawMessages[i];
      if (entry?.type !== "assistant") continue;
      const m = entry.message?.model;
      if (typeof m === "string" && m.length > 0) return m;
    }
    return null;
  }

  // Reverse-map a resolved model id (e.g. "claude-haiku-4-5-20251001") back to
  // the picker alias (`haiku`). Ambiguity is real, not hypothetical: `default`
  // and `sonnet` both resolve to the same underlying model, so on a tie we
  // deliberately prefer `default`. If no alias resolves (e.g. a removed/renamed
  // model, or a model only reachable through a gateway this process isn't
  // talking to), fall back to the raw resolved id — listModels() then reports
  // it as not present in `available`, which is exactly what the frontend needs
  // to render its "model unavailable" state.
  // THE BUG THESE EXIST FOR, found live on a real session. A transcript
  // records the model it ran as `claude-opus-5`. The lineup the SDK reports
  // calls the same thing `claude-opus-5[1m]`:
  //
  //   value="default"              resolvedModel="claude-opus-5[1m]"
  //   value="opus[1m]"             resolvedModel="claude-opus-5[1m]"
  //   value="claude-fable-5-1[1m]" resolvedModel="claude-fable-5-1"
  //   value="sonnet"               resolvedModel="claude-sonnet-5"
  //
  // An `===` comparison therefore matched Sonnet, Haiku and Fable but never
  // Opus, and the unmatched id was handed to the picker, which rendered
  // "⚠ claude-opus-5 (unavailable)" directly above the same model listed as
  // "Default (recommended)". Note the Fable row: the suffix sits on `value`
  // there and on `resolvedModel` for Opus, so there is no side of the
  // comparison that can be trusted to carry it.
  function baseModelId(id) {
    return typeof id === "string" ? id.replace(/\[[^\]]*\]$/, "") : id;
  }

  // Exact first, suffix-insensitive only as a fallback. The order matters:
  // if the lineup ever offers a model both with and without a context
  // window as separate entries, an exact match must win over a normalised
  // one rather than being outvoted by it.
  function matchingModelAliases(resolved) {
    if (typeof resolved !== "string" || !resolved) return [];
    const exact = knownModels.filter((m) => m.resolvedModel === resolved);
    if (exact.length) return exact;
    const want = baseModelId(resolved);
    return knownModels.filter((m) => baseModelId(m.resolvedModel) === want);
  }

  // `default` wins ties, unchanged. It is sometimes the wrong guess when two
  // aliases resolve to the same model, but it is stable and unambiguous,
  // which beats a cleverer rule that is right more often and predictable
  // never.
  function preferredAlias(matches) {
    const preferred = matches.find((m) => m.value === "default");
    if (preferred) return preferred.value;
    return matches.length ? matches[0].value : null;
  }

  // FOR DISPLAY — the model label on a bubble. Falls back to the id itself,
  // because a bubble labelled with a raw model id is more useful than one
  // labelled with nothing, and nothing downstream treats it as a claim.
  function aliasForResolvedModel(resolved) {
    if (typeof resolved !== "string" || !resolved) return null;
    return preferredAlias(matchingModelAliases(resolved)) || resolved;
  }

  // FOR THE PICKER — never the raw id. Whatever this returns becomes a
  // statement about availability: viewer.html renders an unmatched value as
  // "⚠ <it> (unavailable)" and blocks the textarea. Returning null says "we
  // do not know", which leaves the picker usable; returning a string we
  // could not identify says something false and confident about a model
  // that may be sitting right there in the list.
  function pickerAliasForResolvedModel(resolved) {
    if (typeof resolved !== "string" || !resolved) return null;
    return preferredAlias(matchingModelAliases(resolved));
  }

  async function derivedCurrentForSession(sessionId) {
    if (derivedModelCache.has(sessionId)) return derivedModelCache.get(sessionId);
    let resolved = null;
    try {
      const raw = await getSessionMessages(sessionId, { dir: cwdForSession(sessionId) });
      resolved = lastAssistantModel(raw);
    } catch (e) {
      // Session not reachable / no transcript — no derivation possible; same
      // treatment as "no session-specific model known": leave current unset so
      // the caller falls back to its default behavior.
      console.error(`[claude-code] failed to derive model for session ${sessionId}:`, e.message);
    }
    derivedModelCache.set(sessionId, resolved);
    return resolved;
  }

  function summarizeToolInput(toolInput) {
    if (typeof toolInput !== "object" || toolInput === null) {
      return String(toolInput);
    }
    const preferredKeys = ["command", "file_path", "pattern", "query", "url", "description"];
    let text = null;
    for (const key of preferredKeys) {
      if (key in toolInput) {
        text = String(toolInput[key]);
        break;
      }
    }
    if (text === null) text = JSON.stringify(toolInput);
    // Full text, never truncated — the viewer caps bubble *display* (scrollable
    // 400px body) and lets the user hide/collapse tool bubbles entirely, so
    // there's no reason to clip the content out of reach.
    return text;
  }

  // Plain-JS line diff (LCS-based) so Edit/Write tool calls can render a real
  // diff in the browser without adding an npm dependency — the deployed copy
  // is just file-copied, not npm-installed, so a new dependency would mean
  // remembering to also vendor node_modules on every deploy. O(n*m) DP table;
  // fine for typical old_string/new_string sizes. Capped below for huge edits.
  function diffLines(oldText, newText) {
    const a = oldText.split("\n");
    const b = newText.split("\n");
    const n = a.length, m = b.length;
    if (n * m > 400000) {
      return `- (${n} lines, too large to diff)\n+ (${m} lines, too large to diff)`;
    }
    const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    const lines = [];
    let i = 0, j = 0;
    while (i < n && j < m) {
      if (a[i] === b[j]) {
        lines.push(`  ${a[i]}`);
        i++; j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        lines.push(`- ${a[i]}`);
        i++;
      } else {
        lines.push(`+ ${b[j]}`);
        j++;
      }
    }
    while (i < n) { lines.push(`- ${a[i]}`); i++; }
    while (j < m) { lines.push(`+ ${b[j]}`); j++; }
    return lines.join("\n");
  }

  // Richer tool summary for Edit/MultiEdit/Write, showing an actual diff
  // instead of the plain one-liner summarizeToolInput() gives every other
  // tool. Falls through to summarizeToolInput() for anything else. Diff
  // content is full (never truncated) — the viewer caps the bubble's height
  // and lets the user hide/collapse it, so clipping costs the user nothing.
  function formatToolSummary(toolName, toolInput) {
    if (toolName === "Edit" && typeof toolInput?.old_string === "string" && typeof toolInput?.new_string === "string") {
      const diff = diffLines(toolInput.old_string, toolInput.new_string);
      return `\`Edit\` ${toolInput.file_path || ""}\n\`\`\`diff\n${diff}\n\`\`\``;
    }
    if (toolName === "MultiEdit" && Array.isArray(toolInput?.edits)) {
      const parts = toolInput.edits.map((e, idx) =>
        `--- edit ${idx + 1} ---\n${diffLines(e.old_string || "", e.new_string || "")}`);
      return `\`MultiEdit\` ${toolInput.file_path || ""}\n\`\`\`diff\n${parts.join("\n")}\n\`\`\``;
    }
    if (toolName === "Write" && typeof toolInput?.content === "string") {
      return `\`Write\` ${toolInput.file_path || ""}\n\`\`\`\n${toolInput.content}\n\`\`\``;
    }
    return `\`${toolName}\` ${summarizeToolInput(toolInput)}`;
  }

  // ── Session history conversion ───────────────────────────────────────────
  // Converting getSessionMessages() results into our {role, text, id, ts}
  // shape — deliberately the same shape the live broadcast path produces, so
  // history replays and live bubbles render identically. One known gap: SessionMessage
  // carries no per-entry timestamp, so historically-loaded messages get
  // ts: null (formatTs() in viewer.html already renders that as blank, not an
  // error). Another: unlike the live path, this doesn't distinguish a
  // task-notification "user" entry as its own "agent" role — a minor fidelity
  // loss versus the live broadcast path, not a functional gap. Unlike the
  // live stream, the full diff text of Edit/MultiEdit/Write tool bubbles
  // here is rebuilt independently from the SDK's stored tool_use input, so
  // history shows the same content the broadcast did.
  function extractTextFromContent(content) {
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      return content
        .filter((b) => b && b.type === "text" && b.text)
        .map((b) => b.text)
        .join("\n\n");
    }
    return "";
  }

  function toolUsesFromContent(content) {
    if (!Array.isArray(content)) return [];
    return content.filter((b) => b && b.type === "tool_use");
  }

  function isRealUserPrompt(content) {
    if (typeof content === "string") return content.trim().length > 0;
    if (Array.isArray(content)) {
      const hasText = content.some((b) => b && b.type === "text");
      const hasToolResult = content.some((b) => b && b.type === "tool_result");
      return hasText && !hasToolResult;
    }
    return false;
  }

  // `includeSubagent` is set only when converting a sub-agent's OWN
  // transcript, where every entry is by definition sub-agent-internal. In a
  // parent's transcript those entries are still skipped: they belong to the
  // child session's feed, not the parent's.
  // ── Deep history ────────────────────────────────────────────────────
  // getSessionMessages returns the CURRENT conversation view, which after a
  // compaction begins at the summary. Measured on a real session: the SDK
  // offered 1299 entries while the on-disk log held 6931, with 2201
  // user/assistant turns sitting before the SDK's window — including content
  // the model could no longer see.
  //
  // So this does not replace the SDK. It STITCHES: the SDK stays
  // authoritative for its own window (it curates away queue-operation,
  // atis-latch, attachment and other bookkeeping we have no business
  // interpreting), and the raw log supplies only what precedes it. The seam
  // is the uuid of the SDK's first entry, which is present in the log.
  //
  // Cost is not the reason this is opt-in for display: reading the whole
  // 13MB log measured 80ms against the SDK call's 82ms. The reason is that
  // the browser then has to render ~7x the bubbles.
  function deepHistoryFile(sessionId) {
    // Discovered by session id rather than derived from cwd. Session ids are
    // unique across project directories (verified: 49 files, 7 dirs, no
    // duplicate basenames), and derivation is exactly the bug that bites —
    // a cwd guess of /workspace instead of /workspace/podprompt silently
    // yields an empty read.
    let dirs;
    try {
      dirs = readdirSync(PROJECTS_DIR);
    } catch {
      return null;
    }
    for (const d of dirs) {
      const candidate = nodePath.join(PROJECTS_DIR, d, `${sessionId}.jsonl`);
      if (existsSync(candidate)) return candidate;
    }
    return null;
  }

  function readRawSessionLog(file) {
    const out = [];
    let text;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      return out;
    }
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      // One torn line (a crash mid-write) must not lose the whole log.
      try { out.push(JSON.parse(line)); } catch { /* skip */ }
    }
    return out;
  }

  // Entries from the log that precede the SDK's window. Returns [] whenever
  // anything is uncertain — a missing file, an unrecognised seam — because
  // showing a partial-but-honest view beats guessing at a stitch point.
  function historyBeforeSdkWindow(sessionId, sdkMessages) {
    const firstUuid = sdkMessages?.[0]?.uuid;
    if (!firstUuid) return [];
    const file = deepHistoryFile(sessionId);
    if (!file) return [];
    const raw = readRawSessionLog(file);
    const seam = raw.findIndex((e) => e?.uuid === firstUuid);
    if (seam <= 0) return []; // not found, or the SDK already starts at the top
    // Deduped against the SDK window: the append-only log can carry revised
    // entries whose uuids reappear later. Measured 2 such overlaps on a real
    // session, so this is load-bearing rather than belt-and-braces.
    const sdkUuids = new Set(sdkMessages.map((e) => e?.uuid).filter(Boolean));
    return raw.slice(0, seam).filter((e) => e?.uuid && !sdkUuids.has(e.uuid));
  }

  function convertSessionMessages(rawMessages, { includeSubagent = false } = {}) {
    const out = [];
    for (const entry of rawMessages) {
      // Same fragility-margin as the opencode backend's converter: one
      // odd-shaped JSONL entry (a partial line from a crash, an interstitial
      // bookkeeping message, a subagent message missing `message.something`)
      // must not blank that session's whole rendered history. Convert
      // per-entry; skip what's unusable, keep the rest.
      try {
        // Sub-agent-internal entries belong to that sub-agent's own child
        // session, not here — skipped in a parent's transcript, kept when we
        // are converting the sub-agent's own file. isSidechain is the older
        // CLI builds' spelling of the same thing.
        if (!includeSubagent && (entry.parent_agent_id || entry.isSidechain)) continue;
        const content = entry.message?.content;

        if (entry.type === "assistant") {
          // Get model for this assistant message from transcript entry
          const msgModel = entry.message?.model;
          const model = msgModel ? aliasForResolvedModel(msgModel) : null;
          // Thinking blocks first (each its own bubble, matching the live
          // stream's per-block broadcast). Without this the browser's
          // in-memory log would re-seed tool/assistant text but silently
          // drop every reasoning block on a fresh server.py connect — the
          // source of thinking bubbles vanishing across a container restart.
          // The live bubble ids recorded under this transcript uuid (see
          // uuidToBubbleId) are used when available — positional by index
          // among the *visible* thinking blocks here, which is exactly the
          // order the tracker announced them in — with the derived
          // `uuid-thinking-k` fallback for anything the pairer missed.
          let thinkIdx = 0;
          const knownIds = (entry.uuid && uuidToBubbleId.get(entry.uuid)) || null;
          for (const b of (Array.isArray(content) ? content : [])) {
            if (b?.type === "thinking" && b?.thinking) {
              const paired = knownIds?.thinking?.[thinkIdx] || null;
              out.push({ role: "thinking", text: b.thinking, id: paired || `${entry.uuid}-thinking-${thinkIdx}`, ts: null, model: model || null });
              thinkIdx++;
            }
          }
          const text = extractTextFromContent(content);
          if (text.trim()) out.push({ role: "assistant", text, id: knownIds?.text || entry.uuid, ts: null, model: model || null });
          for (const tu of toolUsesFromContent(content)) {
            out.push({ role: "tool", text: formatToolSummary(tu.name, tu.input), id: tu.id, ts: null, model: model || null });
          }
        } else if (entry.type === "user" && isRealUserPrompt(content)) {
          const text = extractTextFromContent(content);
          if (text.trim()) out.push({ role: "user", text, id: entry.uuid, ts: null, model: null });
        }
      } catch (e) {
        console.error("[claude-code] skipped a history entry during conversion:", e.message);
      }
    }
    return out;
  }

  // ── canUseTool: permission approval + AskUserQuestion, both via the shared
  // requestApproval hook (which owns the pendingApprovals map and the
  // broadcast to server.py) ───────────────────────────────────────────────
  // A factory rather than one shared function, since it needs to know which
  // session's turn it's guarding — canUseTool's own callback signature carries
  // no session identifier, so this closes over one instead. Also takes the
  // session's shared `state` bag so it can read `state.autoApprove` fresh on
  // every single tool call (not just once at turn start) — toggling the
  // browser's auto-approve checkbox off mid-turn takes effect starting with
  // the very next tool call, not just the next turn.
  function makeCanUseTool(sessionId, state) {
    return async function canUseTool(toolName, toolInput, options) {
      // Which sub-agent (if any) this ask belongs to. canUseTool itself is
      // told nothing about that, so the answer comes from the hook firing
      // alongside it — see the attribution block near the top of this file.
      const hint = await awaitAgentHint(toolName, toolInput, childIdForTask.size);
      const askingChildId = hint?.agentId ? (childIdForAgent.get(hint.agentId) || null) : null;
      // The card belongs in the asking sub-agent's own session: that is where
      // its transcript lives, so the approval sits next to the work that
      // prompted it instead of in a parent feed that never mentions it.
      const target = askingChildId || sessionId;

      if (toolName === "AskUserQuestion") {
        // Deliberately NOT short-circuited by auto-approve — that flag only
        // concerns tool-permission gating, not answering substantive
        // questions Claude is asking the user; those always still reach the
        // browser regardless.
        //
        // requestApproval resolves with { text, structured } for a question
        // (see driver.mjs's /permission-response — text/structured shape
        // added alongside per-question "Other" free-text support so
        // backends/opencode.mjs's replyQuestion can consume per-question
        // answers directly instead of re-parsing a joined string). This
        // backend only ever wants the plain-text form — Claude reads the
        // answer as a crafted deny message, not structured data.
        const answer = await requestApproval(target, "question", toolName, toolInput);
        // Verified: canUseTool fires for AskUserQuestion, but `allow` alone
        // leaves it unanswered ("The user did not answer the questions").
        // Denying with a crafted message is the mechanism that actually
        // works — Claude treats the message as the real answer.
        return { behavior: "deny", message: `The user answered: ${answer.text}` };
      }

      // Inherited down the tree, so a sub-agent of an auto-approved parent is
      // covered without the user ticking anything per child. On this backend
      // a sub-agent's calls already arrive on the parent's state, so this is
      // belt and braces for the cross-backend case.
      if (state.autoApprove || autoApproveForSession?.(sessionId)) {
        return { behavior: "allow", updatedInput: toolInput };
      }

      // options.suggestions is the SDK's own offer of rules that would stop
      // this ask recurring this session ("Typically if presenting the user an
      // option 'always allow' or similar, then this full set of suggestions
      // should be returned as the updatedPermissions in the
      // PermissionResult"). Passed to the browser so the card can offer that
      // third choice; returned as updatedPermissions when the user takes it.
      const suggestions = Array.isArray(options?.suggestions) ? options.suggestions : null;
      const decision = await requestApproval(target, "permission", toolName, toolInput, {
        suggestions,
        // Only offerable when the SDK actually proposed rules for this call;
        // without them there is nothing to widen and "Always allow" would be
        // a button that quietly behaved like a plain Allow.
        canAlwaysAllow: !!(suggestions && suggestions.length),
        // Named only when a sub-agent asked but could not be pinned to its
        // own session — then the card at least says who is asking rather
        // than reading as though the main thread asked.
        agentType: (!askingChildId && hint?.agentType) ? hint.agentType : null,
      });
      if (decision && decision.allow) {
        return {
          behavior: "allow",
          updatedInput: toolInput,
          ...(decision.always && suggestions && suggestions.length
            ? { updatedPermissions: suggestions }
            : {}),
        };
      }
      return { behavior: "deny", message: (decision && decision.message) || "Denied by user" };
    };
  }

  // ── Live partial-message streaming (includePartialMessages) ────────────────
  // The SDK emits raw Anthropic stream events (message_start/content_block_*/
  // message_delta/message_stop) alongside the normal message stream when
  // includePartialMessages is on. An earlier version of this tracker tried to
  // pair each streamed block with the *separately arriving* complete
  // per-block assistant message (SDKAssistantMessage doc: "the CLI emits one
  // assistant message per completed content block") via a type-keyed FIFO —
  // that broke in two ways found by hand: (1) a thinking block that streams
  // no visible text at all (redacted/summarized-away reasoning — the API
  // otherwise streams only pings for it) still got a bubble eagerly created
  // at content_block_start, which then never received a finalize broadcast
  // and sat empty forever; (2) whenever step (1) happened, the FIFO desynced
  // for every later block of the *same type* in that turn — one skipped
  // dequeue shifts everything after it onto the wrong id, leaving orphaned
  // live bubbles stuck mid-stream with the blinking cursor never cleared.
  //
  // Fix: don't cross-reference the complete assistant message at all. Treat
  // the stream events as the sole source of truth — content_block_start opens
  // bookkeeping only (no bubble yet), the first non-empty delta announces the
  // bubble (stream_start) so a block that never produces real text never gets
  // one, and content_block_stop broadcasts the finalize itself under the same
  // id the live deltas used, so there's no separate id to match up and no
  // FIFO to desync. sawStreamEvents is a whole-turn fallback flag: if this
  // turn produced no stream events at all (e.g. a future SDK path that
  // doesn't honor includePartialMessages), the complete-message loop below
  // still broadcasts text/thinking directly so content is never silently
  // dropped.
  function makeStreamTracker(sessionId) {
    const liveBlocks = new Map(); // stream index -> { id, type, text, started }
    // Announced bubble ids per type, in streaming order. Filled when a block
    // first announces its bubble (first non-whitespace delta); drained once
    // per completed assistant message by consume() via takeAnnouncedIds() to
    // build the best-effort uuid->bubble-id map for history re-seeding (see
    // uuidToBubbleId / getSessionHistory). This is a strict one-way drain —
    // it does NOT resurrect the old id-cross-referencing for LIVE broadcasts,
    // which remain driven entirely by content_block_stop under each block's
    // own id (the documented FIFO-desync bug this tracker was rewritten to
    // avoid). Only the *smallest* answer we need is shared: "which ids got
    // announced this turn, in stream order", keyed by type — which aligns a
    // posteriori with convertSessionMessages' own non-empty-block ordering.
    const announcedByType = { text: [], thinking: [] };
    let sawStreamEvents = false;
    // Per-TYPE, because the fallback below needs to be per-type. A single
    // whole-turn flag meant that if the CLI streamed text blocks but not
    // thinking blocks, thinking was suppressed both ways: never streamed, and
    // never re-broadcast from the complete message either, because the flag
    // was already true. Thinking then existed on disk but never appeared
    // live — which is exactly how it behaved.
    const announcedStreamByType = { text: false, thinking: false };
    // The model for the message currently streaming. Captured here because
    // this is the ONLY place it is known in time: modelByUuid is filled from
    // the complete assistant message, which arrives AFTER its blocks have
    // streamed, and a streamed text block never gets a final broadcast (that
    // is suppressed to avoid duplicating the bubble). So without this the
    // model label was simply absent on every live turn and only appeared
    // when history was re-read from disk — which is exactly how it looked.
    let streamingModel = null;

    function handleStreamEvent(event) {
      if (!event) return;

      // message_start carries the model for everything that follows it.
      if (event.type === "message_start") {
        const m = event.message?.model;
        if (m) streamingModel = aliasForResolvedModel(m);
        return;
      }

      if (event.type === "content_block_start") {
        const block = event.content_block;
        if (block?.type === "text" || block?.type === "thinking") {
          sawStreamEvents = true;
          liveBlocks.set(event.index, { id: randomUUID(), type: block.type, text: "", started: false });
        }
        return;
      }

      if (event.type === "content_block_delta") {
        const entry = liveBlocks.get(event.index);
        if (!entry) return;
        const delta = event.delta;
        const chunk = delta?.type === "text_delta" ? delta.text
                    : delta?.type === "thinking_delta" ? delta.thinking
                    : null;
        if (!chunk) return; // ignore empty text and non-text deltas (signature_delta, pings, ...)
        // Skip whitespace-only deltas to prevent empty MODEL bubbles
        if (!chunk.trim()) return;
        entry.text += chunk;
        const role = entry.type === "thinking" ? "thinking" : "assistant";
        if (!entry.started) {
          entry.started = true;
          // Record the bubble's id now that it actually exists (a block that
          // never produces visible text never announces and never gets here).
          announcedByType[entry.type].push(entry.id);
          // Recorded when a bubble is genuinely created, not at
          // content_block_start: a block that never produces visible content
          // announces nothing, and must not suppress its own fallback.
          announcedStreamByType[entry.type] = true;
          // Carrying the model here matches what the opencode backend
          // already does, and is what the viewer's stream_start handler
          // reads to label the bubble.
          broadcastStatus(sessionId, { type: "stream_start", id: entry.id, role, model: streamingModel });
        }
        broadcastStatus(sessionId, { type: "stream_delta", id: entry.id, role, text: entry.text });
        return;
      }

        if (event.type === "content_block_stop") {
          const entry = liveBlocks.get(event.index);
          if (!entry) return;
          liveBlocks.delete(event.index);
          if (!entry.text.trim()) return; // never produced visible content — no bubble exists, nothing to finalize
          // Carries the model. This finalizing broadcast lands on the SAME
          // bubble id the stream_start already labelled, so passing null here
          // actively erased it — the model name appeared while the bubble was
          // being typed and vanished the moment it finished.
          broadcast(sessionId, entry.type === "thinking" ? "thinking" : "assistant",
            entry.text, entry.id, null, streamingModel);
        }
    }

    return {
      handleStreamEvent,
      get sawStreamEvents() { return sawStreamEvents; },
      // Null when message_start carried no model, which is the only case the
      // stream_model fallback below exists for.
      get streamingModel() { return streamingModel; },
      // "Did a bubble of this type actually get streamed this turn?" — the
      // question each fallback below needs to ask about ITS OWN type.
      streamedType(type) { return !!announcedStreamByType[type]; },
      // Take (and empty) the announced ids of one type, in announced order —
      // called once per completed assistant message so each uuid's pairing is
      // built from exactly that message's own blocks. Best-effort: any
      // mismatch with the transcript's block set just leaves the converter's
      // fallback ids in place.
      takeAnnouncedIds(type) {
        const taken = announcedByType[type];
        announcedByType[type] = [];
        return taken;
      },
    };
  }

  // ── Drive one turn ───────────────────────────────────────────────────────
  // The prompt is wrapped in an async generator rather than passed as a bare
  // string, specifically so we can supply our own uuid for the user's message.
  // That uuid lands unchanged as the transcript entry's own `uuid` for this
  // turn (same property already confirmed for assistant messages) — so
  // broadcasting it immediately, before query() even starts, gives correct
  // chronological ordering with no risk of a mismatched-id duplicate, now that
  // nothing else will ever independently re-emit this same content.
  //
  // That uuid earns a second job below: the CLI echoes it back on the `result`
  // for whichever turn consumed the prompt, which is how this turn recognises
  // its OWN ending. See makeInputQueue and turn-binding.mjs — getting that
  // wrong is what broke permissions for whole turns before 2026-11-10.
  //
  // Still spawn-per-turn: the generator parks until the turn ends and the
  // query is closed right after, so no process outlives its turn.
  //
  // Bootstrap ambiguity: the first time this process is asked to run a turn
  // in a given session id, it doesn't know whether that id is brand new
  // (client-minted for "new chat" — needs `sessionId` create-mode) or an
  // existing session on disk this process just hasn't touched yet (needs
  // `resume`). Empirically verified: passing `sessionId` for an id that
  // already has history does NOT throw synchronously from query() itself —
  // the CLI subprocess exits (code 1, "Session ID ... is already in use")
  // and the error only surfaces when iterating the async generator. This
  // wraps the whole first-attempt turn (query + full iteration) and retries
  // once with `resume` if it fails, which is where the real failure lands.
  //
  // `state` is the shared per-session bag driver.mjs owns (cwd, turnInFlight,
  // abortController, bootstrapped) — this backend reads/writes those same
  // fields directly rather than keeping its own shadow copy, since driver.mjs
  // already needs `turnInFlight`/`abortController` for its own /abort and
  // /prompt-busy-check routes regardless of which backend is active.
  async function runTurn(sessionId, promptText, state) {
    // Host-path stamping now happens generically in driver.mjs's own
    // runTurn() wrapper, once for every backend — see its comment.
    state.turnInFlight = true;
    // Per-turn, because the condition it counts is per-turn: see the
    // permission-channel alarm in the message loop below.
    state.permChannelFailures = 0;
    // `backend` here lets server.py's /status handler seed this session's
    // history from disk (if it hasn't already) before this turn's own
    // broadcasts start landing — see the comment on server.py's turn_start
    // handling for why that has to happen here, not only on a browser's
    // GET /events, and why the backend hint is required.
    broadcastStatus(sessionId, { type: "turn_start", backend: "claude-code" });

    const streamTracker = makeStreamTracker(sessionId);
    // Wrapped below, once pendingPermissionCount exists, so the safety net can
    // tell "stalled" from "waiting for a human to click approve".
    const decidePermission = makeCanUseTool(sessionId, state);

    const userMsgUuid = randomUUID();
    // The bubble shows what the user actually typed. state.pendingSeed (set
    // by driver.mjs on the first turn of a promoted sub-agent) carries that
    // sub-agent's transcript to the MODEL only — otherwise the feed would
    // open with a wall of replayed context the user did not write, directly
    // above the transcript it was replayed from.
    const seed = state.pendingSeed || null;
    state.pendingSeed = null;
    const modelPrompt = seed ? `${seed}\n\n${promptText}` : promptText;
    broadcastUserPrompt(sessionId, promptText, userMsgUuid, state.turnOrigin);

    // THE GENERATOR MUST NOT FINISH UNTIL THE TURN DOES.
    //
    // When this generator returns, the SDK waits for the first `result` and
    // then closes stdin to the CLI — its own debug line says so: "Calling
    // transport.endInput() to close stdin to CLI process". canUseTool answers
    // travel over that stdin, so the first result silently ends this turn's
    // ability to obtain ANY permission decision.
    //
    // That is harmless when the first result is also the last, which is the
    // usual case and why this went unnoticed. It is not harmless when Claude
    // Code emits one early — clearing a background task orphaned by a previous
    // turn produces a complete result about a millisecond after init. The rest
    // of the turn then runs with a dead permission channel while looking
    // entirely healthy: internally-permitted tools still work, text still
    // streams, and the turn still ends "successfully".
    //
    // So the generator parks on `gate` instead, and the message loop opens it
    // on the result that is actually ours (see resultBelongsToTurn). Reproduced
    // and fixed under test 2026-11-10; see turn-binding.mjs.
    // THE TURN'S INPUT: the opening prompt, then anything the driver pushes
    // in while the turn is still running, then end.
    //
    // The second part is what makes mid-turn delivery possible. A message
    // handed to push() is picked up by the model at its NEXT STEP BOUNDARY —
    // once the tool call in flight returns — with nothing aborted and no work
    // discarded. Measured 2026-11-11: injected 5s into a three-step turn
    // whose first step had 9s left to run, and step two obeyed it. That is
    // the same semantics OpenCode gives `delivery: "steer"`, which is not
    // a coincidence: an agent loop is inference -> tools -> inference, and a
    // step boundary is the only place a message can enter without throwing
    // away the work in progress.
    //
    // This replaces a gate that yielded exactly one message and then parked.
    // The parking is still essential and still here — see below — but there
    // is now a queue behind it.
    //
    // A FRESH QUEUE PER ATTEMPT. Once iterated (even partially, even to a
    // thrown error) a JS generator is exhausted and cannot be replayed, and
    // the resume-retry below needs its own.
    //
    // PUSH MUST NOT LIE. The driver re-queues whatever push() refuses, so a
    // message accepted here and then silently dropped is a message lost
    // outright — precisely the failure the delivery core exists to make
    // impossible ("a silently dropped message is indistinguishable to a model
    // from a peer that chose not to answer"). Three things make the answer
    // trustworthy against a close landing mid-push: `closed` is set
    // SYNCHRONOUSLY by open(), push() refuses the instant it is set, and the
    // generator drains anything already in `pending` even after closing. So a
    // message that got in before the close is still delivered, and one that
    // did not is reported as refused rather than swallowed.
    function makeInputQueue() {
      const pending = [{
        type: "user",
        message: { role: "user", content: modelPrompt },
        parent_tool_use_id: null,
        // Also what binds this turn's result back to this turn. The CLI
        // echoes it on the result for whichever turn consumed the prompt.
        // Injected messages below get their own ids; the turn stays bound to
        // THIS one, which remains in the result's uuid list either way.
        uuid: userMsgUuid,
      }];
      let wake = null;
      let closed = false;
      function bump() { const w = wake; wake = null; if (w) w(); }
      // DELIVERED BUT NOT YET ANSWERED. A result names the user messages it
      // consumed (`user_message_uuids`), so this set is the exact answer to
      // "has the model finished everything we handed it?" -- and the reason
      // the turn can tell "my work is done" apart from "a result arrived".
      // Without it, a message folded in microseconds before the result is
      // handed to the model in the same breath as stdin closing, and every
      // permission-gated thing it then does fails.
      const outstanding = new Set();
      return {
        accepting: () => !closed,
        pendingCount: () => pending.length,
        outstandingCount: () => outstanding.size,
        // Everything this result accounts for is answered. Unknown uuids are
        // ignored rather than treated as an error: the CLI legitimately
        // reports internally-enqueued ones we never sent.
        settle(uuids) {
          for (const u of uuids || []) outstanding.delete(u);
        },
        push(text) {
          if (closed) return false;
          pending.push({
            type: "user",
            message: { role: "user", content: text },
            parent_tool_use_id: null,
            uuid: randomUUID(),
          });
          bump();
          return true;
        },
        // Named `open` because it ends the turn the way the gate it replaces
        // did: the generator finishing is what lets the SDK close stdin.
        // Resolve-once and never throwing, for the same reason the gate was —
        // an error raised in here would surface from deep inside the SDK's
        // input pump rather than as this turn's outcome.
        open() { closed = true; bump(); },
        stream: (async function* () {
          for (;;) {
            while (pending.length) {
              const next = pending.shift();
              // Recorded as it goes out, not as it goes in: a message still
              // in `pending` has not reached the model and must not hold the
              // turn open on its own account -- pendingCount() covers that
              // case, and conflating the two is how the race survives a fix
              // that only tracks what was delivered.
              if (next.uuid) outstanding.add(next.uuid);
              yield next;
            }
            if (closed) return;
            await new Promise((resolve) => { wake = resolve; });
          }
        })(),
      };
    }

    // Turn-scoped so consume()'s finally can clear it no matter how the turn
    // ends — a stray timer outliving its turn could close the NEXT query to
    // land on state.liveQuery.
    let foreignResultTimer = null;
    let lastMessageAt = Date.now();
    // Set when the safety net, not the turn itself, decided to stop. The
    // catch below needs to know, because closing the query makes the iterator
    // throw and the net's diagnostic is the one worth keeping.
    let endedBySafetyNet = false;
    function disarmSafetyNet() {
      if (foreignResultTimer) { clearInterval(foreignResultTimer); foreignResultTimer = null; }
    }

    // How many permission decisions this turn is currently waiting on. Only
    // used to hold off the safety net: a human taking their time over an
    // approval card is not a stall.
    let pendingPermissionCount = 0;

    // ── What the turn still has outstanding ─────────────────────────────────
    // A result is not the end of a turn; it is the end of a BATCH OF WORK.
    // The turn is over when the model has nothing left that we or the CLI
    // handed it. Three sources, each read from something the runtime states
    // about itself -- no timing anywhere in this decision:
    //
    //   1. our queue still holds a message (pendingCount)
    //   2. a message we delivered is unanswered  (outstandingCount)
    //   3. the CLI has a live background task that will notify it later
    //
    // (3) is the one that actually bit on 2026-11-11: a backgrounded Bash job
    // reported in six milliseconds after the turn's result, the gate had
    // already opened, and every permission-gated tool call for the rest of
    // that work failed. Measured: a `sleep 12` run in the background leaves
    // `background_tasks_changed` holding one live task across the result that
    // follows it, and clears it 11 seconds later.
    //
    // REPLACE SEMANTICS, per the SDK: "Every live background task after the
    // change. REPLACE semantics: swap your set for this payload." So this is
    // a snapshot, never a counter -- there is no decrement to miss and no way
    // for it to drift into holding a turn open forever.
    let liveBackgroundTasks = [];
    // `ambient` is the SDK's own flag for work that is "not activity ... hosts
    // should exclude them from activity indicators" -- live-update watchers
    // and housekeeping, which may never finish. Counting those would hold
    // every turn open until the safety net fired. This file already honours
    // exactly this distinction when deciding what is a real sub-agent.
    // Set once our own result has been seen. Needed because the gate can
    // become closeable at a moment when NO result is arriving -- the last
    // background task finishing, for instance -- and without this the turn
    // would sit until the safety net ended it.
    let sawOurResult = false;

    function outstanding(gate) {
      return outstandingWork({
        queued: gate.pendingCount(),
        unanswered: gate.outstandingCount(),
        backgroundTasks: liveBackgroundTasks,
      });
    }
    const turnStillHasWork = (gate) => outstanding(gate).total > 0;

    // Opens the gate only when there is nothing left. Returns whether it did,
    // so the caller can tell "the turn ended" from "the turn continues".
    // Takes the gate rather than closing over one: the bootstrap retry builds
    // a SECOND queue, and a helper bound to the first would quietly decide
    // the second attempt's turn using the dead attempt's state.
    // The ONE bound in all of this, and it is the pre-existing one: a turn
    // held open must still end if nothing ever arrives. Armed from two
    // places now -- a foreign result, and a turn held open for outstanding
    // work -- because both are states where our own result alone will not
    // end the turn.
    //
    // A REPEATING check, not a one-shot. The first draft was a single
    // setTimeout that returned early when a permission card was outstanding,
    // which silently retired the net for the rest of the turn since nothing
    // re-armed it. Waiting on a human counts as activity rather than as a
    // reason to skip a tick, so a slow human cannot shorten the grace of
    // whatever follows.
    function armSafetyNet(gate, q, why) {
      if (foreignResultTimer) return;
      foreignResultTimer = setInterval(() => {
        const action = safetyNetAction({
          msSinceLastMessage: Date.now() - lastMessageAt,
          pendingPermissions: pendingPermissionCount,
          graceMs: FOREIGN_RESULT_GRACE_MS,
        });
        if (action === "defer") { lastMessageAt = Date.now(); return; }
        if (action === "wait") return;
        console.error(`[claude-code] session ${sessionId}: ${why}, and nothing arrived for`
          + ` ${FOREIGN_RESULT_GRACE_MS}ms. Ending the turn.`);
        // NAMED, NOT SWALLOWED. A message still sitting in the queue here was
        // never handed to the model, and the turn is now ending -- so it is
        // lost. Delivering it instead is the bug this whole change exists to
        // fix (it would arrive as stdin closes), and dropping it silently is
        // what the delivery core is built to prevent. The expected count is
        // zero: the gate stays OPEN while anything is pending, so the
        // generator keeps draining it.
        if (gate.pendingCount() > 0) {
          console.error(`[claude-code] session ${sessionId}: ${gate.pendingCount()} message(s)`
            + " were still queued for the model when the turn was ended by the safety net."
            + " They were not delivered. This should not happen — please report it.");
        }
        endedBySafetyNet = true;
        state.turnOutcome = state.turnOutcome || {
          reason: "error",
          error: "turn produced no result of its own (stalled after unrelated result)",
        };
        disarmSafetyNet();
        gate.open();
        try { q.close(); } catch { /* already closed */ }
      }, SAFETY_NET_POLL_MS);
    }

    function closeGateIfDone(gate) {
      if (!sawOurResult || turnStillHasWork(gate)) return false;
      disarmSafetyNet();
      gate.open();
      return true;
    }
    const canUseTool = async (...args) => {
      pendingPermissionCount++;
      try {
        return await decidePermission(...args);
      } finally {
        pendingPermissionCount--;
      }
    };

    const abortController = new AbortController();
    state.abortController = abortController;

    // Built PER TURN, closing over this turn's sessionId. That closure IS
    // the identity guarantee: the model passes only its declared arguments,
    // and who is calling arrives alongside, out of its reach. Nothing here
    // accepts a caller-supplied "from" — if a model could assert who it is,
    // every trust rule downstream would be decorative.
    const messagingServer = messaging ? createSdkMcpServer({
      name: "podprompt",
      version: "1.0.0",
      // Surfaced to the model as an MCP instructions block. The one place
      // to state what this server is FOR, which matters because the host
      // harness may provide its own agent-messaging tools that look similar
      // and mean something else.
      instructions:
        "Tools for talking to the other PodPrompt sessions running alongside this one — "
        + "the chats visible in the user's PodPrompt window. They are addressed by "
        + "@handle, which you get from list_sessions. These are NOT sub-agents you "
        + "spawned, and NOT the agents of any other messaging tool your harness "
        + "provides; those are separate and unrelated. Call list_sessions first.",
      tools: [
        tool(
          "list_sessions",
          "List the other PodPrompt sessions (the chats in the user's PodPrompt window) that "
          + "you can message, with their @handle, backend, whether they are idle or busy, and "
          + "how they relate to you. Shows the most recently active first; use search or all "
          + "to reach the rest. These are not sub-agents and not your harness's own agents. "
          + "Use this whenever the user refers to another session, chat or @handle. Then send "
          + "to one with message_session, or create a new session on another backend with "
          + "delegate_session.",
          {
            search: z.string().optional()
              .describe("Only peers whose handle or title contains this text."),
            all: z.boolean().optional()
              .describe("Return every addressable peer instead of just the most recent. Lifts the default cap; a limit you pass alongside it is still respected."),
            limit: z.number().optional()
              .describe("How many to return (default 20)."),
          },
          async (args) => {
            try {
              const res = await messaging.listPeers(sessionId, args || {});
              // Always say what was held back. Silently showing a subset
              // would leave a model unable to tell that a peer it needs
              // exists at all.
              const note = res.truncated
                ? `\n\nShowing ${res.shown} of ${res.matched}`
                  + (res.search ? ` matching "${res.search}"` : ` (${res.total} total`)
                  + `${res.search ? "" : ")"}. `
                  + `Call again with all=true, a higher limit, or a search term to see the rest.`
                : (res.search ? `\n\n${res.matched} of ${res.total} peers match "${res.search}".` : "");
              return {
                content: [{
                  type: "text",
                  text: res.peers.length
                    ? JSON.stringify(res.peers, null, 2) + note
                    : (res.search
                        ? `No peer matches "${res.search}" (${res.total} sessions are addressable).`
                        : "No other sessions are currently addressable."),
                }],
              };
            } catch (e) {
              return { content: [{ type: "text", text: `Could not list peers: ${e.message}` }] };
            }
          },
          // ALWAYS loaded, unlike its two siblings. Without this the tool is
          // deferred behind tool search, and a host harness that ships its
          // own always-present agent-messaging tools wins every time — the
          // model never sees ours to choose it. Verified: with identical
          // phrasing the model reached for the built-in ListAgents twice.
          //
          // Only this one is always loaded. It is the discovery entry point
          // and its description names the other two, so one tool's worth of
          // prompt buys access to all three.
        ),
        tool(
          "read_session",
          "Read the transcript of a PodPrompt session — another one, or your OWN. Use it to recover something said EARLIER in this conversation that you no longer remember or that was summarised away by compaction, to re-read what the user told you before, or to find detail a delegated session did not include in its final reply. Search by text, or page with from=. Returns numbered entries, most recent by default.",
          {
            session: z.string().optional().describe("Which session: an @handle from list_sessions, or \"me\" for this session's own transcript (the default)."),
            search: z.string().optional().describe("Only entries containing this text. The main way to find something specific without reading everything."),
            from: z.number().optional().describe("Start at this entry number and read forwards — use it to reach the BEGINNING of a long session, which the default (most recent) will not show."),
            last: z.number().optional().describe("Only the final N entries."),
            role: z.enum(["assistant", "user", "tool"]).optional().describe("Only entries of this kind: assistant, user or tool. Tool entries hold command output and are often where a detail actually lives."),
            limit: z.number().optional().describe("How many entries to return (default 10, max 25)."),
          },
          async (args) => {
            try {
              const result = await messaging.readSession(sessionId, args || {});
              return { content: [{ type: "text", text: messaging.renderReadSession(result) }] };
            } catch (e) {
              return { content: [{ type: "text", text: `Could not read that session: ${e.message}` }] };
            }
          },
        ),
        tool(
          "message_session",
          "Send a message to another PodPrompt session, addressed by an @handle from "
          + "list_sessions. Delivered when that session is idle; it replies by messaging "
          + "you back, so this does not block and does not return their answer. Can also "
          + "restart a stalled session. Use this ONLY for PodPrompt sessions — not for "
          + "sub-agents you spawned, and not for any other agent-messaging tool your "
          + "harness provides.",
          {
            to: z.string().describe('Session handle, e.g. "@researcher". Get these from list_sessions.'),
            text: z.string().describe("What to say. Include enough context to act on alone."),
            resume: z.boolean().optional().describe(
              "Set true for a session list_sessions reports as stalled. Sends the standard"
              + " continuation prompt for however its turn died; your text, if any, is"
              + " appended rather than replaced."),
          },
          async (args) => {
            try {
              // Awaited: delivery can now fold a message into the recipient's
              // RUNNING turn, and on a backend that does so over HTTP the
              // answer is a promise. Without the await the receipt would be
              // the promise itself and every send would report success.
              const receipt = await messaging.message(sessionId, args);
              return { content: [{ type: "text", text: messaging.describeReceipt(receipt, args.to) }] };
            } catch (e) {
              return { content: [{ type: "text", text: `Message failed: ${e.message}` }] };
            }
          },
        ),
        tool(
          "delegate_session",
          "Create a NEW PodPrompt session on a chosen backend and give it work. PREFER THIS "
          + "over spawning an ordinary sub-agent for anything substantial: it can run on a "
          + "different backend or model than yours, and by default it is asynchronous — your "
          + "turn ends right away and the result arrives later as a message, so the user is "
          + "not left waiting. Use a plain sub-agent (or await=true) only when the work is "
          + "quick and you need its answer inside this turn. "
          + "You get back only its FINAL reply, not its whole transcript — so say what the answer should look like and ask for it last. You also get an @handle: follow up with message_session, and the user can open the session to read it in full.",
          {
            backend: z.enum(["claude-code", "opencode"])
              .describe("Which backend the new session should run on."),
            prompt: z.string()
              .describe("The work, stated so it stands alone. The new session starts a FRESH conversation: it cannot see this one, anything you have read, or the instructions you were given — if it needs background, put it here. It DOES share the same workspace and working directory, so refer to files by path rather than pasting them."),
            title: z.string().optional()
              .describe("Short label for the new session."),
            model: z.string().optional()
              .describe("Which model the new session runs on. Omit to inherit yours when the"
                + " backend matches, or that backend's default otherwise. Model ids differ by"
                + " backend and are not listed anywhere — if you want a particular one and do"
                + " not know its id, just guess: an unrecognized value is rejected with the"
                + " full list of ids that backend accepts, and nothing else happens, so you"
                + " can immediately call again with a real one."),
            await: z.boolean().optional()
              .describe("Default false: returns immediately and the result arrives later as a "
                + "message. Set true ONLY for quick work whose answer you need inside this "
                + "turn — it holds your turn open until the new session finishes."),
          },
          async (args, extra) => {
            try {
              const receipt = await messaging.delegate(sessionId, {
                backend: args.backend,
                prompt: args.prompt,
                title: args.title || null,
                model: args.model || null,
                awaitResult: args.await === true,
                // The assistant's own tool_use id for THIS call, which is
                // also the id broadcast() keys this call's bubble by — so
                // recording it on the child's relation row is all the
                // browser needs to attach live status to the right bubble.
                // Verified against this SDK rather than assumed: the handler
                // is passed a second argument carrying
                // _meta["claudecode/toolUseId"]. OpenCode's ToolContext
                // still exposes no per-call id, but it is no longer without
                // an anchor: that backend recovers one by matching the
                // delegate tool part against the prompt it delegated with,
                // and rescans the finished message at turn end if the live
                // frame was missed (§13g). So both backends now reach the
                // same place by different routes; the nested session row
                // (HD5) remains the surface that needs neither.
                toolUseId: extra?._meta?.["claudecode/toolUseId"] || null,
              });
              if (!receipt.ok) {
                return { content: [{ type: "text", text: messaging.describeReceipt(receipt, args.backend) }] };
              }
              if (!receipt.awaited) {
                return {
                  content: [{
                    type: "text",
                    text: `Delegated to ${receipt.handle} on ${args.backend}. It is running now;`
                      + ` its report will arrive as a message. You can also send it more`
                      + ` instructions with message_session, or read its transcript as it goes`
                      + ` with read_session.`,
                  }],
                };
              }
              return {
                content: [{
                  type: "text",
                  text: `${receipt.handle} (${args.backend}) finished [${receipt.outcome}].\n\n`
                    + (receipt.text || "(it produced no text output)")
                    + `\n\nYou can follow up with message_session using this handle, or read`
                    + ` what it left out with read_session session="${receipt.handle}".`,
                }],
              };
            } catch (e) {
              return { content: [{ type: "text", text: `Delegation failed: ${e.message}` }] };
            }
          },
        ),
        tool(
          "fork_session",
          "Branch a PodPrompt session into one or more copies that carry its conversation "
          + "EXACTLY as it stands, then diverge. The opposite trade to delegate_session: a "
          + "delegated session starts empty and must be briefed, a branch already knows "
          + "everything this conversation knows. "
          + "Two uses. Explore several directions from one starting point without the first "
          + "answer colouring the rest. Or ask one question many times over from an identical "
          + "context — count=10 with a prompt gives ten independent answers, which is the only "
          + "honest way to find out how much a reply actually varies. "
          + "Branches run on their source's backend; a transcript cannot move between backends "
          + "intact. Forking yourself cuts just BEFORE your current turn, so a branch never "
          + "inherits the half-finished tool call that created it.",
          {
            source: z.string().optional()
              .describe("Which session to branch: an @handle from list_sessions, or \"me\" for this one (the default). Another session must be idle; your own never has to be."),
            count: z.number().optional()
              .describe("How many branches to create, 1-8. Default 1. Every branch is identical at the moment of the split."),
            prompt: z.string().optional()
              .describe("Send the SAME text to every branch. Omit to create them idle, to be opened by the user or sent work later with message_session."),
            prompts: z.array(z.string()).optional()
              .describe("Send DIFFERENT text to each branch, one per branch — this sets the branch count, so do not also pass count. Cannot be combined with prompt."),
            from: z.number().optional()
              .describe("Branch from a point in the past rather than the present: a transcript entry number as shown by read_session. Omit to branch from the latest completed exchange."),
            title: z.string().optional()
              .describe("Base label for the branches; each is suffixed with its number."),
            model: z.string().optional()
              .describe("Which model the branches run on. Omit to inherit the source's. Same rule as delegate_session: an unrecognised id is rejected with the list of real ones."),
            await: z.boolean().optional()
              .describe("Default false: branches run in the background and report back as messages. Set true to hold your turn open until every branch has finished and get all their answers at once — which is what you want when comparing samples."),
          },
          async (args) => {
            try {
              const receipt = await messaging.fork(sessionId, {
                source: args.source || null,
                count: args.count,
                prompt: args.prompt || null,
                prompts: args.prompts || null,
                from: args.from ?? null,
                title: args.title || null,
                model: args.model || null,
                awaitResult: args.await === true,
              });
              return { content: [{ type: "text", text: messaging.describeForkReceipt(receipt) }] };
            } catch (e) {
              return { content: [{ type: "text", text: `Fork failed: ${e.message}` }] };
            }
          },
        ),
      ],
    }) : null;

    const baseOpts = {
      cwd: state.cwd,
      // A PLAIN STRING, deliberately, not { preset: "claude_code", append }.
      // Measured against this SDK: omitting systemPrompt does NOT give the
      // claude_code preset — an identical question cost 19,223 input tokens
      // omitted versus 27,644 with the preset. Adopting the preset to get an
      // `append` would therefore add ~8,400 tokens to EVERY turn. A plain
      // string costs only its own length (19,232 for a short one), so this
      // is "what PodPrompt already did, plus this paragraph".
      //
      // Phrased as a factual description of the environment rather than a
      // bare directive: a probe model, shown an imperative version, stopped
      // to flag it as a suspicious injected instruction. Sounding like
      // product configuration is not cosmetic here.
      ...(messagingServer && messaging.systemPrompt
        ? { systemPrompt: messaging.systemPrompt() } : {}),
      ...(messagingServer ? { mcpServers: { podprompt: messagingServer } } : {}),
      permissionMode: "default",
      maxTurns: 50,
      abortController,
      // ALWAYS passed. Verified live that withholding it does not promote the
      // hook below to decider — it removes the client from the permission
      // path entirely and the CLI falls back to its own rules, running
      // commands with no card shown and auto-approve off. canUseTool is, and
      // stays, the only authority on whether a tool runs.
      canUseTool,
      // Live typing + thinking-block visibility in the browser. Deliberately
      // not also setting `thinking:` here — adaptive thinking is already the
      // SDK's default for models that support it, and forcing it on would be
      // a real cost/latency change (extended thinking tokens), not just a
      // display change. This only asks for whatever the model already
      // produces to be streamed instead of dropped.
      // The hook is registered purely to learn WHICH sub-agent is asking:
      // it fires alongside canUseTool carrying agent_id, which canUseTool's
      // own options do not provide, and it never returns a decision.
      ...(PERM_HOOK_ON
        ? { hooks: { PermissionRequest: [{ hooks: [permissionAttributionHook] }] } }
        : {}),
      includePartialMessages: true,
      // NOT declared, deliberately. Declaring it INVERTS what Stop means:
      // "an interrupt ... spares running background agents/workflows (Stop
      // only aborts the turn)", leaving sub-agents to be stopped one at a
      // time through the consumer's own affordance. It was declared once, on
      // the reasoning that driver.mjs's parent->child abort cascade covered
      // that. It does not. A claude-code sub-agent is a Task INSIDE this
      // process, so there is no child session state and no abortController
      // for the cascade to use — abort(childId, undefined) is a silent
      // no-op. The result was a sub-agent that survived Stop and appeared to
      // restart, which is precisely the runaway the CLI's fail-closed
      // default exists to prevent.
      //
      // Re-declaring it requires first wiring the Query's stopTask(taskId)
      // control into the per-child stop path. Until then the fail-closed
      // default is the correct behaviour, and the roster's Stop button is
      // honest only for opencode children, which ARE real sessions.
      // Without this the SDK forwards only a sub-agent's tool_use/tool_result
      // blocks — "enough for a heartbeat counter" in its own words — so a
      // sub-agent's reasoning and its final report never arrive at all, and
      // its child session would contain tool bubbles and nothing else. Costs
      // no extra model tokens: the text is already generated, this only asks
      // for it to be forwarded rather than dropped.
      forwardSubagentText: true,
      // Makes task_progress carry a model-written one-line status, which is
      // what the roster shows as a sub-agent's current activity. The only
      // option here with a real (small) cost, since the model writes them.
      agentProgressSummaries: true,
      // state.model is only ever set by the browser's model-switcher
      // (POST /set-model, see driver.mjs) — omit the option entirely rather
      // than pass undefined/null so an unset session keeps using the CLI's
      // own default model, exactly like before this feature existed.
      ...(state.model ? { model: state.model } : {}),
    };

    // ── Sub-agents ─────────────────────────────────────────────────────────
    // Claude Code runs a sub-agent as a Task INSIDE this session rather than
    // as a session of its own, so unlike opencode there is nothing to adopt —
    // the child session is synthesized here. It is keyed on the spawning
    // tool_use_id rather than the task_id because that is the one identifier
    // present both in these live events and in the on-disk
    // subagents/agent-<id>.meta.json, which is what lets a live view and a
    // replayed view agree on which sub-agent they are looking at.

    // The sub-agent id families do not meet. task_started speaks task_id and
    // tool_use_id; the hooks speak agent_id; nothing live carries a pair of
    // one from each. So the link is learned opportunistically from the few
    // messages that DO carry both (SDKToolProgressMessage, and a denied
    // permission), and until it is learned a sub-agent's ask is labelled by
    // its agent TYPE rather than pinned to its child session. That is a
    // smaller claim than guessing, which on a permission card is the worst
    // thing to get wrong.
    function linkAgentToToolUse(agentId, toolUseId) {
      if (!agentId || !toolUseId) return;
      const childId = childIdForToolUse.get(toolUseId);
      if (childId && !childIdForAgent.has(agentId)) {
        childIdForAgent.set(agentId, childId);
        registerChild?.(childId, { parent: sessionId, native: { agentId } });
      }
    }

    function ensureChildSession(info) {
      const toolUseId = info.tool_use_id;
      if (!toolUseId) return null; // nothing stable to key on; skip rather than invent one
      let childId = childIdForToolUse.get(toolUseId);
      if (!childId) {
        childId = randomUUID();
        childIdForToolUse.set(toolUseId, childId);
        registerChild?.(childId, {
          parent: sessionId,
          backend: "claude-code",
          childKind: "native-task",
          subagentType: info.subagent_type || null,
          description: info.description || null,
          // Verified against a live CLI run: task_started's task_id IS the
          // agent id the transcript file is named after — a sub-agent with
          // task_id a29580a68b7c7c8ec writes
          // subagents/agent-a29580a68b7c7c8ec.jsonl. So the two id families
          // that looked disjoint (task_id/tool_use_id vs agent_id) are in
          // fact joined, and the agent id is known live rather than having
          // to be recovered from disk.
          native: { toolUseId, taskId: info.task_id || null, agentId: info.task_id || null },
        });
      }
      if (info.task_id) {
        childIdForTask.set(info.task_id, childId);
        childIdForAgent.set(info.task_id, childId);
      }
      return childId;
    }

    // NOT REGISTERED YET — see baseOpts. Written and ready, but switching the
    // permission path over is a safety-relevant change that cannot be
    // verified from here: if this CLI build ignores PermissionRequest hooks,
    // registering it and dropping canUseTool would silently remove tool
    // gating altogether, and registering it ALONGSIDE canUseTool may prompt
    // twice for one call. Both failure modes need a real CLI to rule out.
    //
    // Attribution only. Fires alongside canUseTool (~2ms after it) for the
    // same call, carrying the agent_id that canUseTool's own options do not.
    // It deliberately returns {} — "no opinion" — because this hook is not
    // and cannot be an authority: verified live that making it one by
    // withholding canUseTool simply removes the client from the permission
    // path. canUseTool picks the recorded hint up via awaitAgentHint.
    async function permissionAttributionHook(input) {
      const toolName = input?.tool_name || "tool";
      const toolInput = input?.tool_input || {};
      const agentId = input?.agent_id || null;
      const agentType = input?.agent_type || null;
      if (agentId) recordAgentHint(toolName, toolInput, agentId, agentType);
      if (process.env.PODPROMPT_PERM_PROBE_LOG) {
        permProbe("hook-fired", {
          toolName, agentId, agentType,
          resolvedChild: agentId ? (childIdForAgent.get(agentId) || null) : null,
          liveChildren: childIdForTask.size,
        });
      }
      return {};
    }

    function routeSubagentMessage(childId, msg) {
      if (msg.type === "assistant" && msg.message?.content) {
        for (const block of msg.message.content) {
          if (block.type === "text" && block.text) {
            broadcast(childId, "assistant", block.text, block.id || randomUUID(), null, null);
          } else if (block.type === "thinking" && block.thinking) {
            broadcast(childId, "thinking", block.thinking, randomUUID(), null, null);
          } else if (block.type === "tool_use") {
            updateSubAgent?.(childId, { lastTool: block.name || null });
            broadcast(childId, "tool", formatToolSummary(block.name, block.input), block.id, null, null);
          }
        }
      }
    }

    // The SDK's task_* messages are the sub-agent lifecycle. All of them used
    // to fall through the loop's unhandled default and vanish.
    function handleTaskMessage(msg) {
      if (msg.subtype === "task_started") {
        // Ambient/housekeeping tasks are explicitly not activity ("Consumers
        // should hide this from the inline transcript") — they are not
        // sub-agents and must not appear as one.
        if (msg.skip_transcript || msg.ambient) return;
        // task_started covers EVERY kind of registered task, not just
        // sub-agents — a backgrounded Bash command is a local_bash task and
        // arrives here too. Observed live: ordinary Bash calls were being
        // registered as sub-agents and shown in the roster, identifiable
        // only by having no subagent_type. Only a Task-tool sub-agent
        // (local_agent) is one of ours.
        if (msg.task_type && msg.task_type !== "local_agent") return;
        if (!msg.task_type && !msg.subagent_type) return;
        const childId = ensureChildSession(msg);
        if (!childId) return;
        updateSubAgent?.(childId, {
          status: "running",
          startedAt: Date.now(),
          isBackgrounded: !!msg.is_backgrounded,
          description: msg.description || null,
          subagentType: msg.subagent_type || null,
        });
        return;
      }
      if (msg.subtype === "task_progress") {
        const childId = msg.task_id ? childIdForTask.get(msg.task_id)
          : (msg.tool_use_id ? childIdForToolUse.get(msg.tool_use_id) : null);
        if (!childId) return;
        updateSubAgent?.(childId, {
          status: "running",
          lastTool: msg.last_tool_name || null,
          summary: msg.summary || null,
          usage: msg.usage || null,
        });
        return;
      }
      if (msg.subtype === "task_updated") {
        const childId = msg.task_id ? childIdForTask.get(msg.task_id) : null;
        if (!childId || !msg.patch) return;
        updateSubAgent?.(childId, {
          ...(msg.patch.status ? { status: msg.patch.status } : {}),
          ...(msg.patch.error ? { error: msg.patch.error } : {}),
          ...(typeof msg.patch.is_backgrounded === "boolean"
            ? { isBackgrounded: msg.patch.is_backgrounded } : {}),
        });
      }
    }

    async function consume(opts) {
      const gate = makeInputQueue();
      // Published so the driver can push mail into THIS attempt while it
      // runs. Replaced by the bootstrap retry's own queue and cleared in the
      // finally below, so a push can never reach a dead attempt's generator.
      state.inputQueue = gate;
      const q = query({ prompt: gate.stream, options: opts });
      // Held for the life of the turn so a per-sub-agent stop can reach it:
      // stopTask is a control request on the live Query, and a sub-agent has
      // no process or abortController of its own to target. The bootstrap
      // retry builds a second query, which replaces this — always the one
      // actually streaming.
      state.liveQuery = q;
      // EVERY query is closed by the function that created it. That
      // one-to-one pairing is why this lives here and not in the outer
      // turn's finally: the bootstrap retry builds a SECOND query and
      // overwrites state.liveQuery, so closing the survivor out there would
      // abandon the first one.
      //
      // close() is what ends the CHILD PROCESS, and it is mandatory. Draining
      // the generator is not enough, and neither is q.return() nor aborting —
      // both were measured and both left the child alive, because the SDK
      // holds the child's stdin open while hasBidirectionalNeeds() is true,
      // which it is for us twice over (canUseTool is set, and so is an SDK MCP
      // server). Measured when this was missing: 81 live children, ~7 GB, in
      // 3.4 hours. close() is the documented escape (present since 0.2.15):
      // it ends stdin, then SIGTERM after 2s, then SIGKILL 5s later.
      try {
        await consumeMessages(q, gate);
      } finally {
        // Opened unconditionally. On the normal path the message loop has
        // already done it; on a throw or an abort it has not, and a prompt
        // generator parked forever would keep the SDK's input pump alive.
        gate.open();
        // Cleared only if this attempt still owns it: the bootstrap retry
        // installs a second queue, and clearing unconditionally here would
        // blank out the live one when the FIRST attempt unwinds.
        if (state.inputQueue === gate) state.inputQueue = null;
        disarmSafetyNet();
        // Synchronous and idempotent. Guarded anyway so a cleanup failure
        // can never mask the turn's own outcome.
        try { q.close(); } catch { /* already closed */ }
      }
    }

    async function consumeMessages(q, gate) {
      const modelByUuid = new Map(); // uuid -> model display name
      for await (const msg of q) {
        // Any traffic at all means the turn is alive; only silence after an
        // unmatched result is suspicious. See the safety net below.
        lastMessageAt = Date.now();
        // ── Permission-channel alarm ──────────────────────────────────────
        // Kept as an alarm, not a fix. The known cause is closed off above
        // (the prompt generator no longer lets the SDK close stdin early), so
        // this should now never fire; if it does, something we have not
        // characterised has taken the channel down and we want to hear about
        // it the same day rather than a day later.
        //
        // Why it is hard to notice without this: the CLI keeps running the
        // tools it permits internally (ls, grep, reads) and keeps streaming
        // text, so a turn that could not write a single file still ends
        // outcome=completed. One failure from 2026-11-10 remains unexplained
        // by the mechanism we did find; this is how we would learn it still
        // happens.
        //
        // LOG ONLY — deliberately nothing in the session feed. An earlier
        // version also posted a line into the chat, which was the wrong place
        // for it twice over: the expected firing count is zero, so anything it
        // says is either a false alarm or a bug report, and neither belongs in
        // the user's conversation. It also made its own false positives
        // conspicuous and alarming rather than merely wrong. The driver's
        // turnEnd line carries the count; this names it once.
        //
        // Alarm only: no retrying, no aborting, nothing that could loop.
        {
          const lost = countPermissionChannelFailures(msg);
          if (lost) {
            const was = state.permChannelFailures || 0;
            state.permChannelFailures = was + lost;
            if (was === 0) {
              console.error(`[claude-code] PERMISSION CHANNEL LOST for session ${sessionId}:`
                + ` a tool failed with "Tool permission request failed". Every tool needing a`
                + ` permission decision will fail for the REST OF THIS TURN; tools the CLI`
                + ` permits internally will keep working, so this turn will still look healthy.`
                + ` This should be impossible since the turn-binding fix — please report it`
                + ` with the driver log for this turn.`);
            }
          }
        }
        // ── Is this result the end of OUR turn? ───────────────────────────
        // Opening the gate lets the prompt generator finish, which is what
        // tells the SDK to close stdin and wind the turn down. Doing it on a
        // result that is not ours is precisely the original bug, so the test
        // is a structural one: does the result carry the uuid we sent?
        // THE CLI'S OWN ACCOUNT OF ITS OWN BACKGROUND WORK. Replace
        // semantics, so this is an assignment and never a counter.
        if (msg.type === "system" && msg.subtype === "background_tasks_changed") {
          liveBackgroundTasks = Array.isArray(msg.tasks) ? msg.tasks : [];
          // DELIBERATELY NOT A PLACE THE GATE CAN CLOSE, and this was got
          // wrong first time round. Measured ordering when a backgrounded
          // job finishes:
          //
          //     background_tasks_changed -> 0 live
          //     task_notification status=completed      <- the work is HERE
          //     ... the model acts on it ...
          //     result
          //
          // The list empties BEFORE the notification is handed to the model,
          // so "no live tasks" does not mean "nothing more from that task".
          // Closing here shut the gate in the window between the two, and
          // the notification's own work then had no permission channel —
          // reproducing the exact bug this change exists to fix, one step
          // later. The gate closes only on a RESULT with nothing
          // outstanding, which is after the notification has been answered.
          //
          // There is no hang hiding in that: a notification for a
          // non-ambient task always produces a turn, and therefore a result.
          // (The SDK defines ambient as covering every skip_transcript task,
          // so a non-ambient task's notification is never the silent kind.)
        }
        if (msg.type === "result") {
          // Everything this result accounts for is answered, whether or not
          // the result is "ours" -- that is what makes a coalesced batch and
          // a folded message settle correctly.
          gate.settle(Array.isArray(msg.user_message_uuids)
            ? msg.user_message_uuids
            : (msg.user_message_uuid ? [msg.user_message_uuid] : []));
          if (resultBelongsToTurn(msg, userMsgUuid)) {
            sawOurResult = true;
            // A RESULT IS NOT NECESSARILY THE END OF THE TURN. The generator
            // finishing is what makes the SDK close stdin, and canUseTool's
            // answers travel over that stdin -- so opening the gate while the
            // model still has work hands it a task it cannot get permission
            // to perform. Verified against the real SDK: hold the gate and
            // the channel survives the result, including an error_max_turns
            // one.
            if (!closeGateIfDone(gate)) {
              console.log(`[claude-code] session ${sessionId}: result arrived with work still`
                + ` outstanding (${JSON.stringify(outstanding(gate))}); holding the turn open`);
              armSafetyNet(gate, q, "work outstanding after this turn's result");
            }
          } else {
            // SAFETY NET, and the only new way this turn can hang. Before the
            // fix, an unmatched result ended the turn (wrongly, but it ended).
            // Now we keep listening — so if nothing ever follows, say so and
            // stop rather than waiting forever. In every observed case the
            // next message arrived 3-6ms later, so this fires only when
            // something is genuinely wrong.
            //
            // A REPEATING check, not a one-shot, and that is the whole point.
            // The first draft was a single setTimeout that returned early
            // when a permission card was outstanding — which silently
            // disarmed the net for the rest of the turn, since nothing ever
            // re-armed it. The unmatched result lands ~1ms into the turn, so
            // its window covers exactly when an unanswered card is most
            // likely. A genuinely wedged turn would then hang forever with
            // turnInFlight stuck true. Ticking and re-evaluating is what the
            // opencode backend's inactivity probe does, and why.
            //
            // Waiting on a human counts as activity rather than as a reason
            // to skip a tick: the clock restarts once the card is answered,
            // so a slow human cannot shorten the grace of whatever follows.
            //
            // SCOPE, deliberately narrow: this only ever watches the silence
            // that follows an unmatched result. A turn that goes quiet later
            // gets no protection, because there was no protection there
            // before either — a general per-turn timeout is a separate
            // decision affecting every turn, not something to smuggle in
            // here.
            console.warn(`[claude-code] session ${sessionId}: ignoring a result that is not`
              + ` this turn's (no matching user-message uuid) — Claude Code ran queued work`
              + ` of its own. Still waiting for our own result.`);
            armSafetyNet(gate, q, "no result of this turn's own after an unrelated one");
          }
        }
        if (msg.type === "system" && msg.subtype === "init") {
          // sessionId is always chosen by the browser up front (create-mode
          // explicitly passes it), never left for the SDK to generate — so
          // there's nothing to learn from msg.session_id here beyond
          // confirming bootstrap succeeded. Deliberately NOT reassigning the
          // outer sessionId from it: canUseTool/streamTracker above already
          // closed over the original value, and doing so would risk them and
          // any broadcast() call after this point disagreeing on which
          // session a single turn belongs to if the two ever differed.
          state.bootstrapped = true;
          knownCommands = {
            slash_commands: msg.slash_commands || [],
            terminal_slash_commands: msg.terminal_slash_commands || [],
            skills: msg.skills || [],
          };
          // supportedModels() is a control-request method on this live Query
          // `q` — it round-trips to the CLI subprocess over its control
          // channel. Verified by hand (against this exact CLI build) that
          // this channel stops being serviced right around when the CLI
          // emits its final `result` message for the turn: calling it there
          // (previously done, at the `result` branch below) reliably
          // rejects with "Query closed before response received" — 100%
          // reproducible, not a flaky race — while calling it here,
          // immediately after `system/init`, resolves in ~1s every time. So
          // this isn't a CLI-version gap (the control command is already
          // implemented in this container's CLI binary — confirmed by
          // string-searching the actual binary at CLAUDE_CODE_EXECPATH —
          // and this call proves it live), it's purely about calling before
          // the turn's control channel winds down. Net effect: this
          // refreshes once per turn, from *before* that turn's tokens are
          // counted (a turn's lag behind, same trade-off knownCommands
          // above already made) — acceptable for a model list that only
          // needs to move over time, not be perfectly real-time.
          //
          // usage_EXPERIMENTAL_...() (the plan-usage bar) used to be called
          // here too, on exactly this same reasoning — moved out entirely as
          // of 2026-09-06 to a driver-level global poll instead (see
          // refreshPlanUsage()/fetchSubscriptionUsage() above and driver.mjs)
          // once it was verified that call doesn't need a real turn (or even
          // this session's `resume`) at all, since the payload is
          // account-scoped. Don't re-add a per-turn usage_EXPERIMENTAL_...()
          // call here — see this file's plan-usage section above for why.
          q.supportedModels().then((models) => {
            knownModels = models || [];
          }).catch((e) => {
            console.error(`[claude-code] supportedModels() failed for session ${sessionId}:`, e.message);
          });
          continue;
        }

        if (msg.type === "stream_event") {
          streamTracker.handleStreamEvent(msg.event);
          continue;
        }

        // Anything carrying BOTH ids teaches us the pairing the hook needs.
        if (msg.agent_id && msg.tool_use_id) linkAgentToToolUse(msg.agent_id, msg.tool_use_id);

        if (msg.type === "system"
            && (msg.subtype === "task_started" || msg.subtype === "task_progress" || msg.subtype === "task_updated")) {
          handleTaskMessage(msg);
          continue;
        }

        if (msg.type === "system" && msg.subtype === "thinking_tokens") {
          broadcastStatus(sessionId, { type: "thinking_tokens", estimated_tokens: msg.estimated_tokens });
          continue;
        }

        if (msg.type === "tool_progress") {
          broadcastStatus(sessionId, { type: "tool_progress", toolName: msg.tool_name, elapsedSeconds: msg.elapsed_time_seconds });
          continue;
        }

        // SDKStatusMessage: status is 'compacting' while auto-compaction is
        // actively running, 'requesting' while waiting on the API, or null
        // otherwise. compact_result/compact_error only arrive once a
        // compaction that was in progress finishes — surfaced here so the
        // browser can flash a success/failure note rather than just the
        // spinner disappearing silently.
        if (msg.type === "system" && msg.subtype === "status") {
          if (msg.status === "compacting") {
            broadcastStatus(sessionId, { type: "compacting", active: true });
          } else if (msg.compact_result) {
            broadcastStatus(sessionId, { type: "compacting", active: false, result: msg.compact_result, error: msg.compact_error });
          }
          continue;
        }

        // SDKCompactBoundaryMessage: fires once a compaction has actually
        // completed and landed in the transcript, carrying real
        // before/after token counts — a more concrete completion signal
        // than the status message above (which this may arrive alongside,
        // slightly after, or — on some CLI versions — instead of).
        if (msg.type === "system" && msg.subtype === "compact_boundary") {
          const meta = msg.compact_metadata || {};
          broadcastStatus(sessionId, {
            type: "compacting", active: false, result: "success",
            preTokens: meta.pre_tokens, postTokens: meta.post_tokens, trigger: meta.trigger,
          });
          continue;
        }

        // §15/KD3. A STANDALONE event, fired whenever limit info changes —
        // which means it arrives BEFORE the turn it will eventually kill.
        // Stashing it as it streams is the only way to still be holding the
        // reset time at the moment the failure lands; by then the event is
        // long gone and the result message carries no reset time of its own.
        if (msg.type === "rate_limit_event" && msg.rate_limit_info) {
          noteRateLimitInfo?.("claude-code", msg.rate_limit_info);
          continue;
        }

        // The SDK retrying internally. Surfaced so a turn that goes quiet
        // for two minutes mid-retry does not read as a stall — and recorded,
        // because error_status here is often the only status code we ever
        // see when the retries go on to succeed or to exhaust themselves.
        if (msg.type === "system" && msg.subtype === "api_retry") {
          state.lastApiRetry = {
            attempt: msg.attempt, maxRetries: msg.max_retries,
            delayMs: msg.retry_delay_ms, status: msg.error_status ?? null,
            at: Date.now(),
          };
          broadcastStatus(sessionId, {
            type: "api_retry", attempt: msg.attempt, maxRetries: msg.max_retries,
            delayMs: msg.retry_delay_ms, status: msg.error_status ?? null,
          });
          continue;
        }

        if (msg.type === "result") {
          // supportedModels() used to be called here too (and, briefly,
          // usage_EXPERIMENTAL_...() alongside it) — moved to the
          // system/init handler above. See the comment there: calling
          // either one at this point (the turn's last message) reliably
          // fails with "Query closed before response received" because this
          // CLI build stops servicing `q`'s control channel once the turn
          // is winding down, not because the CLI lacks the command.
          // usage_EXPERIMENTAL_...() has since moved again, off this
          // per-turn `q` entirely — see refreshPlanUsage() above.
          //
          // §15/KD1. This used to be a bare `continue`, and that single word
          // was the bug: the SDK was telling us the turn had been killed by
          // a usage limit and we discarded the message, so the driver filed
          // it as a clean completion and the keep-alive supervisor never saw
          // a failure to act on.
          //
          // DO NOT "SIMPLIFY" THIS TO A subtype CHECK. is_error,
          // api_error_status and terminal_reason all live on the SUCCESS
          // result type: a usage-limit ending arrives as
          // subtype:"success" + is_error:true + terminal_reason:
          // "blocking_limit". Switching on subtype alone passes every test
          // that does not involve a real limit and catches none of them.
          //
          // OURS ONLY. A query can carry results for work we did not ask for
          // — Claude Code runs its own queued chores as complete turns, and
          // clearing an orphaned background task is one of them. Those can
          // end badly on their own account, and without this guard a chore's
          // error status is recorded as THIS turn's outcome, which
          // driver.mjs then classifies as a failed turn and the keep-alive
          // supervisor may auto-resume — re-running a turn that in fact
          // succeeded. The uuid test is the same one that decides when the
          // turn ends; see turn-binding.mjs.
          //
          // AND ONLY THE RESULT THAT ACTUALLY ENDS THE TURN. A turn can now
          // span several of its own results -- it is held open while work is
          // outstanding -- and the first one would otherwise fix the verdict
          // permanently, since turnOutcome is assigned first-wins. A turn
          // that ran past maxTurns, did the folded work perfectly and then
          // finished cleanly would be recorded as failed and auto-resumed:
          // a wasted turn re-running work that already succeeded. An
          // intermediate result is progress, not a verdict.
          const failed = resultBelongsToTurn(msg, userMsgUuid)
            && !turnStillHasWork(gate)
            && (msg.is_error === true
              || (msg.subtype && msg.subtype !== "success")
              || BAD_TERMINAL_REASONS.has(msg.terminal_reason));
          if (failed && !state.abortRequested) {
            // Does not overwrite an outcome the turn already recorded: a
            // thrown error carries a real message, whereas by this point the
            // result is a summary of it.
            state.turnOutcome = state.turnOutcome || {
              reason: "error",
              error: describeResultFailure(msg),
            };
            // Raw evidence for classifyFailure. Attached even when an
            // outcome already exists, because the thrown error that produced
            // it carried none of these fields.
            state.turnOutcome.terminalReason = msg.terminal_reason
              || SUBTYPE_TERMINAL_REASON[msg.subtype] || null;
            state.turnOutcome.apiErrorStatus =
              msg.api_error_status ?? state.lastApiRetry?.status ?? null;
            console.log(`[claude-code] turn ${sessionId} ended badly:`
              + ` subtype=${msg.subtype} is_error=${msg.is_error}`
              + ` terminal_reason=${msg.terminal_reason || "-"}`
              + ` api_error_status=${msg.api_error_status ?? "-"}`);
          }
          continue;
        }

        // A sub-agent's frames arrive on this same stream, distinguished only
        // by parent_tool_use_id. Routed to the child session that tool call
        // created, so they stop masquerading as the parent's own work — and
        // so context_usage from a sub-agent stops overwriting the parent's
        // context bar, and a sub-agent running a cheaper model stops stamping
        // that model onto bubbles in the parent's feed.
        if (msg.parent_tool_use_id && childIdForToolUse.has(msg.parent_tool_use_id)) {
          routeSubagentMessage(childIdForToolUse.get(msg.parent_tool_use_id), msg);
          continue;
        }

        if (msg.type === "assistant" && msg.message?.content) {
          // Capture model for this message (msg.model takes precedence, fallback to context_usage)
          const model = msg.model || (msg.context_usage?.model || null);
          if (model) modelByUuid.set(msg.uuid, aliasForResolvedModel(model));
          if (msg.context_usage) {
            broadcastStatus(sessionId, {
              type: "context_usage",
              percentage: msg.context_usage.percentage,
              totalTokens: msg.context_usage.total_tokens,
              maxTokens: msg.context_usage.raw_max_tokens,
              model: msg.context_usage.model,
            });
          }
          for (const block of msg.message.content) {
            // text/thinking are already broadcast live by streamTracker (see
            // its content_block_stop handling) whenever this turn produced any
            // stream events at all — re-broadcasting them here too would just
            // duplicate the bubble under a different id. Only fall back to
            // broadcasting them directly if streaming genuinely never
            // happened for this turn, so content is never silently dropped.
            if (block.type === "text" && block.text && !streamTracker.streamedType("text")) {
              broadcast(sessionId, "assistant", block.text, msg.uuid, null, modelByUuid.get(msg.uuid));
            } else if (block.type === "thinking" && block.thinking && !streamTracker.streamedType("thinking")) {
              broadcast(sessionId, "thinking", block.thinking, randomUUID(), null, null);
            } else if (block.type === "tool_use") {
              const msgModel = modelByUuid.get(msg.uuid) || null;
              // Spawning a sub-agent is not the same kind of event as running
              // a tool, and rendering it as one made the most structurally
              // significant thing a turn can do look like a `Grep`. It gets
              // the dedicated 'agent' role, carrying the task's description
              // as its title; the viewer fills in live status underneath from
              // the roster, keyed by this same tool_use id.
              if (SUBAGENT_TOOL_NAMES.has(block.name)) {
                const title = (block.input && (block.input.description || block.input.prompt)) || block.name;
                broadcast(sessionId, "agent", String(title).split("\n")[0].slice(0, 200), block.id, null, msgModel);
              } else {
                broadcast(sessionId, "tool", formatToolSummary(block.name, block.input), block.id, null, msgModel);
              }
            }
          }
          // Best-effort pairing for history re-seeding: drain this completed
          // message's announced bubble ids (if streaming happened at all) into
          // the per-uuid map convertSessionMessages reads when it rebuilds
          // history ids — so a history event re-seeded from the transcript
          // reuses the SAME bubble id a live turn already minted, letting
          // server.py's exact-triple dedup actually suppress the duplicate.
          // Safe to guess at by construction: a wrong pairing just leaves the
          // fallback (entry.uuid / uuid-thinking-k) ids in place, identical
          // to today's behavior — it can never mis-merge or drop content.
          if (msg.uuid && streamTracker.sawStreamEvents) {
            const thinkingIds = streamTracker.takeAnnouncedIds("thinking");
            const textIds = streamTracker.takeAnnouncedIds("text");
            uuidToBubbleId.set(msg.uuid, { thinking: thinkingIds, text: textIds[0] || null });
            // Fallback only. message_start normally supplies the model, and
            // both stream_start and the finalizing broadcast carry it from
            // there — that is the working path, and this stays silent on it.
            // It exists for the case where message_start arrives WITHOUT a
            // model: streamingModel is then null, nothing labels the bubble,
            // and the completed message is the first place the model is known
            // for certain. Gated so it costs nothing when it is not needed.
            const labelModel = modelByUuid.get(msg.uuid) || null;
            const ids = [...thinkingIds, ...textIds];
            if (!streamTracker.streamingModel && labelModel && ids.length) {
              broadcastStatus(sessionId, { type: "stream_model", ids, model: labelModel });
            }
          }
        }
        // Deliberately not re-broadcasting: system/init (no visible bubble),
        // user/tool_result (folded into the preceding tool's one-liner, not a
        // separate bubble), result (no visible bubble today — cost/usage
        // display is a future nicety, not wired to anything yet).
      }
    }

    try {
      try {
        const opts = state.bootstrapped
          ? { ...baseOpts, resume: sessionId }
          : { ...baseOpts, sessionId };
        await consume(opts);
      } catch (e) {
        if (abortController.signal.aborted) throw e; // a deliberate Stop, not a bootstrap-guess failure — don't retry
        if (state.bootstrapped) throw e; // already confirmed real via a prior turn — a retry wouldn't change anything
        // "Session ID ... is already in use" is the CLI's own signal that
        // this id belongs to a pre-existing session — the routine case of
        // resuming a session in the viewer after this driver process
        // restarted (and so has no in-memory `bootstrapped` state for it
        // yet), not a real failure, so it's not worth an error-level log;
        // the resume retry below is expected to succeed. Anything else here
        // is a genuine, unexpected failure on the very first attempt, still
        // worth surfacing loudly even though the same retry gets a chance.
        if (!/already in use/i.test(e.message || "")) {
          console.error(`[claude-code] first turn for session ${sessionId} failed assuming create-mode, retrying with resume:`, e.message);
        }
        await consume({ ...baseOpts, resume: sessionId });
      }
    } catch (e) {
      // Verified: the SDK does NOT throw the standard DOM AbortError
      // name/shape for a user-initiated abort — it throws a plain error with
      // message "Claude Code process aborted by user" instead, so checking
      // e.name here silently misclassified a deliberate Stop click as a real
      // error. Checking the abortController we control ourselves is more
      // robust than guessing at the SDK's exception shape.
      if (abortController.signal.aborted) {
        console.log(`[claude-code] turn aborted for session ${sessionId}`);
        broadcast(sessionId, "tool", "*(stopped)*", randomUUID(), null, null);
        state.turnOutcome = { reason: "aborted" };
      } else {
        console.error(`[claude-code] error during turn for session ${sessionId}:`, e.message);
        broadcast(sessionId, "tool", `*(error: ${e.message})*`, randomUUID(), null, null);
        // Normally the thrown error is the better description, so it wins.
        // The one exception is the safety net: it closed the query itself,
        // which is WHY this threw, and it already recorded the only message
        // that identifies that failure mode. Letting the SDK's generic error
        // overwrite it would erase the single line worth reading.
        state.turnOutcome = endedBySafetyNet
          ? state.turnOutcome
          : { reason: "error", error: e.message };
      }
    } finally {
      if (state.abortController === abortController) state.abortController = null;
      // The query is finished; a stopTask against it from here on would
      // target a closed control channel.
      state.liveQuery = null;
      state.turnInFlight = false;
      // A completed turn may have run on a different model (state.model) than
      // the session's previous one — drop the cached derivation so the next
      // listModels() re-reads the transcript's new last assistant entry.
      derivedModelCache.delete(sessionId);
      // turn_end is deliberately NOT broadcast here — driver.mjs's runTurn
      // wrapper emits it once this returns, reading the state.turnOutcome set
      // above so a Stop and a crash reach the browser as distinguishable
      // reasons. See the backend-contract comment at the top of driver.mjs.
    }
  }

  return {
    id: "claude-code",

    async runTurn(sessionId, promptText, state) {
      return runTurn(sessionId, promptText, state);
    },

    abort(sessionId, state) {
      state?.abortController?.abort();
    },

    // Hand a message to a turn that is ALREADY RUNNING. The model picks it up
    // at its next step boundary; nothing is aborted and no work is discarded.
    //
    // Returns true only if the message is genuinely in this turn's input and
    // will be yielded. A false answer means the caller must queue it for the
    // next turn instead — so this must never report success it cannot honour.
    // See makeInputQueue(): `closed` is set synchronously, and anything that
    // got in before it is still drained.
    //
    // Deliberately a boolean rather than a throw: "the turn just ended" is
    // the ordinary case, not an error, and it races every caller by nature.
    injectIntoTurn(sessionId, state, text) {
      const q = state?.inputQueue;
      if (!q || !q.accepting() || typeof text !== "string" || !text) return false;
      return q.push(text);
    },

    // Stop ONE sub-agent without touching the turn that spawned it. The
    // parent's state and the sub-agent's task id are both needed: a
    // claude-code sub-agent runs as a Task inside the parent's process, so
    // there is nothing session-shaped to abort — only this control request.
    // Returns whether the request was actually dispatched, so the caller can
    // tell "stopped" from "this build cannot".
    async stopSubAgent(parentSessionId, parentState, taskId) {
      const q = parentState?.liveQuery;
      if (!q || typeof q.stopTask !== "function" || !taskId) return false;
      try {
        await q.stopTask(taskId);
        return true;
      } catch (e) {
        console.error(`[claude-code] stopTask(${taskId}) failed:`, e.message);
        return false;
      }
    },

    getKnownCommands() {
      return knownCommands;
    },

    cwdForSession(sessionId, fallbackCwd) {
      return cwdForSession(sessionId, fallbackCwd);
    },

    resolveValidCwd(candidate) {
      return resolveValidCwd(candidate);
    },

    listProjects() {
      return { projects: [...knownProjects.reachable.keys()].map((cwd) => ({ cwd, label: projectLabelFor(cwd) })), root: cwdRoot };
    },

    // `sessionsIndex` is the shared driver.mjs `sessions` Map (sessionId ->
    // {turnInFlight, ...}) — needed here only to report inFlight/pendingKind
    // per listed session, kept as a plain param rather than a constructor
    // closure so this backend never has to guess which Map instance is live.
    async listSessions({ includeUnreachable }, sessionsIndex, pendingKindForSession) {
      const reachableCwds = [...knownProjects.reachable.keys()];
      const perProject = await Promise.all(reachableCwds.map(async (cwd) => {
        try {
          const list = await listSessions({ dir: cwd, limit: 50 });
          return list.map((s) => {
            // Get file path for createdAt from transcript
            const transcriptPath = s.transcript_path || null;
            let createdAt = null;
            if (transcriptPath) {
              try {
                const stat = statSync(transcriptPath);
                // Try birthtime first (most accurate), fallback to ctime
                createdAt = stat.birthtimeMs || stat.ctimeMs || null;
              } catch {
                // ignore
              }
            }
            return {
              ...s,
              backend: "claude-code",
              cwd,
              projectLabel: projectLabelFor(cwd),
              createdAt: createdAt || null,
              unreachable: false,
              inFlight: !!sessionsIndex.get(s.sessionId)?.turnInFlight,
              pendingKind: pendingKindForSession(s.sessionId),
            };
          });
        } catch (e) {
          console.error(`[claude-code] listSessions failed for ${cwd}:`, e.message);
          return [];
        }
      }));

      let unreachableSessions;
      if (includeUnreachable) {
        unreachableSessions = [];
        for (const [cwd, folder] of knownProjects.unreachable) {
          const folderPath = nodePath.join(PROJECTS_DIR, folder);
          let files = [];
          try {
            files = readdirSync(folderPath).filter((f) => f.endsWith(".jsonl"));
          } catch {
            continue;
          }
          for (const file of files) {
            const sessionId = file.slice(0, -".jsonl".length);
            const filePath = nodePath.join(folderPath, file);
            // Get file birthtime for createdAt
            let createdAt = null;
            try {
              const stat = statSync(filePath);
              createdAt = stat.birthtimeMs || stat.ctimeMs || null;
            } catch {
              // ignore
            }
            unreachableSessions.push({
              sessionId,
              backend: "claude-code",
              cwd,
              projectLabel: projectLabelFor(cwd),
              createdAt: createdAt,
              unreachable: true,
              // lastKnownHostPath/hostMismatch are attached centrally by
              // driver.mjs's /sessions handler now (see its own comment) —
              // not backend-specific, so no longer computed here.
              ...lightweightSessionSummary(filePath),
            });
          }
        }
      }

      return {
        sessions: perProject.flat().sort((a, b) => (b.lastModified || 0) - (a.lastModified || 0)),
        unreachableCount: knownProjects.unreachable.size,
        unreachableSessions,
      };
    },

    // The live task_* events give a tool_use_id but never the agent id the
    // transcript file is named after. The sidecar beside each sub-agent
    // transcript carries both, so this is the join: scan the parent's
    // subagents/ directory for the meta whose toolUseId matches.
    resolveSubagentAgentId(parentSessionId, toolUseId) {
      if (!parentSessionId || !toolUseId) return null;
      for (const folder of safeReaddir(PROJECTS_DIR)) {
        const dir = nodePath.join(PROJECTS_DIR, folder, parentSessionId, "subagents");
        for (const f of safeReaddir(dir)) {
          if (!f.endsWith(".meta.json")) continue;
          try {
            const meta = JSON.parse(readFileSync(nodePath.join(dir, f), "utf8"));
            if (meta?.toolUseId === toolUseId) {
              return f.slice("agent-".length, -".meta.json".length);
            }
          } catch { /* a torn or unexpected sidecar is not worth failing over */ }
        }
      }
      return null;
    },

    async getSessionHistory(sessionId, fallbackCwd, relation, { deep = false } = {}) {
      // A sub-agent's transcript is a file of its own
      // (subagents/agent-<agentId>.jsonl), not entries inside the parent's —
      // so replaying one means asking the SDK for that agent's messages
      // against the PARENT's session id, not this child's synthesized id,
      // which no transcript on disk has ever heard of.
      if (relation?.childKind === "native-task") {
        const parentId = relation.parent;
        const agentId = relation.native?.agentId
          || this.resolveSubagentAgentId(parentId, relation.native?.toolUseId);
        if (!agentId || !parentId) return [];
        try {
          const raw = await getSubagentMessages(parentId, agentId, {
            dir: cwdForSession(parentId, fallbackCwd),
          });
          return convertSessionMessages(raw, { includeSubagent: true });
        } catch {
          return [];
        }
      }
      try {
        const raw = await getSessionMessages(sessionId, { dir: cwdForSession(sessionId, fallbackCwd) });
        if (!deep) return convertSessionMessages(raw);
        // convertSessionMessages works on raw log lines unchanged: its
        // `entry.parent_agent_id || entry.isSidechain` guard happens to cover
        // the SDK's spelling and the log's spelling of the same idea, and it
        // ignores every entry type it does not recognise. Defensive code
        // written for older CLI builds is what makes this free.
        const before = historyBeforeSdkWindow(sessionId, raw);
        if (!before.length) return convertSessionMessages(raw);
        return [...convertSessionMessages(before), ...convertSessionMessages(raw)];
      } catch {
        return [];
      }
    },

    async archiveSession(sessionId, fallbackCwd) {
      await tagSession(sessionId, "archived", { dir: cwdForSession(sessionId, fallbackCwd) });
    },

    async unarchiveSession(sessionId, fallbackCwd) {
      await tagSession(sessionId, null, { dir: cwdForSession(sessionId, fallbackCwd) });
    },

    async deleteSession(sessionId, fallbackCwd) {
      await deleteSession(sessionId, { dir: cwdForSession(sessionId, fallbackCwd) });
    },

    async renameSession(sessionId, title, fallbackCwd) {
      await renameSession(sessionId, title, { dir: cwdForSession(sessionId, fallbackCwd) });
    },

    // ── Forking ──────────────────────────────────────────────────────────
    // Branch a session into a new one carrying identical history.
    //
    // The SDK's forkSession is a PURE FILE OPERATION: it copies the transcript
    // into a new session file, remaps every message uuid and preserves the
    // parentUuid chain, then hands back the new id. No turn runs. So a fork
    // arrives as a session that already exists, is idle, and has history on
    // disk — which is precisely the state runTurn's resume path expects, and
    // why nothing in this file's turn machinery needs to know a fork happened.
    // The one thing the driver must do is not mistake it for a brand-new id:
    // see the `bootstrapped` pre-seed in driver.mjs's toolFork.
    //
    // WE DO NOT MINT THE ID, unlike every other session PodPrompt creates
    // (toolDelegate's C1 comment). For claude-code the session id IS the
    // transcript's filename, and the SDK is the thing writing that file —
    // taking its answer is the only way the two can never disagree.
    //
    // `boundaryEntryId` is a history entry's own id, which for a user or
    // assistant row is the message uuid the SDK wants. Null means "copy
    // everything", which is only safe when the source is idle — a transcript
    // being appended to mid-turn ends in a tool_use with no tool_result, and
    // resuming that is a hard API error. The driver owns that judgement
    // (forkBoundaryFor); this just does as it is told.
    async forkSession(sessionId, { boundaryEntryId = null, title = null, fallbackCwd = null } = {}) {
      const { sessionId: forkId } = await sdkForkSession(sessionId, {
        dir: cwdForSession(sessionId, fallbackCwd),
        ...(boundaryEntryId ? { upToMessageId: transcriptUuidOfEntryId(boundaryEntryId) } : {}),
        ...(title ? { title } : {}),
      });
      if (!forkId) throw new Error("claude-code forked a session with no id");
      return { sessionId: forkId };
    },

    // ── Model switching ──────────────────────────────────────────────────
    // Unlike OpenCode's setMode (a live API call that takes effect
    // immediately), there's no live Query to push a model change to
    // in-between turns in this spawn-per-turn architecture — driver.mjs's
    // own state.model (set below) is the sole source of truth, read fresh
    // by runTurn's baseOpts on the *next* turn this session runs. setModel
    // itself is therefore a no-op; it exists only so /set-model's backend
    // contract check (`typeof backend.setModel === "function"`) passes.
    async listModels(sessionId) {
      // Warm the model list first (single-flight; the throwaway-query warm-up
      // in ensureModelsWarmed() fills knownModels at startup, before any real
      // turn has run — see the comment block by its declaration above). The
      // startup loop and every /models request share the same single-flight
      // promise, so concurrent early calls don't spawn competing queries.
      await ensureModelsWarmed();
      const available = knownModels.map((m) => ({
        id: m.value,
        label: m.displayName,
        description: m.description,
      }));
      // Derive this session's own last-used model (see the comment block by
      // derivedModelCache) and reverse-map it to a picker alias. This is the
      // session-specific `current` that replaces the old global-default
      // fallback; driver.mjs's own state.model override still wins on top of
      // this (see its /models route), so an explicit in-run picker choice
      // always takes precedence. currentConfirmed tells the frontend whether
      // the derived value is actually selectable right now — false means "this
      // session's model isn't in the currently-known lineup", the signal for
      // its "model unavailable" state.
      const derivedResolved = sessionId ? await derivedCurrentForSession(sessionId) : null;
      // The PICKER variant: an unidentifiable model must leave `current`
      // null rather than become a confident "(unavailable)" verdict about a
      // string this code could not place. See pickerAliasForResolvedModel.
      const current = pickerAliasForResolvedModel(derivedResolved);
      const currentConfirmed = !!current && available.some((m) => m.id === current);
      return { available, current, currentConfirmed };
    },

    async setModel() {},

    // ── Account-wide plan usage (see the section by refreshPlanUsage() above
    // for the full story) ────────────────────────────────────────────────
    // Not part of the documented backend contract at the top of driver.mjs
    // (both are optional, feature-detected with `typeof backend.x ===
    // "function"`, same as listModels()/getKnownCommands()) — OpenCode has
    // no equivalent (its "spend" concept is a per-session running cost
    // accumulator, not an account-wide quota, so there's nothing to
    // centralize there the same way).
    async refreshAccountUsage() {
      return refreshPlanUsage();
    },

    getCachedAccountUsage() {
      return getCachedAccountUsage();
    },
  };
}
