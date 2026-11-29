// Unit tests for listen-mode and socket-directory resolution.
//
// Run: node viewer/listen.test.mjs
//
// WHAT MATTERS HERE. Two cases carry real weight and the rest is bookkeeping:
//
//   1. A socket directory that already exists and is owned by SOMEONE ELSE
//      must be refused. The fallback lives in world-writable /tmp, so a user
//      who got there first could otherwise have our sockets created inside a
//      directory they control — which would hand them the control plane, the
//      exact thing the socket was chosen to prevent.
//
//   2. XDG_RUNTIME_DIR must NOT be preferred, even when it exists and is
//      perfectly permissioned. logind deletes /run/user/$UID when the user's
//      last session ends unless lingering is on, and PodPrompt runs detached
//      under tmux precisely so the user can log out — so the sockets would be
//      removed from under a live session. Measured on the target node: the
//      directory is present, 0700, correctly owned, and Linger=no. Existence
//      was the wrong test and this case is why.
//
// Real temp directories throughout: ownership and mode bits do not survive
// being mocked, and they are the entire subject.

import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";

import {
  assertListenModeIsSafe, clearStaleSocket, listenMode, prepareSocketDir,
  resolveSocketDir, sharesHostNetwork, socketPathFor,
} from "./listen.mjs";

let pass = 0, fail = 0;
const failures = [];
function check(name, cond, detail) {
  if (cond) { pass++; return; }
  fail++;
  failures.push(`${name}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ""}`);
}
function throws(name, fn, matcher) {
  try {
    fn();
    check(name, false, "did not throw");
  } catch (e) {
    check(name, matcher ? matcher.test(e.message) : true, e.message);
  }
}

const tmp = mkdtempSync(nodePath.join(tmpdir(), "listen-"));
const uid = process.getuid();

try {
  // ── listenMode ────────────────────────────────────────────────────────────
  {
    check("defaults to tcp, preserving today's behaviour", listenMode({}) === "tcp");
    check("unix is accepted", listenMode({ PODPROMPT_LISTEN: "unix" }) === "unix");
    check("case and whitespace are forgiven",
      listenMode({ PODPROMPT_LISTEN: "  UNIX " }) === "unix");
    throws("a typo is rejected rather than silently treated as tcp",
      () => listenMode({ PODPROMPT_LISTEN: "socket" }), /must be/);
  }

  // ── Fail closed under Apptainer ───────────────────────────────────────────
  {
    check("Apptainer is detected", sharesHostNetwork({ APPTAINER_CONTAINER: "/x.sif" }));
    check("Singularity is detected", sharesHostNetwork({ SINGULARITY_CONTAINER: "/x.sif" }));
    check("Docker is not mistaken for it", sharesHostNetwork({}) === false);

    throws("tcp inside Apptainer is refused — no netns means no boundary",
      () => assertListenModeIsSafe({ PODPROMPT_LISTEN: "tcp", APPTAINER_CONTAINER: "/x.sif" }),
      /Refusing to start/);

    // The override has to be typed, which is the point of having one.
    check("...unless the operator explicitly overrides it", (() => {
      assertListenModeIsSafe({
        PODPROMPT_LISTEN: "tcp", APPTAINER_CONTAINER: "/x.sif", PODPROMPT_ALLOW_UNSAFE_TCP: "1",
      });
      return true;
    })());
    check("unix inside Apptainer is fine", (() => {
      assertListenModeIsSafe({ PODPROMPT_LISTEN: "unix", APPTAINER_CONTAINER: "/x.sif" });
      return true;
    })());
    check("tcp outside a container is fine", (() => {
      assertListenModeIsSafe({ PODPROMPT_LISTEN: "tcp" });
      return true;
    })());
  }

  // ── resolveSocketDir ──────────────────────────────────────────────────────
  {
    const explicit = resolveSocketDir({ env: { PODPROMPT_SOCKET_DIR: "/custom/sock" }, uid });
    check("an explicit directory wins", explicit.dir === "/custom/sock");
    check("...and says so", explicit.source === "PODPROMPT_SOCKET_DIR");

    // Even over a perfectly good XDG_RUNTIME_DIR.
    const over = resolveSocketDir({
      env: { PODPROMPT_SOCKET_DIR: "/custom/sock", XDG_RUNTIME_DIR: tmp }, uid,
    });
    check("...outranking XDG_RUNTIME_DIR", over.dir === "/custom/sock");

    // XDG_RUNTIME_DIR is NOT used, even when it exists and looks perfect.
    // logind deletes /run/user/$UID at last logout unless lingering is on, and
    // this runs detached under tmux so the user CAN log out — the sockets
    // would be removed from under a live session. Measured on the target node:
    // present, 0700, correctly owned, Linger=no.
    const xdg = resolveSocketDir({ env: { XDG_RUNTIME_DIR: tmp }, uid });
    check("an existing XDG_RUNTIME_DIR is NOT preferred — it may not survive logout",
      xdg.dir === `/tmp/podprompt-${uid}`, xdg);
    check("...and says it fell back", xdg.source === "fallback");

    const none = resolveSocketDir({ env: {}, uid });
    check("with nothing set, /tmp per-uid is used", none.dir === `/tmp/podprompt-${uid}`);
  }

  // ── prepareSocketDir ──────────────────────────────────────────────────────
  {
    const fresh = nodePath.join(tmp, "fresh");
    prepareSocketDir(fresh, { uid });
    check("a fresh directory is created 0700", (statSync(fresh).mode & 0o777) === 0o700);

    // umask could have masked mkdir's mode argument; the explicit chmod is
    // what guarantees the result, so prove it against a hostile umask.
    const prevMask = process.umask(0o077);
    try {
      const masked = nodePath.join(tmp, "masked");
      prepareSocketDir(masked, { uid });
      check("umask cannot weaken the mode", (statSync(masked).mode & 0o777) === 0o700);
    } finally {
      process.umask(prevMask);
    }

    // Idempotent: restarting must not fail on its own directory.
    prepareSocketDir(fresh, { uid });
    check("re-preparing an existing directory succeeds", (statSync(fresh).mode & 0o777) === 0o700);

    // A loose directory gets tightened rather than accepted.
    const loose = nodePath.join(tmp, "loose");
    mkdirSync(loose);
    chmodSync(loose, 0o755);
    prepareSocketDir(loose, { uid });
    check("a world-readable directory is tightened to 0700",
      (statSync(loose).mode & 0o777) === 0o700);

    // THE attack on the /tmp fallback.
    const planted = nodePath.join(tmp, "planted");
    mkdirSync(planted, { mode: 0o700 });
    throws("a directory owned by another uid is refused",
      () => prepareSocketDir(planted, { uid: uid + 1 }), /owned by uid/);

    const notADir = nodePath.join(tmp, "a-file");
    writeFileSync(notADir, "");
    throws("a plain file where the directory should be is refused",
      () => prepareSocketDir(notADir, { uid }), /not a directory|ENOTDIR/);
  }

  // ── Stale sockets ─────────────────────────────────────────────────────────
  {
    const dir = nodePath.join(tmp, "stale");
    prepareSocketDir(dir, { uid });
    const sock = socketPathFor(dir, "driver");

    check("nothing to clear reports false", clearStaleSocket(sock) === false);
    writeFileSync(sock, "");
    check("a leftover socket file is removed", clearStaleSocket(sock) === true);
    check("...and is really gone", clearStaleSocket(sock) === false);

    check("socket names are stable",
      nodePath.basename(socketPathFor(dir, "viewer")) === "viewer.sock");
    throws("an unknown socket name is a programming error, not a path",
      () => socketPathFor(dir, "nope"), /unknown socket/);
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`listen mode & socket directory: ${pass} passed, ${fail} failed`);
for (const f of failures) console.log(`  FAIL ${f}`);
process.exit(fail ? 1 : 0);
